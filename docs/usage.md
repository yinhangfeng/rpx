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
下次代理请求到达时自动重新拉起。`--upstream-port` 可固定上游端口。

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
