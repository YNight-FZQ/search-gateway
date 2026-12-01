import { randomInt } from 'node:crypto';
import { domainList, restrictDomains } from './pages.js';
import { GatewayError } from './settings.js';

export function cacheOnly(mode) {
  if (mode == null || mode === true || mode === 'live') return false;
  if ([false, 'disabled', 'cached', 'indexed'].includes(mode)) return true;
  throw new GatewayError(400, 'external_web_access 仅接受布尔值或 live、cached、indexed');
}

export function createCodexSearch(searchService, pages, maxCalls) {
  const refs = new Map();
  let turn = randomInt(10_000, 900_000_000);
  function remember(id, owner, value) {
    refs.set(id, { owner, ...value, expires: Date.now() + 1_800_000 });
    if (refs.size > 768) refs.delete(refs.keys().next().value);
  }
  function resolve(id, owner) {
    const ref = refs.get(id);
    return ref?.owner === owner && ref.expires > Date.now() ? ref : null;
  }
  return async function codexSearch(body, owner, signal, observe) {
    const commands = body.commands ?? {};
    const settings = body.settings ?? {};
    if (typeof commands !== 'object' || Array.isArray(commands) || typeof settings !== 'object' || Array.isArray(settings)) {
      throw new GatewayError(400, 'commands 和 settings 必须是 JSON 对象');
    }
    for (const field of ['image_query', 'screenshot', 'finance', 'weather', 'sports', 'time']) {
      if (commands[field] != null && (!Array.isArray(commands[field]) || commands[field].length)) {
        throw new GatewayError(400, '网关的 Codex 工具不提供 ' + field + ' 命令');
      }
    }
    if (settings.user_location != null || settings.image_settings != null) {
      throw new GatewayError(400, '网关的 Codex 工具不提供地区或图片搜索定制');
    }
    const allow = domainList(settings.filters?.allowed_domains);
    if (settings.filters?.allowed_domains != null && !allow.length) throw new GatewayError(400, '允许域名列表不能为空');
    const options = { owner, allow, block: domainList(settings.filters?.blocked_domains),
      cachedOnly: cacheOnly(settings.external_web_access), limit: { low: 3, medium: 5, high: 8 }[settings.search_context_size] ?? 5 };
    const operations = [];
    for (const kind of ['search_query', 'literature_search_query', 'open', 'click', 'find']) {
      if (Array.isArray(commands[kind])) operations.push(...commands[kind].slice(0, maxCalls + 1).map((entry) => ({ kind, entry })));
    }
    if (!operations.length && typeof body.query === 'string') operations.push({ kind: 'search_query', entry: { q: body.query } });
    if (!operations.length) throw new GatewayError(400, '此接口支持关键词搜索、打开网址、跟随链接和页内查找');
    const results = [];
    const chunks = [];
    for (const { kind, entry } of operations.slice(0, maxCalls)) {
      try {
        if (kind.endsWith('query')) {
          const allow = restrictDomains(options.allow, entry?.domains);
          const hitList = await searchService.search(entry?.q, { ...options, allow, recency: entry?.recency,
            observe: observe ? (provider, elapsed, status) => observe('搜索尝试', provider, elapsed, status) : undefined }, signal);
          const prefix = 'turn' + turn++ + 'search';
          const hits = hitList.results.map((hit, index) => {
            const id = prefix + index;
            remember(id, owner, { url: hit.url });
            return { ...hit, id, type: 'search_result' };
          });
          results.push(...hits);
          chunks.push('搜索词 ' + hitList.query + '\n' + (hits.map((hit) => '[' + hit.id + '] ' + hit.title + '\n' + hit.url + '\n' + hit.content).join('\n\n') || (options.cachedOnly ? '暂无匹配缓存。' : '暂无匹配来源。')));
          continue;
        }
        const ref = resolve(entry?.ref_id, owner);
        const url = kind === 'click' ? ref?.links?.find((link) => link.id === entry.id)?.url : ref?.url ?? entry?.ref_id;
        if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) throw new GatewayError(400, '该来源或页面链接编号无效或已过期');
        if (kind === 'find' && (typeof entry.pattern !== 'string' || !entry.pattern.trim() || entry.pattern.length > 400)) {
          throw new GatewayError(400, '页内查找文字须为 1 至 400 个字符');
        }
        const started = Date.now();
        let page;
        try {
          page = await pages.read(url, options, signal);
          observe?.('网页正文', page.provider, Date.now() - started, page.cached ? '缓存' : '成功');
        } catch (error) {
          observe?.('网页正文', null, Date.now() - started, error.status ?? '失败');
          throw error;
        }
        const id = 'turn' + turn++ + 'view0';
        remember(id, owner, { url: page.url, links: page.links });
        if (ref && kind !== 'click') remember(entry.ref_id, owner, { url: page.url, links: page.links });
        results.push({ id, type: 'page', title: page.title, url: page.final_url ?? page.url });
        const lines = page.content.split('\n');
        let position = Number.isInteger(entry.lineno) ? Math.max(0, entry.lineno - 5) : 0;
        if (kind === 'find') {
          const match = lines.findIndex((line) => line.toLowerCase().includes(entry.pattern.toLowerCase()));
          if (match < 0) { chunks.push('[' + id + '] ' + page.url + '\n正文中没有找到指定文字。'); continue; }
          position = Math.max(0, match - 4);
        }
        const bodyText = lines.slice(position, position + 45).map((line, index) => 'L' + (position + index) + ': ' + line).join('\n');
        const linkText = page.links.slice(0, 40).map((link) => '[' + link.id + '] ' + (link.title || link.url) + ' ' + link.url).join('\n');
        chunks.push('[' + id + '] ' + page.title + '\n' + (page.final_url ?? page.url) + '\n' + bodyText.slice(0, 8000) + (linkText ? '\n页面链接\n' + linkText : ''));
      } catch (error) {
        signal.throwIfAborted();
        chunks.push(error instanceof GatewayError ? error.message : '无法完成网页操作');
      }
    }
    if (operations.length > maxCalls) chunks.push('其余命令超出本次调用上限。');
    const chars = { short: 4000, medium: 10_000, long: 20_000 }[commands.response_length] ?? 10_000;
    return { output: chunks.join('\n\n').slice(0, Math.min(chars, Number(body.max_output_tokens) > 0 ? body.max_output_tokens * 2 : chars)), results };
  };
}
