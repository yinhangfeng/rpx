#!/usr/bin/env bash
# 把已构建好的跨平台二进制打包并发布到 npm。
#
# 用法: scripts/publish-npm.sh <version> <dist-dir> [--dry-run]
#   dist-dir 结构：<platform>/rpx，platform 取 darwin-arm64/darwin-x64/linux-arm64/linux-x64。
#   dist-tag：稳定版默认为 latest；预发布版本（如 0.14.0-alpha.1）自动取首个 prerelease 标识。
#             可用环境变量 NPM_DIST_TAG 覆盖。
set -euo pipefail

if [[ $# -lt 2 ]]; then
  echo "用法: $0 <version> <dist-dir> [--dry-run]" >&2
  exit 2
fi
VERSION="$1"
DIST_DIR="$2"
DRY_RUN="${3:-}"
DIST_TAG="${NPM_DIST_TAG:-}"
if [[ -z "$DIST_TAG" ]]; then
  if [[ "$VERSION" == *-* ]]; then
    prerelease="${VERSION#*-}"
    DIST_TAG="${prerelease%%.*}"
  else
    DIST_TAG="latest"
  fi
fi
PUBLISH_FLAGS=(--access public --tag "$DIST_TAG")
if [[ "$DRY_RUN" == "--dry-run" ]]; then
  PUBLISH_FLAGS+=(--dry-run)
fi

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

publish_dir() {
  (cd "$1" && npm publish "${PUBLISH_FLAGS[@]}")
}

set_package_version() {
  node -e '
    const fs = require("node:fs");
    const p = process.argv[1];
    const version = process.argv[2];
    const pkg = JSON.parse(fs.readFileSync(p, "utf8"));
    pkg.version = version;
    for (const name of Object.keys(pkg.optionalDependencies || {})) {
      pkg.optionalDependencies[name] = version;
    }
    fs.writeFileSync(p, JSON.stringify(pkg, null, 2) + "\n");
  ' "$1" "$2"
}

for platform in darwin-arm64 darwin-x64 linux-arm64 linux-x64; do
  src="$DIST_DIR/$platform"
  if [[ ! -f "$src/rpx" ]]; then
    echo "缺少平台产物: $src/rpx" >&2
    exit 1
  fi
  manifest="$ROOT/npm/rpx-$platform/package.json"
  if [[ ! -f "$manifest" ]]; then
    echo "缺少平台包 manifest: $manifest" >&2
    exit 1
  fi
  pkgdir="$WORK/rpx-$platform"
  mkdir -p "$pkgdir/bin"
  cp "$manifest" "$pkgdir/package.json"
  cp "$src/rpx" "$pkgdir/bin/rpx"
  chmod +x "$pkgdir/bin/rpx"
  cp "$ROOT/LICENSE.md" "$pkgdir/LICENSE.md"
  cat > "$pkgdir/README.md" <<EOF
# @vuact/rpx-$platform

Prebuilt \`rpx\` binary for [\`@vuact/rpx\`](https://www.npmjs.com/package/@vuact/rpx) on $platform.

Install the main package instead of installing this package directly:

\`\`\`bash
npm install -g @vuact/rpx
\`\`\`
EOF
  set_package_version "$pkgdir/package.json" "$VERSION"
  echo "== publish @vuact/rpx-$platform@$VERSION (dist-tag: $DIST_TAG) =="
  publish_dir "$pkgdir"
done

pkgdir="$WORK/rpx"
cp -R "$ROOT/npm/rpx" "$pkgdir"
sed \
  -e 's#](docs/assets/architecture.svg)#](https://raw.githubusercontent.com/yinhangfeng/rpx/main/docs/assets/architecture.svg)#g' \
  -e 's#](docs/\([^)]*\.md\))#](https://github.com/yinhangfeng/rpx/blob/main/docs/\1)#g' \
  "$ROOT/README.md" > "$pkgdir/README.md"
cp "$ROOT/LICENSE.md" "$pkgdir/LICENSE.md"
set_package_version "$pkgdir/package.json" "$VERSION"
echo "== publish @vuact/rpx@$VERSION (dist-tag: $DIST_TAG) =="
publish_dir "$pkgdir"
