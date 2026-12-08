import { randomUUID } from 'node:crypto';
import { createServer, request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { isIP } from 'node:net';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import { brotliDecompress, gunzip, inflate } from 'node:zlib';
import { createAdminHandler, isAdminPath } from '../admin/handler.js';
import { clientIpFor } from './client-ip.js';
import { createCodexSearch } from '../proxy/codex-search.js';
import { materializeConfiguration, tokenOwner } from '../config/configuration.js';
import { abortable, responseText } from './io.js';
import { createLogger, errorFields, eventWriter } from '../observability/logger.js';
import { MCP_PATH, serveMcp } from '../mcp/handler.js';
import { isNewApiWebRequest, newApiWebLocation, setNewApiWebHeaders } from '../proxy/new-api-web.js';
import { allCalls, continueModel, createExecution, finishReply, searchPlan, totalUsage } from '../proxy/protocols.js';
import { directPaths, directResult } from '../web-tools/direct.js';
import { createPageService } from '../web-tools/pages.js';
import { createSearchService } from '../web-tools/search.js';
import { minuteLimiter } from './rate-limit.js';
import { GatewayError } from '../config/settings.js';
import { createSiteService } from '../web-tools/sites.js';
import { keepModelStreamAlive, writeModelStream, writeModelStreamError } from '../proxy/stream.js';
import { upstreamStream } from '../proxy/upstream-stream.js';
import { createUsageService } from '../observability/usage.js';

const MODEL_ENDPOINTS = new Map([
  ['/v1/chat/completions', 'chat'], ['/v1/responses', 'responses'], ['/v1/messages', 'messages'],
]);
const ROOT_ALIASES = new Set(['/chat/completions', '/responses', '/responses/compact', '/messages', '/messages/count_tokens', '/models', '/search', '/fetch', '/tools/search', '/tools/fetch', '/alpha/search', '/mcp']);
const KNOWN_PROXY_PATHS = new Set(['/v1/models', '/v1/responses/compact', '/v1/messages/count_tokens']);
const NEW_API_TOOL_PATHS = new Set(['/v1/alpha/search', '/v1/tools/search', '/v1/tools/fetch']);
const ADMIN_LOG_PATHS = new Set(['/gateway-admin', '/gateway-admin/api/config', '/gateway-admin/api/runtime',
  '/gateway-admin/api/quotas', '/gateway-admin/api/test', '/gateway-admin/api/session',
  '/gateway-admin/api/import', '/gateway-admin/api/copy-key', '/gateway-admin/api/mcp-config', '/gateway-admin/api/logs']);
const HOP_HEADERS = ['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade'];
const unpackBody = { gzip: promisify(gunzip), br: promisify(brotliDecompress), deflate: promisify(inflate) };
const PENDING_LIMIT = 128;
const PENDING_TTL = 1_800_000;
const REQUEST_ID_HEADER = 'x-web-gateway-id';
const WEB_SOCKET_KEY_PREFIX = 'openai-insecure-api-key.';
const AUTH_ERROR = '网关密钥缺失或不在允许列表中';

function headerSet(headers) {
  const filtered = { ...headers };
  const connection = (headers.connection ?? '').toString().toLowerCase().split(',').map((part) => part.trim());
  for (const name of [...HOP_HEADERS, ...connection]) delete filtered[name];
  return filtered;
}

function upstreamUrl(base, path, query = '') {
  const target = new URL(base);
  target.pathname = `${base.pathname.replace(/\/$/, '')}${path}`;
  target.search = query;
  return target;
}

function gatewayUrl(req, settings) {
  if (!req.url?.startsWith('/')) throw new GatewayError(400, '请求路径无效');
  const url = new URL('http://gateway.invalid' + req.url);
  if (ROOT_ALIASES.has(url.pathname) && !(settings?.newApiWebProxy && isNewApiWebRequest(req, url, settings))) url.pathname = '/v1' + url.pathname;
  return url;
}

function sendJson(res, status, body, headers = {}) {
  const payload = JSON.stringify(body);
  res.writeHead(status, { ...headers, 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(payload) });
  res.end(payload);
}

function fail(res, protocol, status, message, capture) {
  const type = status === 401 ? 'authentication_error' : status === 403 ? 'permission_error' :
    status === 429 ? 'rate_limit_error' : status < 500 ? 'invalid_request_error' : (protocol === 'messages' ? 'api_error' : 'server_error');
  const error = { type, message };
  if (res.headersSent) return writeModelStreamError(res, protocol, error);
  const body = { ...(protocol === 'messages' ? { type: 'error' } : {}), error };
  capture?.(body);
  return sendJson(res, status, body);
}

async function readBody(req, limit) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > limit) {
      req.resume();
      throw new GatewayError(413, '请求体超过网关允许的大小');
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

function requestHeaders(req, clientIp, replacement, decoded = false) {
  const headers = headerSet(req.headers);
  delete headers.host;
  delete headers.expect;
  delete headers.forwarded;
  delete headers['x-forwarded-for'];
  delete headers['x-real-ip'];
  if (clientIp) {
    headers['x-forwarded-for'] = clientIp;
    headers['x-real-ip'] = clientIp;
  }
  if (replacement !== undefined) {
    headers['content-length'] = String(replacement.length);
  }
  if (decoded) delete headers['content-encoding'];
  return headers;
}

function proxy(req, res, url, signal, timeout, { replacement, decoded = false, web, clientIp, observe, onStreamError } = {}) {
  const send = url.protocol === 'https:' ? httpsRequest : httpRequest;
  const forwarded = requestHeaders(req, clientIp, replacement, decoded);
  delete forwarded['sec-websocket-protocol'];
  const options = { method: req.method, headers: forwarded, signal };
  if (web) {
    setNewApiWebHeaders(forwarded, req, web);
    if (url.protocol === 'https:') {
      const host = url.hostname.replace(/^\[|\]$/g, '');
      options.servername = isIP(host) ? '' : host;
    }
  }
  const started = Date.now();
  return new Promise((resolve, reject) => {
    let receivedHeaders = false;
    const out = send(url, options, (incoming) => {
      receivedHeaders = true;
      const headers = headerSet(incoming.headers);
      const streaming = headers['content-type']?.includes('text/event-stream') ?? false;
      observe({ duration_ms: Date.now() - started, status_code: incoming.statusCode, upstream_stream: streaming });
      delete headers[REQUEST_ID_HEADER];
      if (streaming) headers['x-accel-buffering'] = 'no';
      if (web && headers.location) headers.location = newApiWebLocation(headers.location, url, web.newApi);
      res.writeHead(incoming.statusCode, headers);
      incoming.once('error', (error) => {
        if (!signal.aborted && !res.destroyed) onStreamError(error);
      });
      pipeline(incoming, res).then(resolve, reject);
    });
    out.on('error', (error) => {
      if (!receivedHeaders && !signal.aborted) {
        const timeout = error.status === 504;
        observe({ duration_ms: Date.now() - started, status_code: timeout ? 504 : 502, outcome: timeout ? 'timeout' : 'error',
          ...errorFields(error, 'upstream_connection_error') });
      }
      reject(error);
    });
    out.setTimeout(timeout, () => out.destroy(new GatewayError(504, '连接 New API 超时', undefined, 'upstream_timeout')));
    if (replacement === undefined) req.pipe(out);
    else out.end(replacement);
  });
}

function relayUpgrade(req, socket, head, url, timeout, { clientIp, requestId, report }) {
  const send = url.protocol === 'https:' ? httpsRequest : httpRequest;
  const out = send(url, {
    method: req.method, headers: { ...requestHeaders(req, clientIp), connection: 'Upgrade', upgrade: 'websocket' },
  });
  socket.on('error', () => out.destroy());
  out.on('upgrade', (response, peer, firstBytes) => {
    report(101);
    const headers = [`${REQUEST_ID_HEADER}: ${requestId}`];
    for (let index = 0; index < response.rawHeaders.length; index += 2) {
      const name = response.rawHeaders[index];
      if (name.toLowerCase() !== REQUEST_ID_HEADER) headers.push(`${name}: ${response.rawHeaders[index + 1]}`);
    }
    socket.write(`HTTP/1.1 101 Switching Protocols\r\n${headers.join('\r\n')}\r\n\r\n`);
    if (firstBytes.length) socket.write(firstBytes);
    if (head.length) peer.write(head);
    socket.on('error', () => peer.destroy());
    peer.on('error', () => socket.destroy());
    socket.on('close', () => peer.destroy());
    peer.on('close', () => socket.destroy());
    socket.pipe(peer).pipe(socket);
  });
  out.on('response', (response) => {
    report(response.statusCode);
    const headers = headerSet(response.headers);
    headers[REQUEST_ID_HEADER] = requestId;
    const lines = Object.entries(headers).flatMap(([name, values]) => [values].flat().map((value) => name + ': ' + value));
    socket.write('HTTP/1.1 ' + response.statusCode + ' ' + response.statusMessage + '\r\n' + lines.join('\r\n') + '\r\nConnection: close\r\n\r\n');
    response.on('error', () => socket.destroy());
    response.pipe(socket);
  });
  out.on('error', (error) => {
    report(502, { ...errorFields(error, 'upstream_connection_error'), error_status_code: error.status });
    socket.end(`HTTP/1.1 502 Bad Gateway\r\n${REQUEST_ID_HEADER}: ${requestId}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  });
  socket.on('close', () => out.destroy());
  out.setTimeout(timeout, () => out.destroy(new GatewayError(504, '连接 New API WebSocket 超时', undefined, 'upstream_timeout')));
  out.end();
}

function fetchHeaders(response) {
  const headers = headerSet(Object.fromEntries(response.headers));
  // fetch 已经解压上游响应。
  delete headers['content-length'];
  delete headers['content-encoding'];
  delete headers['content-type'];
  delete headers[REQUEST_ID_HEADER];
  return headers;
}

function authorizationKey(header) {
  return typeof header === 'string' ? header.trim().replace(/^Bearer\s+/i, '') : '';
}

function incomingToken(req, url, upgrade) {
  const headers = headerSet(req.headers);
  const apiKey = typeof headers['x-api-key'] === 'string' ? headers['x-api-key'].trim() : '';
  let token = authorizationKey(headers.authorization);
  if (url.pathname === MCP_PATH) return /^Bearer\s+\S+$/i.test(String(headers.authorization ?? '').trim()) ? token : '';
  if (directPaths.has(url.pathname)) return token || apiKey;

  // 转发请求沿用 New API 的凭证优先顺序，校验它实际使用的密钥。
  let path;
  try { path = decodeURIComponent(url.pathname); }
  catch { throw new GatewayError(400, '请求路径编码无效'); }
  if (upgrade) {
    const protocol = String(headers['sec-websocket-protocol'] ?? '').split(',')
      .map((part) => part.trim()).find((part) => part.startsWith(WEB_SOCKET_KEY_PREFIX));
    token = protocol?.slice(WEB_SOCKET_KEY_PREFIX.length) || token;
  }
  if (path.includes('/v1/messages') || path.includes('/v1/models')) token = apiKey || token;
  if (path === '/v1/models' || path.startsWith('/v1/models/') || path.startsWith('/v1beta/models') || path.startsWith('/v1beta/openai/models')) {
    token = headers['x-goog-api-key'] || url.searchParams.get('key') || token;
  }
  if (!token || token === 'midjourney-proxy') token = authorizationKey(headers['mj-api-secret']);
  return token;
}

function newApiOwner(token) {
  if (typeof token !== 'string') return '';
  // New API 校验的是去掉 sk- 前缀与选渠道后缀的令牌。用同一规则统计联网用量。
  const [base] = token.replace(/^sk-/, '').split('-', 1);
  return base ? tokenOwner('sk-' + base) : '';
}

function retryAsStream(status, payload) {
  if (![400, 405, 422, 501].includes(status)) return false;
  let message = payload;
  try {
    const data = JSON.parse(payload);
    message = data?.error?.message ?? data?.message ?? payload;
  } catch { /* 纯文本错误也可能说明通道只支持流式。 */ }
  return /only.{0,45}stream|stream.{0,45}(?:required|must be|is mandatory|only supported)|non[- ]?stream.{0,55}(?:not support|not implement|unavailable)|仅支持.{0,10}流式|必须.{0,10}流式|不支持非流式/i.test(String(message).slice(0, 2000));
}

function withoutSearchBeta(headers) {
  const beta = headers['anthropic-beta'];
  if (!beta) return;
  const remaining = beta.toString().split(',').map((tag) => tag.trim()).filter((tag) => tag && !/^web-(search|fetch)-/.test(tag));
  if (remaining.length) headers['anthropic-beta'] = remaining.join(',');
  else delete headers['anthropic-beta'];
}

export function createGateway(settings, { fetchRequest = fetch, pageTransport, configurationStore, requestLogs,
  logger = createLogger(settings.logLevel) } = {}) {
  const environmentOwners = new Set(settings.gatewayApiKeys.map(tokenOwner));
  let routing = configurationStore ? materializeConfiguration(configurationStore.read().data, settings.adminKey) : {
    searchProviders: settings.searchProviders, searchOrder: settings.searchOrder,
    allowedOwners: environmentOwners, mcpOwners: environmentOwners,
    usageAdminOwners: new Set((settings.mcpUsageAdminKeys ?? []).map(tokenOwner)),
  };
  const runtime = { ...settings, ...routing };
  const usage = createUsageService(runtime, fetchRequest);
  const trafficLogger = settings.accessLog ? logger : logger.child({}, { level: 'silent' });
  function requestRecorder(fields) {
    const write = eventWriter(trafficLogger.child(fields));
    const history = requestLogs?.track(fields);
    function record(event) {
      write(event);
      history?.record(event);
    }
    return { record, history };
  }
  const limitDirectRequests = minuteLimiter(settings.directRate, '此令牌的独立网页请求已达到每分钟上限', 'direct_request_rate_limit');
  const searchBackend = createSearchService(runtime, fetchRequest, usage);
  const pageBackend = createPageService(settings, { ...pageTransport, extract: searchBackend.extract });
  const sites = createSiteService(settings, pageBackend.siteDocument);
  const codexSearch = createCodexSearch(settings.maxSearchCalls);
  const responsePending = new Map();
  const admin = settings.adminKey && configurationStore ? createAdminHandler({
    adminKey: settings.adminKey, store: configurationStore, searchBackend, usage, requestLogs, sendJson, readBody,
    mcp: { enabled: settings.mcpEnabled, path: MCP_PATH },
    applyRouting(next, { configureSearch = true } = {}) {
      if (configureSearch) {
        searchBackend.configure(next);
        usage.configure(next);
      }
      routing = next;
    },
  }) : null;
  function pendingKey(owner, responseId) {
    return JSON.stringify([owner, responseId]);
  }
  function applyPending(body, owner) {
    if (!owner || typeof body.previous_response_id !== 'string') return body;
    const key = pendingKey(owner, body.previous_response_id);
    const pending = responsePending.get(key);
    if (!pending) return body;
    if (pending.expires <= Date.now()) {
      responsePending.delete(key);
      return body;
    }
    const input = typeof body.input === 'string' ? [{ role: 'user', content: body.input }] : body.input;
    if (input != null && !Array.isArray(input)) return body;
    return { ...body, input: [...pending.outputs, ...(input ?? []).filter((item) =>
      item?.type !== 'function_call_output' || !pending.outputs.some((output) => output.call_id === item.call_id))] };
  }
  function webTools(record) {
    async function run(operation, owner, signal, work) {
      const started = performance.now();
      try {
        const result = await usage.track(owner, `web_${operation}`, work);
        record({ event: 'web.tool', operation, provider: result.provider, duration_ms: Math.round(performance.now() - started),
          outcome: result.cached ? 'cache_hit' : result.results?.length === 0 ? 'empty' : 'success',
          result_count: result.results?.length, format: result.format, truncated: result.truncated });
        return result;
      } catch (error) {
        const cause = signal?.aborted ? signal.reason : error;
        const cancelled = signal?.aborted && !(cause instanceof GatewayError);
        record({ event: 'web.tool', operation, duration_ms: Math.round(performance.now() - started),
          outcome: cancelled ? 'aborted' : 'error', status_code: cause?.status,
          ...errorFields(cause, cancelled ? 'request_aborted' : 'web_tool_failed') });
        throw error;
      }
    }
    return {
      searchService: { search: (query, options, signal) => run('search', options?.owner, signal,
        () => searchBackend.search(query, { ...options, observe: record }, signal)) },
      pages: { read: (url, options, signal) => run('fetch', options?.owner, signal,
        () => pageBackend.read(url, { ...options, observe: record }, signal)) },
    };
  }

  function recordUpstream(record, fields) {
    const { status_code: status, duration_ms: duration, outcome = status >= 400 ? 'error' : 'success' } = fields;
    usage.observeUpstream(duration, outcome === 'timeout' ? '超时' : status);
    record({ event: 'upstream.response', ...fields, outcome });
  }

  async function fetchNewApi(url, init, record, round, upstreamStreaming, signal) {
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(settings.upstreamTimeout)]);
    const started = Date.now();
    const observe = (fields) => recordUpstream(record, { model_round: round, upstream_stream: upstreamStreaming,
      duration_ms: Date.now() - started, ...fields });
    try {
      const response = await abortable(() => fetchRequest(url, { ...init, signal: deadline, redirect: 'manual' }), deadline);
      observe({ status_code: response.status });
      return { response, deadline };
    } catch (error) {
      if (signal.aborted && signal.reason?.status === 504) {
        observe({ status_code: 504, outcome: 'timeout', ...errorFields(signal.reason) });
      }
      signal.throwIfAborted();
      if (error.name === 'TimeoutError') {
        observe({ status_code: 504, outcome: 'timeout', ...errorFields(error, 'upstream_timeout') });
        throw new GatewayError(504, '连接 New API 超时', undefined, 'upstream_timeout');
      }
      observe({ status_code: 502, outcome: 'error', ...errorFields(error, 'upstream_connection_error') });
      throw new GatewayError(502, '无法连接 New API', undefined, 'upstream_connection_error');
    }
  }

  async function withinWebTime(signal, work) {
    const budget = new AbortController();
    const timer = setTimeout(() => budget.abort(new GatewayError(504, '联网请求超过总时限', undefined, 'web_request_timeout')),
      settings.webRequestTimeout);
    timer.unref();
    try { return await work(AbortSignal.any([signal, budget.signal])); }
    finally { clearTimeout(timer); }
  }

  async function modelWithSearch(req, res, url, original, plan, { owner, clientIp, started, record }, signal) {
    const { protocol } = plan;
    if (protocol === 'chat' && Number(original.n) > 1) throw new GatewayError(400, '搜索请求每次支持生成一个候选回答');
    if (protocol === 'responses' && (original.background === true || original.conversation != null)) {
      throw new GatewayError(400, '网页工具暂不支持 Responses 的后台任务或 conversation 参数，请使用普通 HTTP 对话请求');
    }
    const { searchService, pages } = webTools(record);
    const execution = createExecution(plan, searchService, pages, owner, signal);
    const modelUsage = Object.create(null);
    let request = plan.request;
    let useStream = settings.upstreamStream === 'always' || original.stream === true;
    let heartbeatStarted = false;
    for (let turn = 0; turn <= plan.maxCalls + 1; turn++) {
      let response;
      let deadline;
      let upstreamError;
      for (;;) {
        const body = { ...request, stream: useStream };
        if (!useStream && protocol === 'chat') delete body.stream_options;
        if (protocol === 'responses' && Array.isArray(body.include)) {
          body.include = body.include.filter((name) => name !== 'web_search_call.action.sources');
        }
        const data = Buffer.from(JSON.stringify(body));
        if (data.length > settings.bodyLimit) throw new GatewayError(413, '加上工具结果后的模型请求超过网关限制');
        const headers = requestHeaders(req, clientIp, data, true);
        headers['content-type'] = 'application/json';
        headers.accept = useStream ? 'text/event-stream' : 'application/json';
        delete headers['sec-websocket-protocol'];
        if (protocol === 'messages') withoutSearchBeta(headers);
        ({ response, deadline } = await fetchNewApi(url, { method: 'POST', headers, body: data }, record, turn + 1, useStream, signal));
        if (response.ok) break;
        try { upstreamError = await responseText(response, 1024 * 1024, deadline); }
        catch (error) {
          signal.throwIfAborted();
          if (deadline.aborted) throw new GatewayError(504, '读取 New API 响应超时', undefined, 'upstream_body_timeout');
          throw error;
        }
        if (useStream || !retryAsStream(response.status, upstreamError)) break;
        record({ event: 'upstream.stream_retry', model_round: turn + 1, status_code: response.status });
        useStream = true;
      }
      const responseHeaders = fetchHeaders(response);
      if (!response.ok) {
        if (res.headersSent) {
          throw new GatewayError(response.status, 'New API 续答失败（HTTP ' + response.status + '）', undefined, 'upstream_model_error');
        }
        res.writeHead(response.status, { ...responseHeaders, 'Content-Type': response.headers.get('content-type') ?? 'application/json' });
        res.end(upstreamError);
        return;
      }
      let reply;
      try {
        if (response.headers.get('content-type')?.toLowerCase().includes('text/event-stream')) {
          reply = await upstreamStream(protocol, response, settings.bodyLimit, deadline);
        } else {
          reply = JSON.parse(await responseText(response, settings.bodyLimit, deadline));
        }
      } catch (error) {
        signal.throwIfAborted();
        if (deadline.aborted || error.name === 'TimeoutError') {
          throw new GatewayError(504, '读取 New API 响应超时', undefined, 'upstream_body_timeout');
        }
        if (error instanceof GatewayError) throw error;
        throw new GatewayError(502, 'New API 未返回有效的 JSON 或服务器发送事件', undefined, 'invalid_upstream_response');
      }
      const expected = { chat: 'choices', messages: 'content', responses: 'output' }[protocol];
      if (!Array.isArray(reply?.[expected])) {
        throw new GatewayError(502, 'New API 返回了无法识别的模型响应', undefined, 'invalid_upstream_response');
      }
      totalUsage(modelUsage, reply.usage);
      const all = allCalls(protocol, reply);
      const calls = all.filter((call) => plan.specs.has(call.name));
      if (calls.length > 32 || calls.some((call) => typeof call.id !== 'string' || !call.id)) {
        throw new GatewayError(502, '模型返回了无效的网页工具调用', undefined, 'invalid_upstream_tool_call');
      }
      if (calls.length && turn > plan.maxCalls) {
        throw new GatewayError(502, '模型在工具调用结束后仍要求重复执行', undefined, 'upstream_tool_round_limit');
      }
      const interrupted = ['incomplete', 'failed', 'cancelled'].includes(reply.status) ||
        ['length', 'content_filter'].includes(reply.choices?.[0]?.finish_reason) || reply.stop_reason === 'max_tokens';
      if (original.stream === true && settings.sseHeartbeat && !heartbeatStarted && !interrupted && calls.length) {
        keepModelStreamAlive(res, responseHeaders, settings.sseHeartbeat, signal);
        heartbeatStarted = true;
      }
      for (const call of interrupted ? [] : calls) {
        const toolStarted = performance.now();
        await execution.run(call);
        const items = call.result.items ?? [call.result];
        const failed = items.filter((item) => item.error);
        record({ event: 'model.tool_call', operation: plan.specs.get(call.name).kind, model_round: turn + 1,
          duration_ms: Math.round(performance.now() - toolStarted), item_count: items.length, failed_count: failed.length,
          outcome: failed.length ? 'partial_error' : 'success', error_code: failed[0]?.errorCode });
      }
      if (interrupted || !calls.length || all.length !== calls.length) {
        // Responses 的上一轮存储在上游。混合回合还需要为被网关隐藏的函数补上结果。
        if (!interrupted && calls.length && protocol === 'responses' && original.store !== false && typeof reply.id === 'string') {
          const key = pendingKey(owner, reply.id);
          responsePending.delete(key);
          responsePending.set(key, { expires: Date.now() + PENDING_TTL, outputs: calls.map((call) =>
            ({ type: 'function_call_output', call_id: call.id, output: JSON.stringify(call.result) })) });
          if (responsePending.size > PENDING_LIMIT) responsePending.delete(responsePending.keys().next().value);
        }
        const completed = finishReply(plan, original, reply, execution.events, modelUsage, calls, owner);
        if (original.stream === true) {
          const elapsed = Math.round(performance.now() - started);
          usage.observeFirstEvent(elapsed);
          record({ event: 'model.first_event', duration_ms: elapsed, outcome: 'success' });
          writeModelStream(res, protocol, original, completed, responseHeaders);
        } else sendJson(res, response.status, completed, responseHeaders);
        return;
      }
      request = continueModel(plan, request, reply, calls, execution);
    }
  }

  const server = createServer(async (req, res) => {
    const started = performance.now();
    const requestId = randomUUID();
    res.setHeader(REQUEST_ID_HEADER, requestId);
    const clientIp = clientIpFor(req, settings.trustedProxies);
    const { record, history } = requestRecorder({ request_id: requestId, method: req.method,
      client_ip: settings.logClientIp && clientIp ? clientIp : undefined });
    record({ event: 'http.started' });
    const stop = new AbortController();
    const { signal } = stop;
    let route = 'unmatched';
    let protocol;
    let authorization;
    let streaming;
    let streamWithSearch = false;
    let requestBytes;
    let decodedRequestBytes;
    let failure;

    function complete(finished) {
      const status = res.headersSent ? res.statusCode : null;
      const effectiveStatus = failure?.status ?? status;
      const failed = failure !== undefined || (finished && status >= 400);
      const outcome = failed ? 'error' : finished ? 'success' : 'aborted';
      record({ event: 'http.request', route, protocol, authorization, streaming, status_code: status, outcome,
        duration_ms: Math.round(performance.now() - started), request_bytes: requestBytes, decoded_request_bytes: decodedRequestBytes,
        error_status_code: failure && effectiveStatus !== status ? effectiveStatus : undefined,
        error_code: failure?.fields.error_code ?? (outcome === 'aborted' ? 'connection_closed' : undefined),
        system_error_code: failure?.fields.system_error_code });
    }
    req.on('aborted', () => stop.abort());
    res.once('finish', () => complete(true));
    res.once('close', () => {
      if (res.writableFinished) return;
      stop.abort();
      complete(false);
    });
    const forward = (url, options) => proxy(req, res, url, signal, settings.upstreamTimeout, { ...options, clientIp,
      observe(fields) {
        if (fields.upstream_stream) streaming = true;
        if (fields.error_code) failure = { status: fields.status_code, fields };
        recordUpstream(record, fields);
      },
      onStreamError(error) {
        failure = { status: 502, fields: errorFields(error, 'upstream_stream_interrupted') };
      },
    });
    try {
      const requestUrl = gatewayUrl(req, settings);
      const path = requestUrl.pathname;
      if (isAdminPath(path)) {
        route = ADMIN_LOG_PATHS.has(path) ? path : '/gateway-admin/*';
        if (!admin) throw new GatewayError(404, '管理后台尚未启用');
        return await admin(req, res, path, signal, requestUrl.searchParams);
      }
      if (req.method === 'GET' && path === '/healthz') {
        route = '/healthz';
        return sendJson(res, 200, { status: 'ok', providers: routing.searchOrder });
      }
      if (path === MCP_PATH) {
        route = MCP_PATH;
        if (!settings.mcpEnabled) throw new GatewayError(404, '网关尚未启用 MCP');
        const candidate = tokenOwner(incomingToken(req, requestUrl));
        const owner = routing.mcpOwners.has(candidate) ? candidate : '';
        if (owner && req.method !== 'OPTIONS') authorization = 'accepted';
        return await withinWebTime(signal, (webSignal) => serveMcp(req, res, {
          allowedOrigins: settings.mcpAllowedOrigins,
          owner, signal: webSignal, ...webTools(record), sites, usage,
          maxCalls: settings.maxSearchCalls, showQuotas: routing.usageAdminOwners.has(owner),
          limit: limitDirectRequests,
          observe: record,
        }));
      }
      const url = upstreamUrl(settings.newApi, path, requestUrl.search);
      if (settings.newApiWebProxy && isNewApiWebRequest(req, requestUrl, settings)) {
        route = 'new_api_web';
        return await forward(url, { web: settings });
      }
      const modelProtocol = MODEL_ENDPOINTS.get(path);
      const direct = directPaths.has(path);
      route = modelProtocol || direct || KNOWN_PROXY_PATHS.has(path) ? path : 'new_api_forward';
      if (req.method === 'OPTIONS' && req.headers.origin && req.headers['access-control-request-method']) {
        return await forward(url);
      }
      protocol = modelProtocol;
      const token = incomingToken(req, requestUrl);
      const configuredOwner = tokenOwner(token);
      const allowed = routing.allowedOwners.has(configuredOwner);
      // 原生工具接口对未注册到网关的令牌保留 New API 的原有处理链路。
      const delegated = settings.newApiAuth && (!direct || (!allowed && NEW_API_TOOL_PATHS.has(path)));
      if (!allowed && (!delegated || routing.mcpOwners.has(configuredOwner))) {
        throw new GatewayError(401, AUTH_ERROR, undefined, 'gateway_auth_required');
      }
      authorization = delegated ? 'new_api' : 'accepted';
      const owner = delegated ? newApiOwner(token) : configuredOwner;
      if (req.method !== 'POST' || (!protocol && !direct) || (delegated && (direct || !owner))) {
        return await forward(url);
      }
      const raw = await readBody(req, settings.bodyLimit);
      requestBytes = raw.length;
      const encoding = String(req.headers['content-encoding'] ?? 'identity').toLowerCase().trim();
      let decoded = raw;
      if (encoding !== 'identity') {
        if (!Object.hasOwn(unpackBody, encoding)) throw new GatewayError(415, '网关只接受 gzip、br 或 deflate 请求压缩');
        try { decoded = await unpackBody[encoding](raw, { maxOutputLength: settings.bodyLimit }); }
        catch (error) {
          throw new GatewayError(error.code === 'ERR_BUFFER_TOO_LARGE' ? 413 : 400, '请求体无法按声明的格式解压，或解压后超过大小限制');
        }
        decodedRequestBytes = decoded.length;
      }
      let body;
      try { body = JSON.parse(decoded); } catch { /* 常规模型请求由 New API 返回原始参数错误。 */ }
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        if (direct) throw new GatewayError(400, '搜索请求体必须是 JSON 对象');
        return await forward(url, { replacement: raw });
      }
      if (direct) {
        history?.captureRequest(body, [token, req.headers['x-api-key'], settings.adminKey], routing.searchProviders);
        limitDirectRequests(owner);
        const result = await withinWebTime(signal, (webSignal) => directResult(path, body, {
          ...webTools(record), codexSearch, owner, signal: webSignal, maxCalls: settings.maxSearchCalls,
        }));
        if (typeof result === 'string') {
          history?.captureResponse(result, 'markdown');
          res.writeHead(200, { 'content-type': 'text/markdown; charset=utf-8' });
          return res.end(result);
        }
        history?.captureResponse(result);
        return sendJson(res, 200, result);
      }
      streaming = body.stream === true;
      const effective = protocol === 'responses' ? applyPending(body, owner) : body;
      const plan = searchPlan(protocol, effective, {
        autoSearch: settings.autoSearch, maxSearchCalls: settings.maxSearchCalls, searchOrder: routing.searchOrder,
      }, owner);
      if (plan?.active) {
        streamWithSearch = streaming;
        return await withinWebTime(signal, (webSignal) => modelWithSearch(req, res, url, body, plan,
          { owner, clientIp, started, record }, webSignal));
      }
      const modified = Boolean(plan) || effective !== body;
      const data = modified ? Buffer.from(JSON.stringify(plan?.request ?? effective)) : raw;
      if (data.length > settings.bodyLimit) throw new GatewayError(413, '加上工具结果后的模型请求超过网关限制');
      return await forward(url, { replacement: data, decoded: modified });
    } catch (error) {
      if (signal.aborted || res.destroyed || res.writableEnded) return;
      const status = error instanceof GatewayError ? error.status : 502;
      const fields = errorFields(error);
      failure ??= { status, fields };
      if (fields.error_code === 'gateway_auth_required' || fields.error_code === 'admin_auth_required') authorization = 'rejected';
      if (res.headersSent && !streamWithSearch) return res.destroy();
      if (status >= 500 && !(error instanceof GatewayError)) {
        logger.error({ event: 'gateway.error', request_id: requestId, route, ...fields }, '网关处理请求失败');
      }
      return fail(res, protocol, status, error instanceof GatewayError ? error.message : '网关请求处理失败',
        history?.captureResponse);
    }
  });
  server.on('upgrade', (req, socket, head) => {
    const started = performance.now();
    const requestId = randomUUID();
    const clientIp = clientIpFor(req, settings.trustedProxies);
    const { record } = requestRecorder({ request_id: requestId, method: req.method, route: 'new_api_websocket',
      client_ip: settings.logClientIp && clientIp ? clientIp : undefined });
    let reported = false;
    let connectedAt;
    let authorization;
    function report(status, fields = {}) {
      if (reported) return;
      reported = true;
      const now = performance.now();
      if (status === 101) connectedAt = now;
      record({ event: 'websocket.handshake', status_code: status, duration_ms: Math.round(now - started), authorization,
        outcome: status === 101 ? 'success' : 'error', ...fields });
    }
    socket.once('close', () => {
      if (connectedAt === undefined) return report(null, { outcome: 'aborted', error_code: 'connection_closed' });
      record({ event: 'websocket.closed', duration_ms: Math.round(performance.now() - connectedAt), outcome: 'closed' });
    });
    try {
      if (req.headers.upgrade?.toLowerCase() !== 'websocket') {
        report(null, { error_code: 'unsupported_upgrade' });
        return socket.destroy();
      }
      const url = gatewayUrl(req);
      if (url.pathname === MCP_PATH || isAdminPath(url.pathname)) {
        report(null, { error_code: 'upgrade_not_allowed' });
        return socket.destroy();
      }
      const owner = tokenOwner(incomingToken(req, url, true));
      if (!routing.allowedOwners.has(owner) && (!settings.newApiAuth || routing.mcpOwners.has(owner))) {
        authorization = 'rejected';
        report(401, { error_code: 'gateway_auth_required' });
        return socket.end(`HTTP/1.1 401 Unauthorized\r\n${REQUEST_ID_HEADER}: ${requestId}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
      }
      authorization = settings.newApiAuth ? 'new_api' : 'accepted';
      return relayUpgrade(req, socket, head, upstreamUrl(settings.newApi, url.pathname, url.search),
        settings.upstreamTimeout, { clientIp, requestId, report });
    } catch (error) {
      report(null, errorFields(error));
      socket.destroy();
    }
  });
  if (requestLogs) server.once('close', () => void requestLogs.close());
  return server;
}
