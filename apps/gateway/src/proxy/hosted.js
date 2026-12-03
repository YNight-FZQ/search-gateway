import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto';
import { domainList, publicTarget } from '../web-tools/pages.js';
import { GatewayError } from '../config/settings.js';

const key = randomBytes(32);
const webNames = new Set(['web_search', 'web_fetch']);
const messagesTypes = /^web_(?:search_(?:20250305|20260209|20260318)|fetch_(?:20250910|20260209|20260309|20260318))$/;

export function hostedKind(tool) {
  if (/^web_search(?:_preview)?(?:_\d{8}|_\d{4}_\d{2}_\d{2})?$/.test(tool?.type) ||
    (tool?.type === 'builtin_function' && tool.function?.name === '$web_search')) return 'search';
  if (/^web_fetch(?:_\d{8})?$/.test(tool?.type)) return 'fetch';
}

function invalid(field) {
  throw new GatewayError(400, '网关无法遵守托管工具选项 ' + field);
}

export function messagesToolOptions(tool, original) {
  const kind = hostedKind(tool);
  if (!messagesTypes.test(tool.type) || tool.name !== 'web_' + kind) invalid('type/name');
  if (tool.max_uses != null && (!Number.isInteger(tool.max_uses) || tool.max_uses < 1)) invalid('max_uses');
  if (tool.allowed_domains != null && tool.blocked_domains != null) invalid('allowed_domains 与 blocked_domains 同时设置');
  if (Array.isArray(tool.allowed_domains) && !tool.allowed_domains.length) invalid('空的 allowed_domains');
  domainList(tool.allowed_domains);
  domainList(tool.blocked_domains);
  if (tool.allowed_callers != null &&
    (!Array.isArray(tool.allowed_callers) || tool.allowed_callers.length !== 1 || tool.allowed_callers[0] !== 'direct')) invalid('allowed_callers');
  if (tool.defer_loading === true) invalid('defer_loading');
  if (tool.response_inclusion != null && tool.response_inclusion !== 'full') invalid('response_inclusion');
  if (kind === 'search') {
    if (tool.user_location != null) invalid('user_location');
    return;
  }
  if (tool.use_cache != null && (typeof tool.use_cache !== 'boolean' || !['web_fetch_20260309', 'web_fetch_20260318'].includes(tool.type))) invalid('use_cache');
  if (tool.max_content_tokens != null && (!Number.isInteger(tool.max_content_tokens) || tool.max_content_tokens < 1)) invalid('max_content_tokens');
  if (tool.citations != null &&
    (typeof tool.citations?.enabled !== 'boolean' || Object.keys(tool.citations).some((name) => name !== 'enabled'))) invalid('citations');
  if (tool.url_sources == null) return;
  const sources = tool.url_sources;
  if (typeof sources !== 'object' || Array.isArray(sources) ||
    Object.keys(sources).some((name) => !['user_input', 'client_tool_results', 'server_tool_results'].includes(name))) invalid('url_sources');
  for (const [source, filter] of Object.entries(sources)) {
    const field = 'url_sources.' + source;
    if (['all', 'none'].includes(filter?.type) && !Object.hasOwn(filter, 'tools')) continue;
    if (source === 'user_input' || !['only', 'except'].includes(filter?.type) ||
      !Array.isArray(filter.tools) || !filter.tools.length) invalid(field);
    for (const ref of filter.tools) {
      if (ref?.type !== 'tool_reference' || !original.some((entry) => entry?.name === ref.name &&
        (source === 'server_tool_results' ? messagesTypes.test(entry.type) : Boolean(entry.input_schema && !hostedKind(entry))))) invalid(field);
    }
  }
}

export function canonicalUrl(value) {
  try { return publicTarget(value).href; } catch { return null; }
}

function collectTextUrls(value, urls) {
  if (typeof value !== 'string') return;
  for (const match of value.matchAll(/https?:\/\/[^\s<>"'\x60\u3000-\u303f\uff00-\uffef]+/giu)) {
    for (const candidate of [match[0], match[0].replace(/[).,;!?\]]+$/, '')]) {
      const url = canonicalUrl(candidate);
      if (url) urls.add(url);
    }
  }
}

function addUrl(value, urls) {
  const url = canonicalUrl(value);
  if (url) urls.add(url);
}

function textBlocks(value) {
  if (typeof value === 'string') return [value];
  if (!Array.isArray(value)) return [];
  return value.flatMap((block) => {
    if (block?.type === 'text') return [block.text];
    if (block?.type === 'document' && block.source?.type === 'text') return [block.source.data];
    return [];
  });
}

