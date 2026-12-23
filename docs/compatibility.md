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
| macOS resolver | `dns-state.json` 与 `/etc/resolver/*` | 仅 `dns:reconcile` 清理旧条目；Rust 运行期不启动 UDP DNS 服务、不安装 resolver 文件（见下方裁剪清单），resolver 模板端口保持旧版 `15353` |
| 项目元数据 | `rpx.site.json`、`package.json#rpx` | 保留读取/兼容行为 |
| Dashboard | `<rpxDir>/dashboard.json` | 发布 management、sitePath 与 CA URL；管理台默认 host `auto`（绑定 `0.0.0.0`，同端口 HTTPS + loopback 明文 HTTP，端口冲突顺序回退）并校验 Host/Origin |

Rust 实现不会向旧版共享 JSON 写入未知字段；新增状态使用单独文件。

## Rust 版已明确裁剪/未移植的旧能力

以下旧能力在当前 Rust 实现中不提供（记录字段/磁盘文件仍会原样保留以免破坏兼容）：

- macOS 运行期 DNS：不监听 UDP 15353、不写 `/etc/resolver/*`，仅保留 `dns:reconcile` 清理；开发域名依赖 `/etc/hosts`。
- Linux 用户级 systemd 守护生命周期（`linux-user-systemd.ts`）：只保留 unit 文本渲染，不自动安装/启用；daemon 使用 detach 后台进程模型。
- Dashboard 依赖绑定（`POST /deps`、`/api/sites/<uid>/deps`、`X-RPX-Action`）与项目视图元数据（`projectViews`/`projectOpen`）：未实现，管理台仅提供状态表与 start/stop/restart。
- 集群 worker 模式（`--workers` / `RPX_WORKERS*`）：未实现。
- `--no-on-demand` 仅关闭 daemon 的按需休眠语义，不提供旧版独立的纯代理监督路径。
- 生产 gateway LAN 本地 CA 模式（`--local-ca-dir`/`--local-ca-hosts`/`--local-ca-ips`、fragment `localCa`）、`--install-trust`、`--max-tls-contexts`、`stop/restart --scope-root`：未实现。
- 负载均衡主动/被动健康检查：未实现，仅轮询选上游。
- `imgx`、`scan`、请求/响应头增删改、LAN socket discovery、启动页/站点活动流、日志尾、`cert-inspect`/系统信任自动修复：未实现。
- 旧环境变量（`RPX_MAX_UPSTREAM_CONNS`、`RPX_CONN_MAX_LIFETIME_MS`、`RPX_MAX_WS_PENDING_BYTES`、`RPX_QUEUE_WAIT_MS`、`RPX_MAX_QUEUED`、`RPX_IDLE_TIMEOUT`、`RPX_CHECKOUT_IDLE_MS`、`RPX_ALLOW_ROOT_SITES`、`RPX_BIND_HOSTNAME`、`RPX_BYPASS_CONNECTION_TEST`、`RPX_REUSE_PORT`、`RPX_HTTP`、`RPX_DAEMON_LOG`、`RPX_VERBOSE`、`ZAVD_SOCKET`、`ZAV_DB_PATH`、`ORIGIN_SECRET`）未接入。当前支持 `RPX_DIR`、`RPX_SSL_DIR`、`RPX_NODE`、`RPX_DISABLE_DASHBOARD`、`RPX_DAEMON_FOREGROUND`、`RPX_UPSTREAM_TIMEOUT`、`RPX_MAX_REQUEST_BODY_SIZE`、`RPX_TLS_HANDSHAKE_TIMEOUT`、`RPX_RESPONSE_BODY_TIMEOUT`。
- `daemon:start --certs-dir` 现已驱动共享开发 listener：按 `<domain>.crt/.key`（通配符使用 `_wildcard.<apex>.crt/.key`）匹配 SNI，未命中时回退本地 CA 动态签发；生产证书仍推荐 `rpx gateway --certs-dir` 或 fragment `productionCerts`。
