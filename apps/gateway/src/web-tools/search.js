import { abortable, collectText, responseParts } from '../http/io.js';
import { errorFields } from '../observability/logger.js';
import { domainList, matchesDomain, publicTarget } from './pages.js';
import { createSearchTrace } from './search-diagnostics.js';
import { extractAdapters, searchAdapters } from './search-providers.js';
import { GatewayError } from '../config/settings.js';

const MAX_QUERY_LENGTH = 400;
const MAX_SEARCH_RESULTS = 12;
const MAX_SNIPPET_LENGTH = 1400;
const CACHE_LIMIT = 512;
const BAD_KEY_COOLDOWN = 60 * 60_000;
const NO_CREDIT_COOLDOWN = 12 * 60 * 60_000;
const MAX_SEARCH_BODY = 2 * 1024 * 1024;
const readJson = async (_response, parts) => JSON.parse(await collectText(parts));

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

export function createSearchService(settings, fetchRequest = fetch, usage) {
  let current;
  function configure({ searchOrder, searchProviders }) {
    const pools = new Map(searchOrder.map((name) => {
      const base = searchProviders[name].baseUrl?.href;
      const previous = current?.pools.get(name);
      const oldEntries = previous?.base === base ? previous?.entries : undefined;
      const byKey = new Map(oldEntries?.map((entry) => [entry.key, entry]));
      const entries = searchProviders[name].keys.map((key) => byKey.get(key) ?? { key, readyAt: 0, limited: false });
      const next = oldEntries ? entries.indexOf(oldEntries[previous.next]) : -1;
      return [name, { base, entries, next: Math.max(0, next) }];
    }));
    current = { searchOrder, searchProviders, pools, cache: new Map() };
  }
  configure(settings);

  async function get(name, url, init, signal, owner, key, decode = readJson, trace) {
    signal.throwIfAborted();
    const exchange = trace?.start(url, init);
    const response = await abortable(() => {
      usage?.attempt(owner, name);
      return fetchRequest(url, { ...init, signal, redirect: 'error' });
    }, signal);
    exchange?.receive(response);
    usage?.capture(name, key, response.headers);
    const read = (limit) => {
      const parts = responseParts(response, limit, signal);
      return exchange ? exchange.capture(parts) : parts;
    };
    if (response.ok) return decode(response, read(MAX_SEARCH_BODY));
    let status = response.status;
    const braveError = name === 'brave' && (status === 422 || status === 429);
    if (braveError || exchange) {
      const body = await collectText(read(exchange ? MAX_SEARCH_BODY : 32 * 1024)).catch(() => '');
      signal.throwIfAborted();
      if (braveError && status === 422 && /\bSUBSCRIPTION_TOKEN_INVALID\b/i.test(body)) status = 401;
      if (braveError && status === 429 && /\bQUOTA_LIMITED\b/i.test(body)) status = 402;
    } else {
      response.body?.cancel().catch(() => {});
    }
    const error = new GatewayError(status, '搜索渠道暂不可用', undefined, 'provider_http_error');
    if (status !== response.status) error.upstreamStatus = response.status;
    error.retryMs = retryDelay(response.headers.get('retry-after'));
    throw error;
  }

  async function usePool(name, pool, signal, attempt, { observe, owner, operation = 'search' } = {}) {
    const { entries, next } = pool;
    // 先推进起始位置，使同时到达的搜索从不同密钥开始。
    pool.next = (next + 1) % entries.length;
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(settings.searchTimeout)]);
    let limited = false;
    let attempts = 0;
    for (let offset = 0; offset < entries.length && !deadline.aborted; offset++) {
      const index = (next + offset) % entries.length;
      const entry = entries[index];
      const started = Date.now();
      const keySlot = entry.key ? index + 1 : null;
      if (entry.readyAt > started) {
        limited ||= entry.limited;
        observe?.({ event: 'provider.key_skipped', operation, provider: name, key_slot: keySlot,
          cooldown_ms: entry.readyAt - started });
        continue;
      }
      attempts++;
      try {
        const value = await attempt((url, init, decode) => get(name, url, init, deadline, owner, entry.key, decode), entry.key);
        const empty = Array.isArray(value) ? !value.length : operation === 'extract' &&
          !(typeof value?.content === 'string' && value.content.trim());
        entry.lastStatus = empty ? '空结果' : '成功';
        entry.lastAttemptAt = Date.now();
        observe?.({ event: 'provider.attempt', operation, provider: name, key_slot: keySlot, attempt: attempts,
          duration_ms: entry.lastAttemptAt - started, outcome: empty ? 'empty' : 'success' });
        usage?.observeSearch(name, entry.lastAttemptAt - started, entry.lastStatus);
        return { value, limited };
      } catch (error) {
        if (signal.aborted && signal.reason?.name !== 'TimeoutError' && signal.reason?.status !== 504) break;
        entry.lastStatus = deadline.aborted || error.status === 504 ? '超时' : error.status ?? '失败';
        entry.lastAttemptAt = Date.now();
        const pause = signal.aborted ? null : keyBackoff(error);
        // 查询或渠道本身失败时切换渠道，只有凭证相关失败才试同一渠道的其他密钥。
        if (pause) {
          const readyAt = Date.now() + pause.duration;
          if (readyAt >= entry.readyAt) {
            entry.readyAt = readyAt;
            entry.limited = pause.limited;
          }
          limited ||= entry.limited;
        }
        const timedOut = entry.lastStatus === '超时';
        const fields = errorFields(error, 'provider_request_failed');
        observe?.({ event: 'provider.attempt', operation, provider: name, key_slot: keySlot, attempt: attempts,
          duration_ms: entry.lastAttemptAt - started, outcome: timedOut ? 'timeout' : 'error',
          status_code: timedOut ? 504 : error.status, upstream_status_code: error.upstreamStatus,
          cooldown_ms: pause ? Math.max(0, entry.readyAt - Date.now()) : undefined,
          ...fields, error_code: timedOut ? 'provider_timeout' : fields.error_code });
        usage?.observeSearch(name, entry.lastAttemptAt - started, entry.lastStatus);
        if (!pause) break;
      }
    }
    return { limited };
  }

  async function search(rawQuery, options = {}, signal = new AbortController().signal) {
    signal.throwIfAborted();
    const { searchOrder, searchProviders, cache, pools } = current;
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
    if (!searchOrder.length) throw new GatewayError(503, '网关尚未配置搜索渠道');

    let successful = false;
    let quotaLimited = false;
    const parameters = { query, limit, topic, allow, block, recency, start };
    const requested = Number.isFinite(options.timeout) && options.timeout > 0 ? Math.max(1, Math.floor(options.timeout * 1000)) : Infinity;
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(Math.min(settings.searchTotalTimeout, requested))]);
    let previousProvider;
    for (const name of searchOrder) {
      if (previousProvider) {
        usage?.observeFallback(previousProvider);
        options.observe?.({ event: 'provider.fallback', operation: 'search', provider: previousProvider, next_provider: name });
      }
      previousProvider = name;
      const { value: results, limited } = await usePool(name, pools.get(name), deadline, async (request, credential) => {
        const raw = await searchAdapters[name](request, credential, parameters, searchProviders[name]);
        return normalizeHits(raw, parameters);
      }, options);
      signal.throwIfAborted();
      if (deadline.aborted) throw new GatewayError(504, '搜索超过总时限', undefined, 'search_total_timeout');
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
    if (quotaLimited) throw new GatewayError(429, '可用搜索渠道暂时达到调用限额', undefined, 'provider_quota_exhausted');
    throw new GatewayError(502, '搜索渠道暂不可用，请检查密钥或服务连通性', undefined, 'search_channels_unavailable');
  }

  async function extract(url, signal, owner, observe) {
    const { pools } = current;
    let previousProvider;
    for (const [name, adapter] of Object.entries(extractAdapters)) {
      if (!pools.has(name)) continue;
      if (previousProvider) observe?.({ event: 'provider.fallback', operation: 'extract', provider: previousProvider, next_provider: name });
      previousProvider = name;
      const { value: page } = await usePool(name, pools.get(name), signal,
        (request, credential) => adapter(request, credential, url), { owner, observe, operation: 'extract' });
      signal.throwIfAborted();
      if (typeof page?.content === 'string' && page.content.trim()) return page;
    }
    return null;
  }

  function keyStatus(name, key) {
    const entry = current.pools.get(name)?.entries.find((record) => record.key === key);
    return { cooldownUntil: entry?.readyAt > Date.now() ? new Date(entry.readyAt).toISOString() : null,
      lastAttemptAt: entry?.lastAttemptAt ? new Date(entry.lastAttemptAt).toISOString() : null, lastStatus: entry?.lastStatus ?? null };
  }

  async function testKey(name, provider, key, signal) {
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(settings.searchTimeout)]);
    const parameters = { query: 'IANA example domains', limit: 1, topic: 'general', allow: [], block: [] };
    const trace = createSearchTrace(key);
    try {
      const data = await searchAdapters[name]((url, init, decode) =>
        get(name, url, init, deadline, '', key, decode, trace), key, parameters, provider);
      if (!Array.isArray(data)) throw new GatewayError(502, '渠道返回的数据格式不符合预期');
      return { ok: true, results: normalizeHits(data, parameters).length, exchanges: trace.exchanges };
    } catch (error) {
      signal.throwIfAborted();
      const reason = deadline.aborted ? new GatewayError(504, '渠道测试超时')
        : error instanceof GatewayError ? error : new GatewayError(502, '无法连接渠道或读取响应');
      return { ok: false, status: reason.status, message: reason.message, exchanges: trace.exchanges };
    }
  }

  return { search, extract, configure, activeProviders: () => current.searchOrder, keyStatus, testKey };
}
