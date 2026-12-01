# New API 搜索与网页正文网关

网关部署在 New API 前面，为模型对话提供联网搜索和网页正文抓取，也支持通过 HTTP（超文本传输协议）接口直接调用。可配置 12 个搜索渠道，每个渠道都支持多枚密钥。 [设计说明](./DESIGN.md)

下载 ZIP 后，在解压目录中按使用说明配置同机部署和客户端接入。[GitHub 版本下载](https://github.com/YNight-FZQ/search-gateway/releases/latest) · [使用说明](./使用说明.md)

## 同机部署

1. 进入本目录，复制 `.env.example` 为 `.env`。填入网关容器可以访问的 New API 内网地址、`GATEWAY_API_KEYS` 和至少一个搜索渠道。 [搜索渠道和密钥配置](#搜索渠道与多密钥)
2. 启动网关。默认监听宿主机 `127.0.0.1:8080`，对外可沿用已有 HTTPS 反向代理。

```sh
cp .env.example .env
chmod 600 .env
docker compose config --quiet
docker compose up -d --build
curl -fsS http://127.0.0.1:8080/healthz
```

`NEW_API_BASE_URL` 默认走 `http://host.docker.internal:3000`。若 New API 在另一个容器中，两个服务应接入同一个 Docker 网络，地址填写例如 `http://new-api:3000`。Docker 桥接模式下，宿主机只绑定 `127.0.0.1` 的 New API 端口无法通过宿主机网关地址访问。两种拓扑都要避免把 `NEW_API_BASE_URL` 填为已指向搜索网关的公网域名。

将需要网关处理的 `/v1/` 和 `/coding/v1/` 交给网关，将站点其余路径交给原 New API。下面的 Nginx 示例用于 HTTP 模型、搜索和阅读。

```nginx
location ~ ^/(v1/|coding/v1/) {
    proxy_pass http://127.0.0.1:8080;
    proxy_http_version 1.1;
    proxy_buffering off;
    proxy_read_timeout 900s;
    client_max_body_size 32m;
}

location / {
    proxy_pass http://127.0.0.1:3000;
}
```

也可以直接用 Node.js 22 或更新版本运行。`.env` 中的上游地址此时可直接使用当前进程能访问的本机地址。

```sh
npm ci
npm test
node --env-file=.env src/main.js
```

### 配置项

| 环境变量 | 默认值与行为 |
| --- | --- |
| `NEW_API_BASE_URL` | 必填。填写可达的 New API 基础地址，末尾 `/v1` 可省略。 |
| `GATEWAY_API_KEYS` | 必填。填写允许访问网关的完整密钥，多个用英文逗号分隔，例如 `sk-user-a,sk-user-b`。 |
| 搜索渠道环境变量 | 按需启用，渠道密钥留在服务端。见下节。 |
| `SEARCH_ORDER` | 按顺序使用配置了凭证或地址的渠道。填写部分渠道时，只尝试所列渠道。 |
| `SEARCH_AUTO` | `intent` 按明显的网页意图补工具。`always` 主动提供。`off` 仅处理已被客户端声明的可识别工具。每种模式都会遵守 HTTP 工具选择和可识别的禁网要求。 |
| `UPSTREAM_STREAM` | `auto` 跟随客户端，上游明确要求流式时从普通请求切换。`always` 可用于仅支持流式的 New API 模型渠道。 |
| `UPSTREAM_TIMEOUT_MS`、`SEARCH_TIMEOUT_MS`、`FETCH_TIMEOUT_MS` | 默认分别为 120 秒、6.5 秒每渠道、12 秒每页。网页期限涵盖解析域名、连接、跳转和读正文。 |
| `FETCH_PROVIDER_FALLBACK` | 默认 `off`。设置 `on` 后，符合条件的直接抓取失败可以尝试已启用的 Tavily Extract 或 Exa Contents。 |
| `SEARCH_CACHE_SECONDS`、`MAX_SEARCH_CALLS`、`DIRECT_REQUESTS_PER_MINUTE` | 默认缓存 300 秒，每个模型或批量请求最多 6 次网页操作，每枚网关密钥每分钟最多 60 次独立请求。 |
| `MAX_BODY_MB`、`ACCESS_LOG` | 默认 32 MiB（兆字节）。日志记录请求编号、动作、渠道、状态和耗时。`ACCESS_LOG=off` 可关闭访问日志。 |

网关按 `GATEWAY_API_KEYS` 在本地校验请求。使用完整密钥，保留实际的 `sk-` 前缀。常规模型请求、独立工具接口及 WebSocket 握手都需要匹配，缺少或未配置在列表中的密钥返回 `401`。`GET /healthz` 和浏览器跨域预检可直接访问。

同时使用模型和网页工具时，把用户已有的 New API 令牌写入列表。模型请求转发原密钥，由 New API 校验和计量。仅调用独立搜索或抓取时，可以配置单独的网关密钥，运行工具无需调用 New API 的模型列表接口。搜索和提取消耗渠道额度，缓存、独立接口限流和 Codex 出处编号按网关密钥隔离。

从旧版升级时先在 `.env` 填入 `GATEWAY_API_KEYS`。新增或移除密钥后，Docker 部署运行 `docker compose up -d --force-recreate search-gateway` 重新加载配置，直接运行 Node.js 时重启进程。网关列表决定独立工具的访问权限。

## 搜索渠道与多密钥

在服务器 `.env` 中给每个渠道填写一枚或多枚密钥，使用英文逗号分隔。原有单数变量，例如 `TAVILY_API_KEY` 和 `SEARXNG_TOKEN`，也会读取并去重。两个变量同时配置时合并使用。

```dotenv
TAVILY_API_KEYS=你的密钥一,你的密钥二
BRAVE_SEARCH_API_KEYS=你的另一组密钥一,你的另一组密钥二
```

| 渠道标识 | 密钥变量 | 其他配置 |
| --- | --- | --- |
| `tavily` | `TAVILY_API_KEYS` | [Tavily Search](https://docs.tavily.com/documentation/api-reference/endpoint/search) |
| `brave` | `BRAVE_SEARCH_API_KEYS` | [Brave Search](https://api-dashboard.search.brave.com/app/documentation/web-search/get-started) |
| `exa` | `EXA_API_KEYS` | [Exa Search](https://exa.ai/docs/reference/search) |
| `searxng` | `SEARXNG_TOKENS`，按实例需要配置 | 填 `SEARXNG_URL` 并启用 JSON 输出。[SearXNG](https://docs.searxng.org/dev/search_api.html) |
| `firecrawl` | `FIRECRAWL_API_KEYS` | [Firecrawl Search](https://docs.firecrawl.dev/api-reference/endpoint/search) |
| `linkup` | `LINKUP_API_KEYS` | [Linkup Search](https://docs.linkup.so/pages/documentation/endpoints/search/reference) |
| `parallel` | `PARALLEL_API_KEYS` | 使用带密钥的 REST 搜索接口。[Parallel Search](https://docs.parallel.ai/search/search-quickstart) |
| `serpsearch` | `SERPSEARCH_API_KEYS` | [SerpSearch](https://serpsearch.com/docs) |
| `keenable` | `KEENABLE_API_KEYS` | 没有密钥时，可用 `KEENABLE_PUBLIC=on` 开启公开 HTTP 搜索。[Keenable Search](https://docs.keenable.ai/api-reference/search) |
| `outcrawl` | `OUTCRAWL_API_KEYS` | [Outcrawl 搜索文档](https://outcrawl.ai/docs/search/overview) |
| `tinyfish` | `TINYFISH_API_KEYS` | [TinyFish Search](https://docs.tinyfish.ai/tinysearch/reference) |
| `custom` | `CUSTOM_SEARCH_API_KEYS`，按端点需要配置 | 填 `CUSTOM_SEARCH_BASE_URL`，端点需支持 Tavily 兼容的 `POST /search`。 |

未设置 `SEARCH_ORDER` 时，按上表从上到下尝试。使用旧版 `.env` 且此前显式填写了顺序时，把需要启用的渠道标识加入该列表。每个渠道在可用密钥之间轮换，收到鉴权失败或限流时暂停受影响的密钥并优先尝试该渠道的其他密钥。渠道超时、服务故障或没有结果时，继续尝试下一个渠道。Tavily Extract 和 Exa Contents 也使用各自的密钥池。

## 直接验证两种能力

先将示例变量 `NEW_API_TOKEN` 设为写入 `GATEWAY_API_KEYS` 的一枚密钥。下例查询词用于测试渠道，固定网址用于独立测试正文。如果直接访问可用，抓取结果会包含网页标题、正文和最终网址。

```sh
curl -fsS http://127.0.0.1:8080/v1/search \
  -H "Authorization: Bearer $NEW_API_TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"query":"IANA Example Domains","max_results":3}'

curl -fsS http://127.0.0.1:8080/v1/fetch \
  -H "Authorization: Bearer $NEW_API_TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"url":"https://example.com/"}'
```

| 请求地址 | 参数与返回 |
| --- | --- |
| `POST /v1/search` | `query`，可选 `max_results`、`topic`、`recency`（天）、`allowed_domains`、`blocked_domains`。返回 `provider` 和带标题、网址、摘要和日期的 `results`。 |
| `POST /v1/fetch` | `url` 或 `urls`，可选 `format`（`markdown`、`text`、`html`）、`char_limit`、域名限制、`use_cache`。返回正文 `content`、`provider`、`format`、`truncated` 及可确定的 `final_url`。数组逐项返回成功或错误。 |
| `POST /v1/tools/search` 与 `POST /v1/tools/fetch` | DSH 原生工具。搜索传 `query`、`count`，返回 `results[]`，日期未知为 `null`。抓取传 `url`，返回带 `content` 的 JSON 对象。 |
| `POST /coding/v1/search` 与 `POST /coding/v1/fetch` | Kimi 原生工具。搜索传 `text_query`，返回 `search_results[]`。抓取传 `url`，用 `text/markdown` 直接返回正文。 |
| `POST /v1/alpha/search` | Codex 独立工具。在 `commands` 中使用 `search_query`、`open`、`find` 或 `click`。`output` 为文本，附搜索或页面编号。打开来源时把先前返回的编号填入 `open[].ref_id`。 |

仅缓存的调用可设置 `external_web_access: false`，Codex 独立接口将它放在 `settings`，Responses 托管搜索放在工具声明中。`cached` 和 `indexed` 只查询本进程已有缓存。未命中时搜索返回空，正文读取返回未命中。网页取页校验每次 DNS（域名解析）结果并固定已验证的公网地址，所有 HTTP 重定向均重新检查。正文支持常见静态 HTML、Markdown 和纯文本，单页解压后上限 2 MiB，输出默认最多 32,000 字符。网页缺正文、需要登录、响应超限或格式不支持会报告失败。提取服务可选回退限于公网验证已通过、无查询参数、未要求限制域名或刷新缓存、且使用默认正文格式的请求，最终网址无法验证时返回 `null`。

## 九个客户端

表中以 `https://gateway.example.org` 代表反向代理入口。使用 New API 的模型标识及已加入 `GATEWAY_API_KEYS` 的 New API 令牌。要让网关在模型回合执行网页工具，所用上游模型及渠道必须支持普通函数调用。

| 客户端 | 接入方式 |
| --- | --- |
| Codex | Responses 模型地址填 `https://gateway.example.org/v1`，用 HTTP 流式，配置见下方。独立搜索运行时可以向该地址的 `alpha/search` 发命令。 |
| Claude Code | 将 `ANTHROPIC_BASE_URL` 指向 `https://gateway.example.org`，在客户端设置 `ANTHROPIC_AUTH_TOKEN` 或 `ANTHROPIC_API_KEY`。工具请求进入 Messages 后可执行托管搜索、抓取。客户端也可自行抓页再请求模型摘要。[Claude Code 工具文档](https://code.claude.com/docs/en/tools-reference#webfetch-tool-behavior) |
| OpenCode | 用 OpenAI 兼容服务商，`options.baseURL` 填 `https://gateway.example.org/v1`。经过该对话接口的网页工具可由网关执行。客户端本机 `webfetch` 或另设搜索集成时，各自走其配置的地址。[OpenCode 服务商配置](https://opencode.ai/docs/providers/) |
| DSH | 两种工具可分别选 DeepSeek Search API 与 DeepSeek Fetch API。两个独立基础地址都填 `https://gateway.example.org/v1/tools`，各自的环境变量指向 New API 令牌。也可让 Messages 模型请求经过网关。[DSH 提供方配置](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/web/web-deepseek-api/README.md) |
| Kimi Code | 模型地址可用 `https://gateway.example.org/v1`。配置原生工具时，两项分别使用 `/coding/v1/search`、`/coding/v1/fetch` 的完整网址。模型地址也可继续指向原 New API，由两个工具地址单独访问网关。[Kimi 配置文档](https://www.kimi.com/code/docs/en/kimi-code-cli/configuration/config-files) |
| Qoder | 桌面设置的「模型」中，OpenAI Compatible 可选择 Chat Completions 或 Responses，基础地址填 `https://gateway.example.org/v1`。选择 Anthropic Compatible 时填网关根地址。云代理内置工具与桌面的模型接口各有入口。[Qoder 自定义模型](https://docs.qoder.com/qoder/custom-models) · [Qoder 云代理工具](https://docs.qoder.com/cloud-agents/tools) |
| WorkBuddy | 桌面「头像 → 系统设置 → 模型 → 自定义 API」，协议为 OpenAI 兼容 Chat Completions。可填完整 `https://gateway.example.org/v1/chat/completions`。使用产品自身网页服务的请求走原服务。[WorkBuddy 模型配置](https://www.workbuddy.ai/docs/zh/workbuddy/From-Beginner-to-Expert-Guide/Function-Description/Model-Configuration) |
| Hermes Agent | 选择 OpenAI 兼容自定义服务并将模型 `base_url` 设为 `https://gateway.example.org/v1`。普通工具 `web_search` 与 `web_extract` 进入模型接口时可以代为执行，`web_extract` 支持多个网址。客户端自身搜索及正文提供方按 Hermes 配置运行。[Hermes 网页工具](https://hermes-agent.nousresearch.com/docs/user-guide/features/web-search) |
| MiMo Code | 模型提供方填网关的 OpenAI 兼容基础地址。经模型接口提交的 `websearch`、`webfetch` 可以由网关执行。由客户端自行调用的搜索及网页请求仍走客户端原路由。[MiMo 搜索源码](https://github.com/XiaomiMiMo/MiMo-Code/blob/a2ad358ac6612a567240e143124b32978f31ebd6/packages/cli/src/tool/websearch/index.ts) |

### Codex 的 HTTP 配置

```toml
model = "你的模型标识"
model_provider = "new-api-web"
web_search = "live"

[model_providers.new-api-web]
name = "New API 搜索网关"
base_url = "https://gateway.example.org/v1"
env_key = "NEW_API_TOKEN"
wire_api = "responses"
supports_websockets = false
```

只有运行时和模型支持独立搜索时，才另启用 `supports_standalone_web_search = true`。网页工具拦截限于 HTTP。Responses 的 WebSocket（长连接）升级由网关转发给 New API，普通帧按上游处理。客户端选择关闭搜索但请求里完全省略工具及限制时，网关从请求中无法判断客户端本地的开关，部署方可设 `SEARCH_AUTO=off`。 [Codex 联网搜索](https://learn.chatgpt.com/docs/web-search?surface=cli) · [Codex 服务商配置](https://learn.chatgpt.com/docs/config-file/config-reference)

### Kimi Code 原生工具配置

模型和两个工具用对应的配置节。工具使用完整网址。把示例中的字符串替换为实际令牌并留在本机配置文件中。旧版也使用同名服务配置项。

```toml
default_model = "new-api-web"

[providers.new-api-web]
type = "openai"
base_url = "https://gateway.example.org/v1"
api_key_env = "NEW_API_TOKEN"

[models.new-api-web]
provider = "new-api-web"
model = "你的模型标识"
max_context_size = 32768
capabilities = ["tool_use"]

[services.moonshot_search]
base_url = "https://gateway.example.org/coding/v1/search"
api_key = "你的 New API 令牌"

[services.moonshot_fetch]
base_url = "https://gateway.example.org/coding/v1/fetch"
api_key = "你的 New API 令牌"
```

## 协议和边界

- 流式网页工具请求先读完上游的服务器发送事件，再执行网页操作和后续模型回合，最后按原协议返回流事件。首个有效输出因此可能更晚。常规对话继续按上游流式结果透传。
- Anthropic 托管抓取支持 `url_sources` 的用户输入和客户端、服务端工具结果规则，支持域名过滤、`max_uses` 与新版 `use_cache=false`。域名列表使用主机名。域名路径通配、地区定制、动态代码执行调用者和后台 Responses 是显式不支持的选项。`max_content_tokens` 作为保守的正文字符上限。搜索引用关联结果中的真实网址，开启抓取引文时，答案可附上能在正文中直接定位的原文引句。
- 模型结果里的其他客户端工具调用保持编号。混合回合收到该工具结果后，应按协议回传可见助手历史及客户端工具结果。Responses 使用 `previous_response_id` 时沿用上游存储语义，网关在进程内最多保留 30 分钟的混合回合补交结果。无状态渠道应回传显式历史。
- 外部页面及其内容始终按资料处理。模型输出可能需要复核。需要浏览器运行脚本、交互登录、PDF 解析或图片检索时，使用相应客户端或另外配置的能力。

## 验收记录

使用 `npm test` 复跑本地 HTTP（应用协议）回归。测试覆盖三种模型协议及上下游流式、渠道回退、独立工具协议、混合调用、DNS 与跳转防护、解压大小、缓存、鉴权和取消。日期样本仅存在于模拟目标网页的正文。

截至 2026 年 12 月 1 日，独立验收用真实 Codex CLI 0.157.0、Claude Code 2.1.319、OpenCode 1.19.6、MiMo Code 0.1.18、Hermes Agent v0.23.5，以及 WorkBuddy 5.9.3 的随附命令行运行器联调了模型通道。Kimi Code CLI 2.8.1 验证原生搜索及抓取。DSH 验证了官方发布的 `@deepseek-ai/dsh-web-deepseek-api@0.2.1-rc.2` 组件，完整客户端流程待测。上述联调使用模拟模型上游、模拟搜索服务和受控原文。公网正文另实测 `https://example.com/`。Qoder、各搜索渠道真实密钥、Codex WebSocket 网页行为和生产部署待验收。Compose 配置检查通过。本机 Docker 引擎不可用，镜像构建与容器启动待验证。

## 许可证

本项目采用 [MIT 许可证](./LICENSE)。
