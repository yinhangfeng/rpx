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
- 支持 WebSocket 透传（含 101 响应头过滤）、请求/响应体流式转发与大小上限，响应体逐帧空闲超时由 `RPX_RESPONSE_BODY_TIMEOUT` 控制（默认 60s），入站 TLS 握手超时由 `RPX_TLS_HANDSHAKE_TIMEOUT` 控制（默认 10s）
  （`RPX_MAX_REQUEST_BODY_SIZE`，默认 100MB，超限返回 413）、以及上游超时
  （`RPX_UPSTREAM_TIMEOUT` 毫秒，默认连接 10s / 请求 60s，超时返回 504）；
- 转发时附带 `X-Forwarded-For` / `X-Real-IP` / `X-Forwarded-Host` / `X-Forwarded-Proto`；
- fragment 每 2 秒自动刷新，支持优雅退出（SIGINT/SIGTERM）。

命令行：

```bash
rpx gateway --sites-dir /etc/rpx/sites.d --certs-dir /etc/rpx/certs \
  --http-port 80 --https-port 443
rpx gateway --http-port 8080 --no-https
```
