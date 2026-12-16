# Configuration

`rpx.config.ts` is an explicit project-service file for `rpx register --config` and `rpx start --config`. It accepts only a top-level `sites` array. Library proxy options are passed directly to `startProxy` or `startProxies`; daemon convention discovery is configured separately in `<rpx-dir>/config.json`.

## Service parameters

`rpx register --config file` and `rpx start --config file` read the complete
top-level `sites` batch. The file is an additive import, not a desired-state
manifest: sites omitted from it are never stopped or removed. It must be named
explicitly; service commands do not search cwd or parent directories. Its path
provides the base for relative values such as `cwd`.

```ts
export default {
  sites: [
    // `${api.url}` reads a public listener, so the dependency declares one.
    {
      ref: 'api', cwd: './apps/api', cwdKey: 'api',
      listen: { protocol: 'http', address: '127.0.0.1', port: 'auto' },
      command: ['pnpm', 'dev'],
    },
    {
      ref: 'web', cwd: './apps/web', cwdKey: 'web',
      dependsOn: ['ref:api', 'auth=id:shared-auth'],
      env: { API_BASE: '${api.url}', AUTH_BASE: '${auth.url}' },
      command: ['pnpm', 'dev'],
    },
    { cwd: './preview', command: ['pnpm', 'dev'] },
  ],
}
```

```bash
rpx register --config ./rpx.config.ts
rpx register --config ./rpx.config.ts --skip-spawn
rpx start --force --config ./rpx.config.ts
```

Every invocation processes every item. Config imports reject `--id`, positional
selectors, command argv, and all definition overrides. `--force` is the only
definition modifier; it replaces the existing highest-priority locator match
while retaining its uid. Without `--force`, an existing identity rejects the
entire batch. `register --config --skip-spawn` commits sleeping definitions
without contacting the daemon; `start --config --skip-spawn` is rejected.

`ref` is optional, must be unique inside this one config file, and is never
persisted as a service field. `ref:api` targets this file's `ref: 'api'`
entry and automatically supplies dependency alias `api`, so `${api.url}`
is available to the dependent command. Write `ibn=ref:api` to choose a
different alias. Other dependency strings retain normal `alias=selector`
syntax, such as
`auth=id:shared-auth`, `host:cache.localhost`, `cwd:../worker#worker`,
or a uid selector. They resolve against the final virtual registry, so ordinary
selectors can also point to an item in the same batch. All aliases for one site
share a namespace; duplicates fail preflight.

### Runtime dependencies

A dependency may also name another project file:

```bash
rpx start --config rpx.config.ts --ref web --force \
  --depends-on 'ibn=config:${env:IBN_BE_DIR}/rpx.config.ts#dev'
```

`config:<path>#<ref>` imports that file's ref (plus its `ref:` closure) into the
same batch, so both services are registered in one transaction and the
dependency starts first. The path is absolute, relative to the importing config
file, or carries `${env:NAME}` placeholders. Nested imports are followed up to
five files, cycles and a ref declared by two files are rejected.

Use this when the checkout a task depends on changes between tasks: the config
file keeps only the env template, and the binding is supplied per start. Because
`--force` rebuilds the definition from the file plus this invocation, pass both
`--depends-on` and `--force` every time the dependency should stay bound;
`rpx start <uid>` without `--force` keeps whatever the last registration stored.
`--depends-on` with `--config` requires an explicit `--ref`, so a backend is
never attached to every site in the file. `--env` is accepted the same way and
overrides the file's value for the selected refs.

The per-site dashboard panel lists the resolved dependencies (alias, target
checkout, state) and the env variables they inject, and can rebind an alias:
pick a registered service or type a `cwd:`/`id:`/`host:` selector. `config:`
imports stay a CLI concern, because importing another project file needs the
batch planner.

### Env templates

`env` values may reference a dependency's listener:

