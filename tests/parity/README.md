# 差分对齐基线

本目录是 `docs/alignment-plan.md` 第 4 节的落地实现：同一 fixture 分别跑
TypeScript 基线与 Rust 二进制，把可观察输出规范化后逐字段比较。

- 基线事实源：`tests/parity/baseline.lock.json` 固定 `@vuact/rpx@0.13.1`
  的 `src/`、`bin/`、`test/` 与包元数据（当前 214 个文件 SHA-256），并记录上游
  `tag` + `commit`（`v0.13.1` @ `976f5a2`，已用 `yinhangfeng/rpx` 的
  `v0.13.1` tag 与 `git archive` 核对）。
- 用例：`cases/*.toml`，每个用例声明矩阵行（如 `RUNTIME-01`）与 TS 证据文件/行。
- golden：`golden/*.json`，**只能**由 TypeScript 基线生成（`just parity-update`）。
- 测试映射：`ts-test-map.toml` 覆盖基线全部 126 个 `*.test.ts`。

## 命令

| 命令 | 作用 |
| --- | --- |
| `just parity-check` | 校验基线哈希 + `ts-test-map` 完整性（不需要 bun） |
| `just parity` | 快速子集（CLI / 配置 / 注册表） |
| `just parity-all` | 全部用例，实时 TS vs Rust，失败退出非零 |
| `just parity-golden` | 只对比已存 golden（离线，不启动 bun） |
| `just parity-update` | 用 TS 基线重生成 golden |
| `just parity-self-check` | 反向验证：故意改坏观测，确认比较器会失败 |
| `just parity-report` | 跑全量但 `--report-only`：写 `target/parity/report.json`，不一致也退出 0，用于看整张矩阵 |
| `just parity-templates` | 校验 `crates/rpx/templates/` 与 TS 基线模板一致（`--check`，漂移退出 1） |
| `just parity-templates-update` | 从 TS 基线重新抽取模板资产（只有 TS 侧能定义模板） |
| `just parity-pages` | 页面响应体字节比对（23 个场景 / 65 个响应，无需浏览器/特权端口） |

直接调用二进制时可用 `--filter <子串>`（可重复）、`--list`、`--baseline <dir>`
（或 `RPX_TS_BASELINE`）、`--rpx-bin <path>`（或 `RPX_BIN`）、`--report <path>`、
`--report-only`（仍有差异但退出 0，用于看全量矩阵）、`--keep-work`。
`--write-lock` 可配 `--lock-commit <sha>` / `--lock-tag <tag>` 记录上游出处；
不传时保留旧 lock 里已有的值，避免只重算哈希却丢掉 provenance。

这些目标默认**不进** `just check`：它们需要 `bun` 和一份基线 checkout，且会拉起
daemon 与服务进程。

## 沙箱与规范化

两侧各自运行在独立沙箱（`target/parity/work/<case>/{ts,rust}`）：

- `HOME` 隔离，状态目录固定为 `$HOME/.stacks/rpx`（两端默认一致，不依赖 `RPX_DIR`）；
- 命名端口（`${dashboard}`、`${site}`、`${upstream}` …）由 harness 分配，
  同一用例两侧复用同一组数值；
- 运行时自行分配的监听端口落在 `${alloc_start}..+150` 区间，统一归一化为 `<ALLOC_PORT>`。

`mode = "shared-state"` 的用例例外：两侧共用 `work/<case>/shared`，同一次运行里
baseline 侧由 TS 写入、candidate 侧由 Rust 写入，再用 `as_side = "ts"` / `"rust"`
把读步骤固定到具体实现。这样每个 run 内部同时包含两个方向的交叉读
（`TS 读 TS` vs `TS 读 Rust`、`Rust 读 TS` vs `Rust 读 Rust`），比较两次 run 就能
同时证明「写入一致」「TS 能读 Rust 记录」「Rust 能读 TS 记录」；单纯比较两侧差异
会让“两边犯同一个读错”互相抵消。

只有下列不稳定值会被 token 化：临时路径（`<HOME>`/`<RPX_DIR>`/`<PROJECT>`/`<WORK>`）、
命名端口、动态分配端口、pid、UUID、32/64 位十六进制 id、ISO 时间戳、
`uptimeMs`/`lastAccess` 等时长、`<VERSION>`。其余一律逐字比较，因此
“字段缺失、状态码不同、文案不同、退出码不同”都会暴露。

比较细节：

- CLI stdout 若是 JSON 会按结构比较（键顺序不敏感，字段集合敏感）；
- HTTP 响应比较状态码、全部（排序后的）响应头与 body，JSON body 同样结构化；
- `content-length` **一律不比较**：body 已经规范化（版本串、端口位数、pid 等长度
  可能不同），长度只是被替换文本的镜像，再比一次只会产生噪声；头部其余字段照比；
