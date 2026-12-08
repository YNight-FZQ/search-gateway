import { randomBytes, timingSafeEqual } from 'node:crypto';
import { loadAdminAssets } from './assets.js';
import { parseChannelKeyImport } from './import.js';
import { adminConfiguration, tokenOwner, URL_CHANNELS } from '../config/configuration.js';
import { GatewayError } from '../config/settings.js';
import { LOG_REQUEST_ID } from '../observability/request-logs.js';

export const ADMIN_PATH = '/gateway-admin';
export const isAdminPath = (path) => path === ADMIN_PATH || path.startsWith(ADMIN_PATH + '/');
const ADMIN_SESSION_MS = 8 * 60 * 60 * 1000;

export function createAdminHandler({ adminKey, store, searchBackend, usage, mcp, requestLogs, applyRouting, sendJson, readBody }) {
  const expected = Buffer.from(tokenOwner(adminKey), 'hex');
  const sessions = new Map();
  const assets = loadAdminAssets();

  async function json(req, limit) {
    if (!/^application\/json(?:;|$)/i.test(req.headers['content-type'] ?? '')) {
      throw new GatewayError(415, '管理接口接受 JSON 请求');
    }
    const raw = await readBody(req, limit);
    try { return JSON.parse(raw); } catch { throw new GatewayError(400, '请求 JSON 格式有误'); }
  }
  const configuration = () => ({ ...adminConfiguration(store.read(), searchBackend, store.mcpCopyAvailable), mcp });

  return async (req, res, path, signal, params) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
    const route = path.slice(ADMIN_PATH.length);
    if (req.method === 'GET' || req.method === 'HEAD') {
      const asset = assets?.get(route);
      if (asset) {
        res.writeHead(200, asset.headers);
        return res.end(req.method === 'GET' ? asset.body : undefined);
      }
      if (!assets && (route === '' || route === '/')) {
        throw new GatewayError(503, '请先运行 npm run build 构建管理后台，再重启网关', undefined, 'admin_assets_missing');
      }
    }
    const key = /^Bearer\s+([!-~]{1,512})$/i.exec(req.headers.authorization ?? '')?.[1];
    const owner = tokenOwner(key);
    const isAdministratorKey = Boolean(key && timingSafeEqual(expected, Buffer.from(owner, 'hex')));
    const now = Date.now();
    const expiresAt = sessions.get(owner) ?? 0;
    if (expiresAt && expiresAt <= now) sessions.delete(owner);
    if (!isAdministratorKey && expiresAt <= now) {
      res.setHeader('WWW-Authenticate', 'Bearer realm="gateway-admin"');
      throw new GatewayError(401, '管理员密钥缺失或不正确', undefined, 'admin_auth_required');
    }
    if (route === '/api/session' && req.method === 'POST') {
      if (!isAdministratorKey) throw new GatewayError(403, '创建登录会话需要管理员密钥');
      for (const [session, expiry] of sessions) {
        if (expiry <= now) sessions.delete(session);
      }
      const token = randomBytes(32).toString('base64url');
      sessions.set(tokenOwner(token), now + ADMIN_SESSION_MS);
      return sendJson(res, 200, { token });
    }
    if (route === '/api/session' && req.method === 'DELETE') {
      sessions.delete(owner);
      return sendJson(res, 200, { ok: true });
    }
    if (req.method === 'GET' && route === '/api/config') return sendJson(res, 200, configuration());
    if (req.method === 'GET' && route === '/api/runtime') return sendJson(res, 200, usage.runtimeStatus());
    if (req.method === 'GET' && route === '/api/logs') {
      const result = requestLogs ? await requestLogs.list(params) :
        { enabled: false, bodyEnabled: false, retentionDays: 0, dropped: 0, items: [], nextCursor: null };
      signal.throwIfAborted();
      return sendJson(res, 200, result);
    }
    if (req.method === 'GET' && route.startsWith('/api/logs/')) {
      const id = route.slice('/api/logs/'.length);
      const result = LOG_REQUEST_ID.test(id) && await requestLogs?.get(id.toLowerCase());
      signal.throwIfAborted();
      if (!result) throw new GatewayError(404, '请求日志不存在或已过期');
      return sendJson(res, 200, result);
    }
    if (req.method === 'POST' && route === '/api/import') {
      const type = (req.headers['content-type'] ?? '').split(';', 1)[0].trim().toLowerCase();
      const raw = await readBody(req, 1024 * 1024);
      signal.throwIfAborted();
      const entries = await parseChannelKeyImport(raw, type, store.read().data.channels, adminKey);
      signal.throwIfAborted();
      return sendJson(res, 200, { entries });
    }
    if (req.method === 'POST' && route === '/api/copy-key') {
      const body = await json(req, 4096);
      const channel = store.read().data.channels.find((entry) => entry.id === body?.channel);
      const entry = channel?.keys.find((candidate) => candidate.id === body?.keyId);
      if (!entry) throw new GatewayError(404, '未找到可复制的渠道密钥');
      return sendJson(res, 200, { secret: entry.secret });
    }
    if (req.method === 'POST' && route === '/api/mcp-config') {
      if (!mcp.enabled) throw new GatewayError(409, '请设置 MCP_ENABLED=on 并重启网关');
      const body = await json(req, 16 * 1024);
      signal.throwIfAborted();
      const { keyId, secret, routing } = store.exportMcpKey(body);
      if (routing) applyRouting(routing, { configureSearch: false });
      return sendJson(res, 200, { keyId, secret, config: configuration() });
    }
    if (req.method === 'PUT' && route === '/api/config') {
      const body = await json(req, 1024 * 1024);
      signal.throwIfAborted();
      applyRouting(store.save(body));
      return sendJson(res, 200, configuration());
    }
    if (req.method === 'GET' && route === '/api/quotas') {
      const current = store.read();
      const { channels } = await usage.read('', true, signal);
      if (store.read().revision !== current.revision) throw new GatewayError(409, '配置已更新，请重新加载');
      const saved = new Map(current.data.channels.map((channel) => [channel.id, channel]));
      const sources = Object.fromEntries([...saved.keys()].map((provider) => [provider, usage.quotaSource(provider)]));
      const active = channels.map((channel) => {
        const keys = saved.get(channel.provider)?.keys.filter((entry) => entry.enabled) ?? [];
        return { ...channel, quotas: channel.quotas.map((item) => ({ ...item, keyId: keys[item.key_slot - 1]?.id ?? null })) };
      });
      return sendJson(res, 200, { revision: current.revision, readAt: new Date().toISOString(), sources, channels: active });
    }
    if (req.method === 'POST' && route === '/api/test') {
      const body = await json(req, 4096);
      const channel = store.read().data.channels.find((entry) => entry.id === body?.channel);
      if (!channel) throw new GatewayError(400, '请选择需要测试的渠道');
      const entry = channel.keys.find((candidate) => candidate.id === body?.keyId);
      if (!entry && (body?.keyId != null || !channel.keyless)) throw new GatewayError(400, '请选择已保存的密钥');
      if (URL_CHANNELS.has(channel.id) && !channel.baseUrl) throw new GatewayError(400, '请先保存该渠道的接口地址');
      const started = Date.now();
      const result = await searchBackend.testKey(channel.id, { baseUrl: channel.baseUrl }, entry?.secret ?? null, signal);
      return sendJson(res, 200, { ...result, elapsedMs: Date.now() - started });
    }
    throw new GatewayError(404, '管理接口不存在');
  };
}
