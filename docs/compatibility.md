# 磁盘与协议兼容

升级到 Rust 版本后可以降级回旧版本，共享磁盘状态保持双向兼容：

| 状态 | 位置 | 说明 |
| --- | --- | --- |
| Registry 记录 | `<rpxDir>/registry.d/<uid>.json`（默认 `~/.stacks/rpx/registry.d/`） | 保留 camelCase 字段；读取旧字段，写入同样 schema；锁为同目录 `.registry.lock` |
| Registry 锁 | `<registryDir>/.registry.lock/owner.pid` | 与旧版相同的锁目录与 PID 文件 |
| Daemon 状态 | `<rpxDir>/daemon.state.json`、`daemon.pid` | 字段兼容，Rust 元数据放 sidecar |
| Control 协议 | `<rpxDir>/control.d/<id>.request.json` / `.result.json` | v2 请求/结果格式；支持 status/start/stop/restart/detach/reconcile/process-resources 等 |
| CA 与证书 | `~/.stacks/ssl/rpx-root-ca.crt/.key` | 复用旧版根 CA 与共享 leaf；支持 `RPX_SSL_DIR` |
| /etc/hosts | `# rpx`、`# rpx:pid=<pid>`、`# Added by rpx` | 只清理带 rpx 标记或已死 PID 的条目 |
| macOS resolver | `dns-state.json` 与 `/etc/resolver/*` | `dns:reconcile` 可清理旧条目 |
| 项目元数据 | `rpx.site.json`、`package.json#rpx` | 保留读取/兼容行为 |
| Dashboard | `<rpxDir>/dashboard.json` | 发布 management、sitePath 与 CA URL |

Rust 实现不会向旧版共享 JSON 写入未知字段；新增状态使用单独文件。
