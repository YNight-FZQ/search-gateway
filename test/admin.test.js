import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { openConfigurationStore } from '../src/configuration.js';
import { createGateway } from '../src/server.js';
import { readSettings } from '../src/settings.js';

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

async function start(t, file, values = {}, model) {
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
  function request(path, { method = 'GET', token, body, headers = {} } = {}) {
    if (token !== undefined) headers.Authorization = 'Bearer ' + token;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    return fetch(base + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  }
  const admin = (options = {}, route = '/api/config') => request(ADMIN_PREFIX + route, { token: ADMIN, ...options });
  const search = (token, query = '公告验证') => request('/v1/search', { token, method: 'POST', body: { query } });
  return { admin, search, request, calls, close };
}

test('管理后台用独立的 Bearer 密钥，匿名页面和管理响应只含脱敏数据', async (t) => {
  const { directory, file } = dataFile();
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const f = await start(t, file);
  const page = await f.request(ADMIN_PREFIX);
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-security-policy'), /frame-ancestors 'none'/);
  const html = await page.text();
  assert.match(html, /管理员密钥/);
  assert.match(html, /运行状态/);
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
