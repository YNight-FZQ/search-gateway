import { cacheOnly } from './codex-search.js';
import { GatewayError } from './settings.js';

export const directPaths = new Set(['/v1/search', '/v1/fetch', '/v1/tools/search', '/v1/tools/fetch', '/coding/v1/search', '/coding/v1/fetch', '/v1/alpha/search']);

export async function directResult(path, body, { searchService, pages, codexSearch, owner, signal, maxCalls, observe }) {
  if (path === '/v1/alpha/search') return codexSearch(body, owner, signal, observe);
  if (Array.isArray(body.allowed_domains) && !body.allowed_domains.length) throw new GatewayError(400, '允许域名列表不能为空');
  const options = { owner, allow: body.allowed_domains, block: body.blocked_domains,
    cachedOnly: cacheOnly(body.external_web_access), maxChars: body.char_limit, format: body.format, useCache: body.use_cache,
    timeout: body.timeout_seconds,
    observe: observe ? (provider, elapsed, status) => observe('搜索尝试', provider, elapsed, status) : undefined };
  if (path.endsWith('/fetch')) {
    if (body.use_cache != null && typeof body.use_cache !== 'boolean') throw new GatewayError(400, 'use_cache 必须为布尔值');
    if (path === '/v1/fetch' && Array.isArray(body.urls)) {
      if (!body.urls.length || body.urls.length > maxCalls) throw new GatewayError(400, '网址数量须为 1 至 ' + maxCalls);
      const results = [];
      for (const url of body.urls) {
        try { results.push(await pages.read(url, options, signal)); }
        catch (error) {
          signal.throwIfAborted();
          results.push({ url, error: error instanceof GatewayError ? error.message : '读取失败', status: error.status ?? 502 });
        }
      }
      return { results };
    }
    const page = await pages.read(body.url, options, signal);
    if (path === '/coding/v1/fetch') return page.content;
    if (path === '/v1/tools/fetch') return { content: page.content };
    return page;
  }
  if (path === '/v1/tools/search' && body.need_content === true) {
    throw new GatewayError(400, 'DSH 搜索支持摘要，网页正文请调用 /v1/tools/fetch');
  }
  const result = await searchService.search(body.text_query ?? body.query, {
    ...options, topic: body.topic, limit: body.max_results ?? body.limit ?? body.count, recency: body.recency,
  }, signal);
  if (path === '/v1/tools/search') return { results: result.results.map(({ title, url, content, date }) =>
    ({ title, url, snippet: content, summary: content, date: date ?? null })) };
  if (path === '/coding/v1/search') {
    const hits = result.results.map((hit) => ({ title: hit.title, url: hit.url, snippet: hit.content, site_name: new URL(hit.url).hostname,
      content: '', date: hit.date ?? '', icon: '', mime: '' }));
    if (body.enable_page_crawling === true) {
      for (const hit of hits.slice(0, maxCalls - 1)) {
        try { hit.content = (await pages.read(hit.url, { ...options, maxChars: 4000 }, signal)).content; }
        catch { signal.throwIfAborted(); }
      }
    }
    return { search_results: hits };
  }
  return result;
}
