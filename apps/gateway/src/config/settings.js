import { readTrustedProxies } from '../http/client-ip.js';

export class GatewayError extends Error {
  constructor(status, message, toolCode, logCode) {
    super(message);
    this.status = status;
    this.toolCode = toolCode;
    this.logCode = logCode;
  }
}

export function parseHttpAddress(value, name) {
  const url = URL.canParse(value) ? new URL(value) : null;
  if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error(`${name} 必须是无凭证、查询参数或片段的 HTTP 地址`);
  }
  url.pathname = url.pathname.replace(/\/+$/, '');
  return url;
}

function publicOrigin(value, name) {
  const url = parseHttpAddress(value, name);
  if (url.pathname !== '/') throw new Error(`${name} 仅填写访问协议、域名和端口`);
  return url;
}

export function readSettings(env = process.env, { storedConfiguration = false } = {}) {
  const integer = (name, fallback, min, max) => {
    const value = Number(env[name] || fallback);
    if (!Number.isInteger(value) || value < min || value > max) {
      throw new Error(`${name} 必须是 ${min} 至 ${max} 之间的整数`);
    }
    return value;
  };
  const httpUrl = (name, source = env) => {
    const value = source[name]?.trim();
    if (!value) return null;
    return parseHttpAddress(value, name);
  };

  const newApi = httpUrl('NEW_API_BASE_URL');
  if (!newApi) throw new Error('请设置 NEW_API_BASE_URL');
  newApi.pathname = newApi.pathname.replace(/\/v1$/, '');
  const newApiAuth = env.NEW_API_AUTH || 'off';
  if (!['on', 'off'].includes(newApiAuth)) throw new Error('NEW_API_AUTH 只接受 on、off');
  const newApiWebProxy = env.NEW_API_WEB_PROXY || 'off';
  if (!['on', 'off'].includes(newApiWebProxy)) throw new Error('NEW_API_WEB_PROXY 只接受 on、off');
  const singlePublicUrl = env.NEW_API_PUBLIC_URL?.trim();
  const newApiPublicUrl = singlePublicUrl ? publicOrigin(singlePublicUrl, 'NEW_API_PUBLIC_URL') : null;
  const newApiPublicOrigins = new Set((env.NEW_API_PUBLIC_URLS ?? '').split(',').map((value) => value.trim()).filter(Boolean)
    .map((value) => publicOrigin(value, 'NEW_API_PUBLIC_URLS').origin));
  const newApiPublicMjImages = env.NEW_API_PUBLIC_MJ_IMAGES || 'off';
  if (!['on', 'off'].includes(newApiPublicMjImages)) throw new Error('NEW_API_PUBLIC_MJ_IMAGES 只接受 on、off');

  const adminKey = env.GATEWAY_ADMIN_KEY?.trim() || '';
  if (adminKey && !/^[!-~]{1,512}$/.test(adminKey)) throw new Error('GATEWAY_ADMIN_KEY 须为 1 至 512 个无空格的 ASCII 字符');
  const seed = storedConfiguration ? {} : env;
  const gatewayApiKeys = [...new Set((seed.GATEWAY_API_KEYS ?? '').split(',').map((key) => key.trim()).filter(Boolean))];
  if (!gatewayApiKeys.length && !adminKey && !storedConfiguration && newApiAuth !== 'on') {
    throw new Error('请在 GATEWAY_API_KEYS 中配置至少一个网关密钥，多个用英文逗号分隔');
  }
  const mcpUsageAdminKeys = [...new Set((seed.MCP_USAGE_ADMIN_KEYS ?? '').split(',').map((key) => key.trim()).filter(Boolean))];
  if (mcpUsageAdminKeys.some((key) => !gatewayApiKeys.includes(key))) {
    throw new Error('MCP_USAGE_ADMIN_KEYS 中的密钥必须已配置在 GATEWAY_API_KEYS 中');
  }

  const keys = (name) => [...new Set([seed[name + 'S'], seed[name]].flatMap((value) => (value ?? '').split(','))
    .map((key) => key.trim()).filter(Boolean))];
  const keyPool = (name) => ({ keys: keys(name) });
  const urlPool = (urlName, keyName) => {
    const baseUrl = httpUrl(urlName, seed);
    const credentials = keys(keyName);
    return { baseUrl, keys: !credentials.length && baseUrl ? [null] : credentials };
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
  const publicSearchProviders = { keenable: seed.KEENABLE_PUBLIC === 'on', parallel: seed.PARALLEL_PUBLIC === 'on' };
  for (const [provider, enabled] of Object.entries(publicSearchProviders)) {
    if (enabled && !searchProviders[provider].keys.length) searchProviders[provider].keys.push(null);
  }
  const supported = Object.keys(searchProviders);
  const searchOrder = [...new Set((seed.SEARCH_ORDER || supported.join(','))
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
  const mcpEnabled = env.MCP_ENABLED || 'off';
  if (!['on', 'off'].includes(mcpEnabled)) throw new Error('MCP_ENABLED 只接受 on、off');
  const mcpAllowedOrigins = new Set((env.MCP_ALLOWED_ORIGINS ?? '').split(',').map((value) => value.trim()).filter(Boolean).map((value) => {
    const url = URL.canParse(value) ? new URL(value) : null;
    if (!url || !['http:', 'https:'].includes(url.protocol) || url.href !== url.origin + '/') {
      throw new Error('MCP_ALLOWED_ORIGINS 必须填写 HTTP 或 HTTPS 来源地址，例如 https://app.example.org');
    }
    return url.origin;
  }));
  const logLevel = env.LOG_LEVEL || 'info';
  if (!['trace', 'debug', 'info', 'warn', 'error', 'fatal', 'silent'].includes(logLevel)) {
    throw new Error('LOG_LEVEL 只接受 trace、debug、info、warn、error、fatal、silent');
  }
  const logClientIp = env.LOG_CLIENT_IP || 'off';
  if (!['on', 'off'].includes(logClientIp)) throw new Error('LOG_CLIENT_IP 只接受 on、off');
  const logBody = env.REQUEST_LOG_BODY || 'on';
  if (!['on', 'off'].includes(logBody)) throw new Error('REQUEST_LOG_BODY 只接受 on、off');

  return {
    newApi,
    newApiAuth: newApiAuth === 'on',
    newApiWebProxy: newApiWebProxy === 'on',
    newApiPublicUrl,
    newApiPublicOrigins,
    newApiPublicMjImages: newApiPublicMjImages === 'on',
    trustedProxies: readTrustedProxies(env.GATEWAY_TRUSTED_PROXIES),
    adminKey,
    gatewayApiKeys,
    mcpEnabled: mcpEnabled === 'on',
    mcpAllowedOrigins,
    mcpUsageAdminKeys,
    port: integer('PORT', 8080, 1, 65535),
    host: env.HOST || '0.0.0.0',
    upstreamTimeout: integer('UPSTREAM_TIMEOUT_MS', 120_000, 1000, 600_000),
    upstreamStream,
    bodyLimit: integer('MAX_BODY_MB', 32, 1, 128) * 1024 * 1024,
    searchTimeout: integer('SEARCH_TIMEOUT_MS', 6500, 500, 60_000),
    searchTotalTimeout: integer('SEARCH_TOTAL_TIMEOUT_MS', 20_000, 500, 300_000),
    webRequestTimeout: integer('WEB_REQUEST_TIMEOUT_MS', 120_000, 500, 600_000),
    sseHeartbeat: integer('SSE_HEARTBEAT_MS', 0, 0, 120_000),
    maxSearchCalls: integer('MAX_SEARCH_CALLS', 6, 1, 20),
    pageTimeout: integer('FETCH_TIMEOUT_MS', 12_000, 500, 60_000),
    extractFallback: env.FETCH_PROVIDER_FALLBACK === 'on',
    configuredSearchOrder: searchOrder,
    publicSearchProviders,
    searchOrder: searchOrder.filter((name) => searchProviders[name].keys.length &&
      (!Object.hasOwn(searchProviders[name], 'baseUrl') || searchProviders[name].baseUrl)),
    searchProviders,
    searchCacheMs: integer('SEARCH_CACHE_SECONDS', 300, 0, 3600) * 1000,
    directRate: integer('DIRECT_REQUESTS_PER_MINUTE', 60, 1, 6000),
    webRate: integer('WEB_OPERATIONS_PER_MINUTE', 60, 1, 6000),
    accessLog: env.ACCESS_LOG !== 'off',
    logLevel,
    logClientIp: logClientIp === 'on',
    requestLogDays: integer('REQUEST_LOG_RETENTION_DAYS', 7, 0, 365),
    requestLogBody: logBody === 'on',
    autoSearch,
  };
}
