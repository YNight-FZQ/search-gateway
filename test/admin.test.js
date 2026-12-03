import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { read, utils, write } from 'xlsx';
import { CHANNEL_REFERENCE } from '../shared/channel-reference.js';
import { KEY_FORMAT, MAX_CHANNEL_KEYS, openConfigurationStore } from '../apps/gateway/src/config/configuration.js';
import { createGateway } from '../apps/gateway/src/http/server.js';
import { readSettings } from '../apps/gateway/src/config/settings.js';

const ADMIN = 'fixture-management-key-test-only';
const CLIENT = 'fixture-client-key-original';
const NEW_CLIENT = 'fixture-client-key-replacement';
const TAVILY_BAD = 'fixture-tavily-expired-key';
const TAVILY_OK = 'fixture-tavily-active-key';
const BRAVE_OK = 'fixture-brave-active-key';
const ADMIN_PREFIX = '/gateway-admin';
const HIT = { title: '测试公告', url: 'https://news.example.org/story', content: '测试摘要' };

function dataFile() {
  const directory = mkdtempSync(join(tmpdir(), 'gateway-admin-test-'));
  return { directory, file: join(directory, 'gateway.sqlite') };
}

async function start(t, file, values = {}, model, providerReply) {
  const settings = readSettings({ NEW_API_BASE_URL: 'http://127.0.0.1:1', ACCESS_LOG: 'off', MCP_ENABLED: 'on',
    GATEWAY_ADMIN_KEY: ADMIN, GATEWAY_API_KEYS: CLIENT, MCP_USAGE_ADMIN_KEYS: CLIENT,
    SEARCH_ORDER: 'tavily,brave', TAVILY_API_KEYS: `${TAVILY_BAD},${TAVILY_OK}`, ...values,
  }, { storedConfiguration: existsSync(file) });
  const store = await openConfigurationStore(settings, file);
  const calls = [];
  const server = createGateway(settings, { configurationStore: store, fetchRequest(raw, init) {
    const url = new URL(raw);
    if (model && url.origin === settings.newApi.origin) return model(JSON.parse(init.body));
    const headers = new Headers(init.headers);
    calls.push({ url, authorization: headers.get('authorization'), brave: headers.get('x-subscription-token') });
    const mocked = providerReply?.(url, init, headers);
    if (mocked) return mocked;
    if (url.hostname === 'api.search.brave.com') return Response.json({ web: { results: [HIT] } }, { headers: {
      'X-RateLimit-Limit': '5, 100', 'X-RateLimit-Remaining': '4, 83', 'X-RateLimit-Reset': '1, 1000',
    } });
    if (url.pathname === '/usage') return Response.json({ key: { usage: 2, limit: 10 } });
    if (headers.get('authorization') === 'Bearer ' + TAVILY_BAD) return new Response('', { status: 429, headers: { 'Retry-After': '600' } });
    return Response.json({ results: [HIT] });
  } });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + server.address().port;
  let closing;
  function close() {
    closing ??= new Promise((resolve, reject) => {
      server.close((error) => { store?.close(); error ? reject(error) : resolve(); });
      server.closeAllConnections();
    });
    return closing;
  }
  t.after(close);
  function request(path, { method = 'GET', token, body, raw, headers = {} } = {}) {
    if (token !== undefined) headers.Authorization = 'Bearer ' + token;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    return fetch(base + path, { method, headers, body: raw ?? JSON.stringify(body) });
  }
  const admin = (options = {}, route = '/api/config') => request(ADMIN_PREFIX + route, { token: ADMIN, ...options });
  const search = (token, query = '公告验证') => request('/v1/search', { token, method: 'POST', body: { query } });
  return { admin, search, request, calls, close };
}

function exportMcp(fixture, body, token = ADMIN) {
  return fixture.admin({ method: 'POST', body, token }, '/api/mcp-config');
}

function listMcpTools(fixture, token, path = '/v1/mcp') {
  return fixture.request(path, { method: 'POST', token, headers: { Accept: 'application/json, text/event-stream' },
    body: { jsonrpc: '2.0', id: 1, method: 'tools/list' } });
}

