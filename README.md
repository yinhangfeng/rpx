# rpx

`rpx` 是一个本地开发反向代理、服务守护进程与开发网关。当前仓库是完整的 Rust 重写版本，使用 Rust 2024 edition（MSRV 1.89），并与旧版 TypeScript 实现保持磁盘状态与协议双向兼容。

主要能力：

- **本地 HTTPS**：首次启动生成并复用根 CA，按 SNI 动态签发域名证书；支持 `--certs-dir` 优先加载真实 PEM 证书；
- **域名与端口路由**：共享 80/443 监听、`Host`/SNI 路由、最长路径前缀匹配，以及 loopback HTTP/HTTPS、固定端口或自动端口的专用 listener；
- **按需服务**：登记开发服务后按需启动、空闲休眠、访问唤醒，支持依赖编排与环境变量模板；
- **反向代理**：WebSocket 透传、流式请求/响应体、大小上限与逐帧空闲超时、重定向、静态目录、SPA fallback、路径重写与 Basic Auth；
- **生产网关**：合并 `<sitesDir>/*.json` fragment，支持自定义域名证书、ACME challenge、Origin Guard 与热加载；
- **安全防护**：Dashboard 默认监听 `127.0.0.1` 并校验 `Host`/`Origin`，`/etc/hosts` 原子写入加跨进程锁，Basic Auth 常量时间比较，静态路径防目录逃逸；
- **兼容旧项目**：主配置为 `rpx.config.yaml`/`.yml`；旧版 `rpx.config.ts` 通过系统 Node.js 执行兼容；保留旧版 registry、daemon state、control v2、CA 路径与 hosts 标记。

## Fork 相对上游增加的能力

本仓库 fork 自 `stacksjs/rpx`。除上游已有的单/多代理、HTTPS、静态文件与生产 gateway 外，本 fork 主要增加了：

- **托管服务与身份模型**：服务拥有不可变随机 `uid` 与可选 `id`，支持按 uid/前缀、id、hostname、公共端口或 cwd key 定位；区分持久与临时服务，状态为 `sleeping`、`starting`、`running`、`failed` 或 `active`，并提供 `register` / `start` / `stop` / `restart` / `unregister` 完整生命周期。
- **daemon 控制面与专用 listener**：共享 80/443 hostname 路由之外，可为单个服务分配 loopback HTTP/HTTPS、固定端口、自动端口或 `upstream` 端口 listener；daemon 使用 control v2 协议、单实例 pid 锁与空闲休眠/访问唤醒；另支持 Linux 用户级 systemd 守护（默认参数）、macOS 运行期 DNS resolver 与集群 worker（`--workers N --no-on-demand`）。
- **按需服务端口发现**：未固定 `upstreamPort` 时扫描子进程树监听的 loopback 端口并做 HTTP 探活分类（web/api），候选稳定后自动选择、就绪后 60 秒内热切换，Dashboard 可手动 pin（`pinnedUpstreamPort`）。
- **项目配置与批量操作**：以 `rpx.config.yaml`/`.yml` 为主配置格式，并兼容旧版 `rpx.config.ts`；支持 `register/start --config` 批量处理、`--ref` 选择配置项及其依赖、`--force` 整份原子替换定义、`config:resolve --json` 只读解析，以及 `dependsOn` 依赖声明。
- **管理台与可观测性**：提供 Dashboard 管理控制台（服务状态、start/stop/restart、pin upstream、依赖编辑、`/config` 项目视图、`/api/status`、`/api/services`、`/ca.crt`、`/trust`，带 Host/Origin 校验）、严格只读的 `inspect --json` 稳定信封、服务日志 `logs` 与进程树资源统计 `ps`。
- **网关与安全增强**：生产 gateway 支持按需 ACME（http-01）、本地 CA LAN 模式、`--install-trust` 与系统信任检测/自动修复、多上游负载均衡与主动健康检查。
- **Rust 重写与独立发行**：核心与服务迁移为三 crate Rust workspace（MSRV 1.89），CLI 以预编译二进制 + npm 平台子包分发，不再依赖 Bun 或 JS 运行时；仅 `rpx.config.ts` 兼容路径可选调用系统 Node.js。

