# rpx

`rpx` 是一个本地开发反向代理、服务守护进程与开发网关，现已完整重写为 Rust。
它提供：

- 本地 HTTPS：首次启动生成并复用根 CA，按域名动态签发证书；
- 域名路由：共享 80/443 监听、`Host`/SNI 路由、最长路径前缀匹配；
- 按需服务：登记开发服务后按需启动，空闲自动休眠，访问时再次唤醒；
- 专用 listener：loopback HTTPS/HTTP、固定端口、`auto` 或 `upstream` 端口；
- 静态目录、SPA fallback、路径重写、Basic Auth、重定向、WebSocket 透传；
- 生产 gateway：合并 `<sitesDir>/*.json` fragment，支持自定义域名证书、ACME challenge、Origin Guard；
- 与旧版双向兼容的磁盘状态（registry、daemon state、控制协议、hosts 标记、CA 路径等）。

## 安装

从源码构建：

```bash
cargo build --release
install -m 0755 target/release/rpx ~/.local/bin/rpx
# 或者
bash scripts/install-local.sh
```

npm 包 `@vuact/rpx` 通过平台子包分发预编译二进制；也可以直接从 GitHub Release 下载对应平台压缩包。

## 快速开始

```bash
# 1. 启动 daemon（默认后台运行；本地 CA 位于 ~/.stacks/ssl）
rpx daemon:start

# 2. 登记并启动一个服务：把 app.localhost 代理到本地开发进程
rpx start --to app.localhost -- node server.js

# 3. 查看服务
rpx sites --json
curl -k --resolve app.localhost:443:127.0.0.1 https://app.localhost/
```

也可以登记项目配置中的全部站点：

```bash
rpx start --config rpx.config.yaml
rpx start --config rpx.config.yaml --ref web
rpx config:resolve --json
```

## 配置

主配置格式为 `rpx.config.yaml`（也支持 `rpx.config.yml`）。配置发现顺序：

1. 命令行显式传入的配置路径；
2. 当前目录的 `rpx.config.yaml`；
3. 当前目录的 `rpx.config.yml`；
4. 当前目录的 `rpx.config.ts`（兼容旧项目：通过系统 `node` 加载并输出 JSON）。

同一目录同时存在 YAML 和 TS 配置会直接报错，避免歧义。相对 `cwd` 以配置文件所在目录为基准。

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

旧版 `rpx.config.ts` 仍可用系统 Node.js 执行，导出对象结构与 YAML 一致（默认导出对象包含 `sites` 数组）：

```ts
export default {
  sites: [
    { ref: 'web', cwd: '.', cwdKey: 'web', to: 'web.localhost', command: ['pnpm', 'dev'] },
  ],
}
```

完整字段与机器级配置说明见 [docs/config.md](docs/config.md)。

## 常用命令

| 命令 | 作用 |
| --- | --- |
| `rpx start [--to <host>] -- <cmd...>` | 创建并启动服务；或 `start <selector>` 启动已有定义 |
| `rpx register -- <cmd...>` | 仅登记持久服务定义 |
| `rpx stop <selector>` / `rpx restart <selector>` | 停止 / 重启服务 |
| `rpx unregister <selector>` | 删除持久服务定义 |
| `rpx sites [--json] [--running]` | 列出服务；指定 selector 返回单条 |
| `rpx inspect [selector] --json` | 只读查看 daemon 与服务运行状态 |
| `rpx logs <selector> [--follow]` | 查看服务日志 |
| `rpx ps [selector] [--json]` | 查看 daemon 或服务进程树资源占用 |
| `rpx daemon:start` / `daemon:stop` / `daemon:restart` / `daemon:status` | 管理共享 daemon |
| `rpx config:resolve [--ref <ref>] --json` | 只读解析配置并对照 registry 输出身份 |
| `rpx dns:reconcile` | 清理 daemon 退出后的 DNS 覆盖 |
| `rpx dashboard [--json] [--open]` | 查看管理控制台 URL |
| `rpx gateway --sites-dir <dir>` | 启动生产网关 |
| `rpx skill` | 输出内置 AI 使用说明 |

所有命令支持 `--rpx-dir` / `--registry-dir` 覆盖状态目录；selector 支持 uid/唯一前缀、id、hostname、公共监听端口与 cwd。

## 磁盘状态兼容

Rust 版本与旧 TS 版本共享以下磁盘状态，升级后仍可降级：

- `~/.stacks/rpx/`（或 `RPX_DIR`）下的 registry、daemon state、pid、dashboard、control.d、sites 日志等 JSON/状态文件；
- `~/.stacks/ssl/` 下的 `rpx-root-ca.crt` / `.key`、共享 leaf 与按域名证书；
- `/etc/hosts` 中的 `# rpx`、`# rpx:pid=` 与旧版 `# Added by rpx` 标记；
- 项目文件 `rpx.site.json` 与 `package.json` 的 `rpx` 字段；
- 旧版 control 协议请求/结果文件（`<rpxDir>/control.d/`）。

Rust 专属元数据写入 sidecar，不向旧版共享 JSON 添加未知字段。详见 [docs/compatibility.md](docs/compatibility.md)。

## 开发

本仓库工程基建参考 `~/work/abx`，使用严格的 Rust workspace lint 与本地 `just` 工作流：

```bash
just check        # fmt-check + clippy + doc + test + deny + typos + taplo
just lint         # cargo clippy --workspace --all-targets --all-features -- -D warnings
just test
```

当前环境无法访问 crates.io 时可使用镜像：

```bash
export CARGO_SOURCE_CRATES_IO_REPLACE_WITH=rsproxy-sparse
export CARGO_SOURCE_RSPROXY_SPARSE_REGISTRY='sparse+https://rsproxy.cn/index/'
```

架构概览：

- `crates/rpx-core`：配置解析/归一化、服务身份与 registry schema、机器配置、hosts/resolver/证书路径辅助、磁盘状态格式；
- `crates/rpx`：CLI、daemon 生命周期、runtime 进程监督、HTTP/HTTPS 代理、TLS/CA、control 协议、生产 gateway、Dashboard。

更多文档：

- [使用说明](docs/usage.md)
- [配置参考](docs/config.md)
- [Gateway](docs/gateway.md)
- [磁盘兼容](docs/compatibility.md)
- [CLI 参考](docs/api-reference.md)
- [发布流程](docs/releasing.md)
