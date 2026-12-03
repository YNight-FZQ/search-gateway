import { lookup } from 'node:dns/promises';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { isIP } from 'node:net';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib';
import { domainToASCII } from 'node:url';
import ipaddr from 'ipaddr.js';
import { parseHTML } from 'linkedom';
import TurndownService from 'turndown';
import { abortable } from '../http/io.js';
import { GatewayError } from '../config/settings.js';

const MAX_BYTES = 2 * 1024 * 1024;
export const MAX_PAGE_CHARS = 32_000;
export const PAGE_USER_AGENT = 'SearchGateway/1.0';
const markdown = new TurndownService({ headingStyle: 'atx', codeBlockStyle: 'fenced' });

export function publicAddress(address) {
  try {
    const ip = ipaddr.process(address);
    return ip.range() === 'unicast' && (ip.kind() === 'ipv4' || ip.match(ipaddr.parse('2000::'), 3));
  } catch {
    return false;
  }
}

export function domainList(value) {
  if (value == null) return [];
  if (!Array.isArray(value) || value.length > 100) throw new GatewayError(400, '域名规则须为最多含 100 项的数组');
  return [...new Set(value.map((item) => {
    const value = typeof item === 'string' ? item.trim().toLowerCase().replace(/\.$/, '') : '';
    const host = /^[a-z0-9.-]+$/.test(value) ? domainToASCII(value) : '';
    if (!host || host.length > 253 || isIP(host) || !host.includes('.') ||
      host.split('.').some((label) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) {
      throw new GatewayError(400, '域名规则只接受 ASCII 域名，不支持网址、路径、通配符或 IP 地址');
    }
    return host;
  }))].sort();
}

export function matchesDomain(host, domains) {
  host = host.toLowerCase().replace(/\.$/, '');
  return domains.some((domain) => host === domain || host.endsWith('.' + domain));
}

export function restrictDomains(base, requested) {
  const a = domainList(base);
  const b = domainList(requested);
  if (!a.length || !b.length) return a.length ? a : b;
  const common = [...new Set([...a, ...b].filter((host) => matchesDomain(host, a) && matchesDomain(host, b)))];
  if (!common.length) throw new GatewayError(403, '工具参数超出允许的域名范围');
  return common;
}

export function publicTarget(input, options = {}) {
  let url;
  try { if (typeof input === 'string' && input.length <= 4096) url = new URL(input); } catch { /* 统一返回网址格式错误。 */ }
  if (!url || !['https:', 'http:'].includes(url.protocol) || url.username || url.password) {
    throw new GatewayError(400, '请提供不带凭证的 HTTP 或 HTTPS 网页地址');
  }
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (isIP(host) ? !publicAddress(host) : !host.includes('.') || /(?:^|\.)(?:localhost|local|localdomain|internal|lan|test|invalid|onion|home\.arpa)$/.test(host)) {
    throw new GatewayError(403, '网页抓取仅允许公开互联网地址');
  }
  const allow = domainList(options.allow);
  if ((allow.length && !matchesDomain(host, allow)) || matchesDomain(host, domainList(options.block))) {
    throw new GatewayError(403, '该网址超出本次工具允许的域名范围');
  }
  url.hash = '';
  return url;
}

async function resolvePublic(url, signal, resolver) {
  const hostname = url.hostname.replace(/^\[|\]$/g, '');
  const family = isIP(hostname);
  const ips = family ? [{ address: hostname, family }] :
    await abortable(() => resolver(hostname, { all: true, order: 'verbatim' }), signal);
  signal.throwIfAborted();
  if (!ips.length || ips.some((entry) => !publicAddress(entry.address) || isIP(entry.address) !== entry.family)) {
    throw new GatewayError(403, '该域名解析到了非公网地址');
  }
  return [...ips.filter((entry) => entry.family === 4), ...ips.filter((entry) => entry.family === 6)].slice(0, 4);
}

function requestPage(url, address, signal, options) {
  const send = url.protocol === 'https:' ? httpsRequest : httpRequest;
  return new Promise((resolve, reject) => {
    const req = send(url, {
      method: 'GET', signal, agent: false, autoSelectFamily: false,
      // 固定使用已经验证的地址，HTTPS 仍用原域名校验证书。
      lookup: (_host, options, done) => options.all ? done(null, [address]) : done(null, address.address, address.family),
      headers: { 'user-agent': PAGE_USER_AGENT, accept: options.accept ?? 'text/html,text/markdown,text/plain,application/xhtml+xml', 'accept-encoding': 'identity',
        ...(options.useCache === false ? { 'cache-control': 'no-cache', pragma: 'no-cache' } : {}) },
    }, (response) => {
      // 请求被取消时，消息流可能先于正文读取器收到错误。
      response.on('error', reject);
      resolve(response);
    });
    req.on('error', reject);
    req.end();
  });
}

async function readText(response, signal, defaultEncoding = 'identity') {
  const encoding = (response.headers['content-encoding'] ?? defaultEncoding).toLowerCase();
  const decoders = { gzip: createGunzip, br: createBrotliDecompress, deflate: createInflate };
  if (encoding !== 'identity' && !Object.hasOwn(decoders, encoding)) throw new GatewayError(415, '网页的压缩格式暂不支持');
  if (Number(response.headers['content-length']) > MAX_BYTES) throw new GatewayError(413, '网页超过大小限制');
  let compressed;
  let copied;
  if (encoding !== 'identity') {
    let consumed = 0;
    const count = new Transform({
      transform(chunk, _, callback) {
        consumed += chunk.length;
        if (consumed > MAX_BYTES) callback(new GatewayError(413, '网页压缩传输超过大小限制'));
        else callback(null, chunk);
      },
    });
    compressed = decoders[encoding]();
    copied = pipeline(response, count, compressed, { signal });
    copied.catch(() => {});
  }
  const stream = compressed ?? response;
  let size = 0;
  const chunks = [];
  try {
    for await (const chunk of stream) {
      signal.throwIfAborted();
      size += chunk.length;
      if (size > MAX_BYTES) throw new GatewayError(413, '网页解压后超过大小限制');
      chunks.push(chunk);
    }
    await copied;
  } finally {
    if (stream !== response) stream.destroy();
  }
  const bytes = Buffer.concat(chunks, size);
  const charset = /charset\s*=\s*["']?([a-z0-9_.-]+)/i.exec(response.headers['content-type'] ?? '')?.[1] ??
    /<meta\b[^>]*charset\s*=\s*["']?([a-z0-9_.-]+)/i.exec(bytes.subarray(0, 2048).toString('latin1'))?.[1] ?? 'utf-8';
  try { return new TextDecoder(charset).decode(bytes); } catch { return bytes.toString('utf8'); }
}

const TEXT_MIMES = ['text/plain', 'text/markdown', 'text/x-markdown', 'text/csv'];
export const HTML_MIMES = ['text/html', 'application/xhtml+xml'];
export const PAGE_MIMES = [...HTML_MIMES, ...TEXT_MIMES];

export function parsePage(raw, mime, finalUrl, format = 'markdown', parsedDocument) {
  if (!HTML_MIMES.includes(mime)) {
    if (!TEXT_MIMES.includes(mime)) throw new GatewayError(415, '这个网页格式暂不支持正文提取');
    return { title: finalUrl.hostname, content: raw.trim(), format: mime.includes('markdown') ? 'markdown' : 'text', links: [] };
  }
  const document = parsedDocument ?? parseHTML(raw).document;
  const title = document.querySelector('title')?.textContent.trim() || finalUrl.hostname;
  for (const el of document.querySelectorAll('script,style,noscript,template,iframe,svg,nav,footer,[hidden],[aria-hidden="true"]')) el.remove();
  const root = document.querySelector('article') ?? document.querySelector('main') ?? (document.body?.childNodes.length ? document.body : document.documentElement);
  if (!root?.textContent.trim()) throw new GatewayError(422, '页面没有可提取的正文', 'url_not_accessible');
  const links = [];
  for (const anchor of root.querySelectorAll('a[href]')) {
    try {
      const href = publicTarget(new URL(anchor.getAttribute('href'), finalUrl).href).href;
      anchor.setAttribute('href', href);
      if (links.length < 100 && !links.some((item) => item.url === href)) links.push({ id: links.length, url: href, title: anchor.textContent.trim().slice(0, 200) });
    } catch { anchor.removeAttribute('href'); }
  }
  let content;
  if (format === 'html') content = root.outerHTML;
  else if (format === 'text') {
    for (const node of root.querySelectorAll('h1,h2,h3,h4,h5,h6,p,br,li,pre,tr,section,blockquote')) {
      node.after(document.createTextNode('\n'));
    }
    content = root.textContent.replace(/[\t ]+/g, ' ').replace(/\n\s*\n/g, '\n');
  // 直接使用解析后的节点，避免 Markdown 转换器再次解析网页。
  } else content = markdown.turndown(root);
  return { title, content: content.trim(), format, links };
}

export function createPageService(settings, { resolver = lookup, request = requestPage, extract } = {}) {
  const cache = new Map();
  const cacheKey = (url, options) => JSON.stringify([options.owner, url.href, domainList(options.allow), domainList(options.block), options.format ?? 'markdown']);
  const limitPage = (page, maxChars) => {
    const limit = Number.isInteger(maxChars) ? Math.min(MAX_PAGE_CHARS, Math.max(1, maxChars)) : MAX_PAGE_CHARS;
    return { ...page, content: page.content.slice(0, limit).replace(/[\uD800-\uDBFF]$/, ''), truncated: page.truncated || page.content.length > limit };
  };

  async function fetchDocument(state, options, signal, decode) {
    for (let hop = 0; ; hop++) {
      const { current } = state;
      state.verified = false;
      options.checkTarget?.(current);
      const addresses = await resolvePublic(current, signal, resolver);
      state.verified = true;
      let response;
      for (const address of addresses) {
        try {
          response = await abortable(() => request(current, address, signal, options), signal);
          break;
        } catch (error) {
          signal.throwIfAborted();
          if (address === addresses.at(-1)) throw error;
        }
      }
      try {
        if (![301, 302, 303, 307, 308].includes(response.statusCode)) return await decode(response, current);
        state.verified = false;
        if (hop >= 4 || !response.headers.location) throw new GatewayError(422, '网页重定向过多或缺少目标', 'url_not_accessible');
        let next;
        try { next = new URL(response.headers.location, current); }
        catch { throw new GatewayError(422, '网页服务器返回了无效的跳转地址', 'url_not_accessible'); }
        state.current = publicTarget(next.href, options);
      } finally { response.destroy(); }
    }
  }

  async function siteDocument(input, options, signal) {
    const state = { current: publicTarget(input, options), verified: false };
    return fetchDocument(state, options, signal, async (response, url) => {
      const status = response.statusCode;
      const mime = (response.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
      const encoding = options.gzipFile && ['application/gzip', 'application/x-gzip'].includes(mime) ? 'gzip' : 'identity';
      const text = status >= 200 && status < 300 && (!options.accepts || options.accepts.includes(mime))
        ? await abortable(() => readText(response, signal, encoding), signal) : null;
      return { url, status, mime, text };
    });
  }

  async function read(input, options = {}, signal = new AbortController().signal) {
    signal.throwIfAborted();
    const original = publicTarget(input, options);
    if (options.format !== undefined && !['markdown', 'text', 'html'].includes(options.format)) throw new GatewayError(400, 'format 只接受 markdown、text、html');
    if (options.useCache === false && options.cachedOnly) throw new GatewayError(400, '仅缓存模式不能要求重新抓取');
    const key = cacheKey(original, options);
    const hit = cache.get(key);
    if (options.useCache !== false && hit?.expires > Date.now()) return limitPage({ ...hit.page, cached: true }, options.maxChars);
    if (hit?.expires <= Date.now()) cache.delete(key);
    if (options.cachedOnly) throw new GatewayError(404, '本次仅允许读取缓存，该网页尚无正文缓存');
    const timeout = Number.isFinite(options.timeout) && options.timeout > 0
      ? Math.min(settings.pageTimeout, Math.max(1, Math.floor(options.timeout * 1000))) : settings.pageTimeout;
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(timeout)]);
    const state = { current: original, verified: false };
    let parsed;
    let provider = 'direct';
    let finalUrl;
    try {
      const page = await fetchDocument(state, options, deadline, async (response, current) => {
        if (response.statusCode === 401 || response.statusCode === 403) {
          state.verified = false;
          throw new GatewayError(422, '目标网页要求登录、授权或拒绝访问', 'url_not_accessible');
        }
        if (response.statusCode === 429) throw new GatewayError(429, '目标网页限制了访问频率');
        if (response.statusCode < 200 || response.statusCode >= 300) throw new GatewayError(422, '网页服务器返回 HTTP ' + response.statusCode, 'url_not_accessible');
        const mime = (response.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
        if (!PAGE_MIMES.includes(mime)) throw new GatewayError(415, '这个网页格式暂不支持正文提取');
        const result = parsePage(await abortable(() => readText(response, deadline), deadline), mime, current, options.format);
        if (!result.content) throw new GatewayError(422, '页面没有可提取的正文', 'url_not_accessible');
        return { result, url: current.href };
      });
      parsed = page.result;
      finalUrl = page.url;
    } catch (error) {
      const { current, verified } = state;
      signal.throwIfAborted();
      if (deadline.aborted) throw new GatewayError(504, '读取网页正文超时', 'url_not_accessible', 'fetch_timeout');
      if ([400, 403, 413, 415, 429].includes(error.status)) throw error;
      if (extract && settings.extractFallback && verified && options.useCache !== false && !current.search &&
        !options.allow?.length && !options.block?.length && (!options.format || options.format === 'markdown')) {
        // 只有直接抓取已验证地址，且调用者没有要求限制跳转或绕过缓存时，才委托配置的提取服务。
        try {
          options.observe?.({ event: 'fetch.fallback', operation: 'fetch', provider: 'direct', status_code: error.status });
          const result = await extract(current.href, deadline, options.owner, options.observe);
          if (result) {
            parsed = { title: result.title || current.hostname, content: result.content, format: result.format,
              links: [], truncated: result.truncated };
            provider = result.provider;
          }
        } catch (fallback) {
          signal.throwIfAborted();
          if (deadline.aborted) throw new GatewayError(504, '读取网页正文超时', 'url_not_accessible', 'fetch_timeout');
          if (fallback.status === 403) throw fallback;
        }
      }
      if (!parsed?.content) throw error instanceof GatewayError ? error : new GatewayError(502, '无法读取网页正文', 'url_not_accessible');
    }
    const page = limitPage({ truncated: false, ...parsed, url: original.href, final_url: finalUrl ?? null,
      provider, cached: false, retrieved_at: new Date().toISOString() }, MAX_PAGE_CHARS);
    if (settings.searchCacheMs) {
      cache.set(key, { page, expires: Date.now() + settings.searchCacheMs });
      if (cache.size > 256) cache.delete(cache.keys().next().value);
    }
    return limitPage(page, options.maxChars);
  }
  return { read, siteDocument };
}
