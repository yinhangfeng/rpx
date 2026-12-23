---
name: rpx
description: rpx 是本地开发用的反向代理和服务管理工具，提供 HTTPS 访问入口、按需启动与空闲休眠。配置 rpx、管理开发服务与跨仓库依赖、查看状态或排查启动和代理问题时使用。
---

# rpx

## 主工作流

### 1. 确认版本与目标

```bash
rpx --version
rpx <command> --help
```

采用用户指定的安装版本与仓库 checkout；源码运行时，从 rpx 仓库根执行
`cargo run -p rpx-cli -- <command>`（或已构建的 `target/release/rpx`）。参数以当前版本的 `--help` 为准。
本 skill 的跨文件依赖与可选环境模板适用于 0.12.3 起的版本；旧版先确认能力，
升级另取授权。

只读任务先确定查询范围；创建或更新服务时，确认工作目录、启动命令，以及已有 uid
或配置文件/ref。跨仓库任务由调用方给出各 checkout 的真实路径，rpx 不推断 worktree 配对。

**完成条件：**执行版本与查询范围明确；写操作还须明确目标目录和定位方式，缺失时先补齐。

### 2. 选择执行路径

| 任务 | 执行路径 | 按需规则 |
| --- | --- | --- |
| 检查现状、外部工具轮询 | `rpx inspect <selector> --json` | 严格只读；见“状态与验证” |
| 启动或管理已有服务 | `rpx start/restart/stop <selector>` | 使用已存定义；见“身份与更新” |
| 仓库声明开发服务 | `rpx register/start --config <path> --ref <ref>` | 见“配置与依赖” |
| 已有上游，只需要代理 | `rpx register --from <host:port> --to <host>` | 静态路由，无受管进程 |
| 生产多应用网关、证书或机器级策略 | 先读取末尾对应参考 | 与开发服务登记分开处理 |

**完成条件：**选定一条路径及其影响范围。登记、启动、改定义、停止与删除是不同操作。

### 3. 执行目标操作

选择创建路径且没有项目配置时，可登记一个按需开发服务，再启动同一条记录：

```bash
rpx register --cwd-key web -- pnpm dev
# 从上一条结果取 uid，启动已存定义，而不是重复创建同名定义
rpx start <uid>
```

只需登记并在访问时唤醒就停在 `register`；需要立即运行才执行 `start`。
更新已有定义时按“身份与更新”提供完整定义和 `--force`。

创建/启动命令可按需启动 daemon；共享 daemon 的重启、机器配置变更与 systemd
清理会影响其它服务，先说明范围并取得授权。配置主格式是 YAML（`rpx.config.yaml`/`.yml`），
也会通过系统 Node 兼容执行旧项目的 `rpx.config.ts`；仅加载本任务明确指定且可信的文件。

**完成条件：**命令成功，写操作已定位正确 uid；定义变更落到正确记录。登记成功仍不代表业务可用。

### 4. 回读并验证

```bash
rpx sites --uid <uid> --json
rpx logs --uid <uid> --lines 50
```

- 只登记：核对 cwd、身份与 `publicUrl`；未启动时服务应保持 `sleeping`。
- 已启动：状态须为 `running`，再通过回读的 `publicUrl` 请求真实业务路径，核验响应。
- 有依赖：逐项核对 alias、目标 cwd、目标状态与 `envResolved`，再验证调用链。
  依赖先被拉起不等于已 ready，前端启动也不证明后端健康。
- 只读查询用 `inspect`，不为“验证”访问业务 URL 而唤醒服务；daemon 不可用时运行态未知。
- 停止/删除：核对持久服务已 sleeping 或记录已删除；ephemeral stop 后 uid 失效。
  静态路由登记后的业务验证看代理响应，而非 managed 的 running 状态。

**完成条件：**按所选路径核验每个目标需要的定义、状态或响应；失败时交付原因与重试入口。

### 5. 交付

报告 uid、实际 cwd、版本、公开 URL 与业务路径、依赖绑定和验证结果。
同时说明是否仅登记、是否真正 running、证书/网络限制及停止方式；秘密不进入回复。

**完成条件：**用户能复现入口、知道当前状态和影响范围，并了解适用的停止/删除方式。

## 身份与更新

每次创建获得随机且不可变的 32 位小写十六进制 uid；后续优先用回读的 uid 管理。
持久身份来自显式 id、hostname、固定公共监听端口或 cwd key；裸 cwd 和自动监听端口
不构成持久身份。多 worktree 通常用 `cwd` + `cwdKey`，避免全局 id/hostname 冲突。

