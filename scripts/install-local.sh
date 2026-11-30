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
pkg_dir=$(CDPATH= cd -- "$script_dir/../packages/rpx" && pwd)
cd "$pkg_dir" || exit 1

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
bun build --production ./bin/cli.ts --compile --target="$target" --outfile "bin/$executable"
chmod +x "bin/$executable"

# Resolve the tarball filename exactly like npm does:
# @vuact/rpx -> vuact-rpx-<version>.tgz
pkg_name=$(node -p "require('./package.json').name")
pkg_version=$(node -p "require('./package.json').version")
unscoped="${pkg_name#@*/}"
scope="${pkg_name#@}"
scope="${scope%/*}"
tarball="$pkg_dir/${scope}-${unscoped}-${pkg_version}.tgz"

printf 'Packing %s...\n' "$tarball"
npm pack . --pack-destination "$pkg_dir" >/dev/null

cleanup() {
  rm -f "$tarball"
}
trap cleanup EXIT

# Remove a previous symlink-style install first: npm can otherwise keep the
# global @vuact/rpx symlink ("up to date") instead of replacing it with files.
global_root=$(npm root -g)
if [[ -L "$global_root/@vuact/rpx" ]]; then
  printf 'Replacing previous linked install...\n'
  rm -f "$global_root/@vuact/rpx"
fi

printf 'Installing %s globally (unpacked copy)...\n' "$pkg_name"
npm install -g "$tarball"

printf 'Done. Verify with: rpx --version\n'
