import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { createServer, get, request } from 'node:http';
import { test } from 'node:test';
import { gunzipSync, gzipSync } from 'node:zlib';
import { createLogger } from '../apps/gateway/src/observability/logger.js';
import { createGateway } from '../apps/gateway/src/http/server.js';
import { readSettings } from '../apps/gateway/src/config/settings.js';

const ARTICLE = 'https://news.example.org/release';
const NEXT = 'https://news.example.org/details';
const FACT = '正式生效日期为 2037 年 4 月 23 日';
const SNIPPET = '检索摘要只说发布日期将在公告正文中说明';
const HIT = { title: '系统公告', url: ARTICLE, content: SNIPPET };
const valid = new Set(['sk-alpha', 'sk-beta']);
const paths = { chat: '/v1/chat/completions', responses: '/v1/responses', messages: '/v1/messages' };
const MCP_CLIENT = { name: 'gateway-test', version: '1.0.0' };
const MCP_LEGACY_VERSION = '2025-11-25';
const MCP_MODERN_VERSION = '2026-07-28';
const MCP_TOOLS = ['web_search', 'web_fetch', 'web_crawl', 'web_map', 'web_usage'];

function json(res, value, status = 200) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(value));
}

async function local(t, handle) {
  const server = createServer(handle);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  return new URL('http://127.0.0.1:' + server.address().port);
}

function captureLogs(level = 'debug') {
  const events = [];
  const received = new EventEmitter();
  const logger = createLogger(level, { write(line) {
    const entry = JSON.parse(line);
    events.push(entry);
    received.emit('entry', entry);
  } });
  return {
    logger,
    events,
    forResponse: (response) => events.filter((entry) => entry.request_id === response.headers.get('x-web-gateway-id')),
    waitFor(predicate) {
      return events.find(predicate) ?? new Promise((resolve) => {
        received.on('entry', function check(entry) {
          if (!predicate(entry)) return;
          received.off('entry', check);
          resolve(entry);
        });
      });
    },
  };
}

async function fixture(t, overrides = {}) {
  const modelCalls = [];
  const searchCalls = [];
  const pageCalls = [];
  const upstreamPaths = [];
  const handlerErrors = [];
  const newApi = await local(t, async (req, res) => {
    try {
      upstreamPaths.push(req.url);
      if (req.method === 'OPTIONS') {
        res.writeHead(204, { 'access-control-allow-origin': req.headers.origin });
        return res.end();
      }
      const token = (req.url === paths.messages ? req.headers['x-api-key'] : '') || req.headers.authorization?.slice(7);
      if (!valid.has(token)) return json(res, { error: { message: '无效令牌' } }, 401);
      if (req.url === '/v1/models') {
        if (overrides.modelsStatus) return json(res, { error: { message: '模型列表不可用' } }, overrides.modelsStatus);
        return json(res, { object: 'list', data: [{ id: 'test-model' }] });
      }
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const raw = Buffer.concat(chunks);
      const body = JSON.parse(req.headers['content-encoding'] === 'gzip' ? gunzipSync(raw) : raw);
      const protocol = Object.keys(paths).find((kind) => paths[kind] === req.url);
      modelCalls.push({ protocol, body, headers: req.headers });
      if (overrides.model) return await overrides.model(res, protocol, body, modelCalls.length);
      return json(res, answer(protocol, '模型正常返回'));
    } catch (error) {
      handlerErrors.push(error);
      if (!res.headersSent) json(res, { error: { message: '模拟模型断言失败' } }, 500);
      else res.destroy();
    }
  });
  const site = await local(t, (req, res) => {
    if (overrides.site?.(req, res)) return;
    if (req.url === '/hang') {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.write('只发出一部分');
      return;
    }
    if (req.url === '/redirect' || req.url === '/internal') {
      res.writeHead(302, { location: req.url === '/internal' ? 'http://hidden.example.org/private' : NEXT });
      return res.end();
    }
    if (req.url === '/unavailable') {
      res.writeHead(503);
      return res.end();
    }
    if (req.url === '/binary') {
      res.writeHead(200, { 'Content-Type': 'application/pdf' });
      return res.end('模拟二进制文件');
    }
    if (req.url === '/oversize') {
      res.writeHead(200, { 'Content-Type': 'text/plain', 'Content-Encoding': 'gzip' });
      return res.end(gzipSync('x'.repeat(2 * 1024 * 1024 + 1)));
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><html><head><title>系统公告</title></head><body><nav>目录</nav>' +
      '<article><h1>发布说明</h1><p>' + FACT + '</p><a href="/details">详细说明</a>' +
      '<script>脚本不可进入正文</script></article></body></html>');
  });
  const settings = readSettings({
    NEW_API_BASE_URL: newApi.href, GATEWAY_API_KEYS: [...valid].join(','),
    TAVILY_API_KEY: '测试密钥', SEARCH_AUTO: 'off', ACCESS_LOG: 'off',
    FETCH_TIMEOUT_MS: '500', ...overrides.env,
  });
  const gateway = createGateway(settings, {
    logger: overrides.logger,
    fetchRequest: async (raw, init) => {
      const url = new URL(raw);
      if (url.origin === newApi.origin) return fetch(url, init);
      const body = init?.body ? JSON.parse(init.body) : null;
      const call = { url, init, body };
      searchCalls.push(call);
      return overrides.search?.(call, searchCalls.length) ?? Response.json({ results: [HIT] });
    },
    pageTransport: {
      resolver(host) {
        if (host === 'slow-dns.example.org') return new Promise(() => {});
        if (host === 'hidden.example.org') return [{ address: '93.184.216.34', family: 4 }, { address: '127.0.0.1', family: 4 }];
        return [{ address: '93.184.216.34', family: 4 }];
      },
      request(url, pin, signal) {
        assert.equal(pin.address, '93.184.216.34');
        pageCalls.push(url.href);
        return new Promise((resolve, reject) => {
          const req = get(new URL(url.pathname + url.search, site), { signal }, resolve);
          req.on('error', reject);
        });
      },
    },
  });
  gateway.listen(0, '127.0.0.1');
  await once(gateway, 'listening');
  const origin = 'http://127.0.0.1:' + gateway.address().port;
  t.after(() => {
    gateway.close(); gateway.closeAllConnections();
    assert.deepEqual(handlerErrors, []);
  });
  function post(path, body, options = {}) {
    const headers = { 'content-type': 'application/json', ...options.headers };
    if (options.token !== null) headers.authorization = 'Bearer ' + (options.token ?? 'sk-alpha');
    if (options.anthropic) headers['x-api-key'] = options.anthropic;
    let data = JSON.stringify({ model: 'test-model', ...body });
    if (options.gzip) { headers['content-encoding'] = 'gzip'; data = gzipSync(data); }
    return fetch(origin + path, { method: 'POST', body: data, headers, signal: options.signal });
  }
  return { origin, upstreamPaths, modelCalls, searchCalls, pageCalls, post };
}

function mcpPost(f, message, { token = 'sk-alpha', path = '/v1/mcp', headers = {}, modern = false } = {}) {
  const requestHeaders = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...headers };
  if (token) requestHeaders.Authorization = 'Bearer ' + token;
  if (modern) {
    requestHeaders['MCP-Protocol-Version'] = MCP_MODERN_VERSION;
    requestHeaders['Mcp-Method'] = message.method;
    if (message.method === 'tools/call') requestHeaders['Mcp-Name'] = message.params.name;
    message = { ...message, params: { ...message.params, _meta: {
      'io.modelcontextprotocol/protocolVersion': MCP_MODERN_VERSION,
      'io.modelcontextprotocol/clientInfo': MCP_CLIENT,
      'io.modelcontextprotocol/clientCapabilities': {},
    } } };
  }
  return fetch(f.origin + path, { method: 'POST', headers: requestHeaders, body: JSON.stringify({ jsonrpc: '2.0', ...message }) });
}

async function mcpResult(response) {
  assert.equal(response.status, 200);
  const body = await response.text();
  const data = response.headers.get('content-type').includes('text/event-stream')
    ? body.split('\n').filter((line) => /^data:\s*\{/.test(line)).at(-1).slice(5)
    : body;
  const message = JSON.parse(data);
  assert.equal(message.error, undefined, JSON.stringify(message.error));
  return message.result;
}

function tools(protocol) {
  if (protocol === 'responses') return [{ type: 'web_search' }];
  if (protocol === 'messages') return [{ name: 'web_search', type: 'web_search_20250305' },
    { name: 'web_fetch', type: 'web_fetch_20260309', citations: { enabled: true } }];
  return [
    ordinary(protocol, 'WebSearch', { query: { type: 'string' } }, ['query']),
    ordinary(protocol, 'WebFetch', { url: { type: 'string' } }, ['url']),
  ];
}

function ordinary(protocol, name, properties, required = Object.keys(properties)) {
  const parameters = { type: 'object', required, properties };
  if (protocol === 'messages') return { name, input_schema: parameters };
  if (protocol === 'responses') return { type: 'function', name, parameters };
  return { type: 'function', function: { name, parameters } };
}

function input(protocol, instructions, extra = {}) {
  const field = protocol === 'responses' ? 'input' : 'messages';
  return { [field]: [{ role: 'user', content: instructions }], ...extra };
}

function toolCalls(protocol, calls) {
  if (protocol === 'chat') return { id: 'chatcmpl-test', object: 'chat.completion', created: 1, model: 'test-model',
    choices: [{ index: 0, message: { role: 'assistant', content: null, tool_calls: calls.map(([name, args, id]) =>
      ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } })) }, finish_reason: 'tool_calls' }],
    usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 } };
  if (protocol === 'messages') return { id: 'msg_test', type: 'message', model: 'test-model', role: 'assistant', stop_reason: 'tool_use',
    content: calls.map(([name, args, id]) => ({ type: 'tool_use', name, input: args, id })), usage: { input_tokens: 2, output_tokens: 1 } };
  return { id: 'resp_test', object: 'response', model: 'test-model', status: 'completed', created_at: 1,
    output: calls.map(([name, args, id]) => ({ type: 'function_call', name, arguments: JSON.stringify(args), call_id: id, id: 'fc_' + id, status: 'completed' })),
    usage: { input_tokens: 2, output_tokens: 1, total_tokens: 3 } };
}

function answer(protocol, text) {
  const base = toolCalls(protocol, []);
  if (protocol === 'chat') base.choices = [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }];
  else if (protocol === 'messages') { base.content = [{ type: 'text', text }]; base.stop_reason = 'end_turn'; }
  else base.output = [{ id: 'msg_output', type: 'message', role: 'assistant', status: 'completed',
    content: [{ type: 'output_text', text, annotations: [] }] }];
  return base;
}

