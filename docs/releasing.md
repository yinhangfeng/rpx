# 发布流程

版本号以根 `Cargo.toml` 的 `[workspace.package].version` 为准，tag 为 `v<version>`。

1. 更新版本号与 `npm/rpx/package.json`（发布脚本会在临时目录同步版本，但提交时保持一致便于审阅）；
2. 运行 `just check`；
3. 推送 tag，`.github/workflows/release.yml` 会：
   - 构建 `linux-x64`、`linux-arm64`、`darwin-x64`、`darwin-arm64` 的 `rpx` 二进制；
   - 生成 `.tar.gz` 与 `.sha256` 并创建 GitHub Release；
   - 使用 `scripts/publish-npm.sh` 发布 `@vuact/rpx` 与平台子包；
   - 配置了仓库 secret `CARGO_REGISTRY_TOKEN`（crates.io API token）时，使用 `scripts/publish-cargo.sh` 通过 `cargo publish --workspace --locked` 按依赖顺序发布 `rpx-core`、`rpx-storage` 与 `rpx-cli`（安装后二进制名仍为 `rpx`）；未配置时跳过该 job 并输出 warning。

本地演练：

```bash
scripts/publish-npm.sh 0.14.0-alpha.0 /path/to/dist --dry-run
scripts/publish-cargo.sh --dry-run       # 等价于 cargo publish --workspace --locked --dry-run
```

`rpx` 的 `skill` 文档位于 crate 内（`crates/rpx/skills/rpx/SKILL.md`），确保 `cargo package/publish` 校验阶段可打包；仓库根 `skills/rpx/SKILL.md` 是指向它的符号链接。
