export class GatewayError extends Error {
  constructor(status, message, toolCode) {
    super(message);
    this.status = status;
    this.toolCode = toolCode;
  }
}

export function readSettings(env = process.env) {
  const integer = (name, fallback, min, max) => {
    const value = Number(env[name] || fallback);
    if (!Number.isInteger(value) || value < min || value > max) {
      throw new Error(`${name} 必须是 ${min} 至 ${max} 之间的整数`);
    }
    return value;
  };
  const httpUrl = (name) => {
    const value = env[name]?.trim();
    if (!value) return null;
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
      throw new Error(`${name} 必须是无凭证、查询参数或片段的 HTTP 地址`);
    }
    url.pathname = url.pathname.replace(/\/+$/, '');
    return url;
  };

  const newApi = httpUrl('NEW_API_BASE_URL');
  if (!newApi) throw new Error('请设置 NEW_API_BASE_URL');
  newApi.pathname = newApi.pathname.replace(/\/v1$/, '');

  const gatewayApiKeys = [...new Set((env.GATEWAY_API_KEYS ?? '').split(',').map((key) => key.trim()).filter(Boolean))];
  if (!gatewayApiKeys.length) throw new Error('请在 GATEWAY_API_KEYS 中配置至少一个网关密钥，多个用英文逗号分隔');

  const keys = (name) => [...new Set([env[name + 'S'], env[name]].flatMap((value) => (value ?? '').split(','))
    .map((key) => key.trim()).filter(Boolean))];
  const keyPool = (name) => ({ keys: keys(name) });
  const urlPool = (urlName, keyName) => {
    const baseUrl = httpUrl(urlName);
    const credentials = keys(keyName);
    return { baseUrl, keys: baseUrl ? (credentials.length ? credentials : [null]) : [] };
  };
  const searchProviders = {
    tavily: keyPool('TAVILY_API_KEY'),
    brave: keyPool('BRAVE_SEARCH_API_KEY'),
    exa: keyPool('EXA_API_KEY'),
    searxng: urlPool('SEARXNG_URL', 'SEARXNG_TOKEN'),
    firecrawl: keyPool('FIRECRAWL_API_KEY'),
    linkup: keyPool('LINKUP_API_KEY'),
    parallel: keyPool('PARALLEL_API_KEY'),
    serpsearch: keyPool('SERPSEARCH_API_KEY'),
    keenable: keyPool('KEENABLE_API_KEY'),
    outcrawl: keyPool('OUTCRAWL_API_KEY'),
    tinyfish: keyPool('TINYFISH_API_KEY'),
    custom: urlPool('CUSTOM_SEARCH_BASE_URL', 'CUSTOM_SEARCH_API_KEY'),
  };
  if (!searchProviders.keenable.keys.length && env.KEENABLE_PUBLIC === 'on') searchProviders.keenable.keys.push(null);
  const supported = Object.keys(searchProviders);
  const searchOrder = [...new Set((env.SEARCH_ORDER || supported.join(','))
    .split(',').map((name) => name.trim().toLowerCase()).filter(Boolean))];
  if (!searchOrder.length || searchOrder.some((name) => !Object.hasOwn(searchProviders, name))) {
    throw new Error('SEARCH_ORDER 只接受 ' + supported.join('、'));
  }
  const autoSearch = env.SEARCH_AUTO || 'intent';
  if (!['intent', 'always', 'off'].includes(autoSearch)) {
    throw new Error('SEARCH_AUTO 只接受 intent、always、off');
  }
  const upstreamStream = env.UPSTREAM_STREAM || 'auto';
  if (!['auto', 'always'].includes(upstreamStream)) {
    throw new Error('UPSTREAM_STREAM 只接受 auto、always');
  }

  return {
    newApi,
    gatewayApiKeys,
    port: integer('PORT', 8080, 1, 65535),
    host: env.HOST || '0.0.0.0',
    upstreamTimeout: integer('UPSTREAM_TIMEOUT_MS', 120_000, 1000, 600_000),
    upstreamStream,
    bodyLimit: integer('MAX_BODY_MB', 32, 1, 128) * 1024 * 1024,
    searchTimeout: integer('SEARCH_TIMEOUT_MS', 6500, 500, 60_000),
    maxSearchCalls: integer('MAX_SEARCH_CALLS', 6, 1, 20),
    pageTimeout: integer('FETCH_TIMEOUT_MS', 12_000, 500, 60_000),
    extractFallback: env.FETCH_PROVIDER_FALLBACK === 'on',
    searchOrder: searchOrder.filter((name) => searchProviders[name].keys.length),
    searchProviders,
    searchCacheMs: integer('SEARCH_CACHE_SECONDS', 300, 0, 3600) * 1000,
    directRate: integer('DIRECT_REQUESTS_PER_MINUTE', 60, 1, 6000),
    accessLog: env.ACCESS_LOG !== 'off',
    autoSearch,
  };
}