function modelStream(res, protocol, value) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  const frames = [];
  const frame = (data, type = data.type) => frames.push((type ? 'event: ' + type + '\r\n' : '') + 'data: ' + JSON.stringify(data) + '\r\n\r\n');
  if (protocol === 'chat') {
    const c = value.choices[0];
    const send = (delta, finish_reason = null) => frame({ id: value.id, model: value.model, created: 1, object: 'chat.completion.chunk',
      choices: [{ index: 0, delta, finish_reason }] });
    send({ role: 'assistant' });
    if (c.message.content) send({ content: c.message.content });
    for (const [index, call] of (c.message.tool_calls ?? []).entries()) {
      const { name, arguments: args } = call.function;
      send({ tool_calls: [{ index, id: call.id, type: 'function', function: { name, arguments: args.slice(0, 9) } }] });
      send({ tool_calls: [{ index, function: { arguments: args.slice(9) } }] });
    }
    send({}, c.finish_reason);
    frame({ choices: [], usage: value.usage });
    frames.push('data: [DONE]\r\n\r\n');
  } else if (protocol === 'messages') {
    frame({ type: 'message_start', message: { ...value, content: [], stop_reason: null, usage: { input_tokens: 2, output_tokens: 0 } } });
    for (const [index, block] of value.content.entries()) {
      const tool = block.type === 'tool_use';
      frame({ type: 'content_block_start', index, content_block: tool ? { ...block, input: {} } : { ...block, text: '' } });
      const data = tool ? JSON.stringify(block.input) : block.text;
      for (const part of [data.slice(0, 9), data.slice(9)]) frame({ type: 'content_block_delta', index,
        delta: tool ? { type: 'input_json_delta', partial_json: part } : { type: 'text_delta', text: part } });
      frame({ type: 'content_block_stop', index });
    }
    frame({ type: 'message_delta', delta: { stop_reason: value.stop_reason }, usage: { output_tokens: 1 } });
    frame({ type: 'message_stop' });
  } else {
    frame({ type: 'response.created', response: { ...value, status: 'in_progress', output: [], usage: null } });
    for (const [output_index, item] of value.output.entries()) {
      const tool = item.type === 'function_call';
      frame({ type: 'response.output_item.added', output_index, item: tool ? { ...item, arguments: '' } : item });
      if (tool) {
        frame({ type: 'response.function_call_arguments.delta', output_index, delta: item.arguments.slice(0, 9) });
        frame({ type: 'response.function_call_arguments.delta', output_index, delta: item.arguments.slice(9) });
      } else {
        frame({ type: 'response.output_item.done', output_index, item });
      }
    }
    frame({ type: 'response.completed', response: { ...value, output: [] } });
  }
  const wire = Buffer.from(frames.join(''));
  for (let i = 0; i < wire.length; i += 29) res.write(wire.subarray(i, i + 29));
  res.end();
}

for (const [protocol, path] of Object.entries(paths)) {
  const [searchName, fetchName] = protocol === 'chat' ? ['WebSearch', 'WebFetch'] : ['web_search', 'web_fetch'];
  for (const stream of [false, true]) {
    test(protocol + (stream ? ' 双端流式搜索后抓取正文' : ' 非流式客户端可接仅支持流式的上游'), async (t) => {
      let processed = 0;
      const f = await fixture(t, { model(res, kind, body) {
        if (!body.stream) return json(res, { error: { message: 'stream must be set to true' } }, 400);
        const context = JSON.stringify(body[kind === 'responses' ? 'input' : 'messages']);
        const names = body.tools?.map((tool) => tool.name ?? tool.function?.name) ?? [];
        if (++processed === 1) {
          assert.ok(names.includes(searchName));
          return modelStream(res, kind, toolCalls(kind, [[searchName, { query: '最新发布公告' }, 'call_search']]));
        }
        if (processed === 2) {
          assert.match(context, new RegExp(SNIPPET));
          assert.doesNotMatch(context, new RegExp(FACT));
          assert.ok(names.includes(fetchName));
          return modelStream(res, kind, toolCalls(kind, [[fetchName, { url: ARTICLE }, 'call_fetch']]));
        }
        assert.match(context, new RegExp(FACT));
        return modelStream(res, kind, answer(kind, '原文写明“' + FACT + '”。来源 ' + ARTICLE));
      } });
      const options = { tools: tools(protocol), stream, max_tokens: 2048 };
      if (stream && protocol === 'chat') options.stream_options = { include_usage: true };
      if (protocol === 'responses') options.include = ['web_search_call.action.sources'];
      const response = await f.post(path, input(protocol, '查最新公告，再打开原文以确认日期', options));
      const output = await response.text();
      assert.equal(response.status, 200, output);
      assert.match(output, new RegExp(FACT));
      assert.match(output, new RegExp(ARTICLE));
      assert.equal(f.searchCalls.length, 1);
      assert.deepEqual(f.pageCalls, [ARTICLE]);
      assert.equal(f.modelCalls.length, stream ? 3 : 4);
      assert.ok(response.headers.get('x-web-gateway-id'));
      if (stream) {
        assert.match(response.headers.get('content-type'), /text\/event-stream/);
        assert.match(output, protocol === 'chat' ? /\[DONE\]/ : protocol === 'messages' ? /event: message_stop/ : /event: response.completed/);
      }
      assert.match(output, protocol === 'messages' ? /web_search_result_location/ : /url_citation/);
      if (protocol === 'messages') assert.match(output, /char_location/);
      if (protocol === 'responses') assert.match(output, /"sources":\[/);
    });
  }
}

test('四渠道按序回退、鉴权、冷却、共享同令牌的两种鉴权格式并隔离其他令牌', async (t) => {
  const f = await fixture(t, {
    env: { BRAVE_SEARCH_API_KEY: 'brave-test', EXA_API_KEY: 'exa-test', SEARXNG_URL: 'https://search.example.org', SEARXNG_TOKEN: 'searx-test' },
    search({ url, init, body }) {
      if (url.hostname === 'api.tavily.com') return new Response('', { status: 429, headers: { 'retry-after': '60' } });
      if (url.hostname === 'api.search.brave.com') {
        assert.equal(init.headers['X-Subscription-Token'], 'brave-test');
        return Response.json({ web: { results: [{ url: 'http://127.0.0.1/' }] } });
      }
      if (url.hostname === 'api.exa.ai') {
        assert.equal(init.headers['x-api-key'], 'exa-test');
        assert.deepEqual(body.includeDomains, ['example.org']);
        return new Response('', { status: 503 });
      }
      assert.equal(init.headers.Authorization, 'Bearer searx-test');
      assert.equal(url.searchParams.get('format'), 'json');
      return Response.json({ results: [HIT] });
    },
  });
  const b = { query: '最新公告', allowed_domains: ['example.org'] };
  assert.equal((await f.post('/v1/search', b, { token: null })).status, 401);
  assert.equal((await f.post('/v1/search', b, { token: 'sk-invalid' })).status, 401);
  assert.equal(f.searchCalls.length, 0);
  const result = await (await f.post('/v1/search', b)).json();
  assert.equal(result.provider, 'searxng');
  assert.deepEqual(f.searchCalls.map(({ url }) => url.hostname), ['api.tavily.com', 'api.search.brave.com', 'api.exa.ai', 'search.example.org']);
  const cached = { ...b, external_web_access: false };
  assert.equal((await (await f.post('/v1/search', cached, { token: null, anthropic: 'sk-alpha' })).json()).cached, true);
  assert.deepEqual((await (await f.post('/v1/search', cached, { token: 'sk-beta' })).json()).results, []);
  await f.post('/v1/search', { ...b, query: '不同关键词' });
  assert.equal(f.searchCalls.filter(({ url }) => url.hostname === 'api.tavily.com').length, 1);
});

test('多枚配置密钥可独立使用，搜索和抓取不向 New API 查询模型列表', async (t) => {
  const f = await fixture(t, {
    env: { GATEWAY_API_KEYS: ' sk-alpha, web-only ,sk-alpha, ' },
    modelsStatus: 503,
  });
  const rejected = await f.post('/v1/search', { query: '公告' }, { token: 'alpha' });
  assert.equal(rejected.status, 401);
  assert.equal(f.searchCalls.length, 0);

  const search = await f.post('/v1/search', { query: '公告' });
  assert.equal(search.status, 200);
  assert.equal((await search.json()).results[0].url, ARTICLE);
  const page = await f.post('/v1/fetch', { url: ARTICLE }, { token: null, anthropic: 'web-only' });
  assert.equal(page.status, 200);
  assert.match((await page.json()).content, new RegExp(FACT));
  assert.deepEqual(f.upstreamPaths, []);

  const models = await fetch(f.origin + '/v1/models', { headers: { Authorization: 'Bearer sk-alpha' } });
  assert.equal(models.status, 503);
  assert.deepEqual(f.upstreamPaths, ['/v1/models']);
});

test('普通转发和网页工具回合统一校验网关密钥', async (t) => {
  const f = await fixture(t, { env: { GATEWAY_API_KEYS: 'sk-alpha,web-only' } });
  assert.equal((await f.post(paths.chat, input('chat', '你好'), { token: 'sk-beta' })).status, 401);
  assert.equal((await f.post(paths.responses, input('responses', '查公告', { tools: tools('responses') }),
    { token: 'sk-beta' })).status, 401);
  assert.equal((await f.post(paths.messages, input('messages', '你好'), { anthropic: 'sk-beta' })).status, 401);
  assert.equal((await fetch(f.origin + '/v1/models?key=sk-beta', {
    headers: { Authorization: 'Bearer sk-alpha' },
  })).status, 401);
  assert.equal((await fetch(f.origin + '/v1/%6dodels?key=sk-beta', {
    headers: { Authorization: 'Bearer sk-alpha' },
  })).status, 401);
  assert.equal((await fetch(f.origin + '/v1/models')).status, 401);
  assert.equal((await fetch(f.origin + '/healthz')).status, 200);
  assert.deepEqual(f.upstreamPaths, []);
  assert.deepEqual(f.searchCalls, []);

  const preflight = await fetch(f.origin + paths.chat, {
    method: 'OPTIONS', headers: { Origin: 'https://client.example.org', 'Access-Control-Request-Method': 'POST' },
  });
  assert.equal(preflight.status, 204);
  assert.equal((await f.post(paths.chat, input('chat', '你好'))).status, 200);
  assert.equal(f.modelCalls[0].headers.authorization, 'Bearer sk-alpha');
  const upstreamRejected = await f.post(paths.chat, input('chat', '你好'), { token: 'web-only' });
  assert.equal(upstreamRejected.status, 401);
  assert.equal((await upstreamRejected.json()).error.message, '无效令牌');
});

test('委托 New API 鉴权时旧令牌可联网，网关独立工具仍单独鉴权', async (t) => {
  const f = await fixture(t, { env: { NEW_API_AUTH: 'on', GATEWAY_API_KEYS: 'web-only', SEARCH_AUTO: 'intent' }, model(res, protocol, body) {
    if (!protocol) return json(res, { native: true });
    if (protocol === 'messages') return modelStream(res, protocol, answer(protocol, '测试原生流式消息'));
    const result = body.messages.find(({ role }) => role === 'tool');
    if (result) {
      assert.equal(JSON.parse(result.content).provider, 'tavily');
      return json(res, answer(protocol, '测试续答'));
    }
    const name = body.tools.find((tool) => tool.function?.name === 'web_search')?.function.name;
    assert.equal(name, 'web_search');
    return json(res, toolCalls(protocol, [[name, { query: '测试旧令牌搜索' }, 'old-key-search']]));
  } });
  const searchBody = input('chat', '请联网搜索发布公告');
  const denied = await f.post(paths.chat, searchBody, { token: 'invalid' });
  assert.equal(denied.status, 401);
  assert.equal((await denied.json()).error.message, '无效令牌');
  assert.equal(f.searchCalls.length, 0);

  const response = await f.post(paths.chat, searchBody);
  assert.equal(response.status, 200);
  assert.equal((await response.json()).choices[0].message.content, '测试续答');
  assert.equal(f.searchCalls.length, 1);
  assert.deepEqual(f.upstreamPaths, [paths.chat, paths.chat, paths.chat]);
  assert.ok(f.modelCalls.every(({ headers }) => headers.authorization === 'Bearer sk-alpha'));
  assert.equal((await fetch(f.origin + '/v1/models', { headers: { Authorization: 'Bearer sk-beta' } })).status, 200);

  const messages = await f.post(paths.messages, input('messages', '普通对话', { stream: true }), { anthropic: 'sk-beta', token: null });
  assert.equal(messages.status, 200);
  assert.match(messages.headers.get('content-type'), /text\/event-stream/);
  assert.match(await messages.text(), /测试原生流式消息/);
  assert.equal(f.modelCalls.at(-1).headers['x-api-key'], 'sk-beta');

  assert.equal((await f.post('/v1/search', { query: '测试网关独立接口' })).status, 401);
  const originalTool = await f.post('/v1/tools/search', { query: '测试 New API 原生接口' });
  assert.deepEqual(await originalTool.json(), { native: true });
  const directTool = await f.post('/v1/tools/search', { query: '测试网关原生兼容接口' }, { token: 'web-only' });
  assert.equal((await directTool.json()).results[0].url, ARTICLE);
  assert.equal(f.searchCalls.length, 2);
});

test('多个公开入口保留各自域名，可信前置代理才能传递 HTTPS 协议', async (t) => {
  const received = [];
  const upstream = await local(t, (req, res) => {
    received.push(req.headers);
    json(res, { success: true });
  });
  async function gateway(trusted) {
    const settings = readSettings({ NEW_API_BASE_URL: upstream.href, NEW_API_WEB_PROXY: 'on', NEW_API_AUTH: 'on',
      NEW_API_PUBLIC_URLS: 'https://one.example.org, https://two.example.org/,http://new-api:3000',
      GATEWAY_TRUSTED_PROXIES: trusted, ACCESS_LOG: 'off' });
    const server = createGateway(settings);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => { server.close(); server.closeAllConnections(); });
    return `http://127.0.0.1:${server.address().port}/api/status`;
  }
  function browse(url, host) {
    return new Promise((resolve, reject) => {
      const req = get(url, { headers: {
        Host: host, 'X-Forwarded-Proto': 'https', 'X-Forwarded-Host': 'other.example.org',
      } }, (res) => {
        res.resume();
        res.once('end', () => resolve(res.statusCode));
        res.once('error', reject);
      });
      req.once('error', reject);
    });
  }

  const proxy = await gateway('127.0.0.1');
  for (const host of ['one.example.org', 'two.example.org']) {
    assert.equal(await browse(proxy, host), 200);
    assert.equal(received.at(-1).host, host);
    assert.equal(received.at(-1)['x-forwarded-host'], host);
    assert.equal(received.at(-1)['x-forwarded-proto'], 'https');
  }
  assert.equal(await browse(proxy, 'other.example.org'), 400);

  const direct = await gateway('none');
  assert.equal(await browse(direct, 'one.example.org'), 400);
  assert.equal(await browse(direct, 'new-api:3000'), 200);
  assert.equal(received.at(-1).host, 'new-api:3000');
  assert.equal(received.at(-1)['x-forwarded-proto'], 'http');
  assert.equal(received.length, 3);
});

