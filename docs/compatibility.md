# 磁盘与协议兼容

升级到 Rust 版本后可以降级回旧版本，共享磁盘状态保持双向兼容：

| 状态 | 位置 | 说明 |
| --- | --- | --- |
| Registry 记录 | `<rpxDir>/registry.d/<uid>.json`（默认 `~/.stacks/rpx/registry.d/`） | 保留 camelCase 字段；读取旧字段，写入同样 schema；锁为同目录 `.registry.lock` |
| Registry 锁 | `<registryDir>/.registry.lock/owner.pid` | 与旧版相同的锁目录与 PID 文件 |
| Daemon 状态 | `<rpxDir>/daemon.state.json`、`daemon.pid` | 字段兼容，Rust 元数据放 sidecar |
| Control 协议 | `<rpxDir>/control.d/<id>.request.json` / `.result.json` | v2 请求/结果格式；支持 status/start/stop/restart/detach/reconcile/process-resources 等 |
| CA 与证书 | `~/.stacks/ssl/rpx-root-ca.crt/.key` | 复用旧版根 CA（`RPX_SSL_DIR` 可覆盖）；首次创建使用进程内互斥 + `<sslDir>/.ca-init.lock` 跨进程锁；域名 leaf 证书在内存中按 SNI 动态签发并缓存（有界 1024 项、到期前续期）；`--certs-dir` 提供的真实证书优先于动态签发 |
| /etc/hosts | `# rpx`、`# rpx:pid=<pid>`、`# Added by rpx` | 只清理带 rpx 标记或已死 PID 的条目；写入使用临时文件 + rename 原子替换并加跨进程锁 |
| macOS resolver | `dns-state.json` 与 `/etc/resolver/*` | daemon 运行期启动 UDP DNS 并按 registry 域名安装/更新 resolver 文件；`dns:reconcile` 与退出时清理旧条目；resolver 端口保持旧版 `15353` |
| 项目元数据 | `rpx.site.json`、`package.json#rpx` | 保留读取/兼容行为 |
| Dashboard | `<rpxDir>/dashboard.json` | 发布 management、sitePath 与 CA URL；管理台默认 host `auto`（优先绑定本机 LAN IPv4 提供 HTTPS，同端口附加 `127.0.0.1` 明文 HTTP 别名；无 LAN 地址时回退 wildcard HTTPS-only，端口冲突顺序回退），证书 SAN 覆盖本机地址与 `allowHosts`，并校验 Host/Origin |

Rust 实现不会向旧版共享 JSON 写入未知字段；新增状态使用单独文件。

## Rust 版实现说明与有意差异

以下条目说明 Rust 版的实现方式、平台差异或经批准的产品差异；已实现项不再按“未移植”处理：

