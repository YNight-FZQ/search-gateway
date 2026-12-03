import { isTrustedProxy } from '../http/client-ip.js';
import { GatewayError } from '../config/settings.js';

const PAGES = new Set([
  'about', 'channels', 'chat', 'chat2link', 'console', 'dashboard', 'errors', 'forbidden', 'forgot-password', 'keys',
  'login', 'oauth', 'otp', 'playground', 'pricing', 'privacy-policy', 'profile', 'rankings', 'redemption-codes',
  'register', 'request-processing', 'reset', 'security', 'setup', 'sign-in', 'sign-up', 'subscriptions',
  'system-info', 'system-settings', 'task-plugins', 'usage-logs', 'user-agreement', 'users', 'wallet',
  '401', '403', '404', '500', '503',
]);
const FILES = new Set([
  '/index.html', '/favicon.ico', '/logo.png', '/pay-card.png', '/pay-apple.png', '/pay-google.png',
  '/waffo-logo-dark.svg', '/waffo-logo-light.svg', '/robots.txt', '/manifest.json', '/manifest.webmanifest',
]);

const BILLING = /^\/dashboard\/billing\/(?:usage|subscription)\/?$/;
const TOKEN_API = /^\/api\/(?:v\d+(?:\/|$)|common\/v\d+(?:\/|$)|usage\/token\/?$|log\/token\/?$)/;
const MJ_LOGS = /^\/api\/mj(?:\/self)?\/?$/;
const MJ_IMAGE = /^\/(?:[^/]+\/)?mj\/image\/[^/]+$/;
const TASK_CONTENT = /^\/v1\/tasks\/[^/]+\/artifacts\/[^/]+\/content\/?$/;

function webPath(path) {
  if (path.includes('//') || /%(?:2f|5c|25)/i.test(path)) return '';
  try {
    const decoded = decodeURIComponent(path);
    return /[\u0000-\u001f\u007f]/.test(decoded) ? '' : decoded;
  } catch { return ''; }
}

export function isNewApiWebRequest(req, url, settings) {
  const path = webPath(url.pathname);
  if (!path || BILLING.test(path) || TOKEN_API.test(path)) return false;
  if ((req.method === 'GET' || req.method === 'HEAD') && TASK_CONTENT.test(path) && url.searchParams.has('access')) return true;
  if (req.method === 'GET' && settings.newApiPublicMjImages && MJ_IMAGE.test(path)) return true;
  const [, section, child] = path.split('/', 3);
  // Midjourney 中转按模型令牌鉴权，控制台的绘图日志按 New API 会话鉴权。
  if (child === 'mj' && !MJ_LOGS.test(path)) return false;
  if (path === '/api' || path.startsWith('/api/')) return true;
  if (path === '/pg/chat/completions' && req.method === 'POST') return true;
  if (req.method !== 'GET' && req.method !== 'HEAD') return false;
  if (path === '/models') {
    return (req.headers.accept ?? '').split(',').some((type) => type.split(';')[0].trim().toLowerCase() === 'text/html');
  }
  return path === '/' || path === '/user/reset' || FILES.has(path) || PAGES.has(section) ||
    path.startsWith('/models/') || path.startsWith('/assets/') || path.startsWith('/static/');
}

export function setNewApiWebHeaders(headers, req, { newApiPublicUrl, newApiPublicOrigins, trustedProxies }) {
  const host = req.headers.host ?? '';
  let scheme = req.socket.encrypted ? 'https' : 'http';
  const forwardedProto = req.headers['x-forwarded-proto'];
  if (newApiPublicOrigins.size && ['http', 'https'].includes(forwardedProto) && isTrustedProxy(req, trustedProxies)) {
    scheme = forwardedProto;
  }
  const address = `${scheme}://${host}`;
  const requestOrigin = URL.canParse(address) ? new URL(address) : null;
  const origin = newApiPublicOrigins.size ? requestOrigin : newApiPublicUrl ?? requestOrigin;
  if (!origin || origin.username || origin.password || origin.pathname !== '/' || origin.search || origin.hash) {
    throw new GatewayError(400, '网页请求缺少有效的 Host 请求头');
  }
  if (newApiPublicOrigins.size && !newApiPublicOrigins.has(origin.origin)) {
    throw new GatewayError(400, '网页访问地址未加入 NEW_API_PUBLIC_URLS', undefined, 'new_api_origin_not_allowed');
  }
  // 以公开入口为准，避免客户端传入的转发主机与协议改变网页入口。
  headers.host = origin.host;
  headers['x-forwarded-host'] = origin.host;
  headers['x-forwarded-proto'] = origin.protocol.slice(0, -1);
  headers['x-forwarded-port'] = origin.port || (origin.protocol === 'https:' ? '443' : '80');
}

export function newApiWebLocation(location, upstreamUrl, upstreamBase) {
  const target = URL.canParse(location, upstreamUrl) ? new URL(location, upstreamUrl) : null;
  if (!target || target.origin !== upstreamBase.origin) return location;
  const prefix = upstreamBase.pathname.replace(/\/$/, '');
  const path = prefix && (target.pathname === prefix || target.pathname.startsWith(prefix + '/'))
    ? target.pathname.slice(prefix.length) : target.pathname;
  return '/' + path.replace(/^\/+/, '') + target.search + target.hash;
}
