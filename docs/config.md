# 配置参考

## 发现顺序

1. 显式路径（如 `--config path` 或 `config:resolve path`）；
2. `rpx.config.yaml`；
3. `rpx.config.yml`；
4. `rpx.config.ts`（通过系统 `node` 执行，默认导出对象转为 JSON）。

同目录下 YAML 与 TS 配置同时存在会报错。相对 `cwd` 相对配置文件目录解析。

## 顶层结构

```yaml
sites:
  - ref: web
    id: web
    cwd: .
    cwdKey: web
    to: web.localhost
    command: [pnpm, dev]
    env:
      API: "${api.url}"
    idleTimeout: 15m
```

顶层仅允许 `sites`。每个 site 支持：

| 字段 | 说明 |
| --- | --- |
| `ref` | 配置内引用名，供 `--ref` 与 `dependsOn: ref:...` 使用 |
| `id` | 持久服务别名；与 hostname/cwdKey/固定端口共同决定身份 |
| `cwd` | 服务工作目录，默认配置文件目录 |
| `cwdKey` | 区分同一目录多个 worktree 的 marker（`null` 或命名 key） |
| `to` | 公共 hostname；与 `listen` 互斥 |
| `listen` | 专用 listener：`{protocol: http|https, address, port: auto|<n>|upstream}` |
| `command` | argv 数组或 shell 字符串 |
| `env` | 环境变量 map，支持依赖模板 |
| `serviceType` | `web`（默认）或 `api` |
| `idleTimeout` | 如 `30s`、`15m`、`1h`、`0` 禁用 |
| `checkCwdOnIdle` | 空闲时 cwd 消失则移除登记 |
| `upstreamPort` | 固定上游端口 |
| `listenPortStart` | 自动分配 listener 端口起点 |
| `dependsOn` | 依赖列表；`alias=ref:api`、`backend=config:../api/rpx.config.yaml#api` |
| `routes` | 附加路由配置 |
| `selfRegisters` | 服务自行注册路由 |

## 机器级配置

`<rpxDir>/config.json`（默认 `~/.stacks/rpx/config.json`）支持 daemon 与 dashboard 设置。

`daemon.onDemand` 是可选的对象（不是布尔值），按旧版机器配置 schema 保留兼容解析；当前 daemon 的按需休眠由服务的 `idleTimeout` 控制：

```json
{
  "daemon": {
    "onDemand": { "roots": ["~/work"], "tlds": ["localhost", "test"], "idleTimeoutMs": 900000 }
  }
}
```

其他 daemon 字段与 dashboard 配置示例：

```json
{
  "daemon": {
    "httpPort": 80,
    "httpsPort": 443,
    "listenPortStart": 3000,
    "startupTimeoutMs": 120000
  },
  "dashboard": {
    "management": { "host": "auto", "port": 7777, "allowHosts": ["rpx.localhost"] }
  }
}
```

`dashboard.management` 说明：

- 字段名是 `allowHosts`（不是 `allowedHosts`）；
- `host` 默认 `auto`：从 `port` 起尝试绑定 `0.0.0.0` 并顺序回退最多 100 个端口；同端口同时提供 HTTPS（含局域网/回环入口）与 loopback 明文 HTTP，实际入口见 `dashboard.json`。显式设为 `127.0.0.1` 可恢复仅回环监听；
- 管理台请求会校验 `Host` 头，只接受 `localhost`、`*.localhost`、回环 IP、本机接口 IP 以及 `allowHosts` 中的主机名（大小写不敏感）；非安全方法（POST 等）还会校验 `Origin`/`Referer`。跨站或 DNS rebinding 请求返回 403。

## 服务记录路由字段（registry）

`rpx.config.yaml` 的 `sites` 只承载受管进程配置；以下路由字段保存在 registry 记录（`registry.d/<uid>.json`）或生产 gateway fragment 中：

| 字段 | 说明 |
| --- | --- |
| `from` | 静态路由上游地址（如 `localhost:3000`；也支持数组或 `{url}` 对象做多上游轮询） |
| `path` | 请求路径前缀 |
| `pathRewrites` | `[{ from, to, stripPrefix? }]` 路径重写 |
| `static` | 静态目录：字符串或 `{ dir, spa, maxAge, cleanUrls, dotfiles, pathRewriteStyle }` |
| `cleanUrls` / `changeOrigin` | 静态路由与转发选项 |
| `redirect` | 重定向：字符串目标或 `{ to, status, preservePath }` |
| `auth` | Basic Auth：`username`/`password`、`users[]`、`htpasswdFile`、`realm` |
| `loadBalancer` | 上游负载均衡配置（字段以实际记录 JSON 为准） |
| `routes` | 附加路由模板 |
| `dependsOn` / `dependsOnSelector` | 服务依赖 |

> 旧版 `imgx`、`scan` 与请求头增删改、LAN DNS 发现、启动页/活动流等能力未在 Rust 版实现；这些记录字段会原样保留以保证 round-trip 兼容，但不会生效。

## TypeScript 兼容

`rpx.config.ts` 通过系统 `node` 以 `--input-type=module` 动态 import，读取 `default` 导出，
字段名与 YAML 相同。rpx 本身不再包含 JS/TS 运行时依赖。
