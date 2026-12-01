import { domainList, matchesDomain, publicTarget } from './pages.js';
import { abortable, responseText } from './io.js';
import { extractAdapters, searchAdapters } from './search-providers.js';
import { GatewayError } from './settings.js';

const MAX_QUERY_LENGTH = 400;
const MAX_SEARCH_RESULTS = 12;
const MAX_SNIPPET_LENGTH = 1400;
const CACHE_LIMIT = 512;
const BAD_KEY_COOLDOWN = 60 * 60_000;
const NO_CREDIT_COOLDOWN = 12 * 60 * 60_000;

function hitDate(item) {
  const date = [item.published_date, item.publishedDate, item.published_at, item.page_age, item.date]
    .find((value) => typeof value === 'string' && value.trim());
  if (date) return date;
  if (!Number.isFinite(item.created_at)) return null;
  const created = new Date(item.created_at * 1000);
  return Number.isNaN(created.getTime()) ? null : created.toISOString();
}

function normalizeHits(results, options) {
  const unique = new Map();
  for (const item of Array.isArray(results) ? results : []) {
    let url;
    try { url = publicTarget(item?.url); } catch { continue; }
    if ((options.allow.length && !matchesDomain(url.hostname, options.allow)) || matchesDomain(url.hostname, options.block)) continue;
    url.hash = '';
    if (unique.has(url.href)) continue;
    const title = [item.title, item.name].find((value) => typeof value === 'string' && value.trim());
    const content = [item.content, item.snippet, item.description, item.text, item.summary, item.markdown]
      .find((value) => typeof value === 'string' && value.trim());
    const excerpts = item.excerpts ?? item.highlights;
    const snippet = content ?? (Array.isArray(excerpts) ? excerpts.filter((part) => typeof part === 'string').join(' … ') : '');
    unique.set(url.href, {
      title: title?.trim().slice(0, 300) || url.hostname,
      url: url.href,
      date: hitDate(item),
      content: snippet.trim().slice(0, MAX_SNIPPET_LENGTH),
    });
    if (unique.size >= options.limit) break;
  }
  return [...unique.values()];
}

function retryDelay(value) {
  if (/^\d+$/.test(value ?? '')) return Number(value) * 1000;
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(0, date - Date.now()) : undefined;
}

function keyBackoff(error) {
  if (error.status === 401 || error.status === 403) return { limited: false, duration: BAD_KEY_COOLDOWN };
  const noCredit = [402, 432, 433].includes(error.status);
  if (!noCredit && error.status !== 429) return null;
  const delay = error.retryMs ?? (noCredit ? NO_CREDIT_COOLDOWN : 30_000);
  return { limited: true, duration: Math.min(Math.max(delay, 1000), NO_CREDIT_COOLDOWN) };
}

export function createSearchService(settings, fetchRequest = fetch) {
  const cache = new Map();
  const pools = new Map(settings.searchOrder.map((name) => [name, {
    next: 0, entries: settings.searchProviders[name].keys.map((key) => ({ key, readyAt: 0, limited: false })),
  }]));

  async function get(name, url, init, signal) {
    const response = await abortable(() => fetchRequest(url, { ...init, signal, redirect: 'error' }), signal);
    if (response.ok) return JSON.parse(await responseText(response, 2 * 1024 * 1024, signal));
    let status = response.status;
    if (name === 'brave' && (status === 422 || status === 429)) {
      const body = await responseText(response, 32 * 1024, signal).catch(() => '');
      signal.throwIfAborted();
      if (status === 422 && /\bSUBSCRIPTION_TOKEN_INVALID\b/i.test(body)) status = 401;
      if (status === 429 && /\bQUOTA_LIMITED\b/i.test(body)) status = 402;
    } else {
      response.body?.cancel().catch(() => {});
    }
    const error = new GatewayError(status, '搜索渠道暂不可用');
    error.retryMs = retryDelay(response.headers.get('retry-after'));
    throw error;
  }

  async function usePool(name, signal, attempt, observe) {
    const pool = pools.get(name);
    const { entries, next } = pool;
    // 先推进起始位置，使同时到达的搜索从不同密钥开始。
    pool.next = (next + 1) % entries.length;
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(settings.searchTimeout)]);
    let limited = false;
    for (let offset = 0; offset < entries.length && !deadline.aborted; offset++) {
      const entry = entries[(next + offset) % entries.length];
      if (entry.readyAt > Date.now()) {
        limited ||= entry.limited;
        continue;
      }
      const started = Date.now();
      try {
        const value = await attempt((url, init) => get(name, url, init, deadline), entry.key);
        observe?.(name, Date.now() - started, Array.isArray(value) && !value.length ? '空结果' : '成功');
        return { value, limited };
      } catch (error) {
        if (signal.aborted) break;
        observe?.(name, Date.now() - started, deadline.aborted ? '超时' : error.status ?? '失败');
        const pause = keyBackoff(error);
        // 查询或渠道本身失败时切换渠道，只有凭证相关失败才试同一渠道的其他密钥。
        if (!pause) break;
        const readyAt = Date.now() + pause.duration;
        if (readyAt >= entry.readyAt) {
          entry.readyAt = readyAt;
          entry.limited = pause.limited;
        }
        limited ||= entry.limited;
      }
    }
    return { limited };
  }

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
    const parameters = { query, limit, topic, allow, block, recency, start };
    const deadline = Number.isFinite(options.timeout) && options.timeout > 0
      ? AbortSignal.any([signal, AbortSignal.timeout(Math.max(1, Math.min(120_000, Math.floor(options.timeout * 1000))))]) : signal;
    for (const name of settings.searchOrder) {
      const { value: results, limited } = await usePool(name, deadline, async (request, credential) => {
        const raw = await searchAdapters[name](request, credential, parameters, settings.searchProviders[name]);
        return normalizeHits(raw, parameters);
      }, options.observe);
      signal.throwIfAborted();
      if (deadline.aborted) throw new GatewayError(504, '搜索超过调用指定的时限');
      quotaLimited ||= limited;
      if (!results) continue;
      successful = true;
      if (!results.length) continue;
      const value = { query, provider: name, results };
      if (settings.searchCacheMs) {
        cache.set(key, { value, expires: Date.now() + settings.searchCacheMs });
        if (cache.size > CACHE_LIMIT) cache.delete(cache.keys().next().value);
      }
      return value;
    }
    if (successful) return { query, provider: null, results: [] };
    if (quotaLimited) throw new GatewayError(429, '可用搜索渠道暂时达到调用限额');
    throw new GatewayError(502, '搜索渠道暂不可用，请检查密钥或服务连通性');
  }

  async function extract(url, signal) {
    for (const [name, adapter] of Object.entries(extractAdapters)) {
      if (!pools.has(name)) continue;
      const { value: page } = await usePool(name, signal, (request, credential) => adapter(request, credential, url));
      signal.throwIfAborted();
      if (typeof page?.content === 'string' && page.content.trim()) return page;
    }
    return null;
  }

  return { search, extract };
}