function sourceMatches(filter, name) {
  if (!filter || filter.type === 'all') return true;
  if (filter.type === 'none') return false;
  const named = filter.tools.some((tool) => tool.name === name);
  return filter.type === 'only' ? named : !named;
}

function sameHttpTurn(message) {
  return message?.role === 'user' && (!Array.isArray(message.content) ||
    message.content.some((block) => block?.type !== 'tool_result'));
}

export function messagesContext(history, system) {
  const messages = Array.isArray(history) ? history : [];
  const user = new Set();
  const client = new Map();
  const server = new Map();
  const used = new Map();
  const ids = new Map();
  const serverIds = new Map();
  const systemAndUser = [...textBlocks(system)];
  const lastUser = messages.findLastIndex(sameHttpTurn);
  const inBucket = (map, name) => {
    if (!map.has(name)) map.set(name, new Set());
    return map.get(name);
  };
  for (const [index, msg] of messages.entries()) {
    if (msg?.role === 'user') {
      const inputs = textBlocks(msg.content);
      for (const input of inputs) collectTextUrls(input, user);
      systemAndUser.push(...inputs);
      for (const part of Array.isArray(msg.content) ? msg.content : []) {
        if (part?.type !== 'tool_result' || !ids.has(part.tool_use_id)) continue;
        const bucket = inBucket(client, ids.get(part.tool_use_id));
        for (const input of textBlocks(part.content)) collectTextUrls(input, bucket);
      }
      continue;
    }
    if (msg?.role !== 'assistant' || !Array.isArray(msg.content)) continue;
    for (const part of msg.content) {
      if (part?.type === 'tool_use') ids.set(part.id, part.name);
      if (part?.type === 'server_tool_use' && webNames.has(part.name) && !serverIds.has(part.id)) {
        serverIds.set(part.id, part.name);
        const result = msg.content.find((block) => block?.type === part.name + '_tool_result' && block.tool_use_id === part.id);
        if (index > lastUser && result && result.content?.error_code !== 'max_uses_exceeded') {
          used.set(part.name, (used.get(part.name) ?? 0) + 1);
        }
      }
      if (part?.type === 'web_search_tool_result' && serverIds.get(part.tool_use_id) === 'web_search' && Array.isArray(part.content)) {
        const bucket = inBucket(server, 'web_search');
        for (const hit of part.content) if (hit?.type === 'web_search_result') addUrl(hit.url, bucket);
      }
      if (part?.type === 'web_fetch_tool_result' && serverIds.get(part.tool_use_id) === 'web_fetch' && part.content?.type === 'web_fetch_result') {
        const bucket = inBucket(server, 'web_fetch');
        addUrl(part.content.url, bucket);
        if (part.content.content?.source?.type === 'text') collectTextUrls(part.content.content.source.data, bucket);
      }
    }
  }
  function allowFetch(value, filters) {
    if (typeof value !== 'string') throw new GatewayError(400, '抓取须提供 HTTP 或 HTTPS 网址', 'invalid_tool_input');
    if (value.length > 250) throw new GatewayError(400, '托管抓取网址最长为 250 个字符', 'url_too_long');
    const url = publicTarget(value).href;
    const includes = (map, filter) => [...map].some(([name, set]) => sourceMatches(filter, name) && set.has(url));
    if (!(user.has(url) && sourceMatches(filters?.user_input) ||
      includes(client, filters?.client_tool_results) || includes(server, filters?.server_tool_results))) {
      throw new GatewayError(400, '网址未出现在允许的对话来源中', 'url_not_in_prior_context');
    }
    if (!user.has(url)) {
      for (const [name, credential] of new URL(url).searchParams) {
        if (/^(?:access[_-]?token|token|key|api[_-]?key|auth(?:orization)?|secret|password|signature|sig|x-amz-signature)$/i.test(name) &&
          credential && !systemAndUser.some((text) => typeof text === 'string' && text.includes(credential))) {
          throw new GatewayError(403, '网址包含未由用户或系统提供的访问凭证', 'url_not_allowed');
        }
      }
    }
  }
  function remember(record, spec) {
    const name = spec.native ? 'web_' + spec.kind : spec.declaration?.name;
    if (!name) return;
    const bucket = inBucket(spec.native ? server : client, name);
    for (const hit of record.results ?? []) addUrl(hit.url, bucket);
    if (spec.kind === 'fetch') {
      addUrl(record.url, bucket);
      addUrl(record.final_url, bucket);
      collectTextUrls(record.content, bucket);
      for (const link of record.links ?? []) addUrl(link.url, bucket);
    }
  }
  return { used, allowFetch, remember };
}