test('同域名代理 New API 页面、资源和会话，模型和网关后台使用各自鉴权', async (t) => {
  const publicOrigin = 'https://gateway.example.org';
  const recorded = [];
  const upstream = await local(t, async (req, res) => {
    recorded.push({ path: req.url, headers: req.headers });
    if (req.url === '/api/user/login') {
      assert.equal(req.headers.origin, publicOrigin);
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      assert.deepEqual(JSON.parse(Buffer.concat(chunks).toString()), { username: '测试账户', password: '测试输入' });
      res.setHeader('Set-Cookie', ['session=fixture; Path=/; HttpOnly', 'refresh=fixture; Path=/api/user/auth; Secure; HttpOnly']);
      return json(res, { success: true });
    }
    if (req.url === '/api/user/self') {
      if (req.headers.cookie !== 'session=fixture') return json(res, { success: false, message: '请先登录' }, 403);
      return json(res, { success: true, data: { role: '测试管理员' } });
    }
    if (req.url === '/api/redirect') {
      res.writeHead(302, { Location: new URL('/sign-in?next=%2Fdashboard#login', upstream).href });
      return res.end();
    }
    if (req.url === '/api/oauth/fixture') {
      res.writeHead(302, { Location: 'https://identity.example.org/authorize' });
      return res.end();
    }
    if (req.url === '/pg/chat/completions') {
      req.resume();
      return json(res, { success: req.headers.cookie === 'session=fixture' });
    }
    if (req.url.startsWith('/v1/tasks/demo/artifacts/video/content')) {
      const ok = new URL(req.url, upstream).searchParams.get('access') === '测试签名';
      return json(res, { ok }, ok ? 200 : 404);
    }
    if (req.url === '/v1/models') return json(res, { data: [{ id: 'test-model' }] });
    if (req.url === '/static/js/index.js') {
      res.writeHead(200, { 'Content-Type': 'text/javascript' });
      return res.end('/* 测试后台资源 */');
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end('New API 后台测试页面');
  });
  const settings = readSettings({ NEW_API_BASE_URL: upstream.href, NEW_API_WEB_PROXY: 'on', NEW_API_PUBLIC_URL: publicOrigin,
    GATEWAY_API_KEYS: 'sk-test-model', ACCESS_LOG: 'off' });
  const server = createGateway(settings);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  const gateway = 'http://127.0.0.1:' + server.address().port;
  const browse = (path, init) => fetch(gateway + path, init);
  const html = { headers: { Accept: 'text/html' } };

  for (const path of ['/', '/sign-in', '/console', '/dashboard', '/models', '/system-settings/site', '/forbidden']) {
    assert.equal(await (await browse(path, html)).text(), 'New API 后台测试页面');
  }
  const staticJs = await browse('/static/js/index.js');
  assert.match(staticJs.headers.get('content-type'), /javascript/);
  assert.match(await staticJs.text(), /测试后台资源/);

  const login = await browse('/api/user/login', { method: 'POST', headers: {
    Origin: publicOrigin, 'Content-Type': 'application/json', 'X-Forwarded-Host': 'unexpected.example.org',
    'X-Forwarded-Proto': 'http', Forwarded: 'host=unexpected.example.org',
  }, body: JSON.stringify({ username: '测试账户', password: '测试输入' }) });
  assert.deepEqual(login.headers.getSetCookie(), ['session=fixture; Path=/; HttpOnly', 'refresh=fixture; Path=/api/user/auth; Secure; HttpOnly']);
  assert.equal(recorded.at(-1).headers.host, 'gateway.example.org');
  assert.equal(recorded.at(-1).headers['x-forwarded-host'], 'gateway.example.org');
  assert.equal(recorded.at(-1).headers['x-forwarded-proto'], 'https');
  assert.equal(recorded.at(-1).headers.forwarded, undefined);

  assert.equal((await browse('/api/user/self')).status, 403);
  const session = { Cookie: 'session=fixture', 'New-Api-User': '7' };
  assert.equal((await (await browse('/api/user/self', { headers: session })).json()).data.role, '测试管理员');
  assert.equal(recorded.at(-1).headers['new-api-user'], '7');
  const playground = await browse('/pg/chat/completions', { method: 'POST', headers: session, body: '{}' });
  assert.equal((await playground.json()).success, true);

  const redirect = { redirect: 'manual' };
  assert.equal((await browse('/api/redirect', redirect)).headers.get('location'), '/sign-in?next=%2Fdashboard#login');
  assert.equal((await browse('/api/oauth/fixture', redirect)).headers.get('location'), 'https://identity.example.org/authorize');

  const content = '/v1/tasks/demo/artifacts/video/content';
  assert.equal((await (await browse(content + '?access=' + encodeURIComponent('测试签名'))).json()).ok, true);
  assert.equal((await browse(content + '?access=fixture', { method: 'HEAD' })).status, 404);

  const count = recorded.length;
  assert.equal((await browse('/models', { headers: { Accept: 'application/json' } })).status, 401);
  assert.equal((await browse('/v1/models', html)).status, 401);
  assert.equal((await browse('/v1/chat/completions', { method: 'POST', headers: session, body: '{}' })).status, 401);
  assert.equal((await browse('/console/mj/image/example', html)).status, 401);
  assert.equal((await browse('/gateway-admin')).status, 404);
  for (const path of ['/dashboard/billing/usage', '/dashboard/billing/subscription', '/api/v3/contents/generations/tasks',
    '/api/v1/tasks/demo', '/api/common/v3/get_result_v2', '/api/usage/token/', '/api/log/token', content]) {
    assert.equal((await browse(path, html)).status, 401, path);
  }
  assert.equal((await browse('/api/common/v3/submit_task_v2', { method: 'POST', body: '{}' })).status, 401);
  assert.equal(recorded.length, count);
  assert.equal((await browse('/api/mj/self')).status, 200);
  assert.equal((await browse('/dashboard/billing/usage', { headers: { Authorization: 'Bearer sk-test-model' } })).status, 200);
  assert.equal((await (await browse('/models', { headers: { Authorization: 'Bearer sk-test-model' } })).json()).data[0].id, 'test-model');
  assert.equal(recorded.at(-1).path, '/v1/models');
});

test('仅在开启公开图片转发时按 New API 原生入口读取 Midjourney 图片', async (t) => {
  const f = await fixture(t, { env: { NEW_API_WEB_PROXY: 'on', NEW_API_PUBLIC_MJ_IMAGES: 'on' } });
  await fetch(f.origin + '/mj/image/demo').then((response) => response.text());
  assert.deepEqual(f.upstreamPaths, ['/mj/image/demo']);
  assert.equal((await fetch(f.origin + '/mj/task/demo/fetch')).status, 401);
  assert.deepEqual(f.upstreamPaths, ['/mj/image/demo']);
});

test('New API 网页代理默认关闭', async (t) => {
  const f = await fixture(t);
  assert.equal((await fetch(f.origin + '/dashboard', { headers: { Accept: 'text/html' } })).status, 401);
  assert.equal((await fetch(f.origin + '/api/user/login', { method: 'POST' })).status, 401);
  assert.deepEqual(f.upstreamPaths, []);
});

test('普通转发和网页工具回合按可信代理链传递同一客户端地址', async (t) => {
  const forged = { Forwarded: 'for=198.51.100.60', 'X-Real-IP': '198.51.100.60',
    'X-Forwarded-For': '198.51.100.60, 2001:db8::42, 192.0.2.10' };
  const direct = await fixture(t);
  const response = await direct.post(paths.chat, input('chat', '直接请求'), { headers: forged });
  assert.equal(response.status, 200);
  await response.json();
  assert.equal(direct.modelCalls[0].headers['x-forwarded-for'], '127.0.0.1');
  assert.equal(direct.modelCalls[0].headers['x-real-ip'], '127.0.0.1');
  assert.equal(direct.modelCalls[0].headers.forwarded, undefined);

  const behindProxy = await fixture(t, { env: { GATEWAY_TRUSTED_PROXIES: '::ffff:127.0.0.1/128,192.0.2.0/28' } });
  for (const toolsList of [[], tools('chat')]) {
    const forwarded = await behindProxy.post(paths.chat, input('chat', '可信代理请求', { tools: toolsList }), { headers: forged });
    assert.equal(forwarded.status, 200);
    await forwarded.json();
    const { headers } = behindProxy.modelCalls.at(-1);
    assert.equal(headers['x-forwarded-for'], '2001:db8::42');
    assert.equal(headers['x-real-ip'], '2001:db8::42');
    assert.equal(headers.forwarded, undefined);
  }
});

test('MCP 默认关闭，启用后校验网关令牌和浏览器来源', async (t) => {
  const defaults = await fixture(t);
  const list = { id: 1, method: 'tools/list' };
  assert.equal((await mcpPost(defaults, list)).status, 404);
  assert.deepEqual(defaults.upstreamPaths, []);

  const origin = 'https://client.example.org';
  const enabled = await fixture(t, { env: { MCP_ENABLED: 'on', MCP_ALLOWED_ORIGINS: origin + '/' } });
  const unauthorized = await mcpPost(enabled, list, { token: null });
  assert.equal(unauthorized.status, 401);
  assert.match(unauthorized.headers.get('www-authenticate'), /^Bearer/);
  assert.equal((await mcpPost(enabled, list, { token: 'sk-outside' })).status, 401);
  assert.equal((await mcpPost(enabled, list, { token: null, path: '/mcp?key=sk-alpha' })).status, 401);
  assert.equal((await mcpPost(enabled, list, { headers: { Origin: 'https://outside.example.org' } })).status, 403);

  const preflight = await fetch(enabled.origin + '/v1/mcp', {
    method: 'OPTIONS', headers: { Origin: origin, 'Access-Control-Request-Method': 'POST' },
  });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('access-control-allow-origin'), origin);
  assert.match(preflight.headers.get('access-control-allow-headers'), /Authorization/);
  const names = await mcpPost(enabled, list, { path: '/mcp', headers: { Origin: origin } });
  assert.equal(names.headers.get('access-control-allow-origin'), origin);
  assert.deepEqual((await mcpResult(names)).tools.map(({ name }) => name), MCP_TOOLS);
  assert.deepEqual(enabled.upstreamPaths, []);
});

