import { GatewayError } from './settings.js';

const PAGES = new Set([
  'about', 'channels', 'chat', 'chat2link', 'console', 'dashboard', 'errors', 'forgot-password', 'keys',
  'login', 'oauth', 'otp', 'playground', 'pricing', 'privacy-policy', 'profile', 'rankings', 'redemption-codes',
  'register', 'request-processing', 'reset', 'security', 'setup', 'sign-in', 'sign-up', 'subscriptions',
  'system-info', 'system-settings', 'task-plugins', 'usage-logs', 'user-agreement', 'users', 'wallet',
  '401', '403', '404', '500', '503',
]);
const FILES = new Set([
  '/index.html', '/favicon.ico', '/logo.png', '/pay-card.png', '/pay-apple.png', '/pay-google.png',
  '/waffo-logo-dark.svg', '/waffo-logo-light.svg', '/robots.txt', '/manifest.json', '/manifest.webmanifest',
]);

function safePath(path) {
  if (path.includes('//') || /%(?:2f|5c|25)/i.test(path)) return false;
  try { return !/[\u0000-\u001f\u007f]/.test(decodeURIComponent(path)); }
  catch { return false; }
}

export function isNewApiWebRequest(req, path) {
  if (!safePath(path)) return false;
  if (path === '/api' || path.startsWith('/api/')) return true;
  if (path === '/pg/chat/completions' && req.method === 'POST') return true;
  if (req.method !== 'GET' && req.method !== 'HEAD') return false;
  if (path === '/models') {
    return (req.headers.accept ?? '').split(',').some((type) => type.split(';')[0].trim().toLowerCase() === 'text/html');
  }
  const [, section, child] = path.split('/', 3);
  // 上游的 /:mode/mj 属于中转接口，即使 mode 与网页目录重名也走网关鉴权。
  if (child === 'mj') return false;
  return path === '/' || path === '/user/reset' || FILES.has(path) || PAGES.has(section) ||
    path.startsWith('/models/') || path.startsWith('/assets/') || path.startsWith('/static/');
}

export function setNewApiWebHeaders(headers, req, publicUrl) {
  const host = req.headers.host ?? '';
  const scheme = req.socket.encrypted ? 'https:' : 'http:';
  const requestOrigin = URL.canParse(`${scheme}//${host}`) ? new URL(`${scheme}//${host}`) : null;
  const origin = publicUrl ?? requestOrigin;
  if (!origin || origin.username || origin.password || origin.pathname !== '/' || origin.search || origin.hash) {
    throw new GatewayError(400, '网页请求缺少有效的 Host 请求头');
  }
  // 以公开入口为准，避免客户端传入的转发主机与协议改变网页入口。
  delete headers.forwarded;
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
