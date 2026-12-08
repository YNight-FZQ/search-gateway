import { createBodyPreview, REQUEST_PREVIEW_BYTES, RESPONSE_PREVIEW_BYTES } from './request-log-preview.js';

const MAX_EVENTS = 64;
const DETAIL_EVENTS = new Set([
  'upstream.response', 'upstream.stream_retry', 'model.first_event', 'model.tool_call', 'web.tool',
  'provider.attempt', 'provider.fallback', 'provider.key_skipped', 'fetch.fallback', 'mcp.tool',
]);
const DETAIL_FIELDS = [
  'operation', 'provider', 'next_provider', 'key_slot', 'attempt', 'duration_ms', 'outcome', 'status_code',
  'upstream_status_code', 'cooldown_ms', 'error_code', 'system_error_code', 'model_round', 'upstream_stream',
  'result_count', 'item_count', 'failed_count', 'format', 'truncated',
];

export function trackRequestLog({ request_id, method, client_ip }, { bodyEnabled, enqueue, onPreviewError }) {
  const events = [];
  const providers = new Set();
  const providerSecrets = new Set();
  let eventsTruncated = false;
  let input;
  let output;
  let finished = false;

  function captureRequest(body, secrets, channels) {
    if (bodyEnabled) input = { body, secrets, channels };
  }

  function captureResponse(body, format) {
    if (input) output = { body, format };
  }

  function record(fields) {
    if (finished) return;
    const { event, route } = fields;
    if (event === 'http.request' || event === 'websocket.handshake') {
      finished = true;
      if (route === '/healthz' || route === 'new_api_web' || route?.startsWith('/gateway-admin') || method === 'OPTIONS') return;
      enqueue(() => {
        let requestPreview = null;
        let responsePreview = null;
        if (input) {
          try {
            const preview = createBodyPreview([...input.secrets, ...providerSecrets]);
            requestPreview = preview(input.body, REQUEST_PREVIEW_BYTES);
            if (output) responsePreview = preview(output.body, RESPONSE_PREVIEW_BYTES, output.format);
          } catch { onPreviewError(request_id); }
        }
        return {
          request_id, method, client_ip: client_ip ?? null, route: route ?? 'new_api_websocket', time_ms: Date.now(),
          status_code: fields.status_code ?? null, error_status_code: fields.error_status_code ?? null,
          duration_ms: fields.duration_ms, outcome: fields.outcome, authorization: fields.authorization ?? null,
          protocol: fields.protocol ?? null, streaming: fields.streaming == null ? null : Number(fields.streaming),
          error_code: fields.error_code ?? null, system_error_code: fields.system_error_code ?? null,
          request_bytes: fields.request_bytes ?? null, decoded_request_bytes: fields.decoded_request_bytes ?? null,
          providers: [...providers], events, events_truncated: Number(eventsTruncated), requestPreview, responsePreview,
        };
      });
      input = output = undefined;
      return;
    }
    if (!DETAIL_EVENTS.has(event)) return;
    for (const name of [fields.provider, fields.next_provider]) {
      if (typeof name === 'string' && /^[a-z0-9_-]{1,40}$/.test(name)) providers.add(name);
    }
    const usedSecret = input?.channels[fields.provider]?.keys[fields.key_slot - 1];
    if (usedSecret) providerSecrets.add(usedSecret);
    if (events.length >= MAX_EVENTS) { eventsTruncated = true; return; }
    const detail = { event, time_ms: Date.now() };
    for (const name of DETAIL_FIELDS) {
      const value = fields[name];
      if (typeof value === 'string') detail[name] = value.slice(0, 96);
      else if (typeof value === 'boolean' || Number.isFinite(value)) detail[name] = value;
    }
    events.push(detail);
  }

  return { record, captureRequest, captureResponse };
}
