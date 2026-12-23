set shell := ["bash", "-euo", "pipefail", "-c"]

default:
    @just --list

# 安装/更新本地 harness 工具（rustup 组件 + cargo 子命令）
install-tools:
    rustup component add rustfmt clippy llvm-tools-preview
    cargo install --locked cargo-nextest cargo-deny typos-cli taplo-cli just

# 格式化
fmt:
    cargo fmt --all

fmt-check:
    cargo fmt --all -- --check

# clippy：workspace 所有 target / feature，warning 视为 error
lint:
    cargo clippy --workspace --all-targets --all-features -- -D warnings

# 单元 + 集成测试（nextest；doctest 另跑）
test:
    cargo nextest run --workspace --all-features

test-doc:
    cargo test --workspace --doc

# 文档构建，rustdoc warning 视为 error
doc:
    RUSTDOCFLAGS="-D warnings" cargo doc --workspace --no-deps

# 依赖审计 / 许可证 / 重复版本
deny:
    cargo deny check

typos:
    typos

taplo:
    taplo fmt --check

build:
    cargo build --workspace

# 完整校验链（提交前 / CI 使用）
check: fmt-check lint doc test test-doc deny typos taplo

ci: check

coverage:
    cargo llvm-cov --workspace --all-features --lcov --output-path lcov.info

# ---------------------------------------------------------------------------
# 差分对齐（Phase 0）：与 TypeScript 基线逐用例比较，默认不进 `just check`
# ---------------------------------------------------------------------------

# 校验基线哈希与 ts-test-map 完整性（无 bun 也可运行）
parity-check:
    cargo run -q -p rpx-parity -- --verify-lock
    cargo run -q -p rpx-parity -- --check-map

# 快速子集：CLI / 配置 / 注册表
parity:
    cargo run -q -p rpx-parity -- --filter cli- --filter config

# 全部差分用例（实时 ts vs rust，失败即退出非零）
parity-all:
    cargo run -q -p rpx-parity --

# 只对比已存 golden（无需 bun，可用于离线回归）
parity-golden:
    cargo run -q -p rpx-parity -- --golden

# 从 TS 基线重生成 golden（Rust 不自产 golden）
parity-update:
    cargo run -q -p rpx-parity -- --update

# 反向验证：故意改坏观测，确认比较器不会永远绿
parity-self-check:
    cargo run -q -p rpx-parity -- --self-check --filter cli-version --filter cli-config-resolve-json --filter runtime-vite-default-port

# 矩阵通过率报告（已知差异不阻断，输出 JSON + 表格）
parity-report:
    cargo run -q -p rpx-parity -- --report-only

# ---------------------------------------------------------------------------
# 浏览器级对齐（Phase 2）：Playwright 同 fixture 渲染 TS 与 Rust，比较 DOM /
# computed style / 截图像素。golden 只由 TS 侧生成。
# ---------------------------------------------------------------------------

# 首次安装：npm 依赖 + Chromium（浏览器二进制不进仓库）
parity-browser-install:
    cd tests/parity/browser && npm ci && npx playwright install chromium

# 跑浏览器差分（golden 由 TS 侧提交，Rust 只能对比）
parity-browser:
    cd tests/parity/browser && npx playwright test

# 从 TS 基线重生成浏览器 golden（只允许 TS 侧写）
parity-browser-update:
    cd tests/parity/browser && RPX_PARITY_BROWSER_UPDATE=1 npx playwright test
