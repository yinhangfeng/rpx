# 差分对齐基线

本目录是 `docs/alignment-plan.md` 第 4 节的落地实现：同一 fixture 分别跑
TypeScript 基线与 Rust 二进制，把可观察输出规范化后逐字段比较。

- 基线事实源：`tests/parity/baseline.lock.json` 固定 `@vuact/rpx@0.13.0`
  的 `src/`、`bin/`、`test/` 与包元数据（当前 212 个文件 SHA-256），并记录上游
  `tag` + `commit`（`v0.13.0` @ `9a84f05`，已用 `git ls-remote` 与
  `raw.githubusercontent.com/<tag>/bun.lock` 的 SHA-256 双向核对）。
- 用例：`cases/*.toml`，每个用例声明矩阵行（如 `RUNTIME-01`）与 TS 证据文件/行。
- golden：`golden/*.json`，**只能**由 TypeScript 基线生成（`just parity-update`）。
- 测试映射：`ts-test-map.toml` 覆盖基线全部 125 个 `*.test.ts`。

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
升级基线必须单独提交：重跑 `cargo run -p rpx-parity -- --write-lock`、重生成 golden、
人工审阅 golden diff。禁止在行为修复中夹带基线升级。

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