| Template | Resolved | Unresolved |
| --- | --- | --- |
| `${alias.url}` | the listener's loopback address: `http://localhost:8301` for a LAN bind whose alias bound, otherwise the configured protocol (e.g. `https://localhost:8443`) | `''` when the alias is not declared by this service |
| `${alias.host}` / `${alias.port}` | loopback host / port | same |
| `${alias.publicUrl}` | `https://192.168.1.20:8301` — the listener's own address | same |
| `${alias.publicHost}` | the listener's own address, unbracketed | same |
| `${alias.url?}` | the URL | the variable is **not defined** at all |

`url`/`host`/`port` describe the loopback endpoint a process on this machine
dials: for a listener bound to a LAN address that is the plain-HTTP alias, so no
dev certificate has to be trusted. Use `publicUrl`/`publicHost` when the
consumer must reach the listener exactly as published — a remote client, a phone
on the same LAN, or an app that has to print the URL a user will open.

> Upgrading from a release before the loopback alias: `${alias.url}` for a
> listener bound to a LAN address used to render `https://<lan-ip>:<port>`. It
> now renders `http://localhost:<port>`, and falls back to the configured
> address when that alias is not bound. Switch to `${alias.publicUrl}` if a
> consumer whitelists the LAN origin, registers an OAuth callback on the LAN IP,
> or pins a TLS-only client.

An alias that only appears in a template is a soft binding — a runtime
`--depends-on` may bind it, and when it does not, the whole-value template
renders `''` so the dev server falls back to its own default. The `?` form
instead removes the variable from the child environment (rather than setting it
empty), which keeps an inherited shell value from leaking in while still letting
a `.env` file supply it.

`?` also covers a declared alias whose target no longer resolves — pruning the
backend checkout must not stop the frontend from starting. Without `?`, a
declared alias that cannot resolve still blocks the spawn.

`?` only applies when the template is the whole value. A mixed value of bound
aliases (`https://${api.host}:${api.port}`) is fine; a mixed value carrying `?`,
or one naming an unbound alias, is rejected.

| Config field | Equivalent service parameter |
| --- | --- |
| `ref` | Config-local dependency label; use `ref:<value>` from another item |
| `dependsOn: ['ref:api', 'auth=id:shared-auth']` | Ordered local/external dependency references |
| `id` | Optional explicit `--id` alias |
| `to` | `--to` normalized whole hostname |
| `cwd` | `--cwd`, resolved relative to the config file (`dir` is a deprecated alias) |
| `cwdKey: null` / `cwdKey: 'worker'` | Bare `--cwd-key` / `--cwd-key worker` |
| `command: ['pnpm', 'dev']` | Command argv after `--` |
| `env` | Repeated `--env KEY=VALUE` |
| `idleTimeoutMs` | `--idle-timeout`, expressed in milliseconds; default 900000 (15 minutes) |
| `checkCwdOnIdle: true` | `--check-cwd` (opt-in; off by default) |
| `upstreamPort` | `--upstream-port`, including identity-free ephemeral starts |
| `listen: { protocol, address, port }` | Dedicated `--listen-protocol`, `--listen-address`, `--listen-port` |
| `listenPortStart` | `--listen-port-start`, where to begin automatic port allocation |

A string `command` runs through `sh -c`; use an array for the same literal argv
as CLI `--`. Without `to`, the default dedicated listener is HTTPS on
`127.0.0.1:auto`. Hostname and listener settings are mutually exclusive.
`listenPortStart` applies only to `port: 'auto'`; a fixed listener port and
start port cannot be combined. A listener bound to a concrete LAN address
(`address: 'auto'` or an explicit IP) also answers on the loopback address of
the same family (`127.0.0.1`, `::1` for an IPv6 bind) in plain HTTP, so
`https://<lan-ip>:<port>` and `http://localhost:<port>` reach the same site on
one port — `localhost` needs no certificate and no TLS. The loopback bind is
skipped for `port: 'upstream'`, where the child process owns the loopback port,
and an automatic port is picked free on both addresses. A persisted or fixed
port keeps its number, so if another process already owns the loopback side rpx
warns and keeps serving its own address; the localhost URL (`sites`/`inspect`
`localUrl`, the Dashboard, `${dep.url}`) is published only when that bind
actually succeeded. Process-only `listen: false` and `--no-listen` are not
supported. This collection contains
managed command items; static routes use `register --from ... --to ...` or the
library proxy configuration.

