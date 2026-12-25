<p align="center"><img src="https://github.com/stacksjs/rpx/blob/main/.github/art/cover.jpg?raw=true" alt="Social Card of this repo"></p>

[![npm version][npm-version-src]][npm-version-href]
[![GitHub Actions][github-actions-src]][github-actions-href]
[![Commitizen friendly](https://img.shields.io/badge/commitizen-friendly-brightgreen.svg)](http://commitizen.github.io/cz-cli/)
<!-- [![npm downloads][npm-downloads-src]][npm-downloads-href] -->
<!-- [![Codecov][codecov-src]][codecov-href] -->

# rpx

> A zero-config reverse proxy for local development with SSL support, custom domains, and more—for a better local developer experience.

## Features

- 🔀 Simple, lightweight Reverse Proxy
- ♾️ Custom Domains _(with wildcard host routing)_
- 0️⃣ Zero-Config Setup
- 🔒 SSL Support _(HTTPS by default; per-domain SNI certs in production)_
- 🚀 On-Demand Sites _(boot a project's dev server on first visit, Valet-style)_
- 🔌 WebSocket Proxying _(transparent `Upgrade` pass-through)_
- 📁 Static File Serving _(SPA / clean-URL / flat & directory SSG styles)_
- 🛣️ Auto HTTP-to-HTTPS Redirection
- ✏️ `/etc/hosts` Management _(fully disable-able for real servers)_
- 🧼 Clean URLs _(removes `.html` extension)_
- 🏞️ Image Transforms _(imgx integration: `?w=200&h=1200&q=80` on any image response)_
- 🤖 CLI & Library Support

## Install

```bash
npm install --global @vuact/rpx
```

The installed `rpx` CLI uses a bundled standalone binary on Linux and macOS
(x64 and arm64), so Bun is not required to run the CLI. Using `@vuact/rpx` as a
JavaScript library still requires the Bun runtime.

<!-- _Alternatively, you can install:_

```bash
brew install rpx # wip
pkgx install rpx # wip
``` -->

## Get Started

There are two ways of using this reverse proxy: _as a library or as a CLI._

### Library

Given the npm package is installed:

```ts
import type { TlsConfig } from '@vuact/rpx'
import { startProxy } from '@vuact/rpx'

export interface CleanupConfig {
  hosts: boolean // clean up /etc/hosts, defaults to false
  certs: boolean // clean up certificates, defaults to false
}

export interface ProxyConfig {
  from: string // domain to proxy from, defaults to localhost:5173
  to: string // domain to proxy to, defaults to rpx.localhost
  cleanUrls?: boolean // removes the .html extension from URLs, defaults to false
  https: boolean | TlsConfig // automatically uses https, defaults to true, also redirects http to https
  cleanup?: boolean | CleanupConfig // automatically cleans up /etc/hosts, defaults to false
  start?: StartOptions
  verbose: boolean // log verbose output, defaults to false
}

const config: ProxyOptions = {
  from: 'localhost:5173',
  to: 'rpx.localhost',
  cleanUrls: true,
  https: true,
  cleanup: false,
  start: {
    command: 'bun run dev:docs',
    lazy: true,
  }
}

startProxy(config)
```

For multiple proxies, pass this object directly to `startProxies`:

```ts
import type { ProxyOptions } from '@vuact/rpx'
import { startProxies } from '@vuact/rpx'
import os from 'node:os'
import path from 'node:path'

const config: ProxyOptions = {
  https: { // https: true -> also works with sensible defaults
    caCertPath: path.join(os.homedir(), '.stacks', 'ssl', `rpx.localhost.ca.crt`),
    certPath: path.join(os.homedir(), '.stacks', 'ssl', `rpx.localhost.crt`),
    keyPath: path.join(os.homedir(), '.stacks', 'ssl', `rpx.localhost.crt.key`),
  },

  cleanup: {
    hosts: true,
    certs: false,
  },

  proxies: [
    {
      from: 'localhost:5173',
      to: 'my-app.localhost',
      cleanUrls: true,
      start: {
        command: 'bun run dev',
        cwd: '/path/to/my-app',
        env: {
          NODE_ENV: 'development',
        },
      },
    },
    {
      from: 'localhost:5174',
      to: 'my-api.local',
    },
  ],

  verbose: true,
}

await startProxies(config)
```

### CLI

```bash
rpx register --from localhost:3000 --to my-project.localhost
rpx register --from localhost:8080 --to my-project.test
rpx --help
rpx --version
```

## Configuration

`rpx.config.ts` is an explicit project-service file used by `rpx register --config` and `rpx start --config`. It accepts only a top-level `sites` array; it is not a library proxy-options module.

```ts
export default {
  sites: [
    { id: 'web', to: 'web.localhost', cwd: '.', command: ['pnpm', 'dev'] },
  ],
}
```

Apply it with `rpx register --config ./rpx.config.ts` or `rpx start --config ./rpx.config.ts`.

### Library API

```ts
import { startProxy, type ProxyOptions } from '@vuact/rpx'

const options: ProxyOptions = { from: 'localhost:5173', to: 'rpx.localhost' }
await startProxy(options)
```

### Single-port mode

By default rpx binds one listener per proxy (`:443`, then `:8443`, `:8444`, … as
ports are taken). Set `singlePortMode: true` to route **every** proxy through one
shared listener instead — requests are dispatched to the right upstream by their
`Host` header (and path). The port is configurable via `httpPort` (default `80`)
and `httpsPort` (default `443`):

```ts
const config: MultiProxyConfig = {
  https: false,
  singlePortMode: true,
  httpPort: 8080,
  proxies: [
    { from: 'localhost:3000', to: 'foo.localhost' },
    { from: 'localhost:3001', to: 'bar.localhost' },
    { from: 'localhost:3002', to: '*.localhost' },
  ],
}
```

```ts
await startProxies({ ...config, singlePortMode: true, httpsPort: 8443 })
```

> When HTTPS is enabled and more than one proxy is configured, rpx already shares
> a single `:443` listener automatically; `singlePortMode` extends that to the
> HTTP-only and single-proxy cases and makes the port configurable.

### `changeOrigin`

Set `changeOrigin: true` to rewrite the `Origin` request header to the upstream
target — mirroring [`http-proxy`](https://github.com/http-party/node-http-proxy)'s
option. Useful when the upstream enforces CORS or same-origin checks.

```ts
const config: ProxyOptions = { from: 'localhost:5173', to: 'my-app.localhost', changeOrigin: true }
```

```bash
rpx register --from localhost:5173 --to my-app.localhost --change-origin
```

To learn more, head over to the [documentation](https://reverse-proxy.sh/).

## Production: multi-app gateway on one server

rpx can front many apps on a single server, routing by `Host`, terminating TLS
with real certificates, proxying WebSockets, and serving static sites — all from
one listener on `:443`.

### WebSocket proxying

WebSocket upgrades are proxied transparently for **every** route and mode —
single proxy, multi-proxy, single-port, and the daemon. A request with
`Upgrade: websocket` is accepted by rpx and piped to the upstream
(`ws://<from><path>`) in both directions, including the control-channel of a
tunnel server that accepts the upgrade on any path. No configuration needed; it
works wherever HTTP proxying works.

This is what makes **dev-server HMR work over HTTPS**: Vite and friends open a
`wss://` connection for hot-module reload, and rpx terminates the TLS and
forwards it to the dev server's `ws://` endpoint. Point rpx at your dev server
and HMR keeps working behind the custom HTTPS domain.

### Static file serving

A route can serve a local directory instead of proxying. Set `static` (and omit
`from`):

```ts
const config: ProxyOptions = {
  proxies: [
    // Proxy an app
    { from: 'localhost:3000', to: 'app.example.com' },

    // Serve a built static site
    {
      to: 'docs.example.com',
      static: {
        dir: '/srv/docs/dist',
        cleanUrls: true, // /about.html -> 301 /about
        pathRewriteStyle: 'directory', // /about -> about/index.html ('flat' -> about.html)
        maxAge: 3600, // Cache-Control: public, max-age=3600
      },
    },

    // Single-page app (client-side routing fallback to index.html)
    { to: 'spa.example.com', static: { dir: '/srv/spa/dist', spa: true } },
  ],
  https: true,
}
```

`static` also accepts a bare string shorthand for the directory:
`{ to: 'site.example.com', static: '/srv/site' }`.

### Wildcard host routing

Register a route for `_.example.com` and any `sub.example.com` matches it at
request time. Lookup prefers an exact host match, then the most-specific
(deepest-suffix) wildcard:

```ts
const config: ProxyOptions = {
  proxies: [
    { from: 'localhost:3002', to: '_.tunnel.example.com' }, // catch-all subdomains
    { from: 'localhost:3000', to: 'api.tunnel.example.com' }, // exact wins over the wildcard
  ],
  https: true,
}
```

A bare apex (`example.com`) is **not** matched by `_.example.com`.

### Per-domain SNI certificates (Let's Encrypt)

In production, serve a different real certificate per domain over SNI on one
listener. Point the daemon at a directory of PEM files following the convention
`<domain>.crt` / `<domain>.key`, with `_wildcard.<apex>.crt` / `.key` mapping to
the SNI server name `_.<apex>`:

```bash
# Attached foreground daemon (e.g. under a process supervisor); it writes
# daemon.log itself while mirroring lines to stdout/stderr.
rpx daemon:start --foreground --certs-dir /etc/letsencrypt/rpx
```

```ts
import { runDaemon } from '@vuact/rpx'

await runDaemon({
  productionCerts: {
    certsDir: '/etc/letsencrypt/rpx',
    // or explicit per-server-name:
    domains: {
      'api.example.com': { certPath: '/etc/ssl/api.crt', keyPath: '/etc/ssl/api.key' },
      '_.example.com': { certPath: '/etc/ssl/wild.crt', keyPath: '/etc/ssl/wild.key' },
    },
  },
})
```

When no usable production certs are found, rpx falls back to its local-CA /
dev self-signed flow, so development is unchanged.

### On-demand TLS (lazy Let's Encrypt for unknown hosts)

rpx can issue a real Let's Encrypt certificate for an **unknown host the first
time it's needed** — handy for wildcard/tunnel setups where you don't know every
subdomain ahead of time. Issuance is **gated** by an `ask` callback and/or an
`allowedSuffixes` allowlist so it can't be abused into minting certs for
arbitrary hostnames.

```ts
import { runDaemon } from '@vuact/rpx'

const daemon = await runDaemon({
  // Seed the SNI set from any certs already on disk.
  productionCerts: { certsDir: '/etc/letsencrypt/rpx' },
  onDemandTls: {
    enabled: true,
    email: 'admin@example.com',
    // Fast-path allowlist: any host under these suffixes is auto-issued.
    allowedSuffixes: ['apps.example.com'],
    // And/or decide dynamically (e.g. check a DB of registered tenants).
    ask: async host => isRegisteredTenant(host),
    // Where issued PEMs are written (<host>.crt / <host>.key). Defaults to the
    // productionCerts certsDir so issued certs survive restarts.
    certsDir: '/etc/letsencrypt/rpx',
    // staging: true,  // use Let's Encrypt staging while testing
  },
})

// Pre-warm a cert programmatically (e.g. a tunnel server registering a new
// subdomain) so the cert exists before the first browser hit:
await daemon.ensureCert('alice.apps.example.com')
```

A host is approved for issuance when **either**`allowedSuffixes` matches**or**
`ask(host)` resolves truthy. With neither configured, on-demand issuance refuses
every host (fail-closed). Concurrent requests for the same host are de-duped so
exactly one ACME order runs; failures are negatively cached briefly so rpx
doesn't hammer Let's Encrypt's rate limits.

#### How it works (and the Bun limitation it works around)

The challenge is served over HTTP-01: when the ACME CA fetches
`http://<host>/.well-known/acme-challenge/<token>`, rpx answers it from its own
`:80` listener (same process, so the token is reachable the instant issuance
registers it).

> **Important:** Bun cannot mint a certificate _during_ the TLS handshake.
> `Bun.serve` has no working `SNICallback`, and `server.reload({ tls })` does
> **not** update certificates at runtime (verified on Bun 1.3.14 and 1.4.0). So
> rpx implements on-demand TLS as **ask-gated issuance + listener recreate**,
> not at-handshake issuance:
>
> 1. The first plaintext request for an approved-but-uncovered host on `:80`
> triggers `ensureCert(host)` (fire-and-forget) before the HTTP→HTTPS
> redirect.
> 2. Once the cert is obtained and written, rpx rebuilds the `:443` listener
> with the augmented SNI set — a sub-second `server.stop()` + re-`Bun.serve()`
> (the rebind is retried briefly while the OS frees the port; in-flight
> requests on the old listener drain first).
> 3. The browser's subsequent HTTPS request finds the freshly-issued cert.
>
> For a host you know about ahead of time, call `daemon.ensureCert(host)` to
> pre-warm the cert so even the very first HTTPS request is already covered.

On-demand TLS is fully opt-in (`onDemandTls.enabled`); existing deployments are
unaffected.

### On-demand sites (lazy dev servers, Valet-style)

Register a managed service and rpx can boot its dev server the **first time you
open its URL**. While it starts, the browser shows a "starting…" page and switches
to the live app when it is ready. Idle services sleep and retain their identity
and wake-up route.

The default idle sleep is **15 minutes**. Set `--idle-timeout` or the service's
`idleTimeoutMs` to override it; `0` disables idle sleep. Existing persistent
registrations keep their stored timeout until explicitly updated.

```sh
# On Linux this enables and starts rpx-daemon.service; it is independent of
# the initiating terminal or agent task. macOS and Windows stay detached.
rpx daemon:start
rpx register --id myapp --to myapp.localhost --cwd ~/Code/myapp -- bun run dev

# Open https://myapp.localhost to wake it; inspect its current state
rpx sites
```

The daemon logs to `~/.stacks/rpx/daemon.log` (size-capped, rotated to
`daemon.log.1` / `daemon.log.2`; tune with `RPX_DAEMON_LOG_MAX_BYTES` and
`RPX_DAEMON_LOG_KEEP`, or disable with `RPX_DAEMON_LOG=0`). Run
`rpx daemon:start --foreground` to keep it attached to the terminal; stop it
with `rpx daemon:stop`, inspect it with `rpx daemon:status`. On Linux, `daemon:stop` stops but does not
disable `rpx-daemon.service`; inspect it with:

```bash
systemctl --user status rpx-daemon.service
```

To explicitly remove Linux user-service persistence:

```bash
systemctl --user disable --now rpx-daemon.service
rm ~/.config/systemd/user/rpx-daemon.service
systemctl --user daemon-reload
```

The managed daemon resolves registered uid services, not projects discovered
from directory names. Config entries become services only when explicitly
submitted with `register --config` or `start --config`; loading daemon options
alone does not register them.

```ts
// rpx.config.ts
export default {
  sites: [
    { id: 'api', to: 'api.localhost', cwd: './services/api', command: ['bun', 'run', 'start'], upstreamPort: 4000 },
  ],
}
```

Apply those parameters with `rpx register --config ./rpx.config.ts`. The command
must serve the configured upstream port; without `upstreamPort`, automatic
upstream discovery is available but environment-sensitive. The supervisor waits
for readiness before publishing routes. See [the uid service workflow](#uid-service-lifecycle)
and [service configuration](./docs/config.md#service-parameters) for lifecycle
and parameter details.

### Web dashboard

The daemon serves a built-in dashboard — no extra process:

- **Per-site panel**: open `https://<any proxied host>/__rpx__/` to see that
  service's state, PID, upstream, command, working directory, environment,
  active HTTP/WS connections, upstream port candidates (with a switch control
  for single-backend services), current persistent registration JSON, aggregated
  process-tree CPU/RSS, and a live log. Start/restart/stop buttons act on managed
  services. Visiting the panel never wakes a sleeping site.
- **Global console**: a separate management listener, default
  `https://<this-machine>:7777` for remote clients and `http://localhost:7777`
  on the machine itself (no certificate needed on loopback), shows every
  service, dedicated listener and shared port in a dense table. Its resource summary samples the daemon and all
  descendants directly rather than summing per-service values. It also serves
  `/ca.crt` and `/trust` for trusting rpx's local CA on a phone or another laptop.

Linux resource metrics are collected only while requested: visible Dashboard
pages poll every three seconds, concurrent pages share a short-lived sample, and
hidden pages stop polling. CPU may exceed 100% for multi-core workloads; RSS is
the sum of resident memory across the readable process tree.

```sh
rpx dashboard           # print console URL(s), per-site links, and a QR code
rpx dashboard --open    # ...and open the console
rpx dashboard --json    # machine-readable
rpx ps                  # daemon and all descendants
rpx ps web              # selected service and all descendants
rpx ps web --json       # machine-readable resource snapshot
```

Open `/config?path=<encoded absolute config path>` directly on the
management listener for a project service table. No CLI preparation, project
registration, token or expiring URL is required. Add `embed=1` for iframe mode;
`rpx dashboard --config ./rpx.config.ts --json` is only an optional URL helper.
The view combines config identities and live state, checkout-relative paths,
single-service controls and real preview links. It shares the management console's
network trust boundary: anyone with access can select and execute a local TS config.
See [project dashboard](docs/features/project-dashboard.md) for execution, embedding
and daemon version requirements.

`rpx ps` performs one on-demand sample and never scans every service
independently. An uncached sample takes approximately 500 ms. Process-tree
resource reporting is currently available on Linux only.

The console binds `0.0.0.0:7777` (falls forward to the next free port) using
a local CA whose leaf covers the machine's LAN IP; trust it via `/trust`.

> **Security:** the dashboard has no login. Anyone who can reach the listener
> sees process information including full environment variables and argv, and
> can start/restart/stop managed services. Run it only on trusted networks;
> disable with `"dashboard": false` in `<rpx-dir>/config.json` (see
> [machine configuration](./docs/config.md#machine-configuration)). Mutating
> requests additionally require an `X-RPX-Action: 1` header (set by the built-in
> UI) so a cross-site HTML form cannot trigger them.

Single-proxy/library mode (`startProxy`/`startProxies`) serves the read-only
per-site panel only — no management listener, no actions, no logs. The
production gateway answers `/__rpx__` with 404.

### Running on a real server (hosts management off + systemd)

On a real server with real DNS, rpx should never touch `/etc/hosts` or set up
local DNS resolvers. Disable all hosts management with `hostsManagement: false`
(or the legacy `cleanup: { hosts: false }`):

```ts
const config: ProxyOptions = {
  proxies: [/_ ... _/],
  https: true,
  hostsManagement: false, // no /etc/hosts reads/writes, no dev DNS
}
```

Under systemd, run the daemon directly as root — when the process is already
root it binds `:443`/`:80` without re-executing through `sudo`:

```ini
# /etc/systemd/system/rpx.service
# Explicit system service ownership requires foreground mode.
[Service]
ExecStart=/usr/local/bin/rpx daemon:start --foreground --certs-dir /etc/letsencrypt/rpx
User=root
Restart=always
```

### The gateway entry point

`rpx gateway` serves a whole box. It reads one `<slug>.json` fragment per app
from a sites directory, merges them into a single configuration, and serves the
result on `:80` and `:443`, so independent deploys compose instead of
overwriting each other:

```bash
rpx gateway --sites-dir /etc/rpx/sites.d
```

It prints its route count, source directory, port and TLS mode on startup, and
the reason when it cannot start, so `journalctl` tells a gateway that came up
with no routes apart from one that never came up. The same entry is
`startGateway(options)` from the library. On Linux the CLI hangs at startup
today ([#2267](https://github.com/stacksjs/rpx/issues/2267)), so run it there
from a launcher that calls `startGateway`. Flags and merge rules:
[Gateway mode](./docs/config.md#gateway-mode).

### HTTPS on a LAN (local CA)

A host on a private network cannot get a public certificate, because an ACME
challenge has to reach it and nothing routes there. `localCa` runs a Root CA on
the box, mints one leaf covering the LAN hostnames and IP addresses you name,
and serves it per SNI name and as the listener's default context, so an
IP-literal URL (which sends no SNI) gets it too:

```bash
rpx gateway --local-ca-dir /etc/rpx/local-ca   --local-ca-hosts pi-stacks.local --local-ca-ips 192.168.1.20 --install-trust
```

Clients trust `/etc/rpx/local-ca/rpx-root-ca.crt` once. The full walkthrough,
Raspberry Pi included, is in
[LAN gateway](./docs/advanced/lan-gateway.md).

## Benchmarks

rpx ships a reproducible benchmark suite that pits its real request-handling hot
path against **caddy**and**nginx**, a raw `Bun.serve` proxy (the floor for the
fetch-based approach), and a direct-to-origin baseline. Latency is measured with
[mitata](https://github.com/evanwashere/mitata); throughput with
[`oha`](https://github.com/hatoo/oha) under real concurrency.

```bash
# from packages/rpx
bun run bench                 # full suite (latency + throughput)
bun run bench:latency         # latency only
bun run bench:throughput      # throughput only
bun run bench -n 100000 -c 100 --large   # tune load / forward 100 KB bodies

brew install caddy nginx oha  # caddy & nginx are auto-skipped if absent
```

Representative single-machine run (Apple Silicon, plain HTTP, 50 concurrent,
keepalive — your numbers will vary, read each proxy _relative to_ `direct` and
`bun-raw` in the same run):

Tiny-payload run (routing-bound — measures per-request overhead):

| Target   | Throughput     | Latency (avg) |
|----------|---------------:|--------------:|
| direct   | ~171,000 req/s | ~24 µs        |
| nginx    | ~96,000 req/s  | ~49 µs        |
| bun-raw  | ~84,000 req/s  | ~54 µs        |
| **rpx**|**~80,000 req/s**|**~59 µs** |
| caddy    | ~59,000 req/s  | ~72 µs        |

At low concurrency rpx beats caddy and does real host routing + `X-Forwarded-*`
on top; nginx (C) and a bare `Bun.serve` + `fetch` proxy lead raw throughput.

HTML run (`bun run bench:html`, a ~16 KB page — the core real-world workload,
body-bound):

| Target   | Throughput    |
|----------|--------------:|
| direct   | ~98,000 req/s |
| nginx    | ~77,000 req/s |
| caddy    | ~38,000 req/s |
| bun-raw  | ~27,000 req/s |
| **rpx**|**~25,000 req/s**|

On body-heavy responses the picture changes: nginx splices kernel→kernel
(zero-copy), while Bun copies bodies through userspace — so **even a bare
`Bun.serve` + `fetch` proxy (`bun-raw`) is ~3× behind nginx**. That gap is a Bun
platform ceiling, not rpx-specific; rpx tracks right under it (~0.9× of bare
fetch). See [`bench/FINDINGS.md`](./packages/rpx/bench/FINDINGS.md).

### Forwarding transport: a bounded keepalive pool

rpx forwards upstream over a **pooled raw-socket HTTP/1.1 client**
([`src/proxy-pool.ts`](./packages/rpx/src/proxy-pool.ts)) rather than `fetch()`.
Bun's `fetch()` churns upstream connections under load: even with a concurrency
cap it opens and closes connections faster than the OS recycles ephemeral ports,
they pile into `TIME_WAIT`, and throughput collapses ~15× (measured: ~11k
`TIME_WAIT`, 45% errors at 400 concurrent). The pool caps the **total** open
connections per host (`RPX_MAX_UPSTREAM_CONNS`, default 256) and **queues** excess
requests, reusing a fixed set of keepalive sockets indefinitely — so there is no
churn. The payoff is staying flat under load where a `fetch` proxy falls over:

| Concurrency | `fetch`-based     | **rpx** (pool)   |
|-------------|------------------:|-----------------:|
| 50          | ~85,000 req/s     | ~80,000 req/s    |
| 400         | ~4,800 req/s 💥 (45% errors) | ~34,000 req/s ✅ (0 errors) |

(At 400 concurrent the pool held **10** `TIME_WAIT` sockets vs fetch's ~11,000.)
The pool declines what it can't cleanly handle — streaming/large uploads,
`Expect:`, protocol upgrades — falling back to `fetch()` transparently. Optional
`RPX_UPSTREAM_TIMEOUT=<seconds>` (default off) bounds a stalled upstream → `504`.
It is counted per request and reset by every upstream byte, so it never severs a
live stream (SSE/HMR/long-poll) or a busy reused connection.

See [`bench/README.md`](./packages/rpx/bench/README.md) and
[`bench/FINDINGS.md`](./packages/rpx/bench/FINDINGS.md) for methodology, the
apples-to-apples `--cores N` mode, and the full investigation.

### Scaling across cores (opt-in)

A single rpx instance already serves ~80k small req/s on one core — far beyond
any local workload — so single-process is the default. For production load on
**Linux**, the daemon can run as a**multi-core cluster**:

```bash
# Cluster mode has no on-demand service control: keep the legacy proxy mode.
rpx daemon:start --foreground --no-on-demand --workers 4     # or RPX_WORKERS=4
```

A **coordinator** process owns the singletons — the lock, certs, on-demand ACME
issuance, DNS, `/etc/hosts`, and the `:80` listener — and spawns N **worker**
processes that bind `:443` with `reusePort` and serve traffic. The kernel
load-balances accepted connections across the workers; when the coordinator
issues a new on-demand cert it republishes the SNI set and `SIGHUP`s the workers
to reload. Crashed workers are respawned; `SIGTERM` drains them all.

> On **macOS**, `SO_REUSEPORT` doesn't load-balance across processes, so the
> cluster falls back to effectively one active worker (correct, just not
> parallel) — clustering is a Linux production feature.

For a hand-rolled library proxy setup, `RPX_REUSE_PORT=1` lets you
run several independent instances behind your own supervisor (systemd / pm2 / a
container replica set) sharing `:443`. It's **off by default** so a stray second
instance still fails loudly with "port in use" rather than silently co-binding.

The other direction, a small box such as a Raspberry Pi, is
`RPX_WORKERS=1 RPX_REUSE_PORT=0` plus `maxTlsContexts` (default 256) to bound
the certificates kept in memory; see the
[environment variable reference](./docs/advanced/configuration.md#low-memory-setting).

## Testing

```bash
bun test
```

## Troubleshooting

### SSL Certificate Issues

If you're experiencing SSL certificate issues when using RPX (like "Your connection is not private" browser warnings):

1. **Automatic Certificate Trust**:

  RPX automatically attempts to trust certificates during setup with a single password prompt. This works for most users.

2. **Use the certificate fix utility**:

  If you still see certificate warnings, run our automated certificate fixer:

  ```bash
  bun scripts/fix-certs.js
  ```

  This script will:

  - Detect your operating system
  - Find all RPX certificates
  - Install them to the appropriate system trust stores
  - Provide browser-specific instructions

3. **Browser Workaround**:
  - **Chrome/Edge/Arc**: Type `thisisunsafe` on the warning page (you won't see what you're typing)
  - **Firefox**: Click "Advanced" then "Accept the Risk and Continue"
  - **Safari**: Click "Show Details", then "visit this website"

> **Note**: After trusting certificates, restart your browser for changes to take effect.

## Changelog

Please see our [releases](https://github.com/stacksjs/stacks/releases) page for more information on what has changed recently.

## Contributing

Please review the [Contributing Guide](https://github.com/stacksjs/contributing) for details.

## Community

For help, discussion about best practices, or any other conversation that would benefit from being searchable:

[Discussions on GitHub](https://github.com/stacksjs/stacks/discussions)

For casual chit-chat with others using this package:

[Join the Stacks Discord Server](https://stacksjs.com/discord)

## Postcardware

"Software that is free, but hopes for a postcard." We love receiving postcards from around the world showing where `rpx` is being used! We showcase them on our website too.

Our address: Stacks.js, 12665 Village Ln #2306, Playa Vista, CA 90094, United States 🌎

## Sponsors

We would like to extend our thanks to the following sponsors for funding Stacks development. If you are interested in becoming a sponsor, please reach out to us.

- [JetBrains](https://www.jetbrains.com/)
- [The Solana Foundation](https://solana.com/)

## Credits

- [Chris Breuer](https://github.com/chrisbbreuer)
- [All Contributors](../../contributors)

## License

The MIT License (MIT). Please see [LICENSE](https://github.com/stacksjs/stacks/tree/main/LICENSE.md) for more information.

Made with 💙

<!-- Badges -->
[npm-version-src]: https://img.shields.io/npm/v/@vuact/rpx?style=flat-square
[npm-version-href]: https://npmjs.com/package/@vuact/rpx
[github-actions-src]: https://img.shields.io/github/actions/workflow/status/stacksjs/rpx/ci.yml?style=flat-square&branch=main
[github-actions-href]: https://github.com/stacksjs/rpx/actions?query=workflow%3Aci

<!-- [codecov-src]: https://img.shields.io/codecov/c/gh/stacksjs/rpx/main?style=flat-square
[codecov-href]: https://codecov.io/gh/stacksjs/rpx -->

## Uid service lifecycle

Every service has a random, immutable 32-character hexadecimal `uid`. An `id`
is an optional, explicit alias, never derived from a hostname, listener, cwd,
command, or uid. Persistent definitions and boot logs use `registry.d/<uid>.json`
and `sites/<uid>.log` under `~/.stacks/rpx/`.

Service commands start a managed-service daemon when needed; `rpx daemon:start`
spawns that daemon detached with on-demand service control by default. In a
project with a working `pnpm dev` server:

```bash
rpx register --id web --to web.localhost -- pnpm dev
rpx start --force --id web --to new.localhost -- pnpm dev
rpx start -- pnpm dev
rpx sites --json
rpx logs --uid a3f0b2c1
rpx stop --uid a3f0b2c1
```

The first command creates a persistent managed definition in `sleeping`, without
launching its upstream. The second keeps its uid, changes the hostname and starts
it (`starting` then `running` after readiness). The third creates a separate
in-memory ephemeral service with an automatic dedicated listener; its uid and
public URL are returned. Automatic upstream discovery may depend on the process
and host environment. Persistent and ephemeral starts acknowledge success only
once running; launch or readiness failure exits non-zero with a retryable failed definition.
Identity-free ephemeral starts may use `--upstream-port` to bypass discovery.

`sites --json` lists full uids; replace `a3f0b2c1` with a unique prefix from that
output. `sites [selector]` narrows to one service using the same locators as
`logs`/`stop` (a bare `uid`/`id`/`hostname`/`listen-port` token, or `--uid` /
`--id` / `--to` / `--listen-port` / `--cwd` / `--cwd-key`); `--json` then prints
a single object. A selector-less `sites` still lists everything and never
implicitly narrows to the current directory, and `--running` cannot be combined
with a selector. `inspect [selector] --json` is the read-only status reader for
external tools that poll live state: unlike `sites` it never upgrades, restarts,
or spawns the daemon (it reads the snapshot with auto-upgrade disabled and daemon
liveness from the pid file), and it always emits the same
`{schemaVersion, daemon, services, unavailable?}` envelope — `services` stays an
array, holding exactly one entry when a selector is given. `logs` reads its uid-named log without changing state; `logs --follow` or `-f` starts with the last 15 lines and streams new appends. `stop` leaves a
persistent service `sleeping`, retaining its definition and listener; stopping
an ephemeral service deletes its in-memory definition and listener and makes
its uid invalid. Idle sleep retains either kind for wake-up, but ephemeral
services never survive daemon shutdown. Use `unregister` to delete a persistent
service; ephemeral services must use `stop`.

### Identity and explicit updates

`register` and definition-form `start` are create-only unless `--force` is given.
Aliases, whole normalized hostnames, fixed/resolved listener sockets, and
`--cwd-key [marker]` claims must be unique. Cwd alone is just an attribute;
multiple services can share it. A bare cwd key claims the canonical cwd, while
a marker claims that marker within the canonical cwd.

Force uses only the highest-priority supplied locator: uid, then explicit id,
then hostname or fixed listener, then cwd key. Lower-priority fields are the new
definition, never fallback targets. `--force --id new --to existing.localhost`
fails if that hostname belongs to another service rather than retargeting it.
A missing explicit uid fails; another unmatched locator may create a service.
Renaming requires `--force --uid <existing-uid> --id new` with the full requested
definition. An unchanged running definition is a no-op; a changed running
managed definition restarts, including with `register --force`.

Without a hostname, the default listener is HTTPS on `127.0.0.1:auto`; `--listen-port-start 9000` starts automatic allocation at 9000. Its
allocated socket is selectable but is not a persistent create/force identity.
Use an explicit id, hostname, fixed listener port, or cwd key for persistence.
Dedicated LAN listeners are for trusted networks; TLS does not authenticate
clients. Every managed service has a hostname or dedicated listener;
`--no-listen` and `listen: false` are not supported.

Listener replacement failures restore the old persisted definition/generation,
route, listener and process without overwriting a newer concurrent generation.
Launch failures instead retain the new definition in `failed`.

### Selectors, status and compatibility

`start <selector>`, `stop`, `restart`, `logs`, and `unregister` share selectors:
uid prefix (at least four hex characters), exact id, normalized hostname,
numeric public port, then cwd marker. The first matching tier wins; ambiguity
fails with candidates, never prompts or falls through. Explicit `--uid`, `--id`,
`--to`, `--listen-port`, `--cwd`, and `--cwd-key` selectors must agree. Use `--id`
to explicitly select a hex-shaped alias when a uid prefix matches; bare tokens
fall back to exact id only when the uid tier has no matches.
Cwd-only selection must be unique.

Public states are `sleeping`, `starting`, `running`, `failed`, and static-route
`active`; internal `ready` is not a public state. `sites --running` includes
`starting`/`running` managed services and `active` static routes. Tables normally
use eight-character uids (longer on collision); `--long` and `--json` use full
uids. Offline listing warns that runtime is unavailable and omits ephemeral
services. Failed managed definitions remain retryable with `start <selector>`.
Static routes reject process actions and are removed with `unregister`.

Config items are one explicit additive batch, not a separate kind or owner.
`start --config ./rpx.config.ts` and `register --config ./rpx.config.ts` read every
top-level `sites` item; `--id` filtering is not supported. The configuration is
explicit, never searches cwd/parents, and uses `ref:` for config-local dependencies.
It preflights the full dependency graph before one atomic definition commit; see
[configuration](./docs/config.md#service-parameters).

This breaks the old workflow: `--replace`, `--unique-by`, and implicit ids have
been removed. Old `<id>.json` registry files are ignored with a warning and left
untouched; there is no migration command. `runViaDaemon()` no longer derives ids
and returns `Promise<DaemonRunnerService[]>` (`{ uid, id?, to }` records), not
id strings; callers must use the returned uid. See [usage](./docs/usage.md#uid-service-workflow).

## Upload transport ceiling

Proxy listeners accept request bodies up to 512 MiB by default, including multipart framing. Applications must still validate and authorize files. Set `RPX_MAX_REQUEST_BODY_SIZE` to a positive safe integer of bytes to change the listener ceiling. Invalid values fail startup.