test('管理后台用独立的 Bearer 密钥，匿名页面和管理响应只含脱敏数据', async (t) => {
  const { directory, file } = dataFile();
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const f = await start(t, file);
  const page = await f.request(ADMIN_PREFIX);
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-security-policy'), /frame-ancestors 'none'/);
  const html = await page.text();
  assert.match(html, /搜索网关管理后台/);
  assert.equal(await (await f.request(ADMIN_PREFIX + '/')).text(), html);
  const assets = [...html.matchAll(/(?:src|href)="(\/gateway-admin\/assets\/[^"]+)"/g)].map((match) => match[1]);
  assert.ok(assets.some((path) => path.endsWith('.js')));
  assert.ok(assets.some((path) => path.endsWith('.css')));
  for (const path of assets) {
    const asset = await f.request(path);
    assert.equal(asset.status, 200);
    assert.match(asset.headers.get('content-type'), path.endsWith('.js') ? /javascript/ : /text\/css/);
    const source = await asset.text();
    assert.ok(source.length > 0 && !source.includes(ADMIN) && !source.includes(TAVILY_OK));
  }
  assert.ok(!html.includes(ADMIN) && !html.includes(TAVILY_OK));
  for (const response of [await f.admin({ token: undefined }), await f.admin({ token: CLIENT }),
    await f.request(`${ADMIN_PREFIX}/api/config?key=${ADMIN}`)]) {
    assert.equal(response.status, 401);
    assert.match(response.headers.get('www-authenticate'), /^Bearer/);
  }
  assert.equal((await f.search(ADMIN)).status, 401);

  const response = await f.admin();
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const body = await response.text();
  for (const key of [ADMIN, CLIENT, TAVILY_BAD, TAVILY_OK]) assert.ok(!body.includes(key));
  const config = JSON.parse(body);
  assert.equal(config.channels.length, 12);
  assert.equal(config.channels[0].keys.length, 2);
  assert.equal(config.gatewayKeys[0].usageAdmin, true);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.ok(!readFileSync(file).includes(Buffer.from(CLIENT)));

  config.gatewayKeys.push({ label: '权限重合', secret: ADMIN, enabled: true, usageAdmin: false });
  assert.equal((await f.admin({ method: 'PUT', body: config })).status, 400);
  assert.equal((await (await f.admin()).json()).revision, 0);
  await f.close();
});

test('运行状态由管理员读取，显示上游、流式首事件以及渠道切换和额度错误', async (t) => {
  const { directory, file } = dataFile();
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const f = await start(t, file, { TAVILY_API_KEYS: TAVILY_BAD, BRAVE_SEARCH_API_KEYS: BRAVE_OK },
    () => Response.json({ id: 'chatcmpl-test', choices: [{ message: { role: 'assistant', content: '已收到' } }] }));
  const runtimePath = '/api/runtime';
  assert.equal((await f.admin({ token: CLIENT }, runtimePath)).status, 401);
  assert.equal((await (await f.search(CLIENT)).json()).provider, 'brave');
  const streamed = await f.request('/v1/chat/completions', { method: 'POST', token: CLIENT, body: {
    model: 'test-model', stream: true, messages: [{ role: 'user', content: '请联网搜索一条公告' }],
  } });
  assert.equal(streamed.status, 200);
  assert.match(await streamed.text(), /\[DONE\]/);
  const result = await f.admin({}, runtimePath);
  assert.equal(result.status, 200);
  const body = await result.text();
  assert.ok(!body.includes(ADMIN) && !body.includes(TAVILY_BAD) && !body.includes(BRAVE_OK));
  const { upstream, streamFirstEvent, channels } = JSON.parse(body);
  assert.equal(upstream.attempts, 1);
  assert.equal(upstream.lastStatus, 200);
  assert.ok(upstream.lastSuccessAt);
  assert.equal(streamFirstEvent.count, 1);
  const [tavily, brave] = channels;
  assert.equal(tavily.quotaErrors, 1);
  assert.equal(tavily.fallbacks, 1);
  assert.equal(brave.successes, 1);
  assert.ok(brave.lastSuccessAt);
});

test('后台会话支持读取和复制渠道密钥，退出后立即失效', async (t) => {
  const { directory, file } = dataFile();
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const f = await start(t, file);
  const sessionRoute = '/api/session';
  const copyRoute = '/api/copy-key';
  assert.equal((await f.admin({ method: 'POST', token: CLIENT }, sessionRoute)).status, 401);
  const signedIn = await f.admin({ method: 'POST' }, sessionRoute);
  assert.equal(signedIn.status, 200);
  assert.equal(signedIn.headers.get('cache-control'), 'no-store');
  const { token } = await signedIn.json();
  assert.match(token, /^[A-Za-z0-9_-]{43}$/);
  assert.notEqual(token, ADMIN);
  const config = await (await f.admin({ token })).json();
  const key = config.channels.find(({ id }) => id === 'tavily').keys[1];
  assert.equal(key.masked, '••••' + TAVILY_OK.slice(-4));
  assert.equal(key.secret, undefined);
  const body = { channel: 'tavily', keyId: key.id };
  for (const unauthorized of [undefined, CLIENT]) {
    assert.equal((await f.admin({ method: 'POST', body, token: unauthorized }, copyRoute)).status, 401);
  }
  const copied = await f.admin({ method: 'POST', body, token }, copyRoute);
  assert.equal(copied.status, 200);
  assert.equal(copied.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await copied.json(), { secret: TAVILY_OK });
  assert.equal((await f.admin({ method: 'POST', token }, sessionRoute)).status, 403);
  assert.equal((await f.search(token)).status, 401);
  assert.equal((await f.admin({ method: 'DELETE', token }, sessionRoute)).status, 200);
  assert.equal((await f.admin({ token })).status, 401);
});

