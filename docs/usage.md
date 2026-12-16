# Get Started

There are three ways of using this reverse proxy: _as a library, as a CLI, or as a Bun plugin_.

## Library

Given the npm package is installed:

```ts
import type { TlsConfig } from '@vuact/rpx'
import { startProxy } from '@vuact/rpx'

export interface CleanupConfig {
  hosts: boolean // clean up /etc/hosts, defaults to false
  certs: boolean // clean up certificates, defaults to false
}

export interface ReverseProxyConfig {
  from: string // domain to proxy from, defaults to localhost:3000
  to: string // domain to proxy to, defaults to stacks.localhost
  cleanUrls?: boolean // removes the .html extension from URLs, defaults to false
  https: boolean | TlsConfig // automatically uses https, defaults to true, also redirects http to https
  cleanup?: boolean | CleanupConfig // automatically cleans up /etc/hosts, defaults to false
  verbose: boolean // log verbose output, defaults to false
}

const config: ReverseProxyOptions = {
  from: 'localhost:3000',
  to: 'my-docs.localhost',
  cleanUrls: true,
  https: true,
  cleanup: false,
}

startProxy(config)
```

For multiple proxies, pass this object directly to `startProxies` from application code:

```ts
import type { ReverseProxyOptions } from '@vuact/rpx'
import { startProxies } from '@vuact/rpx'
import os from 'node:os'
import path from 'node:path'

const config: ReverseProxyOptions = {
  https: { // https: true -> also works with sensible defaults
    caCertPath: path.join(os.homedir(), '.stacks', 'ssl', `stacks.localhost.ca.crt`),
    certPath: path.join(os.homedir(), '.stacks', 'ssl', `stacks.localhost.crt`),
    keyPath: path.join(os.homedir(), '.stacks', 'ssl', `stacks.localhost.crt.key`),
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

## CLI

```bash
rpx register --from localhost:3000 --to my-project.localhost
rpx register --from localhost:8080 --to my-project.test
rpx register --from localhost:5173 --to origin-demo.localhost --change-origin
rpx --help
rpx --version
```

To serve a whole box in production, `rpx gateway` merges every per-app fragment
under a sites directory and serves them on one pair of ports. Its flags, its
startup output and the Linux limitation are in
[Gateway mode](/config#gateway-mode); [LAN gateway](/advanced/lan-gateway)
walks through a box on a private network.

Use `--change-origin` to rewrite the `Origin` header to the upstream target —
handy when your dev server enforces CORS or same-origin checks. See
[Configuration](/config#changeorigin) for details.

## Uid service workflow

Each service has a random, immutable 32-character lowercase hexadecimal `uid`.
An optional `id` is a globally unique, explicit alias, not something derived
from the hostname, listener, cwd, command, or uid. Aliases use 1–128 characters
from `a-z`, `A-Z`, `0-9`, `.`, `_`, and `-`.

Service commands start the daemon when necessary. On Linux, standard
default-state `rpx daemon:start` creates or updates and enables the user unit
`rpx-daemon.service`; it survives the initiating terminal, agent task, and
unrelated user-service restarts. macOS and Windows retain the detached daemon.
The legacy plain-proxy daemon is `rpx daemon:start --no-on-demand`, and
`--foreground` keeps the daemon attached for debugging or an explicitly
operator-owned process supervisor. `rpx daemon:stop` stops but does not disable
the Linux user service; inspect it with `systemctl --user status rpx-daemon.service`.
To explicitly remove Linux user-service persistence:

```bash
systemctl --user disable --now rpx-daemon.service
rm ~/.config/systemd/user/rpx-daemon.service
systemctl --user daemon-reload
```

From a project with a working `pnpm dev` server:

```bash
rpx register --id web --to web.localhost -- pnpm dev
rpx start --force --id web --to new.localhost -- pnpm dev
rpx start -- pnpm dev
rpx sites --json
rpx sites web --json
rpx logs --uid a3f0b2c1
rpx stop --uid a3f0b2c1
```

1. `register` creates a persistent managed definition in `sleeping`, without
   launching its upstream. A dedicated listener, when used, remains available
   for request-driven wake-up.
2. The forced start retains the `web` uid, changes its hostname to
   `new.localhost`, and launches it: `sleeping` → `starting` → `running` when
   ready. If it was already running, a definition change restarts it.
3. The identity-free start creates a different, ephemeral service with an
   automatic dedicated listener and returns its uid and public URL. It also
   transitions through `starting` to `running` after readiness.
4. `sites --json` lists full uids and normalized status. Substitute a real unique
   prefix from this output for the illustrative `a3f0b2c1` in the last commands.
   `sites [selector]` narrows to a single service using the same locators as
   `logs`/`stop` (a bare `uid`/`id`/`hostname`/`listen-port` token, or `--uid` /
   `--id` / `--to` / `--listen-port` / `--cwd` / `--cwd-key`); with `--json` it
   prints one object instead of an array. A bare `sites` with no selector still
   lists everything and never implicitly narrows to the current directory.
   `--running` cannot be combined with a selector, and an unknown or ambiguous
   selector exits non-zero.
5. `inspect [selector] --json` is the read-only status reader meant for external
   tools that poll live state (DevKit). Unlike `sites`, it never upgrades,
   restarts, or spawns the daemon: the snapshot is read with auto-upgrade
   disabled and daemon liveness comes from the pid file. It always prints the
   same envelope, `{"schemaVersion":1,"daemon":{"running":boolean,"pid":number|null},"services":[{...}],"unavailable"?:string}`,
   where `services` is an array holding exactly one entry when a selector is
   given, `state` matches `sites --json`, and `unavailable` carries the snapshot's
   own reason while the command still exits 0.
6. `logs` reads `~/.stacks/rpx/sites/<uid>.log` without changing state. Add `-f`/`--follow` to print the last 15 lines and continue streaming appends; `--lines N` changes the initial count while `Ctrl-C` exits.
7. `stop` removes the live route and stops the process. A persistent service
   remains `sleeping` with its definition and listener; an ephemeral service is
   deleted from memory, its listener closes, and its uid becomes invalid.

Automatic upstream discovery exists but depends on the process and host
environment. These examples reach `running` only when the upstream can be found
and passes readiness. Persistent and ephemeral start acknowledgements wait for
`running`; launch/readiness failure exits non-zero and retains a failed definition
for retry. CLI startup waits use the daemon startup budget plus 10 seconds for
control and cleanup; timeouts report the request id and never imply success.
Use `upstreamPort`/`--upstream-port` to pin an ephemeral upstream and bypass
automatic discovery when the process does not expose a discoverable socket.

### Claims and create-or-update

A persistent managed definition requires at least one explicit id, hostname,
fixed listener port, or cwd key. `register` rejects identity-free input; `start`
with command argv and no persistent identity is ephemeral. Every creation gets
a new uid; users cannot choose one.

- A normalized lowercase hostname is a whole-service claim. Different paths on
  one hostname cannot belong to separate services.
- A dedicated socket claims its protocol, resolved address and port. A fixed
  `--listen-port` is persistent identity; an automatic allocation is only a
  runtime claim and management selector. With no hostname, the default is HTTPS
  on `127.0.0.1:auto`. Hostname and listener options cannot be combined.
  `--listen-port-start 9000` chooses the first free automatic port from 9000; it is not a claim and cannot be combined with fixed `--listen-port`.
- Cwd is an attribute, not unique by default. `--cwd-key` claims the canonical
  cwd; `--cwd-key worker` claims `(canonical cwd, worker)`. Markers use the alias
  grammar. Repeated keys, invalid markers and unresolvable keyed cwd paths fail.
  `--cwd` overrides PWD, and realpath-equivalent directories share a claim.

`register` and definition-form `start` are create-only, even for identical
input. `--force` uses the highest-priority supplied locator only:

1. Explicit uid (`--uid` or positional uid); it must exist and requires force.
2. Explicit id.
3. Hostname or fixed listener.
4. Cwd key in the canonical cwd.

A missing non-uid locator prepares a create; lower-priority fields are validated
as the requested definition, never tried as fallback locators.
`--force --id new --to existing.localhost` fails if the hostname is already owned
by another service rather than retargeting that service. Renaming requires an
explicit uid, for example:

```bash
rpx start --force --uid a3f0b2c1 --id renamed --to new.localhost -- pnpm dev
```

Supply the full desired definition, not a patch. Positional uid and `--uid`
must agree. An identical running definition is a no-op; an identical sleeping
one starts. Changing argv (any token), environment or other definition fields
creates a new generation. A running managed service restarts, including with
`register --force`; a sleeping forced registration stays sleeping. Changed
fields are printed before a forced restart. A failed relaunch retains the new
persistent definition in `failed`; `start <selector>` retries it.

An allocated automatic listener port is preserved only when both definitions
request auto with unchanged protocol/address. Fixed/auto or protocol/address
changes require the corresponding new bind. On replacement bind failure, the
old definition, generation, listener, route and process are restored. Rollback
checks the replacement generation and never overwrites a newer concurrent update.
This applies only to listener preparation/bind failures, not failed process launches.

### Selectors and lifetime

`start <selector>` without command argv, `stop`, `restart`, `logs`, and
`unregister` use the same resolver. Bare tokens try uid prefix (at least four
hex characters), exact id, normalized hostname, numeric public port, then cwd
marker. The first tier with matches wins. Ambiguity returns candidates and
fails in TTY and non-TTY use; there is no interactive selection or fallback.

```bash
rpx logs --id web
rpx logs --to new.localhost
rpx logs --listen-port 8443
rpx logs --cwd ./apps/web
rpx logs --cwd ./apps/web --cwd-key worker
rpx logs web --follow --lines 50
```

Explicit selectors are AND-ed and must identify the same uid. Use `--id` for a
hex-shaped alias when a uid prefix matches: bare tokens fall back to exact id
only when the uid tier is empty. `--cwd` alone requires one
service in that canonical directory; `--cwd-key worker` never widens to cwd-only.
Numeric ports may be ambiguous across addresses or shared hostname ports 80/443.
Not-found and conflicting selectors fail without changing anything.

Persistent definitions are stored in `registry.d/<uid>.json` and survive daemon
restarts. Idle sleep and explicit stop preserve a managed definition and its
listener for wake-up. The stop acknowledgement follows route removal and
runtime clearing, with SIGTERM and eventual SIGKILL for a process that will not
exit. `restart` uses the stored definition; it accepts no definition overrides.

Ephemeral definitions exist only in daemon memory. Idle sleep retains their
listener and uid for wake-up; explicit stop deletes them. Daemon shutdown drops
them all. `unregister` is for persistent definitions: it detaches routes, stops
a managed process, closes its listener and deletes the record. Static routes
created with `register --from <upstream> --to <host>` have no managed process and
reject `start`, `stop`, and `restart`; remove them with `unregister`. Forced
managed/static conversion preserves uid.

### Status and breaking changes

| Public state | Meaning |
| --- | --- |
| `sleeping` | Managed definition retained; no upstream process |
| `starting` | Upstream launched, not yet ready |
| `running` | Upstream ready and routable |
| `failed` | Launch failed; definition remains retryable |
| `active` | Static route installed; no managed process |

`ready` is internal, and `stopped` is command prose, not another public state.
Tables normally show eight-character uids, extending them on collision.
`sites --long` and `sites --json` show full uids; JSON includes `id`, `cwdKey`,
`kind`, `persistence`, `state`, `cwd`, `to`, `listen`, `upstream`, `publicUrl`,
`localUrl`, `pid`, `idleTimeoutMs`, and `activeConnections`, plus `dependsOn` (each edge's
alias, target uid, target `cwd`/`cwdKey` and state, or `pending` when the target
left the registry) and `envResolved` (which env templates injected a value, which
rendered empty, which keys were dropped because no alias was bound, and
`unboundAliases`: the template aliases that resolve to nothing yet). The text
form prints `deps=ibn→dev(running /work/api)` and `unbound=VITE_IBN_BASE_API` —
env keys only, never alias names; read `unboundAliases` from the JSON. `sites --running` includes only
starting/running managed services and active static routes. When the daemon is
unavailable, persistent definitions still list, runtime fields are unavailable
(null in JSON), and a warning explains that ephemeral services are omitted.

Lifecycle commands `register`, `start`, `stop`, `restart`, and `unregister`
use `publicUrl` for the client-facing rpx address in `--json` output, and
`localUrl` for the loopback URL a browser on this machine should open. Config
batch rows use the same fields. Both are `null` when the address is not known:
`publicUrl` before a listener resolved, `localUrl` when the listener has no
loopback alias (a loopback or same-number listener, or a loopback port another
process already owns). The former command-result field `url` has been removed; this does not
change `sites --json.publicUrl`, dependency templates such as `${api.url}`, or
upstream target objects.

Config items are equivalent parameter sets with the same lifecycle and claims,
not a special service kind or ownership relationship. See
[service parameters](/config#service-parameters) for ordered config execution.

### Dependencies at start time

A dependency normally lives in the config file. When the checkout it points at
changes per task, keep only the env template in the file and bind the dependency
at start time instead:

```bash
rpx start --config rpx.config.ts --ref web --force \
  --depends-on 'ibn=config:${env:IBN_BE_DIR}/rpx.config.ts#dev'
