import { collectText, sseMessages } from '../http/io.js';
import { GatewayError } from '../config/settings.js';

const ENDPOINT = 'https://mcp.parallel.ai/mcp';
const VERSION = '2025-11-25';
const VERSIONS = new Set([VERSION, '2025-06-18', '2025-03-26']);
const discard = async (_response, parts) => { await collectText(parts); };

function failure(value) {
  const message = typeof value === 'string' ? value : '';
  return /rate.?limit|too many requests|quota/i.test(message)
    ? new GatewayError(429, 'Parallel 免密钥搜索达到上游限额')
    : new GatewayError(502, 'Parallel 免密钥接口返回了错误');
}

async function decodeRpc(response, parts, id) {
  if (!response.headers.get('content-type')?.includes('text/event-stream')) {
    const message = JSON.parse(await collectText(parts));
    if (message?.id === id) return message;
  } else {
    for await (const { data } of sseMessages(parts)) {
      if (!data) continue;
      const message = JSON.parse(data);
      if (message?.id === id) return message;
    }
  }
  throw new GatewayError(502, 'Parallel 免密钥接口未返回完整结果');
}

export async function parallelPublicSearch(request, query) {
  const headers = { Accept: 'application/json, text/event-stream', 'Content-Type': 'application/json' };
  const send = (method, params, id) => request(ENDPOINT, {
    method: 'POST', headers: { ...headers }, body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
  }, id === undefined ? discard : async (response, parts) => {
    const message = await decodeRpc(response, parts, id);
    if (message.error) throw failure(message.error.message);
    return { result: message.result, session: response.headers.get('mcp-session-id') };
  });

  const opened = await send('initialize', {
    protocolVersion: VERSION, capabilities: {}, clientInfo: { name: 'search-gateway', version: '1.0.0' },
  }, 1);
  if (opened.session) headers['Mcp-Session-Id'] = opened.session;
  try {
    const version = opened.result?.protocolVersion;
    if (!VERSIONS.has(version)) throw new GatewayError(502, 'Parallel 免密钥接口使用了不兼容的协议版本');
    headers['Mcp-Protocol-Version'] = version;
    await send('notifications/initialized');
    const { result } = await send('tools/call', {
      name: 'web_search', arguments: { objective: query, search_queries: [query] },
    }, 2);
    const text = result?.content?.find((entry) => entry.type === 'text' && typeof entry.text === 'string')?.text;
    if (result?.isError) throw failure(text);
    if (Array.isArray(result?.structuredContent?.results)) return result.structuredContent.results;
    return text ? JSON.parse(text)?.results : undefined;
  } finally {
    if (opened.session) await request(ENDPOINT, { method: 'DELETE', headers }, discard).catch(() => {});
  }
}
