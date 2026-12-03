import { GatewayError } from '../config/settings.js';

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
  return collectText(responseParts(response, limit, signal));
}

export async function collectText(parts) {
  const chunks = [];
  for await (const part of parts) chunks.push(part);
  return chunks.join('');
}

export async function* sseMessages(parts) {
  let buffer = '';
  let lines = [];
  const message = () => {
    const data = lines.filter((line) => line.startsWith('data:')).map((line) => line.slice(5).replace(/^ /, '')).join('\n');
    const event = lines.find((line) => line.startsWith('event:'))?.slice(6).trim();
    lines = [];
    return { data, event };
  };
  for await (const part of parts) {
    buffer += part;
    let end;
    while ((end = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, end).replace(/\r$/, '');
      buffer = buffer.slice(end + 1);
      if (line) lines.push(line);
      else yield message();
    }
  }
  if (buffer) lines.push(buffer);
  if (lines.length) yield message();
}
