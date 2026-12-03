import { parallelPublicSearch } from './parallel-public.js';

const MAX_EXA_SNIPPET = 1400;

function bearer(key) {
  return key ? { Authorization: 'Bearer ' + key } : {};
}

function jsonPost(headers, body) {
  return { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) };
}

function searchUrl(baseUrl) {
  const url = new URL(baseUrl);
  if (!url.pathname.endsWith('/search')) url.pathname = url.pathname.replace(/\/$/, '') + '/search';
  return url;
}

export const searchAdapters = {
  async tavily(get, key, { query, limit, topic, allow, block, start }) {
    const response = await get('https://api.tavily.com/search', jsonPost(bearer(key), {
      query, topic, max_results: limit, search_depth: 'basic', include_answer: false, include_published_date: true,
      ...(allow.length ? { include_domains: allow } : {}),
      ...(block.length ? { exclude_domains: block } : {}),
      ...(start ? { start_date: start.slice(0, 10), filter_by_published_date: true } : {}),
    }));
    return response?.results;
  },

  async brave(get, key, { query, limit, topic, allow, start }) {
    const news = topic === 'news';
    const url = new URL('https://api.search.brave.com/res/v1/' + (news ? 'news' : 'web') + '/search');
    const sites = allow.slice(0, 4).map((host) => 'site:' + host).join(' OR ');
    url.searchParams.set('q', sites ? (query.slice(0, 270) + ' (' + sites + ')').slice(0, 400) : query);
    url.searchParams.set('count', String(limit));
    url.searchParams.set('text_decorations', 'false');
    if (start) url.searchParams.set('freshness', start.slice(0, 10) + 'to' + new Date().toISOString().slice(0, 10));
    const response = await get(url, { headers: { 'X-Subscription-Token': key } });
    return news ? response?.results : response?.web?.results;
  },

  async exa(get, key, { query, limit, topic, allow, block, start }) {
    const response = await get('https://api.exa.ai/search', jsonPost({ 'x-api-key': key }, {
      query, numResults: limit, contents: { text: { maxCharacters: MAX_EXA_SNIPPET } },
      ...(topic === 'news' ? { category: 'news' } : {}),
      ...(allow.length ? { includeDomains: allow } : {}),
      ...(block.length ? { excludeDomains: block } : {}),
      ...(start ? { startPublishedDate: start } : {}),
    }));
    return response?.results;
  },

  async searxng(get, key, { query, topic, recency }, config) {
    const url = searchUrl(config.baseUrl);
    url.searchParams.set('q', query);
    url.searchParams.set('format', 'json');
    if (topic === 'news') url.searchParams.set('categories', 'news');
    if (recency) url.searchParams.set('time_range', recency <= 1 ? 'day' : recency <= 7 ? 'week' : recency <= 31 ? 'month' : 'year');
    const response = await get(url, { headers: bearer(key) });
    return response?.results;
  },

  async firecrawl(get, key, { query, limit, topic }) {
    const source = topic === 'news' ? 'news' : 'web';
    const response = await get('https://api.firecrawl.dev/v2/search', jsonPost(bearer(key), {
      query, limit, sources: [source],
    }));
    if (response?.success === false) throw new Error('Firecrawl 返回了失败状态');
    const data = response?.data;
    return Array.isArray(data) ? data : data?.[source] ?? data?.web;
  },

  async linkup(get, key, { query, limit, allow, block, start }) {
    const response = await get('https://api.linkup.so/v1/search', jsonPost(bearer(key), {
      q: query, depth: 'standard', outputType: 'searchResults', maxResults: limit,
      ...(allow.length ? { includeDomains: allow } : {}),
      ...(block.length ? { excludeDomains: block } : {}),
      ...(start ? { fromDate: start.slice(0, 10) } : {}),
    }));
    return Array.isArray(response?.results) ? response.results.filter((row) => row && (!row.type || row.type === 'text')) : [];
  },

  async parallel(get, key, { query, limit }) {
    if (!key) return parallelPublicSearch(get, query);
    const response = await get('https://api.parallel.ai/v1/search', jsonPost({ 'x-api-key': key }, {
      search_queries: [query], mode: 'fast', advanced_settings: { max_results: limit },
    }));
    return response?.results;
  },

  async serpsearch(get, key, { query, topic }) {
    const news = topic === 'news';
    const url = new URL('https://api.serpsearch.com/api/v1/' + (news ? 'news' : 'search'));
    url.searchParams.set('query', query);
    const response = await get(url, { headers: bearer(key) });
    if (news) {
      if (!Array.isArray(response)) throw new Error('SerpSearch 新闻响应格式无效');
      return response.flatMap((group) => Array.isArray(group?.articles) ? group.articles : []);
    }
    if (!response || Array.isArray(response) || response.error) throw new Error('SerpSearch 搜索响应格式无效');
    return response.organic_results;
  },

  async keenable(get, key, { query, limit }) {
    const url = 'https://api.keenable.ai/v1/search' + (key ? '' : '/public');
    const response = await get(url, jsonPost({
      'X-Keenable-Title': 'search-gateway',
      ...(key ? { 'X-API-Key': key } : {}),
    }, { query, max_results: limit }));
    return response?.results;
  },

  async outcrawl(get, key, { query, limit }) {
    const response = await get('https://api.outcrawl.ai/v1/search', jsonPost(bearer(key), { query, limit }));
    return response?.hits;
  },

  async tinyfish(get, key, { query, topic }) {
    const url = new URL('https://api.search.tinyfish.ai/');
    url.searchParams.set('query', query);
    url.searchParams.set('domain_type', topic === 'news' ? 'news' : 'web');
    const response = await get(url, { headers: { 'X-API-Key': key, Accept: 'application/json' } });
    return response?.results;
  },

  async custom(get, key, { query, limit, topic }, config) {
    const response = await get(searchUrl(config.baseUrl), jsonPost(bearer(key), {
      query, max_results: limit, topic, include_answer: false,
    }));
    return response?.results;
  },
};

export const extractAdapters = {
  async tavily(get, key, url) {
    const response = await get('https://api.tavily.com/extract', jsonPost(bearer(key), {
      urls: [url], extract_depth: 'basic', format: 'markdown',
    }));
    const item = response?.results?.find((row) => row.url === url);
    return { provider: 'tavily', content: item?.raw_content, title: item?.title, format: 'markdown', truncated: false };
  },

  async exa(get, key, url) {
    const response = await get('https://api.exa.ai/contents', jsonPost({ 'x-api-key': key }, {
      urls: [url], text: { maxCharacters: 16_000 },
    }));
    const item = response?.results?.find((row) => row.url === url || row.id === url);
    return { provider: 'exa', content: item?.text, title: item?.title, format: 'text', truncated: item?.text?.length >= 16_000 };
  },
};
