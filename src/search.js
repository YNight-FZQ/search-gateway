import { domainList, matchesDomain, publicTarget } from './pages.js';
import { abortable, responseText } from './io.js';
import { GatewayError } from './settings.js';

const MAX_QUERY_LENGTH = 400;
const MAX_SEARCH_RESULTS = 12;
const MAX_SNIPPET_LENGTH = 1400;
const CACHE_LIMIT = 512;

function normalizeHits(results, options) {
  const unique = new Map();
  for (const item of Array.isArray(results) ? results : []) {
    let url;
    try { url = publicTarget(item?.url); } catch { continue; }
    if (!url || (options.allow.length && !matchesDomain(url.hostname, options.allow))
      || matchesDomain(url.hostname, options.block)) continue;
    url.hash = '';
    if (unique.has(url.href)) continue;
    const title = typeof item.title === 'string' ? item.title.trim().slice(0, 300) : '';
    const content = item.content ?? item.description ?? item.text;
    unique.set(url.href, {
      title: title || url.hostname,
      url: url.href,
      date: [item.published_date, item.publishedDate, item.page_age].find((date) => typeof date === 'string' && date) ?? null,
      content: typeof content === 'string' ? content.trim().slice(0, MAX_SNIPPET_LENGTH) : '',
    });
    if (unique.size >= options.limit) break;
  }
  return [...unique.values()];
}

function jsonPost(headers, body) {
  return { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) };
}

const providers = {
  async tavily(get, key, options) {
    const { query, limit, topic, allow, block, start } = options;
    const response = await get('https://api.tavily.com/search', jsonPost({ Authorization: `Bearer ${key}` }, {
      query, topic, max_results: limit, search_depth: 'basic', include_answer: false, include_published_date: true,
      ...(allow.length ? { include_domains: allow } : {}),
      ...(block.length ? { exclude_domains: block } : {}),
      ...(start ? { start_date: start.slice(0, 10), filter_by_published_date: true } : {}),
    }));
    return response.results;
  },

  async brave(get, key, { query, limit, allow, start }) {
    const url = new URL('https://api.search.brave.com/res/v1/web/search');
    const sites = allow.slice(0, 4).map((host) => `site:${host}`).join(' OR ');
    url.searchParams.set('q', sites ? `${query.slice(0, 270)} (${sites})`.slice(0, 400) : query);
    url.searchParams.set('count', String(limit));
    if (start) url.searchParams.set('freshness', `${start.slice(0, 10)}to${new Date().toISOString().slice(0, 10)}`);
    const response = await get(url, { headers: { 'X-Subscription-Token': key } });
    return response.web?.results;
  },

  async exa(get, key, { query, limit, topic, allow, block, start }) {
    const response = await get('https://api.exa.ai/search', jsonPost({ 'x-api-key': key }, {
      query, numResults: limit, contents: { text: { maxCharacters: MAX_SNIPPET_LENGTH } },
      ...(topic === 'news' ? { category: 'news' } : {}),
      ...(allow.length ? { includeDomains: allow } : {}),
      ...(block.length ? { excludeDomains: block } : {}),
      ...(start ? { startPublishedDate: start } : {}),
    }));
    return response.results;
  },

  async searxng(get, base, { query, topic, recency }, token) {
    const url = new URL(base);
    if (!url.pathname.endsWith('/search')) url.pathname = `${url.pathname.replace(/\/$/, '')}/search`;
    url.searchParams.set('q', query);
    url.searchParams.set('format', 'json');
    if (topic === 'news') url.searchParams.set('categories', 'news');
    if (recency) url.searchParams.set('time_range', recency <= 1 ? 'day' : recency <= 7 ? 'week' : recency <= 31 ? 'month' : 'year');
    const response = await get(url, { headers: token ? { Authorization: `Bearer ${token}` } : {} });
    return response.results;
  },
};

