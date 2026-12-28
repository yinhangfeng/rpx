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

# npm 包 launcher 的路径解析（不依赖 registry）
npm-launcher-test:
    bash tests/npm-launcher.sh

# 真实 Vite E2E：仓库内 fixture 自动 npm ci，跑 dev/HMR/stop/restart/build/preview
vite-e2e:
    cargo test -p rpx-cli --test vite_compat vite_real_project_config_start_hmr_stop_restart_build_preview -- --ignored --nocapture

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
check: fmt-check lint doc test test-doc deny typos taplo npm-launcher-test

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
# 页面级对齐（Phase 2）
#
# 管理台与占位页是服务端渲染的固定模板，验收标准是**响应体字节等同**：
# 模板从 TS 基线逐字抽取成 `crates/rpx/templates/` 下的静态资产，Rust 侧只做
# 占位符填充；`parity-pages` 在隔离 HOME 里同时起两侧、抓同一批 URL、只规范化
# 真正动态的值（uid/pid/时间戳/端口/版本…），其余逐字节比较，不需要浏览器。
#
# Playwright 只负责**交互语义**：同一操作在两侧发出相同请求（method/path/body）
# 并到达相同 DOM 状态，不再比较截图或 computed style。
# ---------------------------------------------------------------------------

# 校验模板资产与 TS 基线一致（漂移即失败，提示重新抽取）
parity-templates:
    node tests/parity/tools/extract-templates.mjs --check

# 从 TS 基线重新抽取模板资产（只有 TS 侧能定义模板）
parity-templates-update:
    node tests/parity/tools/extract-templates.mjs

# 页面响应体字节比对（需要 cargo build -q --offline -p rpx-cli）
parity-pages:
    node tests/parity/pages/run.mjs

# 首次安装：npm 依赖 + Chromium（浏览器二进制不进仓库）
parity-browser-install:
    cd tests/parity/browser && npm ci && npx playwright install chromium

# 交互语义差分：请求序列 + DOM 状态迁移
parity-browser:
    cd tests/parity/browser && npx playwright test
