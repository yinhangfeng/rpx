# 动态依赖（Dynamic Dependencies）v1 设计说明

- 状态：已实现（v1），dashboard 写操作已并入 v1；`rpx deps` 子命令仍在 v2
- 范围：`rpx.config.ts` 项目服务（daemon registry）路径；不涉及库模式 `startProxy`/`startProxies`
- 目标读者：实现者、评审者

## 1. 背景

多仓库开发时，一个前端服务通常需要连本地另一个后端仓库的 dev server。这条依赖关系有两个属性，性质完全不同：

- **静态语义**：前端需要后端地址（`VITE_IBN_BASE_API` 之类），这属于仓库，可以写进 `rpx.config.ts`。
- **动态事实**：这次任务用的是哪个后端 checkout，属于任务，不能写进仓库文件——同一个仓库在不同任务里会配不同的 worktree（`onenet-workspace@a` ↔ `ibn-be@a`、`@b` ↔ `@b`）。

现状的缺口：

1. `dependsOn` 只能引用同一 config 文件内的 `ref:`，或 registry 里**已注册**的服务；没有「依赖某个配置文件里的某个 ref」的语法。
2. `--config` 与 `--depends-on` / `--env` 互斥（`--config accepts only --force`），动态依赖没有入口。
3. `${alias.url}` 解析失败会让依赖方**启动失败**，因此「配置文件写死模板 + 运行期才绑定」这条路走不通。
4. 动态加入的依赖无处持久化，下一次 `register --config --force` 会被整份定义覆盖。

## 2. 目标与非目标

### 目标

- 依赖目标可以在启动时指定（路径来自 CLI 或环境变量），配置文件里不出现任何 checkout 路径。
- 地址模板写在配置文件里，绑定缺失时行为可预期（回退默认环境，而不是启动失败）。
- 绑定结果持久化在服务记录里，独立启动（`rpx start <uid>`）时仍然生效。
- 解析结果可观测（CLI `--json`、`rpx sites`、dashboard）。

### 非目标（v1 不做）

- `rpx deps add|rm|ls` 子命令（v2）。dashboard 的依赖重绑最初列为非目标，实际按需求并入 v1，见 §7.3。
- 工作区/`gwm` 感知的自动配对（拉错后端比不拉起更糟；路径由启动器或环境变量给）。
- 依赖方 stop/idle 时连带停被依赖服务（`--stop-linked` 留待以后）。

## 3. 术语

| 术语 | 含义 |
| --- | --- |
| **硬绑定** | alias 在 config 文件里声明为依赖（`dependsOn` 或同文件 `ref:`）；解析失败 = 启动失败 |
| **软绑定** | alias 只出现在 env 模板里、文件里没有声明；解析失败按第 6 节处理 |
| **运行期依赖** | 启动时通过 `--depends-on` 追加、与 config 声明的一起写进 `dependsOn` 的依赖边；靠启动器每次带 `--depends-on --force` 保持 |
| **目标** | 被依赖的服务记录（registry 里的一条持久定义） |

## 4. 选择器：`config:<path>#<ref>`

### 4.1 语法

```text
ibn=config:<path>#<ref>
```

- `<path>`：指向一个 `rpx.config.ts`。支持三种写法：
  - 绝对路径；
  - 相对路径，基准是**当前 config 文件所在目录**（与 `cwd` 的既有规则一致）；
  - 含 `${env:VAR}` 占位，由 rpx 在解析时展开（CLI 参数里无法用 `process.env` 拼字符串，必须由 rpx 展开）。
- `<ref>`：目标文件里 `sites[].ref` 的值。该 ref 及其在同文件内的 `ref:` 依赖闭包一起导入（复用 `selectConfigSites`）。

### 4.2 解析时机与事务

`config:` 选择器**不在** selector 匹配阶段解析（`matchesSelector` 对它永远返回 false），由 config batch planner 在 preflight 阶段处理：

