# rpx 开发指南

## 项目

rpx 是本地开发反向代理、服务守护进程与开发网关，当前为完整 Rust 实现（workspace：`crates/rpx-core` + `crates/rpx-storage` + `crates/rpx`，二进制 crate 包名为 `rpx-cli`）。
配置文件主格式为 `rpx.config.yaml`/`.yml`；旧项目 `rpx.config.ts` 通过系统 Node 执行兼容。
磁盘状态（registry、daemon state、control.d、CA、hosts、resolver）必须保持与旧版本双向兼容，Rust 专属元数据放 sidecar 或单独文件。

## 构建与检查

```bash
just check        # fmt-check + clippy + doc + test + deny + typos + taplo
cargo test --workspace --all-features
cargo clippy --workspace --all-targets --all-features -- -D warnings
```

- 使用仓库 `justfile`；没有 just 时直接运行对应的 cargo 命令。
- lint 策略来自 workspace：`unsafe_code = forbid`，clippy all=deny、pedantic=warn，禁止 `unwrap`/`expect`/`dbg`/`todo`/`unimplemented`（测试由 `clippy.toml` 放开）。
- 格式化使用 `cargo fmt --all`。

## 约定

- 提交信息使用 conventional commit（`feat:`、`fix:`、`chore:` 等）。
- 不引入 Vite/Bun 插件或 JS 运行时依赖；TypeScript 配置兼容仅通过系统 `node` 执行。
- 修改磁盘 schema、control 协议、CA 路径或 hosts 标记时，同步更新 `docs/compatibility.md` 与测试。
- 新增 CLI 行为时同步更新 `README.md`、`docs/`，以及需要时更新内嵌的 `crates/rpx/skills/rpx/SKILL.md`（编译时 `include_str!`；仓库根 `skills/rpx/SKILL.md` 是指向它的符号链接）。
