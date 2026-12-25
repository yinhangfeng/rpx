#!/usr/bin/env bash
# Build rpx for the current platform and install it globally as a real copy.
#
# Unlike `npm install -g .` (which symlinks the source directory into the global
# node_modules, coupling the installed CLI to this checkout), this mirrors how
# @vuact/gwm is installed: pack the same tarball that gets published and
# install the .tgz — npm unpacks it into global node_modules as regular files,
# so the install survives the checkout being moved/deleted.
set -euo pipefail

script_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
repo_dir=$(CDPATH= cd -- "$script_dir/.." && pwd)
pkg_dir=$(CDPATH= cd -- "$script_dir/../packages/rpx" && pwd)
cd "$pkg_dir" || exit 1

tarball=''
platform_tarball=''
manifest_backup=''
platform_manifest_backup=''
cleanup() {
  [[ -n "$tarball" ]] && rm -f "$tarball"
  [[ -n "$platform_tarball" ]] && rm -f "$platform_tarball"
  if [[ -n "$manifest_backup" && -f "$manifest_backup" ]]; then
    mv -f "$manifest_backup" "$pkg_dir/package.json"
  fi
  if [[ -n "$platform_manifest_backup" && -f "$platform_manifest_backup" && -n "$platform_manifest" ]]; then
    mv -f "$platform_manifest_backup" "$platform_manifest"
  fi
}
trap cleanup EXIT

base_version=$(node -p "require('./package.json').version")
commit_hash=$(git -C "$repo_dir" rev-parse --short=12 HEAD)
local_version=$(LOCAL_VERSION_SOURCE="$script_dir/local-install-version.ts" bun -e "const { localInstallVersion } = await import(process.env.LOCAL_VERSION_SOURCE); console.log(localInstallVersion(process.argv[1], process.argv[2]))" "$base_version" "$commit_hash")
manifest_backup=$(mktemp "$pkg_dir/.package.json.local-install.XXXXXX")
cp package.json "$manifest_backup"
node - "$local_version" <<'NODE'
const fs = require('node:fs')
const manifest = JSON.parse(fs.readFileSync('package.json', 'utf8'))
manifest.version = process.argv[2]
fs.writeFileSync('package.json', `${JSON.stringify(manifest, null, 2)}\n`)
NODE

case "$(uname -s)/$(uname -m)" in
  Linux/x86_64 | Linux/amd64)
    target=bun-linux-x64
    executable=rpx-linux-x64
  ;;
  Linux/aarch64 | Linux/arm64)
    target=bun-linux-arm64
    executable=rpx-linux-arm64
  ;;
  Darwin/x86_64 | Darwin/amd64)
    target=bun-darwin-x64
    executable=rpx-darwin-x64
  ;;
  Darwin/arm64 | Darwin/aarch64)
    target=bun-darwin-arm64
    executable=rpx-darwin-arm64
  ;;
  *)
    printf 'install-local: unsupported platform: %s/%s\n' "$(uname -s)" "$(uname -m)" >&2
    exit 1
  ;;
esac

printf 'Building dist...\n'
bun build.ts

printf 'Compiling standalone binary (%s)...\n' "$target"
bun build --production ./bin/cli.ts --compile --external @zig-utils/anti-virus --bytecode --format=esm --target="$target" --outfile "bin/$executable"
chmod +x "bin/$executable"

# Resolve the tarball filename exactly like npm does:
# @vuact/rpx -> vuact-rpx-<version>.tgz
pkg_name=$(node -p "require('./package.json').name")
pkg_version=$(node -p "require('./package.json').version")
unscoped="${pkg_name#@*/}"
scope="${pkg_name#@}"
scope="${scope%/*}"
tarball="$pkg_dir/${scope}-${unscoped}-${pkg_version}.tgz"

# The launcher package no longer carries a binary: it pins one optional
# dependency per platform, so stage the binary we just compiled into its own
# package and install both.
platform_id="${executable#rpx-}"
platform_dir="$repo_dir/packages/rpx-$platform_id"
# 平台包也带上 +local 标记：launcher 的 pin 是精确版本，只有两者一致时
# 它才会选中刚构建的这份二进制，而不是上一次安装留下的同版本副本。
platform_manifest="$platform_dir/package.json"
platform_manifest_backup=$(mktemp "$platform_dir/.package.json.local-install.XXXXXX")
cp "$platform_manifest" "$platform_manifest_backup"
node - "$platform_manifest" "$local_version" <<'NODE'
const fs = require('node:fs')
const manifest = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'))
manifest.version = process.argv[3]
fs.writeFileSync(process.argv[2], `${JSON.stringify(manifest, null, 2)}\n`)
NODE
# sync 会按平台包清单重写 launcher 的 optionalDependencies，所以 pin 也会变成 +local。
bun "$repo_dir/scripts/sync-platform-packages.ts" --only "$platform_id" >/dev/null

printf 'Packing %s...\n' "$tarball"
npm pack . --pack-destination "$pkg_dir" >/dev/null
# The platform package keeps the released version (only the launcher carries
# the +local suffix), so take the filename from npm rather than guessing it.
platform_tarball_name="$(npm pack "$platform_dir" --pack-destination "$platform_dir" 2>/dev/null | tail -1)"
platform_tarball="$platform_dir/$platform_tarball_name"

# Remove a previous symlink-style install first: npm can otherwise keep the
# global @vuact/rpx symlink ("up to date") instead of replacing it with files.
global_root=$(npm root -g)
if [[ -L "$global_root/@vuact/rpx" ]]; then
  printf 'Replacing previous linked install...\n'
  rm -f "$global_root/@vuact/rpx"
fi

printf 'Installing local build %s (%s) globally (unpacked copy)...\n' "$pkg_version" "$commit_hash"
# Platform package first, so the launcher finds its sibling. The launcher is
# installed with --omit=optional: the pins it carries point at published
# versions, which this +local build is not.
npm install -g --force "$platform_tarball"
# A nested platform package from an earlier install would sit in front of the
# sibling we just put down; drop it before and after so `rpx` cannot resolve to
# that stale copy and no leftover is left behind.
nested_platform_root="${global_root:?}/@vuact/rpx/node_modules/@vuact"
rm -rf "$nested_platform_root"
npm install -g --force --omit=optional "$tarball"
rm -rf "$nested_platform_root"

printf 'Done. Verify with: rpx --version\n'
