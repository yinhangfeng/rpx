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
    "management": { "host": "127.0.0.1", "port": 7777, "allowedHosts": ["rpx.localhost"] }
  }
}
```

## TypeScript 兼容

`rpx.config.ts` 通过系统 `node` 以 `--input-type=module` 动态 import，读取 `default` 导出，
字段名与 YAML 相同。rpx 本身不再包含 JS/TS 运行时依赖。
