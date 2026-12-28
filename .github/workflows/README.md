# GitHub Actions

- [CI](./ci.yml)：Rust fmt / clippy / doc、Linux 与 macOS 测试、依赖与 TOML 卫生检查。
- [Release](./release.yml)：tag `v*` 触发，交叉构建四个平台二进制，发布 GitHub Release、npm 平台包与 crates.io（需配置 `CARGO_REGISTRY_TOKEN`，三个 workspace crate 按依赖顺序发布）。
