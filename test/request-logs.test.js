import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { openConfigurationStore } from '../apps/gateway/src/config/configuration.js';
import { readSettings } from '../apps/gateway/src/config/settings.js';
import { createGateway } from '../apps/gateway/src/http/server.js';
import { createLogger } from '../apps/gateway/src/observability/logger.js';
import { openRequestLogs } from '../apps/gateway/src/observability/request-logs.js';

const ADMIN = 'fixture-history-admin';
const CLIENT = 'fixture-history-client';
const TAVILY = ['fixture-history-tavily-1', 'fixture-history-tavily-2'];
const BRAVE = 'fixture-history-brave';
const PAGE = 'https://news.example.org/notice';
const LOGS = '/gateway-admin/api/logs';

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'gateway-request-logs-test-'));
  const file = join(directory, 'logs.sqlite');
  let close = async () => {};
  t.after(async () => {
    await close();
    rmSync(directory, { recursive: true, force: true });
  });

  async function start(values = {}) {
    await close();
    const configFilename = join(directory, 'gateway.sqlite');
    const settings = readSettings({
      NEW_API_BASE_URL: 'http://127.0.0.1:1', NEW_API_WEB_PROXY: 'on', LOG_LEVEL: 'silent',
      GATEWAY_ADMIN_KEY: ADMIN, GATEWAY_API_KEYS: CLIENT, SEARCH_AUTO: 'always', MCP_ENABLED: 'on',
      TAVILY_API_KEYS: TAVILY.join(','), BRAVE_SEARCH_API_KEYS: BRAVE, SEARCH_ORDER: 'tavily,brave', ...values,
    }, { storedConfiguration: existsSync(configFilename) });
    const logger = createLogger(settings.logLevel);
    const configurationStore = await openConfigurationStore(settings, configFilename);
    const requestLogs = openRequestLogs(settings, directory, logger);
    const server = createGateway(settings, {
      configurationStore, requestLogs, logger,
      fetchRequest(raw) {
        const url = new URL(raw);
        if (url.origin === settings.newApi.origin) {
          return Response.json({ id: 'chat-test', choices: [{ message: { role: 'assistant', content: '模型输出验收标记' } }] });
        }
        if (url.hostname === 'api.tavily.com') return new Response(null, { status: 429, headers: { 'Retry-After': '120' } });
        assert.equal(url.hostname, 'api.search.brave.com');
        return Response.json({ web: { results: [{ title: '测试公告', url: PAGE,
          description: '可见摘要 ' + BRAVE + ' api_key="fixture-response-field"' }] } });
      },
      pageTransport: {
        resolver: () => [{ address: '93.184.216.34', family: 4 }],
        request: (url) => {
          const markdown = '# 测试正文\n\nPassword: fixture-page-password\n\n' + '多字节正文'.repeat(2300);
          return Object.assign(Readable.from([Buffer.from(markdown)]), {
            statusCode: url.pathname === '/missing' ? 404 : 200, headers: { 'content-type': 'text/markdown; charset=utf-8' },
          });
        },
      },
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const origin = 'http://127.0.0.1:' + server.address().port;
    let shuttingDown;
    close = () => shuttingDown ??= (async () => {
      await new Promise((resolve, reject) => {
        server.close((error) => error ? reject(error) : resolve());
        server.closeAllConnections();
      });
      await requestLogs?.close();
      configurationStore.close();
    })();

    function request(path, { token, body, headers = {} } = {}) {
      if (token) headers.authorization = 'Bearer ' + token;
      if (body) headers['content-type'] = 'application/json';
      return fetch(origin + path, { headers, method: body ? 'POST' : 'GET', body: JSON.stringify(body) });
    }
    const post = (path, body, headers) => request(path, { token: CLIENT, body, headers });
    const admin = (suffix = '') => request(LOGS + suffix, { token: ADMIN });
    const list = async (params = '') => {
      const response = await admin(params);
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('cache-control'), 'no-store');
      return response.json();
    };
    const detail = async (response) => {
      const result = await admin('/' + response.headers.get('x-web-gateway-id'));
      assert.equal(result.status, 200);
      return result.json();
    };
    return { request, post, admin, list, detail };
  }
  return { file, start, close: () => close() };
}

