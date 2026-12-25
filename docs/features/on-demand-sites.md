# On-Demand Sites

Stop running dev servers by hand. With on-demand sites, rpx boots a project's dev server the **first time you open its URL** in the browser, proxies to it, and stops it again once it's been idle for a while — Valet/puma-dev style, but for any framework.

Configure discovery roots once for the daemon, then visit `myapp.localhost`. rpx finds the matching project, runs its dev command (frontend, API and docs), shows a "starting…" page that reloads itself, and switches to the live app the moment it's ready. You never run `bun run dev` again.

## Quick start

Start the daemon once. On Linux, standard default-state `daemon:start` creates
or updates and enables the user service `rpx-daemon.service`; it survives the
initiating terminal or agent task, waits until it is ready, and returns. macOS
and Windows retain the detached background daemon:

```sh
rpx daemon:start
```

Use `rpx daemon:start --foreground` to keep it attached to the current
terminal (for example under a process supervisor); the daemon always appends
to `~/.stacks/rpx/daemon.log`. `rpx daemon:stop` / `rpx daemon:status` manage
the background process. On Linux, `daemon:stop` stops but does not disable
`rpx-daemon.service`; inspect it with `systemctl --user status rpx-daemon.service`.
To explicitly remove persistence:

```sh
systemctl --user disable --now rpx-daemon.service
rm ~/.config/systemd/user/rpx-daemon.service
systemctl --user daemon-reload
```

Enable convention discovery in `~/.stacks/rpx/config.json` first (or the
`config.json` below a custom `--rpx-dir`):

```json
{
  "daemon": {
    "onDemand": {
      "roots": ["~/Code", "~/work"],
      "tlds": ["localhost", "test"],
      "idleTimeoutMs": 900000
    }
  }
}
```

Restart the daemon after editing this file, then open a project's URL:

```
https://myapp.localhost
```

The first hit searches the configured roots for `myapp`, later hits proxy
straight through, and the dev server is stopped after it goes idle. Run several
apps the same way — each boots independently on first access. Without
`daemon.onDemand`, convention discovery is disabled and unknown hosts return the
normal no-route response.

List everything rpx can boot (and what's currently live):

```sh
rpx sites
```

```
on-demand sites (3) — scanned configured roots:
  ● https://dashboard.localhost  (live)
      ./buddy dev  /Users/you/Code/dashboard
  ○ https://shop.localhost  (idle)
      ./buddy dev  /Users/you/Code/shop
  ○ https://blog.localhost  (idle)
      bun run dev  /Users/you/Code/blog
```

## How a host resolves to a project

Two ways, checked in this order:

1. **Registered services** — a persistent service imported or created with
   `rpx register` / `rpx start` owns its hostname.
2. **Convention discovery** — when `daemon.onDemand` exists,
   `<name>.<tld>` maps to `<root>/<name>` for each configured root in order,
   when that directory exists and looks like a dev project.

For example, with `~/Code` first, `shop.localhost` maps to `~/Code/shop`. Only
single-label hosts auto-discover; use explicit registration for nested
subdomains such as `docs.shop.localhost`.

### Project detection

A discovered directory's dev command and backend layout come from a preset, in priority order:

- **Manual (`rpx.site.json`)** — a per-project manifest wins over everything (see below). Define the command, env, and backends yourself.
- **Stacks** — a `./buddy` launcher or a `@stacksjs/*` dependency. Boots the frontend at `/`, the API at `/api`, and docs at `/docs` using the conventional `PORT` / `PORT_API` / `PORT_DOCS` env, deferring proxy and TLS to rpx (`STACKS_PROXY_MANAGED=1`) and taking its public origin via `APP_URL`.
- **Generic** — any `package.json` with a `dev` script: a single `bun run dev` backend on `PORT`.
- **Otherwise** — the directory doesn't resolve (it's not a dev project).

### Defining the startup manually (`rpx.site.json`)

