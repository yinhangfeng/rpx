---
name: rpx
description: 在配置、运行、检查或排查 rpx 反向代理与持久化按需开发服务时使用本 skill。覆盖 daemon 生命周期与重启、uid/selector 服务身份、web/api 启动响应、域名与专用监听器、同号端口、持久化与临时(ephemeral)服务、显式配置导入、实时状态、dashboard、日志，以及安全删除。
---

# rpx

使用仓库的 `rpx` CLI 暴露本地服务并管理持久化按需开发进程。优先使用现有命令和增量式配置；不要臆造单独的 `rpx dev` 工作流。

## 从这里开始

依赖某个选项前，先确认已安装的命令面：

```bash
rpx --help
rpx <command> --help
```

源码树开发时，把 `rpx` 替换为：

```bash
bun packages/rpx/bin/cli.ts
```

公开概览看 `README.md`；CLI 操作演练看 `docs/usage.md#uid-service-workflow`；需要精确的持久化注册表语义时看 `docs/superpowers/specs/2026-09-11-persistent-on-demand-registry-design.md`。

## 服务身份模型

每个服务都有一个随机、不可变的 32 位小写十六进制 `uid`。身份来自你显式声明(claim)的内容，而不是派生出来的 id：

- `--id <alias>` — 显式、全局唯一的别名（1–128 个字符，取值 `a-z A-Z 0-9 . _ -`）；绝不从 hostname、监听器、cwd、命令或 uid 派生。
- `--to <host>` — 对整个规范化 hostname 的声明。
- 固定的 `--listen-port <n>` — 对专用监听器 socket 的声明。
- `--cwd-key [marker]` — cwd 身份：裸写 `--cwd-key` 声明规范化 cwd；`--cwd-key worker` 声明 `(规范化 cwd, worker)`。

一个定义至少要具备上述之一才是**持久化(persistent)**的。裸 cwd 和自动分配的监听器只是属性/运行时声明，不构成持久化身份。

关于 `--cwd` 与 `--cwd-key`：

- `--cwd <path>` 覆盖 PWD 指定规范化工作目录；realpath 等价的目录（如软链）共享同一份声明。它本身只是属性，不构成持久化身份，也不唯一。
- `--cwd-key`（裸写）把规范化 cwd 本身变成一个唯一声明；`--cwd-key worker` 用一个 marker 在同一 cwd 下声明 `(cwd, worker)`，从而允许同目录下多个受管服务并存。
- marker 使用与 `--id` 相同的字符集；重复的 `--cwd-key`、非法 marker、无法解析的 keyed cwd 路径都会报错。

```bash
# 用当前目录本身作为身份注册（无需 id/hostname）
rpx register --cwd-key -- pnpm dev

# 同一目录下用 marker 区分多个服务
rpx register --cwd ./ --cwd-key web -- pnpm dev
rpx register --cwd ./ --cwd-key worker -- pnpm worker
```

`register` 以及定义形态的 `start` 都是**只创建(create-only)**。用 `--force` 更新已存在的服务，且 `--force` 只使用优先级最高的那个 locator（uid > id > hostname/固定监听器 > cwd key）；优先级更低的字段是新定义内容，绝不作为回退目标。`register`/`start` 上没有 `--replace`、`--unique-by`、`--on-demand`，这些 flag 已被移除。

## daemon 生命周期

daemon 默认以后台方式运行。Linux 的标准默认状态会创建或更新并启用用户级 `rpx-daemon.service`，因此独立于启动它的终端、agent task 或其它 user service；macOS、Windows 和显式非默认参数仍使用 detach。命令会等待 daemon 就绪（发布 `daemon.state.json`）再返回：

```bash
rpx daemon:start
```

