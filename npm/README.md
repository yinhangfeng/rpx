# npm 包

| 包 | 作用 |
| --- | --- |
| `@vuact/rpx` | 主包，提供 `rpx` / `reverse-proxy` bin，并通过 `optionalDependencies` 选择平台包 |
| `@vuact/rpx-linux-x64` | Linux x64 预编译二进制 |
| `@vuact/rpx-linux-arm64` | Linux arm64 预编译二进制 |
| `@vuact/rpx-darwin-x64` | macOS x64 预编译二进制 |
| `@vuact/rpx-darwin-arm64` | macOS arm64 预编译二进制 |

平台包 manifest 以 `npm/rpx-<platform>/package.json` 为源，发布脚本在临时目录写入版本号并放入 Rust 构建出的 `bin/rpx`；同时为主包复制根 `README.md` 与 `LICENSE.md`，为平台包生成简短 README 并复制 `LICENSE.md`。