Drop a `rpx.site.json` in a project (or add a `"rpx"` key to its `package.json`) to define exactly how rpx boots it — overriding auto-detection, and making even a directory that isn't otherwise a recognized project bootable:

```jsonc
// <project>/rpx.site.json
{
  "command": "pnpm dev",
  "env": { "NODE_ENV": "development" },
  "routes": [
    { "path": "/", "portEnv": "PORT", "defaultPort": 5173, "readyGate": true },
    { "path": "/api", "portEnv": "API_PORT", "defaultPort": 4000 }
  ]
}
```

rpx injects a free port per `portEnv`, runs `command`, and routes each `path` to its port. Omit `routes` for a single `/` backend, or set `"selfRegisters": true` for a command that writes its own rpx registry entries.

## Configuration

Convention discovery is machine-level daemon state, not a project
`rpx.config.ts` setting. `daemon.onDemand` is the opt-in switch: its `roots`
field is required, `tlds` defaults to `localhost` and `test`, and
`idleTimeoutMs` defaults to 15 minutes. The daemon reads its config once at
startup; edit `config.json` and restart it to apply a change. A missing root is
valid and simply yields no discoverable projects.

For explicit project services, use a project config file only as an import
source:

```sh
rpx register --config ./rpx.config.ts
rpx start --config ./rpx.config.ts
```

Those commands read the full top-level `sites` batch from the named file and
persist service definitions in the daemon registry. Config `--id` filtering
is not supported; use `ref:` for config-local dependencies. `--ref <ref>`
(repeatable) limits the batch to those items plus the `ref:` dependencies they
name, so one service can be started from a multi-service file:

```sh
rpx start --config ./rpx.config.ts --ref otn
rpx config:resolve ./rpx.config.ts --json   # identities only, no registry writes
```

They do not alter `daemon.onDemand`.

### Per-project backends (`routes`)

Each entry in a project's `routes` is one backend mapped to a request path:

- `path` — path prefix under the host (e.g. `/api`); omit for the `/` default.
- `portEnv` — env var rpx sets to the chosen port (e.g. `PORT`, `PORT_API`).
- `defaultPort` — port to try first before searching for a free one.
- `stripPrefix` — strip `path` before forwarding (default `false`).
- `readyGate` — gate "ready" on this port answering (default `true` for `/`, off otherwise).

rpx picks a free port per `portEnv`, exports it into the command's env, and publishes the routes once every `readyGate` backend answers — so a slow docs build never holds the frontend behind the splash.

### Several HTTP ports from one command

A dev command may open more than one HTTP port — Vite plus a plugin's companion
server, an API, a docs server. When a managed service is single-route (`routes`
omitted or one entry) and has no `upstreamPort`, rpx discovers the child's
listening ports and proxies exactly one of them:

- **Classification** — each candidate gets a `GET /` probe: an HTML root is
  `web`, a JSON root is `json`, anything else (4xx/5xx, plain text) is `other`.
  A probe that fails outright is retried once first: a dev server can drop the
  very first request while it warms up.
- **Settling** — auxiliary servers usually bind before the app, so rpx keeps
  watching until the candidate set repeats and either an HTML backend appeared or
  a short settle window elapsed (about 1.5s). The first sighting is never trusted.
  If every probe fails, the raw TCP listeners are kept only as unprobed fallbacks:
  they are never auto-selected and discovery keeps polling for a real HTTP answer.
- **Selection** — `web` services prefer an HTML backend, `api` services prefer a
  JSON one; when that preferred kind is absent, the lowest port breaks the tie.

Every discovered candidate is kept with the service and shown in the `/__rpx__`
panel under **Upstream ports**. Choosing another port re-points the route in place
(the dev process keeps running) and pins the choice on the record, so it survives
restarts; **Auto** clears the pin and lets discovery pick again. Pinned services
still discover their candidates (the pin only overrides the selected port), so a
restart keeps the full list and the real classifications. The choice is stored as
the runtime field `pinnedUpstreamPort`, so it never counts as a definition change
(re-applying the same config does not restart the service); the definition's own
`upstreamPort` (`rpx register --upstream-port`) still wins when set and cannot be
overridden from the panel.

