# Rust 版 rpx 与 TS 基线系统性对齐方案

> 状态：Phase 0/1/2 已落地（`tests/parity/` + `just parity-*`）；当前 50 条差分用例
> 全部通过；`tests/parity/divergences.json` 保留 5 条记录（DIV-005..DIV-009）：Rust 版 `rpx skill` 文档文本（DIV-005）、`scan` 批准裁剪（DIV-006）、`--no-on-demand` 语义（DIV-007）、Host 严格回环匹配（DIV-008）、WebSocket 透明隧道（DIV-009）；`imgx` 图像变换已按用户要求移除，不再作为对齐项；`ts-test-map.toml` 已将 `imgx.test.ts` 与 `scan.test.ts` 标为 not-applicable（`scan` 为经用户确认的批准裁剪，见 `DIV-006`）；真实 Vite 已进入 CI 门禁。
> 基线：`/home/yinhf/work/rpx-main-baseline/packages/rpx`（`@vuact/rpx@0.13.1`，commit `976f5a2`，214 个文件）
> Rust 仓库：`/home/yinhf/work/rpx`，分支 `rust`；当前以 `git log -1` 为准
> 原则：先建立可重复的 TS 差分基线，再修行为；实际交付以 `rust` 分支提交与门禁结果为准
>
> **2026-12-25 基线升级说明**：基线已从 0.13.0 升级到 v0.13.1，并迁移 `68062ec feat(supervisor): pick and switch upstream ports`。第 1、2 节中“多 HTTP 端口一律报 `multiple HTTP ports found`”以及 `RUNTIME-01` 的旧描述是 0.13.0 时期的历史复盘，已被 v0.13.1 取代：现行语义是按 `GET /` 分类、等待候选稳定、自动选 decisive 后端，并支持 dashboard `pinnedUpstreamPort` 热切换；对应差分用例为 `runtime-pick-and-pin-upstream` 与 `runtime-two-http-ports-selects-one`。矩阵计数为 126 个 TS 测试文件：116 ported、10 not-applicable、0 todo。

---

## 1. 问题复盘

### 1.1 为什么有 200+ 单测仍会漏掉 Vite 打不开、Dashboard 不一致、端口发现语义偏差

当前 Rust 测试规模并不小：源码与测试中约 **272 个 `#[test]` / `#[tokio::test]`**（真实 Vite 用例由 `just vite-e2e`/CI 单独运行，不混进默认 nextest）。TS 基线有 **125 个 `*.test.ts`，约 28,306 行测试**。但测试数量没有转化为行为一致性，根因不是“测得少”，而是**测试 oracle 错了**：大量测试以 Rust 当前实现和 Rust 自造的兼容假设为预期，而不是以 TS 行为为预期。

典型证据：

1. **默认启动路径没有被测试覆盖。**
   - 上一轮 Vite 打不开的根因是：默认 managed 服务同时被注入 `PORT`/`RPX_PORT`，Rust 等待注入端口，但 Vite 6 忽略这些变量并监听 5173。
   - `crates/rpx/src/runtime.rs` 的端口测试主要用显式命令 `python3 -m http.server ...`，验证“自己选端口”的单一路径；`crates/rpx/tests/vite_compat.rs` 有一个手写的 fixed-port 假 Vite 服务器，真实 Vite 用例当时需要外部项目路径且 `#[ignore]`；现已改为仓库内 fixture + CI job。
   - 也就是说，`rpx start -- npm run dev` 这类**真实默认命令、默认配置、真实框架行为**从未进入必过门禁，直到手工运行真实项目才暴露。

2. **测试把 Rust 的偏差固化成了“正确行为”。**
   - TS `socket-discovery.ts` 与 `site-supervisor.ts` 对多 HTTP 端口的语义是：只要候选端口数 > 1，一律报 `multiple HTTP ports found (...); provide --upstream-port`，即使候选里包含注入的 `PORT`。
   - Rust `runtime.rs` 当前 `select_discovered_port` 却“多个端口且包含 injected 时优先选 injected”，并且有单测 `select_discovered_port_prefers_injected_and_rejects_ambiguous_lists` 为该行为背书。这个单测越绿，离 TS 越远。
   - 同类问题还包括：Rust 自造 `RPX_PORT` 并注入，而 TS 只注入各路由的 `portEnv`（默认 `PORT`）以及 `RPX_SITE_HOST`/`RPX_SITE_URL`；Rust 的 discovery 条件只判断 `upstream_port.is_none()`，没有 TS 的 `source === 'registry' && !upstreamPort && !selfRegisters && routes.length === 1` 限制；Rust 在 Linux 上排除了“当前进程已持有的 socket inode”，而 TS 基线依赖 Bun listener 的 CLOEXEC 看不到这些 fd；该排除已保留为 Rust 运行时护栏，并在 `port_discovery.rs` 注释与测试中记录原因。测试没有逐条对照 TS 源文件，因此其他差异当时全部存活。

3. **Dashboard 测试只锁住了“字符串存在”，没有锁住“页面可操作、样式一致”。**
   - `crates/rpx/tests/dashboard_ui.rs` 主要断言 `id="services-table"`、`id="services-body"`、若干列标题、内联脚本不含外链、关键 CSS/HTML 片段存在。
   - TS 基线有 50+ 条 `dashboard-page.test.ts` 场景，覆盖行内链接/按钮/依赖编辑未确认状态/空数据/关系区/资源轮询/启动横幅/转义等；并且真实页面由 CSS、DOM、内联 APP_SCRIPT 共同工作。
   - Rust 虽然内嵌了 TS `APP_SCRIPT`，但 HTML 模板与 CSS 是另一套实现；只靠子串断言无法发现：
     - CSS 选择器/布局与 TS 不同；
     - 元素 id/class 与内嵌脚本预期不一致；
     - 按钮/表单/复制/搜索/日志/依赖编辑在浏览器中不可用或行为不同；
     - 移动端/长文本表格回流、颜色、间距、图标差异。
   - 没有 Playwright/浏览器测试，也没有 `DOM + computed style + 截图` 对照。

4. **文档把裁剪写成“已知差异”，但没有阻断门禁。**
   - `docs/compatibility.md` 明确列出 `projectViews`/`projectOpen`、`scan`、请求/响应头增删改、站点活动流、`cert-inspect`/系统信任自动修复等“未实现”。
   - 但上一轮交付时仍以“核心对齐完成”收尾，`just check` 全部通过，说明**没有任何门禁把“未实现项”与“可发布/可宣称完成”关联起来**。
   - 更严重的是，兼容文档中的部分条目本身没有以 TS 基线核实：TS 基线中并不存在独立的 `rpx scan` 命令或通用“任意请求/响应头增删改”配置（详见矩阵）；`header-modification.test.ts` 测的是一个复制出来的 `normalizeHeaders` 辅助函数，不是生产调用链。文档、旧评审结论、任务描述之间互相引用，形成了“幽灵差异”。

5. **平台与生命周期测试不足。**
   - Linux `/proc` 测试只测解析函数和模拟树，没有在真实多线程子进程（children 挂在非 leader 线程）、继承 socket、daemon 自身监听 socket、端口竞争、启动超时、多端口、多路由下走完整启动流程。
   - macOS `ps`/`lsof` 只有字符串解析测试，没有真实的 `ps`/`lsof` 非零退出但 stdout 部分有效的容错验证，也没有 macOS CI。
   - 真实 Vite E2E 已改为仓库内 fixture + 独立 CI job，不再需要手动传 `RPX_VITE_PROJECT`；它仍不进 `just check`，避免本地每次跑 npm 安装。

### 1.2 缺口分类

#### A. 测试类型缺口

| 缺口 | 现有覆盖 | 为什么不够 | 需要补的测试 |
| --- | --- | --- | --- |
| TS 基线差分 / golden | 基本没有；Rust 测试只断言 Rust 当前输出 | oracle 是 Rust 自己，偏差会被绿灯掩盖 | 黑盒差分 harness：同一 fixture 同时跑 TS 与 Rust，比较标准化 stdout/stderr/JSON/HTTP/FS/进程 |
| TS 测试逐文件移植 | Rust 只有 7 个测试文件、约 272 个测试；未与 125 个 TS 测试文件建立映射 | 只挑了容易写的 helper/局部场景，漏掉默认路径、错误分支、边界与回归 | 建立 125 文件 manifest，逐文件映射到 Rust 测试/差分用例/已批准差异，CI 拒绝未映射文件 |
| 真实项目 E2E | 1 个真实 Vite `#[ignore]`，依赖仓库外 `/home/yinhf/work/rpx-vite-test` | 不进入门禁；没有多端口/多路由/SSE/WS/上传/TLS 项目 | 仓库内 fixture 项目 + CI 必跑：Vite dev/build/preview/HMR、多路由、多端口、SSE/WS、大响应、上传 |
| 页面验收（HTTP 响应体 + 交互） | 只有 HTTP 字符串断言、且断言的是 Rust 自己的输出 | 服务端渲染模板被重写，字节级差异（转义/空白/属性顺序）无人发现 | 模板逐字移植 + 响应体字节比对（`just parity-pages`）；Playwright 只做交互语义（请求序列 + DOM 状态迁移） |
| 默认配置与默认命令 | 多为显式 `upstreamPort`/显式 python 命令 | Vite 故障正是默认命令路径 | 默认 `rpx start -- <dev cmd>`、默认 managed 路由、无 `upstreamPort`、无 `routes`、`selfRegisters` |
| 端口/进程生命周期 | 有少量 restart/idle 测试 | 缺多端口冲突、候选含注入端口、子进程树、线程 children、daemon 自身 listener、失效 socket、超时/早退/重试 | 启动流程级集成测试 + 进程/seam 注入双轨 |
| 多平台 | Linux 本地跑；macOS 仅解析 helper | `ps`/`lsof` 和系统信任只存在于代码，不在 CI | Linux + macOS CI；unsupported 平台显式错误测试；平台差异记录 |
| 并发/锁/崩溃恢复 | 有零散 registry/daemon 测试 | 缺双 daemon、锁竞争、半写文件、崩溃恢复、generation 冲突的 TS 对照 | 并发/故障注入差分用例 |
| 契约/schema 校验 | 以字段存在为主 | 缺完整 JSON schema、字段顺序、method/status/header/错误体、DTO 边界 | schema golden + 响应级断言（TS 与 Rust 同时通过） |

#### B. 流程缺口

1. **单一事实源没有固定。** 基线目录不在 git 中，版本/文件哈希未锁定；Rust 文档、任务描述、旧评审结论可以覆盖 TS 源码事实。
2. **兼容裁剪没有 owner、到期日、用户可见行为与验收测试。** “未实现”只是文档段落，不影响 release。
3. **测试与实现一起漂移。** 修改 Rust 行为时同步修改 Rust 测试，没有 TS 侧反向校验；helper 测试多于公共接口测试。
4. **“通过 `just check`”被等同于“功能对齐完成”。** `just check` 不含真实 Vite、浏览器、macOS、差分 harness，也不检查兼容文档与实现是否一致。
5. **发布前没有 parity checklist。** alpha 发布只依赖本地门禁和手工验证，缺少“未覆盖项阻断发布”的硬门槛。
6. **验证依赖临时环境。** 真实 Vite 验证使用仓库外目录与手工命令，不可复现、不可审计、不可回归。
7. **网络依赖门禁不稳定。** `cargo deny` 拉取 advisory-db 失败会阻断门禁或被迫跳过；缺少离线缓存/重试/明确 waiver 机制。

---

## 2. 单一事实源与兼容契约

### 2.1 基准定义与冲突裁决

**唯一行为事实源**：

1. TS 基线源码：`/home/yinhf/work/rpx-main-baseline/packages/rpx/bin/cli.ts`、`src/*.ts`；
2. TS 基线测试：`/home/yinhf/work/rpx-main-baseline/packages/rpx/test/*.test.ts`；
3. 同一基线在 Linux（主）与 macOS（平台相关路径）上的真实运行行为：HTTP 状态/头/体（含页面响应体逐字节）、CLI exit code/stdout/stderr、文件、进程、交互后的请求序列与 DOM 状态。

