import { abortable, responseText } from '../http/io.js';
import { tokenOwner } from '../config/configuration.js';
import { minuteLimiter } from '../http/rate-limit.js';

const ACTIONS = ['web_search', 'web_fetch', 'web_crawl', 'web_map'];
const QUOTA_TTL = 60_000;

function amount(value) {
  return Number.isFinite(value) && value >= 0 ? value : null;
}

function decimal(value) {
  const number = typeof value === 'string' && /^-?\d+(?:\.\d+)?$/.test(value) ? Number(value) : value;
  return Number.isFinite(number) ? number : null;
}

function dollarBalance(scope, value, currency) {
  const balance = decimal(value);
  if (balance === null || typeof currency !== 'string' || currency.toLowerCase() !== 'usd') return [];
  return [{ scope, unit: 'usd', balance }];
}

function credits(scope, used, limit) {
  used = amount(used);
  limit = amount(limit);
  if (used === null && limit === null) return null;
  return { scope, unit: 'credits', used, limit, remaining: used === null || limit === null ? null : Math.max(0, limit - used) };
}

const quotaEndpoints = {
  tavily: {
    url: 'https://api.tavily.com/usage',
    read: (value) => [credits('api_key', value?.key?.usage, value?.key?.limit),
      credits('account_plan', value?.account?.plan_usage, value?.account?.plan_limit),
      credits('account_paygo', value?.account?.paygo_usage, value?.account?.paygo_limit)].filter(Boolean),
  },
  firecrawl: {
    url: 'https://api.firecrawl.dev/v2/team/credit-usage',
    read: (value) => {
      const remaining = amount(value?.data?.remainingCredits);
      return remaining === null ? [] : [{ scope: 'team', unit: 'credits', remaining, plan_credits: amount(value?.data?.planCredits) }];
    },
  },
  outcrawl: {
    url: 'https://api.outcrawl.ai/v1/credits',
    read: (value) => {
      const balance = decimal(value?.balance);
      return balance === null ? [] : [{ scope: 'account_recorded_credits', unit: 'credits', balance, remaining: Math.max(0, balance) }];
    },
  },
  keenable: {
    url: 'https://api.keenable.ai/v1/billing',
    keyHeader: 'X-API-Key',
    read: (value) => {
      const available = value?.account?.balance?.available;
      return dollarBalance('organization', available?.amount_decimal ?? available?.amount, available?.currency);
    },
  },
  tinyfish: {
    url: 'https://agent.tinyfish.ai/v1/wallet',
    keyHeader: 'X-API-Key',
    read: (value) => dollarBalance('wallet', value?.available_balance, value?.currency),
  },
};

function braveQuota(headers) {
  const numbers = (name) => headers.get(name)?.split(',').map((part) => {
    const text = part.trim();
    return /^\d+$/.test(text) ? amount(Number(text)) : null;
  }) ?? [];
  const limits = numbers('x-ratelimit-limit');
  const remaining = numbers('x-ratelimit-remaining');
  const reset = numbers('x-ratelimit-reset');
  const descriptions = [['subscription', 'per_second'], ['subscription', 'monthly'], ['organization', 'per_second']];
  return descriptions.flatMap(([scope, window], index) => limits[index] > 0 && remaining[index] != null ? [{
    scope, unit: 'requests', window, limit: limits[index], remaining: remaining[index],
    reset_after_seconds: reset[index] ?? null,
  }] : []);
}

function serpSearchQuota(headers) {
  const number = (name) => {
    const value = headers.get(name)?.trim();
    return value && /^\d+$/.test(value) ? amount(Number(value)) : null;
  };
  const windows = [];
  const remaining = number('x-ratelimit-remaining');
  const quota = number('x-quota-remaining');
  if (remaining !== null) windows.push({ scope: 'subscription', unit: 'requests', window: 'per_second',
    limit: number('x-ratelimit-limit'), remaining, reset_at_unix_seconds: number('x-ratelimit-reset') });
  if (quota !== null) windows.push({ scope: 'subscription', unit: 'requests', window: 'billing_period',
    limit: number('x-quota-limit'), remaining: quota, used: number('x-quota-used'), reserved: number('x-quota-reserved') });
  return windows;
}

const quotaHeaders = { brave: braveQuota, serpsearch: serpSearchQuota };
const quotaId = (provider, key) => provider + ':' + tokenOwner(key);
const quotaSource = (provider) => Object.hasOwn(quotaEndpoints, provider) ? 'endpoint'
  : Object.hasOwn(quotaHeaders, provider) ? 'headers' : null;

function timingCounters() {
  return { attempts: 0, successes: 0, timeouts: 0, lastStatus: null, lastMs: null, lastSuccessAt: null };
}

function observeTiming(stats, elapsed, status, success) {
  stats.attempts++;
  stats.lastMs = elapsed;
  stats.lastStatus = status;
  if (success) {
    stats.successes++;
    stats.lastSuccessAt = new Date().toISOString();
  } else if (status === '超时') stats.timeouts++;
}

