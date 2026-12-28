#!/usr/bin/env bash
# 构建并把当前 checkout 的 rpx 安装到用户可执行目录。
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PREFIX="${PREFIX:-$HOME/.local/bin}"
cd "$ROOT"
cargo build --release --locked
mkdir -p "$PREFIX"
install -m 0755 target/release/rpx "$PREFIX/rpx"
echo "installed $PREFIX/rpx"