test('后台请求日志经过鉴权，支持筛选分页、密钥切换和脱敏正文', async (t) => {
  const f = fixture(t);
  const app = await f.start({ LOG_CLIENT_IP: 'on' });
  const extraKey = 'fixture-alternate-client';
  const search = await app.post('/v1/search?api_key=fixture-url-parameter', {
    query: '核对公告', api_key: 'fixture-secret-field', nested: { sessionId: 'fixture-private-session' },
    note: [CLIENT, ADMIN, extraKey, 'Bearer fixture-bearer-text'].join(' '),
    url: 'https://login:fixture-userinfo@news.example.org/?access%5Ftoken=fixture-url-token&view=public',
    extra: '多字节请求'.repeat(2400),
  }, { 'x-api-key': extraKey });
  assert.equal(search.status, 200);
  const result = await search.json();
  assert.equal(result.provider, 'brave');
  assert.ok(result.results[0].content.includes(BRAVE));

  const log = await app.detail(search);
  assert.equal(log.client_ip, '127.0.0.1');
  assert.deepEqual(log.providers, ['tavily', 'brave']);
  assert.deepEqual(log.events.filter(({ event }) => event === 'provider.attempt')
    .map(({ provider, key_slot, outcome }) => [provider, key_slot, outcome]),
  [['tavily', 1, 'error'], ['tavily', 2, 'error'], ['brave', 1, 'success']]);
  assert.ok(log.events.some(({ event, next_provider }) => event === 'provider.fallback' && next_provider === 'brave'));
  assert.equal(log.requestPreview.truncated, true);
  assert.ok(Buffer.byteLength(log.requestPreview.text) <= 8 * 1024);
  assert.match(log.requestPreview.text, /核对公告.*已遮盖.*view=public/);
  assert.match(log.responsePreview.text, /可见摘要.*已遮盖/);

  const fetched = await app.post('/coding/v1/fetch', { url: PAGE });
  assert.equal(fetched.status, 200);
  assert.match(fetched.headers.get('content-type'), /^text\/markdown/);
  assert.match(await fetched.text(), /测试正文.*fixture-page-password/s);
  const fetchLog = await app.detail(fetched);
  assert.equal(fetchLog.responsePreview.format, 'markdown');
  assert.equal(fetchLog.responsePreview.truncated, true);
  assert.ok(Buffer.byteLength(fetchLog.responsePreview.text) <= 24 * 1024);
  assert.match(fetchLog.responsePreview.text, /测试正文.*Password: \[已遮盖\]/s);
  assert.doesNotMatch(fetchLog.responsePreview.text, /\uFFFD/);

  const failed = await app.post('/v1/fetch', { url: 'https://news.example.org/missing' });
  assert.equal(failed.status, 422);
  assert.match((await app.detail(failed)).responsePreview.text, /网页服务器返回 HTTP 404/);
  await app.request('/healthz');
  await app.request('/gateway-admin');
  assert.equal((await app.request(LOGS)).status, 401);
  assert.equal((await app.request(LOGS + '/' + log.request_id, { token: CLIENT })).status, 401);
  assert.equal((await app.admin('?status=abc')).status, 400);
  assert.equal((await app.admin('/invalid-id')).status, 404);

  const alpha = await app.list('?limit=1');
  assert.equal(alpha.retentionDays, 7);
  assert.equal(alpha.items[0].status_code, 422);
  assert.equal(alpha.items[0].responsePreview, undefined);
  const beta = await app.list('?limit=1&before=' + alpha.nextCursor);
  assert.equal(beta.items[0].route, '/coding/v1/fetch');
  assert.equal((await app.list('?limit=1&before=' + beta.nextCursor)).nextCursor, null);
  assert.equal((await app.list('?route=/v1/search&status=200&outcome=success&provider=tavily&request_id=' + log.request_id)).items.length, 1);
  assert.equal((await app.list('?status=422&outcome=error')).items.length, 1);
  assert.equal((await app.list('?provider=direct')).items[0].request_id, fetchLog.request_id);
  assert.equal((await app.list('?from=' + (Date.now() + 60_000))).items.length, 0);
  assert.equal((await app.list()).items.length, 3);

  await f.close();
  assert.equal(statSync(f.file).mode & 0o777, 0o600);
  const saved = readFileSync(f.file);
  for (const secret of [ADMIN, CLIENT, extraKey, ...TAVILY, BRAVE, 'fixture-bearer-text', 'fixture-url-parameter',
    'fixture-response-field', 'fixture-secret-field', 'fixture-private-session', 'fixture-userinfo', 'fixture-url-token', 'fixture-page-password']) {
    assert.ok(!JSON.stringify([log, fetchLog]).includes(secret));
    assert.ok(!saved.includes(Buffer.from(secret)));
  }
});

