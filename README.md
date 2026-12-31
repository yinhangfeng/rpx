# rpx

面向多项目、多 worktree 和多 agent 并行开发的本地 / 远程开发服务网关。

一条命令把本地开发服务挂到 HTTPS 域名下：共享 80/443、自动签发本地证书、按访问启动、空闲休眠、自动 gzip，并用 Dashboard 统一管理服务和进程。

## 典型场景

- **多项目 / 多 worktree 并行开发**：每个项目或 worktree 使用独立 hostname，共享 80/443，不需要手工分配端口或维护 hosts；也可以给单个服务分配专用 listener。
- **AI agent 并行开发**：每个 agent 启动的 dev server 都登记为受管服务，按需启动、空闲休眠、可停止/注销，减少端口占用和资源泄漏；`sites`、`inspect`、`logs`、`ps` 方便脚本查询和回收状态。
- **远程开发服务器**：通过 HTTPS 域名访问前端服务，本地 CA 自动签发域名证书（或加载自有 PEM 证书）解决使用非 localhost 域名时的安全上下文问题；文本响应自动 gzip，配合流式转发和 WebSocket/SSE 透传改善局域网访问体验。

## 核心能力

- **HTTPS 域名与端口路由**：首次启动生成并复用根 CA，按 SNI 动态签发域名证书；支持 `--certs-dir` 优先加载真实 PEM 证书、共享 80/443 监听、`Host`/SNI 路由、最长路径前缀匹配，以及 loopback HTTP/HTTPS、固定端口或自动端口的专用 listener。
- **按需服务与资源回收**：服务拥有不可变随机 `uid` 与可选 `id`，支持 `register` / `start` / `stop` / `restart` / `unregister` 完整生命周期、空闲休眠、访问唤醒、依赖编排（`dependsOn`）与环境变量模板；未固定 `upstreamPort` 时扫描子进程树监听端口并做 HTTP 探活分类，候选稳定后自动选择并支持 Dashboard 手动 pin。
- **开发代理与性能**：WebSocket 透传、SSE、流式请求/响应体、大小上限与逐帧空闲超时、重定向、静态目录、SPA fallback、路径重写与 Basic Auth；对声明支持 gzip 的客户端流式压缩文本响应。
- **Dashboard 与可观测性**：管理控制台提供 start/stop/restart、pin upstream、依赖编辑、`/config` 项目视图、`/api/status`、`/api/services`、`/ca.crt`、`/trust`（默认监听 `127.0.0.1`，校验 Host/Origin）；另提供只读 `inspect --json`、服务日志 `logs` 与进程树资源统计 `ps`。
- **配置与批量操作**：主配置为 `rpx.config.yaml`/`.yml`，旧版 `rpx.config.ts` 通过系统 Node.js 兼容；支持 `register/start --config` 批量处理、`--ref` 选择配置项及其依赖、`--force` 整份原子替换、`config:resolve --json` 只读解析，以及按 uid/前缀、id、hostname、公共端口或 cwd key 定位服务。
- **生产网关与安全**：`rpx gateway --sites-dir <dir>` 合并 `<sitesDir>/*.json` fragment，支持自定义域名证书、按需 ACME（http-01）、本地 CA LAN 模式、`--install-trust` 与系统信任检测、多上游负载均衡与主动健康检查、Origin Guard 与热加载；另有 `/etc/hosts` 原子写入与跨进程锁、Basic Auth 常量时间比较、静态路径防目录逃逸等防护。
- **运行形态**：单实例 daemon（pid 锁 + control v2 控制面）；支持 Linux 用户级 systemd 守护（默认参数）、macOS 运行期 DNS resolver 与集群 worker（`--workers N --no-on-demand`）。

## 架构

```mermaid
flowchart TB
    subgraph Clients["访问方"]
        Browser["浏览器 / API 客户端"]
        Agent["AI Agent / CLI"]
    end

    subgraph Entry["入口层"]
        Shared["共享监听 80 / 443<br/>Host / SNI 路由"]
        Dedicated["专用 listener<br/>loopback / 固定 / 自动端口"]
    end

    subgraph Daemon["rpx daemon（单实例共享）"]
        Proxy["代理层<br/>HTTPS · WebSocket · SSE · gzip · 静态文件"]
        Runtime["服务运行时<br/>按需启动 · 空闲休眠 · 端口发现 · 依赖编排"]
        Control["控制面<br/>control v2 · Dashboard · logs · ps"]
        TLS["TLS / CA<br/>本地根 CA · SNI 动态证书"]
    end

    subgraph Projects["项目 / worktree"]
        Web["web dev server"]
        API["api dev server"]
        Deps["依赖服务"]
    end

    Registry["registry.d / daemon.state.json"]
    Config["rpx.config.yaml / .ts"]
    Certs["CA 与证书目录"]

    Browser -->|HTTPS 域名| Shared
    Browser -->|专用端口| Dedicated
    Browser -->|Dashboard| Control
    Agent -->|CLI / control v2| Control
    Shared --> Proxy
    Dedicated --> Proxy
    Proxy -->|按需唤醒 / 转发| Runtime
    Proxy --> TLS
    Control --> Runtime
    Control --> Registry
    Proxy --> Registry
    Runtime --> Web
    Runtime --> API
    Runtime --> Deps
    Runtime --> Config
    TLS --> Certs
```

请求先进入共享监听或专用 listener，由代理层按 hostname 和路径匹配找到受管服务；服务未运行时由运行时按需启动，空闲后休眠。CLI 和 Dashboard 通过控制面修改服务定义、查询状态和日志；registry、daemon 状态、配置与证书目录落在磁盘上。生产网关 `rpx gateway` 是独立入口，复用代理与 HTTP/TLS 能力，读取 `<sitesDir>/*.json`，不经过开发 daemon 的按需服务运行时。

## 安装

通过 crates.io 安装：

```bash
cargo install rpx-cli
```

通过 npm 安装预编译二进制：

```bash
npm install -g @vuact/rpx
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

## 生产网关

开发 daemon 解决本地服务的按需访问；需要把多个站点作为生产入口时，使用独立的生产网关：

```bash
rpx gateway --sites-dir <dir>
```

它合并 `<sitesDir>/*.json` fragment，支持自定义域名证书、按需 ACME（http-01）、本地 CA LAN 模式、Origin Guard、多上游负载均衡与主动健康检查，并支持热加载。详见 [docs/gateway.md](docs/gateway.md)。

## Rust 重写与旧版兼容

本仓库 fork 自 `stacksjs/rpx`，当前为完整的 Rust 重写版本（Rust 2024 edition，MSRV 1.89），不依赖 Bun 或 JS 运行时；仅 `rpx.config.ts` 兼容路径可选调用系统 Node.js。CLI 以预编译二进制 + npm 平台子包分发。

Rust 版本与旧版 TypeScript 实现保持磁盘状态与协议双向兼容，升级后可以降级：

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
