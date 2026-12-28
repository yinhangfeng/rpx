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
# npm, Bun and pnpm can place that dependency next to this package, nested
# under it, or hoisted to an ancestor's node_modules depending on version
# conflicts and install strategy. Walk from this package up to the filesystem
# root and check every candidate on the way. Prefer the exact version pinned in
# this package's manifest; if no copy matches, use the closest executable copy.
pinned_version=$(sed -n "s/.*\"@vuact\/$platform\"[[:space:]]*:[[:space:]]*\"\([^\"]*\)\".*/\1/p" "$package_dir/package.json" 2>/dev/null | head -n 1)

find_platform_dir() {
  search_mode=$1
  search_dir=$package_dir
  while :; do
    for candidate_dir in "$search_dir/node_modules/@vuact/$platform" "$search_dir/../$platform"; do
      if [ ! -x "$candidate_dir/bin/rpx" ]; then
        continue
      fi
      if [ "$search_mode" = pinned ]; then
        installed_version=$(sed -n 's/.*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$candidate_dir/package.json" 2>/dev/null | head -n 1)
        if [ "$installed_version" != "$pinned_version" ]; then
          continue
        fi
      fi
      printf '%s\n' "$candidate_dir"
      return 0
    done
    if [ "$search_dir" = "/" ]; then
      break
    fi
    search_dir=$(dirname "$search_dir")
  done
  return 1
}

candidate=
if [ -n "$pinned_version" ]; then
  candidate=$(find_platform_dir pinned) || candidate=
fi
if [ -z "$candidate" ]; then
  candidate=$(find_platform_dir any) || candidate=
fi
if [ -n "$candidate" ]; then
  exec "$candidate/bin/rpx" "$@"
fi

printf 'rpx: the prebuilt binary for %s/%s is missing:\n' "$(uname -s)" "$(uname -m)" >&2
printf 'rpx: looked for @vuact/%s/bin/rpx from %s and its parent node_modules directories\n' "$platform" "$package_dir" >&2
printf 'rpx: optional dependencies were skipped during install. Reinstall without\n' >&2
printf 'rpx: --omit=optional/--no-optional, or install @vuact/%s directly.\n' "$platform" >&2
exit 1
