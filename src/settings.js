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

  const searxng = httpUrl('SEARXNG_URL');
  const searchProviders = {
    tavily: env.TAVILY_API_KEY?.trim(),
    brave: env.BRAVE_SEARCH_API_KEY?.trim(),
    exa: env.EXA_API_KEY?.trim(),
    searxng,
  };
  const searchOrder = [...new Set((env.SEARCH_ORDER || 'tavily,brave,exa,searxng')
    .split(',').map((name) => name.trim().toLowerCase()).filter(Boolean))];
  if (!searchOrder.length || searchOrder.some((name) => !Object.hasOwn(searchProviders, name))) {
    throw new Error('SEARCH_ORDER 只接受 tavily、brave、exa、searxng');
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
    searchOrder: searchOrder.filter((name) => searchProviders[name]),
    searchProviders,
    searchCacheMs: integer('SEARCH_CACHE_SECONDS', 300, 0, 3600) * 1000,
    searxngToken: env.SEARXNG_TOKEN?.trim(),
    directRate: integer('DIRECT_REQUESTS_PER_MINUTE', 60, 1, 6000),
    accessLog: env.ACCESS_LOG !== 'off',
    autoSearch,
  };
}
