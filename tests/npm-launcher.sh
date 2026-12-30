#!/usr/bin/env bash
# Exercise the npm launcher without installing packages from the registry.
set -euo pipefail

ROOT=$(CDPATH= cd -P "$(dirname "$0")/.." && pwd)
LAUNCHER="$ROOT/npm/rpx/launcher.sh"
tmp=$(mktemp -d "${TMPDIR:-/tmp}/rpx-npm-launcher.XXXXXX")
trap 'rm -rf "$tmp"' EXIT

case "$(uname -s)/$(uname -m)" in
  Linux/x86_64 | Linux/amd64) platform=rpx-linux-x64 ;;
  Linux/aarch64 | Linux/arm64) platform=rpx-linux-arm64 ;;
  Darwin/x86_64 | Darwin/amd64) platform=rpx-darwin-x64 ;;
  Darwin/arm64 | Darwin/aarch64) platform=rpx-darwin-arm64 ;;
  *)
    printf 'skip: unsupported platform %s/%s\n' "$(uname -s)" "$(uname -m)"
    exit 0
    ;;
esac

passed=0
ok() {
  passed=$((passed + 1))
  printf 'ok %d - %s\n' "$passed" "$1"
}

fail() {
  printf 'not ok - %s\n' "$1" >&2
  exit 1
}

# The main package must reject unsupported platforms instead of installing a
# POSIX shell entry point on Windows, and both bin names must point at it.
metadata=$(tr -d '[:space:]' < "$ROOT/npm/rpx/package.json")
case "$metadata" in
  *'"os":["darwin","linux"]'*) ;;
  *) fail "package metadata: os gate must be darwin/linux" ;;
esac
case "$metadata" in
  *'"cpu":["x64","arm64"]'*) ;;
  *) fail "package metadata: cpu gate must be x64/arm64" ;;
esac
case "$metadata" in
  *'"rpx":"launcher.sh"'*) ;;
  *) fail "package metadata: rpx bin must be launcher.sh" ;;
esac
case "$metadata" in
  *'"reverse-proxy":"launcher.sh"'*) ;;
  *) fail "package metadata: reverse-proxy bin must be launcher.sh" ;;
esac
case "$metadata" in
  *'"engines":'*) fail "package metadata: launcher no longer needs a Node engine" ;;
esac
ok "package metadata"

make_platform() {
  dir=$1
  version=$2
  mkdir -p "$dir/bin"
  cat > "$dir/package.json" <<EOF
{ "name": "@vuact/$platform", "version": "$version" }
EOF
  printf '#!/bin/sh\nprintf "platform-%s\\n"\n' "$version" > "$dir/bin/rpx"
  chmod +x "$dir/bin/rpx"
}

make_rpx() {
  dir=$1
  package_version=$2
  pin_version=$3
  mkdir -p "$dir"
  cp "$LAUNCHER" "$dir/launcher.sh"
  chmod +x "$dir/launcher.sh"
  cat > "$dir/package.json" <<EOF
{
  "name": "@vuact/rpx",
  "version": "$package_version",
  "bin": { "rpx": "launcher.sh" },
  "optionalDependencies": { "@vuact/$platform": "$pin_version" }
}
EOF
}

run_launcher() {
  set +e
  output=$("$1" --version 2>&1)
  status=$?
  set -e
}

expect_output() {
  name=$1
  expected=$2
  command=$3
  run_launcher "$command"
  if [ "$status" -ne 0 ]; then
    fail "$name: exited $status: $output"
  fi
  if [ "$output" != "$expected" ]; then
    fail "$name: got '$output', want '$expected'"
  fi
  ok "$name"
}

# npm top-level: platform package next to the launcher package.
case_dir="$tmp/basic"
make_platform "$case_dir/node_modules/@vuact/$platform" 1.0.0
make_rpx "$case_dir/node_modules/@vuact/rpx" 1.0.0 1.0.0
expect_output "top-level sibling" "platform-1.0.0" "$case_dir/node_modules/@vuact/rpx/launcher.sh"

# npm creates node_modules/.bin/rpx as a symlink to the launcher.
case_dir="$tmp/bin-symlink"
make_platform "$case_dir/node_modules/@vuact/$platform" 1.0.0
make_rpx "$case_dir/node_modules/@vuact/rpx" 1.0.0 1.0.0
mkdir -p "$case_dir/node_modules/.bin"
ln -s ../@vuact/rpx/launcher.sh "$case_dir/node_modules/.bin/rpx"
expect_output "npm .bin symlink" "platform-1.0.0" "$case_dir/node_modules/.bin/rpx"