An explicit id, hostname, fixed listener port or cwd key makes an item
persistent. Plain cwd and an automatic listener do not. A site that declares a
dependency, is selected by a same-batch selector, or participates in `ref:`
must be persistent. An independent identity-free `preview` item is ephemeral
under `start` and rejected under `register`. It may use `upstreamPort` to avoid
automatic upstream discovery.

Before any write, rpx normalizes the entire batch, validates refs, aliases,
claims, selector resolution, and the complete dependency graph. A failed
preflight produces no registry writes, daemon controls, or launches. On success
the persistent definitions are committed in one registry transaction.
`start --config` then starts dependencies before dependents; independent items
preserve declaration order. A later launch error does not roll back the committed
definitions or stop prerequisites already started, so ordinary `rpx start <selector>`
can retry the failed service. `daemon:start` never reads project
service files; use `register --config` or `start --config` to import them.

Every service gets an immutable random uid; `id` is only an optional explicit
alias. Alias, hostname, fixed/resolved socket and canonical cwd-key claims must
be unique. Cwd is otherwise non-unique. A bare cwd key claims the directory; a
marker claims that marker within the directory. Markers follow the id grammar
(`a-z`, `A-Z`, digits, `.`, `_`, `-`, 1-128 characters).

Create-only is the default. Force uses the highest supplied locator only: uid,
id, hostname/fixed listener, then cwd key. Lower fields describe the new
definition, never fallback targets. `--force --id new --to existing.localhost`
fails if another service owns the hostname rather than retargeting it. Renaming
requires an explicit existing uid in an inline forced definition command. Force
replaces the definition, not just supplied fields. A changed running managed
service restarts; sleeping registration stays sleeping. See [selectors and
lifecycle](/usage#uid-service-workflow).

Persistent records use `registry.d/<uid>.json`; ephemeral services exist only
in daemon memory, survive idle sleep, and disappear on explicit stop or daemon
shutdown. Public states are `sleeping`, `starting`, `running`, `failed`, and
static-route `active`. The removed `--replace`/`--unique-by` flags and `uniqueBy`
config field have no compatibility aliases. Old `<id>.json` files are ignored
with a warning, not migrated; no migration command exists.

## Library API

```ts
import { startProxy, type ProxyOptions } from '@vuact/rpx'
import os from 'node:os'
import path from 'node:path'

const options: ProxyOptions = {
  /**

   _ The from URL to proxy from.
   _ Default: localhost:5173

   */
  from: 'localhost:5173',

  /**

   _ The to URL to proxy to.
   _ Default: stacks.localhost

   */
  to: 'stacks.localhost',

  /**

   _ The HTTPS settings.
   _ Default: true
   _ If set to false, the proxy will use HTTP.
   _ If set to true, the proxy will use HTTPS.
   _ If set to an object, the proxy will use HTTPS with the provided settings.

   _/
  https: {
    domain: 'stacks.localhost',
    hostCertCN: 'stacks.localhost',
    caCertPath: path.join(os.homedir(), '.stacks', 'ssl', `stacks.localhost.ca.crt`),
    certPath: path.join(os.homedir(), '.stacks', 'ssl', `stacks.localhost.crt`),
    keyPath: path.join(os.homedir(), '.stacks', 'ssl', `stacks.localhost.crt.key`),
    altNameIPs: ['127.0.0.1'],
    altNameURIs: ['localhost'],
    organizationName: 'stacksjs.org',
    countryName: 'US',
    stateName: 'California',
    localityName: 'Playa Vista',
    commonName: 'stacks.localhost',
    validityDays: 180,
    verbose: false,
  },

  /**

   _ The verbose setting.
   _ Default: false
   _ If set to true, the proxy will log more information.

   _/
  verbose: false,

  /**

   _ Rewrite the `Origin` request header to the upstream target.
   _ Default: false
   _ When true, rpx forwards `Origin: http://<from>` to your dev server
   _ instead of the browser's original origin — mirroring the
   _ `changeOrigin` option from `http-proxy`. Useful when the upstream
   _ performs CORS or same-origin checks against the `Origin` header.
   _ Note: rpx always rewrites the `Host` header to the upstream target;
   _ `changeOrigin` additionally rewrites `Origin`.

   _/
  changeOrigin: false,
}

