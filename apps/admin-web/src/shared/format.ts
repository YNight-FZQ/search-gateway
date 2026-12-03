import type { Channel, GatewayKey } from '../api/types';
import { CHANNEL_REFERENCE } from '../../../../shared/channel-reference.js';

export const numbers = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 3 });

export function dateTime(value: string) {
  return new Date(value).toLocaleString('zh-CN');
}

export function channelName(id: string) {
  return CHANNEL_REFERENCE[id]?.name ?? id;
}

export function channelStatus(channel: Channel) {
  if (!channel.enabled) return { label: '已停用', kind: '' };
  const ready = (!channel.hasBaseUrl || channel.baseUrl) && (channel.keyless || channel.keys.some((key) => key.enabled));
  return ready ? { label: '已启用', kind: 'live' } : { label: '待配置', kind: 'paused' };
}

export function maskedKey(key: GatewayKey) {
  if (!key.secret) return key.masked ?? '';
  return '••••' + (key.secret.length > 4 ? key.secret.slice(-4) : '');
}
