import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { closeSync, existsSync, fchmodSync, mkdirSync, openSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import * as z from 'zod/v4';
import { createMcpKeyVault } from './mcp-key-vault.js';
import { GatewayError, parseHttpAddress } from './settings.js';

export const URL_CHANNELS = new Set(['searxng', 'custom']);
const KEYLESS_CHANNELS = new Set(['searxng', 'custom', 'keenable', 'parallel']);
export const tokenOwner = (token) => token ? createHash('sha256').update(token).digest('hex') : '';
export const KEY_FORMAT = /^[!-~]+$/;
export const MAX_KEY_LENGTH = 4096;
export const MAX_KEY_REMARK = 500;
export const MAX_CHANNEL_KEYS = 256;

function mask(secret) {
  return '••••' + (secret.length > 4 ? secret.slice(-4) : '');
}

const gatewayKeyRecords = (data) => data.gatewayKeys.concat(data.mcpKeys ?? []);

export function configurationFile(env = process.env) {
  return resolve(env.GATEWAY_DATA_DIR?.trim() || '.gateway-data', 'gateway.sqlite');
}

function initialConfiguration(settings) {
  const configured = settings.configuredSearchOrder ?? settings.searchOrder;
  const order = [...new Set([...configured, ...Object.keys(settings.searchProviders)])];
  return {
    channels: order.map((id) => {
      const source = settings.searchProviders[id];
      return { id, enabled: configured.includes(id), baseUrl: source.baseUrl?.href ?? '',
        keyless: settings.publicSearchProviders?.[id] ?? (URL_CHANNELS.has(id) && !source.keys.some(Boolean)),
        keys: source.keys.filter(Boolean).map((secret, index) => ({ id: randomUUID(), label: '密钥 ' + (index + 1), enabled: true, secret })) };
    }),
    gatewayKeys: settings.gatewayApiKeys.map((secret, index) => ({ id: randomUUID(), label: '客户端密钥 ' + (index + 1),
      enabled: true, usageAdmin: settings.mcpUsageAdminKeys?.includes(secret) ?? false, hash: tokenOwner(secret), masked: mask(secret) })),
  };
}

export function materializeConfiguration(data, adminKey) {
  const adminOwner = tokenOwner(adminKey);
  if (adminOwner && (gatewayKeyRecords(data).some((key) => key.hash === adminOwner) ||
    data.channels.some((channel) => channel.keys.some((key) => key.secret === adminKey)))) {
    throw new GatewayError(400, '管理员密钥须与渠道密钥和客户端网关密钥分开设置');
  }
  const searchProviders = {};
  const searchOrder = [];
  for (const channel of data.channels) {
    const { id, enabled } = channel;
    const keys = channel.keys.filter((entry) => entry.enabled).map((entry) => entry.secret);
    const baseUrl = channel.baseUrl ? new URL(channel.baseUrl) : null;
    if (!keys.length && channel.keyless) keys.push(null);
    searchProviders[id] = URL_CHANNELS.has(id) ? { keys, baseUrl } : { keys };
    if (enabled && keys.length && (!URL_CHANNELS.has(id) || baseUrl)) searchOrder.push(id);
  }
  const activeKeys = gatewayKeyRecords(data).filter((key) => key.enabled);
  return { searchProviders, searchOrder,
    allowedOwners: new Set(data.gatewayKeys.filter((key) => key.enabled).map((key) => key.hash)),
    mcpOwners: new Set(activeKeys.map((key) => key.hash)),
    usageAdminOwners: new Set(activeKeys.filter((key) => key.usageAdmin).map((key) => key.hash)) };
}

const MAX_GATEWAY_KEYS = 4096;
const keySecret = z.string().trim().min(1).max(MAX_KEY_LENGTH).regex(KEY_FORMAT);
const revisionInput = z.number().int().nonnegative();
const keyInput = z.object({ id: z.uuid().optional(), label: z.string().trim().max(80), enabled: z.boolean(),
  remark: z.string().trim().max(MAX_KEY_REMARK).optional(),
  secret: keySecret.optional(), imported: z.boolean().optional() });
const updateInput = z.object({ revision: revisionInput,
  channels: z.array(z.object({ id: z.string(), enabled: z.boolean(), baseUrl: z.string().trim().max(2048), keyless: z.boolean(),
    keys: z.array(keyInput).max(MAX_CHANNEL_KEYS * 2) })).max(20),
  gatewayKeys: z.array(keyInput.extend({ usageAdmin: z.boolean() })).max(MAX_GATEWAY_KEYS * 2),
});
const mcpKeyInput = z.object({ revision: revisionInput, keyId: z.uuid().nullable(), secret: keySecret.optional() })
  .refine(({ keyId, secret }) => keyId !== null || secret === undefined);

function resolveKeys(items, original, gateway) {
  const prior = new Map(original.map((key) => [key.id, key]));
  const seenIds = new Set();
  const seenKeys = new Set();
  const keys = [];
  // 先保留普通草稿中的记录，再导入新密钥，避免重复项覆盖原有配置。
  const ordered = items.filter((item) => !item.imported).concat(items.filter((item) => item.imported));
  for (const item of ordered) {
    if (item.imported && item.id) throw new GatewayError(400, '批量导入只能添加新密钥');
    const previous = item.id ? prior.get(item.id) : null;
    if (item.id && (!previous || seenIds.has(item.id))) throw new GatewayError(400, '密钥记录不存在或重复');
    if (!previous && !item.secret) throw new GatewayError(400, '新增密钥须填写完整密钥');
    const value = gateway ? item.secret ? tokenOwner(item.secret) : previous.hash : item.secret ?? previous.secret;
    if (seenKeys.has(value)) {
      if (item.imported) continue;
      throw new GatewayError(400, '同一列表内不能重复配置相同密钥');
    }
    const id = item.id ?? randomUUID();
    const label = item.label || `${gateway ? '客户端密钥' : '密钥'} ${keys.length + 1}`;
    const record = { id, label, enabled: item.enabled, remark: item.remark ?? previous?.remark ?? '' };
    seenIds.add(id);
    seenKeys.add(value);
    const matchingExport = previous?.hash === value ? previous.mcpExport : undefined;
    keys.push(gateway ? { ...record, hash: value,
      masked: item.secret ? mask(item.secret) : previous.masked, usageAdmin: item.usageAdmin,
      ...(matchingExport ? { mcpExport: matchingExport } : {}) }
      : { ...record, secret: value });
  }
  const limit = gateway ? MAX_GATEWAY_KEYS : MAX_CHANNEL_KEYS;
  if (keys.length > limit) {
    throw new GatewayError(400, `${gateway ? '网关' : '每个搜索渠道'}最多可保存 ${limit} 枚密钥`);
  }
  return keys;
}

function applyInput(body, current) {
  const parsed = updateInput.safeParse(body);
  if (!parsed.success) throw new GatewayError(400, '配置格式不正确，请检查渠道和密钥字段');
  const { channels, gatewayKeys } = parsed.data;
  if (parsed.data.revision !== current.revision) throw new GatewayError(409, '配置已被其他操作更新，请重新加载');
  const previous = new Map(current.data.channels.map((channel) => [channel.id, channel]));
  if (channels.length !== previous.size || new Set(channels.map(({ id }) => id)).size !== previous.size) {
    throw new GatewayError(400, '请提交完整且不重复的渠道列表');
  }
  const mcpIds = new Set(current.data.mcpKeys?.map(({ id }) => id));
  const allKeys = resolveKeys(gatewayKeys, gatewayKeyRecords(current.data), true);
  return {
    channels: channels.map((channel) => {
      const old = previous.get(channel.id);
      if (!old) throw new GatewayError(400, '搜索渠道不存在');
      if (channel.keyless && !KEYLESS_CHANNELS.has(channel.id)) throw new GatewayError(400, '该渠道需要密钥');
      let baseUrl = '';
      if (channel.baseUrl && URL_CHANNELS.has(channel.id)) {
        try { baseUrl = parseHttpAddress(channel.baseUrl, '渠道地址').href; }
        catch (error) { throw new GatewayError(400, error.message); }
      }
      return { id: channel.id, enabled: channel.enabled, baseUrl, keyless: channel.keyless,
        keys: resolveKeys(channel.keys, old.keys, false) };
    }),
    gatewayKeys: allKeys.filter(({ id }) => !mcpIds.has(id)),
    mcpKeys: allKeys.filter(({ id }) => mcpIds.has(id)),
  };
}

export function adminConfiguration(current, searchBackend, mcpCopyAvailable) {
  const mcpIds = new Set(current.data.mcpKeys?.map(({ id }) => id));
  return { revision: current.revision,
    channels: current.data.channels.map(({ id, enabled, baseUrl, keyless, keys }) => ({ id, enabled, baseUrl, keyless,
      hasBaseUrl: URL_CHANNELS.has(id), allowsKeyless: KEYLESS_CHANNELS.has(id), active: searchBackend.activeProviders().includes(id),
      keys: keys.map(({ id: keyId, label, enabled: keyEnabled, remark, secret }) => ({ id: keyId, label, enabled: keyEnabled,
        remark: remark ?? '', masked: mask(secret), ...searchBackend.keyStatus(id, secret) })) })),
    gatewayKeys: gatewayKeyRecords(current.data).map((entry) => {
      const { id, label, enabled, masked, remark, usageAdmin } = entry;
      return { id, label, enabled, masked, remark: remark ?? '', usageAdmin, mcpOnly: mcpIds.has(id),
        mcpCopyAvailable: mcpCopyAvailable(entry) };
    }),
  };
}

export async function openConfigurationStore(settings, filename = configurationFile()) {
  if (!settings.adminKey && !existsSync(filename)) return null;
  let DatabaseSync;
  try { ({ DatabaseSync } = await import('node:sqlite')); }
  catch { throw new Error('此 Node.js 需要使用 --experimental-sqlite 启动管理后台和配置数据库'); }
  mkdirSync(dirname(filename), { recursive: true, mode: 0o700 });
  const descriptor = openSync(filename, 'a', 0o600);
  try { fchmodSync(descriptor, 0o600); } finally { closeSync(descriptor); }
  const db = new DatabaseSync(filename);
  try {
    db.exec('PRAGMA busy_timeout = 5000; CREATE TABLE IF NOT EXISTS configuration (id INTEGER PRIMARY KEY CHECK (id = 1), revision INTEGER NOT NULL, data TEXT NOT NULL)');
    const select = db.prepare('SELECT revision, data FROM configuration WHERE id = 1');
    let row = select.get();
    if (!row) {
      const data = initialConfiguration(settings);
      materializeConfiguration(data, settings.adminKey);
      db.prepare('INSERT OR IGNORE INTO configuration VALUES (1, 0, ?)').run(JSON.stringify(data));
      row = select.get();
    }
    let current;
    try { current = { revision: row.revision, data: JSON.parse(row.data) }; }
    catch { throw new Error('无法解析持久化网关配置'); }
    materializeConfiguration(current.data, settings.adminKey);
    const update = db.prepare('UPDATE configuration SET revision = revision + 1, data = ? WHERE id = 1 AND revision = ?');
    const vault = settings.mcpEnabled && settings.adminKey ? createMcpKeyVault(settings.adminKey) : null;
    function saveData(data) {
      const routing = materializeConfiguration(data, settings.adminKey);
      const result = update.run(JSON.stringify(data), current.revision);
      if (result.changes !== 1) throw new GatewayError(409, '配置已被其他操作更新，请重新加载');
      current = { revision: current.revision + 1, data };
      return routing;
    }

    function exportMcpKey(input) {
      const parsed = mcpKeyInput.safeParse(input);
      if (!parsed.success) throw new GatewayError(400, 'MCP 密钥配置格式不正确');
      const { revision, keyId, secret } = parsed.data;
      if (revision !== current.revision) throw new GatewayError(409, '配置已被其他操作更新，请重新加载');
      if (!vault) throw new GatewayError(403, '管理后台尚未启用');
      const { data } = current;
      if (!keyId) {
        if (gatewayKeyRecords(data).length >= MAX_GATEWAY_KEYS) throw new GatewayError(400, '网关密钥已达到保存上限');
        const generated = 'sg-mcp-' + randomBytes(32).toString('base64url');
        const id = randomUUID();
        const entry = { id, label: 'MCP 专用密钥', enabled: true, usageAdmin: false, hash: tokenOwner(generated), masked: mask(generated) };
        entry.mcpExport = vault.seal(entry, generated);
        const routing = saveData({ ...data, mcpKeys: [...(data.mcpKeys ?? []), entry] });
        return { keyId: id, secret: generated, routing };
      }

      const list = data.gatewayKeys.some(({ id }) => id === keyId) ? 'gatewayKeys' : 'mcpKeys';
      const entry = data[list]?.find(({ id }) => id === keyId);
      if (!entry?.enabled) throw new GatewayError(404, '请选择已启用的网关密钥');
      if (secret === undefined) {
        const saved = vault.open(entry);
        if (!saved || tokenOwner(saved) !== entry.hash) throw new GatewayError(422, '请填写这枚密钥的完整原值');
        return { keyId, secret: saved };
      }
      if (tokenOwner(secret) !== entry.hash) throw new GatewayError(400, '填写的原密钥与所选记录不匹配');
      const updated = { ...entry, mcpExport: vault.seal(entry, secret) };
      saveData({ ...data, [list]: data[list].map((item) => item.id === keyId ? updated : item) });
      return { keyId, secret };
    }
    return {
      read: () => current,
      save(body) {
        return saveData(applyInput(body, current));
      },
      mcpCopyAvailable: vault?.available ?? (() => false),
      exportMcpKey,
      close: () => db.close(),
    };
  } catch (error) {
    db.close();
    throw error;
  }
}