test('重启保留日志并清理过期记录，模型和 MCP 只持久化摘要与事件', async (t) => {
  const f = fixture(t);
  const app = await f.start();
  const model = await app.post('/v1/chat/completions', {
    model: 'test-model', stream: true, messages: [{ role: 'user', content: '模型输入验收标记' }],
  });
  assert.equal(model.status, 200);
  assert.match(await model.text(), /模型输出验收标记/);
  const modelLog = await app.detail(model);
  assert.equal(modelLog.streaming, 1);
  assert.equal(modelLog.requestPreview, null);
  assert.equal(modelLog.responsePreview, null);
  assert.ok(modelLog.events.some(({ event }) => event === 'upstream.response'));

  const mcp = await app.post('/v1/mcp', {
    jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'web_search', arguments: { query: 'MCP 输入验收标记' } },
  }, { Accept: 'application/json, text/event-stream' });
  assert.equal(mcp.status, 200);
  assert.match(await mcp.text(), /测试公告/);
  const mcpLog = await app.detail(mcp);
  assert.equal(mcpLog.requestPreview, null);
  assert.equal(mcpLog.responsePreview, null);
  assert.ok(mcpLog.events.some(({ event, operation }) => event === 'mcp.tool' && operation === 'web_search'));

  const expired = await app.post('/v1/search', { query: '过期留存验收' });
  const expiredId = expired.headers.get('x-web-gateway-id');
  assert.ok((await app.detail(expired)).requestPreview);
  await f.close();
  const db = new DatabaseSync(f.file);
  db.prepare('UPDATE request_logs SET time_ms = ? WHERE request_id = ?').run(Date.now() - 48 * 3_600_000, expiredId);
  db.close();

  const restarted = await f.start({ REQUEST_LOG_RETENTION_DAYS: '1', REQUEST_LOG_BODY: 'off' });
  assert.equal((await restarted.detail(model)).request_id, modelLog.request_id);
  assert.equal((await restarted.admin('/' + expiredId)).status, 404);
  const fresh = await restarted.post('/v1/search', { query: '关闭正文验收标记' });
  const freshLog = await restarted.detail(fresh);
  assert.equal(freshLog.requestPreview, null);
  assert.equal(freshLog.responsePreview, null);
  assert.equal((await restarted.list()).bodyEnabled, false);
  await f.close();

  const checked = new DatabaseSync(f.file);
  try { assert.equal(checked.prepare('SELECT COUNT(*) AS count FROM request_logs').get().count, 3); }
  finally { checked.close(); }
  const saved = readFileSync(f.file, 'utf8');
  assert.doesNotMatch(saved, /模型输入验收标记|模型输出验收标记|MCP 输入验收标记|关闭正文验收标记/);
});

test('可以关闭后台日志，日志文件不可用时网关继续执行搜索', async (t) => {
  const f = fixture(t);
  for (const values of [{ REQUEST_LOG_RETENTION_DAYS: '0' }, { ACCESS_LOG: 'off' }]) {
    const app = await f.start(values);
    assert.equal((await app.list()).enabled, false);
    assert.equal(existsSync(f.file), false);
  }
  await f.close();
  mkdirSync(f.file);
  const app = await f.start();
  assert.equal((await app.admin()).status, 503);
  assert.equal((await app.post('/v1/search', { query: '日志故障验收' })).status, 200);
});
