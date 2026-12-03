import { tick } from 'svelte';
import type { Configuration, GatewayKey } from '../../api/types';

export const KEY_FORMAT = /^[!-~]+$/;

export function listKeys(config: Configuration, channelId?: string) {
  if (!channelId) return config.gatewayKeys;
  const channel = config.channels.find(({ id }) => id === channelId);
  if (!channel) throw new Error('搜索渠道不存在');
  return channel.keys;
}

export function prepareBulkKeys(list: GatewayKey[], entries: { secret: string; remark: string }[], gateway = false) {
  const seen = new Set(list.map((key) => key.secret));
  const additions: GatewayKey[] = [];
  for (const { secret, remark } of entries) {
    if (seen.has(secret)) continue;
    seen.add(secret);
    additions.push({ secret, remark, label: '', enabled: true, imported: true, ...(gateway ? { usageAdmin: false } : {}) });
  }
  const limit = gateway ? 4096 : 256;
  if (list.filter((key) => key.imported).length + additions.length > limit) {
    throw new Error('每张列表最多可保存 ' + limit + ' 枚密钥，请减少本次导入数量');
  }
  return additions;
}

export function importNotice(added: number, skipped: number) {
  const duplicates = skipped ? '，跳过 ' + skipped + ' 枚重复密钥' : '';
  void tick().then(() => document.getElementById('save')?.focus());
  return '已加入 ' + added + ' 枚密钥' + duplicates + '。点击「保存配置」使其生效。';
}
