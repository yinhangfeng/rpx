# CLI 参考

运行 `rpx <command> --help` 查看完整参数。通用选项：

- `--rpx-dir <dir>`：覆盖状态目录（默认 `RPX_DIR` 或 `~/.stacks/rpx`）；
- `--registry-dir <dir>`：覆盖 registry 目录；
- `--verbose`：输出详细日志；
- `--json`：输出稳定 JSON 便于脚本消费。

命令一览：

| 命令 | 说明 |
| --- | --- |
| `config:resolve [path] [--ref <ref>] [--json]` | 解析并归一化配置，不修改 registry |
| `start [selector] [--to host] [--command...]` | 创建/更新并启动，或启动已有服务 |
| `register` | 仅登记持久定义 |
| `stop` / `restart` / `unregister <selector>` | 生命周期管理 |
| `logs <selector> [--follow] [--lines N]` | 读取 `sites/<uid>.log` |
| `sites [selector] [--running] [--long] [--json]` | 服务列表/详情 |
| `inspect [selector] [--json]` | 严格只读状态信封（schemaVersion 1） |
| `ps [selector] [--json]` | 进程树 CPU/RSS 统计 |
| `gateway [--sites-dir] [--certs-dir] [--http-port] [--https-port] [--no-https]` | 生产网关 |
| `daemon:start [--foreground] [--no-on-demand] ...` | 启动 daemon |
| `daemon:stop [--timeout ms] [--no-force]` | 停止 daemon |
| `daemon:restart` | 重启 daemon |
| `daemon:status [--json]` | 查看 daemon 状态 |
| `dns:reconcile` | 清理 stale DNS 条目 |
| `dashboard [--json] [--open]` | 管理控制台地址 |
| `skill` | 输出 AI skill 文档 |
| `version` | 输出版本号 |

环境变量：`RPX_DIR`、`RPX_SSL_DIR`、`RPX_DISABLE_DASHBOARD=1`、
`RPX_DAEMON_FOREGROUND=1`。