test('后台生成 MCP 专用密钥后即时生效，重启后可再次复制', async (t) => {
  const { directory, file } = dataFile();
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const forwarded = [];
  const upstream = createServer((req, res) => {
    forwarded.push(req.headers.authorization);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('{"data":[]}');
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  t.after(() => new Promise((resolve) => { upstream.close(resolve); upstream.closeAllConnections(); }));
  const env = { GATEWAY_API_KEYS: '', MCP_USAGE_ADMIN_KEYS: '', NEW_API_AUTH: 'on',
    NEW_API_BASE_URL: 'http://127.0.0.1:' + upstream.address().port };
  const f = await start(t, file, env);
  const initial = await (await f.admin()).json();
  assert.deepEqual(initial.mcp, { enabled: true, path: '/v1/mcp' });
  assert.equal(initial.gatewayKeys.length, 0);
  const create = { revision: initial.revision, keyId: null };
  assert.equal((await exportMcp(f, create, CLIENT)).status, 401);
  const exported = await exportMcp(f, create);
  assert.equal(exported.status, 200);
  assert.equal(exported.headers.get('cache-control'), 'no-store');
  const { secret, keyId, config } = await exported.json();
  assert.equal(config.gatewayKeys[0].id, keyId);
  assert.equal(config.gatewayKeys[0].mcpOnly, true);
  assert.equal(config.gatewayKeys[0].mcpCopyAvailable, true);
  assert.equal(config.gatewayKeys[0].usageAdmin, false);
  assert.ok(!JSON.stringify(config).includes(secret));
  assert.ok(!readFileSync(file).includes(Buffer.from(secret)));
  assert.equal((await exportMcp(f, create)).status, 409);
  const tools = await listMcpTools(f, secret);
  assert.equal(tools.status, 200);
  assert.match(await tools.text(), /web_search/);
  assert.equal((await f.search(secret)).status, 401);
  assert.equal((await f.request('/v1/models', { token: secret })).status, 401);
  assert.equal((await f.request('/v1/models', { token: CLIENT })).status, 200);
  assert.deepEqual(forwarded, ['Bearer ' + CLIENT]);

  config.gatewayKeys[0].label = '代理测试密钥';
  const renamed = await f.admin({ method: 'PUT', body: config });
  assert.equal(renamed.status, 200);
  await f.close();

  const restarted = await start(t, file, env);
  const current = await (await restarted.admin()).json();
  assert.equal(current.gatewayKeys[0].label, '代理测试密钥');
  assert.equal(current.gatewayKeys[0].mcpOnly, true);
  const repeated = await exportMcp(restarted, { revision: current.revision, keyId });
  assert.equal(repeated.status, 200);
  const repeatedData = await repeated.json();
  assert.equal(repeatedData.secret, secret);
  assert.equal(repeatedData.config.revision, current.revision);
  assert.equal((await listMcpTools(restarted, secret, '/mcp')).status, 200);
  current.gatewayKeys[0].enabled = false;
  assert.equal((await restarted.admin({ method: 'PUT', body: current })).status, 200);
  assert.equal((await listMcpTools(restarted, secret)).status, 401);
  assert.equal((await exportMcp(restarted, { revision: current.revision + 1, keyId })).status, 404);
});

test('已有密钥验证原值后可复用加密副本，更换管理员密钥时可重新验证', async (t) => {
  const { directory, file } = dataFile();
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const f = await start(t, file);
  const original = await (await f.admin()).json();
  assert.equal(original.gatewayKeys[0].mcpCopyAvailable, false);
  const keyId = original.gatewayKeys[0].id;
  const selected = { revision: original.revision, keyId };
  assert.equal((await exportMcp(f, selected)).status, 422);
  assert.equal((await exportMcp(f, { ...selected, secret: NEW_CLIENT })).status, 400);
  const verified = await exportMcp(f, { ...selected, secret: CLIENT });
  assert.equal(verified.status, 200);
  const { secret, config } = await verified.json();
  assert.equal(secret, CLIENT);
  assert.equal(config.gatewayKeys[0].mcpCopyAvailable, true);
  assert.equal(config.gatewayKeys[0].mcpOnly, false);
  assert.ok(!JSON.stringify(config).includes(CLIENT));
  assert.ok(!readFileSync(file).includes(Buffer.from(CLIENT)));
  const reuse = await exportMcp(f, { revision: config.revision, keyId });
  assert.equal((await reuse.json()).secret, CLIENT);
  assert.equal((await f.search(CLIENT)).status, 200);
  await f.close();

  const changedAdmin = 'fixture-rotated-management-key';
  const restarted = await start(t, file, { GATEWAY_ADMIN_KEY: changedAdmin });
  const rotated = await (await restarted.admin({ token: changedAdmin })).json();
  assert.equal(rotated.gatewayKeys[0].mcpCopyAvailable, false);
  assert.equal((await listMcpTools(restarted, CLIENT)).status, 200);
  const copy = { revision: rotated.revision, keyId };
  assert.equal((await exportMcp(restarted, copy, changedAdmin)).status, 422);
  const recovered = await exportMcp(restarted, { ...copy, secret: CLIENT }, changedAdmin);
  assert.equal((await recovered.json()).secret, CLIENT);
});

test('MCP 关闭时后台显示启用方式并保留现有密钥', async (t) => {
  const { directory, file } = dataFile();
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const f = await start(t, file, { MCP_ENABLED: 'off' });
  const original = await (await f.admin()).json();
  assert.equal(original.mcp.enabled, false);
  const response = await exportMcp(f, { revision: original.revision, keyId: null });
  assert.equal(response.status, 409);
  assert.match((await response.json()).error.message, /MCP_ENABLED=on/);
  assert.deepEqual(await (await f.admin()).json(), original);
});

test('渠道测试详情保留成功和失败的实际请求响应，并遮盖凭证', async (t) => {
  const { directory, file } = dataFile();
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const f = await start(t, file, {}, null, (_url, _init, headers) => {
    if (headers.get('authorization') === 'Bearer ' + TAVILY_BAD) {
      return new Response('渠道错误 Bearer ' + TAVILY_BAD + ' ' + 'x'.repeat(40 * 1024), { status: 429 });
    }
    return Response.json({ results: [HIT], echo: TAVILY_OK, access_token: 'fixture-private-response-token' },
      { headers: { 'X-Request-ID': 'fixture-search-request', 'Set-Cookie': 'session=fixture-response-cookie' } });
  });
  const config = await (await f.admin()).json();
  const channel = config.channels.find(({ id }) => id === 'tavily');
  const check = (keyId, options = {}) => f.admin({ method: 'POST', body: { channel: channel.id, keyId }, ...options }, '/api/test');
  assert.equal((await check(channel.keys[1].id, { token: CLIENT })).status, 401);
  const successResponse = await check(channel.keys[1].id);
  const raw = await successResponse.text();
  for (const secret of [TAVILY_OK, 'fixture-private-response-token', 'fixture-response-cookie']) assert.ok(!raw.includes(secret));
  const success = JSON.parse(raw);
  assert.equal(success.ok, true);
  assert.equal(success.results, 1);
  const [{ request, response }] = success.exchanges;
  assert.equal(request.method, 'POST');
  assert.equal(request.url, 'https://api.tavily.com/search');
  assert.equal(request.headers.authorization, '[已遮盖]');
  assert.equal(JSON.parse(request.body).query, 'IANA example domains');
  assert.equal(response.status, 200);
  assert.equal(response.headers['x-request-id'], 'fixture-search-request');
  assert.equal(response.headers['set-cookie'], '[已遮盖]');
  assert.deepEqual(JSON.parse(response.body).results, [HIT]);

  const failure = await (await check(channel.keys[0].id)).json();
  assert.equal(failure.ok, false);
  assert.equal(failure.exchanges[0].response.status, 429);
  assert.match(failure.exchanges[0].response.body, /^渠道错误 Bearer/);
  assert.ok(failure.exchanges[0].response.truncated);
  assert.ok(!JSON.stringify(failure).includes(TAVILY_BAD));
});

test('后台额度按密钥 ID 返回，余额接口使用对应的搜索密钥', async (t) => {
  const { directory, file } = dataFile();
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const keen = 'fixture-keenable-balance';
  const tiny = 'fixture-tinyfish-balance';
  const f = await start(t, file, { SEARCH_ORDER: 'tavily,keenable,tinyfish', KEENABLE_PUBLIC: 'on',
    KEENABLE_API_KEYS: keen, TINYFISH_API_KEYS: tiny }, null, (url, init, headers) => {
    if (url.hostname === 'api.keenable.ai' && url.pathname === '/v1/billing') {
      assert.equal(init.method ?? 'GET', 'GET');
      assert.equal(headers.get('x-api-key'), keen);
      return Response.json({ account: { balance: { available: { amount_decimal: '2.0005', currency: 'usd' } } } });
    }
    if (url.hostname === 'agent.tinyfish.ai' && url.pathname === '/v1/wallet') {
      assert.equal(headers.get('x-api-key'), tiny);
      return Response.json({ available_balance: '-0.50', currency: 'USD' });
    }
  });
  const config = await (await f.admin()).json();
  const tavily = config.channels.find(({ id }) => id === 'tavily');
  tavily.keys[0].enabled = false;
  const saved = await f.admin({ method: 'PUT', body: config });
  assert.equal(saved.status, 200);
  const response = await f.admin({}, '/api/quotas');
  const json = await response.json();
  assert.equal(json.sources.keenable, 'endpoint');
  assert.equal(json.sources.tinyfish, 'endpoint');
  assert.equal(json.sources.brave, 'headers');
  assert.equal(json.sources.parallel, null);
  assert.ok(Number.isFinite(Date.parse(json.readAt)));
  const byProvider = new Map(json.channels.map(({ provider, quotas }) => [provider, quotas]));
  assert.deepEqual(byProvider.get('tavily').map(({ keyId }) => keyId), [tavily.keys[1].id]);
  assert.deepEqual(byProvider.get('keenable')[0].quota.windows, [{ scope: 'organization', unit: 'usd', balance: 2.0005 }]);
  assert.deepEqual(byProvider.get('tinyfish')[0].quota.windows, [{ scope: 'wallet', unit: 'usd', balance: -0.5 }]);
});

test('Parallel 可在后台启用公开搜索并优先使用启用的 API 密钥', async (t) => {
  const { directory, file } = dataFile();
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const version = '2025-11-25';
  const session = 'fixture-parallel-transport-session';
  const steps = [];
  const f = await start(t, file, { SEARCH_ORDER: 'parallel', TAVILY_API_KEYS: '' }, null, (url, init, headers) => {
    if (url.hostname === 'api.parallel.ai') {
      assert.equal(url.pathname, '/v1/search');
      assert.equal(headers.get('x-api-key'), 'fixture-parallel-key');
      steps.push('REST');
      return Response.json({ results: [HIT] });
    }
    assert.equal(url.href, 'https://mcp.parallel.ai/mcp');
    assert.equal(headers.get('authorization'), null);
    assert.equal(headers.get('x-api-key'), null);
    const rpc = init.method === 'DELETE' ? { method: 'DELETE' } : JSON.parse(init.body);
    steps.push(rpc.method);
    const stream = (result) => new Response('event: message\r\ndata: ' + JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result }) + '\r\n\r\n',
      { headers: { 'Content-Type': 'text/event-stream', 'Mcp-Session-Id': session } });
    if (rpc.method === 'initialize') return stream({ protocolVersion: version });
    assert.equal(headers.get('mcp-session-id'), session);
    assert.equal(headers.get('mcp-protocol-version'), version);
    if (rpc.method === 'notifications/initialized') return new Response(null, { status: 202 });
    if (rpc.method === 'DELETE') return new Response(null, { status: 204 });
    assert.equal(rpc.params.name, 'web_search');
    assert.equal(rpc.params.arguments.search_queries.length, 1);
    return stream({ structuredContent: { results: [HIT] } });
  });
  const draft = await (await f.admin()).json();
  const parallel = draft.channels.find(({ id }) => id === 'parallel');
  assert.equal(parallel.allowsKeyless, true);
  parallel.keyless = true;
  const enabled = await (await f.admin({ method: 'PUT', body: draft })).json();
  assert.equal((await (await f.search(CLIENT)).json()).provider, 'parallel');
  assert.deepEqual(steps, ['initialize', 'notifications/initialized', 'tools/call', 'DELETE']);
  const raw = await (await f.admin({ method: 'POST', body: { channel: 'parallel' } }, '/api/test')).text();
  assert.ok(!raw.includes(session));
  assert.equal(JSON.parse(raw).exchanges[2].response.status, 200);

  enabled.channels.find(({ id }) => id === 'parallel').keys.push({
    label: 'Parallel 密钥', enabled: true, secret: 'fixture-parallel-key',
  });
  assert.equal((await f.admin({ method: 'PUT', body: enabled })).status, 200);
  assert.equal((await (await f.search(CLIENT, '密钥查询')).json()).provider, 'parallel');
  assert.equal(steps.at(-1), 'REST');
  const seeded = readSettings({ NEW_API_BASE_URL: 'http://new-api:3000', GATEWAY_API_KEYS: CLIENT,
    SEARCH_ORDER: 'parallel', PARALLEL_PUBLIC: 'on' });
  assert.deepEqual(seeded.searchProviders.parallel.keys, [null]);
});

