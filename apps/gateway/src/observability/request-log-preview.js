import { LOG_MASK, redactLogSecrets, secretLogForms, sensitiveLogField } from './log-redaction.js';

export const REQUEST_PREVIEW_BYTES = 8 * 1024;
export const RESPONSE_PREVIEW_BYTES = 24 * 1024;
const MAX_DEPTH = 12;

function sensitiveQueryParameter(name) {
  try { return sensitiveLogField(decodeURIComponent(name.replaceAll('+', ' '))); }
  catch { return sensitiveLogField(name); }
}

export function createBodyPreview(secrets) {
  const forms = secretLogForms(secrets);
  const padding = forms[0]?.length ?? 0;

  return (value, limit, format = 'json') => {
    const chunks = [];
    let remaining = limit;
    let truncated = false;

    function append(text) {
      if (!text) return;
      const bytes = Buffer.from(text.slice(0, remaining + 1));
      if (bytes.length <= remaining) {
        chunks.push(text);
        remaining -= bytes.length;
        return;
      }
      // 不保留被截断的 UTF-8 字符。
      chunks.push(new TextDecoder().decode(bytes.subarray(0, remaining), { stream: true }));
      truncated = true;
      remaining = 0;
    }

    function safeText(text) {
      // 额外读取一段，确保在生成预览前遮盖跨越截断边界的已知密钥。
      const size = Math.max(remaining, 1) + padding + 1;
      if (text.length > size) truncated = true;
      return redactLogSecrets(text.slice(0, size), forms)
        .replace(/(https?:\/\/)[^/\s@]+@/gi, '$1' + LOG_MASK + '@')
        .replace(/([?&]([^=&#\s<>"'\x60]+)=)[^&#\s<>"'\x60)]+/g,
          (all, prefix, name) => sensitiveQueryParameter(name) ? prefix + LOG_MASK : all)
        .replace(/(\b(?:set-cookie|cookie)\s*:\s*)[^\r\n]+/gi, '$1' + LOG_MASK)
        .replace(/(\b(?:x[-_]?)?(?:api[-_]?key|access[-_]?token|password|client[-_]?secret)["']?\s*[:=]\s*)(?:"[^"\r\n]*"?|'[^'\r\n]*'?|[^\s,;&#<>"'\x60]+)?/gi,
          '$1' + LOG_MASK);
    }

    function json(input, depth = 0) {
      if (typeof input === 'string') { append(JSON.stringify(safeText(input))); return; }
      if (input === null || typeof input !== 'object') { append(JSON.stringify(input ?? null)); return; }
      if (depth >= MAX_DEPTH) {
        truncated = true;
        append('"…"');
        return;
      }
      if (Array.isArray(input)) {
        append('[');
        for (let index = 0; index < input.length && remaining; index++) {
          if (index) append(',');
          if (remaining) json(input[index], depth + 1);
        }
        append(']');
        return;
      }
      append('{');
      let first = true;
      for (const name in input) {
        if (!remaining) break;
        if (!Object.hasOwn(input, name) || input[name] === undefined) continue;
        if (!first) append(',');
        first = false;
        append(JSON.stringify(safeText(name)));
        append(':');
        if (remaining) json(sensitiveLogField(name) ? LOG_MASK : input[name], depth + 1);
      }
      append('}');
    }

    if (format === 'json') json(value);
    else append(safeText(value));
    return { text: chunks.join(''), format, truncated };
  };
}
