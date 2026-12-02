export const CHANNEL_REFERENCE = {
  tavily: { name: 'Tavily', example: 'tvly-…', docs: 'https://docs.tavily.com/documentation/api-reference/endpoint/search' },
  brave: { name: 'Brave', example: '〈你的 Brave 搜索密钥〉', docs: 'https://api-dashboard.search.brave.com/documentation/guides/authentication' },
  exa: { name: 'Exa', example: '〈你的 Exa API 密钥〉', docs: 'https://exa.ai/docs/reference/search' },
  searxng: {
    name: 'SearXNG', example: '〈实例访问令牌〉', note: '按实例要求填写令牌。免密钥实例只需在渠道设置里填写地址。',
    docs: 'https://docs.searxng.org/dev/search_api.html',
  },
  firecrawl: { name: 'Firecrawl', example: 'fc-…', docs: 'https://docs.firecrawl.dev/authentication' },
  linkup: { name: 'Linkup', example: '〈你的 Linkup API 密钥〉', docs: 'https://docs.linkup.so/pages/documentation/endpoints/search/reference' },
  parallel: { name: 'Parallel', example: '〈你的 Parallel API 密钥〉', docs: 'https://docs.parallel.ai/search/search-quickstart' },
  serpsearch: { name: 'SerpSearch', example: 'gt_live_…', docs: 'https://serpsearch.com/docs' },
  keenable: {
    name: 'Keenable', example: 'keen_…', note: '也可以在渠道设置里启用免密钥搜索。',
    docs: 'https://docs.keenable.ai/authentication',
  },
  outcrawl: { name: 'Outcrawl', example: '〈你的 Outcrawl API 密钥〉', docs: 'https://outcrawl.ai/docs/account/api-keys' },
  tinyfish: { name: 'TinyFish', example: '〈你的 TinyFish API 密钥〉', docs: 'https://docs.tinyfish.ai/authentication' },
  custom: { name: '自定义接口', example: '〈接口提供方的访问令牌〉', note: '按接口要求填写令牌，并在渠道设置里填写地址。免密钥接口只需配置地址。' },
};