test('MCP 完成旧版握手，使用同一搜索密钥池和网页正文服务', async (t) => {
  const f = await fixture(t, {
    env: { MCP_ENABLED: 'on', TAVILY_API_KEY: '', TAVILY_API_KEYS: 'test-a,test-b' },
    search: (call, count) => count === 1 ? new Response(null, { status: 432 }) : Response.json({ results: [HIT] }),
  });
  const init = await mcpPost(f, { id: 1, method: 'initialize', params: {
    protocolVersion: MCP_LEGACY_VERSION, capabilities: {}, clientInfo: MCP_CLIENT,
  } });
  assert.equal(init.headers.get('mcp-session-id'), null);
  const info = await mcpResult(init);
  assert.equal(info.protocolVersion, MCP_LEGACY_VERSION);
  assert.equal(info.serverInfo.name, 'search-gateway');
  assert.ok(info.capabilities.tools);
  assert.equal((await mcpPost(f, { method: 'notifications/initialized' })).status, 202);

  const { tools: availableTools } = await mcpResult(await mcpPost(f, { id: 2, method: 'tools/list' }));
  assert.deepEqual(availableTools.map(({ name }) => name), MCP_TOOLS);
  assert.deepEqual(availableTools[0].inputSchema.required, ['query']);
  assert.deepEqual(availableTools[1].inputSchema.oneOf, [{ required: ['url'] }, { required: ['urls'] }]);
  const query = { query: '查找系统公告', max_results: 2 };
  const search = await mcpResult(await mcpPost(f, { id: 3, method: 'tools/call', params: { name: 'web_search', arguments: query } }));
  assert.equal(search.structuredContent.provider, 'tavily');
  assert.equal(search.structuredContent.results[0].url, ARTICLE);
  assert.deepEqual(JSON.parse(search.content[0].text), search.structuredContent);
  assert.deepEqual(f.searchCalls.map(({ init }) => new Headers(init.headers).get('authorization')), ['Bearer test-a', 'Bearer test-b']);

  const cached = await (await f.post('/v1/search', query)).json();
  assert.equal(cached.cached, true);
  assert.equal(f.searchCalls.length, 2);
  const page = await mcpResult(await mcpPost(f, { id: 4, method: 'tools/call', params: { name: 'web_fetch', arguments: { url: ARTICLE } } }));
  assert.match(page.structuredContent.content, new RegExp(FACT));
  assert.deepEqual(f.pageCalls, [ARTICLE]);
  assert.deepEqual(f.upstreamPaths, []);
});

test('MCP 新版请求遵守网页地址限制及共享的独立调用频率上限', async (t) => {
  const f = await fixture(t, { env: { MCP_ENABLED: 'on', DIRECT_REQUESTS_PER_MINUTE: '2' } });
  const list = await mcpResult(await mcpPost(f, { id: 1, method: 'tools/list' }, { modern: true }));
  assert.deepEqual(list.tools.map(({ name }) => name), MCP_TOOLS);

  const restricted = await mcpResult(await mcpPost(f, { id: 2, method: 'tools/call', params: {
    name: 'web_fetch', arguments: { url: 'http://127.0.0.1/private' },
  } }, { modern: true }));
  assert.equal(restricted.isError, true);
  assert.equal(restricted.structuredContent.status, 403);
  assert.equal((await f.post('/v1/search', { query: '查找公告' })).status, 200);

  const limited = await mcpResult(await mcpPost(f, { id: 3, method: 'tools/call', params: {
    name: 'web_search', arguments: { query: '另一条搜索' },
  } }, { modern: true }));
  assert.equal(limited.isError, true);
  assert.equal(limited.structuredContent.status, 429);
  assert.equal(f.searchCalls.length, 1);
  assert.deepEqual(f.pageCalls, []);
  assert.deepEqual(f.upstreamPaths, []);
});

test('只配置搜索渠道时，MCP 也能批量取页、抓取站点、列出站点地图和查询用量', async (t) => {
  const siteOrigin = 'https://news.example.org';
  const f = await fixture(t, {
    env: { MCP_ENABLED: 'on', SEARCH_ORDER: 'searxng', SEARXNG_URL: 'https://search.example.org' },
    site(req, res) {
      switch (req.url) {
        case '/robots.txt':
          res.writeHead(200, { 'Content-Type': 'text/plain' });
          res.end('User-agent: SearchGateway\nDisallow: /blocked\nSitemap: ' + siteOrigin + '/site-index.xml');
          return true;
        case '/site-index.xml':
          res.writeHead(200, { 'Content-Type': 'application/xml' });
          res.end(`<sitemapindex><sitemap><loc>${siteOrigin}/listed.xml.gz</loc></sitemap></sitemapindex>`);
          return true;
        case '/sitemap.xml':
          res.writeHead(404);
          res.end();
          return true;
        case '/listed.xml.gz':
          res.writeHead(200, { 'Content-Type': 'application/gzip' });
          res.end(gzipSync(`<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
            <url><loc>${siteOrigin}/only-in-sitemap</loc></url><url><loc>${siteOrigin}/blocked</loc></url>
            <url><loc>https://elsewhere.example.org/outside</loc></url></urlset>`));
          return true;
        case '/release':
          res.writeHead(200, { 'Content-Type': 'text/html' });
          res.end(`<html><body><nav><a href="/menu">栏目</a></nav><main><p>${FACT}</p>
            <a href="/move">跳转</a><a href="/blocked">禁止抓取</a>
            <a href="https://elsewhere.example.org/outside">站外</a></main></body></html>`);
          return true;
        case '/move':
          res.writeHead(302, { Location: '/blocked' });
          res.end();
          return true;
        default:
          return false;
      }
    },
  });
  let id = 0;
  const call = async (name, args) => (await mcpResult(await mcpPost(f, {
    id: ++id, method: 'tools/call', params: { name, arguments: args },
  }, { modern: true }))).structuredContent;

  const search = await call('web_search', { query: '站点公告' });
  assert.equal(search.provider, 'searxng');
  assert.equal(f.searchCalls[0].url.hostname, 'search.example.org');
  assert.equal((await (await f.post('/v1/search', { query: '站点公告' })).json()).cached, true);

  const batch = await call('web_fetch', { urls: [ARTICLE, siteOrigin + '/unavailable'], format: 'text' });
  assert.match(batch.results[0].content, new RegExp(FACT));
  assert.equal(batch.results[1].status, 422);
  const invalid = await mcpPost(f, { id: ++id, method: 'tools/call', params: {
    name: 'web_fetch', arguments: { url: ARTICLE, urls: [ARTICLE] },
  } }, { modern: true });
  assert.match(await invalid.text(), /请提供 url 或 urls 中的一项/);

  const crawl = await call('web_crawl', { url: ARTICLE, max_pages: 3, max_depth: 1 });
  assert.equal(crawl.pages_visited, 3);
  assert.deepEqual(crawl.results.map(({ url }) => url), [ARTICLE, siteOrigin + '/menu']);
  assert.match(crawl.results[0].content, new RegExp(FACT));
  assert.equal(crawl.errors[0].status, 403);

  const map = await call('web_map', { url: ARTICLE, max_pages: 1 });
  assert.ok(map.urls.includes(siteOrigin + '/only-in-sitemap'));
  assert.ok(map.urls.includes(siteOrigin + '/menu'));
  assert.ok(map.urls.every((url) => url.startsWith(siteOrigin + '/') && !url.endsWith('/blocked')));
  assert.ok(f.pageCalls.includes(siteOrigin + '/listed.xml.gz'));
  assert.ok(f.pageCalls.every((url) => url.startsWith(siteOrigin + '/') && !url.endsWith('/blocked')));

  const usage = await call('web_usage', {});
  assert.deepEqual(usage.tools.web_search, { calls: 2, succeeded: 2, failed: 0, cache_hits: 1 });
  assert.deepEqual(usage.tools.web_fetch, { calls: 2, succeeded: 1, failed: 1, cache_hits: 0 });
  assert.equal(usage.tools.web_crawl.succeeded, 1);
  assert.equal(usage.tools.web_map.succeeded, 1);
  assert.deepEqual(usage.channels, [{ provider: 'searxng', upstream_requests: 1 }]);
  assert.deepEqual(f.upstreamPaths, []);
});