# npm can nest rpx under a dependent package while hoisting the platform package.
case_dir="$tmp/nested-hoisted"
make_platform "$case_dir/node_modules/@vuact/$platform" 1.0.0
make_rpx "$case_dir/node_modules/parent/node_modules/@vuact/rpx" 1.0.0 1.0.0
expect_output "nested package with hoisted platform" "platform-1.0.0" "$case_dir/node_modules/parent/node_modules/@vuact/rpx/launcher.sh"

# pnpm resolves the launcher into its versioned store; the platform package is
# a sibling inside that store.
case_dir="$tmp/pnpm-store"
store="$case_dir/node_modules/.pnpm/@vuact+rpx@1.0.0/node_modules"
make_platform "$store/@vuact/$platform" 1.0.0
make_rpx "$store/@vuact/rpx" 1.0.0 1.0.0
mkdir -p "$case_dir/node_modules/.bin"
ln -s ../.pnpm/@vuact+rpx@1.0.0/node_modules/@vuact/rpx/launcher.sh "$case_dir/node_modules/.bin/rpx"
expect_output "pnpm store symlink" "platform-1.0.0" "$case_dir/node_modules/.bin/rpx"

# A stale nested copy must not beat the exact version pinned by the launcher.
case_dir="$tmp/version-preference"
make_platform "$case_dir/node_modules/@vuact/$platform" 1.0.0
nested_rpx="$case_dir/node_modules/parent/node_modules/@vuact/rpx"
make_rpx "$nested_rpx" 1.0.0 1.0.0
make_platform "$nested_rpx/node_modules/@vuact/$platform" 2.0.0
expect_output "pinned version beats closer mismatch" "platform-1.0.0" "$nested_rpx/launcher.sh"

# If the pinned version is unavailable, fall back to the closest executable.
case_dir="$tmp/fallback"
make_platform "$case_dir/node_modules/@vuact/$platform" 2.0.0
make_rpx "$case_dir/node_modules/@vuact/rpx" 1.0.0 1.0.0
expect_output "fallback to closest executable" "platform-2.0.0" "$case_dir/node_modules/@vuact/rpx/launcher.sh"

# No platform package at all: non-zero exit and a diagnostic.
case_dir="$tmp/missing"
make_rpx "$case_dir/node_modules/@vuact/rpx" 1.0.0 1.0.0
run_launcher "$case_dir/node_modules/@vuact/rpx/launcher.sh"
if [ "$status" -eq 0 ]; then
  fail "missing platform should fail"
fi
case "$output" in
  *"the prebuilt binary"*) ;;
  *) fail "missing platform diagnostic: $output" ;;
esac
ok "missing platform diagnostic"

# Publish staging must ship a README (and LICENSE) for every package.
publish_tmp="$tmp/publish"
mkdir -p "$publish_tmp/dist"
for platform_dir in darwin-arm64 darwin-x64 linux-arm64 linux-x64; do
  mkdir -p "$publish_tmp/dist/$platform_dir"
  printf '#!/bin/sh\n' > "$publish_tmp/dist/$platform_dir/rpx"
done
mkdir -p "$publish_tmp/bin"
cat > "$publish_tmp/bin/npm" <<'EOF'
#!/usr/bin/env bash
if [ "$1" != "publish" ]; then
  echo "unexpected npm invocation: $*" >&2
  exit 1
fi
[ -f README.md ] || { echo "missing README.md in $PWD" >&2; exit 1; }
[ -f LICENSE.md ] || { echo "missing LICENSE.md in $PWD" >&2; exit 1; }
if [ "$(basename "$PWD")" = "rpx" ]; then
  cmp -s README.md "$RPX_EXPECT_README" || { echo "main README.md differs from root README.md" >&2; exit 1; }
fi
printf '%s\n' "$PWD" >> "$RPX_FAKE_NPM_LOG"
EOF
chmod +x "$publish_tmp/bin/npm"
: > "$publish_tmp/published.log"
PATH="$publish_tmp/bin:$PATH" \
  RPX_EXPECT_README="$ROOT/README.md" \
  RPX_FAKE_NPM_LOG="$publish_tmp/published.log" \
  bash "$ROOT/scripts/publish-npm.sh" 1.2.3 "$publish_tmp/dist" > "$publish_tmp/output.log"
published=$(wc -l < "$publish_tmp/published.log" | tr -d ' ')
if [ "$published" -ne 5 ]; then
  fail "publish staging: expected 5 packages, got $published"
fi
for package_dir in rpx rpx-darwin-arm64 rpx-darwin-x64 rpx-linux-arm64 rpx-linux-x64; do
  if ! grep -q "/$package_dir$" "$publish_tmp/published.log"; then
    fail "publish staging: missing $package_dir"
  fi
done
ok "publish staging includes README and LICENSE"

printf 'npm launcher: %d tests passed\n' "$passed"