- 默认就是 **on-demand 受管服务控制**模式；重复执行幂等（daemon 存活时只报 already running，不会重复拉起）。
- `--foreground` 以前台方式运行（日志留在终端），用于调试或 systemd/pm2/k8s 等**进程管理器**——管理器场景必须显式带 `--foreground`，否则它会认为进程立即退出。
- `--no-on-demand` 选择遗留纯代理模式（无控制通道、无站点监管），并对本次启动禁用目录自动发现；它不修改机器配置。`--workers <n>` 多核集群（n>1）必须与 `--no-on-demand` 组合。
- rpx 没有 `daemon:install`/`daemon:uninstall` 子命令；但 Linux 标准默认启动会管理 `rpx-daemon.service`。`rpx daemon:stop` 仅停止、不 disable 它；检查：`systemctl --user status rpx-daemon.service`。非 Linux 或显式外部进程管理器场景继续使用 `rpx daemon:start --foreground`。 显式移除持久化：

```bash
systemctl --user disable --now rpx-daemon.service
rm ~/.config/systemd/user/rpx-daemon.service
systemctl --user daemon-reload
```

- Linux user unit 会保存创建/更新它时调用方的 `PATH`，供 daemon 查找受管服务命令；命令不存在时对应服务进入 `failed`，daemon 本身继续运行。

目录自动发现是共享的机器级策略，配置在 `<rpx-dir>/config.json`（默认 `~/.stacks/rpx/config.json`）的 `daemon.onDemand`：对象存在即开启，`roots` 必填，缺省时不扫描未知主机。示例：

```json
{
  "daemon": {
    "startupTimeoutMs": 120000,
    "onDemand": {
      "roots": ["~/work", "~/Code"],
      "tlds": ["localhost", "test"],
      "idleTimeoutMs": 1800000
    }
  }
}
```

root 目录暂不存在不是错误，只是不发现项目；修改该文件后需重启 daemon。已 `register` 的服务优先于自动发现。`daemon:start` 的其他常用选项：`--listen-port-start <port>`（自动专用监听器的默认起始端口）、`--https-port`/`--http-port`/`--hostname`（网关绑定，`--http-port 0` 关闭 HTTP 重定向，两个共享端口都传 0 则只跑专用监听器，适合非 root 调试）、`--certs-dir <path>`（按域名 SNI 的真实 PEM 证书目录）。

```bash
rpx daemon:status          # pid、pid 文件、daemon.log、Linux user service 状态、已注册主机
rpx daemon:status --json
rpx daemon:restart         # 严格先停后启；兼容 systemd 与 direct/detach
rpx daemon:stop            # Linux user service 时由 systemd 停止；direct/detach 时 SIGTERM，超时升级 SIGKILL
```

### daemon 日志

daemon 自身日志（启动、端口绑定、控制通道、证书与错误）写入 `<rpx-dir>/daemon.log`（默认 `~/.stacks/rpx/daemon.log`），由 daemon 进程自己维护，前台运行时额外镜像到终端：

- 按大小轮转：单文件默认 5 MiB，超限滚为 `daemon.log.1`、`daemon.log.2`，最旧一代被覆盖（总上限约 15 MiB）。
- `RPX_DAEMON_LOG_MAX_BYTES` / `RPX_DAEMON_LOG_KEEP` 调整上限与保留代数；`RPX_DAEMON_LOG=0` 关闭文件日志。
- 受管站点自己的输出仍在 `~/.stacks/rpx/sites/<uid>.log`（见下文 `rpx logs`），与 daemon.log 是两条线。
- `daemon:start` 拉起失败（端口冲突、权限失败等）会立即退出并在报错里附上 daemon.log 尾部，不要忽略。

## 选择工作流

### 已有上游，无受管开发进程（静态路由）

按 hostname 注册一个已经在运行的服务：

```bash
rpx register --id demo --from localhost:5173 --to demo.localhost
rpx unregister demo
```

静态路由接受 `--clean-urls` 和 `--change-origin`；它们拒绝进程操作（`start`/`stop`/`restart`），用 `unregister` 删除。

### 持久化按需开发进程