test('MCP 用量隔离调用者，管理员查询真实额度并复用短期快照', async (t) => {
  const f = await fixture(t, {
    env: {
      MCP_ENABLED: 'on', MCP_USAGE_ADMIN_KEYS: 'sk-beta', SEARCH_ORDER: 'brave,serpsearch,tavily,firecrawl,outcrawl,exa',
      BRAVE_SEARCH_API_KEY: 'test-brave', TAVILY_API_KEY: 'test-tavily', FIRECRAWL_API_KEY: 'test-firecrawl',
      OUTCRAWL_API_KEY: 'test-outcrawl', EXA_API_KEY: 'test-exa', SERPSEARCH_API_KEY: 'test-serpsearch',
    },
    search({ url }) {
      if (url.hostname === 'api.search.brave.com') {
        const results = url.searchParams.get('q') === '查备用渠道' ? [] : [HIT];
        return Response.json({ web: { results } }, { headers: {
          'X-RateLimit-Limit': '5, 100', 'X-RateLimit-Remaining': '4, 83', 'X-RateLimit-Reset': '1, 1000000',
        } });
      }
      if (url.hostname === 'api.serpsearch.com') return Response.json({ organic_results: [HIT] }, { headers: {
        'X-Quota-Limit': '1000', 'X-Quota-Remaining': '500', 'X-Quota-Used': '400', 'X-Quota-Reserved': '100',
        'X-RateLimit-Remaining': '9', 'X-RateLimit-Reset': '1798790400',
      } });
      if (url.pathname === '/usage') return Response.json({ key: { usage: 5, limit: 20 }, account: { plan_usage: 12, plan_limit: 25 } });
      if (url.pathname === '/v2/team/credit-usage') return Response.json({ success: true, data: { remainingCredits: 25, planCredits: 40 } });
      if (url.pathname === '/v1/credits') return Response.json({ balance: '12.50' });
      throw new Error('发送了未预期的渠道请求');
    },
  });
  const read = async (token) => (await mcpResult(await mcpPost(f, {
    id: 1, method: 'tools/call', params: { name: 'web_usage', arguments: {} },
  }, { token, modern: true }))).structuredContent;
  assert.equal((await f.post('/v1/search', { query: '查额度示例' })).status, 200);
  const fallback = await (await f.post('/v1/search', { query: '查备用渠道' })).json();
  assert.equal(fallback.provider, 'serpsearch');
  const regular = await read('sk-alpha');
  assert.equal(regular.tools.web_search.calls, 2);
  assert.deepEqual(regular.channels.slice(0, 2), [
    { provider: 'brave', upstream_requests: 2 }, { provider: 'serpsearch', upstream_requests: 1 },
  ]);
  assert.equal(f.searchCalls.length, 3);

  const [admin, second] = await Promise.all([read('sk-beta'), read('sk-beta')]);
  assert.equal(admin.tools.web_search.calls, 0);
  assert.deepEqual(admin, second);
  assert.equal(admin.channels[0].quotas[0].quota.windows[1].remaining, 83);
  assert.equal(admin.channels[1].quotas[0].quota.windows[1].remaining, 500);
  assert.equal(admin.channels[1].quotas[0].quota.windows[1].reserved, 100);
  assert.equal(admin.channels[2].quotas[0].quota.windows[0].remaining, 15);
  assert.equal(admin.channels[3].quotas[0].quota.windows[0].remaining, 25);
  assert.equal(admin.channels[4].quotas[0].quota.windows[0].remaining, 12.5);
  assert.equal(admin.channels[5].quotas[0].quota, null);
  assert.doesNotMatch(JSON.stringify(admin), /test-(?:brave|serpsearch|tavily|firecrawl|outcrawl|exa)|sk-beta/);
  assert.deepEqual(f.searchCalls.slice(3).map(({ url }) => url.pathname).sort(), ['/usage', '/v1/credits', '/v2/team/credit-usage']);
});