裁决顺序：

1. 若 TS 源码、TS 测试、真实运行三者一致：以该行为为准。
2. 若 TS 测试只测复制出来的 helper、或测试断言弱于生产行为：**以 TS 生产调用链 + 实际运行行为为准**，同时在测试移植清单中标为“helper 测试，需转写为公共接口测试”，不得用低价值测试替代真实契约。
3. 若 TS 自身存在平台分支或竞态：
   - 平台分支按平台各自对齐（Linux 与 macOS 分开记录）；
   - 竞态/非确定性字段走归一化（见 4.2），只比较稳定语义；
   - 不明确的场景先写“待裁决 RFC/issue”，不以 Rust 现状默认。
4. 若 TS 行为与用户实际反馈/期望冲突：**先按 TS 基线实现并指出冲突**，由用户决定是否登记为有意差异；不得静默选择 Rust 行为。
5. 若任务描述/旧文档提到 TS 基线中不存在的功能（例如 `scan`、任意头增删改）：先核实基线，登记为“基线不存在/待定义”，不凭想象实现，也不把它写成 Rust 的沉默差距。

基线锁定要求：

- 在仓库新增 `tests/parity/baseline.lock.json`：记录基线目录、`@vuact/rpx` 版本（当前 `0.13.0`）、`src/`、`bin/`、`test/` 文件逐文件 SHA-256，以及提取时间。
- 升级 TS 基线必须单独 PR：重生成 lock、重跑差分、人工审阅 golden diff；禁止在行为修复 PR 中夹带基线升级。

### 2.2 必须逐字节 / 逐状态对齐的公共契约

以下属于外部可观察契约，必须通过差分测试：

- **CLI**：命令名与别名、参数/环境变量/默认值、帮助可发现性、stdout/stderr 分流、`--json` 字段名与字段顺序、错误码/错误文案、退出码；未知参数/冲突参数/缺参数的失败方式。
- **配置解析**：自动发现、`rpx.config.ts`/imports/refs/selectors/批量注册、冲突校验、依赖图、locator 规则、cwd/cwdKey 归一化。
- **Registry 与磁盘状态**：`.registry.lock` 锁目录/owner、原子临时文件 + rename、uid/generation/pendingReplacement、record 字段与 camelCase schema、不写旧版不认识的字段、rollback/GC 语义、文件权限（适用处）。
- **Daemon 控制协议**：v2 请求/结果 JSON（`version`/`requestId`/`daemonInstanceId`/`action`/`requestFingerprint`/`outcome`/`error`/`status`/`service`/`resource`）、幂等与 fingerprint、generation 失配、status/start/stop/restart/detach/reconcile/create-ephemeral/process-resources、daemon pid/state/lock。
- **Runtime**：启动条件、路由端口分配（`portEnv`/`defaultPort` 共享规则）、注入 env（含 `RPX_SITE_HOST`/`RPX_SITE_URL`，无自造 `RPX_PORT`）、端口发现（Linux `/proc` 全线程 children；macOS `ps`/`lsof` 部分 stdout 容错；单次 500ms HTTP 探活，4xx/5xx 也算 HTTP）、多端口错误、轮询 deadline/错误文案、fixed `upstreamPort` 与异步 boot/starting/placeholder、selfRegisters、依赖 env 模板、启动状态机 starting/failed/running/sleeping、auto-start cap、idle/reap、早退/重启。
- **Proxy / Gateway**：Host 匹配、path 选择与 `pathRewrites`/`stripPrefix`/`cleanUrls`、静态文件规则/404/301、请求转发头（`host`、`x-forwarded-for`、`x-real-ip`、`x-forwarded-proto`、`x-forwarded-host`、`origin`/`changeOrigin`、hop-by-hop 剥离）、响应头/状态码/流式行为、gzip 触发条件与头处理、WebSocket/SSE/长连接、上传大小限制、超时、上游池/负载均衡健康语义、ACME challenge、短链/重定向。
- **TLS/CA/hosts/trust**：Root CA 文件路径与复用、leaf 签发 SAN/CN/有效期/缓存、`--certs-dir` 覆盖、SNI 选择、证书指纹/信任判定、`--install-trust`/自动修复的 Linux 核心路径与失败输出、`/etc/hosts` 标记/清理/原子性、macOS resolver 与 dns-state（平台相关）。
- **Dashboard / 站点面板 / trust 页面**：HTTP 路由、method/status、`cache-control: no-store`、JSON DTO 全字段（含 `listeners`/`sharedPorts`/`sites`/`activity`/`capabilities`/`registration`/关系/错误）、**HTML 响应体逐字节等同**（模板逐字移植，只规范化真正动态的值）、交互语义（同操作同请求 + 同 DOM 状态迁移）、安全转义、Host/Origin 守卫、日志 SSE、依赖编辑、动作接口。
- **高级功能**：`projectViews`/`projectOpen` 元数据与 `/config`、`/open` 行为；`cert-inspect`；站点 activity 统计与日志 SSE；API 服务 `apiStartupFailure` JSON。
- **错误契约**：所有失败路径必须给出与 TS 相同类别、相同状态码/退出码、相同机器可读 code/JSON 结构；不在失败时返回无关的 HTML 占位页或静默降级。

### 2.3 允许的显式差异与记录方式

默认目标：**零行为差异**。仅以下类别允许登记为有意差异：

- 非确定性/环境相关字段：PID、端口、绝对临时路径、时间戳、证书随机密钥/指纹、日志时间戳、并发时序；
- 纯内部实现差异：Rust 错误类型、线程模型、内存布局、非公开日志措辞（但若日志属于用户可见输出/测试契约，则不可算内部）；
- 平台限制：例如某功能依赖仅 macOS 存在的工具；必须按平台给出行为，Linux 核心路径必须实现，非 Linux 要么提供等价实现，要么返回明确错误并登记；
- 经用户批准的裁剪：必须登记 owner、到期/复核版本、用户可见行为（显式错误而非静默缺失）、替代路径。

记录载体：`docs/divergences.md`（或 `tests/parity/divergences.json` 生成文档），每条必须包含：

```yaml
id: DIFF-001
ts_evidence: packages/rpx/src/foo.ts:123 + test/foo.test.ts:45
rust_behavior: 明确描述
category: platform | internal | approved-cut | nondeterministic
reason: 为什么不能对齐
user_visible: 报错文案/HTTP 状态/CLI 退出码/功能不可用说明
waiver_owner: name
review_by: version/date
verification: 对应测试或 gate 规则
```

禁止：
- 把“未实现”写成“兼容裁剪”却继续让命令成功返回空结果/占位页；
- 在 Rust 内部新增 TS 没有的公共 env/字段/路由并宣称为兼容（例如 `RPX_PORT`、自造 `/activity` 端点）；
- 修改兼容文档而不更新矩阵/测试；
- 绕过 parity gate 发 alpha。

### 2.4 “完成”的定义

一个功能项只有在以下四条同时满足时才可标为“已对齐”：

1. 矩阵中 TS 证据已核实；
2. 差分/契约测试通过（或已批准 divergence 且有专门测试）；
3. 真实项目/浏览器/平台测试（适用时）通过；
4. `docs/compatibility.md` 由矩阵生成或强校验一致，无“未实现但默认可用”的描述。

---

## 3. 完整功能矩阵

> 优先级：**P0** = 阻断 alpha/核心正确性；**P1** = 核心 parity 必须完成后再发布 beta；**P2** = 跨平台/低风险/待定义或经批准延后。
> 测试文件默认位于 `packages/rpx/test/`；Rust 文件位于 `crates/rpx/src/`、`crates/rpx-core/src/`、`crates/rpx/tests/`。
> 下表是初始 gap 清单，其中“未/缺失”描述是立项时的历史状态；当前完成状态以本页 header 和 `tests/parity/ts-test-map.toml` 为准，50 条差分用例全部通过。

### 3.0 当前状态快照（2026-12-25）

> 3.1–3.7 是立项时的原始 gap 清单，正文里的“未实现/缺失”只代表当时状态，保留作审计轨迹。下表是当前实际状态；更细的逐文件映射以 `tests/parity/ts-test-map.toml` 为准。

| ID | 当前状态 | 主要证据 |
| --- | --- | --- |
| DAEMON-02 | 已实现共享/专用 listener、SNI 动态签发、CA、Host/Origin 守卫、ACME webroot/按需 ACME、`--local-ca-*`/`--install-trust`/`--max-tls-contexts` 与生产证书匹配 | `crates/rpx/src/gateway.rs`、`acme.rs`、`daemon.rs`；`crates/rpx/tests/gateway.rs`；`parity` PROXY/GATE 用例 |
| RUNTIME-02 | 已实现按 `routes` 分配/共享端口、`portEnv` 注入、`RPX_SITE_HOST`/`RPX_SITE_URL`、`selfRegisters`、多路由 `pathRewrites`；不再注入自造 `RPX_PORT` | `runtime.rs::spawn_service_core`；`parity` `runtime-route-env`、LOAD-BALANCE 用例 |
| RUNTIME-03 | 已实现 Linux 全线程 children、tcp/tcp6、fd inode、HTTP 探活；额外排除 daemon 自身被继承的非 CLOEXEC socket（Bun 侧默认 CLOEXEC，避免误报，属于运行时护栏） | `port_discovery.rs`；fixture + 真实子进程测试 |
| RUNTIME-04 | 已实现 macOS `ps`/`lsof`、非零退出但 stdout 非空容错、继承端口排除；2026-12-25 在 MacBook Pro（macOS 26.7.1 / rustc 1.100.1）本地跑通 `cargo test --workspace --all-features` 与 `clippy -D warnings` | `port_discovery.rs`；macOS 本地测试记录（rpx-cli 190 单测 + 51 集成测试全部通过） |
| RUNTIME-05 | 已改为整个 connect/write/read 共用一个 500ms 预算，与基线 `fetch` + abort 超时一致；4xx/5xx 仍算 HTTP | `probe_http` 及单测 |
| RUNTIME-10 | 已纳入仓库内真实 Vite fixture；`just vite-e2e` 跑 dev/HMR/stop/restart/build/preview，CI `vite-e2e` job 必跑 | `tests/fixtures/vite-project`、`crates/rpx/tests/vite_compat.rs`、`justfile`、CI |
| DASH-04 | 已实现 `apiStartupFailure` 502 JSON，含 `service_startup_failed`、message、dashboardUrl；WebSocket upgrade 不走该分支 | `proxy.rs::api_startup_failure`；`parity` `api-startup-failure-json` |
| PROJECT-01 | 已实现 `projectViews` v2 `/config`、`projectOpen` v1 `/open`、元数据发布、项目范围校验、注册副作用；页面模板与基线字节一致 | `project_view.rs`、`project_open.rs`、`daemon.rs` 单测与 daemon 集成测试 |
| CERT-01 | 已实现证书指纹/CN/SAN、信任检测与 Linux/macOS/Windows 安装根 CA；`cert-inspect` 等价的证书解析由 `tls.rs` 提供 | `tls.rs`、`gateway.rs`；`crates/rpx/tests/gateway.rs` |
| TLS-01 | 已实现 CA 复用/互斥、leaf SAN/SNI、`--certs-dir`、https listener、`--install-trust` | `tls.rs`、`gateway.rs`、`daemon.rs` |
| GATE-01 | 已实现 fragments、默认目录、gateway CLI、ACME webroot/按需签发、TLS/SNI | `gateway.rs`、`acme.rs`；gateway 集成测试 |
| PLAT-03 | Linux 用户级 systemd 默认路径已实现；自定义参数仍走 detach，属于明确平台裁剪 | `systemd_status.rs`；CLI 启动选择测试 |
| PLAT-04 | macOS resolver/DNS 已实现运行期应答器与 `/etc/resolver/*`；非 macOS 仅清理，按平台差异处理 | `dns.rs`、`runtime.rs` |
| PLAT-05 | 非 Linux/macOS discovery 返回明确错误 `automatic upstream discovery is supported on Linux and macOS only; provide --upstream-port` | `port_discovery.rs` |
| CLI-01 | 新增空 registry 下 `start/stop/restart/logs` 的 V8 TypeError 差分用例，以及 management `--listen-port` 的取值校验顺序；CLI 错误信封/退出码继续由 `cli-*` 用例覆盖 | `tests/parity/cases/cli.toml::cli-manage-empty-registry`、`cli-manage-listen-port-validation` |