少量有意差异（如 `imgx` 图像变换已移除、registry 的 `scan` 字段仅保留 round-trip 不执行扫描、`rpx skill` 文本不同）及完整兼容边界见 [docs/compatibility.md](docs/compatibility.md)。

## 安装

> 0.14 系列当前为 alpha 预发布：npm 的 `latest` 仍指向旧版 0.13.1，crates.io 也只有预发布版本，安装时需显式指定。

通过 crates.io 安装：

```bash
cargo install rpx-cli --version 0.14.0-alpha.6
```

通过 npm 安装预编译二进制：

```bash
npm install -g @vuact/rpx@alpha
```

从源码构建（需要 Rust 1.89+）：

```bash
cargo build --release --locked
install -m 0755 target/release/rpx ~/.local/bin/rpx

# 或者直接使用仓库脚本
bash scripts/install-local.sh
```

npm 平台子包覆盖 Linux x64/arm64 与 macOS x64/arm64；主包声明 `os: ["darwin", "linux"]`、`cpu: ["x64", "arm64"]`，不支持 Windows 原生安装，其他平台可从 GitHub Release 下载对应压缩包或从源码构建。npm 包 `@vuact/rpx` 提供 `rpx` 与 `reverse-proxy` 两个 bin。

## 快速开始

```bash
# 1. 启动 daemon（默认后台运行）
rpx daemon:start

# 2. 登记并启动一个服务：把 app.localhost 代理到本地开发进程
rpx start --to app.localhost -- node server.js

# 3. 查看服务并访问
rpx sites --json
curl -k --resolve app.localhost:443:127.0.0.1 https://app.localhost/
```

默认状态目录为 `~/.stacks/rpx`，根 CA 位于 `~/.stacks/ssl`（可用 `RPX_DIR`、`RPX_SSL_DIR` 覆盖）。

也可以按项目配置批量登记：

```bash
rpx config:resolve --json
rpx register --config rpx.config.yaml
rpx start --config rpx.config.yaml
rpx start --config rpx.config.yaml --ref web
```

## 配置

主配置格式为 `rpx.config.yaml`（也支持 `.yml`）。发现顺序：

1. 命令行显式传入的配置路径；
2. 当前目录的 `rpx.config.yaml`；
3. 当前目录的 `rpx.config.yml`；
4. 当前目录的 `rpx.config.ts`（通过系统 `node` 加载默认导出对象）。

同一目录同时存在 YAML 与 TS 配置会直接报错。相对 `cwd` 以配置文件所在目录为基准。

```yaml
sites:
  - ref: web
    id: web
    cwd: .
    cwdKey: web
    to: web.localhost
    command: [pnpm, dev]
    env:
      VITE_API_BASE: "${api.url}"
    idleTimeout: 15m

  - ref: api
    cwd: ../api
    cwdKey: api
    serviceType: api
    listen:
      protocol: http
      address: 127.0.0.1
      port: auto
    command: [pnpm, dev]
    dependsOn:
      - ref:db
```

旧版 `rpx.config.ts` 仍可用系统 Node.js 执行，导出对象结构与 YAML 一致：

```ts
export default {
  sites: [
    { ref: 'web', cwd: '.', cwdKey: 'web', to: 'web.localhost', command: ['pnpm', 'dev'] },
  ],
}
```

机器级配置位于 `<rpxDir>/config.json`（daemon 端口、Dashboard 管理台等）。完整字段说明见 [docs/config.md](docs/config.md)。

## 常用命令

| 命令 | 作用 |
| --- | --- |
| `rpx start [--to <host>] -- <cmd...>` | 创建并启动服务；或 `start <selector>` 启动已有定义 |
| `rpx start --config <file> [--ref <ref>]` | 按项目配置登记并启动 |
| `rpx register -- <cmd...>` | 仅登记持久服务定义 |
| `rpx stop <selector>` / `rpx restart <selector>` | 停止 / 重启服务 |
| `rpx unregister <selector>` | 删除持久服务定义 |
| `rpx sites [selector] [--running] [--json]` | 列出或查看服务 |
| `rpx inspect [selector] --json` | 只读查看 daemon 与服务运行状态 |
| `rpx logs <selector> [--follow]` | 查看服务日志 |
| `rpx ps [selector] [--json]` | 查看 daemon 或服务进程树资源占用 |
| `rpx daemon:start` / `daemon:stop` / `daemon:restart` / `daemon:status` | 管理共享 daemon |
| `rpx config:resolve [--ref <ref>] --json` | 只读解析配置并对照 registry 输出身份 |
| `rpx dns:reconcile` | 清理 daemon 退出后的 DNS 覆盖 |
| `rpx dashboard [--json] [--open] [--config <file>]` | 查看管理控制台 / 项目页（`/config`）地址 |
| `rpx gateway --sites-dir <dir>` | 启动生产网关 |
| `rpx skill` | 输出内置 AI 使用说明 |