Constraints worth knowing:

- Pinning is only offered for persistent single-backend services with no fixed
  definition `upstreamPort`. `upstreamPort` applies to every route, so pinning a
  multi-backend site (Stacks' `PORT`/`PORT_API`/…) would collapse them onto one
  port on the next start; replacing a definition with multiple routes or a fixed
  port drops an old pin, and the panel hides the controls for such services.
- Pinning a sleeping service that the current daemon knows about records the
  choice for the next boot; it never publishes a route while nothing is listening.
- A pinned port is checked against the child process before readiness and again
  after boot. If another process answers on it, rpx logs a warning, persists the
  cleared pin and re-discovers; if the child simply has not bound it yet, rpx
  waits (up to a minute) rather than dropping a slow cold-start pin. A cleared or
  unowned pin is never published.
- When the first decision is not decisive (only auxiliary ports answered), rpx
  keeps watching for up to a minute and switches to the app port as soon as one
  appears.

The candidate list is dashboard data only. It is deliberately kept out of the
daemon's control-status payload, which is a strictly validated CLI/daemon
contract: an extra field there makes older CLIs reject the whole status.

## Disabling discovery

Remove the `daemon.onDemand` object from machine config and restart the daemon
to disable convention discovery. Existing registered services continue to work.
For one legacy plain-proxy daemon invocation, use `rpx daemon:start
--no-on-demand`; this does not rewrite machine config.

## Watching a site

```sh
rpx sites               # what's bootable + what's currently live
rpx logs myapp.localhost   # the site's boot log (also shown on the splash)
```

## How it works

When a request finds no live route, the daemon's no-route fallback kicks in:

1. Resolve the host to a project; on the first hit, pick a free port per backend and spawn the dev command in its own process group (output to `~/.stacks/rpx/sites/<host>.log`).
2. Return a `503` "starting…" page that auto-refreshes (a plain `<meta http-equiv="refresh">`, no client JS).
3. A background loop probes the ready-gate ports until they answer (or the startup deadline fails the site with a `502` showing the log tail).
4. On ready, write the registry entry (host to the frontend port, with `pathRewrites` for the other backends); the auto-refresh then lands on the live app.
5. An idle reaper stops the process group and removes the route once `idleTimeoutMs` elapses with no traffic.

A browser refresh is all it takes to retry a site that failed to start.

### Notes

- **HTTP-aware readiness.** The ready gate probes with an HTTP request (any response counts), not a bare TCP connect — so a dev server that holds the socket open while it compiles isn't proxied to until it actually answers.
- **Trusted HTTPS from the first hit.** A booting host is added to the dev cert's SAN with an explicit name before its splash is served, so even the "starting…" page loads without a certificate warning (browsers reject the `*.localhost` wildcard).
- **Self-healing.** If a live site's process crashes, its route is dropped and the next visit reboots it. A failed boot shows a `502` with the log tail; refresh to retry.
- **Privilege drop.** When the daemon self-elevated to bind `:443`, dev servers are spawned as the invoking user (`SUDO_UID` / `SUDO_GID`) so their files aren't created root-owned.
- **Single-process only.** Daemon-managed services and convention discovery are
  unavailable in cluster mode (`--workers > 1`).
- **Machine opt-in.** Convention discovery is off until `daemon.onDemand` is
  configured. `--no-on-demand` disables it for one daemon run.

## Service dependencies and environment injection

When a full-stack project runs its backend and frontend as two independent
services, the frontend needs the backend's **public rpx address** (not its
internal upstream port). Dependencies express this relationship; rpx spawns the
dependency first and renders its public listener address into the dependent's
environment.