- `--cwd-key` 声明规范化 cwd；`--cwd-key worker` 声明 `(规范化 cwd, worker)`。
  realpath 等价目录共享声明；marker/id 用 `a-z A-Z 0-9 . _ -`，长度 1–128。
- `register` 与带完整定义的 `start` 默认只创建；已有身份即使内容相同也会冲突。
  `start <uid>` 则使用已存定义，不重新登记。
- `--force` 允许创建或整份替换已有定义，保留 uid，不是字段补丁。定位优先级为
  uid → id → hostname/固定监听器 → cwd key；更低优先级的字段不会作为回退目标。
  完整定义中遗漏的字段不会自动保留，运行中服务的定义变化可能触发重启。
- 管理 selector 可用 uid/唯一前缀、id、hostname、公共端口或 cwd key；显式 flags
  是 AND 关系。仅 `--cwd` 查询须唯一；十六进制 id 有歧义时显式用 `--id`。

所有受管服务都需要 hostname 或专用 listener。省略 `to` 时用专用监听器，默认
loopback HTTPS、自动端口；hostname 与 `listen` 互斥。需要局域网分享时显式选
listener 地址并回读结果：绑定到具体 LAN 地址的 listener 会在同一端口上额外
用明文 HTTP 应答同族 loopback 地址（IPv4 即 `http://localhost:<port>`，不需要
证书；自动端口会同时避开两个地址，固定/持久端口若 loopback 已被别的进程占用
则只告警并继续用自身地址，此时**不发布** localhost URL；`port: 'upstream'` 由
子进程占用 loopback，不做别名）。别名真正绑定成功时，`${dep.url}`、
`sites`/`inspect` 的 `localUrl` 与 Dashboard 才给出这个 localhost URL；
要对外地址用 `${dep.publicUrl}`/`${dep.publicHost}`。管理台（`:7777` 的
`/config` 项目页、`/open` 跳转、站点面板 Home）同样跟随打开它用的地址：
loopback 打开就走 `http://localhost:<port>`，局域网 IP 打开就走发布地址。旧的 `--replace`、
`--unique-by` 与 process-only `--no-listen` 不可用，按当前 `--help` 选择受支持的参数。

## 配置与依赖

`rpx.config.yaml`（或 `.yml`）是显式、增量的项目服务导入，使用顶层 `sites`；
旧项目也可继续使用 `rpx.config.ts`（经系统 Node 执行）。发现顺序为显式路径 →
`rpx.config.yaml` → `rpx.config.yml` → `rpx.config.ts`，同目录 YAML 与 TS 并存会报错。
相对 cwd 以配置文件所在目录为基准。没有 `--ref` 时处理全部条目；指定 ref 时包含它的同文件
`ref:` 依赖闭包。文件中未出现的其它服务不会因此被停止或删除。

`register --config` 只登记；`start --config` 登记后启动；仅前者可配
`--skip-spawn` 离线提交。`--config` 允许 `--depends-on`/`--env`，其它定义字段
仍由文件提供。`--depends-on` 配 `--config` 时须显式指定 `--ref`。

### 运行期跨仓库绑定

前端配置只保存地址模板，不保存每个任务变化的后端 checkout：

```yaml
# 前端 rpx.config.yaml
sites:
  - ref: web
    cwd: .
    cwdKey: web
    env:
      VITE_IBN_BASE_API: "${ibn_be.url?}"
    command: [pnpm, dev]
```

后端可独立登记和启动；用于 `${alias.url}` 的目标应声明 listener，模板取该
listener 地址而非裸上游端口。`url`/`host` 是本机 loopback 端点（LAN listener
为明文 HTTP 别名，无需信任证书）；要让消费方拿到对外发布地址（远端客户端、
手机、需要展示给用户的链接）用 `${alias.publicUrl}`/`${alias.publicHost}`。
以下示例不用 hostname：

```yaml
# 后端 rpx.config.yaml
sites:
  - ref: api
    cwd: .
    cwdKey: api
    serviceType: api
    listen: { protocol: http, address: 127.0.0.1, port: auto }
    command: [pnpm, dev]
```

`serviceType` 默认 web，可返回启动页；此后端示例用 api，让普通 HTTP 请求在启动
期间保持 pending，ready 后代理原请求。该字段不改变 ready 后的代理行为。

绑定当前任务的后端（将路径替换为调用方给出的真实 checkout）：