真实 Vite 回归说明：fixture 在 `tests/fixtures/vite-project`，首次运行自动 `npm ci`；本地用 `just vite-e2e`，CI 由独立 `vite-e2e` job 执行，不再依赖仓库外的 `RPX_VITE_PROJECT`。

macOS 实测：2026-12-25 在 MacBook Pro（macOS 26.7.1 / rustc 1.100.1）跑通 `cargo test --workspace --all-features` 和 `cargo clippy --workspace --all-targets --all-features -- -D warnings`；过程中修复了 BSD `kill` 进程组语法、`/proc` 代码编译隔离、`/private/var` realpath 断言和 DNS 锁跨 await 告警。

### 3.1 CLI 与配置

| ID | 对齐项 | TS 证据 | 当前 Rust 状态 | 优先级 | 验收方式 |
| --- | --- | --- | --- | --- | --- |
| CLI-01 | 命令集合、参数/flag/env 默认值、帮助、未知/冲突参数错误、exit code、stdout/stderr 分流 | `bin/cli.ts:809-1440`（`start/register/stop/restart/logs/unregister/sites/inspect/config:resolve/ps/gateway/daemon:* /dns:reconcile/dashboard/skill/version`）；`test/cli.test.ts`、`test/cli-runtime.test.ts`、`test/launcher*.test.ts` | 18 个命令基本存在；参数默认值/错误文案/退出码未与 TS 逐项差分；`--scope-root` 等部分仅校验 | P0 | CLI 差分矩阵：每命令×每参数×成功/失败，比较 exit/stdout/stderr/JSON；未知参数与 help 文本规则 |
| CLI-02 | `--json` 信封、字段顺序、错误输出位置；批量注册行数组；`inspect` schemaVersion=1 与字段顺序 | `src/inspect.ts:1-150`（`INSPECT_SCHEMA_VERSION`、`collectInspectReport`）；`test/inspect.test.ts:236-280`、`test/cli.test.ts` | 已有 `--json` 与 `inspect`，但字段顺序/错误信封/`unavailable` 透传/`localUrl` 等未做 TS 直接差分 | P0 | golden JSON 字节对比（动态 token 归一化）+ 错误分支矩阵；`inspect` 不启动/不升级 daemon 的行为测试 |
| CONFIG-01 | 配置发现、TS/JS 配置加载、imports/refs/selectors、批量计划、冲突校验、依赖图 | `src/config.ts`、`config-resolve.ts`、`config-batch.ts`、`config-select.ts`、`managed-site.ts:200-360`；`test/config*.test.ts`、`test/fork-config-batch-edge.test.ts`、`test/managed-site.test.ts`、`test/service-*.test.ts` | 已有 config_resolve、refs、batch、部分冲突检查；与 TS 的错误文案/选择器语法/依赖展开/批量顺序可能不一致；无逐文件 TS 测试映射 | P0 | 配置 fixture 差分（resolved JSON、registry 结果、错误）；逐 TS 测试文件映射并在 CI 禁止未映射 |
| CONFIG-02 | 项目发现/onDemand roots/preset/`site-resolver` 路由默认化（`routes` 缺省、`selfRegisters`、`portEnv/defaultPort`） | `src/site-resolver.ts:258,366-400,461-495,554+`；`test/site-resolver.test.ts`、`test/on-demand.test.ts`、`test/start-on-demand.test.ts` | Rust 有部分开发配置解析与显式路由字段，但尚未证明目录发现/preset/默认路由生成与 TS 一致；兼容文档未完整描述 | P1 | 发现 fixture 差分：目录树/配置/registry 合并顺序、冲突优先级、默认 routes、selfRegisters；启动流程测试 |

### 3.2 Registry 与 Daemon 控制/生命周期

| ID | 对齐项 | TS 证据 | 当前 Rust 状态 | 优先级 | 验收方式 |
| --- | --- | --- | --- | --- | --- |
| REG-01 | Registry schema/校验、uid/claims/locator、cwdKey、generation、pendingReplacement、事务与回滚、symlink 防护、原子写/文件锁 | `src/registry.ts:239-343,434-520,820-1120,1123-1320`、`service-identity.ts:102-240`；`test/registry.test.ts`、`test/service-identity.test.ts`、`test/fork-*-edge.test.ts` | 有 `PersistentServiceRecord`、`.registry.lock`、原子写、generation；高级事务/回滚/pendingReplacement/symlink/并发锁细节未差分 | P0 | 文件系统差分：同操作序列下 registry 文件字节（动态值归一化）、锁目录/owner、失败回滚、并发写冲突、TS↔Rust 互读互写 |
| CTRL-01 | Control 协议 v2：status/start/stop/restart/detach/reconcile/create-ephemeral/process-resources；请求/结果 schema、fingerprint、幂等、拒绝、generation 失配、超时/清理 | `src/daemon-control.ts:21-90,201,390-560,687-705`；`test/daemon-control.test.ts`、`test/fork-daemon-control-edge.test.ts` | Rust 已有 control v2 基础结构（`crates/rpx/src/control.rs`、`daemon.rs`）；幂等/重放/拒绝结果字段/崩溃恢复未完整差分 | P0 | 控制请求/结果 golden；重复请求、过期 generation、未知 action、断连/重启恢复、并发控制序列测试 |
| DAEMON-01 | Daemon 生命周期：pid/lock、启动/停止/重启/升级、后台 detach、状态文件、默认端口、`daemon:start/stop/status/restart` | `src/daemon.ts:635-807`、`daemon-runner.ts`、`daemon-upgrade.ts`、`linux-user-systemd.ts`；`test/daemon.test.ts`、`test/daemon-runner.test.ts`、`test/daemon-upgrade.test.ts`、`test/daemon-init-order.test.ts` | 已有基本 daemon/control 与 Linux 用户级 systemd 安装/启动/停止/重启；升级/幂等/异常退出与 TS 未差分 | P1（核心 daemon P0） | 生命周期 E2E：双启动、stale pid、崩溃重启、升级、并发 start；systemd 差异进入 divergence registry（或实现）并在 CLI 返回说明 |
| DAEMON-02 | 共享监听器、dedicated listener、TLS 上下文、SNI、证书签发/轮换、Host/Origin 守卫、ACME webroot 重定向 | `src/daemon.ts:369-430,587-628,635-807`、`dedicated-listeners.ts`、`https.ts`、`sni.ts`、`local-ca.ts`；`test/daemon.test.ts`、`test/dedicated-listeners.test.ts`、`test/https.test.ts`、`test/sni*.test.ts`、`test/local-ca.test.ts`、`test/acme-challenge.test.ts` | Rust 已有共享 HTT/P、SNI 动态签发、CA、Host/Origin 校验、dedicated listener；`RedirectHttps` 的 ACME webroot 未接入、`--local-ca-dir`/`--install-trust`/`--max-tls-contexts` 缺失（兼容文档自述） | P1 | 证书字段/握手/SNI/重定向差分；ACME challenge 文件 fixture；本地 CA 与信任安装测试；未支持选项 CLI 显式错误 |

### 3.3 Runtime：进程监管、端口发现、路由启动

| ID | 对齐项 | TS 证据 | 当前 Rust 状态 | 优先级 | 验收方式 |
| --- | --- | --- | --- | --- | --- |
| RUNTIME-01 | Discovery 条件严格限制：`registry && !upstreamPort && !selfRegisters && routes.length === 1`；多端口（即使包含注入端口）一律报 `multiple HTTP ports found (...); provide --upstream-port`；单端口写入 `routes[0].portEnv`；不支持平台明确报错 | `src/site-supervisor.ts:591-598,684-695,792`；`src/socket-discovery.ts:144-161`；`test/site-supervisor.test.ts`、`test/socket-discovery.test.ts`、`test/proc-tree.test.ts` | Rust 当前 `runtime.rs:1077` 仅 `upstream_port.is_none() && supported()`；`select_discovered_port` 多端口优先 injected；缺少条件限制 | P0 | 真实启动流程集成测试：默认 Vite、无上游固定端口、多端口、含 injected 的多端口、2+ routes、selfRegisters、不支持平台；与 TS 输出逐字对比 |
| RUNTIME-02 | 路由端口分配与注入 env：按 `portEnv` 去重共享、`defaultPort` 选空闲端口、默认 route `PORT`、`RPX_SITE_HOST`/`RPX_SITE_URL`、**无 `RPX_PORT`**；`selfRegisters` 不注入/不发布路由；多 route `pathRewrites` 发布 | `src/site-supervisor.ts:591-598,845-934,1001-1007,1175-1176`；`src/site-resolver.ts:258,366-400,461-495`；`test/site-supervisor.test.ts:317,421`、`test/site-resolver.test.ts` | Rust `runtime.rs:1034` 仍注入 `RPX_PORT`；未按 `routes` 分配多端口/发布 `pathRewrites`；无 `RPX_SITE_HOST/URL`；`routes` 字段存在于 record 但未接入启动 | P0 | 多 route 应用 fixture（frontend/api/docs）：验证子进程 env 快照、端口互异/同 `portEnv` 共享、代理 `/api` 路由及 `stripPrefix`、日志；启动流程断言 |
| RUNTIME-03 | Linux `/proc` 发现：`descendantPids` 遍历每个 tid 的 `task/<tid>/children`，task 目录读取失败 fallback `[pid]`；fd 扫描 `socket:[inode]`；`/proc/net/tcp{,6}` 按 inode 取 `fields[9]`；不错误排除 TS 不排除的 socket | `src/proc-tree.ts:1-33`、`src/socket-discovery.ts:58-77`；`test/proc-tree.test.ts`、`test/socket-discovery.test.ts` | Rust `port_discovery.rs` 已有线程 children 遍历，但失败直接 continue（缺 fallback）；排除当前进程 socket inode（TS 无此语义）；仅解析 helper 测试 | P0 | `/proc` fixture 差分 + 真实多线程子进程（fork 在非 leader tid）启动测试；daemon 自身 listener 不被误发现/不误伤子进程 listener；与 TS 输出一致 |
| RUNTIME-04 | macOS 发现：`ps -axo pid=,ppid=` 解析；`lsof -F pn` 按 owned pid 过滤；`lsof` 非零但 stdout 非空时仍采用；`ps` 失败报错 | `src/socket-discovery.ts:12-25,79-136`；`test/socket-discovery.test.ts`、`test/proc-tree.test.ts` | Rust `port_discovery.rs` 已实现 ps/lsof 解析和部分容错，但判断 `trim` 非空、额外排除自身继承端口与 TS 不一致；无 macOS 运行 CI | P0/P1 | seam 单测覆盖非零退出+部分 stdout、空 pid、多行 p/n、空 stdout 抛错；macOS CI 运行真实 ps/lsof 和发现流程 |
| RUNTIME-05 | HTTP 探活：单次 500ms GET loopback；任何 HTTP 响应（含 4xx/5xx）为 true；异常/超时 false | `src/socket-discovery.ts:27-30,154-160`；`test/socket-discovery.test.ts` | Rust `probe_http` 当前 connect/write/read 各 500ms（最坏约 1.5s），HTTP/1.0 字节判断 | P0 | 慢响应/4xx/5xx/非 HTTP/挂起服务测试，严格验证总超时 ≈500ms 与排序去重；差分可观测耗时窗口 |
| RUNTIME-06 | 发现轮询 deadline/错误：`startupTimeoutMs` 内轮询，超时文案 `did not discover an HTTP listener within ${Math.round(ms/1000)}s`；多端口错误外层包装 `upstream discovery failed: ...`；发现成功后 drive readiness | `src/site-supervisor.ts:684-695,851-890`；`test/site-supervisor.test.ts:487,507,811` | Rust 超时文案为 `...within {}ms{detail}`，多端口错误包装/单端口后 readiness 逻辑不完全一致 | P0 | 冻结/注入 clock 的伪进程或极短 startupTimeout 集成测试，逐字断言错误；早退、超时、多端口、发现的顺序测试 |
| RUNTIME-07 | 显式 `upstreamPort` managed 记录也走异步 boot/starting/placeholder，不绕过；API 服务保持同步等待；暂停/失败重试 | `src/daemon.ts:892-945,977-1005,1558-1600`；`test/daemon.test.ts`、`test/start-on-demand.test.ts` | Rust `runtime.rs:1201` 对 `record.upstream_port` 立即返回；proxy 异步 boot 条件含 `record.upstream_port.is_none()`，固定端口绕过启动流程 | P0 | on-demand E2E：固定端口首次请求返回 starting/503 或 boot 面板，后台启动后重试成功；失败/限流返回正确状态；与 TS 行为差分 |
| RUNTIME-08 | 依赖 env 模板渲染、OAuth/扩展环境变量、unset/可选无绑定；不再依赖自造 `RPX_PORT` | `src/dependency-env.ts`、`dependency-selectors.ts`、`site-supervisor.ts:623-660,1001-1007`；`test/dependency-env.test.ts`、`test/site-supervisor-dependencies.test.ts`、`test/service-dependencies.test.ts` | Rust `dependency.rs`/`runtime.rs` 有模板渲染与依赖启动；现有测试使用 `$RPX_PORT`，移除后需改用 `PORT`/路由 env；需保证 OAuth 模板不回归 | P0 | 依赖模板 golden；子进程实际 env 捕获；依赖启动失败/弱依赖/环检测；现有 OAuth 相关测试回归 |
| RUNTIME-09 | 生命周期状态：starting/failed/running/sleeping/active、boot_failures、auto-start cap、idle reap、cwd-missing reap、长 idle 定义 GC、崩溃自愈 | `src/site-supervisor.ts:228-317,700-780,955-990,1010-1160`；`test/site-supervisor.test.ts`、`test/site-supervisor-dependencies.test.ts` | Rust 已有 `ServiceState`/starting/failed/锁/reap 部分；状态 DTO、错误文案、并发单飞/停止屏障、启动中 stop 与 TS 未完全差分 | P0 | 状态机差分测试 + 并发启动/停止/崩溃/重试；真实 managed 服务的完整生命周期 E2E |
| RUNTIME-10 | Vite 等默认子命令真实行为：不读 `PORT` 时发现实际默认 5173；HMR/WS 正常；build/preview 可用 | `site-supervisor.ts:591-695`、`start.ts:726+`；TS 相关测试 + 实际运行基线 | 上一轮真实 Vite 手工验证过，但当前 discovery 条件/多端口/`RPX_PORT` 改动会改变行为；E2E 默认 ignored、依赖外部项目 | P0 | 仓库内 Vite fixture + CI 必跑：config start、默认 start、HMR WS、stop/restart、build/preview；另跑真实 Vite ignored E2E 作为发布门禁 |

