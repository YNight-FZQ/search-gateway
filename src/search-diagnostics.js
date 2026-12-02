const MASKED = '[已遮盖]';
const PREVIEW_LENGTH = 32 * 1024;

function sensitive(name) {
  const field = name.toLowerCase().replace(/[^a-z0-9]/g, '');
  return /authorization|apikey|accesstoken|refreshtoken|subscriptiontoken|securitytoken|sessionid|password|credential|clientsecret|setcookie|signature/.test(field)
    || /^(?:key|secret|token|cookie|session|privatekey)$/.test(field);
}

export function createSearchTrace(key) {
  const exchanges = [];
  const secrets = new Set();
  function remember(value) {
    if (!value) return;
    secrets.add(value);
    secrets.add(encodeURIComponent(value));
    secrets.add(JSON.stringify(value).slice(1, -1));
  }
  remember(key);

  function redact(text) {
    for (const value of [...secrets].sort((a, b) => b.length - a.length)) text = text.replaceAll(value, MASKED);
    return text.replace(/\b(Bearer|Basic)\s+[^\s"',;]+/gi, '$1 ' + MASKED);
  }

  function safeHeaders(input) {
    const values = [...new Headers(input)];
    for (const [name, value] of values) {
      if (sensitive(name)) remember(value.replace(/^(?:Bearer|Basic)\s+/i, ''));
    }
    return Object.fromEntries(values.map(([name, value]) => [name, sensitive(name) ? MASKED : redact(value)]));
  }

  function safeUrl(url) {
    const address = new URL(url);
    address.username = '';
    address.password = '';
    for (const name of [...address.searchParams.keys()]) {
      if (sensitive(name)) address.searchParams.set(name, MASKED);
    }
    return redact(address.href);
  }

  function safeJson(text, space = 0, depth = 0) {
    try {
      return JSON.stringify(JSON.parse(text), (name, value) => {
        if (sensitive(name)) return MASKED;
        if (depth < 2 && typeof value === 'string' && /^\s*[{\[]/.test(value)) return safeJson(value, 0, depth + 1);
        return value;
      }, space);
    }
    catch { return text; }
  }

  function preview(text, media) {
    const cleaned = media?.includes('text/event-stream')
      ? text.replace(/^data:[ \t]*(.+)$/gm, (_, data) => 'data: ' + safeJson(data))
      : safeJson(text, 2);
    const masked = redact(cleaned);
    return { body: masked.slice(0, PREVIEW_LENGTH), truncated: masked.length > PREVIEW_LENGTH };
  }

  function start(url, init) {
    const headers = safeHeaders(init.headers);
    const exchange = {
      request: { method: init.method ?? 'GET', url: safeUrl(url), headers,
        ...preview(typeof init.body === 'string' ? init.body : '') },
      response: null,
    };
    exchanges.push(exchange);
    return {
      receive(response) {
        exchange.response = { status: response.status, headers: safeHeaders(response.headers), body: '', truncated: false };
      },
      async * capture(parts) {
        const chunks = [];
        let interrupted = false;
        try {
          for await (const part of parts) {
            chunks.push(part);
            yield part;
          }
        } catch (error) {
          interrupted = true;
          throw error;
        } finally {
          const body = preview(chunks.join(''), exchange.response.headers['content-type']);
          Object.assign(exchange.response, body);
          if (interrupted) exchange.response.truncated = true;
        }
      },
    };
  }
  return { exchanges, start };
}
