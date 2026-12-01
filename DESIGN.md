# New API 联网搜索与网页抓取网关设计

调研日期为 2026 年 11 月 30 日。设计依据包括本地 New API `04dfcbb71`、下表对应的官方文档和源码，以及本机安装的 WorkBuddy 5.9.3 与 Claude Code 2.1.319。源码与协议核对、模拟接口测试、真实客户端联调是三种不同的证据。九个客户端的真实联调需要分别记录版本和结果。

## 用户会看到什么

用户可以在当前智能体中提出“搜索发布公告，打开原文并告诉我生效日期”，也可以直接给出网址。第一步用搜索渠道找到候选来源，第二步读取所选网址的正文，最后仍由用户在 New API 选择的模型作答。用户在回答中能打开实际使用过的来源。产品使用 HTTP 模型接口和工具接口，部署在 New API 所在服务器，搜索服务密钥由运营者配置。

模型地址和工具地址可能指向不同服务器。例如 OpenCode 向模型发送对话，收到 `webfetch` 调用后可以在客户端进程里向目标网站发送 GET。反向代理只处理到达它的请求。网关可以在模型回合内主动提供和执行搜索、抓取，或接收客户端发往可配置工具地址的请求。厂商云按钮、浏览器、终端命令等独立发出的流量需要各自有路由依据。

## 九个客户端的实际实现