1. 加载被引用文件（TS 在此时执行），按 `#ref` 选出 site 及其同文件依赖闭包；
2. 对每个 site 按**它自己的** `configDir` 归一化 `cwd`（每个文件一个基准）；`dependsOn` 里的相对 `cwd:` 选择器也在这一步按声明它的文件冻结成绝对路径（planner 只拿到根文件的目录）；
3. 把这些 site 并入本批次，依赖边重映射到合并后的 uid。**ref 不按文件命名空间隔离**：跨文件同名 ref 直接拒绝（见 4.4），因为 ref 就是 `${alias.url}` 的 alias 来源，静默改名会让两侧模板失效；
4. 与被引用文件构成的图做环检测，深度上限 5；
5. 校验通过后，整批（含导入的 site）在**同一个 registry 事务**里提交。

任一步失败 → 整批 preflight 失败，不写 registry、不接触 daemon。

### 4.3 依赖的存储与粘性

运行期追加的依赖**直接写进 `dependsOn`**，不引入额外字段：

```jsonc
{
  "uid": "…",
  "dependsOn": [
    { "uid": "77ab…", "alias": "api" },   // 配置文件声明
    { "uid": "3f2a…", "alias": "ibn" }    // 启动时 --depends-on 追加
  ],
  "dependsOnSelector": [{ "selector": "id:x", "alias": "y" }]
}
```

拓扑排序、环检测、env 渲染都只用这一个边列表。

**粘性由启动器保证，不由记录保证**：`register --config --force` 按「config 声明的 ∪ 本次 CLI 传入的」重建 `dependsOn`。想保留动态依赖，调用方每次带上 `--depends-on`：

```bash
rpx start --config rpx.config.ts --ref dev-single --force \
  --depends-on 'ibn=config:${env:IBN_BE_DIR}/rpx.config.ts#dev'
```

- 不带 `--force`、直接 `rpx start <uid>`：记录不动，依赖边保持上次注册的结果。
- 带 `--force` 但不带 `--depends-on`：依赖边被清掉，等价于「这次只连默认环境」。这是有意的——记录始终等于最后一次显式声明。

**代价**：记录里不再保留 `config:<path>#<ref>` 这个来源字符串。这不影响使用——目标记录自己的 `cwd` 就是那个 worktree 路径，dashboard 从边指向的目标即可显示来源。

### 4.4 边界与错误

| 情况 | 处理 |
| --- | --- |
| 被引用 site 没有持久身份（无 `id`/`to`/`cwdKey`） | 拒绝：`config dependency must target a persistent site` |
| 被引用 site 的身份与本批次或 registry 冲突 | 拒绝，并指出冲突字段（跨任务并行必须用 `cwd`+`cwdKey` 身份） |
| 两个被导入文件声明了同名 ref | 拒绝，并指出两个文件路径。**这是对 4.2 第 3 条（按文件隔离 ref 空间）的修正**：ref 是 `${alias.url}` 模板的 alias 来源，改名会让两侧模板失效，所以宁可报错让人显式改名 |
| 同一文件里重复 ref | 仍由 planner 拒绝（导入不做去重，只按 `(文件, index)` 去重） |
| `#ref` 在目标文件里不存在 | 拒绝：`config ref not found: <path>#<ref>` |
| 文件图成环 / 深度超限 | 拒绝 |
| `--scope-root` 生效时目标在根之外 | 拒绝（导入的 cwd 同样过 scope 校验） |
| 目标 uid 已失效（服务被注销） | 边解析不到 → 按第 6 节处理（`?` 删除 key / 普通模板 `''`），`rpx sites` 标记 `pending` |

## 5. CLI 变化

```
rpx start  --config <file> [--ref <ref>…] [--depends-on <alias>=<selector>…] [--env KEY=VALUE…] [--force]
rpx register --config <file> [--ref <ref>…] [--depends-on …] [--env …] [--force] [--skip-spawn]
```

