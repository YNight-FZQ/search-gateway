import { DOMParser, parseHTML } from 'linkedom';
import robotsParser from 'robots-parser';
import { HTML_MIMES, MAX_PAGE_CHARS, PAGE_MIMES, PAGE_USER_AGENT, parsePage, publicTarget } from './pages.js';
import { GatewayError } from '../config/settings.js';

const ROBOTS_AGENT = PAGE_USER_AGENT.split('/')[0];
const SITEMAP_TYPES = ['application/xml', 'text/xml', 'text/plain', 'application/gzip', 'application/x-gzip', ''];
const MAX_SITEMAPS = 4;

function tag(element) {
  return element.localName.split(':').at(-1).toLowerCase();
}

function* sitemapLocations(text) {
  if (!text) return;
  const root = new DOMParser().parseFromString(text, 'text/xml').documentElement;
  const nested = root && tag(root) === 'sitemapindex';
  if (!nested && (!root || tag(root) !== 'urlset')) return;
  for (const item of root.children) {
    if (tag(item) !== (nested ? 'sitemap' : 'url')) continue;
    const location = Array.from(item.children).find((child) => tag(child) === 'loc')?.textContent.trim();
    if (location) yield { location, nested };
  }
}

export function createSiteService(settings, siteDocument) {
  async function traverse(args, signal, mapOnly) {
    const root = publicTarget(args.url);
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(settings.pageTimeout)]);
    const maxPages = args.max_pages ?? settings.maxSearchCalls;
    const maxDepth = args.max_depth ?? 2;
    const maxUrls = args.max_urls ?? 100;
    const maxChars = Math.min(args.char_limit ?? 4000, MAX_PAGE_CHARS);

    function checkOrigin(url) {
      if (url.origin !== root.origin) throw new GatewayError(403, '站点工具只访问起始网址的同源页面');
    }

    const robotsUrl = new URL('/robots.txt', root);
    let robotsFile;
    try {
      robotsFile = await siteDocument(robotsUrl.href, { checkTarget: checkOrigin, accept: 'text/plain' }, deadline);
    } catch (error) {
      signal.throwIfAborted();
      if (deadline.aborted) throw new GatewayError(504, '读取站点 robots.txt 超时');
      throw error instanceof GatewayError ? error : new GatewayError(502, '无法读取站点 robots.txt');
    }
    if ([401, 403].includes(robotsFile.status)) throw new GatewayError(403, '站点拒绝读取 robots.txt');
    if (robotsFile.status === 429) throw new GatewayError(429, '目标站点限制了访问频率');
    if (robotsFile.status >= 500) throw new GatewayError(502, '站点 robots.txt 暂不可访问');
    const robots = robotsParser(robotsUrl.href, robotsFile.text ?? '');
    function checkTarget(url) {
      checkOrigin(url);
      if (robots.isAllowed(url.href, ROBOTS_AGENT) === false) throw new GatewayError(403, '站点 robots.txt 禁止抓取该路径');
    }
    checkTarget(root);

    function eligible(value, base) {
      let target;
      try { target = publicTarget(new URL(value, base).href); checkTarget(target); }
      catch { return null; }
      return target;
    }

    const urls = new Set([root.href]);
    const queued = new Set([root.href]);
    const visited = new Set();
    const queue = [{ url: root, depth: 0 }];
    const results = [];
    const errors = [];
    let pagesVisited = 0;
    let succeeded = false;
    let truncated = false;
    let stop = false;

    function mapUrl(target) {
      if (urls.has(target.href)) return;
      if (urls.size >= maxUrls) { truncated = true; return; }
      urls.add(target.href);
    }

    if (mapOnly) {
      const sitemaps = new Map();
      function addSitemap(location, base) {
        const target = eligible(location, base);
        if (!target || sitemaps.has(target.href)) return;
        if (sitemaps.size >= MAX_SITEMAPS) { truncated = true; return; }
        sitemaps.set(target.href, target);
      }
      for (const location of robots.getSitemaps()) addSitemap(location, root);
      addSitemap('/sitemap.xml', root);
      for (const sitemap of sitemaps.values()) {
        if (deadline.aborted || truncated && urls.size >= maxUrls) break;
        try {
          const { text, url, status } = await siteDocument(sitemap.href, { checkTarget, accepts: SITEMAP_TYPES,
            accept: 'application/xml,text/xml,text/plain,application/gzip', gzipFile: true }, deadline);
          if (status === 429) { stop = true; break; }
          for (const { location, nested } of sitemapLocations(text)) {
            if (nested) { addSitemap(location, url); continue; }
            const target = eligible(location, url);
            if (!target) continue;
            succeeded = true;
            mapUrl(target);
            if (truncated && urls.size >= maxUrls) break;
          }
        } catch { signal.throwIfAborted(); }
      }
    }

    while (queue.length && !deadline.aborted && !stop && !(mapOnly && truncated && urls.size >= maxUrls)) {
      const { url, depth } = queue.shift();
      if (visited.has(url.href)) continue;
      visited.add(url.href);
      pagesVisited++;
      try {
        const page = await siteDocument(url.href, { checkTarget, accepts: PAGE_MIMES }, deadline);
        if (page.status === 429) throw new GatewayError(429, '目标站点限制了访问频率');
        if (page.status < 200 || page.status >= 300) throw new GatewayError(422, '网页服务器返回 HTTP ' + page.status);
        if (page.text === null) throw new GatewayError(415, '这个网页格式暂不支持正文提取');
        if (page.url.href !== url.href && visited.has(page.url.href)) continue;
        visited.add(page.url.href);
        const document = HTML_MIMES.includes(page.mime) ? parseHTML(page.text).document : null;
        if (mapOnly) { mapUrl(page.url); succeeded = true; }
        for (const anchor of document?.querySelectorAll('a[href]') ?? []) {
          const target = eligible(anchor.getAttribute('href'), page.url);
          if (!target) continue;
          if (mapOnly) mapUrl(target);
          if (queued.has(target.href) || visited.has(target.href)) continue;
          if (depth >= maxDepth || queued.size >= maxPages) { truncated = true; continue; }
          queued.add(target.href);
          queue.push({ url: target, depth: depth + 1 });
        }
        if (mapOnly) continue;
        const { title, content, format } = parsePage(page.text, page.mime, page.url, args.format, document);
        if (!content) throw new GatewayError(422, '页面没有可提取的正文');
        results.push({ url: url.href, final_url: page.url.href, depth, title, format,
          content: content.slice(0, maxChars).replace(/[\uD800-\uDBFF]$/, ''), truncated: content.length > maxChars });
        succeeded = true;
      } catch (error) {
        signal.throwIfAborted();
        if (deadline.aborted) break;
        const status = error instanceof GatewayError ? error.status : 502;
        errors.push({ url: url.href, status, error: error instanceof GatewayError ? error.message : '无法读取网页' });
        if (status === 429) stop = true;
      }
    }

    signal.throwIfAborted();
    if (!succeeded) {
      if (deadline.aborted) throw new GatewayError(504, '站点访问超时');
      if (stop) throw new GatewayError(429, '目标站点限制了访问频率');
      throw new GatewayError(errors[0]?.status ?? 422, errors[0]?.error ?? '没有找到可用的站内页面');
    }
    return { url: root.href, pages_visited: pagesVisited, truncated: truncated || stop || deadline.aborted, errors,
      ...(mapOnly ? { urls: [...urls] } : { results }) };
  }

  return {
    crawl: (args, signal) => traverse(args, signal, false),
    map: (args, signal) => traverse(args, signal, true),
  };
}