function opaque(text, owner) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(owner));
  return Buffer.concat([iv, cipher.update(text, 'utf8'), cipher.final(), cipher.getAuthTag()]).toString('base64url');
}

function decoded(value, owner) {
  if (typeof value !== 'string' || value.length > 12_000) return undefined;
  try {
    const bytes = Buffer.from(value, 'base64url');
    const cipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12));
    cipher.setAAD(Buffer.from(owner));
    cipher.setAuthTag(bytes.subarray(-16));
    return Buffer.concat([cipher.update(bytes.subarray(12, -16)), cipher.final()]).toString('utf8');
  } catch { return undefined; }
}

export function messagesHistory(history, owner) {
  if (!Array.isArray(history)) return history;
  let documentOffset = 0;
  return history.map((msg) => msg?.role !== 'assistant' || !Array.isArray(msg.content) ? msg : {
    ...msg, content: msg.content.flatMap((block) => {
      if (block?.type === 'server_tool_use' && webNames.has(block.name)) return [];
      if (block?.type === 'web_search_tool_result') {
        const hits = Array.isArray(block.content) ? block.content.map((hit) => ({
          title: hit?.title, url: hit?.url, 摘要: decoded(hit?.encrypted_content, owner),
        })) : block.content;
        return [{ type: 'text', text: '先前的搜索来源\n' + JSON.stringify(hits) }];
      }
      if (block?.type === 'web_fetch_tool_result') {
        if (block.content?.type === 'web_fetch_result') documentOffset++;
        return [{ type: 'text', text: '先前取得的网页资料\n' + JSON.stringify(block.content) }];
      }
      if (block?.type === 'text' && Array.isArray(block.citations)) {
        return [{ ...block, citations: block.citations.filter((citation) =>
          citation.type !== 'web_search_result_location' && !(documentOffset && citation.type === 'char_location')) }];
      }
      return [block];
    }),
  });
}

export function nativeBlocks(record, owner) {
  const id = 'srvtoolu_' + randomUUID().replaceAll('-', '');
  const search = record.kind === 'search';
  const name = 'web_' + record.kind;
  const action = { type: 'server_tool_use', id, name, input: search ? { query: record.query } : { url: record.url } };
  let content;
  if (record.error) content = { type: name + '_tool_result_error', error_code: record.errorCode };
  else if (search) content = record.results.map((hit) => ({ type: 'web_search_result', title: hit.title, url: hit.url, page_age: hit.date ?? null, encrypted_content: opaque(hit.content, owner) }));
  else content = { type: 'web_fetch_result', url: record.final_url ?? record.url, retrieved_at: record.retrieved_at,
    content: { type: 'document', title: record.title, source: { type: 'text', media_type: 'text/plain', data: record.content },
      ...(record.citePage ? { citations: { enabled: true } } : {}) } };
  return [action, { type: name + '_tool_result', tool_use_id: id, content }];
}

export function messagesCitations(text, events, owner, documentOffset) {
  if (typeof text !== 'string') return [];
  const citations = [];
  const urls = new Set();
  const citedSearch = new Set();
  collectTextUrls(text, urls);
  for (const record of events) {
    if (!record.native || record.error) continue;
    if (record.kind === 'search') {
      for (const hit of record.results) {
        if (!urls.has(hit.url) || citedSearch.has(hit.url) || !hit.content) continue;
        citedSearch.add(hit.url);
        citations.push({ type: 'web_search_result_location', url: hit.url, title: hit.title,
          encrypted_index: opaque(hit.url, owner), cited_text: Array.from(hit.content).slice(0, 150).join('') });
      }
      continue;
    }
    const index = documentOffset++;
    if (!record.citePage || !(urls.has(record.url) || urls.has(record.final_url))) continue;
    for (const [, quote] of text.matchAll(/[“「『"]([^”」』"\n]{8,250})[”」』"]/g)) {
      const start = record.content.indexOf(quote);
      if (start < 0) continue;
      const startChar = Array.from(record.content.slice(0, start)).length;
      citations.push({ type: 'char_location', document_index: index, document_title: record.title,
        start_char_index: startChar, end_char_index: startChar + Array.from(quote).length, cited_text: quote });
      break;
    }
  }
  return citations;
}