- `--config` 不再拒绝 `--depends-on` 与 `--env`；其余定义覆盖（`--id`/`--to`/`--cwd`/命令 argv/`--listen-*` 等）仍然拒绝。
- 合并规则：
  - 依赖：config 文件声明的 ∪ CLI 传入的；alias 重复即报错（沿用现有 `duplicate dependency alias`）。
  - env：CLI 覆盖同名 config env（`{...configEnv, ...cliEnv}`）。
- 两者都只作用于 `--ref` 选中的 site。**带 `--depends-on` 时必须显式给 `--ref`**：否则后端会被挂到文件里全部 site 上（OneNet 那个配置文件有 20 个应用），属于误用。
- `--force` 是 upsert：首次运行等于创建，之后按「config ∪ CLI」重建定义。启动器应当每次都带上 `--depends-on` 和 `--force`，见 4.3。

## 6. env 模板语义

模板语法保持 `${<alias>.<helper>}`，`helper ∈ {url, host, port}`。

| 写法 | 解析成功 | 解析失败（alias 未声明） | 解析失败（alias 已声明但目标无法解析） |
| --- | --- | --- | --- |
| `${ibn.url}` | 注入地址 | 注入 `''` | 启动失败 |
| `${ibn.url?}` | 注入地址 | **删除该 key** | **删除该 key** |

补充规则：

1. **`?` 只在「整个值就是一个模板」时生效**。含 `?` 的混拼写法（`https://${ibn.host?}:${ibn.port?}`）直接报错：删 key 无意义、注空会拼出坏 URL。**纯混拼（`https://${api.host}:${api.port}`，alias 已绑定）是合法用法**，不受此限；只有混拼里出现未绑定 alias 才报错。
2. **`?` 同样兜住「绑定过但目标消失」**：alias 已声明、但目标记录被注销或 worktree 被清理导致解析不到时，`?` 仍删除 key 让依赖方按默认环境启动——否则清理后端 checkout 会让前端起不来。**这一条取代早先「`?` 不豁免硬绑定」的说法**；需要严格失败就不要写 `?`。
3. **「删除 key」= 从合并后的 env 里 delete**。`buildEnv` 先铺 daemon 的 `process.env`，再叠记录的 `env`；如果只是「不写入」，daemon 启动时 shell 里残留的同名变量会漏进 dev server。因此渲染结果带一份 `unset` 清单，合并后逐个删除：
   ```ts
   env = { ...env, ...rendered.env }
   for (const key of rendered.unset) delete env[key]
   ```
   效果：dev server 里该变量不存在（`import.meta.env.X === undefined`），而 `.env` 文件里的同名键仍然生效（Vite 从磁盘读取，与 process env 无关）。

4. `--env` 传入的模板走同一个渲染器。
5. 渲染发生在 **spawn 时**，读的是 registry 当前快照。记录里保存的是模板原文，所以独立 `rpx start <uid>`（不读配置文件）同样能渲染。

## 7. 可观测性

### 7.1 `rpx sites --json`

每个服务新增：

```jsonc
{
  // 每条边投影目标信息；`state` 为 `pending` 表示目标已不在 registry
  "dependsOn": [
    { "alias": "ibn", "uid": "3f2a…", "state": "running", "cwd": "/…/ibn-be@a", "cwdKey": "dev" }
  ],
  "envResolved": {
    "injected": { "VITE_IBN_BASE_API": "http://127.0.0.1:8301" },
    "empty": ["VITE_APP_BASE_API"],
    "unset": ["VITE_OTN_BASE_API"]
  }
}
```

`dependsOn[].state`：`running` / `starting` / `sleeping` / `failed` / `active` / `pending`（目标 uid 不在 registry）/ `null`（daemon 离线，运行时未知）；`cwd` 让「这次绑的是哪个 worktree」一眼可见。没有依赖或没有模板时两个字段为 `null`，不改变行形状。`envResolved` 只列**模板键**与 `unboundAliases`（模板引用但还没有依赖边的 alias 名），字面量值（可能是密钥）不回显；渲染失败时带 `error`，`unboundAliases` 仍从原始模板推出，面板据此预填 alias。

### 7.2 文本输出