| 客户端 | 搜索与抓取发生在哪里 | 对网关的意义及依据 |
| --- | --- | --- |
| DSH（DeepSeek Harness） | 工具 `web_search` 接受 `queries[]`，`web_fetch` 接受一个 `url`。搜索和抓取可独立选择提供方。DeepSeek 工具服务逐个接收搜索词，也能直接返回网页 Markdown。另有 DeepSeek Messages 搜索和本机 HTTP 抓取。 | 模型工具调用和独立工具接口都值得适配。`searchBaseURL` 与 `fetchBaseURL` 是工具地址。搜索返回的 `date` 可以为 `null`，抓取返回 `content` 字符串。[官方工具实现](https://github.com/deepseek-ai/deepseek-harness/tree/841f76d3c51966375ebed9b25512ebce4ac02079/packages/web/tool-web/src) · [提供方和配置](https://github.com/deepseek-ai/deepseek-harness/blob/841f76d3c51966375ebed9b25512ebce4ac02079/packages/web/web-deepseek-api/README.md) |
| Kimi Code | 当前工具为 `WebSearch`、`FetchURL`，早期 Python CLI 使用 `SearchWeb`、`FetchURL`。搜索服务接收 `text_query` 并返回 `search_results`。抓取服务接收 `url`，返回 Markdown 文本，当前实现还可以回退到本机 GET。 | 可原生配置两条工具地址。网关须区分 Kimi 的文本响应和 DSH 的 JSON 响应，并兼顾旧版必填的 `site_name`。[搜索实现](https://github.com/MoonshotAI/kimi-code/blob/1bf92ea871160b129cf7b81b8540ece06a948d0b/packages/agent-core-v2/src/app/auth/webSearch/providers/moonshot-web-search.ts) · [抓取实现](https://github.com/MoonshotAI/kimi-code/blob/1bf92ea871160b129cf7b81b8540ece06a948d0b/packages/agent-core-v2/src/app/web/providers/moonshot-fetch-url.ts) · [配置手册](https://www.kimi.com/code/docs/en/kimi-code-cli/configuration/config-files) |
| Codex | Responses 的托管网页工具可产生搜索、打开页面、页内查找等动作。支持独立搜索的运行时还有服务商相对路径 `alpha/search`，命令含 `search_query`、`open`、`click`、`find`，结果 `output` 是字符串。 | 托管工具和独立路由使用不同协议。独立模式取决于客户端运行时、模型能力和服务商配置。出处编号要支持后续打开，缓存或索引限定模式须遵守其联网限制。[官方配置](https://learn.chatgpt.com/docs/web-search?surface=cli) · [独立协议结构](https://github.com/openai/codex/blob/ae78265f08244e7543e783f217a8b07102653208/codex-rs/codex-api/src/search.rs) · [托管工具动作](https://developers.openai.com/api/docs/guides/tools-web-search) |
| Claude Code | `WebSearch` 调用 Anthropic 的搜索后端。本机版本中可确认它构造 `web_search_20250305` 请求。`WebFetch(url, prompt)` 获取页面后通常另发一次模型请求分析。Anthropic Messages 还另有 `web_fetch_…` 服务端工具。 | 模型接口内的托管工具要返回 `server_tool_use` 和对应的结果块。普通 `WebFetch` 的本地取页和后续摘要应区分；兼容托管抓取时还要遵守网址来源和域名限制。[Claude Code 工具说明](https://code.claude.com/docs/en/tools-reference#webfetch-tool-behavior) · [托管搜索](https://platform.claude.com/docs/en/agents-and-tools/tool-use/web-search-tool) · [托管抓取](https://platform.claude.com/docs/en/agents-and-tools/tool-use/web-fetch-tool) |
| OpenCode | `websearch` 调用用户选择的搜索提供方。`webfetch` 在运行 OpenCode 的环境中向目标 URL 发 GET，按 `markdown`、`text` 或 `html` 输出。 | 对话经网关时可提供两种工具。客户端已经自行发出的页面请求由该客户端的网络环境执行。[搜索实现](https://github.com/anomalyco/opencode/blob/8e9826e837d498e49b725e7c35b9eefd201f1d7f/packages/core/src/tool/plugin/websearch.ts) · [抓取实现](https://github.com/anomalyco/opencode/blob/8e9826e837d498e49b725e7c35b9eefd201f1d7f/packages/core/src/tool/plugin/webfetch.ts) |
| Qoder | CLI 和 SDK 列出 `WebSearch`、`WebFetch`。官方 SDK 说明 `WebFetch` 抓取后会发起用途为 `web_fetch` 的模型调用来总结。Cloud Agents 则有云端内置工具集。 | 桌面自定义模型可选择 Chat Completions、Responses 或 Anthropic 兼容接口，填网关对应的模型地址。CLI 取决于账号的模型接入向导。桌面原生工具、云端工具出口及结果卡片需单独验证。[桌面自定义模型](https://docs.qoder.com/qoder/custom-models) · [CLI 自定义模型](https://docs.qoder.com/cli/custom-models) · [摘要回合](https://docs.qoder.com/cli/sdk/references-typescript) · [云端工具](https://docs.qoder.com/cloud-agents/tools) |
| Hermes Agent | 原生工具为 `web_search(query, limit)` 和 `web_extract(urls, char_limit)`。搜索和提取可选不同提供方，提取支持多个网址。 | 需要支持 `web_extract` 的批量输入和每个网址各自的结果。Hermes 也有将搜索声明给支持托管工具的模型提供方的模式。[官方说明](https://hermes-agent.nousresearch.com/docs/user-guide/features/web-search) · [工具注册与参数](https://github.com/NousResearch/hermes-agent/blob/e6c993185d27d153eeaae8ede5a05bec76591839/tools/web_tools.py) |
| WorkBuddy | 桌面版 5.9.3 注册了 `WebSearch`、`WebFetch`。该版本发行包的 `codebuddy-lite-wb.mjs` 中可见搜索请求 `/agenttool/v1/search`，抓取有 `/agenttool/v1/webfetch` 服务和本地读取路径。 | 自定义模型走 OpenAI 兼容的 Chat Completions，模型对话可以由网关提供搜索和正文。桌面工具服务有自己的地址，原生结果显示和账号行为需单独验证。[官方模型配置](https://www.workbuddy.ai/docs/zh/workbuddy/From-Beginner-to-Expert-Guide/Function-Description/Model-Configuration) |
| 小米 MiMo Code | `websearch` 在核对的官方版本调用 Exa 的 `web_search_exa`。`webfetch` 由客户端 HTTP 组件访问目标站点，并可做 HTML 到 Markdown 的转换。 | MiMo 自带的搜索服务有独立传输。网关在模型回合提供搜索和正文，搜索由网关配置的渠道执行。[搜索源码](https://github.com/XiaomiMiMo/MiMo-Code/blob/a2ad358ac6612a567240e143124b32978f31ebd6/packages/cli/src/tool/websearch/index.ts) · [抓取源码](https://github.com/XiaomiMiMo/MiMo-Code/blob/a2ad358ac6612a567240e143124b32978f31ebd6/packages/cli/src/tool/webfetch.ts) |

## 部署与请求路径

建议拓扑为「客户端 → 对外反向代理 → 搜索网关 → 内网 New API → 原模型上游」。用户原有入口由反向代理决定，网关到 New API 使用独立的内网地址，避免流量绕回自己。域名下的管理后台可由原反向代理直接指向 New API。 [New API 工具路由](https://github.com/QuantumNous/new-api/blob/04dfcbb71/router/relay-router.go#L115)

| 入口 | 网关职责 |
| --- | --- |
| `/v1/chat/completions`、`/v1/responses`、`/v1/messages` | 识别托管工具声明或已知且参数匹配的普通工具，向支持工具调用的模型提供搜索和抓取能力。取到证据后提交下一轮模型推理，再用客户端的原协议返回。 |
| `/v1/alpha/search` | 兼容 Codex 的搜索、打开、跟随编号链接和页内查找。将搜索出处、页面行号和页面内链接编号关联，供后续调用使用。 |
| `/v1/tools/search`、`/v1/tools/fetch` | 兼容 DSH 选择 DeepSeek Search/Fetch API 时的独立请求。New API 当前源码也转发这两个接口，实际部署版本需核对。[New API 处理器](https://github.com/QuantumNous/new-api/blob/04dfcbb71/relay/deepseek_tools_handler.go) |
| `/coding/v1/search`、`/coding/v1/fetch` | 供 Kimi 两个可配置服务使用。搜索返回 `search_results` 数组，抓取返回 `text/markdown` 正文。 |
| `/v1/search`、`/v1/fetch` | 统一的搜索与抓取 HTTP 接口，用于部署验收或直接调用。网关按本地密钥列表验证访问。 |
| `/v1/mcp` | 由 `MCP_ENABLED` 启用。校验 Bearer 令牌，并通过无状态 Streamable HTTP 提供搜索、单次或批量正文读取、站点抓取、站点地图和用量查询。与独立接口共用取页检查、搜索密钥池及调用频率上限。 |
| `/gateway-admin` | 由 `GATEWAY_ADMIN_KEY` 启用。管理接口要求独立 Bearer 管理员密钥，支持编辑渠道和客户端密钥。SQLite 保留带版本的配置，保存后切换运行时配置。 |
| New API 页、静态资源和 `/api/` | `NEW_API_WEB_PROXY=on` 后，通过网关域名转发，由 New API 校验登录和角色。保留浏览器会话，把指向内网上游的重定向改写为同域路径。 |

## 两个执行过程

**搜索。** 输入包含搜索词、结果数量以及适用的域名、时效和缓存限制。网关按部署配置选择渠道和可用密钥，处理超时、空结果或限额后尝试下一可用渠道。输出原始 URL、标题、检索摘要、可用的发布日期与出处编号。一次搜索只把所需查询和过滤参数交给搜索渠道。 [搜索渠道与多密钥](./README.md#搜索渠道与多密钥)

**抓取。** 已知 URL 可以直接读取。静态公开网页可以由网关从目标站取回并提取正文，也可使用 Tavily Extract、Exa Contents。输出包含请求 URL、可确定的最终 URL、正文、实际内容格式和截断标记。只有读取正文成功才报告成功。需要登录、没有可提取内容、格式不支持、超时等情况返回明确状态；缓存命中仍需标明来源。取页时不向目标站转发 New API 令牌、Cookie 或其他客户端凭证。每次连接、每次重定向均检查域名规则及目标 IP，并限制时长、跳数与解压后大小，以保护同机服务。[Tavily Extract](https://docs.tavily.com/documentation/api-reference/endpoint/extract) · [Exa Contents](https://exa.ai/docs/reference/get-contents)

**模型回合。** 搜索和抓取是可分别调用的工具。用户给出 URL 时可以直接抓取，搜索结果也可以成为下一次抓取的输入。保留协议中的域名许可、缓存限制、调用上限、工具选择和其他客户端工具。一个回合同时产生网页工具与代码编辑等客户端工具时，网关只执行网页操作，客户端操作须保留调用编号并交还客户端。通过模型回合实现的自动执行依赖上游支持普通工具调用。直接搜索和抓取接口可以独立工作。

**返回与计量。** 普通模型流量维持原生流式转发。托管工具需要返回对应协议的工具结果、来源、结束状态和流事件。耗时的检索与取页要处理用户取消、超时和连接断开。对话中的实际模型请求由 New API 计量；搜索渠道和提取渠道有各自的调用记录，单独工具路由的授权与用量应可核对。日志记录状态、渠道、耗时和请求标识。密钥、授权头、完整提示词与抓取正文不进入常规日志。

**站点与用量。** 站点工具复用直接取页的域名和公网地址校验，并对每次访问和跳转执行同源及 `robots.txt` 检查。单次操作的时间、页面数和深度有上限。用量以网关密钥为单位累计，覆盖模型工具、独立 HTTP 工具和 MCP。管理员可以查询上游账户或订阅公开的额度，使用的渠道密钥只在服务器处理。

## 验收边界

1. **搜索、抓取可以独立验收。** 搜索应返回可打开的来源。给出一个只在页面正文出现、搜索摘要里没有的事实，直接抓取与“先搜再读”都应读到它。正文不可读时须如实返回。
2. **按协议验收。** 覆盖 Chat、Responses、Messages 的普通和流式请求，网络工具与其他工具混合、历史重放、域名限制、只读缓存、搜索渠道限流、取页重定向、单页失败及取消。另用 DSH、Kimi、Codex 的真实报文结构验证独立接口。
3. **按客户端验收。** 九个客户端各记录版本、配置的模型及协议，分别执行直接搜索、直接打开指定 URL、先搜索再打开来源三项。用请求标识关联真实渠道与目标页面。仅有协议测试的版本标为“待真机联调”。厂商原生按钮或卡片另行记录，特别是 Qoder 云端、WorkBuddy 的产品服务及客户端本地抓取。
4. **发布证据。** 提交验收时记录每种协议的测试命令和结果、真实网页样本、容器配置检查、使用真实密钥实测的渠道，以及真实联调过的客户端和版本。模拟测试使用只在原文出现的事实，读不到正文也应是一个可验证的结果。每一项单独标明已验证或待验证。

## 实现交接

交付一个独立目录中的 Node.js 网关，和现有 New API 在同一服务器运行。部署时配置网关可访问的 New API 内部地址、`GATEWAY_API_KEYS` 和至少一个搜索渠道。SearXNG 填实例地址并启用 JSON 输出，实例有鉴权时再填凭证。网关在本地按完整密钥匹配，允许配置多枚，通常沿用用户的 New API 令牌。独立工具校验通过后直接执行。模型请求带原密钥转发，由 New API 计量。搜索渠道密钥仅保存在网关，网关使用 HTTPS 调用搜索和提取服务。远程 MCP 客户端通过网关的工具入口接入。

### 一条对话怎样走完

1. 用户要求“查发布公告，再打开原文，告诉我生效日期”。网关识别客户端已经声明的网页工具；客户端只提供普通对话时，按部署策略为相关请求添加两个普通函数。上游模型只需能调用普通函数。用户明确禁止联网或客户端限定其他工具时遵守该选择。
2. 模型先请求搜索。网关把关键词交给选中的搜索渠道，拿到标题、来源网址和摘要。只有当前渠道超时、限额、出错或没有可用结果时才切换。缓存和仅索引模式遵守当前请求的外部访问设置。
3. 模型选择原文后，网关抓取页面，把标题、最终可确认的网址和真实正文交回模型。用户直接给出网址时从这一步开始。搜索可成功、抓取也可能单独失败，最终回答应能表达这一结果。
4. 原模型生成答案，用户获得生效日期和来源链接。调用过程中遇到客户端负责的文件编辑、命令等工具，网关保留它们的调用编号与参数，交回原客户端执行。支持网页引用的协议同时返回对应的引用或来源字段。

### 请求与返回约定

| 调用 | 输入示例 | 成功时客户端拿到什么 |
| --- | --- | --- |
| 通用搜索 | `POST /v1/search`，请求体 `{"query":"发布公告","max_results":3}` | `results[]` 中包含 `title`、`url`、摘要 `content`，并报告实际渠道。 |
| 通用抓取 | `POST /v1/fetch`，请求体 `{"url":"https://example.org/release"}` | `content` 为正文，另含 `url`、`final_url`、`format`、`truncated`、`provider`。只有明确知道最终网址时才填写 `final_url`。批量 `urls` 逐项报告结果。 |
| DSH 原生工具 | 搜索传 `query` 和 `count`，抓取传 `url`。工具地址按所用提供方配置。 | 搜索返回 `results[].{url,title,snippet,date}`，未知日期为 `null`。抓取返回 `{"content":"正文"}`。 |
| Kimi 原生工具 | 两个服务分别配置完整地址。搜索传 `text_query`，抓取传 `url`。 | 搜索返回 `search_results[]`；抓取以 `text/markdown` 直接返回正文，供客户端按文本读取。 |
| Codex 独立工具 | `commands.search_query` 返回来源编号；随后以 `open`、`find` 或 `click` 传入编号。 | `output` 为可直接展示的文本，页内链接单独编号。编号和缓存按用户令牌隔离。 |

### 默认设置和实现取舍

- 搜索顺序由 `SEARCH_ORDER` 决定，网关轮换各渠道的可用密钥。鉴权失败或收到限流时，先暂停该枚密钥并尝试同渠道的其他密钥。网页优先直接抓取，符合回退条件时可使用 Tavily 或 Exa 的同一密钥池提取正文。默认正文范围为公开 HTML、Markdown 和纯文本。 [渠道配置](./README.md#搜索渠道与多密钥)
- 普通对话走原路径。参与网页操作的请求保留客户端的流式协议和结束事件。首版可在收齐工具与模型结果后发送流事件；部署说明须写明首个有效输出可能更晚。Codex 先以 Responses 的 HTTP 流式模式或已验证的独立工具地址验收，使用长连接的版本单列验证。
- 遇到不支持普通工具调用的文本模型，独立 HTTP 搜索与抓取仍可使用。模型对话的自动搜索需上游支持普通工具调用。用户和模型的整段对话不用作搜索渠道请求。
- 免费额度由各渠道分别维护。网关限制单请求网页操作次数、独立接口每令牌调用频率、耗时及正文体积。失败时保留错误原因；本地缓存与读取来源可按请求标识核查。
- 首版采用进程内短时缓存和来源编号，适合与 New API 同机的单实例。重启后需重新检索旧编号。部署物包括容器构建文件、Compose 编排、环境变量示例、中文运行说明和协议回归测试。

### 实施与验收分工

本稿是独立实现模型的交付依据。交接时目录已有部分模型适配、渠道、抓取和独立路由原型；已做直接读取公开网页的开发检查，尚未完成整体验收。实现模型应逐项核对源码、修正原型、补齐测试和部署资料。设计方独立复跑测试，并把真实客户端、真实渠道和服务器部署状态记入交付结果。

## 本地联调记录

2026 年 12 月 1 日使用运行中的网关和模拟模型上游、搜索渠道及页面。测试公告的日期只出现在网页正文。客户端完成搜索后打开原文，输出该日期，搜索与正文读取各至少命中一次。

| 实际使用的客户端 | 通过的接入方式 |
| --- | --- |
| Codex CLI 0.157.0 | Responses HTTP 流式，自定义服务商，关闭 WebSocket |
| Claude Code 2.1.319 | Messages HTTP 流式，自定义模型入口 |
| OpenCode 1.19.6 | Chat Completions HTTP 流式，自定义兼容模型 |
| MiMo Code 0.1.18 | Chat Completions HTTP 流式，自定义兼容模型 |
| WorkBuddy 5.9.3 自带运行器 | Chat Completions HTTP 流式，隔离的自定义模型配置 |
| Hermes Agent 0.23.5 | Chat Completions HTTP 流式，自定义服务商 |
| Kimi Code CLI 2.8.1 | 原生搜索和抓取服务分别请求 `/coding/v1/search` 与 `/coding/v1/fetch` |
| DSH 官方网页工具组件 0.2.1-rc.2 | 官方搜索、抓取组件请求 `/v1/tools/search` 与 `/v1/tools/fetch` |

Qoder 完成接口和官方配置核对，真实账户流程待验证。已另外从公网读取 [Example Domain](https://example.com/) 的 HTML 并转换成 Markdown。容器编排已通过配置校验。本机缺少运行中的 Docker 引擎，正式 New API 地址、真实搜索渠道密钥和生产服务器联调待部署时验证。