### Declaring a dependency

`--depends-on` is repeatable and accepts either a bare selector or an
`alias=selector` assignment:

```sh
# 1. Register the dependency target first (registration allocates a uid;
#    the process need not be running yet).
rpx register --id api --listen-port 8201 -- pnpm start

# 2. Register the frontend, aliasing the dependency and injecting its URL.
rpx register --id web --listen-port 8200 \
  --depends-on 'api=<uid or unique hex prefix>' \
  --env 'API_BASE=${api.url}' \
  -- pnpm dev
```

Selectors:

| Selector | Meaning | May reference an unregistered service |
| --- | --- | --- |
| `a3f0b2c1…` | uid or unique hex prefix | no — hard error |
| `id:<name>` | explicit service id | yes |
| `port:<number>` | public listener port | no — hard error |
| `host:<host>` | public hostname | yes |
| `cwd:` | current directory, no cwd key | yes |
| `cwd:/<path>` | directory, no cwd key | yes |
| `cwd:#<marker>` | current directory plus cwd key | yes |
| `cwd:/<path>#<marker>` | directory plus cwd key | yes |

Selectors are resolved to exactly one service at registration time; uid and
port selectors must resolve immediately, while id/host/cwd selectors may dangle
and are stored verbatim until a matching service is registered (automatic
promotion). Multiple matches always fail rather than silently picking one.

### Environment templates

- `${api.url}`, `${api.host}`, `${api.port}` resolve to the dependency's
  **public listener** (e.g. `http://localhost:8201`), so requests go through
  rpx and share idle/self-healing behavior. The internal upstream port is never
  exposed.
- `${dep.url}` works when the service has exactly one dependency, with or
  without an alias; using it with multiple dependencies is an error.
- Dependencies can also be addressed by uid or a unique uid prefix.
- Templates render per spawn against the current registry. A template
  referencing a still-unresolved selector blocks the spawn (the address is
  unknown); a dependency used only for ordering does not block.

### Startup and lifecycle

- On cold start, dependencies are spawned first in topological order. rpx does
  not wait for a dependency to become ready, and a dependency failing to boot
  does not block the dependent; the pre-allocated public address is already
  valid and the dependency wakes or retries lazily.
- Dependency graphs must be acyclic.
- Adding, removing, or changing dependencies is a definition change: a running
  service restarts, while a sleeping service keeps sleeping with the new
  definition. Stopping or reaping a dependency never cascades to dependents.
- `unregister` is refused while any other service references the target, either
  directly by uid or through a currently resolvable selector.

`rpx sites` shows resolved dependencies (`depends=`) and unresolved selectors
(`pending=`) per service; both fields are present in `sites --json` as
`dependsOn` and `dependsOnSelector`.

### Polling live state from other tools

`rpx inspect [selector] --json` is the read-only counterpart of `sites` for
external tools (DevKit) that poll state. It never upgrades, restarts, or spawns
the daemon — the snapshot is read with auto-upgrade disabled and daemon liveness
comes from the pid file — so it is safe to call in a tight loop. It always emits
the same envelope:

```json
{"schemaVersion":1,"daemon":{"running":true,"pid":4242},"services":[{"uid":"…","id":"web","cwd":"/repo/apps/web","cwdKey":null,"kind":"managed","persistence":"persistent","state":"running","to":"web.localhost","publicUrl":"https://web.localhost","localUrl":null,"pid":5150,"idleTimeoutMs":900000,"activeConnections":0}]}
```

`state` uses the `sites --json` semantics (`ready` normalizes to `running`; no
live projection means `null`), and `services` stays an array with exactly one
entry when a selector is given. Fields are additive only: a new field may
appear without a `schemaVersion` bump, so consumers must tolerate unknown keys
and must not pin the object shape. When the daemon cannot be queried the command
still exits 0 and adds `unavailable` with the snapshot's own reason.