```bash
IBN_BE_DIR=/path/to/ibn-be-worktree rpx start --config rpx.config.yaml --ref web --force \
  --depends-on 'ibn_be=config:${env:IBN_BE_DIR}/rpx.config.yaml#api'
```

- `config:<path>#<ref>` 导入目标 ref 及其同文件依赖闭包，一次事务提交定义，再按
  拓扑序启动。路径可以绝对、相对导入文件或含 `${env:VAR}`；也可由 shell 在
  双引号参数中展开变量。每个文件里的相对 `cwd:` 选择器按该文件解析。
- 跨文件同名 ref、依赖环、超过五个文件的嵌套会拒绝；预检失败不提交定义。
  `start --config` 按拓扑序逐项等待 running，首个启动失败即终止后续批次项；
  已提交定义与已启动前置依赖不回滚，按失败 uid 查日志并重试。
- 依赖边保存在现有 `dependsOn`。每次用配置重建定义时都传本任务的绑定；
  `--force` 不带此前的 `--depends-on` 会清掉配置中未声明的动态边。
  之后 `rpx start <uid>` 直接复用已存绑定。

### alias 与环境模板

依赖 alias 是本服务内的名字，不是目标仓库名，也不是目标服务的全局 id。
`ibn_be=...` 与 `${ibn_be.url?}` 必须一致。

| 依赖形式 | 含义 |
| --- | --- |
| `ref:api` / `backend=ref:api` | 同文件 ref，默认 alias 为 api，可显式覆盖 |
| `backend=config:<path>#<ref>` | 导入另一个文件的服务，以 backend 为 alias |
| `backend=id:api` / `backend=cwd:<path>#<key>` | 指向已登记目标；也支持 host、port 与 uid |

alias 在本服务内须唯一；`dep` 保留给“恰好一个依赖”的 helper，多个依赖时用显式
alias。`id:`/`host:`/`cwd:` 未命中可存为待解析 selector，后续目标出现再解析；
uid/port 须立即唯一命中，多匹配直接失败。

| 模板 | 可解析 | alias 未声明 | alias 已声明但无可用地址 |
| --- | --- | --- | --- |
| `${alias.url}` / `${alias.host}` / `${alias.port}` | 注入值 | 整值模板注入 `''` | 阻塞启动 |
| `${alias.url?}` / `${alias.host?}` / `${alias.port?}` | 注入值 | 删除整个变量 | 删除整个变量 |

删除会清除子进程继承环境中的同名键，而不只是跳过赋值；应用仍可从自己的 `.env`
读取值。空串/缺失是否回退默认后端取决于应用逻辑，rpx 不替应用选择 BOE。
`?` 只用于整值模板；多个已绑定的普通模板可拼接，含 `?` 或未绑定 alias 的混拼报错。
`--env KEY=VALUE` 可覆盖文件中的同名 env，模板在 spawn 时渲染、原文保存在记录里。

## 状态与验证

- `inspect --json` 是严格只读的稳定信封：`schemaVersion`、`daemon`、`services`、
  `unavailable`；有无 selector 都返回 services 数组，不升级或启动 daemon。
- `sites --json` 返回所有服务数组，指定 selector 后返回单对象；`--running` 不能
  配 selector。`publicUrl` 是 rpx 对外入口，不能用 dev server 上游地址替代。
- `dependsOn` 投影 `{alias, uid, state, cwd, cwdKey}`；目标消失为 `pending`，
  daemon 离线时运行态为 `null`。`envResolved` 区分 `injected`、`empty`、`unset`、
  `unboundAliases`、`error`，只回显模板键与 alias 名；`unboundAliases` 是模板引用
  但还没有依赖边的 alias，正是还要绑的名字。没有依赖/模板时对应字段为 `null`。
- 公开状态为 `sleeping`、`starting`、`running`、`failed`，静态路由为 `active`；
  内部 `ready` 归一化为 running。专用 listener 已绑定不代表开发进程在运行。
- `logs` 是目标进程输出；daemon 的启动/控制错误读 `daemon:status` 回报的
  daemon.log 路径。失败定义保留，`start <uid>` 可重试。

## 生命周期与安全

- 持久服务 idle/stop 后转 sleeping，保留 uid、定义与公共 listener，可由访问再次
  唤醒；identity-free 的 `start` 是 ephemeral，显式 stop 或 daemon 关闭后 uid 失效。
  删除持久定义使用 `unregister`；删除前确认目标及引用关系，保留其它服务现场。
  按需自动启动受机器配置 `daemon.maxAutoStartServices` 限制（运行中 + 启动中，0 禁用）；
  达到上限时访问唤醒返回 503 并提示手动启动，显式 `start` 与管理台动作不受限。
