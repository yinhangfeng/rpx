# Gateway

`rpx gateway` 读取 `<sitesDir>/*.json` fragment（默认 `/etc/rpx/sites.d`），按文件名排序后合并：

```json
{
  "proxies": [
    {
      "id": "web",
      "to": "example.localhost",
      "path": "/api",
      "from": "127.0.0.1:3000",
      "pathRewrites": [{ "from": "/api", "to": "127.0.0.1:3000", "stripPrefix": true }]
    },
    {
      "to": "example.localhost",
      "path": "/site",
      "static": { "dir": "/srv/site", "spa": true }
    }
  ],
  "productionCerts": {
    "certsDir": "/etc/rpx/certs",
    "domains": {
      "example.com": { "certPath": "/etc/ssl/example.crt", "keyPath": "/etc/ssl/example.key" }
    }
  },
  "onDemandTls": { "enabled": true, "allowedSuffixes": [".local"] },
  "acmeChallengeWebroot": "/srv/webroot",
  "originGuard": {
    "header": "x-origin-guard",
    "value": "secret",
    "hosts": ["example.com"]
  }
}
```

行为要点：

- 重复 `id` 或重复 `to + path` 首次声明生效，其余跳过并打印警告；非法 fragment 不影响其它文件；
- 立即重定向 HTTP → HTTPS（保留路径与查询串），除非 `--no-https`；
- ACME challenge 从 `acmeChallengeWebroot` 提供 `/.well-known/acme-challenge/*`；
- 保留路径 `/__rpx__` 不通过 gateway 暴露；
- `productionCerts.certsDir` 按 `<domain>.crt/.key`、`_wildcard.<apex>.crt/.key` 发现证书；
  未找到真实证书但域名匹配路由或 `allowedSuffixes` 时，使用本地 CA 动态签发（开发/内网用途）；
- 支持 WebSocket 透明透传（保留必需升级头并剥离其余 hop-by-hop 头，无固定空闲硬超时）；文本响应按 `Accept-Encoding: gzip` 缓冲式压缩；
- 请求体流式转发并受 `RPX_MAX_REQUEST_BODY_SIZE` 限制（默认 100MB，超限返回 413）；响应体流式转发且不设总大小上限，仅逐帧空闲超时由 `RPX_RESPONSE_BODY_TIMEOUT` 控制（毫秒，默认 60000）；
- 上游请求超时由 `RPX_UPSTREAM_TIMEOUT` 控制（**秒**；未设置/`0`/非法值禁用，超时返回 504）；入站 TLS 握手超时由 `RPX_TLS_HANDSHAKE_TIMEOUT` 控制（毫秒，默认 10000）；
- 转发时附带 `X-Forwarded-For` / `X-Real-IP` / `X-Forwarded-Host` / `X-Forwarded-Proto`（恒为 `https` 语义）；`changeOrigin` 时将 `Host`/`Origin` 对齐上游；
- `cleanUrls` 将 `/x.html` 301 到相对 `/x`（保留 query）；`dotfiles` 默认拒绝，仅显式 `allow` 放行（`.well-known` 例外）；通配符主机按精确 → 最长后缀选路（不匹配裸 apex）；
- LAN 本地 CA 模式：`--local-ca-dir` 下的 `rpx-root-ca.crt/key` 首次自动生成并复用，按 `--local-ca-hosts`/`--local-ca-ips` 签发一张多 SAN 叶证书 `rpx-local-host.crt/key`，同时作为 default TLS context（IP 直连不带 SNI 也能完成握手）；`--install-trust` 在 Linux 写入系统信任库（需要 root），`--max-tls-contexts` 限制动态 SNI 证书缓存；
- fragment 每 2 秒自动刷新，支持优雅退出（SIGINT/SIGTERM）。

命令行：

```bash
rpx gateway --sites-dir /etc/rpx/sites.d --certs-dir /etc/rpx/certs \
  --http-port 80 --https-port 443
rpx gateway --http-port 8080 --no-https
rpx gateway --local-ca-dir /etc/rpx/local-ca \
  --local-ca-hosts pi-stacks.local --local-ca-ips 192.168.1.20 --install-trust
```