test('表格预览支持 CSV、粘贴和 Excel，保存后保留备注与密钥末四位', async (t) => {
  const { directory, file } = dataFile();
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const f = await start(t, file);
  const excelType = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
  const preview = (type, raw, token = ADMIN) => f.admin({ method: 'POST', token, raw, headers: {
    'Content-Type': type,
  } }, '/api/import');
  const expected = [
    { provider: 'tavily', secret: '0001234', remark: '备用,保留前导零' },
    { provider: 'brave', secret: 'fixture-brave-table-key', remark: '办公环境' },
  ];
  const book = utils.book_new();
  utils.book_append_sheet(book, utils.aoa_to_sheet([
    ['备注', '提供商', '秘钥'],
    ['备用,保留前导零', 'TAVILY', '0001234'],
    ['办公环境', 'Brave Search', 'fixture-brave-table-key'],
  ]), '密钥');
  const inputs = [
    ['text/csv', '\uFEFF提供商,密钥,备注\r\nTavily,0001234,"备用,保留前导零"\r\nBrave,fixture-brave-table-key,办公环境'],
    ['text/plain', '提供商\t密钥\t备注\nTavily\t0001234\t备用,保留前导零\n\nBrave\tfixture-brave-table-key\t办公环境'],
    [excelType, write(book, { bookType: 'xlsx', type: 'buffer' })],
    ['application/vnd.ms-excel', write(book, { bookType: 'biff8', type: 'buffer' })],
  ];
  assert.equal((await preview(...inputs[0], CLIENT)).status, 401);
  for (const [type, raw] of inputs) {
    const result = await preview(type, raw);
    assert.equal(result.status, 200);
    assert.deepEqual((await result.json()).entries, expected);
  }
  const unknown = await preview('text/plain', 'provider key remark\nunknown fixture-do-not-echo 测试');
  assert.equal(unknown.status, 400);
  const error = await unknown.text();
  assert.match(error, /第 2 行的提供商未识别/);
  assert.ok(!error.includes('fixture-do-not-echo'));

  const draft = await (await f.admin()).json();
  assert.equal(draft.revision, 0);
  for (const { provider, secret, remark } of expected) {
    draft.channels.find(({ id }) => id === provider).keys.push({ label: '', secret, remark, enabled: true, imported: true });
  }
  const saved = await f.admin({ method: 'PUT', body: draft });
  assert.equal(saved.status, 200);
  const savedText = await saved.text();
  const savedDraft = JSON.parse(savedText);
  for (const { provider, secret, remark } of expected) {
    const key = savedDraft.channels.find(({ id }) => id === provider).keys.at(-1);
    assert.equal(key.remark, remark);
    assert.equal(key.masked, '••••' + secret.slice(-4));
    assert.ok(!savedText.includes(secret));
  }
  const tavily = savedDraft.channels.find(({ id }) => id === 'tavily');
  delete tavily.keys.at(-1).remark;
  const oldEditorSave = await f.admin({ method: 'PUT', body: savedDraft });
  assert.equal(oldEditorSave.status, 200);
  assert.equal((await oldEditorSave.json()).channels.find(({ id }) => id === 'tavily').keys.at(-1).remark, expected[0].remark);
});

