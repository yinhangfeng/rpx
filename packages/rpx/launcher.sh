#!/bin/sh
set -eu

source_path=$0
while [ -h "$source_path" ]; do
  source_dir=$(CDPATH= cd -P -- "$(dirname -- "$source_path")" >/dev/null 2>&1 && pwd)
  link_target=$(readlink "$source_path")
  case "$link_target" in
    /*) source_path="$link_target" ;;
    *) source_path="$source_dir/$link_target" ;;
  esac
done
package_dir=$(CDPATH= cd -P -- "$(dirname -- "$source_path")" >/dev/null 2>&1 && pwd)

case "$(uname -s)/$(uname -m)" in
  Linux/x86_64 | Linux/amd64) executable=rpx-linux-x64 ;;
  Linux/aarch64 | Linux/arm64) executable=rpx-linux-arm64 ;;
  Darwin/x86_64 | Darwin/amd64) executable=rpx-darwin-x64 ;;
  Darwin/arm64 | Darwin/aarch64) executable=rpx-darwin-arm64 ;;
  *)
    printf 'rpx: unsupported platform: %s/%s\n' "$(uname -s)" "$(uname -m)" >&2
    exit 1
  ;;
esac

binary="$package_dir/bin/$executable"
if [ ! -x "$binary" ]; then
  printf 'rpx: executable is missing or not executable: %s\n' "$binary" >&2
  exit 1
fi

exec "$binary" "$@"