### 3.4 Proxy / Gateway / 静态 / TLS / Hosts

| ID | 对齐项 | TS 证据 | 当前 Rust 状态 | 优先级 | 验收方式 |
| --- | --- | --- | --- | --- | --- |
| PROXY-01 | 路由匹配（host 精确/通配/最长前缀）、`basePath`、`pathRewrites`/`stripPrefix`、`cleanUrls` 301、静态文件规则/dotfiles/目录索引、404/502/503 | `src/proxy-handler.ts:419-660`、`proxy-pool.ts`、`static-files.ts`、`host-routes.ts`；`test/proxy-handler.test.ts`、`test/proxy-pool*.test.ts`、`test/static-files.test.ts`、`test/host-routes.test.ts`、`test/gateway.test.ts` | Rust proxy/gateway 已有上述大部分；兼容文档称 `cleanUrls`/通配/静态/dotfiles 已对齐，但缺 TS 差分；多 route `pathRewrites` 运行时发布未接 | P0 | HTTP 差分 fixture：路由矩阵、状态码/头/体/重定向 Location、静态文件、路径穿越、cleanUrls query |
| PROXY-02 | 请求头转发与改写：Host 始终目标上游；`x-forwarded-*`/`x-real-ip`；`changeOrigin` 重写 Origin 并删除原 Origin；hop-by-hop/framing 头处理；WS 握手头过滤 | `src/proxy-handler.ts:480-500,529-588`、`proxy-pool.ts:1294-1330`；`test/change-origin.test.ts`、`test/proxy-handler.test.ts`、`test/header-modification.test.ts`（注意：该文件是复制 helper 的弱测试） | Rust 已实现 Host/XFF/Origin 大部分；无完整差分测试；兼容文档曾笼统写“请求/响应头增删改未实现”，与 TS 基线不符 | P0 | 上游回显服务器差分：所有关键头、多值/重复头、HTTP/1.1 大小写、Origin/changeOrigin、WS 握手；**不要实现 TS 不存在的任意头配置**，若用户需要则作为新需求单独定义并登记 divergence 或 TS 同期实现 |
| PROXY-03 | 响应压缩、流式/SSE、WebSocket 双向/分片/大消息、上传限制、请求/响应超时、上游连接池/负载均衡 | `src/proxy-handler.ts:234-330,681-778`、`proxy-pool.ts`、`load-balancer.ts`；`test/proxy-handler.test.ts`、`test/proxy-pool*.test.ts`、`test/websocket-proxy.test.ts`、`test/upload-limit.test.ts`、`test/start-lb-passthrough.test.ts` | Rust 有 gzip/SSE/WS 透明隧道/超时/轮询；与 TS 在 WS 终结方式、gzip 缓冲策略、连接池排队/健康检查上存在已知差异 | P0（WS/SSE/gzip/上传/超时）P1（LB 高级） | 协议差分：SSE 多事件、WS 升级/回显/关闭、大响应分块、gzip 头/解压、超时/断连、上传超限；负载均衡单独标差异或实现 |
| PROXY-04 | 重定向/静态路由、cleanOrigin、`origin` 覆盖等 registry route 投影 | `src/daemon.ts:318-365`、`redirect.ts`、`host-routes.ts:735-780`；`test/daemon.test.ts:120-150`、`test/redirect.test.ts` | Rust 具备静态/redirect/origin 部分；需差分校验字段与 legacy entry 行为 | P1 | 静态/redirect 路由 E2E + 字段契约 |
| GATE-01 | Gateway fragments 读取/合并、默认 sites/certs 目录、`gateway` CLI、ACME 重定向与 challenge、TLS/SNI | `src/gateway.ts:109-282`、`src/acme-challenge.ts`、`daemon.ts:587-628`；`test/gateway.test.ts`、`test/acme-challenge.test.ts`、`test/start-single-proxy-production-certs.test.ts` | Rust gateway.rs 已有 fragment/production cert/静态等；daemon RedirectHttps ACME webroot 缺失；与 TS gateway wrapper 行为未差分 | P1 | gateway fragment fixture、HTTP→HTTPS/ACME 文件、证书选择、错误日志；对齐后补 E2E |
| HOSTS-01 | `/etc/hosts` 标记、清理、锁、原子替换；macOS resolver/dns-state；`dns:reconcile` | `src/hosts.ts`、`src/dns.ts`、`src/dns-state.ts`；`test/hosts.test.ts`、`test/dns.test.ts`、`test/cleanup.test.ts` | Rust 已有 hosts 标记/清理/原子写；macOS 运行期 DNS 与 resolver 文件明确裁剪（`dns:reconcile` 仅清理） | P1 | 临时 hosts 文件 fixture 差分；权限失败/并发锁；macOS 平台项登记 divergence 或实现 |
| TLS-01 | Local CA 复用/首次互斥、leaf SAN/IP/SNI、`RPX_SSL_DIR`/`--certs-dir`、https listener、信任安装 | `src/local-ca.ts`、`https.ts`、`cert-inspect.ts`；`test/local-ca.test.ts`、`test/https.test.ts`、`test/cleanup.test.ts` | Rust 已有 CA/动态 SNI/证书目录；`--install-trust` 未实现；`cert-inspect` 缺失 | P1 | 证书属性/握手/SNI 差分（随机指纹归一化）；Linux 信任安装测试（隔离 trust store/env）；macOS trust 单测 |

### 3.5 Dashboard、站点面板、API 与用户可操作行为

| ID | 对齐项 | TS 证据 | 当前 Rust 状态 | 优先级 | 验收方式 |
| --- | --- | --- | --- | --- | --- |
| DASH-01 | 全局 Dashboard HTML 结构、内联 CSS/JS、全部 id/class、表格列、按钮、搜索/复制/日志/依赖编辑、空态/错误态、响应式（响应体字节等同 + 交互语义） | `src/dashboard-page.ts`（全局模板/CSS/交互）、`test/dashboard-page.test.ts`（50+ 场景） | Rust `dashboard.rs` + `dashboard_script.rs`；`dashboard_ui.rs` 只做字符串/HTML 片段断言；无浏览器/视觉验证；用户已反馈样式/操作不一致 | P0 | 模板逐字移植（`crates/rpx/templates/`，`parity-templates --check` 锁基线）+ 响应体字节比对（`just parity-pages`）；Playwright 只验证交互语义（请求序列 + DOM 状态迁移）；覆盖 boot/global/site/trust 页面 |
| DASH-02 | 全局 `/status.json` 契约：`buildGlobalStatus` 的 `daemon`/`services`/`listeners`/`sharedPorts`/`dashboard` 及每站点 `activity`/`capabilities`/relationship/registration 等完整字段 | `src/dashboard-status.ts:287-390,366-376`、`dashboard-server.ts:301,477-525`；`test/dashboard-status.test.ts`、`test/dashboard-server.test.ts`、`test/dashboard-daemon.test.ts` | 兼容文档称 Rust 保留旧兼容形，`listeners`/`sharedPorts`/`sites` 等未完整补齐 | P0 | golden JSON（字段顺序/类型/可选字段省略规则）+ 多服务/多 listener/static/managed/failed/starting 状态矩阵；旧字段若保留必须作为额外兼容层且不破坏 TS schema |
| DASH-03 | 站点面板 API：`/status.json`、`/resources.json`（live pid 200 / 无 pid 409）、`/log` 日志 SSE、`/deps` POST、`action/start|stop|restart`（method/`X-RPX-Action`/404/405/403/400）、`/ca.crt`/`/trust`、`/favicon.ico` 吸收 | `src/dashboard-server.ts:48-125,144-215,263-360,477-557`；`test/dashboard-server.test.ts`、`test/fork-dashboard-server-edge.test.ts` | Rust 已实现多数路由与依赖编辑；日志内容/SSE 帧格式/错误体/字段/方法守卫与 TS 未差分；`/resources.json` 细节需核对 | P0 | HTTP 契约差分：所有路由×方法×头×状态×body；SSE 事件帧与首帧日志尾；依赖编辑持久化与 generation；`cache-control: no-store` |
| DASH-04 | `serviceType: api` 非 WebSocket 请求在启动失败/限流时返回 TS JSON `apiStartupFailure`（502 + `{error:"service_startup_failed",message,dashboardUrl?}`），不返回 HTML 占位页 | `src/daemon.ts:892-945,977-1005,1558-1600`；`test/daemon.test.ts`（on-demand/api 相关）、`test/start-on-demand.test.ts` | Rust 当前 API 服务走同步等待，失败回退 `render_failed_page` HTML；未实现 JSON 分支 | P0 | 集成/HTTP 测试：api 服务失败、限流、无路由、WebSocket upgrade 例外（保持原行为）、dashboardUrl 拼接与转义；与 TS body 逐字对比 |
| DASH-05 | 站点 boot 模式面板、starting/failed/paused 占位页、`returnTo`、自动刷新 `Retry-After`、日志尾、超时/失败重试 | `src/site-splash.ts`、`dashboard-page.ts`、`daemon.ts:892-945`；`test/site-splash.test.ts`、`test/dashboard-page.test.ts` | Rust 已有 panels/占位页；HTML/CSS 已改为逐字模板，由字节比对覆盖 | P0 | 真实 on-demand 慢启动/失败/限流场景：响应体字节比对（`just parity-pages` 的 splash/boot-panel 场景）+ 自动重试网络流程的交互语义断言 |
| DASH-06 | 认证/Origin/Host 守卫、management listener 发布 `dashboard.json`、`trust` 页面说明、CA 下载头 | `src/dashboard-server.ts:263-285`、`daemon.ts:1380-1420,2100-2150`；`test/dashboard-single-proxy.test.ts`、`test/dashboard-daemon.test.ts`、`test/origin-guard.test.ts` | Rust 已有 Host/Origin 校验与 CA no-store；多 listener host 白名单/允许转发头/单代理模式需差分 | P1 | Host/Origin 矩阵、403 体/头、`dashboard.json` 字段、`/trust` HTML 转义、`/ca.crt` 头 |

