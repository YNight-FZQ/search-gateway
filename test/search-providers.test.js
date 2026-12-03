import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createSearchService } from '../apps/gateway/src/web-tools/search.js';
import { readSettings } from '../apps/gateway/src/config/settings.js';

const HIT = { title: '系统公告', url: 'https://news.example.org/release', content: '这里是搜索摘要' };
const BASE_ENV = { NEW_API_BASE_URL: 'http://new-api:3000', GATEWAY_API_KEYS: 'test-gateway', SEARCH_CACHE_SECONDS: '0' };
const KEYS = 'provider-one,provider-two';

const channels = [
  {
    name: 'tavily', env: 'TAVILY_API_KEYS', endpoint: 'https://api.tavily.com/search',
    method: 'POST', field: 'query', header: 'authorization', prefix: 'Bearer ',
    reply: { results: [{ ...HIT, published_date: '2026-11-30' }] },
  },
  {
    name: 'brave', env: 'BRAVE_SEARCH_API_KEYS', endpoint: 'https://api.search.brave.com/res/v1/web/search',
    method: 'GET', field: 'q', header: 'x-subscription-token',
    reply: { web: { results: [{ title: HIT.title, url: HIT.url, description: HIT.content }] } },
  },
  {
    name: 'exa', env: 'EXA_API_KEYS', endpoint: 'https://api.exa.ai/search',
    method: 'POST', field: 'query', header: 'x-api-key',
    reply: { results: [{ title: HIT.title, url: HIT.url, text: HIT.content }] },
  },
  {
    name: 'searxng', env: 'SEARXNG_TOKENS', endpoint: 'https://search.example.org/index/search',
    method: 'GET', field: 'q', header: 'authorization', prefix: 'Bearer ',
    extra: { SEARXNG_URL: 'https://search.example.org/index/' },
    reply: { results: [HIT] },
  },
  {
    name: 'firecrawl', env: 'FIRECRAWL_API_KEYS', endpoint: 'https://api.firecrawl.dev/v2/search',
    method: 'POST', field: 'query', header: 'authorization', prefix: 'Bearer ',
    reply: { success: true, data: { web: [{ title: HIT.title, url: HIT.url, description: HIT.content }] } },
  },
  {
    name: 'linkup', env: 'LINKUP_API_KEYS', endpoint: 'https://api.linkup.so/v1/search',
    method: 'POST', field: 'q', header: 'authorization', prefix: 'Bearer ',
    reply: { results: [{ type: 'image', url: 'https://news.example.org/image.jpg' },
      { type: 'text', name: HIT.title, url: HIT.url, content: HIT.content }] },
  },
  {
    name: 'parallel', env: 'PARALLEL_API_KEYS', endpoint: 'https://api.parallel.ai/v1/search',
    method: 'POST', field: 'search_queries', header: 'x-api-key',
    reply: { results: [{ title: HIT.title, url: HIT.url, excerpts: [HIT.content] }] },
  },
  {
    name: 'serpsearch', env: 'SERPSEARCH_API_KEYS', endpoint: 'https://api.serpsearch.com/api/v1/search',
    method: 'GET', field: 'query', header: 'authorization', prefix: 'Bearer ',
    reply: { organic_results: [{ title: HIT.title, url: HIT.url, description: HIT.content }] },
  },
  {
    name: 'keenable', env: 'KEENABLE_API_KEYS', endpoint: 'https://api.keenable.ai/v1/search',
    method: 'POST', field: 'query', header: 'x-api-key',
    reply: { results: [{ title: HIT.title, url: HIT.url, snippet: HIT.content }] },
  },
  {
    name: 'outcrawl', env: 'OUTCRAWL_API_KEYS', endpoint: 'https://api.outcrawl.ai/v1/search',
    method: 'POST', field: 'query', header: 'authorization', prefix: 'Bearer ',
    reply: { hits: [{ title: HIT.title, url: HIT.url, snippet: HIT.content }] },
  },
  {
    name: 'tinyfish', env: 'TINYFISH_API_KEYS', endpoint: 'https://api.search.tinyfish.ai/',
    method: 'GET', field: 'query', header: 'x-api-key',
    reply: { results: [{ title: HIT.title, url: HIT.url, snippet: HIT.content }] },
  },
  {
    name: 'custom', env: 'CUSTOM_SEARCH_API_KEYS', endpoint: 'https://custom.example.org/v1/search',
    method: 'POST', field: 'query', header: 'authorization', prefix: 'Bearer ',
    extra: { CUSTOM_SEARCH_BASE_URL: 'https://custom.example.org/v1' },
    reply: { results: [HIT] },
  },
];