await startProxy(options)
```

### `changeOrigin`

By default rpx leaves the browser's `Origin` header intact when forwarding to your
upstream. Some dev servers (or CORS-sensitive backends) reject requests whose
`Origin` does not match the host they are listening on. Set `changeOrigin: true`
to forward `Origin: http://<from>` to the upstream instead — the same behavior as
[`http-proxy`](https://github.com/http-party/node-http-proxy)'s `changeOrigin`.

```ts
const config: ReverseProxyOptions = {
  from: 'localhost:5173',
  to: 'my-app.localhost',
  changeOrigin: true,
}
```

From the CLI:

```bash
rpx register --from localhost:5173 --to my-app.localhost --change-origin
```

In a multi-proxy config, `changeOrigin` can be set once as a shared default and
overridden per proxy:

```ts
const config: MultiProxyConfig = {
  changeOrigin: true, // shared default
  proxies: [
    { from: 'localhost:3000', to: 'api.localhost' }, // inherits changeOrigin: true
    { from: 'localhost:3001', to: 'web.localhost', changeOrigin: false }, // override
  ],
}
```

### `singlePortMode`

By default rpx binds one listener per proxy (`:443`, then `:8443`, `:8444`, …
when the port is taken). Set `singlePortMode: true` to route every proxy through
a **single shared listener** instead — requests are dispatched to the right
upstream by their `Host` header (and path). The listening port is configurable
via `httpPort` (default `80`) and `httpsPort` (default `443`).

```ts
const config: MultiProxyConfig = {
  https: false,
  singlePortMode: true,
  httpPort: 8080, // shared HTTP listener + redirect port
  httpsPort: 8443, // shared HTTPS listener port
  proxies: [
    { from: 'localhost:3000', to: 'foo.myservice.local' },
    { from: 'localhost:3001', to: 'bar.myservice.local' },
    { from: 'localhost:3002', to: '*.myservice.local' },
  ],
}
```

From the library:

```ts
await startProxies({ ...config, singlePortMode: true, httpsPort: 8443 })
```

> Note: when HTTPS is enabled and more than one proxy is configured, rpx already
> shares a single `:443` listener automatically. `singlePortMode` extends that to
> the HTTP-only and single-proxy cases and makes the port configurable. See
> [Multiple Proxies](/features/multiple-proxies#single-port-mode) for more.

### `https: false`

`https: false` is a first-class shared-mode setting, not just "skip the dev
cert". With several proxies (or `singlePortMode`), rpx binds ONE plain-HTTP
listener on `httpPort` (default `80`), binds nothing on `httpsPort`, starts no
HTTP to HTTPS redirect, and does no certificate work at all, even when
`productionCerts` or `localCa` are also configured. The daemon honours the same
(`rpx daemon:start` with `https: false` serves its routes on the HTTP port; it
is not available with `--workers > 1`).

```ts
const config: MultiProxyConfig = {
  https: false,
  httpPort: 8080,
  proxies: [
    { from: 'localhost:3000', to: 'one.internal' },
    { from: 'localhost:3001', to: 'two.internal' },
  ],
}
```

### `localCa`

LAN production mode: HTTPS for names a public certificate authority can never
issue for.

A public authority proves control of a name by reaching it. An ACME http-01
challenge is fetched over the internet, and a dns-01 challenge is read from
public DNS. Neither reaches `pi-stacks.local` or `192.168.1.20`, because
nothing on the internet routes to a private network. No public authority can
issue for these names at all. The only way to serve them over HTTPS is to run
an authority the clients on that network trust.

That is what `localCa` does. On start rpx loads or creates a Root CA under
`dir`, mints a single leaf whose SANs name every `hosts` entry (as a dNSName) and
every `ips` entry (as an iPAddress), registers that leaf under each host's SNI
name, and installs it as the listener's default TLS context as well. The
default context is what makes an IP address work: a browser asked for
`<https://192.168.1.20/>` sends no SNI at all, so without a default the listener
answers with whatever certificate happens to be first.

Public domains on the same gateway keep their on-demand ACME certificates. A
host may not appear in both `localCa.hosts` and `onDemandTls.allowedSuffixes`,
and rpx refuses that configuration on start rather than letting the two flows
fight over one SNI name. `hosts` takes hostnames only: wildcards are rejected,
and IP addresses belong in `ips`.

```ts
const config: MultiProxyConfig = {
  https: true,
  hostsManagement: false,
  localCa: {
    dir: '/etc/rpx/local-ca', // rpx-root-ca.crt/.key (0600), rpx-local-host.crt/.key
    hosts: ['pi-stacks.local'],
    ips: ['192.168.1.20'],
    installTrust: true, // tlsx installCA on start, skipped once trusted (needs root)
    validityDays: 825, // default
    renewBeforeDays: 30, // default
  },
  onDemandTls: { enabled: true, allowedSuffixes: ['example.com'] },
  proxies: [
    { from: 'localhost:3000', to: 'pi-stacks.local' },
    { from: 'localhost:3000', to: 'app.example.com' },
  ],
}
```

Four files live under `dir`:

| File | What it is |
| --- | --- |
| `rpx-root-ca.crt` | The Root CA certificate. This is the file every client has to trust. |
| `rpx-root-ca.key` | The CA private key, written with mode `0600`. It never leaves the box. |
| `rpx-local-host.crt` | The leaf covering `hosts` and `ips`. |
| `rpx-local-host.key` | The leaf private key, written with mode `0600`. |

The leaf on disk is re-checked on every start and re-minted when any of these
is true: a host or IP in the config is missing from its SANs, the key does not
match the certificate, it was signed by a different CA (a rotated CA orphans
its leaves), it is not valid yet, or fewer than `renewBeforeDays` remain. A
restart with an unchanged config touches nothing.

`installTrust: true` runs the tlsx `installCA` step on the box itself, and is
skipped when the CA is already trusted. It needs root or `sudo`. A trust store
that cannot be written is a warning, never a failure to start: rpx serves
either way and tells you to trust `rpx-root-ca.crt` by hand.

Other devices on the network trust the same file. rpx produces the CA;
[tlsx](https://github.com/stacksjs/tlsx) is what mints and trusts it, and
`tlsx export-ca` writes it in the form a laptop, phone or Windows machine
wants.

### `maxTlsContexts`

Memory guard for shared listeners (default `256`). Every SNI entry keeps a
parsed certificate and key alive in OpenSSL for the life of the listener, so a
certs directory full of retired-site PEMs costs real memory on a 4 GB box.
When the assembled SNI set exceeds the limit, rpx keeps the first N entries
(a `localCa` leaf always comes first) and logs one warning naming every host
it dropped. On a small board pair it with `RPX_WORKERS=1` and
`RPX_REUSE_PORT=0`, which keep the gateway to one process and stop a second
instance co-binding the port. See the
[low-memory setting](/advanced/configuration#low-memory-setting).

## Gateway mode

`rpx gateway` is the production entry point. It reads every per-app fragment
under a `sites.d` directory (one `<slug>.json` per deploy, the shape ts-cloud
writes), merges them into a single proxy configuration, and serves the result
on `:80` and `:443`.

```bash
rpx gateway --sites-dir /etc/rpx/sites.d
rpx gateway --sites-dir /etc/rpx/sites.d --no-https --http-port 8080
rpx gateway --local-ca-dir /etc/rpx/local-ca --local-ca-hosts pi-stacks.local --local-ca-ips 192.168.1.20 --install-trust
```

### Flags

| Flag | Default | What it does |
| --- | --- | --- |
| `--sites-dir <path>` | `/etc/rpx/sites.d` | Directory of per-app `<slug>.json` fragments. |
| `--certs-dir <path>` | `/etc/rpx/certs` | Fallback directory of real PEM certificates, used when no fragment names one. |
| `--no-https` | HTTPS on | Serve plain HTTP on the HTTP port only, and bind nothing on the HTTPS port. |
| `--http-port <port>` | `80` | Shared HTTP port: the redirect and ACME http-01 listener, or the only listener under `--no-https`. |
| `--https-port <port>` | `443` | Shared HTTPS port. |
| `--local-ca-dir <path>` | off | Turns on LAN production mode, and holds the Root CA and its leaf. See [`localCa`](#localca). |
| `--local-ca-hosts <hosts>` | none | Comma-separated LAN hostnames the leaf must cover, for example `pi-stacks.local`. |
| `--local-ca-ips <ips>` | none | Comma-separated IP addresses the leaf must cover, for example `192.168.1.20`. |
| `--install-trust` | off | Install the local Root CA into this box's system trust store on start. Needs root. |
| `--max-tls-contexts <n>` | `256` | Memory guard: the most SNI certificates the listener keeps live. |
| `--verbose` | on | Verbose logging. `RPX_VERBOSE=false` turns it off. |

The three local-CA flags each require `--local-ca-dir`, and `--local-ca-dir`
requires at least one `--local-ca-hosts` entry. Break either rule and the
command prints `Failed to start rpx gateway: <reason>` and exits with status 1.

### What it prints on startup

Everything below goes to stderr, so `journalctl -u <unit>` captures it. The
gateway always prints one line naming the route count, the directory they came
from, the port it bound and the TLS mode:

```
[rpx gateway] 7 route(s) from /etc/rpx/sites.d; listening on :443 (https)
```

That line is the difference between a gateway that came up with no routes and
one that never came up at all, which look identical from the outside. Three
other lines matter:

| Line | Means |
| --- | --- |
| `[rpx gateway] no routes found under <dir>; every request will answer 404 until a fragment is deployed` | The directory is empty or missing. Not printed when a local CA is configured, since serving that host is reason enough to run. |
| `[rpx gateway] SKIPPING malformed fragment <file>; its host(s) will 404 until fixed: <error>` | One fragment failed to read or parse. Every other fragment still loads. |
| `[rpx gateway] failed to start: <error>` | The listeners never bound. The error carries the stack. |

### Merge rules

These are the semantics of ts-cloud's generated assembler, which this command
replaces. Fragments are read in filename order. A malformed fragment is
reported and skipped, never dropped in silence. Routes are concatenated and
deduped by `id` (falling back to `to` plus `path`), the first writer wins, and
the duplicate is logged with its first owner. `onDemandTls.allowedSuffixes` are
unioned, the first non-empty `email` wins, and the ACME directory is production
if any fragment wants production. The last fragment naming
`productionCerts.certsDir` wins, and `certsDirServerNames` is derived from the
merged routes' hosts. The first `acmeChallengeWebroot` wins. The first
origin-guard header and secret win, and hosts are unioned only from fragments
that agree on both, so a tenant whose secret disagrees stays unguarded rather
than rejecting all of its own traffic.

### From code

The same entry point is a function, and takes the flags above as options:

```ts
import { startGateway } from '@vuact/rpx'

await startGateway({
  sitesDir: '/etc/rpx/sites.d',
  localCa: { dir: '/etc/rpx/local-ca', hosts: ['pi-stacks.local'], ips: ['192.168.1.20'] },
})
```

`resolveGatewayOptions(options)` returns the merged `startProxies` options
without starting anything, which is the way to see what a `sites.d` directory
actually assembles into.

### Known limitation on Linux

The `rpx` CLI entry point currently hangs at startup on Linux. It produces no
output and never exits, before it reaches any command, so `rpx gateway` cannot
be used there yet. This is tracked as
[stacksjs/rpx#2267](https://github.com/stacksjs/rpx/issues/2267).

The gateway itself is not implicated. The same fragments, host routing and
HTTP-only serving pass in process on both x64 and arm64. Until the entry point
is fixed, run a gateway on Linux from a launcher that calls `startGateway`, as
above, optionally compiled with `bun build --production --compile`. The
standalone binaries attached to a release are built from the same CLI entry
point, so confirm `rpx gateway --help` answers before depending on one.

For a walkthrough of a gateway serving a home network, see
[LAN gateway](/advanced/lan-gateway).

## Bun Plugin Configuration

When using the Bun plugin, you can configure it with these options:

```ts
import rpxPlugin from 'bun-plugin-rpx'

export default {
  plugins: [
    rpxPlugin({
      /**

       _ The domain to use instead of localhost:port
       _ @example 'my-app.test', 'awesome.localhost'
       _ @default '$projectName.localhost'

       _/
      domain: 'my-app.test',

      /**

       _ Allow HTTPS
       _ @default true

       */
      https: true,

      /**

       _ Enable debug logging
       _ @default false

       */
      verbose: false
    })
  ]
}
```

The plugin will automatically:

1. Read your project's name from package.json if no domain is provided
2. Intercept the Bun server to detect the port
3. Run rpx with the appropriate parameters
4. Clean up when the server is stopped

Within the next section of the documentation, the Showcase section, you will find a list of examples of how to use the Reverse Proxy in different scenarios.

## Machine configuration

Daemon-global settings live in a small strict JSON file under the rpx state
directory, `<rpx-dir>/config.json` (default `~/.stacks/rpx/config.json`,
overridable with `--rpx-dir`). Unlike the project-level `rpx.config.ts`, this
file belongs to the machine's daemon and does not execute TypeScript. A
missing file means built-in defaults.

### `dashboard`

Controls the built-in web dashboard. Omit the whole key for defaults
(dashboard enabled). Set to `false` to disable every surface.

```json
{
  "dashboard": {
    "sitePath": "/__rpx__",
    "management": { "enabled": true, "host": "auto", "port": 7777 },
    "tailLines": 200
  }
}
```

| Key | Default | Meaning |
| --- | --- | --- |
| `dashboard` | enabled | `false` disables the site prefix, management listener, and publication |
| `sitePath` | `/__rpx__` | Reserved prefix on every proxied host; `/`-prefixed, no trailing slash |
| `management.enabled` | `true` | Bind the separate global console |
| `management.host` | `auto` | Bind address for the console. `auto` binds this machine's LAN address over TLS and adds a plain-HTTP loopback alias on the same port (`http://localhost:<port>`); an explicit loopback address binds plain HTTP only; an explicit wildcard keeps TLS on every interface and gets no loopback alias |
| `management.port` | `7777` | First port tried; a busy port falls forward to the next free one |
| `management.allowHosts` | none | Extra host names the console answers on (mDNS name, SSH tunnel alias). Any other foreign `Host` is refused with `403`, which is what stops DNS rebinding from reaching the plain-HTTP loopback console |
| `tailLines` | `200` | Initial log lines sent before SSE follow events (0–10000) |

Notes:

- Unknown keys make the daemon fail to start with a validation error.
- The daemon publishes the bound console URL(s) to `<rpx-dir>/dashboard.json`
  for `rpx dashboard`; the file is removed on graceful stop.
- Library/single-proxy mode does not read this file. It accepts a `dashboard`
  option on its proxy config and only serves the read-only site panel.
- The production gateway ignores this file: it disables the dashboard and
  answers the reserved prefix itself with 404.
- The dashboard assumes a trusted network: it shows full environment
  variables and argv and allows start/restart/stop without authentication.

### `daemon`

Controls the shared gateway ports, default dedicated-listener range, service
startup deadline, and optional convention discovery.
Useful on a machine where `:80`/`:443` are already taken (e.g. by system
nginx) and every service is reached through its own `https://<ip>:<port>`
listener instead of a hostname.

```json
{
  "daemon": {
    "httpPort": 0,
    "httpsPort": 0,
    "listenPortStart": 8200,
    "startupTimeoutMs": 120000,
    "onDemand": {
      "roots": ["~/work", "~/Code"],
      "tlds": ["localhost", "test"],
      "idleTimeoutMs": 900000
    },
    "checkCwdOnIdle": false,
    "reapIdleDefinitions": true,
    "reapIdleDefinitionsAfterMs": 864000000
  }
}
```

| Key | Default | Meaning |
| --- | --- | --- |
| `httpPort` | `80` | Shared HTTP redirect/ACME port. `0` disables the listener. |
| `httpsPort` | `443` | Shared hostname/SNI gateway port. `0` disables the listener. |
| `listenPortStart` | — | First port for automatic dedicated listeners (1024–65535) |
| `startupTimeoutMs` | `120000` | Positive milliseconds every daemon-managed service may take to become ready. |
| `onDemand.roots` | — | Required non-empty ordered project-root list. The presence of `onDemand` enables convention discovery. |
| `onDemand.tlds` | `["localhost", "test"]` | Optional lower-case development suffixes used to map `<name>.<tld>` to `<root>/<name>`. |
| `onDemand.idleTimeoutMs` | `900000` (15 minutes) | Non-negative milliseconds before a convention-discovered project sleeps; `0` disables its idle sleep. |
| `checkCwdOnIdle` | `false` | Machine default for deleting a registry service whose cwd disappears. A per-service `--check-cwd`/`--no-check-cwd` (or `checkCwdOnIdle` in the service config) overrides it. |
| `reapIdleDefinitions` | `true` | Delete persistent registry definitions after their process has been sleeping for `reapIdleDefinitionsAfterMs`. Running services are never reaped. |
| `reapIdleDefinitionsAfterMs` | `864000000` (10 days) | Sleeping duration after which an idle definition is deleted. Must be a positive number of milliseconds. |

Notes:

- A bind failure on either shared port no longer kills the daemon: it logs a
  warning and continues with dedicated listeners only.
- With both ports set to `0` the daemon needs no root/sudo — every bound port
  is unprivileged.
- `onDemand` is absent by default, so unknown hosts never scan the filesystem or
  launch a project. When present, `roots` is required; a root that does not yet
  exist is harmless and simply discovers nothing. `onDemand` accepts only
  `roots`, `tlds`, and `idleTimeoutMs`; it never accepts `sites` or `enabled`.
- Registered services take precedence over convention discovery. Project service
  definitions remain an explicit `register/start --config` import concern.
- The daemon has no CLI discovery-policy override. Edit this file and restart
  the daemon to change its shared discovery policy.
- `--no-on-demand` is a one-run override that disables service control and
  convention discovery without changing this file.
- `--to` hostname registrations require the shared HTTPS listener. When it is
  disabled or failed to bind, `register --to` is rejected; drop `--to` for
  IP:port access.
- CLI flags (`--http-port`, `--https-port`, `--listen-port-start`) override
  this file; unknown keys fail daemon start with a validation error.