- 证书、随机密钥等载荷可用 `include_body = false` 排除；
- `wait_http` 只做就绪探测（只比较状态码），正文断言交给专门的 `http` 步骤，
  避免一个契约差异在多处重复计数；
- 连接被拒绝时可用 `allow_connect_error = true` 记为 `<NO_CONNECTION: refused>`，
  这样“某侧根本没监听”也是可比较的结论，而不是用例报错。

失败时会在 `target/parity/failures/<case>/` 写入 `baseline.json`、`candidate.json`
与 `diff.txt`（首处差异 + 上下文行）。

## 页面字节比对（Phase 2）

管理台、站点面板、`/trust` 与 starting/failed/paused 占位页都是**服务端渲染的固定
模板**，验收标准是响应体字节等同，而不是"渲染出来看着差不多"。因此本目录有三层：

### 1. 模板逐字移植（`crates/rpx/templates/` + `tools/extract-templates.mjs`）

`tools/extract-templates.mjs` 从锁定基线里抽取模板字面量，落地成 Rust 侧
`include_str!` 的静态资产：

- **按运行时求值抽取**，不是抄源文本。响应体是模板求值后的字节，`\..` 会折叠成
  `..`、`\u2026` 会变成 `…`，抄源文本会立刻产生字节差异。做法是把 `${expr}` 换成
  `__RPXPLACEHOLDER<n>__` 标记后求值模板字面量，再把标记替换回 `{{name}}`。
- 26 个资产 + `manifest.json`，每个资产头部带 provenance 注释（来源文件 + 重生成
  命令），Rust 侧 `template_body()` 在渲染前剥离，所以注释不进入响应体。
- 空白、换行、属性顺序、注释一律原样保留；Rust 侧只做**单趟**占位符替换（插入值
  不重扫，未知或未闭合占位符直接 panic），手写 HTML/CSS/JS 常量已全部删除。
- 资产哈希写进 `baseline.lock.json` 的 `templates` 字段。TS 模板一改，
  `just parity-templates` 立即失败并提示重新抽取——基线漂移不会被静默吸收。

### 2. 响应体字节比对（`pages/`）

`pages/run.mjs` 对每个页面状态：同一 fixture、同一组端口、两侧各在隔离 `HOME` 里
顺序启动，用 `node:http` 取**原始字节**，比较：

- status，以及 `content-type`/`cache-control`/`retry-after`/`location`；
- body 经 `pages/normalize.mjs` 的动态值规则处理后**逐字节**比较；
- 内嵌 bootstrap JSON 走结构比较（`window.__RPX__ = {...}`），但**字段集合必须完全
  一致**；键序不同单独报 `structural-unordered`，因为数据对象的键序与标记无关。

归一化规则逐条登记、逐条写 `why`，且刻意取窄（按 JSON key / `data-field` 上下文，
不匹配裸数字）：`uid`、`pid`（替换成合法 JSON 字符串，bootstrap 仍可解析）、
`instanceId`、ISO 时间、`version`/`version-label`、`lastAccess`（只匹配 13 位
epoch，缺值 `0` 仍会暴露）、`uptimeMs`/`idleMs`、资源采样、PEM 证书体、隔离 HOME
的 side 路径。**出现新差异时先判断是"真动态值"还是 Rust 缺陷**：前者补规则（必须
写理由），后者改代码；禁止放宽比较或删断言。

覆盖的页面状态（23 个场景 / 65 个响应）：全局 Dashboard 空/休眠/运行、站点面板休眠/运行/失败/
启动中、boot 模式面板 starting/failed/paused、splash starting/failed/paused、
`/trust`、`/ca.crt`。

失败时把两侧原始 body、归一化 body 写到
`target/parity/browser/artifacts/pages/<scenario>/`，报告写 `pages/report.json`。

### 3. 交互语义（`browser/`，Playwright）

Playwright 不再比像素、不存截图 golden、不做 DOM digest 或 computed style 断言
（这些只能证明"外观近似"，会把属性顺序/空白/转义的差异糊掉）。它只验证**交互语义**：
同一操作在两侧发出相同请求（method/path/body）并到达相同 DOM 状态迁移；断言基于
选择器与文本，必要时比较归一化后的 `outerHTML` 结构。

本轮只保留 4 条最小交互用例（页面渲染本身已由第 2 层的字节比对覆盖）：

| 用例 | 触发 | 等待条件 |
| --- | --- | --- |
| 全局行 Start | `page.evaluate` 派发 `tr.service-row button[data-action="start"]` 的 click | `POST /api/sites/<uid>/action/start`（`X-RPX-Action: 1`）响应完成 → 行 `.dot` 变 `running` |
| 全局行 Restart | 同上，`[data-action="restart"]` | restart 请求响应完成 |
| 全局行 Stop | 同上，`[data-action="stop"]` | stop 请求响应完成 → `.dot` 变 `sleeping` |
| 站点面板 deps bind | 展开编辑器，填 alias/selector，点 `[data-dep-bind]` | `POST /__rpx__/deps`（body `{alias,selector}`）响应完成 → `[data-dep-row="<alias>"]` 出现 |