function mockSearch(env, respond) {
  return createSearchService(readSettings({ ...BASE_ENV, ...env }), (raw, init) =>
    respond(new URL(raw), init, new Headers(init.headers)));
}

for (const channel of channels) {
  test(channel.name + ' 适配 HTTP 协议并轮换两枚密钥', async () => {
    const attempts = [];
    const service = mockSearch({ SEARCH_ORDER: channel.name, [channel.env]: KEYS, ...channel.extra }, (url, init, headers) => {
      assert.equal(url.origin + url.pathname, channel.endpoint);
      assert.equal(init.method ?? 'GET', channel.method);
      assert.equal(init.redirect, 'error');
      const query = channel.method === 'GET' ? url.searchParams.get(channel.field) : JSON.parse(init.body)[channel.field];
      attempts.push({ query: Array.isArray(query) ? query[0] : query, key: headers.get(channel.header) });
      return Response.json(channel.reply);
    });
    const outcomes = await Promise.all(['第一次查询', '第二次查询'].map((query) => service.search(query)));
    const prefix = channel.prefix ?? '';
    assert.deepEqual(attempts, [
      { query: '第一次查询', key: prefix + 'provider-one' },
      { query: '第二次查询', key: prefix + 'provider-two' },
    ]);
    for (const value of outcomes) {
      assert.equal(value.provider, channel.name);
      assert.deepEqual(value.results, [{ ...HIT, date: channel.name === 'tavily' ? '2026-11-30' : null }]);
    }
  });
}

test('所有渠道可以同时启用，复数变量与旧版单数变量合并去重', () => {
  const env = Object.fromEntries(channels.map((channel) => [channel.env, KEYS]));
  for (const channel of channels) Object.assign(env, channel.extra);
  const settings = readSettings({
    ...BASE_ENV, ...env, TAVILY_API_KEYS: ' provider-one , provider-two,provider-one ',
    TAVILY_API_KEY: 'provider-two, legacy-key',
  });
  assert.deepEqual(settings.searchOrder, channels.map(({ name }) => name));
  assert.deepEqual(settings.searchProviders.tavily.keys, ['provider-one', 'provider-two', 'legacy-key']);
});

test('同渠道先尝试其他密钥，冷却按密钥计算并按顺序回退渠道', async (t) => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const attempts = [];
  const deadlines = [];
  let firstKeyLimited = true;
  const service = mockSearch({
    SEARCH_ORDER: 'tavily,firecrawl', TAVILY_API_KEYS: 'tavily-one,tavily-two', FIRECRAWL_API_KEYS: 'other-key',
  }, (url, init, headers) => {
    const key = headers.get('authorization');
    attempts.push(key);
    deadlines.push(init.signal);
    if (key === 'Bearer tavily-one' && firstKeyLimited) {
      return new Response('', { status: 429, headers: { 'Retry-After': '2' } });
    }
    if (key === 'Bearer tavily-two') return new Response('', { status: 401 });
    return Response.json(url.hostname === 'api.tavily.com' ? { results: [HIT] } : { data: { web: [HIT] } });
  });

  assert.equal((await service.search('首次查询')).provider, 'firecrawl');
  assert.deepEqual(attempts, ['Bearer tavily-one', 'Bearer tavily-two', 'Bearer other-key']);
  assert.equal(deadlines[0], deadlines[1]);
  assert.notEqual(deadlines[1], deadlines[2]);
  assert.equal((await service.search('冷却中的查询')).provider, 'firecrawl');
  assert.equal(attempts.at(-1), 'Bearer other-key');
  assert.equal(attempts.length, 4);
  now += 2100;
  firstKeyLimited = false;
  assert.equal((await service.search('解冻后的查询')).provider, 'tavily');
  assert.equal(attempts.at(-1), 'Bearer tavily-one');
  assert.equal(attempts.length, 5);
});

test('并发返回的短限流不会缩短同一密钥已有的冷却时间', async (t) => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const pending = [];
  const service = mockSearch({ SEARCH_ORDER: 'tavily', TAVILY_API_KEYS: 'provider-one' }, () => {
    return new Promise((resolve) => pending.push(resolve));
  });

  const first = assert.rejects(service.search('第一次查询'), { status: 429 });
  const second = assert.rejects(service.search('同时到达的查询'), { status: 429 });
  assert.equal(pending.length, 2);
  pending[0](new Response(null, { status: 429, headers: { 'Retry-After': '60' } }));
  await first;
  pending[1](new Response(null, { status: 429, headers: { 'Retry-After': '2' } }));
  await second;

  now += 3000;
  await assert.rejects(service.search('仍在冷却时的查询'), { status: 429 });
  assert.equal(pending.length, 2);
});

