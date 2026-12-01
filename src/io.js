import { GatewayError } from './settings.js';

export async function abortable(work, signal) {
  signal.throwIfAborted();
  let stop;
  try {
    return await Promise.race([new Promise((_, reject) => {
      stop = () => reject(signal.reason);
      signal.addEventListener('abort', stop, { once: true });
    }), work()]);
  } finally {
    signal.removeEventListener('abort', stop);
  }
}

export async function* responseParts(response, limit, signal) {
  const reader = response.body?.getReader();
  if (!reader) return '';
  const decoder = new TextDecoder();
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await abortable(() => reader.read(), signal);
      if (done) {
        const remainder = decoder.decode();
        if (remainder) yield remainder;
        return;
      }
      size += value.byteLength;
      if (size > limit) throw new GatewayError(502, '上游响应超过网关允许的大小');
      const text = decoder.decode(value, { stream: true });
      if (text) yield text;
    }
  } finally {
    reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export async function responseText(response, limit, signal) {
  const parts = [];
  for await (const part of responseParts(response, limit, signal)) parts.push(part);
  return parts.join('');
}
