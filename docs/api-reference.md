# CLI 参考

运行 `rpx <command> --help` 查看完整参数。通用选项：

- `--rpx-dir <dir>`：覆盖状态目录（默认 `RPX_DIR` 或 `~/.stacks/rpx`）；
- `--registry-dir <dir>`：覆盖 registry 目录；
- `--verbose`：输出详细日志；
- `--json`：输出稳定 JSON 便于脚本消费；错误信封（`ok:false`、`verb`、`code`、`message` 等）写入 stdout，非 JSON 模式错误写入 stderr。管理命令的 JSON 结果采用扁平字段；`inspect --json` 的 `services`、批量 `register --config --json` 的结果均为数组。

架构与模块划分见 [架构说明](architecture.md)。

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
| `daemon:start [--foreground] [--no-on-demand] ...` | 启动 daemon（`--no-on-demand` 当前仅关闭按需休眠语义） |
| `daemon:stop [--timeout ms] [--no-force]` | 停止 daemon |
| `daemon:restart` | 重启 daemon |
| `daemon:status [--json]` | 查看 daemon 状态 |
| `dns:reconcile` | 清理 stale DNS 条目 |
| `dashboard [--json] [--open]` | 管理控制台地址 |
| `skill` | 输出 AI skill 文档 |
| `version` | 输出版本号 |

环境变量：

- `RPX_DIR`、`RPX_SSL_DIR`：覆盖状态目录与共享证书目录；
- `RPX_NODE`：执行 `rpx.config.ts` 的 Node 可执行文件（默认 `node`，建议 ≥22.6）；
- `RPX_DISABLE_DASHBOARD=1`：禁用管理台；
- `RPX_DAEMON_FOREGROUND=1`：daemon 前台运行；
- `RPX_UPSTREAM_TIMEOUT`：上游请求超时（**秒**；未设置、`0`、负数或非法值禁用，超时返回 504）；
- `RPX_MAX_REQUEST_BODY_SIZE`：请求体大小上限（字节，默认 104857600 即 100MB，超限返回 413；响应体不设总上限）；
- `RPX_TLS_HANDSHAKE_TIMEOUT`：入站 TLS 握手超时（毫秒，默认 10000）；
- `RPX_RESPONSE_BODY_TIMEOUT`：上游响应体逐帧空闲超时（毫秒，默认 60000，超时终止流）。