test('下载的 Excel 和 CSV 模板覆盖所有渠道，填写后可导入', async (t) => {
  const { directory, file } = dataFile();
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const f = await start(t, file);
  const paths = ['/templates/channel-keys.xlsx', '/templates/channel-keys.csv'];
  const [excel, csv] = await Promise.all(paths.map((path) => f.request(ADMIN_PREFIX + path)));
  const excelType = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
  for (const [res, type] of [[excel, excelType], [csv, 'text/csv; charset=utf-8']]) {
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), type);
    assert.match(res.headers.get('content-disposition'), /^attachment; filename=/);
  }

  const raw = Buffer.from(await excel.arrayBuffer());
  const book = read(raw, { bookFiles: true, cellNF: true, sheetStubs: true });
  const header = ['提供商', '密钥', '备注'];
  assert.deepEqual(book.SheetNames, ['填写密钥', '渠道示例']);
  const entry = book.Sheets['填写密钥'];
  assert.deepEqual(utils.sheet_to_json(entry, { header: 1, blankrows: false }), [header]);
  const { channels } = await (await f.admin()).json();
  assert.deepEqual(Object.keys(CHANNEL_REFERENCE).sort(), channels.map(({ id }) => id).sort());
  const lastRow = 1 + MAX_CHANNEL_KEYS * channels.length;
  const reference = Object.values(CHANNEL_REFERENCE);
  const sourceEnd = 5 + reference.length;
  const guide = book.Sheets['渠道示例'];
  assert.deepEqual(utils.sheet_to_json(guide, { header: 1, range: 'B6:C' + sourceEnd }),
    reference.map(({ name, example }) => [name, example]));
  assert.ok(reference.every(({ example }) => !KEY_FORMAT.test(example)));
  assert.equal(entry.B2.z, '@');
  assert.equal(entry['B' + lastRow].z, '@');
  const validation = Buffer.from(book.files['xl/worksheets/sheet1.xml'].content).toString('utf8');
  assert.ok(validation.includes('sqref="A2:A' + lastRow + '"'));
  assert.match(validation, /<(?:\w+:)?formula1>SearchProviders<\/(?:\w+:)?formula1>/);
  assert.equal(book.Workbook.Names.find(({ Name }) => Name === 'SearchProviders').Ref, "'渠道示例'!$B$6:$B$" + sourceEnd);

  const csvText = Buffer.from(await csv.arrayBuffer()).toString('utf8');
  assert.equal(csvText, '\uFEFF' + header.join(',') + '\n');
  const preview = (type, body) => f.admin({ method: 'POST', raw: body, headers: { 'Content-Type': type } }, '/api/import');
  assert.equal((await preview(excelType, raw)).status, 400);
  assert.equal((await preview('text/csv', csvText)).status, 400);
  const example = [['自定义接口', '00001822', '从模板导入']];
  utils.sheet_add_aoa(entry, example, { origin: 'A2' });
  const filledWorkbook = write(book, { bookType: 'xlsx', type: 'buffer' });
  for (const [type, body] of [[excelType, filledWorkbook], ['text/csv', csvText + example[0].join(',')]]) {
    const res = await preview(type, body);
    assert.equal(res.status, 200);
    assert.deepEqual((await res.json()).entries, [{ provider: 'custom', secret: '00001822', remark: '从模板导入' }]);
  }
});

