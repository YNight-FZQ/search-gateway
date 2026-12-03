import { toNodeHandler } from '@modelcontextprotocol/node';
import { createMcpHandler, McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import packageInfo from '../../../../package.json' with { type: 'json' };
import { directResult } from '../web-tools/direct.js';
import { errorFields } from '../observability/logger.js';
import { MAX_PAGE_CHARS } from '../web-tools/pages.js';
import { GatewayError } from '../config/settings.js';

export const MCP_PATH = '/v1/mcp';
const MCP_BODY_LIMIT = 1024 * 1024;
const DOMAIN_LIST = z.array(z.string().trim().min(1).max(253)).max(100);
const DOMAIN_FILTERS = {
  allowed_domains: DOMAIN_LIST.min(1).optional().describe('只访问列出的域名及其子域名'),
  blocked_domains: DOMAIN_LIST.optional().describe('排除列出的域名及其子域名'),
};
const TOOL_ANNOTATIONS = { readOnlyHint: true, openWorldHint: true };
const WEB_URL = z.url().max(4096);
const PAGE_FORMAT = z.enum(['markdown', 'text', 'html']).optional().describe('正文格式，默认 Markdown');

export async function serveMcp(req, res, { allowedOrigins, owner, signal: requestSignal, searchService, pages, sites, usage,
  maxCalls, showQuotas, limit, observe }) {
  res.setHeader('Cache-Control', 'no-store');
  const origin = req.headers.origin;
  if (origin !== undefined) {
    if (!allowedOrigins.has(origin)) throw new GatewayError(403, 'MCP 请求来源未获允许', undefined, 'mcp_origin_forbidden');
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Origin', origin);
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Methods': 'POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Authorization, Content-Type, MCP-Protocol-Version, MCP-Method, MCP-Name',
      });
      return res.end();
    }
  }
  if (!owner) {
    res.setHeader('WWW-Authenticate', 'Bearer realm="search-gateway"');
    throw new GatewayError(401, '网关密钥缺失或不在允许列表中', undefined, 'gateway_auth_required');
  }

  const run = (tool, operation) => async (args, { mcpReq }) => {
    const signal = AbortSignal.any([requestSignal, mcpReq.signal]);
    const started = Date.now();
    try {
      signal.throwIfAborted();
      limit(owner);
      const result = await operation(args, signal);
      observe({ event: 'mcp.tool', operation: tool, provider: result.provider,
        duration_ms: Date.now() - started, outcome: result.cached ? 'cache_hit' : 'success' });
      return { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result };
    } catch (error) {
      const cause = signal.aborted ? signal.reason : error;
      if (signal.aborted && !(cause instanceof GatewayError)) signal.throwIfAborted();
      const status = cause instanceof GatewayError ? cause.status : 502;
      const message = cause instanceof GatewayError ? cause.message : '网页工具调用失败';
      observe({ event: 'mcp.tool', operation: tool, duration_ms: Date.now() - started,
        outcome: 'error', status_code: status, ...errorFields(cause, 'mcp_tool_failed') });
      return { isError: true, content: [{ type: 'text', text: message }], structuredContent: { status, error: message } };
    }
  };
  const direct = (path) => (args, signal) => directResult(path, args, { searchService, pages, owner, signal, maxCalls });
  const siteFields = {
    url: WEB_URL.describe('公开站点的起始网址'),
    max_pages: z.number().int().min(1).max(maxCalls).optional().describe('最多访问的网页数，当前上限为 ' + maxCalls),
    max_depth: z.number().int().min(0).max(5).optional().describe('沿站内链接访问的最大深度，起始页为 0，默认 2'),
  };

  const handler = createMcpHandler(() => {
    const server = new McpServer({ name: packageInfo.name, version: packageInfo.version });
    server.registerTool('web_search', {
      description: '联网搜索，返回网页标题、链接、摘要和可用的发布日期。',
      annotations: TOOL_ANNOTATIONS,
      inputSchema: z.object({
        query: z.string().trim().min(1).max(400).describe('搜索关键词'),
        max_results: z.number().int().min(1).max(12).optional().describe('最多返回多少条结果，默认 5 条'),
        topic: z.enum(['general', 'news']).optional().describe('普通网页或新闻'),
        recency: z.number().int().min(1).max(3650).optional().describe('渠道支持时，限制结果在最近多少天内'),
        ...DOMAIN_FILTERS,
      }),
    }, run('web_search', direct('/v1/search')));
    server.registerTool('web_fetch', {
      description: '打开一个或多个公开网址并提取正文。url 和 urls 任选一项。',
      annotations: TOOL_ANNOTATIONS,
      inputSchema: z.object({
        url: WEB_URL.optional().describe('要打开的单个公开 HTTP 或 HTTPS 网址'),
        urls: z.array(WEB_URL).min(1).max(maxCalls).optional().describe('要批量打开的网址列表'),
        format: PAGE_FORMAT,
        char_limit: z.number().int().positive().optional().describe('返回的正文字符数上限'),
        ...DOMAIN_FILTERS,
      }).refine(({ url, urls }) => Boolean(url) !== Boolean(urls), '请提供 url 或 urls 中的一项')
        .meta({ oneOf: [{ required: ['url'] }, { required: ['urls'] }] }),
    }, run('web_fetch', direct('/v1/fetch')));
    server.registerTool('web_crawl', {
      description: '沿公开站点的同源链接读取多页正文，按站点规则、页数和深度限制抓取。',
      annotations: TOOL_ANNOTATIONS,
      inputSchema: z.object({ ...siteFields, format: PAGE_FORMAT,
        char_limit: z.number().int().min(1).max(MAX_PAGE_CHARS).optional().describe('每页正文字符数上限，默认 4000') }),
    }, run('web_crawl', (args, signal) => usage.track(owner, 'web_crawl', () => sites.crawl(args, signal))));
    server.registerTool('web_map', {
      description: '从公开站点地图和同源链接发现网址，返回网址列表。',
      annotations: TOOL_ANNOTATIONS,
      inputSchema: z.object({ ...siteFields,
        max_urls: z.number().int().min(1).max(100).optional().describe('最多返回的网址数量，默认 100') }),
    }, run('web_map', (args, signal) => usage.track(owner, 'web_map', () => sites.map(args, signal))));
    server.registerTool('web_usage', {
      description: '查看当前网关密钥的工具用量和各渠道请求次数。管理员可查看渠道提供的额度信息。',
      annotations: TOOL_ANNOTATIONS,
      inputSchema: z.object({}),
    }, run('web_usage', (_args, signal) => usage.read(owner, showQuotas, signal)));
    return server;
  }, { maxRequestBodySize: MCP_BODY_LIMIT });

  try {
    await toNodeHandler(handler, { maxRequestBodySize: MCP_BODY_LIMIT })(req, res);
  } finally {
    await handler.close();
  }
}