约定：只等「目标请求完成」+「指定选择器的文本/状态变化」，不断言 toast 出现时机、
动画或耗时；点击一律用 `page.evaluate` 派发，不用 fake clock、不用 `force: true`。
单条用例在负载下可能到 1.5min（python `http.server` 起停 + 就绪探测），属机器负载
而非 flake。

Phase 2 剩余（尚未覆盖）：starting/failed 等中间态的按钮可用性、面板 Start/Stop/
Restart、依赖 unbind 与候选展示、日志 SSE、自动刷新周期、toast 成功/失败、多服务
排序、WebKit。

## 用例结构

```toml
[[case]]
id = "runtime-route-env"
matrix = "RUNTIME-02"
title = "route environment injected into the managed command"
ts_evidence = ["packages/rpx/src/site-supervisor.ts:1001"]

[[case.ports]]
name = "site"

[[case.files]]
path = "state/config.json"        # state/ = $HOME/.stacks/rpx, project/ = 工作目录
content = """{ "daemon": { "startupTimeoutMs": 8000 } }"""
# 可选：固定 mtime，给依赖 Last-Modified/ETag 的静态文件用例用
# mtime_ms = 1700000000123

[[case.steps]]
cli = ["start", "--cwd", "${project}", "--", "python3", "server.py"]

[[case.steps]]
http = { method = "GET", url = "http://127.0.0.1:${site}/" }

[[case.steps]]
snapshot = { path = "project", exclude = ["server.py"] }
```

步骤类型：`cli`（可写 `{ args = [...], allow_failure = true, timeout_ms = 1 }`）、
`http`、`wait_http`、`sleep_ms`、`snapshot`、`write`。读步骤建议一律
`allow_failure = true`：契约被破坏时应落成 diff，而不是让用例直接报错退出。

`snapshot` 的文件按 `(规范化路径, 内容)` 排序：规范化后 `registry.d/<UID>.json`
会全部塌成同一个名字，仅靠目录顺序得到的快照是排列不稳定的。

## 已登记差异（divergence registry）

`tests/parity/divergences.json` 是唯一允许“不一致但仍算已知”的地方。每条必须有
`id`、`matrix`、`case`、`reason`、`owner`、`test`；对应用例在 `[[case]]` 里写
`divergence = "DIV-00x"`。登记差异的用例状态为 `DIVERGES <id>`：**不计入 pass**、
差异仍写入 `target/parity/failures/`、退出码不因此失败。任何新增契约差异都必须先
登记再讨论是否修基线。

## 需要 settle 的用例

`runtime-fixed-upstream-async-boot`、`api-startup-failure-json` 在 `register` 之后有
`sleep_ms = 1000`。Rust 侧 daemon 的 registry 轮询与测试步骤存在竞态：不等待时
baseline 只能观察到 `<NO_CONNECTION: refused>`，无法验证“异步 boot 占位页”与
“api 启动失败 JSON 信封”这两个契约本身。等待 1s 后两侧都稳定落在同一状态，
这两个用例才真正开始比较契约。

## 基线漂移

`baseline.lock.json` 与基线目录任何一个文件不一致时，harness 会在启动时直接失败。
升级基线必须单独提交：重跑 `cargo run -p rpx-parity -- --write-lock`、重跑
`just parity-templates-update`（页面模板）、重生成 golden、人工审阅这三处的 diff。
禁止在行为修复中夹带基线升级。

## 已知环境约束

- 这台机器 `inotify.max_user_instances=128` 是与其他会话共享的配额：TS daemon 偶发
  `ENOSPC: no space left on device, watch '.../registry.d'`，表现为
  `rpx daemon exited during startup (code 1)`。不是代码问题，重跑即可。
- 长时间反复跑用例会残留 `daemon:start --foreground` 进程（Rust 单测也会泄漏），
  load 升高后 TS 侧 60s 超时会随机出现。跑全量门禁前先清理陈旧 daemon：
  `ps -eo pid,etimes,args | grep 'daemon:start' | awk '$2>120 {print $1}' | xargs -r kill -9`。

- TypeScript 基线在 Linux 上默认通过 systemd 用户单元拉起 daemon；沙箱内先用
  `daemon:start --http-port 0 --https-port 0 --hostname 127.0.0.1 --listen-port-start …`
  启动“直连 daemon”，可避开该系统单元路径（与 Rust 侧行为一致）。
- `register` 在未启动 daemon 时会尝试安装用户服务，因此用例使用 `--skip-spawn`
  或先启动 daemon。