```

- `config:<path>#<ref>` imports that file's ref (and its `ref:` closure) into the
  same batch: one registry transaction, dependency started first.
- `--depends-on` and `--env` apply to the refs named by `--ref`; `--depends-on`
  requires an explicit `--ref` so a backend is never attached to every site.
- `--env KEY=VALUE` merges over the file's `env` for the selected refs and
  accepts dependency templates.
- `--force` rebuilds the definition from the file plus this invocation, so pass
  both flags whenever the binding must stay. `rpx start <uid>` without `--force`
  keeps the stored definition, including its dependency edges.

The old `--replace` and `--unique-by` flags and implicit ids have been removed,
without aliases. Old `<id>.json` registry files are ignored with a warning and
left untouched; there is no migration command. `runViaDaemon()` no longer
derives ids and returns `Promise<DaemonRunnerService[]>` with `{ uid, id?, to }`
records instead of id strings. Use the returned uid for lifecycle operations.
Its attached mode waits until a signal; `detached: true` returns after
registration. This library static-proxy path is not an ephemeral managed start.

## Bun Plugin

If you're using Bun for your project, you can use the `bun-plugin-rpx` for seamless integration:

```ts
// bunfig.toml or in your Bun server setup
import rpxPlugin from 'bun-plugin-rpx'

export default {
  plugins: [
    rpxPlugin({
      domain: 'my-awesome-app.test', // Optional custom domain
      https: true, // Optional, defaults to true
      verbose: false // Optional debug logging
    })
  ]
}
```

The plugin will automatically:

- Map your Bun dev server port to your custom domain
- Set up HTTPS if enabled
- Handle hosts file entries
- Clean up when the server stops

See the [Bun Plugin](/features/bun-plugin) documentation for more details.

## HMR & WebSockets

`rpx` proxies WebSocket upgrades (`ws://` and, over HTTPS, `wss://`) transparently
in every mode — single proxy, multi-proxy, single-port, and the daemon. This is
what makes Hot Module Replacement (HMR) work behind a custom HTTPS domain: Vite's
`wss://` reload socket is terminated by rpx and forwarded to your dev server's
`ws://` endpoint. No extra configuration is required for the proxy itself.

To point Vite's HMR client at the rpx domain, set these options:

```ts
// vite.config.ts
import { defineConfig } from 'vite'

export default defineConfig({
  server: {
    hmr: {
      host: 'stacks.localhost',
      port: 443,
    },
  },
})
```

Continue reading the documentation to learn more about the [configuration](./config.md) options.
