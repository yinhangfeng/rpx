# 0.14 Rust 重写说明

- CLI、daemon、代理、TLS/CA、runtime、control 协议、gateway、dashboard 全部由 Rust 实现；
- 配置主格式改为 `rpx.config.yaml`/`.yml`，`rpx.config.ts` 通过系统 Node 兼容执行；
- 删除旧 TypeScript/Zig 实现、Vite/Bun 插件与相关 npm 依赖；
- 保持 registry、daemon 状态、control.d、CA、hosts、resolver 与项目元数据的双向磁盘兼容；
- 与 v0.13.1 的多 HTTP 上游语义对齐：自动分类选择、启动后 60 秒热切换、dashboard 手动 pin（`pinnedUpstreamPort`）；
- 构建、CI、发布切换为 Cargo + GitHub Release + npm 平台包。