### 3.6 Project Views / Activity / cert / 高级能力

| ID | 对齐项 | TS 证据 | 当前 Rust 状态 | 优先级 | 验收方式 |
| --- | --- | --- | --- | --- | --- |
| PROJECT-01 | `projectViews`（schemaVersion 2，`/config`）与 `projectOpen`（schemaVersion 1，`/open`）元数据、项目页 HTML/CSS/JS 与 API、项目范围校验、按 ref 启动/停止/导航、open 重定向/注册副作用 | `src/project-view-*.ts`（`project-view-types.ts:1-101`、`model.ts:240+`、`server.ts:22-122`、`client.ts`、`exec.ts:126+`、`page.ts:53-113`、`scope.ts`）、`project-open-server.ts:18-122`；`test/project-open-server.test.ts`、`test/project-view-*.test.ts`、`test/fork-project-*.test.ts` | 兼容文档明确“未实现”；`state.rs` 有 `project_views` 占位字段，`dashboard.json` 写 `None`；无 `/config`、`/open` 路由/模型/executor | P1 | project fixture E2E：元数据发布、`/config` DOM/交互、ref 解析与项目范围安全、start/stop、`/open` 302 Location/方法/查询参数/防开放重定向；与 TS 差分 |
| ACT-01 | 站点 activity：`SiteActivity` 幂等计数（`activeHttp`/`activeWebSockets`/`lastAccess`）、HTTP/SSE/WS 接入、状态 DTO 与 dashboard 展示；日志 SSE（`/log`） | `src/site-activity.ts:1-35`、`site-supervisor.ts:548-560`、`proxy-handler.ts:623-770`、`dashboard-server.ts:144-215`、`dashboard-status.ts:84-388`；`test/dashboard-status.test.ts`、`test/dashboard-server.test.ts`、`test/proxy-handler.test.ts`、`test/websocket-proxy.test.ts` | Rust DTO 有 `activity` 字段但当前主要由占位 0/连接计数组成，未区分 HTTP/WS 且未完全接入 SSE/WS 生命周期；`/log` SSE 已实现但未差分；**TS 基线没有独立“activity SSE”端点**，若确有需求需另立 RFC 以避免自定义路由 | P1 | 并发 HTTP/SSE/WS 活动计数与关闭幂等测试、`lastAccess` 语义；DTO/DOM 差分；`/log` SSE 帧；不新增 TS 不存在的 `/activity` 路由除非用户批准 |
| CERT-01 | `cert-inspect`：证书 SHA-256/CN/SAN DNS/IP、规范化 IP、验证链、macOS keychain/security listing 解析；系统信任自动修复（Linux 核心路径、macOS 路径） | `src/cert-inspect.ts:8-123`、`macos-trust.ts:15-175`、`cert-inspect.test.ts`、`macos-trust` 相关测试（当前套件未见独立文件需在移植清单核对） | 兼容文档声明缺失；Rust 有 TLS/CA 但无 `cert-inspect` 模块、无 `--install-trust`/`regenerateUntrustedCerts` 自动修复 | P1 | Linux：临时 trust store 或注入命令 seam 的信任安装/修复、证书解析、SAN/IP 规范；非 Linux/无 tool 时明确错误；macOS：seam 单测 + macOS CI 可选真实运行 |
| SCAN-01 | `scan` 能力核实 | 基线全仓检索：无独立 `rpx scan` 命令/模块；仅 `port-manager` bounded scan、`project-view-page` CSS scan、onDemand roots 扫描 | Rust 无独立 scan 命令 | P2（待定义） | 先与用户确认该词所指（目录发现 scan？inspect？外部工具？）；若指现有发现能力，纳入 CONFIG-02；不得凭任务描述创造命令 |
| HEADER-01 | 通用请求/响应头“增删改”配置 | 基线未发现用户可配置的任意 header add/remove/set 功能；只有 `changeOrigin` 与固定转发头（见 PROXY-02）；`test/header-modification.test.ts` 是复制 helper 的假测试 | 兼容文档曾列“请求/响应头增删改未实现”，与基线不符 | P2（先澄清） | 以 PROXY-02 为真实契约；若用户确实需要新功能，要求在 TS 基线同步定义/实现或登记为新增需求，不作为 parity 缺口 |
| EXTRA-01 | 集群 workers（`--workers`/`RPX_WORKERS*`）、`--no-on-demand`、本地 CA LAN 模式（`--local-ca-*`/fragment `localCa`）、`--max-tls-contexts`、完整 `--scope-root`、LB 主被动健康检查 | `src/start.ts`、`cluster` 相关测试 `cluster.test.ts`、`start-single-proxy-production-certs.test.ts`、`daemon.ts`、`site-supervisor.ts`、`docs/features/load-balancing.md` | 兼容文档承认多数未实现；Rust 仅部分参数校验/基础轮询 | P1/P2（分项评估） | 每项必须在矩阵确认 TS 契约；不能全部塞进“已知裁剪”；P1 影响 alpha 发布前完成或登记批准 waiver；P2 可延后但 CLI 必须显式拒绝 |

原 `IMGX-01` 图像变换能力已按用户要求移除，不再列入对齐矩阵；旧 registry 记录中的 `imgx` 字段仅用于磁盘 round-trip 兼容，Rust 不读取也不执行。

### 3.7 平台差异

| ID | 对齐项 | TS 证据 | 当前 Rust 状态 | 优先级 | 验收方式 |
| --- | --- | --- | --- | --- | --- |
| PLAT-01 | Linux 进程发现（线程 children、fallback、fd/inode、tcp/tcp6、探活、超时） | `src/proc-tree.ts`、`src/socket-discovery.ts`；`test/proc-tree.test.ts`、`test/socket-discovery.test.ts` | 有实现但 fallback/继承 socket 排除/单次 500ms/错误包装待对齐 | P0 | Linux CI 真实进程测试 + fixture 差分 |
| PLAT-02 | macOS 进程发现与 `ps`/`lsof` 容错 | `socket-discovery.ts:12-25,79-136`；测试同上 | 有实现但 stdout 判断/继承排除与 TS 不一致；无 macOS CI | P1 | macOS runner 真实 ps/lsof + 命令 seam 测试；错误文案逐字 |
| PLAT-03 | Linux 用户级 systemd 守护生命周期 | `linux-user-systemd.ts`、`linux-user-daemon-lifecycle.ts`、`fork-systemd*.test.ts` | 已实现 unit 安装/enable/stop/restart 与默认参数门禁；自定义参数仍走 detach | P2 | 若裁剪：CLI 明确返回/说明（不能假装支持），登记 divergence；否则补实现与 Linux CI |
| PLAT-04 | macOS resolver/DNS 与 `dns:reconcile` | `src/dns.ts`、`dns-state.ts`、`test/dns.test.ts` | Rust 运行期不监听 UDP 15353、不写 `/etc/resolver`；仅清理 | P2 | 平台差异登记；`dns:reconcile` 行为测试与文档生成 |
| PLAT-05 | Windows/其他平台 discovery 行为 | `socket-discovery.ts:144-161` | Rust 当前源码有平台分支缺陷风险（非 Linux/macOS 需可编译并返回 TS 同款错误） | P2 | 编译检查 + unsupported 平台配置测试；不强制 Windows 运行 E2E |

---

## 4. 自动化对齐测试体系

### 4.1 总体原则

1. **黑盒优先**：parity 断言只观察 TS 与 Rust 的公共输出（CLI、HTTP、文件、进程、页面），不以 Rust helper 为 oracle。
2. **TS 生成预期**：golden 由 TS 基线（锁定版本）生成，仓库保存并审阅；Rust 只消费/比较，不能反过来生成“标准答案”。
3. **差分与 golden 双轨**：
   - CI 有 Bun/TS 环境时直接跑 TS 与 Rust 的实时差分；
   - 无 Bun 或需要稳定回归时运行 golden 快照比较；两者都断言同一归一化 schema。
4. **先失败后修复**：新增/修改行为时，先让差分用例在 Rust 上失败、TS 侧通过，再改实现；PR 必须同时带测试与矩阵证据。
5. **动态字段显式归一化**：只归一化允许差异（见 2.3），其余未知差异一律失败，不做模糊模糊匹配。

### 4.2 差分 / golden harness 设计

建议目录（新增测试基础设施，不改变生产代码结构）：

```text
tests/parity/
  baseline.lock.json          # TS 版本 + src/bin/test SHA-256
  ts-test-map.toml            # 125 个 TS 测试文件逐文件映射
  divergences.json            # 已批准差异（生成 docs/divergences.md）
  fixtures/
    cli/                      # 命令、参数、环境、临时目录
    config/                   # 配置/imports/refs/batch 项目
    runtime/                  # 子进程脚本：Vite-like、多端口、多路由、SSE、WS、慢启动、崩溃
    proxy/                    # 回显上游、静态、重定向、上传、大响应
    tls/                      # CA/host cert/SNI 夹具
    dashboard/                # 状态 fixtures + 慢/失败/暂停服务
    project/                  # project-view / project-open fixture
  golden/ts-0.13.0/           # TS 生成的标准化输出
  harness/
    normalize.ts / normalize.rs
    capture-http.*
    capture-fs.*
    capture-process.*
  browser/
    parity.spec.ts            # Playwright 交互语义（请求序列 + DOM 状态迁移）
    pages/                    # 无浏览器：模板响应体字节比对
    tools/extract-templates.mjs  # TS 模板 -> crates/rpx/templates/
  cases/
    *.toml                    # 用例声明与期望类型
```

统一用例描述（`case.toml` 或 JSON）字段：

- `id`、`matrix_row`（对应第 3 节 ID）、`ts_test`（如 `site-supervisor.test.ts#...`）；
- `setup`：fixture、机器配置、环境变量（含 `RPX_DIR`/`RPX_SSL_DIR`/`HOME` 隔离）、启动命令；
- `actions`：CLI 序列、HTTP 请求、文件操作、信号、等待条件；
- `observe`：捕获 stdout/stderr（分流）、exit code、HTTP status/headers/body、DOM、screenshot、registry 文件、dashboard.json、进程 pid/alive/children、监听端口；
- `normalize`：启用的 token 规则；
- `assert`：`golden` / `differential` / `both`。

标准化规则（必须写代码并单测）：

- 动态值替换为稳定 token：`<RPX_DIR>`、`<TMP>`、`<HOME>`、`<PID>`、`<PORT>`、`<EPHEMERAL_PORT>`、`<TIMESTAMP>`、`<VERSION>`、`<UUID>`、`<CERT_FINGERPRINT>`、`<ABS_PATH>`、`<MS>`；
- stdout/stderr 分行比较并保留顺序；JSON 默认保留字段顺序和键集合，动态值递归替换；对明确声明“顺序无语义”的 JSON 列表单独排序，但默认不排序；
- HTTP：比较 status、选定/全部 headers（大小写按 HTTP 规则归一，保留重复 header 与顺序）、body；HTML 额外解析 DOM 与属性顺序；
- SSE：比较 `event`/`id`/`data` 序列，时间间隔仅做范围断言；
- 文件：registry/daemon/dashboard JSON 字节对比（动态 token 归一化）；证书比较 CN/SAN/有效期/用途/链验证与固定指纹 fixture，不比较随机密钥；
- 进程：比较进程树存在性、退出码、监听端口归属、信号处理结果；不比较内核调度时间；
- 日志：非公开 debug 日志只比较“是否包含规定错误/成功信息”；用户可见错误文案必须逐字。