注册一个 sleeping 定义，但不启动其开发进程：

```bash
rpx register \
  --id demo \
  --to demo.localhost \
  --idle-timeout 30m \
  -- pnpm dev
```

创建或更新并立即启动：

```bash
rpx start \
  --id demo \
  --to demo.localhost \
  --idle-timeout 30m \
  -- pnpm dev
```

用 selector 管理一个已存在的服务（见下文）：

```bash
rpx start demo       # 启动 / 恢复
rpx restart demo     # 重启进程
rpx stop demo        # 停止进程，保留定义
rpx unregister demo  # 停止、清除待处理控制请求、删除定义 + 监听器
```

`stop` 会保留持久化定义（服务转为 `sleeping`，保留其监听器）。`unregister` 会删除它。临时(ephemeral)服务（身份自由的 `start`）没有可 unregister 的定义——用 `stop`，它会使该 uid 失效。

### Web 与 API 启动响应

受管服务默认是 `web`。对于 API 服务，显式声明 `--service-type api`：

```bash
rpx register --id api --to api.localhost --service-type api -- pnpm dev
```

- `web` 服务启动或失败期间可向普通浏览器导航返回 rpx dashboard 启动页。
- `api` 服务的普通 HTTP 请求在启动期间保持 pending，服务 ready 并发布路由后原请求只代理一次，不返回 dashboard HTML；WebSocket 不走这条 pending 路径。
- `serviceType` 只影响 daemon 生成的启动/失败响应；ready 后的代理行为不变。省略时按 `web` 处理。
- 该字段只适用于受管服务；静态 `--from` 注册不接受它。修改已有定义时仍需 `--force`，并遵循正常的 definition replacement/restart 语义。

## 选择接入模式

### 域名模式

用 `--to` 通过共享 daemon 监听器按 Host header 路由：

```bash
rpx register --id demo --to demo.localhost -- pnpm dev
```

### 本地专用端口

省略 `--to`。专用监听器默认在 `127.0.0.1` 上使用 HTTPS，并分配一个稳定的自动端口：

```bash
rpx register --id demo -- pnpm dev
# https://localhost:<auto-port> -> http://127.0.0.1:<upstream>
```

用 `--listen-port-start 9000` 选择自动分配的起始端口（只影响 `port: auto`；不能与固定的 `--listen-port` 同时使用）。需要时显式覆盖协议/地址/端口：

```bash
rpx register --id demo \
  --listen-protocol http \
  --listen-address 127.0.0.1 \
  --listen-port 8443 \
  --upstream-port 3000 \
  -- pnpm dev
```

服务 sleeping 时公共监听器保持绑定，这样一个进入的请求就能唤醒它；sleeping 的开发进程不存在，也不会占用其上游端口。

### 同号 LAN 端口

在不同地址上使用相同的数字端口：

```bash
rpx register --id demo \
  --listen-port upstream \
  --upstream-port 8001 \
  -- pnpm dev
# https://<LAN-IP>:8001 -> http://127.0.0.1:8001
```

只有这种模式的公共地址默认走自动 LAN 选择。开发服务器必须绑定 loopback，而不是 `0.0.0.0`、`::` 或所选的 LAN IP。显式 `--listen-address` 始终优先。

> 不支持纯进程(process-only)服务：每个受管服务都必须有 hostname 或专用监听器。`--no-listen` 和 `listen: false` 会被拒绝。

## 导入显式配置

只通过显式路径加载配置；不会搜索 cwd/父目录。每次都处理整个
顶层 `sites` 批次，而不是按 `id` 筛选。该文件只是增量导入，未出现的
本机服务不会被停止或删除。

```bash
rpx register --config ./rpx.config.ts
rpx register --config ./rpx.config.ts --skip-spawn
rpx start --config ./rpx.config.ts
rpx start --force --config ./rpx.config.ts
```

