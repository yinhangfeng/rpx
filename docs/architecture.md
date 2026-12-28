# 架构说明

rpx 采用三 crate 分层，依赖方向严格单向：

```
rpx-core（纯领域，无 IO）
   ↑
rpx-storage（磁盘/环境适配：原子写、状态目录、项目配置发现、机器配置加载）
   ↑
rpx（库 + 二进制：CLI、daemon 运行时、HTTP 代理/网关、TLS）
```

## crate 与模块职责

### `crates/rpx-core` — 纯领域与兼容磁盘格式

不依赖 `std::fs` / `std::env` / `std::process`，可在内存中完整测试。

- `state`：与旧版 TypeScript 双向兼容的 JSON DTO（`daemon.state.json`、`control.d`、
  `dashboard.json`、`cluster-sni.json`、`ephemeral.claims.json`、`dns-state.json`）以及纯路径函数。
  控制协议使用类型化枚举：`ControlAction`、`ControlOutcome`、`ProcessResourceTarget`、
  `EphemeralDefinition`（未知值保留为 `Other(String)` 以维持前向兼容）。
- `registry`：`registry.d/<uid>.json` 记录模型。`RecordKind` / `Persistence` /
  `ServiceType` / `ListenerProtocol` 为枚举；`PathRewriteConfig`、`RedirectConfig`、
  `StaticConfig`、`AuthConfig`、`LoadBalancerConfig` 为强类型配置块（未知字段通过
  `extra` 原样保留）。`select_record` 返回 `RegistryError`。
- `config` / `config_resolve`：`rpx.config.yaml` 的解析、归一化、依赖与 identity 解析。
- `machine_config`：`<rpxDir>/config.json` 的纯解析与 DTO。
- `hosts`：`/etc/hosts` 标记解析与期望条目计算。
- `resolver`：macOS `/etc/resolver` 模板渲染与标记检测、Linux 用户级 systemd unit 渲染（运行期安装见 compatibility.md）。
- `certs`：证书路径/兼容辅助。

### `crates/rpx-storage` — 磁盘与环境适配

- `state`：`write_json_atomic` / `write_bytes_atomic`（临时文件 + rename）、
  `read_json_optional`、`default_rpx_dir`、`default_ssl_dir`、`StorageError`。
- `machine_config`：`load_machine_config`（读 `<rpxDir>/config.json`，缺失用默认值）。
- `project`：项目配置发现（`rpx.config.yaml/.yml/.ts` 优先级、冲突检测、
  `package.json#rpx`、`rpx.site.json` 读写）。

### `crates/rpx` — 库与 CLI 二进制（crate 包名 `rpx-cli`）

`src/lib.rs` 暴露模块，`src/main.rs` 仅做错误格式化与退出码；CLI 在 `src/cli.rs`。

- `cli`：clap 参数解析、命令分发、输出格式化；调用库层 orchestration 与 daemon/control。
- `runtime`：服务进程监督（启动/就绪探测/休眠/回收/端口分配/环境变量模板）、
  registry 与机器配置的 mtime 缓存、连接计数、`ServiceState` 枚举；通过
  `RegistryStore` / `ConfigSource` / `Supervisor` 三个 trait seam 注入存储、配置与进程生命周期，
  默认实现为 `FsRegistryStore` / `FsConfigSource` / `TokioSupervisor`（`Runtime::with_dependencies` 可替换）。
- `proxy`：开发共享网关（80/443 + 专用 listener）的 HTTP/HTTPS/WebSocket 转发、
  静态目录、重定向、Basic Auth、按需唤醒与 dashboard 注入；上游连接经 `UpstreamConnector` seam 注入。
- `gateway`：生产网关（`sites.d/*.json` fragment 合并、SNI 证书、ACME challenge、
  Origin Guard、WebSocket、流式转发）；路由表以 `RwLock<Arc<Vec<...>>>` 热更新。
- `http_util`：proxy/gateway 共享的 HTTP 纯函数（超时/请求体上限、hop-by-hop、转发头、HTML/JS 转义、gzip 压缩、SSE 站点日志、
  Basic Auth、percent 解码、响应构造、WebSocket 隧道中继、上游连接与 `UpstreamConnector` 默认实现）；
  统一重定向、上游 origin 解析、静态路径净化/候选顺序（差异通过显式策略锁定）与响应体逐帧空闲超时。
- `daemon`：单实例 pid 锁（`O_EXCL`）、control 请求循环与 execution 恢复、
  共享监听器、Dashboard 管理面（Host/Origin 守卫）、`/etc/hosts` 原子写 + 跨进程锁、
  进程资源采样。
- `control`：control v2 客户端请求/结果轮询（异步 sleep）、指纹校验。
- `registry_store`：registry 文件读写、原子目录锁（陈旧锁 takeover 认领、Drop 校验 owner）、
  运行时 `RPX_DIR` 解析。
- `config_loader`：YAML/TS 配置加载与归一化（TS 通过系统 `node`）。
- `tls`：本地根 CA 创建/复用（原子写、进程内互斥 + 跨进程文件锁、PEM 解析一次复用）、
  SNI 动态签发与有界 leaf 缓存（1024 项，到期前 30 天续期）；支持 `--certs-dir` 真实 PEM 证书优先，未命中回退动态签发。
- 安全约定（实现分布于 `daemon` / `http_util` / `proxy`）：
  - Dashboard 仅允许回环、显式 `management.host` 与白名单 Host，非安全方法校验 Origin/Referer；管理台/站点面板/信任页对动态插值做 HTML/JS 转义；
  - 默认管理监听 `127.0.0.1`；
  - Basic Auth 常量时间比较；
  - 请求体有大小上限（`RPX_MAX_REQUEST_BODY_SIZE`）；响应体流式无总上限，仅有逐帧空闲超时；上游请求超时（秒制，0 禁用）；WebSocket 透传无固定空闲硬超时；入站 TLS 握手超时；
  - 静态文件路径 canonicalize 后校验前缀，防 symlink 越界。

## 关键数据流

1. **服务请求**：共享/专用 listener → `proxy::dispatch` → `runtime.records()`（mtime + TTL 缓存，
   返回 `Arc<Vec<...>>`）→ 路由匹配 → 按需唤醒/`ensure_started` → `connect_upstream`
   （超时控制）→ 按需校验自启动上限（`maxAutoStartServices`，超限 503）→ 流式转发（请求体 `Limited<Incoming>` + hop-by-hop 过滤，响应体不设总上限，可选缓冲式 gzip）。
2. **CLI 控制面**：`cli` 写 `control.d/<id>.request.json` → daemon 轮询处理
   （类型化 `ControlRequest`）→ `control.d/<id>.result.json` → CLI 异步等待并清理。
3. **状态持久化**：所有 JSON 写入通过 `rpx-storage` 的临时文件 + rename 原子替换；
   registry 写入由目录锁串行化。

## 测试与门禁

- `rpx-core`：纯函数/类型/序列化往返单测。
- `rpx`：运行时、daemon（含 dashboard 守卫、CPU 采样、execution 恢复）、http_util 单测；
  `crates/rpx/tests/` 提供 cli/daemon/gateway/config_resolve 集成测试。
- 门禁：`just check`（fmt、clippy -D warnings、rustdoc、nextest、doctest、deny、typos、taplo）；
  CI 另含 MSRV 1.89 检查与 cargo-llvm-cov 覆盖率产物。