除 `gateway`、`version`、`skill` 外，命令都支持 `--rpx-dir` / `--registry-dir` 覆盖状态目录；selector 支持 uid/唯一前缀、id、hostname、公共监听端口与 cwd。常用环境变量：

- `RPX_DIR` / `RPX_SSL_DIR`：状态目录与共享证书目录；
- `RPX_NODE`：执行 `rpx.config.ts` 的 Node 可执行文件；
- `RPX_UPSTREAM_TIMEOUT`：上游请求超时（**秒**；未设置、`0`、非法值禁用，超时返回 504）；
- `RPX_RESPONSE_BODY_TIMEOUT` / `RPX_TLS_HANDSHAKE_TIMEOUT`：上游响应体逐帧空闲与入站 TLS 握手超时（毫秒）；
- `RPX_MAX_REQUEST_BODY_SIZE`：请求体上限（字节，默认 100MB；响应体不设总上限）。

完整列表见 [docs/api-reference.md](docs/api-reference.md)。

## 磁盘与协议兼容

Rust 版本与旧版 TS 版本共享以下磁盘状态，升级后可以降级：

- `<rpxDir>/registry.d/` 下的服务记录、`.registry.lock` 目录锁；
- `<rpxDir>/daemon.state.json`、`daemon.pid`、`dashboard.json` 与 `control.d/` 请求/结果文件；
- `~/.stacks/ssl/` 下的 `rpx-root-ca.crt` / `.key`、域名证书与 `--certs-dir` 证书目录；
- `/etc/hosts` 中的 `# rpx`、`# rpx:pid=` 与旧版 `# Added by rpx` 标记；
- `dns-state.json` 与 `/etc/resolver/*`（macOS 运行期 DNS）；
- 项目文件 `rpx.site.json` 与 `package.json` 的 `rpx` 字段。

Rust 专属元数据写入 sidecar 或单独文件，不向旧版共享 JSON 添加未知字段。当前已知差异：`imgx` 图像变换已移除，registry 的 `scan` 字段仅保留 round-trip 不执行请求体扫描，`rpx skill` 文档文本与基线不同；其余兼容边界与实现说明详见 [docs/compatibility.md](docs/compatibility.md)。

## 开发

本仓库按三层组织 workspace crate（另有不发布的 `crates/parity` 差分测试工具），依赖方向严格单向：

- `crates/rpx-core`：纯领域与兼容 DTO，不依赖文件系统/环境变量/进程；
- `crates/rpx-storage`：状态目录、原子写入、项目配置发现与机器配置加载等磁盘适配层；
- `crates/rpx`（crate 包名 `rpx-cli`）：库与二进制，包含 CLI、daemon/runtime、代理与生产 gateway、TLS/CA、control 协议、Dashboard。

工作流使用严格的 workspace lint 与本地 `just`：

```bash
just check        # fmt-check + clippy + doc + nextest + doctest + deny + typos + taplo
just lint         # cargo clippy --workspace --all-targets --all-features -- -D warnings
just test         # cargo nextest run --workspace --all-features
```

无法访问 crates.io 时可使用镜像：

```bash
export CARGO_SOURCE_CRATES_IO_REPLACE_WITH=rsproxy-sparse
export CARGO_SOURCE_RSPROXY_SPARSE_REGISTRY='sparse+https://rsproxy.cn/index/'
```

更多文档：

- [使用说明](docs/usage.md)
- [配置参考](docs/config.md)
- [CLI 与环境变量](docs/api-reference.md)
- [生产 Gateway](docs/gateway.md)
- [磁盘与协议兼容](docs/compatibility.md)
- [架构说明](docs/architecture.md)
- [发布流程](docs/releasing.md)