捕获流程：每个用例为 TS 与 Rust 各创建一个完全隔离的临时环境（不同端口段、不同 `RPX_DIR`/`RPX_SSL_DIR`/`HOME`），相同 fixture、相同有序 actions；先启动 TS 实例执行并记录，再启动 Rust 实例执行并比较；清理进程组与临时目录（泄漏则用例失败）。

### 4.3 差分覆盖面清单

必须建立以下差分套件，每个套件均关联矩阵 ID：

1. **CLI 差分**：命令/参数/错误/exit code/stdout/stderr/`--json`/环境变量；包括 `config:resolve`、`start/register`、`sites/inspect`、`ps`、`daemon:*`、`gateway`、`dashboard`、`skill`、`version`。
2. **配置/registry 差分**：config imports/refs/selectors/batch、uid/claims/locator、generation/rollback、锁竞争、TS↔Rust 双向读写 round-trip。
3. **Daemon/control 差分**：启动/停止/重启/升级、control v2 request/result、幂等/fingerprint/拒绝、崩溃恢复、stale pid/lock。
4. **Runtime/端口差分**：discovery 条件、多端口、线程 children、探活 500ms、超时/错误文案、多路由端口/env、`selfRegisters`、固定 `upstreamPort` 异步 boot、依赖 env、idle/reap/auto-start。
5. **Proxy/gateway/TLS 差分**：路由矩阵、头转发/changeOrigin、静态/cleanUrls/pathRewrites、gzip/SSE/WS/上传/超时、ACME/证书/SNI。
6. **Dashboard/API 差分**：global/site `/status.json`、`/resources.json`、`/log` SSE、`/deps`、action、`/trust`/`/ca.crt`、API `apiStartupFailure`、页面响应体字节比对（`just parity-pages`）、交互语义（`just parity-browser`）。
7. **Project/cert 差分**：projectViews/Open、activity 计数、cert-inspect/trust 安装。
8. **平台差分/CI**：Linux `/proc` 真实场景；macOS `ps`/`lsof` 真实场景；unsupported 平台错误；平台 divergence 对照。

### 4.4 TS 测试逐文件映射

执行方式：

- 建立 `tests/parity/ts-test-map.toml`，**当前 125 个 TS 测试文件逐一出现**；每行包含：
  `ts_test`、`matrix_row`、`rust_target`（cargo test 目标/差分 case id）、`kind`（unit-port / differential / browser / platform / helper-only）、`status`（todo/ported/differential/waived）、`notes`。
- CI 脚本列出 `packages/rpx/test/*.test.ts`，与 map 做集合差；任何未映射文件、`todo` 的 P0/P1 项、或标记 `helper-only` 却没有补公共接口测试的项都失败。
- 移植顺序：先移植 daemon/runtime/proxy/site-supervisor/dashboard 等 P0 公共行为文件；纯 helper 文件（例如 `header-modification.test.ts`）先标注“不直接产生 Rust 单测”，将其实质契约并入 `change-origin.test.ts` 对应的差分用例；`fork-*` 边界测试逐条转为差分边界 fixture。

基线测试族映射概览（完整逐文件清单由 `ts-test-map.toml` 维护，CI 校验 125/125）：

| 测试域 | TS 测试文件族（当前基线） | 目标 Rust/差分目标 | 当前状态 / 证据 |
| --- | --- | --- | --- |
| CLI / inspect | `cli.test.ts`、`cli-runtime.test.ts`、`inspect.test.ts`、`launcher*.test.ts`、`version.test.ts`、`utils.test.ts` | `tests/cli.rs` + CLI differential | 已逐文件映射；CLI/JSON 错误信封、空 registry、management 端口校验等由 48 条差分用例覆盖 |
| 配置/批量/选择器 | `config*.test.ts`、`config-resolve.test.ts`、`config-select.test.ts`、`config-batch.test.ts`、`config-imports.test.ts`、`fork-config-batch-edge.test.ts`、`fork-config-select*`、`managed-site.test.ts`、`service-*.test.ts`、`dependency-*.test.ts`、`fork-deps*`、`fork-dependency-env-edge.test.ts`、`service-identity.test.ts`、`service-command*` | `tests/config_resolve.rs` + config/registry differential | 已逐文件映射；配置解析/选择器/批量/依赖 env/onDemand 场景由单测与差分覆盖 |
| Registry / 存储 | `registry.test.ts`、`service-identity.test.ts`、`fork-service-command*`、`fork-service-selector-edge2.test.ts` | `crates/rpx/src/registry_store.rs` + registry differential | 已逐文件映射；事务/回滚/锁/symlink/崩溃恢复由单测与差分覆盖 |
| Daemon / 控制 | `daemon.test.ts`、`daemon-control.test.ts`、`daemon-init-order.test.ts`、`daemon-log.test.ts`、`daemon-runner.test.ts`、`daemon-upgrade.test.ts`、`daemon-tls-wiring.test.ts`、`dashboard-daemon.test.ts`、`dashboard-single-proxy.test.ts`、`dedicated-listeners.test.ts`、`https.test.ts`、`sni*.test.ts`、`single-port.test.ts`、`multi-proxy.test.ts`、`start*.test.ts`、`proxy-listener-options.test.ts`、`fork-daemon-*`、`fork-systemd*.test.ts`、`linux-user-*.test.ts`、`cluster.test.ts` | `tests/daemon.rs` + daemon/control E2E differential | 已覆盖真实生命周期、control golden、系统级差异、集群与 systemd；逐文件映射见 `tests/parity/ts-test-map.toml` |
| Runtime / 端口 / 依赖 | `site-supervisor.test.ts`、`site-supervisor-dependencies.test.ts`、`socket-discovery.test.ts`、`proc-tree.test.ts`、`site-resolver.test.ts`、`site-splash.test.ts`、`start-on-demand.test.ts`、`on-demand.test.ts`、`port-manager.test.ts`、`process-manager.test.ts`、`process-resources.test.ts`、`fork-managed-site-edge.test.ts`、`fork-process-resources-edge.test.ts`、`fork-utils-edge.test.ts` | `port_discovery.rs`、runtime/daemon 测试 + differential | 已覆盖默认 Vite（真实 fixture）、线程 children、多端口/多路由/env、500ms 探活、固定端口异步、依赖 env；Linux 与 macOS 本地均验证 |
| Proxy / Gateway / 静态 | `proxy-handler.test.ts`、`proxy-handler-lb.test.ts`、`proxy-pool.test.ts`、`proxy-pool-edge.test.ts`、`proxy-no-route.test.ts`、`start-lb-passthrough.test.ts`、`change-origin.test.ts`、`header-modification.test.ts`（helper-only）、`gateway.test.ts`、`host-routes.test.ts`、`host-match.test.ts`、`hosts.test.ts`、`static-files.test.ts`、`redirect.test.ts`、`cleanup.test.ts`、`auth.test.ts`、`origin-guard.test.ts`、`websocket-proxy.test.ts`、`upload-limit.test.ts`、`acme-challenge.test.ts`、`load-balancer.test.ts` | `tests/gateway.rs` + proxy differential + `crates/rpx/src/gateway.rs` 单测 | 已覆盖路由/固定转发头/changeOrigin/gzip/WS/SSE/上传/ACME/负载均衡；任意 header 增删改不是 TS 基线能力，未新增 |
| Dashboard / UI / API | `dashboard-page.test.ts`、`dashboard-server.test.ts`、`dashboard-status.test.ts`、`dashboard-config.test.ts`、`fork-dashboard-server-edge.test.ts`、`fork-dashboard-status-edge.test.ts`、`dashboard-single-proxy.test.ts`、`dashboard-daemon.test.ts` | `tests/dashboard_ui.rs` + `tests/parity/pages`（字节比对）+ API golden | 已覆盖页面模板字节等同与 API startupFailure；`parity-pages` 23 scenarios / 65 responses 0 failing；浏览器交互门禁按用户要求本轮不纳入 |
| Project views / open | `project-view-client.test.ts`、`project-view-config.test.ts`、`project-view-exec.test.ts`、`project-view-model.test.ts`、`project-view-page.test.ts`、`project-view-scope.test.ts`、`project-view-server.test.ts`、`project-open-server.test.ts`、`fork-project-*.test.ts`、`fork-open-server-edge.test.ts` | `crates/rpx/src/project_view.rs`、`project_open.rs` 单测 + daemon 集成测试 | 已实现 v2 `/config`、v1 `/open`、元数据发布、项目范围校验与注册副作用；页面模板字节等同 |
| Cert / trust | `cert-inspect.test.ts`、`fork-small-files-edge.test.ts`、`macos-trust` 相关（按实际文件核对） | `tls.rs`、`gateway.rs` 单测 + gateway 集成测试 | 已实现指纹/CN/SAN、信任检测与 Linux/macOS/Windows 根 CA 安装；证书解析由 `tls.rs` 提供 |
| 其余边界/发布 | `package-release.test.ts`、`upload-limit.test.ts`、`fork-misc-edge.test.ts`、`fork-files-edge.test.ts`、`fork-deps-edge.test.ts`、`fork-utils-edge.test.ts`、`test/integration.test.ts`、`rpx.test.ts`、`types.test.ts` | 对应差分/发布门禁 | 125 个 TS 测试文件全部落位：116 ported、9 not-applicable；无 todo |

### 4.5 真实项目与协议 E2E

新增仓库内 `tests/parity/fixtures/projects/`，由 CI 直接运行，不依赖外部 `/home/yinhf/work/rpx-vite-test`：

1. **Vite 默认项目**（固定 Vite 版本，锁定 lockfile）：
   - `rpx start -- <project>` 默认命令、默认无 `upstreamPort`、Vite 忽略 `PORT` → 发现 5173；
   - `rpx start --config`；
   - HMR WebSocket：连接、接收更新/心跳、修改源文件后事件到达；
   - `stop/restart`、按需休眠/唤醒、首页/静态资源/JS 模块 GET；
   - `npm run build`、`npm run preview` 经 rpx 访问。
2. **多端口应用 fixture**：一个命令启动两个 HTTP listener（Python/Node 均可），断言 TS 语义 `multiple HTTP ports found (...); provide --upstream-port`，即使其中一个等于注入 `PORT`；`upstreamPort` 固定后不 discovery 的行为。
3. **多路由应用 fixture**：`routes` 含 `/`（`PORT`，默认 5173/3000）、`/api`（`PORT_API`，默认 4000，`stripPrefix` 可测）、`/docs`（`PORT_DOCS`，默认 3006），同 `portEnv` 共享；捕获子进程 env 并断言无 `RPX_PORT`、有 `RPX_SITE_HOST`/`RPX_SITE_URL`；验证 `/api`/`/docs` 代理重写。
4. **selfRegisters fixture**：不注入端口、不发布路由，响应其自己写的 registry；按需唤醒/休眠。
5. **SSE 项目**：持续事件流、断连、首帧延迟、代理不缓冲。
6. **WS 项目**：握手、文本/二进制/大消息、关闭码、空闲/断连。
7. **上传与大响应项目**：超过 `RPX_MAX_REQUEST_BODY_SIZE`、流式大响应、gzip 压缩/不可压缩。
8. **TLS/自定义域名项目**：CA 签发、SNI、Host/Origin 校验、HTTPS 访问与证书 SAN/CN。
9. **Dashboard 生命周期项目**：正常/慢启动/启动失败/超过 auto-start cap，浏览器检查占位页、自动重试和面板。
10. **macOS 专项**：ps/lsof 真实进程发现、证书/信任 seam 或隔离 keychain 测试（CI macOS runner）。