test('批量保存跳过渠道和客户端的重复密钥，并优先保留已有记录', async (t) => {
  const { directory, file } = dataFile();
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const f = await start(t, file);
  const draft = await (await f.admin()).json();
  const tavily = draft.channels.find((channel) => channel.id === 'tavily');
  const imported = (secret) => ({ label: '', enabled: true, imported: true, secret });
  tavily.keys[0].enabled = false;
  const oldTavily = { ...tavily.keys[0] };
  const oldClient = { ...draft.gatewayKeys[0] };
  const newTavily = 'fixture-tavily-bulk-added';
  tavily.keys.unshift(imported(TAVILY_BAD), imported(newTavily));
  tavily.keys.push(...Array.from({ length: 256 }, () => imported(TAVILY_OK)));
  draft.gatewayKeys.unshift(
    { ...imported(CLIENT), usageAdmin: false },
    { ...imported(NEW_CLIENT), usageAdmin: false },
    { ...imported(NEW_CLIENT), usageAdmin: true },
  );

  const saved = await f.admin({ method: 'PUT', body: draft });
  assert.equal(saved.status, 200);
  const body = await saved.text();
  assert.ok(!body.includes(newTavily) && !body.includes(NEW_CLIENT));
  const config = JSON.parse(body);
  const tavilyKeys = config.channels.find((channel) => channel.id === 'tavily').keys;
  assert.equal(tavilyKeys.length, 3);
  assert.deepEqual(tavilyKeys[0], oldTavily);
  assert.equal(tavilyKeys[2].label, '密钥 3');
  assert.equal(config.gatewayKeys.length, 2);
  assert.deepEqual(config.gatewayKeys[0], oldClient);
  assert.equal(config.gatewayKeys[1].usageAdmin, false);
  assert.equal((await f.search(NEW_CLIENT)).status, 200);

  config.gatewayKeys.push({ label: '手动重复', enabled: true, usageAdmin: false, secret: NEW_CLIENT });
  assert.equal((await f.admin({ method: 'PUT', body: config })).status, 400);
  assert.equal((await (await f.admin()).json()).gatewayKeys.length, 2);
});

