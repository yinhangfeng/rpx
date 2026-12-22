#!/usr/bin/env bash
# 打印/导入 rpx 本地根证书的辅助脚本。证书由 daemon 或 gateway 首次运行生成。
set -euo pipefail
SSL_DIR="${RPX_SSL_DIR:-$HOME/.stacks/ssl}"
CERT="$SSL_DIR/rpx-root-ca.crt"
if [[ ! -f "$CERT" ]]; then
  echo "未找到根证书：$CERT（先启动一次 rpx daemon 或 gateway）" >&2
  exit 1
fi
case "$(uname -s)" in
  Darwin)
    sudo security add-trusted-cert -d -r trustRoot -k /Library/Keychains/System.keychain "$CERT"
    ;;
  Linux)
    if command -v update-ca-certificates >/dev/null 2>&1; then
      sudo cp "$CERT" /usr/local/share/ca-certificates/rpx-root-ca.crt
      sudo update-ca-certificates
    else
      echo "请手动把 $CERT 加入系统/浏览器信任库"
    fi
    ;;
  *)
    echo "请手动导入 $CERT 到系统信任库"
    ;;
esac
