import { channelName } from '../../shared/format';

export const outcomes: Record<string, string> = {
  success: '成功', error: '失败', aborted: '已中断', partial_error: '部分失败',
  cache_hit: '缓存命中', empty: '无结果', timeout: '超时',
};

const routeNames: Record<string, string> = {
  new_api_forward: 'New API 转发', new_api_websocket: 'New API WebSocket', unmatched: '未匹配接口',
};

export const routeName = (route: string) => routeNames[route] ?? route;
export const providerName = (provider: string) => provider === 'direct' ? '直接抓取' : channelName(provider);

const time = new Intl.DateTimeFormat('zh-CN', {
  year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
});
export const logTime = (value: number) => time.format(value);