test('后台保存和重启后，对话使用实际启用的搜索渠道决定是否提供搜索工具', async (t) => {
  const { directory, file } = dataFile();
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const names = [];
  function model(body) {
    names.push(body.tools.map((tool) => tool.function.name));
    return Response.json({ choices: [{ message: { role: 'assistant', content: '已收到工具声明' } }] });
  }
  async function ask(f) {
    const response = await f.request('/v1/chat/completions', { method: 'POST', token: CLIENT, body: {
      model: 'test-model', messages: [{ role: 'user', content: '你有没有 WebSearch 工具？' }],
    } });
    assert.equal(response.status, 200);
    await response.json();
    return names.at(-1);
  }

  const env = { SEARCH_AUTO: 'intent', TAVILY_API_KEYS: '' };
  const f = await start(t, file, env, model);
  assert.deepEqual(await ask(f), ['web_fetch']);
  const draft = await (await f.admin()).json();
  draft.channels.find((channel) => channel.id === 'tavily').keys.push({
    label: '搜索渠道密钥', secret: TAVILY_OK, enabled: true,
  });
  assert.equal((await f.admin({ method: 'PUT', body: draft })).status, 200);
  assert.deepEqual(await ask(f), ['web_search', 'web_fetch']);
  await f.close();

  const restarted = await start(t, file, env, model);
  assert.deepEqual(await ask(restarted), ['web_search', 'web_fetch']);
  const active = await (await restarted.admin()).json();
  active.channels.find((channel) => channel.id === 'tavily').enabled = false;
  assert.equal((await restarted.admin({ method: 'PUT', body: active })).status, 200);
  assert.deepEqual(await ask(restarted), ['web_fetch']);
});