`--config` 不能与 `--id`、位置 selector、`--` 后命令或其他定义覆盖项组合；
只有 `--force` 可更新已有定义。`start --config --skip-spawn` 被拒绝，
`register --config --skip-spawn` 只提交 sleeping 定义。

```ts
export default {
  sites: [
    {
      ref: 'api',
      id: 'project-api',
      to: 'api.localhost',
      cwd: './apps/api',
      serviceType: 'api',
      command: ['pnpm', 'dev'],
    },
    {
      ref: 'web',
      id: 'project-web',
      cwd: './apps/web',
      dependsOn: ['ref:api'],
      env: { API_BASE: '${api.url}' },
      command: ['pnpm', 'dev'],
    },
  ],
}
```

配置中的 `serviceType: 'web' | 'api'` 等价于 CLI 的 `--service-type`，省略时默认 `web`。配置输入只写 `dependsOn: string[]`；`dependsOnSelector` 是 rpx 的内部持久化字段，不要写入配置。依赖项支持以下形式：

- `ref:api` — 指向同文件唯一的 `ref: 'api'`。`ref` 不写入注册表，自动以 `api`
  作为 alias；不要写成 `api=ref:api`。
- `auth=id:shared-auth` — 普通 `alias=selector`。selector 可用 `id:`、`host:`、
  `cwd:`、`cwd:<path>#<key>`、`port:`、完整 uid 或至少 4 位的 uid 前缀；相对
  `cwd:` 以配置文件目录为基准。
- alias 在单个 site 内必须唯一，并与 `ref:` 自动产生的 alias 共用命名空间；
  `dep` 是保留名。只有一个依赖时，环境模板也可用 `${dep.url}`。

环境模板支持 `${alias.url}`、`${alias.host}` 和 `${alias.port}`，且只能引用已声明
依赖。`id:`、`host:`、`cwd:` 未匹配时可作为 dangling selector 保存，并在目标
出现后自动解析；uid 或 `port:` 必须立即唯一命中。dangling 依赖可用于后续排序，
但环境模板引用尚未解析的依赖时，dependent 启动会失败；任何 selector 多匹配都
会使配置预检失败。

参与依赖关系的 site 必须具有 `id`、`to`、固定监听端口或 `cwdKey` 之一，成为
persistent 服务。identity-free site 只能作为 `start --config` 中无依赖且不被依赖
的独立 ephemeral 项，`register --config` 会拒绝它。

rpx 在写入前验证整个批次的 ref、claims、selector 和依赖环；失败时不写注册表、
不控制 daemon，也不启动进程。成功后持久化定义在一个事务内提交；`start` 按依赖
拓扑顺序触发启动，独立项保留声明顺序。该顺序是弱启动保证：不等待依赖 ready，
依赖启动失败也不阻止 dependent 尝试启动。后续启动失败不会回滚已提交定义或停止
已启动前置依赖，可用普通 selector 命令重试。