- 开发 DNS：macOS 上 daemon 在共享 HTTPS 网关可用时按 registry 的 `to` 域名启动 `127.0.0.1:15353` UDP 应答器并安装/清理 `/etc/resolver/*`；registry 变化每秒同步一次（新增/删除域名、无域名时关闭并清状态）。非 macOS 与基线一致不启动应答器，域名解析以 `/etc/hosts` 为主。
- Linux 用户级 systemd 守护生命周期（`linux-user-systemd.ts`、`linux-user-daemon-lifecycle.ts`）：默认参数下 `daemon:start` 安装/启用 `rpx-daemon.service`，`daemon:stop/restart` 走 systemctl；任何自定义目录/端口/hostname/证书/workers/`--no-on-demand` 或 `--foreground` 仍使用 detach 后台进程。
- 管理台/站点面板的 HTML/CSS/JS 是从 TS 基线**逐字抽取**的静态模板（`crates/rpx/templates/`，Rust 侧 `include_str!` 只做占位符填充），响应体与基线逐字节一致（仅 uid/pid/时间戳/端口/版本等动态值不同），交互语义（搜索/复制/日志/依赖/启停/重启）在两侧一致；并实现 `status.json`、`resources.json`（仅 live pid 返回 200，否则 409 `target-unavailable`）、`log`（静态站点 404；managed 站点通过 SSE 推送日志尾）、`POST /api/sites/<uid>/action/<start|stop|restart|pin-upstream>`（要求 `X-RPX-Action: 1`，未知动作 404、非 POST 405、缺头 403；`pin-upstream` 的 `port=<n|auto>` 缺失/非法 400，未知 uid 404，pin 业务拒绝 400）与依赖编辑 `POST /deps`、`/api/sites/<uid>/deps`（alias 校验、selector 解析、dangling 保留、同 alias 替换、环检测、generation+1、无变化返回 `changed:false`；同样要求 `X-RPX-Action: 1`）。
- 集群 worker 模式已实现：`daemon:start --workers N --no-on-demand`（或 `RPX_WORKERS=N`）由 coordinator 启动 N 个 `--worker` 子进程，用 `SO_REUSEPORT` 共享 HTTPS 端口；worker 崩溃自动重启，coordinator 保留控制面、HTTP 重定向、dashboard 与主机名解析。`--workers > 1` 与按需管理/关闭 HTTPS 互斥，报错文案与基线一致。
- `--no-on-demand` 仅关闭 daemon 的按需休眠语义，不提供旧版独立的纯代理监督路径（批准差异 `DIV-007`）。
- 生产 gateway LAN 本地 CA 模式已实现 CLI 入口 `--local-ca-dir`/`--local-ca-hosts`/`--local-ca-ips`/`--local-ca-root-dir`/`--local-ca-validity-days`/`--local-ca-renew-before-days`/`--install-trust`/`--max-tls-contexts`（`--install-trust` 在 Linux/macOS/Windows 写入系统信任库，Linux/macOS 需要 root）。`stop/restart --scope-root` 已按基线校验目标 `cwd` 必须位于 canonical project root 内；`register --scope-root` 仍要求配合 `--config`。
- 负载均衡已实现轮询/加权/最少连接与主动健康检查（`loadBalancer.healthCheck`：默认关闭，`interval`/`timeout`/`healthyThreshold`/`unhealthyThreshold`/`path`），`from` 支持字符串数组并跳过不健康上游。
- 系统信任检测与自动修复已实现：Linux 按 SHA-256 指纹扫描系统信任目录，macOS 读取 System keychain 列表，Windows 按证书 CN 查询 `LocalMachine\Root`；daemon 启动时在证书未受信且 stderr 是终端时自动安装根 CA。显式 `--install-trust` 仍可用。TS 基线没有独立的 `scan` CLI、任意请求/响应头增删改配置或独立站点活动流端点；v0.13.1 的 `scan.ts` 是 per-route 请求体恶意扫描，已按用户确认列为批准裁剪（`DIV-006`）：Rust 只保留 registry `scan` 字段 round-trip，不执行扫描，请求原样转发。`imgx` 图像变换管线已按用户要求从 Rust 版移除：不再解析图片变换参数、不解码/缩放/重编码图片、不返回 `x-rpx-imgx` 头，也不再随二进制打包或调用 Bun/TypeScript 图像编码器。旧 registry 记录里的 `imgx` 字段仅为磁盘 round-trip 兼容而保留，不会生效。已实现子进程 loopback HTTP 端口发现、starting/failed/paused 占位页、boot 模式站点面板与按需异步启动。
- daemon 日志：所有 `Runtime::log` 与 crate 内的 stderr 诊断都经同一 console tee 写入 `<rpxDir>/daemon.log`（`[info]`/`[warn]`/`[error]` 标签、ISO 毫秒时间戳），并按 `RPX_DAEMON_LOG`/`RPX_DAEMON_LOG_MAX_BYTES`/`RPX_DAEMON_LOG_KEEP` 在写入前轮转。stdout/stderr 被重定向到 `/dev/null` 的 detach 进程同样落盘，前台仍镜像到终端。
- `rpx skill` 输出保留 Rust 发行版的启动方式（`cargo run -p rpx-cli --` / `target/release/rpx`）和 YAML 配置能力，因此正文与基线的 TS skill 文件不是逐字相同；命令集合、参数和运行语义以两边 `--help` 与差分用例为准。这是产品文档差异，不改变任何命令行为。
- 环境变量：已接入 `RPX_DIR`、`RPX_SSL_DIR`、`RPX_NODE`、`RPX_DISABLE_DASHBOARD`、`RPX_DAEMON_FOREGROUND`、`RPX_UPSTREAM_TIMEOUT`、`RPX_MAX_REQUEST_BODY_SIZE`、`RPX_TLS_HANDSHAKE_TIMEOUT`、`RPX_RESPONSE_BODY_TIMEOUT`、`RPX_MAX_UPSTREAM_CONNS`、`RPX_QUEUE_WAIT_MS`、`RPX_MAX_QUEUED`、`RPX_IDLE_TIMEOUT`、`RPX_CHECKOUT_IDLE_MS`、`RPX_REUSE_PORT`、`RPX_BIND_HOSTNAME`、`RPX_VERBOSE`、`RPX_WORKERS`、`RPX_DAEMON_LOG`、`RPX_DAEMON_LOG_MAX_BYTES`、`RPX_DAEMON_LOG_KEEP`、`RPX_SITE_HOST`、`RPX_SITE_URL`、`RPX_MAX_WS_PENDING_BYTES`。WebSocket 升级时会把 hyper 预读的客户端字节按该上限（默认 8 MiB）检查，超限按基线关闭连接；`RPX_TLS_RELOAD_STRATEGY` 同样是 Bun 限制的产物（Bun 无法热换 SNI 证书，只能重启/重建 listener），Rust 的 rustls SNI resolver 原地热换，因此该开关无对应语义。`RPX_BYPASS_CONNECTION_TEST` 针对 TS 的库级 `start()` 预检，Rust CLI 没有这个入口。`RPX_ALLOW_ROOT_SITES` 与基线一致：Linux/macOS 上 root daemon 默认按 `SUDO_UID`/`SUDO_GID` 降权 spawn 站点子进程，拿不到调用用户时拒绝 spawn，除非显式设为 `1`。降权通过内部 launcher 在 exec 前执行 `setgroups`/`setgid`/`setuid`：Linux 会清空附加组，macOS 因 `nix` 未暴露 `setgroups` 仍继承 daemon 的附加组。注意：没有 `SUDO_UID`/`SUDO_GID` 的 root daemon（systemd system unit、容器内 root、root shell 直接启动）升级后默认拒绝启动 managed 站点，需设置 `RPX_ALLOW_ROOT_SITES=1` 才允许以 root 启动。
- `daemon:start --certs-dir` 现已驱动共享开发 listener：按 `<domain>.crt/.key`（通配符使用 `_wildcard.<apex>.crt/.key`）匹配 SNI，未命中时回退本地 CA 动态签发；生产证书仍推荐 `rpx gateway --certs-dir` 或 fragment `productionCerts`。
- 生产 gateway 的 ACME webroot 已按基线实现：`<webroot>/<token>` 扁平读取、token 仅允许 base64url 单段、未命中在启用 `onDemandTls` 时返回 404 `challenge not found`，否则回落到 HTTPS 301。
- 生产 gateway 的按需 ACME 已实现：fragment `onDemandTls`（`allowedSuffixes`/`email`/`staging`/`certsDir`；基线 merge 不读取 `enabled`，只有至少一个 suffix 才启用）首次明文命中受控域名时，用 `instant-acme` 走 http-01 下单；token 暂存在内存并由 `:80` listener 以 `text/plain` 返回，签发后的 `<host>.crt/.key` 写入 certsDir 并热装进 SNI resolver，账号凭据持久化在 `acme-account.json`（instant-acme 的 credentials 格式），同时写出基线共享的 `acme-account.key`（0600），失败按 60s 负缓存。受控域名必须是带点的 FQDN，IP/裸单段/通配符不会触发签发。

