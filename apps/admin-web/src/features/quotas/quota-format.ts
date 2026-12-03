import type { Channel, GatewayKey, QuotaSource, QuotaWindow } from '../../api/types';
import { channelStatus, numbers } from '../../shared/format';

const scopes: Record<string, string> = { api_key: '密钥', account_plan: '账户套餐', account_paygo: '账户按量', team: '团队',
  account_recorded_credits: '账户记账积分', subscription: '订阅', organization: '组织', wallet: '钱包' };
const periods: Record<string, string> = { per_second: '每秒', monthly: '每月', billing_period: '账期' };
const units: Record<string, string> = { requests: '次', credits: '积分', usd: '美元' };
const money = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 9 });

export const sourceNames = { endpoint: '额度接口', headers: '最近响应头' };

export function quotaStatus(channel: Channel, key: GatewayKey | null, anonymous: boolean) {
  if (channel.enabled && key && !key.enabled) return { label: '密钥已停用', kind: '' };
  if (channel.enabled && anonymous && channel.keys.some((entry) => entry.enabled)) return { label: '备用', kind: '' };
  if (channel.enabled && key?.cooldownUntil && Date.parse(key.cooldownUntil) > Date.now()) return { label: '冷却中', kind: 'paused' };
  return channelStatus(channel);
}

export function missingQuota(channel: Channel, key: GatewayKey | null, anonymous: boolean, dirty: boolean,
  loaded: boolean, source: QuotaSource | null | undefined) {
  if (!key && !anonymous) return '—';
  if (dirty) return '保存配置后可读取';
  if (!channel.enabled || key?.enabled === false) return '已停用';
  if (!loaded) return '待查询';
  if (!source || anonymous) return '暂无可读额度';
  return source === 'headers' ? '等待带额度的响应' : '本次未读到额度';
}

export function quotaWindow(window: QuotaWindow) {
  const scope = [scopes[window.scope] ?? '额度', window.window && periods[window.window]].filter(Boolean).join(' / ');
  const unit = units[window.unit] ?? window.unit;
  const formatter = window.unit === 'usd' ? money : numbers;
  const values = [
    [window.remaining, '剩余'], [window.limit, '上限'], [window.used, '已用'],
    [window.plan_credits, '套餐'], [window.balance, '余额'],
  ] as const;
  const metrics = values.flatMap(([value, label]) => value == null || !Number.isFinite(value)
    ? [] : [label + ' ' + formatter.format(value) + ' ' + unit]);
  return { scope, metrics: metrics.join(' · ') || '暂无数值' };
}