test('WebSocket 握手在转发前校验实际使用的密钥', async (t) => {
  const logs = captureLogs();
  const upstreamCalls = [];
  const upstream = createServer();
  upstream.on('upgrade', (req, socket) => {
    upstreamCalls.push({ protocols: req.headers['sec-websocket-protocol'], clientIp: req.headers['x-forwarded-for'] });
    socket.end('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n');
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  t.after(() => upstream.close());
  const gateway = createGateway(readSettings({
    NEW_API_BASE_URL: 'http://127.0.0.1:' + upstream.address().port, GATEWAY_API_KEYS: 'sk-alpha', GATEWAY_TRUSTED_PROXIES: '127.0.0.1',
  }), { logger: logs.logger });
  gateway.listen(0, '127.0.0.1');
  await once(gateway, 'listening');
  t.after(() => gateway.close());

  function handshake(headers = {}) {
    return new Promise((resolve, reject) => {
      const report = (response) => resolve({ status: response.statusCode, id: response.headers['x-web-gateway-id'] });
      const req = request('http://127.0.0.1:' + gateway.address().port + '/v1/responses', {
        headers: { Connection: 'Upgrade', Upgrade: 'websocket', ...headers },
      }, (response) => {
        response.resume();
        report(response);
      });
      req.on('upgrade', (response, socket) => {
        socket.destroy();
        report(response);
      });
      req.on('error', reject);
      req.setTimeout(1500, () => req.destroy(new Error('WebSocket 验收超时')));
      req.end();
    });
  }

  const denied = await handshake();
  assert.equal(denied.status, 401);
  assert.equal((await handshake({
    Authorization: 'Bearer sk-alpha',
    'Sec-WebSocket-Protocol': 'responses, openai-insecure-api-key.sk-beta',
  })).status, 401);
  assert.deepEqual(upstreamCalls, []);
  const protocols = 'responses, openai-insecure-api-key.sk-alpha';
  const accepted = await handshake({ 'Sec-WebSocket-Protocol': protocols, 'X-Forwarded-For': '203.0.113.18' });
  assert.equal(accepted.status, 101);
  assert.deepEqual(upstreamCalls, [{ protocols, clientIp: '203.0.113.18' }]);
  const records = logs.events.filter(({ event }) => event === 'websocket.handshake');
  assert.equal(records.find(({ request_id }) => request_id === denied.id)?.error_code, 'gateway_auth_required');
  assert.equal(records.find(({ request_id }) => request_id === accepted.id)?.status_code, 101);
  assert.doesNotMatch(JSON.stringify(logs.events), /sk-alpha|sk-beta|203\.0\.113\.18/);
});

test('缺少网关密钥时启动配置报错', () => {
  const env = { NEW_API_BASE_URL: 'http://new-api:3000' };
  assert.throws(() => readSettings(env), /GATEWAY_API_KEYS/);
  assert.throws(() => readSettings({ ...env, GATEWAY_API_KEYS: ' , , ' }), /GATEWAY_API_KEYS/);
});

test('独立抓取校验 DNS 和每次重定向，格式、真实时限、解压大小和错误结果', async (t) => {
  const f = await fixture(t);
  const body = await (await f.post('/v1/fetch', { url: 'https://news.example.org/redirect', allowed_domains: ['example.org'], format: 'text' })).json();
  assert.equal(body.final_url, NEXT);
  assert.equal(body.format, 'text');
  assert.ok(body.content.includes(FACT));
  assert.ok(!body.content.includes('脚本不可进入正文'));
  for (const [url, status] of [
    ['https://news.example.org/internal', 403], ['http://[::ffff:127.0.0.1]/', 403],
    ['https://news.example.org/binary', 415], ['https://news.example.org/oversize', 413],
    ['https://news.example.org/unavailable', 422], ['https://slow-dns.example.org/', 504],
    ['https://news.example.org/hang', 504],
  ]) {
    const response = await f.post('/v1/fetch', { url });
    assert.equal(response.status, status, url);
    assert.ok(!(await response.text()).includes(SNIPPET));
  }
  assert.ok(!f.pageCalls.includes('http://hidden.example.org/private'));
  const domainBlock = await f.post('/v1/fetch', { url: 'https://docs.example.org/redirect', allowed_domains: ['docs.example.org'] });
  assert.equal(domainBlock.status, 403);
  const batch = await (await f.post('/v1/fetch', { urls: [ARTICLE, 'https://news.example.org/unavailable'] })).json();
  assert.match(batch.results[0].content, new RegExp(FACT));
  assert.equal(batch.results[1].status, 422);
});

test('DSH、Kimi 和 Codex 的独立 HTTP 接口及出处和缓存隔离', async (t) => {
  const f = await fixture(t);
  const dsh = await (await f.post('/v1/tools/search', { query: '公告', count: 5, need_content: false, ori_question: '不转发到渠道' })).json();
  assert.deepEqual(dsh.results[0], { url: ARTICLE, title: HIT.title, snippet: SNIPPET, summary: SNIPPET, date: null });
  assert.equal(f.searchCalls[0].body.ori_question, undefined);
  assert.match((await (await f.post('/v1/tools/fetch', { url: ARTICLE })).json()).content, new RegExp(FACT));
  const kimi = await (await f.post('/coding/v1/search', { text_query: '公告', search_mode: 'links' })).json();
  assert.equal(kimi.search_results[0].site_name, 'news.example.org');
  const fetched = await f.post('/coding/v1/fetch', { url: ARTICLE });
  assert.match(fetched.headers.get('content-type'), /text\/markdown/);
  assert.match(await fetched.text(), new RegExp(FACT));
  const search = await (await f.post('/v1/alpha/search', { commands: { search_query: [{ q: '公告' }] } })).json();
  const ref_id = search.results[0].id;
  const first = await (await f.post('/v1/alpha/search', { commands: { open: [{ ref_id }] } })).json();
  const link = first.results[0].id;
  assert.match(first.output, /L\d+/);
  assert.match(first.output, new RegExp(FACT));
  const second = await (await f.post('/v1/alpha/search', { commands: { click: [{ ref_id: link, id: 0 }], find: [{ ref_id: link, pattern: '生效日期' }] } })).json();
  assert.match(second.output, new RegExp(NEXT));
  assert.match(second.output, new RegExp(FACT));
  const foreign = await (await f.post('/v1/alpha/search', { commands: { open: [{ ref_id }] } }, { token: 'sk-beta' })).json();
  assert.match(foreign.output, /编号无效/);
  assert.equal((await f.post('/v1/fetch', { url: ARTICLE, external_web_access: false }, { token: 'sk-beta' })).status, 404);
});

test('Anthropic 按工具来源限制访问并以类型化错误报告，use_cache=false 强制读正文', async (t) => {
  const run = ordinary('messages', 'run_local', { query: { type: 'string' } });
  const f = await fixture(t, { model(res, kind, body) {
    if (!JSON.stringify(body.messages.at(-1)).includes('web_fetch')) {
      const already = body.messages.at(-1)?.content;
      if (!Array.isArray(already) || already[0]?.tool_use_id !== 'fetch_1') {
        return json(res, toolCalls(kind, [['web_fetch', { url: ARTICLE }, 'fetch_1']]));
      }
    }
    return json(res, answer(kind, '已处理 ' + ARTICLE));
  } });
  await f.post('/v1/fetch', { url: ARTICLE });
  const history = [{ role: 'user', content: '请用本地资料提供的网址' },
    { role: 'assistant', content: [{ type: 'tool_use', name: 'run_local', id: 'local_1', input: { query: '公告' } }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'local_1', content: ARTICLE }] }];
  function request(type) {
    return { messages: history, tools: [run, { name: 'web_fetch', type: 'web_fetch_20260309', use_cache: false, max_uses: 1,
      url_sources: { user_input: { type: 'none' }, client_tool_results: { type, tools: [{ type: 'tool_reference', name: 'run_local' }] } } }] };
  }
  const requested = await (await f.post('/v1/messages', request('only'))).json();
  assert.match(requested.content.find((part) => part.type === 'web_fetch_tool_result').content.content.source.data, new RegExp(FACT));
  assert.equal(f.pageCalls.length, 2);
  const excluded = await (await f.post('/v1/messages', request('except'))).json();
  assert.equal(excluded.content.find((part) => part.type === 'web_fetch_tool_result').content.error_code, 'url_not_in_prior_context');
  assert.equal(f.pageCalls.length, 2);
  const unsupported = request('only');
  unsupported.tools[1].url_sources.client_tool_results.tools[0].name = 'unknown';
  assert.equal((await f.post('/v1/messages', unsupported)).status, 400);
});

test('询问是否有 WebSearch 或 WebFetch 时提供相应的工具声明', async (t) => {
  const f = await fixture(t, { env: { SEARCH_AUTO: 'intent' } });
  const questions = { chat: '你有没有websearch工具？', responses: '你支持 web_search 吗？', messages: '你能用 WebFetch 吗？' };
  for (const [protocol, path] of Object.entries(paths)) {
    const response = await f.post(path, input(protocol, questions[protocol]));
    assert.equal(response.status, 200);
    const request = f.modelCalls.at(-1).body;
    const definitions = request.tools.map((tool) => tool.function ?? tool);
    assert.deepEqual(definitions.map(({ name }) => name), ['web_search', 'web_fetch']);
    assert.match(definitions[0].description, /WebSearch（联网搜索）/);
    assert.match(definitions[1].description, /WebFetch（网页抓取）/);
    assert.equal(request.tool_choice, undefined);
  }
  const blocked = await f.post(paths.chat, input('chat', '不要使用 web_search 或 WebFetch，请用本地资料'));
  assert.equal(blocked.status, 200);
  assert.equal(f.modelCalls.at(-1).body.tools, undefined);
  const legacy = await f.post(paths.chat, input('chat', '你能做什么？', {
    tools: [{ type: 'builtin_function', function: { name: '$web_search' } }],
  }));
  assert.equal(legacy.status, 200);
  assert.deepEqual(f.modelCalls.at(-1).body.tools.map((tool) => tool.function.name), ['web_search']);
  assert.equal(f.searchCalls.length, 0);
  assert.equal(f.pageCalls.length, 0);
});

test('只声明 WebFetch 时补齐搜索，同时遵守强制工具、允许表和明确禁止联网', async (t) => {
  const f = await fixture(t, { env: { SEARCH_AUTO: 'intent' } });
  const fetch = ordinary('chat', 'webfetch', { url: { type: 'string' }, format: { type: 'string' } }, ['url']);
  const edit = ordinary('chat', 'edit', { file: { type: 'string' } });
  const clientSearch = ordinary('chat', 'web_search', { query: { type: 'integer' } });
  const query = '请联网搜索最新公告并读原文';
  const sent = (n) => f.modelCalls[n].body.tools.map((tool) => tool.name ?? tool.function.name);
  await f.post(paths.chat, input('chat', query, { tools: [fetch, clientSearch] }));
  assert.deepEqual(sent(0), ['web_search', 'webfetch']);
  assert.deepEqual(f.modelCalls[0].body.tools[0], clientSearch);
  await f.post(paths.chat, input('chat', query, { tools: [fetch, edit], tool_choice: { type: 'function', function: { name: 'edit' } } }));
  assert.deepEqual(sent(1), ['edit']);
  assert.equal(f.modelCalls[1].body.tool_choice.function.name, 'edit');
  await f.post(paths.chat, input('chat', '禁止联网，结合本地资料说明', { tools: [fetch, edit] }), { gzip: true });
  assert.deepEqual(sent(2), ['edit']);
  assert.equal(f.modelCalls[2].headers['content-encoding'], undefined);
  await f.post(paths.responses, input('responses', query, { tools: [...tools('responses'), ordinary('responses', 'edit', { file: { type: 'string' } })],
    tool_choice: { type: 'allowed_tools', mode: 'required', tools: [{ type: 'function', name: 'edit' }] } }));
  assert.deepEqual(sent(3), ['edit']);
  assert.equal(f.modelCalls[3].body.tool_choice, 'required');
  await f.post(paths.chat, input('chat', query, { tools: [fetch, edit],
    tool_choice: { type: 'allowed_tools', allowed_tools: { mode: 'required', tools: [{ type: 'function', function: { name: 'edit' } }] } } }));
  assert.deepEqual(sent(4), ['edit']);
  assert.equal(f.modelCalls[4].body.tool_choice, 'required');
  await f.post(paths.chat, input('chat', query, { tools: [fetch, edit], tool_choice: { type: 'function', function: { name: 'webfetch' } } }));
  assert.deepEqual(sent(5), ['webfetch']);
  assert.equal(f.modelCalls[5].body.tool_choice.function.name, 'webfetch');
  await f.post(paths.chat, input('chat', query, { tools: [fetch, edit] }));
  assert.deepEqual(sent(6), ['edit', 'webfetch', 'web_search']);
  assert.equal(f.searchCalls.length, 0);
  assert.equal(f.pageCalls.length, 0);
});

test('Responses 沿用工具组中的名称，只提供缺少的网页工具', async (t) => {
  const f = await fixture(t, { env: { SEARCH_AUTO: 'intent' } });
  const search = { type: 'namespace', name: 'functions', description: '客户端工具',
    tools: [ordinary('responses', 'SearchWeb', { query: { type: 'string' } })] };
  const fetch = { type: 'namespace', name: 'browser', description: '网页阅读工具',
    tools: [ordinary('responses', 'FetchURL', { url: { type: 'string' } })] };

  for (const [declared, added] of [
    [[search], ['web_fetch']],
    [[fetch], ['web_search']],
    [[search, fetch], []],
    [[fetch, { type: 'web_search' }], ['web_search']],
  ]) {
    const response = await f.post(paths.responses, input('responses', '请联网搜索官方公告，再读取原文', { tools: declared }));
    assert.equal(response.status, 200);
    const sent = f.modelCalls.at(-1).body.tools;
    assert.deepEqual(sent.filter((tool) => tool.type === 'namespace'), declared.filter((tool) => tool.type === 'namespace'));
    assert.deepEqual(sent.filter((tool) => tool.type === 'function').map((tool) => tool.name), added);
  }
  assert.equal(f.searchCalls.length, 0);
  assert.equal(f.pageCalls.length, 0);
});

test('混合回合执行网页调用并保留本地工具编号，客户端回传结果后可完整继续', async (t) => {
  const f = await fixture(t, { model(res, kind, body, count) {
    if (count === 1) return json(res, toolCalls(kind, [
      ['WebSearch', { query: '公告' }, 'call_search'],
      ['edit', { file: '记录.md' }, 'call_edit'],
    ]));
    assert.match(JSON.stringify(body.messages), new RegExp(SNIPPET));
    assert.equal(body.messages.at(-1).tool_call_id, 'call_edit');
    assert.equal(body.messages.at(-1).content, '已编辑');
    return json(res, answer(kind, '网页及本地结果已收到'));
  } });
  const req = input('chat', '请查公告然后写入记录', { tools: [...tools('chat'), ordinary('chat', 'edit', { file: { type: 'string' } })] });
  const first = await (await f.post(paths.chat, req)).json();
  const assistant = first.choices[0].message;
  assert.deepEqual(assistant.tool_calls.map((tool) => tool.id), ['call_edit']);
  const second = await (await f.post(paths.chat, { ...req, messages: [...req.messages, assistant, { role: 'tool', tool_call_id: 'call_edit', content: '已编辑' }] })).json();
  assert.equal(second.choices[0].message.content, '网页及本地结果已收到');
  assert.equal(f.searchCalls.length, 1);
});

test('Responses 保留同名的命名空间工具并隔离上一轮的网页结果', async (t) => {
  const f = await fixture(t, { model(res, kind, body, count) {
    if (count === 1) {
      assert.ok(body.tools.some((tool) => tool.type === 'function' && tool.name === 'web_search_2'));
      const reply = toolCalls(kind, [
        ['web_search_2', { query: '独立存储续接' }, 'web_pending'],
        ['web_search', { file: '记录.md' }, 'local_pending'],
        ['web_search_2', { query: '站内说明' }, 'knowledge_pending'],
      ]);
      reply.output[2].namespace = 'knowledge';
      return json(res, reply);
    }
    assert.equal(body.previous_response_id, 'resp_test');
    const pending = body.input.find((item) => item.call_id === 'web_pending');
    if (count === 2) assert.match(pending.output, new RegExp(SNIPPET));
    else assert.equal(pending, undefined);
    assert.deepEqual(body.input.slice(-2).map((item) => item.call_id), ['local_pending', 'knowledge_pending']);
    return json(res, answer(kind, '收到本地工具结果'));
  } });
  const initial = await (await f.post(paths.responses, input('responses', '查公告并写入记录', {
    tools: [...tools('responses'),
      { type: 'namespace', name: 'functions', description: '本地文件工具',
        tools: [ordinary('responses', 'web_search', { file: { type: 'string' } })] },
      { type: 'namespace', name: 'knowledge', description: '知识库查询',
        tools: [ordinary('responses', 'web_search_2', { query: { type: 'string' } })] }],
    store: true,
  }))).json();
  const local = initial.output.filter((item) => item.type === 'function_call');
  assert.deepEqual(local.map((item) => item.call_id), ['local_pending', 'knowledge_pending']);
  assert.equal(local[1].namespace, 'knowledge');
  const continuation = { previous_response_id: initial.id, input: local.map((item) => ({
    type: 'function_call_output', call_id: item.call_id, output: '已处理',
  })) };
  assert.equal((await f.post(paths.responses, continuation)).status, 200);
  assert.equal((await f.post(paths.responses, continuation, { token: 'sk-beta' })).status, 200);
  assert.equal(f.searchCalls.length, 1);
});

test('Messages 混合回合续接会保留正文并继续计入 max_uses', async (t) => {
  const f = await fixture(t, { model(res, kind, body, count) {
    if (count === 1) return json(res, toolCalls(kind, [
      ['web_fetch', { url: ARTICLE }, 'fetch_round_1'],
      ['edit', { file: '记录.md' }, 'edit_round_1'],
    ]));
    assert.match(JSON.stringify(body.messages), new RegExp(FACT));
    if (count === 2) return json(res, toolCalls(kind, [['web_fetch', { url: ARTICLE }, 'fetch_round_2']]));
    assert.match(body.messages.at(-1).content[0].content, /max_uses_exceeded/);
    return json(res, answer(kind, '已完成'));
  } });
  const initial = input('messages', '读取 ' + ARTICLE + ' 并写入记录', {
    tools: [ordinary('messages', 'edit', { file: { type: 'string' } }),
      { name: 'web_fetch', type: 'web_fetch_20260309', use_cache: false, max_uses: 1 }],
  });
  const first = await (await f.post(paths.messages, initial)).json();
  assert.equal(first.stop_reason, 'tool_use');
  assert.equal(first.content.find((part) => part.type === 'tool_use').id, 'edit_round_1');
  const second = await (await f.post(paths.messages, { ...initial, messages: [...initial.messages,
    { role: 'assistant', content: first.content },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'edit_round_1', content: '本地已处理' }] },
  ] })).json();
  assert.equal(second.content.find((item) => item.type === 'web_fetch_tool_result').content.error_code, 'max_uses_exceeded');
  assert.deepEqual(f.pageCalls, [ARTICLE]);
});