```
deps=ibn→dev(running /…/ibn-be@a)  unbound=VITE_OTN_BASE_API
```

目标标签优先 `cwdKey`（退回 uid 前 8 位），括号里是状态与 checkout；`unbound=` 列出所有未注入的模板键（置空与删除都算），因为两者都需要人去看一眼。

`pending` 必须显式出现，不能静默——这是现有 dangling 机制最大的可发现性问题。

### 7.3 dashboard

服务详情页显示同一份清单：依赖 alias、目标 cwd 与状态、已注入/置空/删除的变量，并支持重绑：

- `+ Add dependency` 逐行添加（alias、已注册服务下拉、`cwd:`/`id:`/`host:` 选择器、Bind、Cancel），默认不展示编辑行；
- `Unbind` 清除某个 alias；
- 写入走 `POST /deps`（站点面板）或 `POST /api/sites/<uid>/deps`（管理控制台），均需 `X-RPX-Action: 1`；`config:` 导入仍归 CLI（需要 batch planner）；
- 边未变化时不写库、不 bump generation、不重启（返回 `changed: false`），非法绑定（成环、目标缺失）返回 400。

依赖方处于 `sleeping` 时重绑只改记录，不启动依赖方也不启动依赖；处于 `running` 时 generation 变化触发重装并重启，重启前按拓扑序先拉起依赖。

## 8. 生命周期与不变量

- 依赖先起、拓扑序（现状）；dangling 不阻塞依赖方启动（现状）。
- 依赖的启动是**弱保证**：不等就绪、失败不阻塞，依赖方可能先起（Vite proxy 短暂 502 属正常）。
- 持久服务的 dedicated listener 不随 sleep 释放，因此注入的 URL 在 sleep/wake 之间稳定。
- 前端 stop/idle 不连带停后端。
- 被依赖的目标被注销或 worktree 被删除后：边转 `pending`，env 按第 6 节处理。

## 9. 兼容性与迁移

- 现有配置文件不受影响：`dependsOn`/`ref:` 语义不变；不带 `?` 的模板行为除「软绑定缺失注入 `''`」外不变。
- **行为变更**：软绑定 alias 解析失败从「启动失败」改为「注入 `''`」。
- **顺带修正**：`docs/config.md` 里 `to: 'api.localhost'` + `${api.url}` 的示例当前跑不通（`to` 主机名服务没有 listener，`${url}` 无法解析）。有了软/硬绑定区分后，文档改为「主机名服务不能作为 `${url}` 来源」，或给 `to` 服务提供 `https://<to>` 的解析。
- `?` 是新增语法，旧配置不含 `?`，无歧义。

## 10. 实现清单

> 实现进度：全部 12 节已落地——`dependency-env`（`?` / `unset` / `empty` / 软硬绑定 / `applyRenderedEnv` / `projectDependencyEnv` 共用投影）、`dependency-selectors`（`config:` 解析 + `${env:VAR}`）、`config-batch`（`expandConfigRefs` + 每文件 `cwd:` 归一化 + CLI 合并）、`cli`（放开 `--depends-on`/`--env`，`sites` 输出依赖目标与 `envResolved`）、`site-supervisor`（`applyRenderedEnv`）、dashboard（依赖目标含 checkout、env 解析结果、逐行添加与重绑/解绑；`config:` 导入仍走 CLI）。未覆盖：§10 测试计划里的「目标注销后转 pending」只有投影层用例（registry 的删除守卫不允许正常途径删掉被引用的目标）。