- 单 selector 启动或访问唤醒时，内部依赖拉起是弱保证：先拉起、不等待依赖 ready，
  依赖失败不阻止依赖方尝试启动；`start --config` 则采用“配置与依赖”中的批次契约。
  依赖方 stop/idle 不连带停止后端；业务连通性由主工作流第 4 步验证。
- 当前 Rust 版 daemon 默认以 detach 后台进程运行（`daemon:stop` 停止，`daemon:restart`
  重启）；不自动安装 Linux 用户级 `rpx-daemon.service`。需要外部进程管理器时使用
  `daemon:start --foreground`（systemd 用户单元仅保留模板渲染，未自动启用/安装）。
  macOS/Windows 同样走 detach。
- Dashboard 默认 host 为 `auto`：优先选本机 LAN IPv4 绑定 HTTPS，并在同端口附加
  `127.0.0.1` 明文 HTTP 别名（本机可用 `http://localhost:7777`，LAN 地址不接受明文
  HTTP）；选不到 LAN 地址时回退到 `0.0.0.0` 的 HTTPS-only 监听。端口被占用时从
  `7777` 起顺序回退最多 100 个端口，实际端口与入口以 `dashboard.json` /
  `rpx dashboard --json` 为准。
  管理台证书 SAN 覆盖监听地址、回环名、本机接口 IP 与 `allowHosts`；请求会校验 `Host`
  （允许显式 `management.host`、localhost / *.localhost / 回环 IP / 本机接口 IP 以及机器配置
  `dashboard.management.allowHosts`），非安全请求还会校验 `Origin`/`Referer`。`allowHosts`
  仅用于 Host 守卫，不会出现在 `dashboard.json` 发布的 URL 列表中。
  管理台无登录，可能展示完整 env/argv 并执行控制操作，仅在可信网络使用；凭据不写进
  可分享的配置、报告或日志。

## Dashboard

```bash
rpx dashboard --json
```

该结果用 `management.urls` 提供管理入口、`sites[].url` 提供 hostname 站点的面板
链接，不包含 `publicUrl` 或专用 listener 站点。专用 listener 的业务入口另从
`sites --uid <uid> --json` 读取 `publicUrl`，默认面板路径为 `${publicUrl}/__rpx__/`。
前缀可配置，打开面板本身不唤醒 sleeping 服务；管理入口与业务公开地址分开使用。

当前 Rust 版管理台提供状态表、`/status.json`、`/resources.json`、`/api/sites/<uid>/`
下的 `status.json`、`resources.json`、`log`、`action/<start|stop|restart>`，以及
`/ca.crt` 与 `/trust`。站点动作要求 `X-RPX-Action: 1`；`resources.json` 在该站点无
live pid 时返回 409 `target-unavailable`；managed 站点日志经 SSE 推送，静态站点返回
404。旧版的 Dependencies 依赖编辑面板（Bind/Unbind、`POST /deps`、`/api/sites/<uid>/deps`）
与项目视图（`projectViews`/`projectOpen`）未移植，不要依赖这些端点；依赖关系仍通过
配置/`dependsOn` 与 `sites --json` 的 `dependsOn`/`envResolved` 读取。

## 按需参考

常用路径由本文件自包含；参数查当前 `--help`。下列是可从全局安装访问的 0.12.3
公开参考，无需本机有仓库副本；不同版本先核对对应 tag，冲突以实际 CLI/源码为准。

- 配置字段、公共 listener、同号 LAN 端口与机器策略：读
  [配置说明](https://github.com/yinhangfeng/rpx/blob/rust/docs/config.md)。
- selector 细节、持久/临时生命周期与静态路由：读
  [服务工作流](https://github.com/yinhangfeng/rpx/blob/rust/docs/usage.md)。
- systemd 单元模板、日志轮转、证书/hosts 与生产 gateway：读
  [专题入口](https://github.com/yinhangfeng/rpx/blob/rust/README.md)，仅进入本任务分支。
  同号 LAN 模式需 upstream 只绑定 loopback；机器级配置改后须重启 daemon，先确认影响范围。
- `sites.d` 生产网关与磁盘/协议兼容：分别读
  [Gateway 文档](https://github.com/yinhangfeng/rpx/blob/rust/docs/gateway.md) 或
  [磁盘兼容](https://github.com/yinhangfeng/rpx/blob/rust/docs/compatibility.md)，不套用开发服务的 register/start 流程。
