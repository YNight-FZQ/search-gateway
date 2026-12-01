import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, get, request } from 'node:http';
import { test } from 'node:test';
import { gunzipSync, gzipSync } from 'node:zlib';
import { createGateway } from '../src/server.js';
import { readSettings } from '../src/settings.js';

const ARTICLE = 'https://news.example.org/release';
const NEXT = 'https://news.example.org/details';
const FACT = '正式生效日期为 2037 年 4 月 23 日';
const SNIPPET = '检索摘要只说发布日期将在公告正文中说明';
const HIT = { title: '系统公告', url: ARTICLE, content: SNIPPET };
const valid = new Set(['sk-alpha', 'sk-beta']);
const paths = { chat: '/v1/chat/completions', responses: '/v1/responses', messages: '/v1/messages' };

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
    const headers = { 'content-type': 'application/json' };
    if (options.token !== null) headers.authorization = 'Bearer ' + (options.token ?? 'sk-alpha');
    if (options.anthropic) headers['x-api-key'] = options.anthropic;
    let data = JSON.stringify({ model: 'test-model', ...body });
    if (options.gzip) { headers['content-encoding'] = 'gzip'; data = gzipSync(data); }
    return fetch(origin + path, { method: 'POST', body: data, headers, signal: options.signal });
  }
  return { origin, upstreamPaths, modelCalls, searchCalls, pageCalls, post };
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
  for (const stream of [false, true]) {
    test(protocol + (stream ? ' 双端流式搜索后抓取正文' : ' 非流式客户端可接仅支持流式的上游'), async (t) => {
      let processed = 0;
      const f = await fixture(t, { model(res, kind, body) {
        if (!body.stream) return json(res, { error: { message: 'stream must be set to true' } }, 400);
        const context = JSON.stringify(body[kind === 'responses' ? 'input' : 'messages']);
        const names = body.tools?.map((tool) => tool.name ?? tool.function?.name) ?? [];
        if (++processed === 1) {
          assert.ok(names.includes('gateway_web_search'));
          return modelStream(res, kind, toolCalls(kind, [['gateway_web_search', { query: '最新发布公告' }, 'call_search']]));
        }
        if (processed === 2) {
          assert.match(context, new RegExp(SNIPPET));
          assert.doesNotMatch(context, new RegExp(FACT));
          assert.ok(names.includes('gateway_web_fetch'));
          return modelStream(res, kind, toolCalls(kind, [['gateway_web_fetch', { url: ARTICLE }, 'call_fetch']]));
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

test('WebSocket 握手在转发前校验实际使用的密钥', async (t) => {
  const upstreamCalls = [];
  const upstream = createServer();
  upstream.on('upgrade', (req, socket) => {
    upstreamCalls.push(req.headers['sec-websocket-protocol']);
    socket.end('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n');
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  t.after(() => upstream.close());
  const gateway = createGateway(readSettings({
    NEW_API_BASE_URL: 'http://127.0.0.1:' + upstream.address().port, GATEWAY_API_KEYS: 'sk-alpha',
  }));
  gateway.listen(0, '127.0.0.1');
  await once(gateway, 'listening');
  t.after(() => gateway.close());

  function handshake(headers = {}) {
    return new Promise((resolve, reject) => {
      const req = request('http://127.0.0.1:' + gateway.address().port + '/v1/responses', {
        headers: { Connection: 'Upgrade', Upgrade: 'websocket', ...headers },
      }, (response) => {
        response.resume();
        resolve(response.statusCode);
      });
      req.on('upgrade', (response, socket) => {
        socket.destroy();
        resolve(response.statusCode);
      });
      req.on('error', reject);
      req.setTimeout(1500, () => req.destroy(new Error('WebSocket 验收超时')));
      req.end();
    });
  }

  assert.equal(await handshake(), 401);
  assert.equal(await handshake({
    Authorization: 'Bearer sk-alpha',
    'Sec-WebSocket-Protocol': 'responses, openai-insecure-api-key.sk-beta',
  }), 401);
  assert.deepEqual(upstreamCalls, []);
  const protocols = 'responses, openai-insecure-api-key.sk-alpha';
  assert.equal(await handshake({ 'Sec-WebSocket-Protocol': protocols }), 101);
  assert.deepEqual(upstreamCalls, [protocols]);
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
    if (!JSON.stringify(body.messages.at(-1)).includes('gateway_web_fetch')) {
      const already = body.messages.at(-1)?.content;
      if (!Array.isArray(already) || already[0]?.tool_use_id !== 'fetch_1') {
        return json(res, toolCalls(kind, [['gateway_web_fetch', { url: ARTICLE }, 'fetch_1']]));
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

test('只声明 WebFetch 时补齐搜索，同时遵守强制工具、允许表和明确禁止联网', async (t) => {
  const f = await fixture(t, { env: { SEARCH_AUTO: 'intent' } });
  const fetch = ordinary('chat', 'webfetch', { url: { type: 'string' }, format: { type: 'string' } }, ['url']);
  const edit = ordinary('chat', 'edit', { file: { type: 'string' } });
  const badAlias = ordinary('chat', 'WebSearch', { query: { type: 'integer' } });
  const query = '请联网搜索最新公告并读原文';
  const sent = (n) => f.modelCalls[n].body.tools.map((tool) => tool.name ?? tool.function.name);
  await f.post(paths.chat, input('chat', query, { tools: [fetch, badAlias] }));
  assert.deepEqual(sent(0), ['WebSearch', 'gateway_web_fetch', 'gateway_web_search']);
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
  assert.equal(f.searchCalls.length, 0);
  assert.equal(f.pageCalls.length, 0);
});

test('混合回合执行网页调用并保留本地工具编号，客户端回传结果后可完整继续', async (t) => {
  const f = await fixture(t, { model(res, kind, body, count) {
    if (count === 1) return json(res, toolCalls(kind, [
      ['gateway_web_search', { query: '公告' }, 'call_search'],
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

test('Responses 混合使用 previous_response_id 时补隐藏的工具结果并隔离令牌', async (t) => {
  const f = await fixture(t, { model(res, kind, body, count) {
    if (count === 1) return json(res, toolCalls(kind, [
      ['gateway_web_search', { query: '独立存储续接' }, 'web_pending'],
      ['edit', { file: '记录.md' }, 'edit_pending'],
    ]));
    assert.equal(body.previous_response_id, 'resp_test');
    const pending = body.input.find((item) => item.call_id === 'web_pending');
    if (count === 2) assert.match(pending.output, new RegExp(SNIPPET));
    else assert.equal(pending, undefined);
    assert.equal(body.input.at(-1).call_id, 'edit_pending');
    return json(res, answer(kind, '收到本地工具结果'));
  } });
  const initial = await (await f.post(paths.responses, input('responses', '查公告并写入记录', {
    tools: [...tools('responses'), ordinary('responses', 'edit', { file: { type: 'string' } })],
    store: true,
  }))).json();
  const local = initial.output.filter((item) => item.type === 'function_call');
  assert.deepEqual(local.map((item) => item.call_id), ['edit_pending']);
  const continuation = { previous_response_id: initial.id, input: [{ type: 'function_call_output', call_id: local[0].call_id, output: '已写入' }] };
  assert.equal((await f.post(paths.responses, continuation)).status, 200);
  assert.equal((await f.post(paths.responses, continuation, { token: 'sk-beta' })).status, 200);
  assert.equal(f.searchCalls.length, 1);
});

test('Messages 混合回合续接会保留正文并继续计入 max_uses', async (t) => {
  const f = await fixture(t, { model(res, kind, body, count) {
    if (count === 1) return json(res, toolCalls(kind, [
      ['gateway_web_fetch', { url: ARTICLE }, 'fetch_round_1'],
      ['edit', { file: '记录.md' }, 'edit_round_1'],
    ]));
    assert.match(JSON.stringify(body.messages), new RegExp(FACT));
    if (count === 2) return json(res, toolCalls(kind, [['gateway_web_fetch', { url: ARTICLE }, 'fetch_round_2']]));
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
      assert.equal(byName.get('gateway_web_search').properties.queries.items.type, 'string');
      assert.equal(byName.get('gateway_web_fetch').properties.urls.items.type, 'string');
      return json(res, toolCalls(kind, [['gateway_web_search', { queries: ['公告', '更新'] }, 'batch_search']]));
    }
    const result = JSON.parse(body.messages.at(-1).content);
    assert.equal(result.items.length, 2);
    if (count === 2) return json(res, toolCalls(kind, [['gateway_web_fetch', { urls: [ARTICLE, binary], char_limit: 100 }, 'batch_fetch']]));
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
  const f = await fixture(t, { env: { FETCH_PROVIDER_FALLBACK: 'on' }, search(call) {
    assert.equal(call.url.pathname, '/extract');
    assert.deepEqual(call.body.urls, [url]);
    return Response.json({ results: [{ url, raw_content: FACT }] });
  } });
  const page = await (await f.post('/v1/fetch', { url })).json();
  assert.equal(page.provider, 'tavily');
  assert.equal(page.final_url, null);
  assert.equal(page.content, FACT);
  assert.equal((await f.post('/v1/fetch', { url, use_cache: false })).status, 422);
  assert.equal((await f.post('/v1/fetch', { url, allowed_domains: ['example.org'] })).status, 422);
  assert.equal(f.searchCalls.length, 1);
});

test('独立入口限流与取消传播到搜索渠道', async (t) => {
  const controller = new AbortController();
  let started;
  const begin = new Promise((resolve) => { started = resolve; });
  let finish;
  const cancelled = new Promise((resolve) => { finish = resolve; });
  const f = await fixture(t, { env: { DIRECT_REQUESTS_PER_MINUTE: '1' }, search({ init, body }) {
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
  assert.equal((await f.post('/v1/search', { query: '第二次' })).status, 429);
  assert.equal((await f.post('/v1/search', { query: '其他用户' }, { token: 'sk-beta' })).status, 200);
});
