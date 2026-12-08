# New API 搜索与网页正文网关

网关部署在 New API 前面，为模型对话提供联网搜索和网页正文抓取，也支持直接调用 HTTP（超文本传输协议）接口和启用 MCP（模型上下文协议）入口。可配置 12 个搜索渠道，每个渠道都支持多枚密钥。可启用独立鉴权的后台管理渠道和客户端密钥。 [设计说明](./docs/DESIGN.md)

生产部署可以直接拉取 GitHub 构建的镜像。需要从源码运行时，可在版本发布页下载源码 ZIP，再按使用说明配置。 [容器镜像](https://github.com/YNight-FZQ/search-gateway/pkgs/container/search-gateway) · [GitHub 版本下载](https://github.com/YNight-FZQ/search-gateway/releases/latest) · [使用说明](./docs/使用说明.md)

## 同机部署

发布镜像适用于 Linux 的 AMD64 和 ARM64 架构。在已有的 Docker Compose 或 1Panel 编排中，网关服务可使用以下镜像引用：

```yaml
image: ghcr.io/ynight-fzq/search-gateway:latest
```

`latest` 跟随正式版本，指定 `:0.2.3` 可固定到对应版本。使用 WUD（容器更新监控器）跟随 `latest` 时，为网关容器加上 `wud.watch=true` 和 `wud.watch.digest=true`。自动更新由 WUD 中已配置的 Docker 触发器执行。 [WUD 更新触发器](https://github.com/getwud/wud/blob/9.8.0/website/docs/configuration/triggers/README.md)

从源码部署的步骤如下。

1. 进入本目录，复制 `.env.example` 为 `.env`。填入网关容器可以访问的 New API 内网地址。可以在 `.env` 里填 `GATEWAY_API_KEYS` 和搜索渠道，也可以通过管理员密钥开启管理后台来添加。 [搜索渠道和密钥配置](#搜索渠道与多密钥) · [管理后台](#管理后台)
2. 启动网关。默认监听宿主机 `127.0.0.1:8080`，对外可沿用已有 HTTPS 反向代理。

```sh
cp .env.example .env
chmod 600 .env
docker compose config --quiet
docker compose up -d --build
curl -fsS http://127.0.0.1:8080/healthz
```

`NEW_API_BASE_URL` 默认走 `http://host.docker.internal:3000`。若 New API 在另一个容器中，两个服务应接入同一个 Docker 网络，地址填写例如 `http://new-api:3000`。Docker 桥接模式下，宿主机只绑定 `127.0.0.1` 的 New API 端口无法通过宿主机网关地址访问。两种拓扑都要避免把 `NEW_API_BASE_URL` 填为已指向搜索网关的公网域名。

只想开放一个公网入口时，按同域名模式把整个站点转发到网关。 [New API 后台和私网部署](#同域名访问-new-api-后台)

将需要网关处理的 `/v1/` 和 `/coding/v1/` 交给网关，将站点其余路径交给原 New API。下面的 Nginx 示例用于 HTTP 模型、搜索和阅读。

```nginx
location ~ ^/(v1/|coding/v1/) {
    proxy_pass http://127.0.0.1:8080;
    proxy_http_version 1.1;
    proxy_set_header X-Forwarded-For $remote_addr;
    proxy_buffering off;
    proxy_read_timeout 900s;
    client_max_body_size 32m;
}

location ~ ^/gateway-admin(/|$) {
    proxy_pass http://127.0.0.1:8080;
}

location / {
    proxy_pass http://127.0.0.1:3000;
    proxy_set_header X-Forwarded-For $remote_addr;
}
```

也可以直接用 Node.js 22.12 或更新版本运行。`.env` 中的上游地址此时可直接使用当前进程能访问的本机地址。

```sh
npm ci
npm run build
node --experimental-sqlite --env-file=.env apps/gateway/src/main.js
```

### 配置项

所有环境变量的默认值、取值范围、密钥别名和生效方式见[环境变量配置说明](./docs/环境变量说明.md)。

| 环境变量 | 默认值与行为 |
| --- | --- |
| `NEW_API_BASE_URL` | 必填。填写可达的 New API 基础地址，末尾 `/v1` 可省略。 |
| `NEW_API_AUTH` | 默认 `off`。可信的 New API 可以通过 `on` 校验原生 API 请求中的原有令牌，适合保留客户端配置的迁移。 |
| `NEW_API_WEB_PROXY` | 默认 `off`。设置 `on` 后，网关同域名提供 New API 页面、静态资源和后台接口。 |
| `NEW_API_PUBLIC_URL` | 同域名模式使用的公开源地址，例如 `https://gateway.example.org`。填写协议、域名和可选端口。 |
| `NEW_API_PUBLIC_URLS` | 多入口模式，填写逗号分隔的允许来源。网关按请求的主机名和可信代理传入的协议选择入口。 |
| `NEW_API_PUBLIC_MJ_IMAGES` | 默认 `off`。需要兼容 New API 原生公开图片链接时设为 `on`，同域代理会将 Midjourney 图片读取交给 New API。 |
| `GATEWAY_TRUSTED_PROXIES` | 前置代理实际连接网关的 IP 或 CIDR，逗号分隔。留空或填 `none` 时按 TCP 直连地址转发客户端 IP。 |
| `GATEWAY_API_KEYS` | 本地鉴权且没有管理后台时必填。填写允许访问网关的完整密钥，多个用英文逗号分隔，例如 `sk-user-a,sk-user-b`。后台启用时可从空列表开始添加。 |
| `GATEWAY_ADMIN_KEY` | 可选。填写独立的管理员密钥以启用 `/gateway-admin`，可用 `openssl rand -hex 32` 生成。 |
| `GATEWAY_DATA_DIR` | 配置和请求日志的持久化目录。Node.js 直接运行时默认 `.gateway-data`，Compose 使用 `/app/data` 上的 `gateway-data` 数据卷。 |
| `MCP_ENABLED` | 默认 `off`。设置 `on` 后开放 `/v1/mcp`。 |
| `MCP_ALLOWED_ORIGINS` | 按需填写浏览器客户端的来源地址，例如 `https://app.example.org`。多个用英文逗号分隔。 |
| `MCP_USAGE_ADMIN_KEYS` | 可选。环境变量模式下的额度访问权限，多个用英文逗号分隔。管理后台首次导入，后续可在网关密钥页调整。 |
| 搜索渠道环境变量 | 按需启用，渠道密钥留在服务端。见下节。 |
| `SEARCH_ORDER` | 按顺序使用配置了凭证或地址的渠道。填写部分渠道时，只尝试所列渠道。 |
| `SEARCH_AUTO` | `intent` 按明显的网页意图补工具。`always` 主动提供。`off` 仅处理已被客户端声明的可识别工具。每种模式都会遵守 HTTP 工具选择和可识别的禁网要求。 |
| `UPSTREAM_STREAM` | `auto` 跟随客户端，上游明确要求流式时从普通请求切换。`always` 可用于仅支持流式的 New API 模型渠道。 |
| `UPSTREAM_TIMEOUT_MS`、`SEARCH_TIMEOUT_MS`、`FETCH_TIMEOUT_MS` | 默认分别为 120 秒、6.5 秒每渠道、12 秒每页。网页期限涵盖解析域名、连接、跳转和读正文。 |
| `SEARCH_TOTAL_TIMEOUT_MS`、`WEB_REQUEST_TIMEOUT_MS` | 默认分别为 20 秒和 120 秒。前者限制一次搜索跨渠道的总时间。后者限制一次联网工具请求，包括模型发起工具和续答的时间。 |
| `SSE_HEARTBEAT_MS` | 默认 `0`。设置为正数后，流式对话在等待网页工具及续答时按间隔发送 SSE 保活注释，例如 `15000` 毫秒。 |
| `FETCH_PROVIDER_FALLBACK` | 默认 `off`。设置 `on` 后，符合条件的直接抓取失败可以尝试已启用的 Tavily Extract 或 Exa Contents。 |
| `SEARCH_CACHE_SECONDS`、`MAX_SEARCH_CALLS`、`DIRECT_REQUESTS_PER_MINUTE` | 默认缓存 300 秒，每个模型或批量请求最多 6 次网页操作，每枚网关密钥每分钟最多 60 次独立请求与 MCP 工具调用。 |
| `WEB_OPERATIONS_PER_MINUTE` | 默认 60 次，按网关客户端密钥在对话、独立接口和 MCP 之间共享。批量搜索和抓取逐项计数，MCP 站点抓取和站点地图各按一次工具操作计数。 |
| `MAX_BODY_MB` | 默认 32 MiB（二进制兆字节），限制网关解析的请求体大小。 |
| `ACCESS_LOG`、`LOG_LEVEL`、`LOG_CLIENT_IP` | 默认开启请求日志，级别为 `info`，客户端 IP 默认留空。 [请求日志](#请求日志) |
| `REQUEST_LOG_RETENTION_DAYS`、`REQUEST_LOG_BODY` | 后台请求日志默认保留 7 天并保存独立搜索、抓取的脱敏正文预览。 [请求日志](#请求日志) |

默认鉴权用环境变量或管理后台维护的密钥列表校验模型、独立工具、MCP 调用和 WebSocket 握手。使用完整密钥，保留实际的 `sk-` 前缀。`NEW_API_AUTH=on` 将原生 New API 请求的校验交给可信后端，网关专属接口继续使用网关密钥。`GET /healthz` 和来源获准的浏览器跨域预检可直接访问。 [鉴权与路径](./docs/同域名路由说明.md)

同时使用模型和网页工具时，把用户已有的 New API 令牌写入列表。模型请求转发原密钥，由 New API 校验和计量。仅调用独立搜索或抓取时，可以配置单独的网关密钥，运行工具无需调用 New API 的模型列表接口。搜索和提取消耗渠道额度，缓存、独立接口限流和 Codex 出处编号按网关密钥隔离。

通过环境变量模式运行时，改动 `.env` 后重新创建 Docker 容器或重启 Node.js 进程。启用持久化配置后，通过管理后台保存修改即可生效。

## 请求日志

登录 `/gateway-admin` 后打开「请求日志」。可以按完成时间、接口、HTTP 状态码、处理结果、渠道或请求 ID 筛选。点击一条记录，可查看总耗时、New API 响应以及渠道密钥重试、冷却和切换等事件。管理员可以用响应头 `x-web-gateway-id` 中的请求 ID 定位一条记录。流式响应开始后失败时，状态码筛选使用实际错误状态码。

独立搜索和抓取记录网关收到的 JSON 请求，以及网关返回的 JSON 或 Markdown（标记文本）正文预览。请求和响应预览分别最多 8 KiB、24 KiB，超出时会标记为已截断。预览会遮盖凭证字段、已知密钥、授权信息和网址中的凭证参数。模型和 MCP 请求保存摘要与内部事件。WebSocket 保存握手结果。

后台已启用时，请求历史默认保留 7 天，由工作线程分批写入数据卷中的 `logs.sqlite`。健康检查、后台调用和 New API 网页流量跳过历史入库。写入队列积压或磁盘写入失败时，页面显示进程本次运行中未保存的记录数。配置 `REQUEST_LOG_RETENTION_DAYS=0` 可关闭后台日志，配置 `REQUEST_LOG_BODY=off` 可让新请求只保留摘要与内部事件。

### 控制台日志

网关用 Pino 将结构化日志以每行一条 JSON 输出到标准输出。日志字段包括 UTC 时间、级别、事件名和中文说明。用响应头 `x-web-gateway-id` 的值匹配日志里的 `request_id`，可以把请求及其中的渠道调用串起来。Docker Compose 的日志留存由部署环境的日志驱动管理。

| 事件名 | 可核对的信息 |
| --- | --- |
| `http.request` | 请求结束时的路由、方法、总耗时、HTTP 状态、鉴权结果及中断信息。网关解析过的请求还记录字节数。 |
| `upstream.response`、`upstream.stream_retry` | New API 的响应头耗时、状态、模型回合号及是否请求流式。上游要求流式时会记一条重试事件。 |
| `web.tool`、`model.tool_call`、`mcp.tool` | 工具执行耗时、成功或失败、缓存命中、搜索结果数量，以及网页的正文格式和截断状态。 |
| `provider.attempt`、`provider.fallback`、`fetch.fallback` | 渠道和凭证序号、尝试次数、服务商状态、冷却时间及渠道切换。抓取回退会另外标出第三方正文提取。 |
| `model.first_event`、`websocket.handshake`、`websocket.closed` | 联网对话首个模型事件耗时、WebSocket 握手结果及连接持续时间。 |

排查流式失败时同时看 `status_code` 和 `error_status_code`。例如已发送 HTTP `200` 后模型续答返回 `503`，前者保持 `200`，后者记 `503`，`outcome` 为 `error`。连接提前关闭且无法归因为上游错误时，`outcome` 为 `aborted`。常见的 `error_code` 包括 `gateway_auth_required`（鉴权失败）、`direct_request_rate_limit`（接口限流）、`web_operation_rate_limit`（网页操作限流）和 `web_request_timeout`（联网请求总时限）。

控制台记录预定义路由和诊断字段。设置 `LOG_CLIENT_IP=on` 后，控制台与后台的请求日志都会记录可信代理链中的客户端 IP。将 `LOG_LEVEL` 设为 `debug` 可在控制台查看请求开始、成功的健康检查和因冷却而跳过的密钥。`ACCESS_LOG=off` 同时关闭控制台请求事件与后台日志。 [环境变量说明](./docs/环境变量说明.md)

```sh
docker compose logs --tail=100 search-gateway
docker compose logs --since=30m --no-log-prefix search-gateway \
  | jq -R --arg id '替换为请求编号' 'fromjson? | select(.request_id == $id)'
```

## 管理后台

1. 在 `.env` 设置 `GATEWAY_ADMIN_KEY`，选用一个与渠道和客户端密钥均独立的随机密钥。
2. 运行 `docker compose up -d --build`，打开 `http://127.0.0.1:8080/gateway-admin`。需要远程访问时，把反向代理的 `/gateway-admin` 和 `/gateway-admin/` 下的路径转发到网关，并使用 HTTPS。
3. 输入管理员密钥登录。先在页面编辑渠道、顺序和两类密钥，再点「保存配置」。保存后的配置对新的 HTTP 请求和 WebSocket 握手即时生效。

搜索渠道页可启停和排序 12 个渠道，管理每个渠道的多枚密钥，并单独测试已保存的密钥。网关密钥页可新增、替换、停用和删除客户端密钥，也可分配查看上游额度的权限。客户端密钥用于模型调用时，要与实际 New API 令牌匹配。

添加渠道密钥时可点击「获取 API 密钥」打开服务商控制台。测试详情展示实际发送的请求、上游状态码、响应头和正文预览，并遮盖密钥及会话凭证。「渠道额度」可以按渠道筛选，查看每枚密钥的可读额度、适用范围和采集时间。账户或订阅额度可能由多枚密钥共享。

打开某个搜索渠道或「网关密钥」，点击「批量导入」后每行粘贴一枚密钥。粘贴逗号分隔的列表时，勾选「同时按中文或英文逗号分隔」。点击「应用到草稿」，再点「保存配置」使密钥生效。导入会跳过重复密钥，新增网关密钥的额度查看权限可单独开启。

「搜索渠道」的「表格导入」支持同时为多个提供商添加密钥。可下载 Excel 或 CSV 模板，也可粘贴提供商、密钥、备注三列，或上传 CSV、TSV 和 Excel（`.xlsx` 或 `.xls`）文件。Excel 模板可在「填写密钥」工作表下拉选择提供商，并在「渠道示例」工作表查看密钥示例。备注可选，Excel 导入读取第一张工作表。应用到草稿后，通过「保存配置」确认导入。 [表格示例](./docs/使用说明.md#用管理后台维护密钥)

搜索渠道页的「运行状态」显示 New API 最近一次响应头耗时、联网对话首个流事件耗时，以及各渠道的超时率、额度错误、切换次数和最近成功时间。统计从进程启动时累计。

后台初次启动时把环境变量里的渠道、密钥和权限导入 SQLite。数据库 `gateway.sqlite` 成为这部分配置的来源。升级时保留 `gateway-data` 数据卷。移除 `GATEWAY_ADMIN_KEY` 可关闭后台入口。列表显示密钥末四位。管理员可以在渠道密钥旁点击「复制密钥」取得原值。普通网关客户端密钥默认保存校验指纹和尾号，通过「复制 MCP 配置」验证原值后可额外保存加密副本。

登录后，浏览器用当前标签页的 `sessionStorage` 保存最长有效 8 小时的登录凭证，刷新可恢复登录。退出登录或网关重启后需要重新登录。界面主题提供跟随系统、浅色和深色三种选择。

## 同域名访问 New API 后台

切换整个公网域名前，先核对原生接口鉴权和媒体链接。 [同域名路由说明](./docs/同域名路由说明.md)

启用网页代理后，同一个公网域名提供以下入口。

| 访问地址 | 用途 |
| --- | --- |
| `https://gateway.example.org` | 打开 New API 自己的首页，使用 New API 账号登录。 |
| `https://gateway.example.org/gateway-admin` | 打开搜索网关后台，使用 `GATEWAY_ADMIN_KEY` 登录。 |
| `https://gateway.example.org/v1` | 客户端模型接口，使用网关配置的客户端密钥。 |

把这三个环境变量填入网关的 `.env`。`new-api` 是共享 Docker 网络中的 New API 服务名，公网域名指向网关。

```dotenv
NEW_API_WEB_PROXY=on
NEW_API_BASE_URL=http://new-api:3000
NEW_API_PUBLIC_URL=https://gateway.example.org
```

将公网 HTTPS 站点的 `location /` 全部反向代理到网关。下面的 `map` 放在 Nginx 的 `http` 配置中，`location` 放在该域名的 `server` 配置中。

```nginx
map $http_upgrade $gateway_connection {
    default upgrade;
    '' close;
}

location / {
    proxy_pass http://127.0.0.1:8080;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $remote_addr;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection $gateway_connection;
    proxy_buffering off;
    proxy_read_timeout 900s;
    client_max_body_size 32m;
}
```

两个容器加入同一 Docker 网络后，New API 的 3000 端口可仅供内部使用。确认网关能打开页面并完成登录，再移除 New API 的宿主机端口发布和原有公网入口。启用安全会话 Cookie 时，把网关的公网源地址填入 New API 的 `SESSION_COOKIE_TRUSTED_URL`。使用 OAuth（第三方登录）时，把 New API 的站点地址改成网关域名，第三方回调 URL 使用该域名和相应的回调路径。 [Docker 网络说明](https://docs.docker.com/compose/how-tos/networking/) · [New API 登录配置](https://docs.newapi.ai/en/docs/guide/feature-guide/system-settings/settings-auth)

### 让 New API 记录客户端 IP

1. 公网入口直接接收客户端连接时，按上面的 Nginx 示例将 `$remote_addr` 写入 `X-Forwarded-For`。如果 Nginx 前面还有 CDN 或负载均衡器，先用它的可信来源地址配置 Nginx 的真实 IP 模块。 [Nginx 真实 IP 模块](https://nginx.org/en/docs/http/ngx_http_realip_module.html)
2. 在网关的 `.env` 中，把 `GATEWAY_TRUSTED_PROXIES` 设为网关实际见到的前置代理连接地址。Nginx 和网关都直接在宿主机上跑时，可填实际用到的回环地址。Docker 场景按容器收到的连接地址填写，宿主机通过容器端口连接时可能显示为 Docker 网桥地址。
3. 在 New API 设置 `TRUSTED_PROXIES`，填 New API 实际见到的网关连接地址。更新环境后重启相应服务。网关会重建 `X-Forwarded-For` 和 `X-Real-IP`，New API 识别这条可信链后会使用客户端地址。 [New API 环境变量](https://docs.newapi.ai/zh/docs/installation/config-maintenance/environment-variables)
4. 在 New API 的用户设置中开启记录 IP，确保消费日志已启用。从外部网络发一条模型请求，查看新生成的消费日志是否显示客户端的公网出口地址。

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
| `parallel` | `PARALLEL_API_KEYS` | 已启用密钥时使用 REST 接口。可在后台打开免密钥搜索，或用 `PARALLEL_PUBLIC=on` 启用官方匿名入口。 [Parallel Search](https://docs.parallel.ai/search/search-quickstart) · [Parallel 免密钥搜索](https://parallel.ai/mcp) |
| `serpsearch` | `SERPSEARCH_API_KEYS` | [SerpSearch](https://serpsearch.com/docs) |
| `keenable` | `KEENABLE_API_KEYS` | 没有密钥时，可用 `KEENABLE_PUBLIC=on` 开启公开 HTTP 搜索。[Keenable Search](https://docs.keenable.ai/api-reference/search) |
| `outcrawl` | `OUTCRAWL_API_KEYS` | [Outcrawl 搜索文档](https://outcrawl.ai/docs/search/overview) |
| `tinyfish` | `TINYFISH_API_KEYS` | [TinyFish Search](https://docs.tinyfish.ai/tinysearch/reference) |
| `custom` | `CUSTOM_SEARCH_API_KEYS`，按端点需要配置 | 填 `CUSTOM_SEARCH_BASE_URL`，端点需支持 Tavily 兼容的 `POST /search`。 |

未设置 `SEARCH_ORDER` 时，按上表从上到下尝试。使用旧版 `.env` 且此前显式填写了顺序时，把需要启用的渠道标识加入该列表。每个渠道在可用密钥之间轮换，收到鉴权失败或限流时暂停受影响的密钥并优先尝试该渠道的其他密钥。渠道超时、服务故障或没有结果时，继续尝试下一个渠道。Tavily Extract 和 Exa Contents 也使用各自的密钥池。

## 直接验证两种能力

先将示例变量 `NEW_API_TOKEN` 设为网关列表中已启用的一枚密钥。下例查询词用于测试渠道，固定网址用于独立测试正文。如果直接访问可用，抓取结果会包含网页标题、正文和最终网址。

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

## 远程 MCP

在服务器 `.env` 中设置 `MCP_ENABLED=on`，按同机部署步骤启动网关。客户端选择 **Streamable HTTP（流式 HTTP 传输）**，网址填 `https://gateway.example.org/v1/mcp`。请求头填 `Authorization: Bearer 你的网关密钥`，密钥须已在网关列表中启用。使用浏览器直连时，把浏览器应用的来源加入 `MCP_ALLOWED_ORIGINS`。 [传输规范](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http)

在管理后台打开「网关密钥 → 复制 MCP 配置」。没有启用的密钥时，后台会自动创建并复制一枚仅能调用 `/v1/mcp` 的专用密钥。已有启用密钥时，可以选择其中一枚或创建新密钥。首次使用旧密钥时需填写完整原值。把复制的配置和说明交给 Agent。加密副本由 `GATEWAY_ADMIN_KEY` 保护，更换管理员密钥后，后台再次复制时需验证原值。

| 工具 | 输入与结果 |
| --- | --- |
| `web_search` | 必填 `query`，可选 `max_results`、`topic`、`recency`（天）和域名限制。返回实际渠道和结果摘要。 |
| `web_fetch` | `url` 或 `urls` 二选一，可选 `format`、`char_limit` 和域名限制。批量上限为 `MAX_SEARCH_CALLS`，逐个网址返回正文或错误。 |
| `web_crawl` | 必填起始 `url`，可选 `max_pages`、`max_depth`、`format` 和每页 `char_limit`（默认 4,000）。返回多页正文和失败页面。 |
| `web_map` | 必填起始 `url`，可选 `max_pages`、`max_depth`、`max_urls`（默认 100）。结合 XML 站点地图和网页链接返回站内网址。 |
| `web_usage` | 无需参数。返回当前网关密钥的成功、失败、缓存命中和渠道请求数。管理员另可查看可获取的渠道额度。 |

模型工具、独立 HTTP 接口和 MCP 共用搜索渠道、密钥池与搜索和取页缓存。独立 HTTP 接口和 MCP 共用每枚网关密钥的调用频率上限。MCP 支持 `2026-07-28` 及采用初始化握手的旧版 Streamable HTTP 客户端。

站点工具由网关直接访问公开网址，只在起始网址的同源范围内发现和访问页面，遵守 `robots.txt`。`max_pages` 的上限和默认值均取 `MAX_SEARCH_CALLS`，`max_depth` 默认 2，范围为 0 至 5。地图最多读取 4 份 XML 地图文件，支持索引和 gzip 压缩文件。每次站点操作共用一个 `FETCH_TIMEOUT_MS` 时限，已取得的部分结果会随 `truncated` 状态返回。 [站点抓取规则](https://www.rfc-editor.org/rfc/rfc9309.html)

用量按网关密钥统计，从进程启动时累计。`web_fetch` 按网页读取次数计数，`upstream_requests` 记录发给渠道的实际请求，包含换密钥和渠道回退产生的尝试。通过 `MCP_USAGE_ADMIN_KEYS` 或后台网关密钥页可授权查看上游额度。Tavily、Firecrawl 和 Outcrawl 的额度来自接口，Keenable 和 TinyFish 分别显示组织可用余额和钱包余额。Brave、SerpSearch 的额度来自最近带额度信息的响应。`quota: null` 表示当前没有可读额度。同一账户或订阅的多枚密钥可能共享额度。Outcrawl 显示已记账积分余额，免费月度额度以服务的账单页为准。 [Tavily](https://docs.tavily.com/documentation/api-reference/endpoint/usage) · [Firecrawl](https://docs.firecrawl.dev/api-reference/endpoint/credit-usage) · [Outcrawl](https://outcrawl.ai/docs/billing/credits) · [Keenable](https://docs.keenable.ai/api-reference/billing) · [TinyFish](https://docs.tinyfish.ai/wallet) · [Brave](https://api-dashboard.search.brave.com/documentation/guides/rate-limiting) · [SerpSearch](https://serpsearch.com/docs#response-headers)

## 九个客户端

表中以 `https://gateway.example.org` 代表反向代理入口。使用 New API 的模型标识和网关已启用的 New API 令牌。要让网关在模型回合执行网页工具，所用上游模型及渠道必须支持普通函数调用。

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

## 项目结构与本地开发

| 目录 | 职责 |
| --- | --- |
| `apps/gateway/src/` | Node.js 网关，包含 HTTP 请求分流、New API 代理、联网工具、MCP、管理接口、SQLite 配置和运行统计。 |
| `apps/admin-web/src/` | Svelte 与 TypeScript 管理后台。登录、渠道、额度、网关密钥和运行状态按功能组织。 |
| `apps/admin-web/public/templates/` | 后台提供下载的 Excel 和 CSV 模板。 |
| `shared/` | 管理页面与导入接口共用的搜索渠道名称和说明。 |
| `test/`、`docs/` | 网关回归测试、设计和使用文档。 |

先在项目根目录运行 `npm ci`。改后台页面时，启动网关后另开终端运行 `npm run dev:admin`。按 Vite 输出的地址打开 `/gateway-admin/`。开发服务器把管理接口转发到本机 `8080` 端口，可通过 `GATEWAY_DEV_TARGET` 指向另一个本地网关地址。

`npm run build` 检查 Svelte 和 TypeScript 类型，生成后台静态文件。以网关进程提供后台时，构建后重启网关即可加载新资源。Docker 构建包含这个步骤，运行阶段由网关在 `/gateway-admin/` 提供页面。运行 `npm test` 会先构建后台，再验证生产资源路径和网关接口。

## 许可证

本项目采用 [MIT 许可证](./LICENSE)。
