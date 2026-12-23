# 差分对齐基线（Phase 0）

本目录是 `docs/alignment-plan.md` 第 4 节的落地实现：同一 fixture 分别跑
TypeScript 基线与 Rust 二进制，把可观察输出规范化后逐字段比较。

- 基线事实源：`tests/parity/baseline.lock.json` 固定 `@vuact/rpx@0.13.0`
  的 `src/`、`bin/`、`test/` 与包元数据（当前 212 个文件 SHA-256）。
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
| `just parity-report` | 输出矩阵通过率（`target/parity/report.json`），不阻断 |

直接调用二进制时可用 `--filter <子串>`（可重复）、`--list`、`--baseline <dir>`
（或 `RPX_TS_BASELINE`）、`--rpx-bin <path>`（或 `RPX_BIN`）、`--report <path>`、
`--keep-work`。

这些目标默认**不进** `just check`：它们需要 `bun` 和一份基线 checkout，且会拉起
daemon 与服务进程。

## 沙箱与规范化

两侧各自运行在独立沙箱（`target/parity/work/<case>/{ts,rust}`）：

- `HOME` 隔离，状态目录固定为 `$HOME/.stacks/rpx`（两端默认一致，不依赖 `RPX_DIR`）；
- 命名端口（`${dashboard}`、`${site}`、`${upstream}` …）由 harness 分配，
  同一用例两侧复用同一组数值；
- 运行时自行分配的监听端口落在 `${alloc_start}..+150` 区间，统一归一化为 `<ALLOC_PORT>`。

只有下列不稳定值会被 token 化：临时路径（`<HOME>`/`<RPX_DIR>`/`<PROJECT>`/`<WORK>`）、
命名端口、动态分配端口、pid、UUID、32/64 位十六进制 id、ISO 时间戳、
`uptimeMs`/`lastAccess` 等时长、`<VERSION>`。其余一律逐字比较，因此
“字段缺失、状态码不同、文案不同、退出码不同”都会暴露。

比较细节：

- CLI stdout 若是 JSON 会按结构比较（键顺序不敏感，字段集合敏感）；
- HTTP 响应比较状态码、全部（排序后的）响应头与 body，JSON body 同样结构化；
- 证书、随机密钥等载荷可用 `include_body = false` 排除，此时不比较 `content-length`；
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
`http`、`wait_http`、`sleep_ms`、`snapshot`、`write`。

## 基线漂移

`baseline.lock.json` 与基线目录任何一个文件不一致时，harness 会在启动时直接失败。
升级基线必须单独提交：重跑 `cargo run -p rpx-parity -- --write-lock`、重生成 golden、
人工审阅 golden diff。禁止在行为修复中夹带基线升级。

## 已知环境约束

- TypeScript 基线在 Linux 上默认通过 systemd 用户单元拉起 daemon；沙箱内先用
  `daemon:start --http-port 0 --https-port 0 --hostname 127.0.0.1 --listen-port-start …`
  启动“直连 daemon”，可避开该系统单元路径（与 Rust 侧行为一致）。
- `register` 在未启动 daemon 时会尝试安装用户服务，因此用例使用 `--skip-spawn`
  或先启动 daemon。