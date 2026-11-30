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
  Linux/x86_64 | Linux/amd64) platform=rpx-linux-x64 ;;
  Linux/aarch64 | Linux/arm64) platform=rpx-linux-arm64 ;;
  Darwin/x86_64 | Darwin/amd64) platform=rpx-darwin-x64 ;;
  Darwin/arm64 | Darwin/aarch64) platform=rpx-darwin-arm64 ;;
  *)
    printf 'rpx: unsupported platform: %s/%s\n' "$(uname -s)" "$(uname -m)" >&2
    exit 1
    ;;
esac

# The prebuilt binary ships as an optional dependency of this package rather
# than inside it, so an install only downloads the platform it runs on.
#
# npm, Bun and pnpm normally place that dependency in the same
# `node_modules/@vuact` directory as this package — pnpm included, because the
# symlink loop above already resolved this script into the store path that
# holds the sibling. npm nests it under this package instead when the
# top-level slot holds a different version.
#
# Nesting alone does not identify the right copy: a global install can leave a
# stale nested platform package behind while a freshly built sibling sits next
# to it, and picking the nested one then silently runs the wrong binary. Read
# the exact pin this launcher shipped with and prefer whichever copy matches
# it; only when neither matches (or the pin is unreadable) fall back to the
# nesting order npm itself would use.
nested_dir="$package_dir/node_modules/@vuact/$platform"
sibling_dir="$package_dir/../$platform"
pinned_version=$(sed -n "s/.*\"@vuact\/$platform\"[[:space:]]*:[[:space:]]*\"\([^\"]*\)\".*/\1/p" "$package_dir/package.json" 2>/dev/null | head -n 1)

for dir in "$nested_dir" "$sibling_dir"; do
  if [ -n "$pinned_version" ] && [ -x "$dir/bin/rpx" ]; then
    installed_version=$(sed -n 's/.*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$dir/package.json" 2>/dev/null | head -n 1)
    if [ "$installed_version" = "$pinned_version" ]; then
      exec "$dir/bin/rpx" "$@"
    fi
  fi
done

for dir in "$nested_dir" "$sibling_dir"; do
  if [ -x "$dir/bin/rpx" ]; then
    exec "$dir/bin/rpx" "$@"
  fi
done

printf 'rpx: the prebuilt binary for %s/%s is missing:\n' "$(uname -s)" "$(uname -m)" >&2
printf 'rpx:   %s\n' "$package_dir/../$platform/bin/rpx" >&2
printf 'rpx: optional dependencies were skipped during install. Reinstall without\n' >&2
printf 'rpx: --omit=optional/--no-optional, or install @vuact/%s directly.\n' "$platform" >&2
exit 1
