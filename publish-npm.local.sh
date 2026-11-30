#!/usr/bin/env bash
# 把 @vuact/rpx 发布到 npmjs。需要 OTP（npm 会交互式询问）。
# 用法：
#   ./publish-npm.local.sh            # 交互输入 OTP
#   OTP=123456 ./publish-npm.local.sh # 直接带 OTP
set -euo pipefail

reg=https://registry.npmjs.org
tag=next
otp_args=()
if [[ -n "${OTP:-}" ]]; then
  otp_args=(--otp "$OTP")
fi

cd "$(dirname "$0")"

# 平台分包先发：主包的 optionalDependencies 指向它们
for pkg in rpx-linux-x64 rpx-linux-arm64 rpx-darwin-x64 rpx-darwin-arm64; do
  echo "==> publishing @vuact/$pkg"
  ( cd "packages/$pkg" && npm publish --access public --tag "$tag" --registry "$reg" "${otp_args[@]}" )
done

echo "==> publishing @vuact/rpx"
( cd packages/rpx && npm publish --access public --tag "$tag" --registry "$reg" "${otp_args[@]}" )

echo "done: @vuact/rpx@0.12.0-vuact.0 (dist-tag: $tag)"
