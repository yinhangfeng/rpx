# 使用说明

## 生命周期

```bash
rpx daemon:start
rpx start --to app.localhost -- node server.js
rpx sites
rpx stop app.localhost
rpx restart app.localhost
rpx unregister app.localhost
rpx daemon:stop
```

`start --to` 使用 daemon 的共享网关；未指定 `--to` 时使用专用 listener，默认 loopback HTTPS、
自动分配端口（`--listen-protocol`、`--listen-address`、`--listen-port` 可覆盖）。
`--listen-port upstream` 让子进程自己占用 loopback 端口。

按需服务空闲超过 `idleTimeout`（默认 15 分钟，`0` 表示禁用）后进程停止并进入 sleeping，
下次代理请求到达时自动重新拉起。未指定 `--upstream-port` 的 managed 服务会由子进程自行监听
端口（例如 Vite 默认 5173）：daemon 仍会注入 `PORT`/`RPX_PORT` 作为提示，但实际以上游端口
发现为准——Linux 扫描 `/proc/<pid>` 与 `/proc/net/tcp{,6}`，macOS 使用 `ps`/`lsof`，并对候选
端口做 HTTP 探活。若子进程同时监听多个 HTTP 端口且都不等于注入端口，需要显式指定
`--upstream-port`。

按需 web 服务首次请求会异步启动：普通请求立即收到 503 starting 占位页（`Retry-After: 2`，2 秒
自动刷新），浏览器导航（`Accept: text/html`）收到带实时日志与自动跳转的 boot 模式站点面板；
子进程就绪后刷新即进入应用。启动失败返回 502 failed 占位页并记录日志尾，下次请求重试；达到
`daemon.maxAutoStartServices` 时返回 503 paused 占位页，提示手动启动。API 服务保持同步等待就绪。

## 配置批量操作

```bash
rpx config:resolve --json
rpx register --config rpx.config.yaml
rpx start --config rpx.config.yaml --ref web
rpx start --config rpx.config.yaml --force
```

`register --config` 仅登记，`start --config` 登记后启动。`--refresh` 不存在；需要替换定义时传 `--force`。
重复运行 `--config` 会按 id、hostname 或 cwdKey 匹配已有记录并更新，保留 uid。

## 依赖

`dependsOn` 支持 `ref:<name>`、`alias=ref:<name>`、`id:`、`host:`、`cwd:`、`port:`、`uid:` 以及
`alias=config:<path>#<ref>` 跨文件导入。环境变量模板 `${alias.url}`、`${alias.host}`、`${alias.port}`
及其可选形式 `${alias.url?}` 在启动时由 daemon 渲染。
