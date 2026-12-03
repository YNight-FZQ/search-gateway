import pino from 'pino';
import { GatewayError } from '../config/settings.js';

const SYSTEM_ERROR_CODES = new Set([
  'EACCES', 'EADDRINUSE', 'EADDRNOTAVAIL', 'EAI_AGAIN', 'ECONNREFUSED', 'ECONNRESET', 'EHOSTUNREACH',
  'ENETUNREACH', 'ENOENT', 'ENOSPC', 'ENOTFOUND', 'EPIPE', 'ETIMEDOUT', 'ERR_SQLITE_ERROR',
  'ERR_STREAM_PREMATURE_CLOSE', 'ERR_TLS_CERT_ALTNAME_INVALID', 'CERT_HAS_EXPIRED', 'DEPTH_ZERO_SELF_SIGNED_CERT',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT', 'UND_ERR_SOCKET',
]);
const EVENT_MESSAGES = {
  'http.started': '收到 HTTP 请求',
  'http.request': 'HTTP 请求处理结束',
  'upstream.response': 'New API 响应头',
  'upstream.stream_retry': '按上游要求改用流式重试',
  'model.first_event': '首个模型流事件',
  'model.tool_call': '模型网页工具调用',
  'web.tool': '网页操作',
  'provider.attempt': '渠道请求尝试',
  'provider.fallback': '切换渠道',
  'provider.key_skipped': '跳过冷却中的渠道密钥',
  'fetch.fallback': '直接抓取失败，尝试渠道提取',
  'mcp.tool': 'MCP 工具调用',
  'websocket.handshake': 'WebSocket 握手结束',
  'websocket.closed': 'WebSocket 连接结束',
};

export function createLogger(level = 'info', destination) {
  return pino({ level, base: { service: 'search-gateway' }, timestamp: pino.stdTimeFunctions.isoTime }, destination);
}

export function errorFields(error, fallback = 'internal_error') {
  return {
    error_code: error instanceof GatewayError ? error.logCode ?? error.toolCode ?? `http_${error.status}` : fallback,
    system_error_code: [error?.code, error?.cause?.code].find((code) => SYSTEM_ERROR_CODES.has(code)),
  };
}

function statusLevel(status) {
  if (status >= 500) return 'error';
  if (status >= 400) return 'warn';
  return 'info';
}

export function eventWriter(logger) {
  return (fields) => {
    const { event, outcome } = fields;
    const status = fields.error_status_code ?? fields.status_code ?? (outcome === 'error' ? 502 : undefined);
    const debug = event === 'http.started' || event === 'provider.key_skipped' ||
      (event === 'http.request' && fields.route === '/healthz' && outcome === 'success');
    const level = debug ? 'debug' : outcome === 'aborted' || outcome === 'partial_error' ? 'warn' : statusLevel(status);
    logger[level](fields, EVENT_MESSAGES[event]);
  };
}