真实 Vite E2E 默认使用仓库内 `tests/fixtures/vite-project`（测试内自动 `npm ci`），`just vite-e2e` 与 CI `vite-e2e` job 是发布门禁的一部分；`RPX_VITE_PROJECT` 仅用于额外验证外部项目，不再要求两者都跑。

### 4.6 页面验收：模板逐字移植 + 字节比对（Dashboard / Trust / 占位页）

**结论先行：管理台、站点面板、`/trust` 与 starting/failed/paused 占位页都是服务端渲染的固定模板，验收标准是响应体字节等同，不是"看起来一样"。**

早期版本曾按"浏览器外观近似"设计（DOM 快照 + computed style 关键属性 + 截图 perceptual diff + golden 图像），该路线已废弃，原因：

1. **模板本来就不该有自由度**。这些页面由 `dashboard-page.ts`（`STYLE`/`APP_SCRIPT`/`renderDashboardHtml`/`renderTrustPage`）与 `site-splash.ts`（`STYLE`/`page()`/三个 renderer）里的固定字面量渲染，同一份 DTO 的输出只有一种正确字节序列。任何"重写等价结构"都会引入真实差异，而像素阈值/DOM digest 恰好会把这些差异模糊掉。
2. **外观近似会掩盖契约破坏**。属性顺序、注释、空白、转义形式、`<style>` 内的换行都属于响应体契约的一部分（下游会 grep / 快照 / 代理改写）；截图看不出这些，但它能让整页 diff 恒绿。
3. **像素比对的成本与脆弱性都高**：需要特权端口、真实证书、无头浏览器字体渲染，还要为每个视口维护 golden 图像；一旦平台字体版本变化就整片飘红，与代码对错无关。
4. **字节比对可定位**。差异会直接给出首个不同字节和两侧上下文，能立刻区分"动态值规范化不足"与"Rust 端口缺陷"。

现行机制：

- **模板逐字移植**：`tests/parity/tools/extract-templates.mjs` 从 TS 基线**按运行时求值**抽取模板字面量（不是抄源文本——响应体是求值后的字节，转义折叠必须一起固化），落地为 `crates/rpx/templates/` 下的 23 个静态资产（`dashboard.html/.css/.js`、站点面板片段、`splash-*.html`、`splash.css`、`trust*.html`、`dashboard-icon.svg` 等）。每个资产带 provenance 头（来源文件 + 重生成命令），Rust 侧 `include_str!` + `fill_template()` 只做占位符填充；资产生成结果纳入 `baseline.lock.json` 的 `templates` 字段哈希，`just parity-templates`（`--check`）在 TS 模板变化时直接失败，提示同步而不是静默漂移。
- **响应体字节比对**：`tests/parity/pages/run.mjs` 在隔离 `HOME`、同端口下顺序启动两侧，用 `node:http` 取原始字节，比较 status + `content-type`/`cache-control`/`retry-after`/`location` + 归一化后的 body；归一化只用 `normalize.mjs` 里逐条登记、逐条写明理由的动态值规则（uid、pid、instanceId、ISO 时间、版本、`lastAccess`、duration/resource 采样、PEM 证书体、隔离 HOME 路径），其余**逐字节比较**。内嵌的 bootstrap JSON 走结构比较，但**字段集合必须完全一致**（键序差异单独报告，因为数据对象的键序与标记无关）。
- **交互语义留给 Playwright**：`tests/parity/browser` 只断言"同一操作在两侧发出相同请求（method/path/body）并迁移到相同 DOM 状态"，断言基于选择器与文本（必要时比较归一化后的 `outerHTML` 结构），不再比较像素、DOM digest 或 computed style。
- 覆盖页面：全局 Dashboard（空/休眠/运行）、站点面板（休眠/运行/失败/启动中 + boot 模式）、starting/failed/paused 占位页与 splash、`/trust`、`/ca.crt`。
- 入口：`just parity-templates`、`just parity-pages`、`just parity-browser`；失败产物（两侧原始 body + 归一化 body + `report.json`）在 `target/parity/browser/artifacts/pages/`。

### 4.7 CI 与失败门禁

建议新增 CI jobs（可在现有 `justfile` 增加目标，由 GitHub Actions 调用）：

```text
just parity-lock-check      # baseline.lock 与基线目录哈希一致
just parity-ts-map-check    # 125 个 TS 测试文件 100% 映射，P0/P1 无 todo
just parity-cli             # CLI + config + registry + control 差分/golden
just parity-runtime         # runtime/端口/多路由/生命周期差分，Linux
just parity-http            # proxy/gateway/TLS/SSE/WS/cert HTTP 差分
just parity-dashboard       # DTO/API/HTML 契约 + SSE
just parity-e2e             # 仓库内 Vite/多路由/SSE/WS/上传/TLS E2E（必跑，不再 ignored-only）
just parity-templates       # 模板资产与 TS 基线一致（--check）
just parity-pages           # 页面响应体字节比对（无需浏览器/特权端口）
just parity-browser         # Playwright 交互语义（请求序列 + DOM 状态迁移）
just parity-macos           # macOS runner：ps/lsof/证书/平台路径
just parity-report          # 生成矩阵覆盖报告，校验 divergences 与文档
just release-gate           # 聚合以上 + fmt/lint/test/doc/typos/taplo + cargo 1.89 + deny 缓存/重试
```

失败即阻断：

- 任一 P0/P1 矩阵行无对应用例、用例失败、golden 未审阅变化、`ts-test-map` 有未映射/`todo`；
- `docs/compatibility.md` 与 `tests/parity/divergences.json` 不一致，或出现无 owner/无测试的“已知裁剪”；
- 真实 Vite E2E 或 Playwright 不稳定/flaky（重跑 3 次仍失败视为阻断；不得删除用例或用 `--exclude` 跳过）；
- `cargo deny` 网络失败：CI 缓存 advisory-db + 有限重试，仍失败则标记基础设施阻断而不是静默跳过；本地 `just deny` 保留可诊断输出。

---

## 5. 分阶段实施路线

> 先基础设施，后行为；每阶段结束都要求差分/golden 可重复通过，禁止再次“修一批又冒一批”。

### Phase 0：基线与差分 harness（必须先做，约 5–8 人日）

- 范围：
  - 冻结 TS 基线（`baseline.lock.json`）、新增 `tests/parity` 目录、标准化器、CLI/HTTP/文件/进程捕获框架；
  - 建立 `ts-test-map.toml` 骨架并覆盖 125 个 TS 测试文件（至少全部列出，标注目标/状态）；
  - 首批 20 个高价值差分用例：`start/register/sites/inspect` CLI、config resolve/batch、registry round-trip、daemon status/control、socket discovery proc fixture、Vite 默认 fixture（先让 Rust 失败）、dashboard global status、API failure、fixed upstream 异步 boot；
  - `just parity-check` + CI job 雏形。
- 产出：可运行的 `just parity-*`、基线 golden、首批失败报告（真实展示当前 Rust 差异清单）。
- 验收：同一 fixture 能稳定产出 TS golden 与 Rust 差异报告；125 文件映射 100%；CI 能在不修改生产代码情况下因当前差异失败。
- 退出门槛：用户/评审确认差异清单与矩阵优先级；未决的 TS 基线不存在项（scan/header）登记为待定义。

### Phase 1：核心运行时、端口发现、路由与状态（P0，约 10–15 人日）

- 范围（按依赖顺序）：
  1. 移除/对齐 `RPX_PORT`、`RPX_SITE_HOST`/`RPX_SITE_URL`、routes 端口分配/share/`selfRegisters`、`pathRewrites` 发布；
  2. 端口发现严格对齐 TS：条件、多端口一律报错、Linux 线程 children fallback、macOS ps/lsof 容错、单次 500ms 探活、deadline/错误包装、继承/daemon socket 处理；
  3. 固定 `upstreamPort` managed 走异步 boot/starting/placeholder；API 非 WS JSON `apiStartupFailure`；
  4. 全局 `/status.json` 补全 `listeners`/`sharedPorts`/`sites` 等字段并保留旧形兼容策略；
  5. runtime 状态机、依赖 env/OAuth 模板、idle/auto-start 回归；
  6. 真实 Vite 默认/config start、HMR WS、多端口/多路由 fixture 进 CI。
- 验收：
  - 矩阵 RUNTIME-01…10、DASH-02、DASH-04、CLI/REG/CTRL P0 差分通过率 100%；
  - 真实 Vite E2E 必过（Linux），多端口/多路由/自注册 fixture 必过；
  - 不再存在无记录的 P0 差异；任何找不到 TS 依据的自造行为删除并补测试。
- 风险控制：发现行为与 TS 基线冲突时先按 TS 实现并记录；单个 PR 完成后立即跑全量差分，禁止积压未验证改动。

### Phase 2：Dashboard/UI、站点面板与页面字节级对齐（P0/P1，约 7–10 人日）

- 范围：
  - **模板逐字移植**：从 `dashboard-page.ts`/`site-splash.ts`/`dashboard-server.ts` 抽取全局 Dashboard、站点面板（boot/starting/failed/paused/ready）、trust 页与三个占位页 renderer 的 HTML/CSS/JS 字面量，原样落成 Rust 侧 `include_str!` 静态资产（空白、换行、属性顺序、注释全保留），只替换占位符；
  - 模板资产纳入 `baseline.lock.json` 哈希校验，TS 侧模板变化时 `just parity-templates` 直接失败并提示同步；
  - `/resources.json`、`/log` SSE、`/deps`、action 的 method/header/status/body 逐项差分；
  - **响应体字节比对**（`just parity-pages`）：同 fixture 取两侧完整 body，只规范化真正动态的值，其余逐字节比较；bootstrap JSON 走结构比较且字段集合必须完全一致；
  - **Playwright 只做交互语义**：点击、表单、搜索、依赖编辑、日志 SSE、自动刷新在两侧发出相同请求（method/path/body）并产生相同 DOM 状态迁移；断言基于选择器与文本；
  - trust 页面、CA 下载、Host/Origin 守卫。
- 验收：
  - DASH-01/03/05/06 全部通过；TS `dashboard-page.test.ts` 的每个场景在字节比对或交互语义用例中有对应断言；
  - **页面用例字节级全绿**：无截图 golden、无像素阈值、无 DOM digest、无 computed style 断言；仍存差异必须归因到「动态值规范化不足」（补规则）或 Rust 缺陷（改代码），不允许放宽比较；
  - 交互套件只保留最小集（Start / Restart / Stop / deps bind 四条，等「目标请求完成 + 选择器状态变化」，不断言 toast/动画/耗时），连续三次稳定通过；`just parity-all` 全绿，`cargo nextest` + `fmt`/`clippy` + MSRV 1.89 同时绿；
  - 本轮之后的剩余交互项（starting/failed 中间态按钮可用性、面板 Start/Stop/Restart、依赖 unbind 与候选展示、日志 SSE、自动刷新周期、toast、多服务排序、WebKit）记入 Phase 2 待办，不再扩张本轮范围；
  - 用户可实际点击完成启停/重启/复制/依赖编辑/日志查看，不再出现「样式/操作不一致」。

### Phase 3：P1 功能补齐（约 10–15 人日，可并行子包）

- 范围：
  - Project views/Open 全套（模型/缓存/取消/安全范围/执行器/页面/HTTP API/元数据）；
  - 站点 activity 计数接入 HTTP/WS/SSE 与 DTO/DOM；核对 `/log` SSE；不擅自增加 TS 不存在的 activity SSE；
  - `cert-inspect` + Linux 信任安装/自动修复 + macOS trust 路径（平台差异化说明）；
  - gateway ACME webroot、`hosts`/DNS 清理、TLS/SNI/local CA 相关差异按矩阵收敛；
  - CONFIG-02 onDemand 目录发现/preset 如属 P1。
- 验收：
  - 矩阵 P1 项（排除已批准 divergence）差分通过；
  - project/activity/cert 专项 E2E 通过；非 Linux 平台至少 seam 单测 + 文档/错误行为明确；
  - 125 个 TS 测试文件的 `ported/differential` 比例达到 100%（除登记 `helper-only`/`waived`）。

