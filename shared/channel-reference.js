/** @type {Record<string, {name: string, example: string, note?: string, docs?: string, keyUrl?: string}>} */
export const CHANNEL_REFERENCE = {
  tavily: { name: 'Tavily', example: 'tvly-…', docs: 'https://docs.tavily.com/documentation/api-reference/endpoint/search', keyUrl: 'https://app.tavily.com/home' },
  brave: { name: 'Brave', example: '〈你的 Brave 搜索密钥〉', docs: 'https://api-dashboard.search.brave.com/documentation/guides/authentication', keyUrl: 'https://api-dashboard.search.brave.com/app/keys' },
  exa: { name: 'Exa', example: '〈你的 Exa API 密钥〉', docs: 'https://exa.ai/docs/reference/search', keyUrl: 'https://dashboard.exa.ai/api-keys' },
  searxng: {
    name: 'SearXNG', example: '〈实例访问令牌〉', note: '按实例要求填写令牌。免密钥实例只需在渠道设置里填写地址。',
    docs: 'https://docs.searxng.org/dev/search_api.html',
  },
  firecrawl: { name: 'Firecrawl', example: 'fc-…', docs: 'https://docs.firecrawl.dev/authentication', keyUrl: 'https://www.firecrawl.dev/app/api-keys' },
  linkup: { name: 'Linkup', example: '〈你的 Linkup API 密钥〉', docs: 'https://docs.linkup.so/pages/documentation/endpoints/search/reference', keyUrl: 'https://app.linkup.so' },
  parallel: {
    name: 'Parallel', example: '〈你的 Parallel API 密钥〉', note: '也可以在渠道设置里启用 Parallel 的免密钥搜索。',
    docs: 'https://docs.parallel.ai/search/search-quickstart', keyUrl: 'https://platform.parallel.ai',
  },
  serpsearch: { name: 'SerpSearch', example: 'gt_live_…', docs: 'https://serpsearch.com/docs', keyUrl: 'https://serpsearch.com/dashboard' },
  keenable: {
    name: 'Keenable', example: 'keen_…', note: '也可以在渠道设置里启用免密钥搜索。',
    docs: 'https://docs.keenable.ai/authentication', keyUrl: 'https://app.keenable.ai/console',
  },
  outcrawl: { name: 'Outcrawl', example: '〈你的 Outcrawl API 密钥〉', docs: 'https://outcrawl.ai/docs/account/api-keys', keyUrl: 'https://outcrawl.ai/console/keys' },
  tinyfish: { name: 'TinyFish', example: '〈你的 TinyFish API 密钥〉', docs: 'https://docs.tinyfish.ai/authentication', keyUrl: 'https://agent.tinyfish.ai/api-keys' },
  custom: { name: '自定义接口', example: '〈接口提供方的访问令牌〉', note: '按接口要求填写令牌，并在渠道设置里填写地址。免密钥接口只需配置地址。' },
};