test('普通工具保留 DSH 多查询和 Hermes 批量抓取参数，单页失败不影响其余结果', async (t) => {
  const binary = 'https://news.example.org/binary';
  const f = await fixture(t, { model(res, kind, body, count) {
    if (count === 1) {
      const byName = new Map(body.tools.map((tool) => [tool.function.name, tool.function.parameters]));
      assert.equal(byName.get('web_search').properties.queries.items.type, 'string');
      assert.equal(byName.get('web_extract').properties.urls.items.type, 'string');
      return json(res, toolCalls(kind, [['web_search', { queries: ['公告', '更新'] }, 'batch_search']]));
    }
    const result = JSON.parse(body.messages.at(-1).content);
    assert.equal(result.items.length, 2);
    if (count === 2) return json(res, toolCalls(kind, [['web_extract', { urls: [ARTICLE, binary], char_limit: 100 }, 'batch_fetch']]));
    assert.match(result.items[0].content, new RegExp(FACT));
    assert.equal(result.items[1].errorCode, 'unsupported_content_type');
    return json(res, answer(kind, FACT));
  } });
  const result = await f.post(paths.chat, input('chat', '请查公告和更新', { tools: [
    ordinary('chat', 'web_search', { queries: { type: 'array', items: { type: 'string' } } }),
    ordinary('chat', 'web_extract', { urls: { type: 'array', items: { type: 'string' } }, char_limit: { type: 'integer' } }, ['urls']),
  ] }));
  assert.equal(result.status, 200);
  assert.match(await result.text(), new RegExp(FACT));
  assert.deepEqual(f.searchCalls.map(({ body }) => body.query), ['公告', '更新']);
  assert.deepEqual(f.pageCalls, [ARTICLE, binary]);
});

test('可选提取服务只回填实际正文并遵守域名和刷新限制', async (t) => {
  const url = 'https://news.example.org/unavailable';
  const logs = captureLogs();
  const f = await fixture(t, { logger: logs.logger, env: { ACCESS_LOG: 'on', FETCH_PROVIDER_FALLBACK: 'on' }, search(call) {
    assert.equal(call.url.pathname, '/extract');
    assert.deepEqual(call.body.urls, [url]);
    return Response.json({ results: [{ url, raw_content: FACT }] });
  } });
  const response = await f.post('/v1/fetch', { url });
  const page = await response.json();
  assert.equal(page.provider, 'tavily');
  assert.equal(page.final_url, null);
  assert.equal(page.content, FACT);
  assert.equal((await f.post('/v1/fetch', { url, use_cache: false })).status, 422);
  assert.equal((await f.post('/v1/fetch', { url, allowed_domains: ['example.org'] })).status, 422);
  assert.equal(f.searchCalls.length, 1);
  const records = logs.forResponse(response);
  assert.equal(records.find(({ event }) => event === 'fetch.fallback')?.provider, 'direct');
  const attempt = records.find(({ event }) => event === 'provider.attempt');
  assert.equal(attempt?.operation, 'extract');
  assert.equal(attempt?.provider, 'tavily');
  assert.equal(records.find(({ event }) => event === 'web.tool')?.format, 'markdown');
  assert.equal(JSON.stringify(records).includes(url), false);
  assert.equal(JSON.stringify(records).includes(FACT), false);
});

test('独立入口限流与取消传播到搜索渠道', async (t) => {
  const logs = captureLogs();
  const controller = new AbortController();
  let started;
  const begin = new Promise((resolve) => { started = resolve; });
  let finish;
  const cancelled = new Promise((resolve) => { finish = resolve; });
  const f = await fixture(t, { logger: logs.logger, env: { ACCESS_LOG: 'on', DIRECT_REQUESTS_PER_MINUTE: '1' }, search({ init, body }) {
    if (body.query !== '取消此操作') return Response.json({ results: [HIT] });
    started();
    return new Promise((_, reject) => init.signal.addEventListener('abort', () => { finish(); reject(init.signal.reason); }, { once: true }));
  } });
  const result = f.post('/v1/search', { query: '取消此操作' }, { signal: controller.signal });
  const rejecting = assert.rejects(result, { name: 'AbortError' });
  await begin;
  controller.abort();
  await rejecting;
  await cancelled;
  const disconnected = logs.events.filter(({ event }) => event === 'http.request');
  assert.equal(disconnected.length, 1);
  assert.equal(disconnected[0].status_code, null);
  assert.equal(disconnected[0].outcome, 'aborted');
  assert.equal((await f.post('/v1/search', { query: '第二次' })).status, 429);
  assert.equal((await f.post('/v1/search', { query: '其他用户' }, { token: 'sk-beta' })).status, 200);
});

test('HTTP 完成日志关联上游和鉴权结果，隐藏原始路径、凭证和请求头', async (t) => {
  const logs = captureLogs();
  const f = await fixture(t, { logger: logs.logger, env: { ACCESS_LOG: 'on' }, modelsStatus: 503 });
  const denied = await fetch(f.origin + '/v1beta/models/私有路径标记?key=private-query-marker', {
    headers: { 'X-Forwarded-For': '203.0.113.41', Cookie: 'session=private-cookie-marker' },
  });
  assert.equal(denied.status, 401);
  const [rejected] = logs.forResponse(denied).filter(({ event }) => event === 'http.request');
  assert.equal(rejected?.route, 'new_api_forward');
  assert.equal(rejected?.authorization, 'rejected');
  assert.equal(rejected?.error_code, 'gateway_auth_required');
  assert.equal(rejected?.status_code, 401);
  assert.equal(rejected?.level, 40);

  const forwarded = await fetch(f.origin + '/v1/models', { headers: { Authorization: 'Bearer sk-alpha' } });
  assert.equal(forwarded.status, 503);
  const records = logs.forResponse(forwarded);
  const upstream = records.find(({ event }) => event === 'upstream.response');
  const summaries = records.filter(({ event }) => event === 'http.request');
  assert.equal(upstream?.status_code, 503);
  assert.equal(summaries.length, 1);
  assert.equal(summaries[0].route, '/v1/models');
  assert.equal(summaries[0].status_code, 503);
  assert.equal(summaries[0].authorization, 'accepted');
  assert.ok(Number.isInteger(summaries[0].duration_ms));
  assert.ok(Number.isFinite(Date.parse(summaries[0].time)));
  assert.doesNotMatch(JSON.stringify(logs.events), /私有路径标记|private-query-marker|private-cookie-marker|sk-alpha|203\.0\.113\.41|client_ip/);
});

