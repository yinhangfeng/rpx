# 安装

## 源码

```bash
cargo build --release
install -m 0755 target/release/rpx ~/.local/bin/rpx
```

## npm

`@vuact/rpx` 是主包，通过 optionalDependencies 选择平台二进制包：

- `@vuact/rpx-linux-x64`
- `@vuact/rpx-linux-arm64`
- `@vuact/rpx-darwin-x64`
- `@vuact/rpx-darwin-arm64`

## 本地 CA 信任

首次启动 daemon 或 gateway 时会在 `~/.stacks/ssl/`（可用 `RPX_SSL_DIR` 覆盖）生成
`rpx-root-ca.crt` 与 `rpx-root-ca.key`。Dashboard 提供 `/ca.crt` 下载；也可运行
`bash scripts/trust-cert.sh` 导入系统信任库。