export function createUsageService(settings, fetchRequest) {
  const started = new Date().toISOString();
  const usage = new Map();
  const observations = new Map();
  const upstream = timingCounters();
  const channelTimings = new Map();
  const streamFirstEvent = { count: 0, lastMs: null };
  const limitWeb = minuteLimiter(settings.webRate, '此令牌的网页操作已达到每分钟上限', 'web_operation_rate_limit');
  let current;
  function configure({ searchOrder, searchProviders }) {
    const registered = new Set(searchOrder.flatMap((provider) => searchProviders[provider].keys.map((key) => quotaId(provider, key))));
    for (const id of observations.keys()) if (!registered.has(id)) observations.delete(id);
    const probeJobs = searchOrder.flatMap((provider) => {
      const adapter = quotaEndpoints[provider];
      return adapter ? searchProviders[provider].keys.filter(Boolean).map((key) => ({ provider, key, adapter })) : [];
    });
    current = { searchOrder, searchProviders, registered, probeJobs, snapshot: new Map(), expiresAt: 0, refresh: null };
  }
  configure(settings);

  function forOwner(owner) {
    let info = usage.get(owner);
    if (!info) {
      info = { actions: Object.fromEntries(ACTIONS.map((name) => [name, { calls: 0, succeeded: 0, failed: 0, cache_hits: 0 }])),
        providers: new Map() };
      usage.set(owner, info);
    }
    return info;
  }

  async function track(owner, action, run) {
    if (!owner) return run();
    limitWeb(owner);
    const counter = forOwner(owner).actions[action];
    counter.calls++;
    try {
      const result = await run();
      counter.succeeded++;
      if (result.cached) counter.cache_hits++;
      return result;
    } catch (error) {
      counter.failed++;
      throw error;
    }
  }

  function attempt(owner, provider) {
    if (!owner) return;
    const counters = forOwner(owner).providers;
    counters.set(provider, (counters.get(provider) ?? 0) + 1);
  }

  function capture(provider, key, headers) {
    const windows = quotaHeaders[provider]?.(headers);
    if (!windows?.length) return;
    const id = quotaId(provider, key);
    if (current.registered.has(id)) observations.set(id, { observed_at: new Date().toISOString(), windows });
  }

  function channelTiming(provider) {
    if (!channelTimings.has(provider)) channelTimings.set(provider, { ...timingCounters(), quotaErrors: 0, fallbacks: 0 });
    return channelTimings.get(provider);
  }

  function observeSearch(provider, elapsed, status) {
    const stats = channelTiming(provider);
    observeTiming(stats, elapsed, status, status === '成功' || status === '空结果');
    if ([402, 429, 432, 433].includes(status)) stats.quotaErrors++;
  }

  function observeFallback(provider) { channelTiming(provider).fallbacks++; }

  function observeUpstream(elapsed, status) {
    observeTiming(upstream, elapsed, status, typeof status === 'number' && status >= 200 && status < 400);
  }

  function observeFirstEvent(elapsed) {
    streamFirstEvent.count++;
    streamFirstEvent.lastMs = elapsed;
  }

  function runtimeStatus() {
    return { startedAt: started, upstream: { ...upstream }, streamFirstEvent: { ...streamFirstEvent },
      channels: current.searchOrder.map((provider) => ({ provider, ...channelTiming(provider) })) };
  }

  async function loadQuotas(config) {
    const { probeJobs } = config;
    const next = new Map();
    const deadline = AbortSignal.timeout(Math.min(settings.searchTimeout, 10_000));
    let cursor = 0;
    await Promise.all(Array.from({ length: Math.min(4, probeJobs.length) }, async () => {
      while (cursor < probeJobs.length && !deadline.aborted) {
        const { provider, key, adapter } = probeJobs[cursor++];
        try {
          const headers = adapter.keyHeader ? { [adapter.keyHeader]: key } : { Authorization: 'Bearer ' + key };
          const response = await abortable(() => fetchRequest(adapter.url, {
            signal: deadline, redirect: 'error', headers,
          }), deadline);
          if (!response.ok) { response.body?.cancel().catch(() => {}); continue; }
          const windows = adapter.read(JSON.parse(await responseText(response, 64 * 1024, deadline)));
          if (windows.length) next.set(quotaId(provider, key), { observed_at: new Date().toISOString(), windows });
        } catch { /* 查询失败时用量仍可返回，服务商额度显示为未知。 */ }
      }
    }));
    config.snapshot = next;
    config.expiresAt = Date.now() + QUOTA_TTL;
  }

  async function read(owner, showQuotas, signal) {
    signal.throwIfAborted();
    const config = current;
    if (showQuotas && config.probeJobs.length && Date.now() >= config.expiresAt) {
      const pending = (config.refresh ??= loadQuotas(config).finally(() => { config.refresh = null; }));
      await abortable(() => pending, signal);
    }
    const { actions, providers } = forOwner(owner);
    const channels = config.searchOrder.map((provider) => {
      const row = { provider, upstream_requests: providers.get(provider) ?? 0 };
      if (showQuotas) {
        row.quotas = config.searchProviders[provider].keys.map((key, index) => {
          const id = quotaId(provider, key);
          return { key_slot: index + 1, quota: observations.get(id) ?? config.snapshot.get(id) ?? null };
        });
      }
      return row;
    });
    return { started_at: started, scope: 'gateway_key', tools: structuredClone(actions), channels };
  }

  return { track, attempt, capture, read, configure, quotaSource, observeSearch, observeFallback, observeUpstream, observeFirstEvent, runtimeStatus };
}