test('渠道日志区分换密钥、跨渠道回退、缓存与两种网关限流', async (t) => {
  const logs = captureLogs();
  const f = await fixture(t, { logger: logs.logger, env: {
    ACCESS_LOG: 'on', TAVILY_API_KEY: '', TAVILY_API_KEYS: 'private-tavily-a,private-tavily-b',
    BRAVE_SEARCH_API_KEYS: 'private-brave', SEARCH_ORDER: 'tavily,brave',
    DIRECT_REQUESTS_PER_MINUTE: '4', WEB_OPERATIONS_PER_MINUTE: '3',
  }, search({ url, init }) {
    if (url.hostname === 'api.tavily.com') {
      const status = init.headers.Authorization.endsWith('-a') ? 429 : 402;
      return new Response('', { status, headers: { 'Retry-After': '60' } });
    }
    return Response.json({ web: { results: [{ title: HIT.title, url: HIT.url, description: HIT.content }] } });
  } });
  const first = await f.post('/v1/search', { query: '私有搜索词标记' });
  assert.equal(first.status, 200);
  const records = logs.forResponse(first);
  assert.deepEqual(records.filter(({ event }) => event === 'provider.attempt')
    .map(({ provider, key_slot, attempt, status_code }) => [provider, key_slot, attempt, status_code]), [
    ['tavily', 1, 1, 429], ['tavily', 2, 2, 402], ['brave', 1, 1, undefined],
  ]);
  assert.ok(records.filter(({ provider, event }) => provider === 'tavily' && event === 'provider.attempt')
    .every(({ cooldown_ms }) => cooldown_ms > 0 && cooldown_ms <= 60_000));
  assert.equal(records.find(({ event }) => event === 'provider.fallback')?.next_provider, 'brave');

  const cached = await f.post('/v1/search', { query: '私有搜索词标记' });
  assert.equal(logs.forResponse(cached).find(({ event }) => event === 'web.tool')?.outcome, 'cache_hit');
  const cooling = await f.post('/v1/search', { query: '另一条搜索' });
  assert.equal(cooling.status, 200);
  assert.equal(logs.forResponse(cooling).filter(({ event }) => event === 'provider.key_skipped').length, 2);
  for (const code of ['web_operation_rate_limit', 'direct_request_rate_limit']) {
    const limited = await f.post('/v1/search', { query: '限流验证' });
    assert.equal(limited.status, 429);
    assert.equal(logs.forResponse(limited).find(({ event }) => event === 'http.request')?.error_code, code);
  }
  assert.doesNotMatch(JSON.stringify(logs.events), /private-tavily|private-brave|私有搜索词标记|news\.example\.org/);
});

test('日志级别与访问日志开关生效，启用客户端 IP 时只记录可信链解析结果', async (t) => {
  const logs = captureLogs('warn');
  const f = await fixture(t, { logger: logs.logger,
    env: { ACCESS_LOG: 'on', LOG_CLIENT_IP: 'on', GATEWAY_TRUSTED_PROXIES: '127.0.0.1' } });
  const denied = await f.post('/v1/search', { query: '未授权' }, { token: null, headers: {
    'X-Forwarded-For': '203.0.113.1, 203.0.113.42', 'X-Real-IP': '203.0.113.99',
  } });
  assert.equal(denied.status, 401);
  assert.deepEqual(logs.forResponse(denied).map(({ event, client_ip }) => [event, client_ip]), [['http.request', '203.0.113.42']]);
  const success = await f.post('/v1/search', { query: '级别过滤' });
  assert.equal(success.status, 200);
  assert.equal(logs.forResponse(success).length, 0);
  const disabled = captureLogs();
  const silent = await fixture(t, { logger: disabled.logger });
  assert.equal((await silent.post('/v1/search', { query: '关闭访问日志' }, { token: null })).status, 401);
  assert.deepEqual(disabled.events, []);
});

test('透传流在上游已返回 200 后断开时记录上下游状态', { timeout: 3000 }, async (t) => {
  const logs = captureLogs();
  let upstream;
  const f = await fixture(t, { logger: logs.logger, env: { ACCESS_LOG: 'on' }, model(res) {
    upstream = res;
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write('data: 暂时收到的内容\n\n');
  } });
  const response = await f.post(paths.chat, input('chat', '普通聊天', { stream: true }));
  const reader = response.body.getReader();
  assert.equal((await reader.read()).done, false);
  upstream.destroy();
  await assert.rejects(reader.read(), TypeError);
  const id = response.headers.get('x-web-gateway-id');
  const summary = await logs.waitFor(({ event, request_id }) => event === 'http.request' && request_id === id);
  assert.equal(summary?.status_code, 200);
  assert.equal(summary?.error_status_code, 502);
  assert.equal(summary?.error_code, 'upstream_stream_interrupted');
  assert.equal(summary?.outcome, 'error');
});

test('搜索总时限限制连续切换的渠道', async (t) => {
  const f = await fixture(t, {
    env: { SEARCH_ORDER: 'tavily,brave,exa', BRAVE_SEARCH_API_KEY: 'brave-test', EXA_API_KEY: 'exa-test',
      SEARCH_TIMEOUT_MS: '4000', SEARCH_TOTAL_TIMEOUT_MS: '500' },
    search(_call, count) { return count === 1 ? new Response('', { status: 503 }) : new Promise(() => {}); },
  });
  const response = await f.post('/v1/search', { query: '验证总时限' });
  assert.equal(response.status, 504);
  assert.match(await response.text(), /搜索超过总时限/);
  assert.deepEqual(f.searchCalls.map(({ url }) => url.hostname), ['api.tavily.com', 'api.search.brave.com']);
});

test('联网请求总时限覆盖搜索后的模型续答', async (t) => {
  const f = await fixture(t, { env: { WEB_REQUEST_TIMEOUT_MS: '500', UPSTREAM_TIMEOUT_MS: '4000' },
    async model(res, protocol, _body, count) {
      if (count === 1) return json(res, toolCalls(protocol, [['WebSearch', { query: '公告' }, 'deadline_search']]));
      await once(res, 'close');
    } });
  const response = await f.post(paths.chat, input('chat', '先搜索公告再作答', { tools: tools('chat') }));
  assert.equal(response.status, 504);
  assert.match(await response.text(), /联网请求超过总时限/);
  assert.equal(f.modelCalls.length, 2);
  assert.equal(f.searchCalls.length, 1);
});

test('MCP 联网总时限以工具错误返回', async (t) => {
  const f = await fixture(t, { env: { MCP_ENABLED: 'on', WEB_REQUEST_TIMEOUT_MS: '500' },
    search() { return new Promise(() => {}); } });
  const result = await mcpResult(await mcpPost(f, { id: 1, method: 'tools/call',
    params: { name: 'web_search', arguments: { query: '总时限' } } }, { modern: true }));
  assert.equal(result.isError, true);
  assert.equal(result.structuredContent.status, 504);
});

test('联网 SSE 保活后仍使用各自协议结束或报告续答错误', async (t) => {
  for (const [protocol, path] of Object.entries(paths)) {
    const logs = captureLogs();
    const f = await fixture(t, {
      logger: logs.logger, env: { ACCESS_LOG: 'on', SSE_HEARTBEAT_MS: '20', SEARCH_CACHE_SECONDS: '0' },
      search() { return new Promise((resolve) => setTimeout(() => resolve(Response.json({ results: [HIT] })), 65)); },
      model(res, kind, _body, count) {
        if (count % 2 === 1) {
          const name = kind === 'chat' ? 'WebSearch' : 'web_search';
          return json(res, toolCalls(kind, [[name, { query: '测试保活' }, 'heartbeat']]));
        }
        if (count === 2) return json(res, answer(kind, '已完成联网'));
        return json(res, { error: { message: '续答模拟异常' } }, 503);
      },
    });
    const send = () => f.post(path, input(protocol, '请联网查公告', { tools: tools(protocol), stream: true, max_tokens: 1024 }));
    const completed = await send();
    assert.equal(completed.status, 200);
    assert.match(completed.headers.get('content-type'), /text\/event-stream/);
    const output = await completed.text();
    assert.match(output, /^: keep-alive/);
    assert.match(output, /已完成联网/);
    assert.match(output, protocol === 'chat' ? /\[DONE\]/ : protocol === 'messages' ? /event: message_stop/ : /event: response.completed/);
    const failed = await send();
    assert.equal(failed.status, 200);
    const error = await failed.text();
    assert.match(error, /^: keep-alive/);
    assert.match(error, /New API 续答失败（HTTP 503）/);
    if (protocol !== 'chat') assert.match(error, /event: error/);
    const records = logs.forResponse(failed);
    const summary = records.filter(({ event }) => event === 'http.request');
    assert.equal(summary.length, 1);
    assert.equal(summary[0].status_code, 200);
    assert.equal(summary[0].error_status_code, 503);
    assert.equal(summary[0].error_code, 'upstream_model_error');
    assert.equal(summary[0].outcome, 'error');
    assert.deepEqual(records.filter(({ event }) => event === 'upstream.response')
      .map(({ model_round, status_code }) => [model_round, status_code]), [[1, 200], [2, 503]]);
    assert.doesNotMatch(JSON.stringify(records), /续答模拟异常|测试保活|请联网查公告/);
  }
});

test('独立接口、模型工具和 MCP 共用每枚密钥的网页操作上限', async (t) => {
  const f = await fixture(t, {
    env: { WEB_OPERATIONS_PER_MINUTE: '2', MCP_ENABLED: 'on' },
    model(res, protocol, body) {
      const last = body.messages.at(-1);
      if (last.role === 'tool') {
        const result = JSON.parse(last.content);
        return json(res, answer(protocol, result.error ?? '已得到搜索结果'));
      }
      return json(res, toolCalls(protocol, [['WebSearch', { query: '共享额度核验' }, 'shared_search']]));
    },
  });
  assert.equal((await f.post('/v1/search', { query: '先从独立接口搜索' })).status, 200);
  const ask = () => f.post(paths.chat, input('chat', '用对话搜索官网', { tools: tools('chat') }));
  assert.match(await (await ask()).text(), /已得到搜索结果/);
  const denied = await mcpResult(await mcpPost(f, { id: 1, method: 'tools/call',
    params: { name: 'web_fetch', arguments: { url: ARTICLE } } }, { modern: true }));
  assert.equal(denied.isError, true);
  assert.equal(denied.structuredContent.status, 429);
  assert.match(await (await ask()).text(), /网页操作已达到每分钟上限/);
  assert.equal(f.searchCalls.length, 2);
  assert.equal(f.pageCalls.length, 0);
  assert.equal((await f.post('/v1/search', { query: '另一枚密钥' }, { token: 'sk-beta' })).status, 200);
});