| 文件 | 改动 |
| --- | --- |
| `packages/rpx/src/dependency-selectors.ts` | 解析 `config:` 种类（与 `ref` 一样标记为「由 planner 解析」）；`matchesSelector` 返回 false |
| `packages/rpx/src/dependency-env.ts` | helper 允许 `?` 后缀；返回值改为 `{ env, unset }`；软/硬绑定区分；混拼写法报错 |
| `packages/rpx/src/config-batch.ts` | `expandConfigRefs`：`config:` 展开（跨文件 ref 唯一性、环检测、深度上限、`(文件,index)` 去重）；`ref:` 依赖允许显式 alias；CLI 依赖/env 合并进选中 ref；带 `--depends-on` 时要求 `--ref` |
| `packages/rpx/src/site-supervisor.ts` | 用 `applyRenderedEnv` 合并渲染结果并从继承环境删除 `unset` 键（spawn 前置条件未变） |
| `packages/rpx/src/daemon-control.ts` | 控制请求校验（依赖边仍是 `dependsOn`，无新字段） |
| `packages/rpx/bin/cli.ts` | 放开 `--config` + `--depends-on`/`--env`；`sites` 输出 `dependsOn` 目标信息与 `envResolved` |
| `docs/config.md`、`docs/usage.md` | 选择器、`?` 语法、`--depends-on` + `--force` 的用法 |

### 测试计划

- 选择器：`config:` 解析、路径三种写法、`${env:VAR}` 展开、ref 不存在、身份冲突、成环、深度超限。
- 事务：被引用文件导入失败时无 registry 写入。
- 依赖：`--depends-on` + `--force` 合并后重建；不带 `--depends-on` 的 `--force` 清掉动态边；`rpx start <uid>`（无 force）保留上次结果；目标注销后转 `pending`。
- env：软绑定 `''` / `?` 删除 / 硬绑定失败 / 混拼报错 / `.env` 仍生效 / daemon shell 残留被删除。
- 生命周期：拓扑序、dangling 不阻塞、注入 URL 跨 sleep/wake 稳定。

## 11. 使用示例（OneNet 场景）

```ts
// onenet-workspace/rpx.config.ts —— 只写模板
const backendEnv = {
  VITE_IBN_BASE_API: '${ibn.url?}',        // 绑定存在才定义
  // VITE_APP_BASE_API: '${onenet.url}',   // 需要整个后端指向本地时打开
}
```

```ts
// ibn-be/rpx.config.ts —— 身份只用 cwdKey
export default {
  sites: [{
    ref: 'dev',
    cwd: '.',
    cwdKey: 'dev',
    listen: { protocol: 'http', address: '127.0.0.1', port: 'auto' },
    listenPortStart: 8300,
    command: ['pnpm', 'dev'],
  }],
}
```

```bash
# 纯前端，连默认环境（ibn 未绑定 → 变量不定义 → dev server 回退 BOE）
rpx start --config rpx.config.ts --ref dev-single

# 绑定当前任务的后端 checkout（启动器每次都带 --depends-on + --force）
IBN_BE_DIR=/…/ibn-be@a rpx start --config rpx.config.ts --ref dev-single --force \
  --depends-on 'ibn=config:${env:IBN_BE_DIR}/rpx.config.ts#dev'

# 之后不带 --force 的独立启动：记录不动，绑定与变量都还在
rpx start <前端 uid>
```

## 12. 决策记录

| 决策 | 选择 | 放弃的方案与原因 |
| --- | --- | --- |
| 依赖目标写在哪 | 启动时（CLI/env），写进记录 | 写进配置文件：checkout 路径随任务变化，必须改文件 |
| 跨文件引用 | `config:<path>#<ref>` 选择器 | 顶层 `routes`/`peers` 块：需要新的顶层 schema，且仍解决不了动态路径 |
| 运行期边的存储 | 直接进 `dependsOn`，粘性由「启动器每次带 `--depends-on --force`」保证 | 独立 `links[]` / `runtime: true` 标记：新概念，且要改拓扑、渲染、面板三处 |
| 缺失绑定的默认行为 | 普通模板 `''`，`?` 删除 key | 一律硬失败：无法「一份配置连两种后端」；一律删除：无法表达「置空」 |
| `?` 语法 | `${alias.helper?}` | Ansible 的 `omit` 关键字：更长且与现有 grammar 不搭 |
| 路径来源 | 启动器/环境变量显式给 | rpx 自己猜 worktree 配对：启发式，拉错后端代价高 |