## 协议与转发行为对齐（Rust 实现）

- **管理台页面模板**：仪表盘、站点面板（boot/starting/failed/paused/ready）、`/trust` 与三个占位页由 TS 基线模板**逐字复制**而来（`tests/parity/tools/extract-templates.mjs` 按运行时求值抽取，避免转义折叠产生差异；资产 26 个 + `manifest.json`，头部 provenance 注释在渲染前剥离），模板哈希纳入 `baseline.lock.json`，`just parity-templates` 在基线漂移时失败。Rust 侧只做单趟占位符替换（插入值不重扫、未知占位符 panic），手写 HTML/CSS/JS 常量已全部删除。验收方式是响应体字节比对（`just parity-pages`：同 fixture 取两侧原始字节，只规范化真正的动态值；bootstrap JSON 走结构比较且字段集合必须一致），不再使用截图 golden / 像素阈值 / DOM digest / computed style。
- **管理台安全**：管理台仪表盘、站点面板与 `/trust` 页对 uid/host/url/状态等插值做 HTML 转义，内联脚本值额外做 JS 字符串转义；`Host` 放行集由显式 `management.host`（含 `localhost` 别名）、回环名/地址、本机接口 IP 与 `allowHosts` 组成；`allowHosts` 仅用于 Host 守卫，不再发布到 `dashboard.json` 的 URL 列表。
- **Host 匹配**：回环/通配形态（`127.0.0.x`、`0.0.0.0`、`::`、`[::]`、`::1`、`[::1]`、`*.localhost`）按规范解析；其余按严格 IP 解析与主机名比较，有意不采用 TS 的 `127.` 字符串前缀匹配，避免 `127.evil.com` 被误判为本机回环（批准差异 `DIV-008`）。
- **上游超时**：`RPX_UPSTREAM_TIMEOUT` 以**秒**为单位解析并作为请求超时；未设置、`0`、负数或非法值表示禁用超时（与旧版秒制及 `<= 0` 语义一致）。连接超时与响应体空闲超时分别由 `RPX_TLS_HANDSHAKE_TIMEOUT`/`RPX_RESPONSE_BODY_TIMEOUT`（毫秒）控制。
- **响应体**：不再对上游响应施加 100MB 截断上限，响应体流式透传（仅有每帧空闲超时）。普通上游响应去掉 `content-length` 并以 chunked 输出；HTTP/1.0 上游在 `content-length` 可缓冲且首帧已就绪时保留 `content-length`；上游自带 `Content-Encoding` 且声明长度与响应体精确匹配时保留 `content-length`；代理侧 gzip 压缩产生的流式响应按 chunked 输出，与基线 Bun `Response` 的分帧一致。请求体仍受 `RPX_MAX_REQUEST_BODY_SIZE` 限制。
- **上游连接池**：使用 `hyper-util` legacy client 的连接池复用 keep-alive 上游连接（30s idle、每 host 256 个 idle），不再每个请求手写 TCP/TLS handshake；请求级超时、`RPX_MAX_UPSTREAM_CONNS` 准入与 503 `retry-after: 1` 语义保持不变。
- **Dashboard QR**：`qrcode` crate 负责字节模式编码、纠错与 Unicode 半块渲染；Rust 侧只选择 1 模块 quiet zone，不再复算 `qrcode-terminal` 的 mask 评分。终端 QR 仍可直接扫描，但矩阵不保证与基线逐字节一致。
- **WebSocket**：透传隧道无固定总时长/空闲硬超时；出站过滤只保留必需的升级头（`Upgrade`、`Connection`、`Sec-WebSocket-*`），并剥离其他 hop-by-hop 头（含 `proxy-connection`）。与 TS 的“终结式 WebSocket 客户端”不同，Rust 保持原始握手透明隧道（批准差异 `DIV-009`）。
- **路由与静态**：主路由与 gateway 均支持通配符主机（精确优先、最长后缀优先、不匹配裸 apex）；`cleanUrls` 对 `/x.html` 返回 301 到相对 `/x`（含 query），覆盖 proxy/gateway；`dotfiles` 默认 `deny`（仅显式 `allow` 放行，`.well-known` 始终例外）；静态资源 `no-cache` + charset；`..` 路径归一化；站点面板前缀下 `/favicon.ico`（`Sec-Fetch-Dest: image` 且同面板 `Referer`）返回 204 吸收，其他请求正常转发。静态文件响应由 `tower-http::ServeFile` 负责文件 I/O 与单段 Range 切片：GET/HEAD 支持 `Range` 206/416、`If-None-Match`/`If-Modified-Since` 304，其他方法 405；弱 ETag、`Last-Modified`、`Cache-Control` 与候选路径 MIME 仍按基线生成。多段 Range 与非法 Range 按基线回退为 200 全量。
- **压缩**：请求 `Accept-Encoding: gzip` 的可压缩文本响应按上游帧流式 gzip 输出（对应 TS `CompressionStream('gzip')` 的流式管线；Rust 每帧 sync-flush，首字节更早、体积略增，大响应不再缓冲整包），剥离 `Content-Length`/`MD5`/`Digest`/`Accept-Ranges`；强 `ETag` 弱化为 `W/...` 保留（已是弱 ETag 或空值则原样保留），与 TS `compressResponseForClient` 一致。
- **运行时与占位页**：managed 服务未固定上游端口时扫描子进程树实际监听的 loopback HTTP 端口（Linux `/proc`、macOS `lsof`/`ps`）并做 HTTP 探活，按路由注入 `PORT`（或声明的 `portEnv`）以及 `RPX_SITE_HOST`/`RPX_SITE_URL`，不再注入自造的 `RPX_PORT`；Linux 端口发现会排除 daemon 自身已持有、被子进程继承的非 CLOEXEC socket（Bun listener 默认 CLOEXEC，因此 TS 基线看不到这些 fd，这是运行时安全护栏而非额外产品规则）；按需 web 服务异步启动，提供 503 starting（`Retry-After: 2` + 自动刷新）、502 failed（日志尾 + 下次请求重试）、503 paused（超过 `maxAutoStartServices`）占位页与 `Accept: text/html` 的 boot 模式站点面板；状态包含 `sleeping`/`starting`/`running`/`failed`/`active`。
- **多 HTTP 上游选择**：未固定 `upstreamPort` 的单后端 managed 服务会并发探测进程树的所有 loopback TCP listener（单次 1500ms、失败重试 150ms、响应体最多读 2048 字节、最多 20 次重定向），按 `GET /` 结果分类为 `web`/`json`/`other`。启动时等待候选集合稳定（1.5 秒 settle；同一候选集重复且出现决定性后端、或 pin 已确认归属、或 settle 到期才继续），`web` 选 HTML、`api` 选 JSON、同类取最低端口；全失败时保留 raw listener 作为 `probed:false` 的回退候选。ready 后 watcher 每 3 秒复查 60 秒，应用端口晚出现时热切换，退化重扫保持原自动端口不漂移。pin 以 runtime 字段 `pinnedUpstreamPort` 持久化，启动/ready 后都会用原始 listener 集合验证归属；60 秒内未确认或确认被其它进程占用时清除并重新发现，sleeping 服务只写 pin 不发布死端口。dashboard 的 `upstreams` 仅存在于站点 DTO（control status 用 `#[serde(skip)]` 保持严格 schema），pin 动作支持 `/__rpx__` 与 `/api/sites/<uid>/action/pin-upstream`。
- **管理台 API**：保留旧 `/api/*` 兼容路由，并新增 TS 风格 `/status.json`、`/resources.json`、`/api/sites/<uid>/status.json`、`/resources.json`、`/log`、`/deps`（POST 依赖编辑）、`/action/<verb>`；`/ca.crt` 返回 `cache-control: no-store`。
- **CLI JSON 契约**：`--json` 下错误信封写入 stdout（`{"ok":false,"code":...,"message":...}`，非 JSON 模式走 stderr）；批量配置注册返回行数组；`inspect --json` 的 `services` 为数组；locator 优先解析为 `resolved`，否则回退 `requested`。