完整字段表和配置边界见 [configuration](../../docs/config.md#service-parameters)。

## 选择器(selector)

`start <selector>`、`stop`、`restart`、`logs`、`unregister`、`sites` 和 `inspect` 共享同一套 selector 语法。裸位置 token 按 tier 逐级解析，第一个命中的胜出：

1. uid 前缀（≥ 4 位十六进制）
2. 精确 id
3. 规范化 hostname
4. 数字公共监听端口
5. cwd marker（配合 cwd）

或传显式、且必须一致的 flag：`--uid`、`--id`、`--to`、`--listen-port`、`--cwd`、`--cwd-key`。当某个 uid 前缀也会匹配时，用 `--id` 选中一个形似十六进制的别名。歧义会以候选列表报错；绝不提示或向下穿透。仅按 cwd 选择时必须唯一。

```bash
rpx logs web                          # 裸 token（uid 前缀 / id / hostname / 端口）
rpx logs --id web
rpx logs --to new.localhost
rpx logs --listen-port 8443
rpx logs --cwd ./apps/web             # 该规范化目录下必须唯一
rpx logs --cwd ./apps/web --cwd-key worker
rpx logs web --follow --lines 50
```

显式 selector 之间是 AND 关系，必须指向同一个 uid。`--cwd` 单独使用要求该规范化目录下只有一个服务；`--cwd-key worker` 不会退化成仅按 cwd 匹配。数字端口在多地址或共享 hostname 的 80/443 上可能歧义。未命中或冲突的 selector 不改变任何状态即失败。

## 查看实时状态

```bash
rpx sites                 # 列出所有已知服务
rpx sites --json          # 带完整 uid 的归一化记录
rpx sites --running       # 仅 starting/running 受管服务 + active 静态路由
rpx sites --long          # 表格中显示完整 uid
```

用 selector 查看单个服务（语法同上）；此时 `--json` 输出单个对象而非数组：

```bash
rpx sites demo            # 按 id/uid/hostname/port token
rpx sites --id web
rpx sites 8443 --json
rpx sites --uid a3f0b2c1 --json
```

不带 selector 的 `sites` 仍列出全部，且绝不隐式收窄到当前目录。`--running` 不能与 selector 组合；未知或歧义的 selector 退出非 0。

给外部工具（DevKit 等）轮询实时状态请用 `inspect`：它严格只读，绝不升级、重启或拉起守护进程（快照以 `autoUpgrade=false` 获取，daemon 存活状态只读 pid 文件），因此可以高频轮询：

```bash
rpx inspect --json              # 稳定信封：schemaVersion / daemon / services / unavailable
rpx inspect web --json          # selector 语法同 sites；services 只含该服务（仍为数组）
```

`inspect --json` 形状固定为 `{"schemaVersion":1,"daemon":{"running":boolean,"pid":number|null},"services":[{"uid","id","cwd","cwdKey","kind","persistence","state","to","publicUrl","pid","idleTimeoutMs","activeConnections"}],"unavailable"?:string}`。`state` 与 `sites --json` 同义（`ready` 归一化为 `running`，无实时投影时为 `null`）；`unavailable` 原样取自快照，daemon 不可用时它给出原因而命令仍退出 0。与 `sites` 不同，`inspect` 无论是否带 selector 都输出同一个信封对象（`services` 始终是数组）。

解析机器输出时按字段语义区分：`register/start/stop/restart/unregister --json`
以及配置批次的每一行都用 `publicUrl` 表示调用方通过 rpx 访问服务的地址；地址
尚不可用时为 `null`。不要读取已移除的命令结果字段 `url`。依赖模板
`${alias.url}` 的 `.url` 是另一套 helper，保持不变。

按需 daemon 可用时，`sites` 会请求实时快照，报告生命周期状态、开发进程 PID、上游、公共 URL、idle 超时和活跃连接数。daemon 不可用时，注册表/配置定义按离线处理；会以警告提示运行时不可用，并省略 ephemeral 服务。不要仅因为存在专用公共监听器配置就推断进程正在运行。

公开生命周期状态：`sleeping`、`starting`、`running`、`failed`，以及静态路由的 `active`。内部的 `ready` 会归一化为 `running`，不是公开状态。failed 的受管定义仍可用 `start <selector>` 重试。

单独查看 daemon 状态和日志：

```bash
rpx daemon:status          # 含 daemon.log 路径
rpx daemon:stop            # 停止后台 daemon
rpx logs demo               # ~/.stacks/rpx/sites/<uid>.log 的末尾若干行
rpx logs demo --lines 100
rpx logs demo --follow      # 或 -f：先打印最后 15 行，再持续跟随追加（Ctrl-C 退出）
```

daemon 自身的启动/控制日志看 `~/.stacks/rpx/daemon.log`（5MiB × 3 代轮转，见上文「daemon 日志」）；受管站点的 stdout/stderr 才走 `rpx logs` 的 `sites/<uid>.log`。

## Web dashboard

daemon 内置网页面板，无需额外进程：

```bash
rpx dashboard            # 打印全局控制台 URL、各站点面板链接和二维码
rpx dashboard --open     # 同时打开浏览器
rpx dashboard --json     # 机器可读输出
```

- 每站点面板：`https://<host>/**rpx**/`（前缀可配），展示状态/PID/上游/命令/cwd/env/活跃连接和实时日志，managed 服务可启动/重启/停止；打开面板**不会**唤醒 sleeping 服务。
- 全局控制台：独立 HTTPS 管理监听器，默认 `0.0.0.0:7777`（端口占用自动顺延）。服务表格直接展示 Public URL、压缩后的 CWD 和安全的 `Open` 操作，行展开可查看完整详情；页面顶部的“证书安装说明”指向 `/trust`，并提供 `/ca.crt` 下载。
- 机器级配置在 `<rpx-dir>/config.json`（默认 `~/.stacks/rpx/config.json`）的 `dashboard` 段：`sitePath`、`management.{enabled,host,port}`、`tailLines`；`"dashboard": false` 全关，未知键直接报错。daemon 实际绑定的 URL 发布在 `<rpx-dir>/dashboard.json`。
- 固定跳转链接：`<管理地址>/open?path=<绝对配置路径>&ref=<站点 ref>[&target=/path?query]`。它只做两件事：把该站点登记成持久定义（**不启动进程**），然后 302 到它的公开地址——有 `to` 用 `https://<to>/`，没有 `to` 用登记时分配的专用监听器（默认从 8443 起扫）。落地后由既有的隐式唤醒拉起，启动中返回 boot 面板，超过 `daemon.maxAutoStartServices` 仍是 paused 页。`target` 只接受站点相对路径，绝对 URL/`//host` 一律 400。链接以 `ref` 为键，改 `ref` 或移动配置后失效；入口路径发布在 `<rpx-dir>/dashboard.json` 的 `projectOpen`。`ref` 必须是配置里的稳定名，且站点要有 `to`、`id` 或 `cwdKey` 才能登记（否则是 ephemeral）。
- 单代理/库模式（`startProxy`）只有只读站点面板；gateway 模式对该前缀一律 404。
- 安全：面板无鉴权，env 与完整 argv 明文展示，仅应在可信网络开启；动作请求带自定义头 `X-RPX-Action` 防止跨站表单。`/config` 与 `/open` 同样无鉴权：任何能访问管理端口的人都能指定本机配置路径，解析时会执行配置代码，`/open` 还会写入一条持久登记（不启动）。

## 注册选项

```text
--force                         从只创建改为更新（优先级最高的 locator 胜出）
--idle-timeout 30s|10m|2h|0     0 表示禁用 idle 休眠
--service-type web|api          启动响应类型；默认 web，仅受管服务
--upstream-port <port>          固定上游端口（也用于身份自由的 ephemeral 启动）
--listen-protocol http|https
--listen-address <address>|auto
--listen-port <number>|auto|upstream
--listen-port-start <port>      自动分配尝试的起始端口（仅 port: auto）
--env KEY=VALUE                 可重复
--check-cwd                    cwd 消失后删除注册（默认关闭，需显式开启）
--from <upstream>               静态路由上游（仅 register；配合 --to）
--clean-urls                    仅静态路由
--change-origin                 仅静态路由
--config <path>                 读取完整顶层 sites 配置批次
--skip-spawn                    注册但不拉起 daemon
```

持久化的命令参数和环境变量值是本地明文。不要把 secret 放进去；CLI 的日志和 `sites` 输出绝不会打印 env 值或完整 argv（内置 web dashboard 是另一个显式、可整体关闭的面，见上文「Web dashboard」）。

## 其他命令

这些命令不属于按需服务生命周期，按需使用：

- `rpx gateway` — 生产网关：把某个 `sites.d` 目录下每个 `<slug>.json` 应用片段合并，统一在 :80/:443 上提供服务。关键选项：`--sites-dir`、`--certs-dir`、`--https-port`/`--http-port`、`--no-https`（仅 HTTP）、LAN 生产模式的 `--local-ca-dir`/`--local-ca-hosts`/`--local-ca-ips`/`--install-trust`、`--max-tls-contexts`。这与按需 daemon 是不同入口，面向多应用生产部署。
- `rpx dns:reconcile` — 清理 macOS 上遗留的 DNS override（域名作用域解析器留下的陈旧条目）。

## 生命周期规则

- daemon 在各自独立的进程组中拉起每个受管命令。
- root daemon 会把受管子进程降权到原始 sudo 用户。
- 启动时等待配置的 readiness；未提供 `--upstream-port` 时，在 Linux 上探测唯一一个 HTTP 监听器。
- HTTP、SSE 和 WebSocket 活动会阻止 idle 关停。
- idle 关停会先移除实时路由，再终止进程组。
- CWD 缺失是否删除注册：注册时未指定则跟随机器配置 `<rpx-dir>/config.json` 的 `daemon.checkCwdOnIdle`（默认 `false`）；`--check-cwd`/`--no-check-cwd`（或服务配置 `checkCwdOnIdle`）显式覆盖。
- 长空闲回收：机器配置 `daemon.reapIdleDefinitions`（默认 `true`）会删除持续沉睡超过 `daemon.reapIdleDefinitionsAfterMs`（默认 10 天）的持久化注册定义；时间戳 `sleepingSinceAt` 在进程停为 sleeping 时写入、再次运行时清除，running 服务永不因此被回收；daemon 重启会为旧记录补写时间戳。
- daemon 重启会把受管定义恢复为 `sleeping`，且不接管过期 PID；ephemeral 服务不会在 daemon 关停后存活。
- 运行中的受管定义发生变更会重启（含 `register --force`）；未变更则为 no-op。
- 持久化按需进程管理是 daemon 的默认模式（`--no-on-demand` 才是遗留纯代理模式），且只能单 worker（集群 `--workers > 1` 必须 `--no-on-demand`）。

## 排障

### 服务卡在 `starting` / `failed`

```bash
rpx logs <selector>
rpx sites <selector> --json
```

检查命令是否在记录的 CWD 中启动，且其 HTTP 监听器与 `--upstream-port` 匹配。自动上游探测要求 Linux，且进程树中恰好拥有一个 HTTP 监听器。

### 同号模式失败

让开发服务器绑定 `127.0.0.1:<port>`。rpx 监听器使用 `<LAN-IP>:<port>`；通配或绑定 LAN 的上游会被拒绝。

### 控制命令拒绝该 daemon

说明当前 daemon 是遗留纯代理模式（`--no-on-demand` 启动）或 daemon 已离线。用默认的 on-demand 模式重启：

```bash
rpx daemon:restart
```

### daemon 启动失败 / 疑似崩溃

`daemon:start` 失败时会直接打印 `~/.stacks/rpx/daemon.log` 的尾部。也可手动查看：

```bash
rpx daemon:status          # 确认 pid 是否存活、日志文件路径
tail -n 100 ~/.stacks/rpx/daemon.log
rpx daemon:restart
```

常见原因：共享 80/443 被其他进程占用（hostname 路由不可用，专用监听器仍工作，日志里有 warning）、非 root 绑定特权端口、`--listen-port-start` 非法。非 root 环境调试可用 `--https-port 0 --http-port 0` 只跑专用监听器。

### 创建被报为冲突

`register` 和定义形态的 `start` 都是只创建。要更新已存在的服务，加 `--force` 并给出你打算匹配的最高优先级 locator（例如 `--force --uid <existing-uid> --id new` 用于重命名）。缺少显式 uid 会失败，而不是新建一个服务。

### 遗留注册表文件

pre-uid 模型遗留的 `<id>.json` 注册表文件会被忽略并警告，保持原样不动；没有迁移命令。