### Phase 4：跨平台与剩余能力收口（P1/P2，约 8–12 人日）

- 范围：
  - macOS CI：真实 `ps`/`lsof`、证书/信任、平台路径；Linux 多线程/并发/崩溃恢复回归；
  - 逐项处理 EXTRA-01（workers/localCa/maxTls/scopeRoot/LB/健康检查）与 PLAT-03/04：要么实现，要么按 2.3 登记显式差异并让 CLI 明确拒绝/提示；
  - 对 TS 基线不存在的 `scan`、通用 header API 与用户澄清：不实现幽灵功能；若确需，另立 TS 同步 RFC；
  - 内存/性能/长时间负载与 flaky 治理。
- 验收：
  - Linux + macOS CI 全绿；所有 P0/P1 行状态为 `pass` 或批准 divergence；
  - 所有 divergence 有 owner/到期/用户可见测试；不存在“文档写了未实现但运行时默默可用/默默失败”的情况。

### Phase 5：文档生成、发布候选与回退演练（约 3–5 人日）

- 范围：`compatibility.md`/`usage.md`/内置 `SKILL.md`/`CHANGELOG.md` 由矩阵/差异清单校验或部分生成；跑完整门禁、Rust 1.89 check、真实 Vite ignored E2E、浏览器、macOS；`release-gate`。
- 验收：见第 6/7 节。

**迁移完成判定标准（Definition of Done）**：

1. 矩阵中所有 P0 与 P1 行：`pass`（有差分/浏览器/平台测试）或 `approved divergence`（用户签字，含测试）；P2 行明确 `pass`/`waived`/`todo` 且不阻断已承诺范围。
2. `ts-test-map.toml` 覆盖 125/125 TS 测试文件，无 P0/P1 `todo`；无 `helper-only` 未补公共契约。
3. 真实 Vite、多端口、多路由、SSE、WS、上传、TLS、Playwright、macOS suite 全部在 CI 必过；`just check` + `just release-gate` 通过。
4. 兼容/差异文档与 gate 输出一致；README/CHANGELOG 不宣称未验证功能。
5. 旧 TS 版与 Rust 版对同一 `RPX_DIR`/`RPX_SSL_DIR` 做双向读写 round-trip、daemon 启停、dashboard 读取、registry lock 互操作演练通过。

**旧版回退策略**：

- 磁盘 schema 只写 TS 已接受的字段（新能力放 sidecar 或明确版本字段）；每阶段保持 TS↔Rust 双向兼容测试；
- release 以 alpha→beta→stable 通道推进，保留上一版可执行文件；若 `release-gate` 或线上回归失败，停止发布，切回上一版二进制，无需迁移数据；
- `dashboard.json`/`daemon.state.json`/registry 写入使用原子替换，回退时只清理 Rust 专属 sidecar（若新增），不删除 TS 状态；
- 任何有意 divergence 必须在 CHANGELOG 和兼容文档可见，并提供禁用/降级开关或明确错误，不允许静默行为差异。

---

## 6. 治理与发布门禁

### 6.1 Feature parity checklist（每个 PR/每个矩阵行）

PR 模板强制勾选：

- [ ] 对应矩阵 ID 与 TS 证据（文件:行 + 测试文件）已核实；
- [ ] 新增/修改行为有 TS 差分或 golden 测试（不是只测 Rust helper）；
- [ ] 真实项目/浏览器/平台测试（适用时）已通过；
- [ ] `ts-test-map.toml` 状态已更新（新增 TS 测试文件同步登记）；
- [ ] 若存在差异：已写入 `divergences.json`，含 owner/到期/user-visible 行为/验证测试；否则应为零差异；
- [ ] `docs/compatibility.md`、`SKILL.md`、`CHANGELOG.md` 由矩阵/生成器或校验器确认一致；
- [ ] 未引入未登记的公共 env/字段/路由/文案（尤其检查 `RPX_PORT` 类自造契约）；
- [ ] `just fmt-check lint test doc typos taplo`、Rust 1.89 check、`just parity-*` 通过。

### 6.2 文档强校验

- 建议把 `docs/compatibility.md` 改为由 `tests/parity/matrix.md`（或 JSON 清单）生成/校验的视图：
  - 每个“未实现/裁剪”条目必须来自 `divergences.json` 的 `approved-cut`，且有对应显式行为与测试；
  - 每个“已实现”条目必须引用矩阵 ID 与至少一个通过测试路径；
  - CI `just parity-report` 比对生成结果与仓库文档，不一致直接失败。
- `SKILL.md` 中的能力描述从同一矩阵提取/校验；禁止手写“完整对齐/已实现”而没有测试证据。
- 兼容文档从“未实现清单”改为“差异登记表 + 通过证据”，删除已实现项的旧差异条目只能由测试证据驱动。

### 6.3 Release gate（alpha 前必须全绿）

必须运行：

1. `just fmt-check lint test doc test-doc typos taplo`；
2. `cargo +1.89.0 check --workspace --all-targets --all-features`；
3. `just parity-lock-check`、`parity-ts-map-check`、全部 `parity-*` suite；
4. 真实 Vite ignored E2E（外部项目 + 仓库内 fixture）；
5. Playwright 交互语义（请求序列 + DOM 状态迁移）；页面本身由 `tests/parity/pages` 做响应体字节比对；
6. Linux + macOS 平台 suite；
7. `cargo deny`（advisory-db 缓存/重试；任何无法解释的失败阻断，不能默认跳过）；
8. 矩阵报告：P0/P1 无未登记差异、无未映射 TS 测试、文档校验通过。

阻断条件（任一出现禁止发布）：
- P0/P1 差分失败或缺失；
- 真实 Vite/多路由/SSE/WS/浏览器/macOS 任一必过项失败或 flaky 未解决；
- `compatibility.md`/`SKILL.md`/CHANGELOG 与矩阵不一致；
- 出现无 owner/期限的“未实现”或静默降级；
- TS↔Rust 双向兼容/回退演练失败；
- cargo-deny 失败被静默绕过。

### 6.4 回归治理

- 每个线上/用户反馈回归必须先加进差分/golden fixture，再修代码；禁止只修 Rust 测试。
- TS 基线升级走单独 PR，重跑全量 golden 并人工审阅；升级导致的差异进入矩阵/分歧评审。
- 每周/每版本查看 `divergences.json` 到期项；到期未关闭则阻断对应功能发布或升级为 P0。
- CI 失败 artifact 保留：字节差异定位（两侧原始 body + 归一化 body + `report.json`）、交互请求序列差异、日志、临时目录快照，便于定位，不靠人工记忆。

---

## 7. 工作量与优先级建议

### 7.1 必须先做（阻断后续所有工作）

1. **Phase 0 差分 harness + TS 基线锁定 + 125 测试文件映射 + 首批失败清单**。没有这一步，继续修端口发现或 Dashboard 仍会回到“修一批冒一批”。
2. **P0 核心运行时/端口/多路由/固定 upstreamPort 异步 boot/API 失败 JSON/全局 status.json**。这些是用户已实际踩坑与上一轮确认的阻断差异。
3. **真实 Vite 回归与 Playwright 基础设施**：Vite fixture 进 CI 必跑；Dashboard 从字符串断言升级到浏览器断言。

### 7.2 P1 必须完成后再 beta

- Dashboard/站点面板 API 与浏览器视觉/交互完整通过；
- projectViews/projectOpen、activity 统计、cert-inspect/系统信任修复 Linux 核心路径 + 非 Linux 明确行为；
- CONFIG-02/onDemand、gateway ACME、TLS/SNI 细节；
- macOS discovery/trust CI；
- TS 测试映射中 P0/P1 文件全部转为 `differential/ported/browser/platform`。

### 7.3 可明确延后或裁剪（但必须显式）

- `scan`：TS 基线不存在独立命令/模块，先让用户确认含义；若指目录发现则并入 CONFIG-02，否则不实现；
- 任意请求/响应头增删改：TS 基线不存在该配置，真实契约是 PROXY-02 的固定转发头 + `changeOrigin`；若用户要求新功能，需 TS 侧同期定义或批准 divergence，不能算隐藏未实现；
- 集群 workers、Linux systemd 守护、macOS 运行期 DNS、本地 CA LAN 模式、`--max-tls-contexts`、完整 `--scope-root`、负载均衡主被动健康检查：逐项评估；P2 可延后，但 CLI/运行时必须显式拒绝或说明，不可静默降级；任何裁剪写入 `divergences.json` 并设复核版本；
- Windows E2E：至少保证 unsupported 平台发现返回 TS 同款错误并编译通过，不必把 Windows 全功能列为 alpha 阻断。

### 7.4 粗略工作量建议（单人全栈当量）

- Phase 0：5–8 人日
- Phase 1：10–15 人日
- Phase 2：7–10 人日
- Phase 3：10–15 人日（projectViews、activity、cert/trust 可拆给并行子包，但需统一 harness 与合并审查）
- Phase 4：8–12 人日
- Phase 5：3–5 人日
- 合计约 **43–65 人日**；若先做 Phase 0 + Phase 1（必须）约 **15–23 人日** 可消除当前最高风险（Vite、端口/路由、全局状态、API 失败、固定端口异步启动），再进入 UI 与高级功能。

### 7.5 可执行下一步（评审通过后）

1. 评审并冻结本文矩阵/优先级；确认 `scan` 与“任意头增改”是否为用户真实需求（建议先按基线解释澄清）。
2. 执行 Phase 0：创建 `tests/parity`、锁定 TS 基线、生成 golden 与失败报告；不先动生产代码。
3. 按 Phase 1 顺序修复：先改 `port_discovery.rs`/`runtime.rs` 的 TS 语义与环境注入，跑通 RUNTIME-01…10 差分与真实 Vite fixture；再处理 `/status.json`、`apiStartupFailure`、固定 `upstreamPort` 异步 boot。
4. 进入 Phase 2 前，要求 Dashboard 浏览器 smoke 已覆盖全局/站点/占位页/trust；之后每合并一个功能包立即跑 `just release-gate` 的子集，避免累积差异。
5. 在 `docs/compatibility.md` 顶部标注“本文由对齐矩阵校验，未在矩阵通过的功能不得标为已实现”；Alpha 发布前完成第 6.3 节全部门禁。

---

## 附录：本方案引用的基线关键证据索引

- 端口发现：`packages/rpx/src/socket-discovery.ts:12-161`、`proc-tree.ts:1-33`、`site-supervisor.ts:591-598,684-695,792,845-934,1001-1007,1175-1176`、`site-resolver.ts:258,366-400,461-495`；测试 `socket-discovery.test.ts`、`proc-tree.test.ts`、`site-supervisor.test.ts`。
- Dashboard/状态/API：`dashboard-status.ts:340-390`、`dashboard-server.ts:48-125,144-215,263-360,477-557`、`dashboard-page.ts`、`daemon.ts:892-945,977-1005,1508-1600,2100-2150`；测试 `dashboard-page.test.ts`、`dashboard-server.test.ts`、`dashboard-status.test.ts`、`site-splash.test.ts`。
- Proxy/头：`proxy-handler.ts:480-500,529-588,623-778`、`proxy-pool.ts:1294-1330`、`change-origin.test.ts`、`proxy-handler.test.ts`；注意 `header-modification.test.ts` 为复制 helper 弱测试。
- 项目/高级功能：`project-view-*.ts`、`project-open-server.ts:18-122`、`site-activity.ts:1-35`、`cert-inspect.ts:8-123`、`macos-trust.ts:15-175`。
- 配置/registry/控制：`config*.ts`、`managed-site.ts:200-360`、`registry.ts:239-1320`、`daemon-control.ts:21-560`、`daemon.ts:635-807`、`bin/cli.ts:809-1440`。
- 当前 Rust 观测：`crates/rpx/src/{port_discovery,runtime,proxy,daemon,dashboard,dashboard_script,cli,gateway,tls}.rs`、`crates/rpx-core/src/{registry,state,config_resolve}.rs`；当前测试约 272 个 `#[test]`/`#[tokio::test]`，TS 基线 125 个测试文件约 28,306 行。