export function createSearchService(settings, fetchRequest = fetch) {
  const cache = new Map();
  const coolingDown = new Map();

  const get = async (url, init, signal) => {
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(settings.searchTimeout)]);
    const response = await abortable(() => fetchRequest(url, {
      ...init,
      signal: deadline,
      redirect: 'error',
    }), deadline);
    if (!response.ok) {
      await response.body?.cancel();
      const error = new GatewayError(response.status, '搜索渠道暂不可用');
      const retryAfter = response.headers.get('retry-after');
      error.retryMs = Number(retryAfter) > 0 ? Number(retryAfter) * 1000 : Date.parse(retryAfter) - Date.now();
      throw error;
    }
    return JSON.parse(await responseText(response, 2 * 1024 * 1024, deadline));
  };

  async function search(rawQuery, options = {}, signal = new AbortController().signal) {
    signal.throwIfAborted();
    const query = typeof rawQuery === 'string' ? rawQuery.trim() : '';
    if (!query || query.length > MAX_QUERY_LENGTH) throw new GatewayError(400, '搜索词须为 1 至 400 个字符', query ? 'query_too_long' : 'invalid_tool_input');
    const limit = Number.isInteger(options.limit) ? Math.max(1, Math.min(MAX_SEARCH_RESULTS, options.limit)) : 5;
    const allow = domainList(options.allow);
    const block = domainList(options.block);
    const topic = options.topic === 'news' ? 'news' : 'general';
    const recency = Number.isInteger(options.recency) && options.recency > 0 ? Math.min(options.recency, 3650) : null;
    const start = recency ? new Date(Date.now() - recency * 86_400_000).toISOString() : null;
    const key = JSON.stringify([options.owner ?? '', query, limit, topic, allow, block, recency]);
    const cached = cache.get(key);
    if (cached?.expires > Date.now()) return { ...cached.value, cached: true };
    cache.delete(key);
    if (options.cachedOnly) return { query, provider: null, results: [], cachedOnly: true };
    if (!settings.searchOrder.length) throw new GatewayError(503, '网关尚未配置搜索渠道');

    let successful = false;
    let quotaLimited = false;
    const deadline = Number.isFinite(options.timeout) && options.timeout > 0
      ? AbortSignal.any([signal, AbortSignal.timeout(Math.max(1, Math.min(120_000, Math.floor(options.timeout * 1000))))]) : signal;
    for (const name of settings.searchOrder) {
      signal.throwIfAborted();
      if (deadline.aborted) throw new GatewayError(504, '搜索超过调用指定的时限');
      if ((coolingDown.get(name) ?? 0) > Date.now()) {
        quotaLimited = true;
        continue;
      }
      const started = Date.now();
      try {
        const rawResults = await providers[name]((url, init) => get(url, init, deadline), settings.searchProviders[name],
          { query, limit, topic, allow, block, recency, start }, settings.searxngToken);
        const results = normalizeHits(rawResults, { allow, block, limit });
        options.observe?.(name, Date.now() - started, results.length ? '成功' : '空结果');
        successful = true;
        if (!results.length) continue;
        const value = { query, provider: name, results };
        if (settings.searchCacheMs) {
          cache.set(key, { value, expires: Date.now() + settings.searchCacheMs });
          if (cache.size > CACHE_LIMIT) cache.delete(cache.keys().next().value);
        }
        return value;
      } catch (error) {
        signal.throwIfAborted();
        options.observe?.(name, Date.now() - started, error.name === 'TimeoutError' ? '超时' : error.status ?? '失败');
        if (deadline.aborted) throw new GatewayError(504, '搜索超过调用指定的时限');
        if (error.status === 429 || error.status === 402 || error.status === 432 || error.status === 433) {
          quotaLimited = true;
          coolingDown.set(name, Date.now() + Math.min(Math.max(error.retryMs || 30_000, 1000), 900_000));
        }
      }
    }
    if (successful) return { query, provider: null, results: [] };
    if (quotaLimited) throw new GatewayError(429, '可用搜索渠道暂时达到调用限额');
    throw new GatewayError(502, '搜索渠道暂不可用，请检查密钥或服务连通性');
  }

  async function extract(url, signal) {
    const { tavily, exa } = settings.searchProviders;
    const readers = [];
    if (settings.searchOrder.includes('tavily')) {
      readers.push(async () => {
        const response = await get('https://api.tavily.com/extract', jsonPost({ Authorization: `Bearer ${tavily}` }, {
          urls: [url], extract_depth: 'basic', format: 'markdown',
        }), signal);
        const item = response.results?.find((row) => row.url === url);
        return { provider: 'tavily', content: item?.raw_content, title: item?.title, format: 'markdown', truncated: false };
      });
    }
    if (settings.searchOrder.includes('exa')) {
      readers.push(async () => {
        const response = await get('https://api.exa.ai/contents', jsonPost({ 'x-api-key': exa }, {
          urls: [url], text: { maxCharacters: 16_000 },
        }), signal);
        const item = response.results?.find((row) => row.url === url || row.id === url);
        return { provider: 'exa', content: item?.text, title: item?.title, format: 'text', truncated: item?.text?.length >= 16_000 };
      });
    }
    for (const read of readers) {
      try {
        const page = await read();
        if (typeof page.content === 'string' && page.content.trim()) return page;
      } catch {
        signal.throwIfAborted();
      }
    }
    return null;
  }

  return { search, extract };
}