test('渠道故障时切换渠道，避免把同一查询重发给该渠道的所有密钥', async () => {
  const attempts = [];
  const service = mockSearch({
    SEARCH_ORDER: 'linkup,firecrawl', LINKUP_API_KEY: KEYS, FIRECRAWL_API_KEY: 'fallback-key',
  }, (url) => {
    attempts.push(url.hostname);
    return url.hostname === 'api.linkup.so' ? new Response('', { status: 503 }) : Response.json({ data: { web: [HIT] } });
  });
  assert.equal((await service.search('回退查询')).provider, 'firecrawl');
  assert.deepEqual(attempts, ['api.linkup.so', 'api.firecrawl.dev']);
});

test('Brave 特殊鉴权错误和计划限额均切换到同渠道的其他密钥', async () => {
  const attempts = [];
  const service = mockSearch({
    SEARCH_ORDER: 'brave', BRAVE_SEARCH_API_KEYS: 'invalid,quota,healthy',
  }, (url, init, headers) => {
    assert.equal(url.pathname, '/res/v1/news/search');
    attempts.push(headers.get('x-subscription-token'));
    if (attempts.length === 1) return Response.json({ error: { code: 'SUBSCRIPTION_TOKEN_INVALID' } }, { status: 422 });
    if (attempts.length === 2) return Response.json({ error: { code: 'QUOTA_LIMITED' } }, { status: 429 });
    return Response.json({ results: [HIT] });
  });
  assert.equal((await service.search('新闻', { topic: 'news' })).provider, 'brave');
  assert.deepEqual(attempts, ['invalid', 'quota', 'healthy']);
  assert.equal((await service.search('新闻二', { topic: 'news' })).provider, 'brave');
  assert.deepEqual(attempts, ['invalid', 'quota', 'healthy', 'healthy']);
});

test('SerpSearch 新闻结果保留发布日期并遵守网关域名限制', async () => {
  const service = mockSearch({ SEARCH_ORDER: 'serpsearch', SERPSEARCH_API_KEYS: KEYS }, (url) => {
    assert.equal(url.pathname, '/api/v1/news');
    return Response.json([{ articles: [
      { ...HIT, url: 'https://excluded.example.com/news' },
      { ...HIT, created_at: 1795996800 },
    ] }]);
  });
  const result = await service.search('新闻', { topic: 'news', allow: ['example.org'] });
  assert.deepEqual(result.results, [{ ...HIT, date: '2026-11-30T00:00:00.000Z' }]);
});

test('Keenable、SearXNG 和自定义渠道可以使用无密钥 HTTP 接口', async () => {
  const destinations = [];
  const service = mockSearch({
    SEARCH_ORDER: 'keenable,searxng,custom', KEENABLE_PUBLIC: 'on',
    SEARXNG_URL: 'https://search.example.org/search/', CUSTOM_SEARCH_BASE_URL: 'https://custom.example.org/search/',
  }, (url, init, headers) => {
    assert.equal(headers.get('authorization'), null);
    assert.equal(headers.get('x-api-key'), null);
    destinations.push(url.origin + url.pathname);
    if (url.hostname === 'api.keenable.ai') assert.equal(headers.get('x-keenable-title'), 'search-gateway');
    return Response.json({ results: url.hostname === 'custom.example.org' ? [HIT] : [] });
  });
  assert.equal((await service.search('公开查询')).provider, 'custom');
  assert.deepEqual(destinations, ['https://api.keenable.ai/v1/search/public', 'https://search.example.org/search',
    'https://custom.example.org/search']);
});

test('网页提取和搜索使用同一渠道的密钥池', async () => {
  const attempts = [];
  const service = mockSearch({ SEARCH_ORDER: 'tavily', TAVILY_API_KEYS: KEYS }, (url, init, headers) => {
    const key = headers.get('authorization');
    attempts.push([url.pathname, key]);
    if (key === 'Bearer provider-one') return new Response('', { status: 403 });
    return Response.json({ results: [{ ...HIT, raw_content: '实际页面正文' }] });
  });
  assert.equal((await service.extract(HIT.url, new AbortController().signal)).content, '实际页面正文');
  assert.equal((await service.search('搜索')).results.length, 1);
  assert.deepEqual(attempts, [['/extract', 'Bearer provider-one'], ['/extract', 'Bearer provider-two'], ['/search', 'Bearer provider-two']]);
});
