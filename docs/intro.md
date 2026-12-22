# 简介

rpx 是面向本地开发与轻量生产入口的反向代理工具，Rust 版本提供单二进制 CLI：

- 本地根 CA 与按 SNI 动态签发的 HTTPS 证书；
- 共享 80/443 网关与按服务分配的专用 listener；
- 受管开发进程的按需启动、空闲休眠与日志采集；
- 静态站点、SPA、路径重写、Basic Auth、重定向、WebSocket；
- 生产 gateway 的 fragment 合并、真实证书加载、ACME challenge 与 Origin Guard。

配置文件主格式为 YAML（`rpx.config.yaml`），同时通过系统 Node 兼容旧版 `rpx.config.ts`。
旧版 TS/Zig 实现以及 Vite/Bun 插件已移除。