test('后台保存即切换渠道和访问密钥，保留同一凭证的冷却并在重启后恢复', async (t) => {
  const { directory, file } = dataFile();
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const f = await start(t, file);
  const initial = await (await f.search(CLIENT)).json();
  assert.equal(initial.provider, 'tavily');
  const draft = await (await f.admin()).json();
  const tavily = draft.channels.find((channel) => channel.id === 'tavily');
  const brave = draft.channels.find((channel) => channel.id === 'brave');
  assert.equal(tavily.keys[0].lastStatus, 429);
  assert.ok(tavily.keys[0].cooldownUntil);
  const beforeCooldown = tavily.keys[0].cooldownUntil;
  brave.keys.push({ label: '备用搜索', secret: BRAVE_OK, enabled: true });
  draft.channels = [brave, ...draft.channels.filter((channel) => channel !== brave)];
  draft.gatewayKeys[0].enabled = false;
  draft.gatewayKeys.push({ label: '新的客户端', secret: NEW_CLIENT, enabled: true, usageAdmin: false });

  const saved = await f.admin({ method: 'PUT', body: draft });
  assert.equal(saved.status, 200);
  const data = await saved.json();
  assert.equal(data.revision, 1);
  assert.equal(data.channels.find((channel) => channel.id === 'tavily').keys[0].cooldownUntil, beforeCooldown);
  assert.equal((await f.search(CLIENT)).status, 401);
  assert.equal((await (await f.search(NEW_CLIENT)).json()).provider, 'brave');
  assert.equal(f.calls.at(-1).brave, BRAVE_OK);
  assert.deepEqual((await (await f.request('/healthz')).json()).providers, ['brave', 'tavily']);
  assert.equal((await f.admin({ method: 'PUT', body: draft })).status, 409);

  const check = await f.admin({ method: 'POST', body: { channel: 'tavily', keyId: tavily.keys[0].id } }, '/api/test');
  assert.equal(check.status, 200);
  const testResult = await check.json();
  assert.equal(testResult.ok, false);
  assert.equal(testResult.status, 429);
  const quotas = await (await f.admin({}, '/api/quotas')).json();
  assert.equal(quotas.channels[0].quotas[0].quota.windows[1].remaining, 83);
  assert.equal((await f.admin({ token: NEW_CLIENT }, '/api/quotas')).status, 401);

  const mcpUsage = () => f.request('/v1/mcp', { method: 'POST', token: NEW_CLIENT, headers: {
    Accept: 'application/json, text/event-stream',
  }, body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'web_usage', arguments: {} } } });
  const quotaDenied = await mcpUsage();
  assert.equal(quotaDenied.status, 200);
  assert.doesNotMatch(await quotaDenied.text(), /"quotas"/);
  data.gatewayKeys.find((key) => key.label === '新的客户端').usageAdmin = true;
  assert.equal((await f.admin({ method: 'PUT', body: data })).status, 200);
  const quotaAllowed = await mcpUsage();
  assert.equal(quotaAllowed.status, 200);
  assert.match(await quotaAllowed.text(), /"quotas"/);
  await f.close();

  const replacementAdmin = 'fixture-different-management-key';
  const restarted = await start(t, file, { GATEWAY_ADMIN_KEY: replacementAdmin, SEARCH_ORDER: 'old-environment-data' });
  assert.equal((await restarted.admin()).status, 401);
  assert.equal((await restarted.admin({ token: replacementAdmin })).status, 200);
  assert.equal((await restarted.search(CLIENT)).status, 401);
  assert.equal((await (await restarted.search(NEW_CLIENT)).json()).provider, 'brave');
  await restarted.close();

  const offlineAdmin = await start(t, file, { GATEWAY_ADMIN_KEY: '' });
  assert.equal((await offlineAdmin.request(ADMIN_PREFIX)).status, 404);
  assert.equal((await offlineAdmin.search(CLIENT)).status, 401);
  assert.equal((await (await offlineAdmin.search(NEW_CLIENT)).json()).provider, 'brave');
  await offlineAdmin.close();
});
