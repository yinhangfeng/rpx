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
- ♾️ Custom Domains _(with wildcard support)_
- 0️⃣ Zero-Config Setup
- 🔒 SSL Support _(HTTPS by default)_
- 🛣️ Auto HTTP-to-HTTPS Redirection
- ✏️ `/etc/hosts` Management
- 🧼 Clean URLs _(removes `.html` extension)_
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
  to: string // domain to proxy to, defaults to stacks.localhost
  cleanUrls?: boolean // removes the .html extension from URLs, defaults to false
  https: boolean | TlsConfig // automatically uses https, defaults to true, also redirects http to https
  cleanup?: boolean | CleanupConfig // automatically cleans up /etc/hosts, defaults to false
  start?: StartOptions
  verbose: boolean // log verbose output, defaults to false
}

const config: ProxyOptions = {
  from: 'localhost:5173',
  to: 'my-docs.localhost',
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

## Daemon mode (shared `:443` for multiple apps)

Service `start` and `register` commands use the daemon, sharing `:443` + `:80`
for hostname routes or allocating dedicated listeners. The daemon holds the
shared Root CA and hot-reloads persistent definitions under `~/.stacks/rpx/`.
On Linux, standard default-state commands start the enabled user service
`rpx-daemon.service`; it is independent of the terminal, agent task, or
unrelated user service that requested it. macOS and Windows use the detached
background daemon. `--foreground` and explicit non-default daemon options keep
direct process behavior; `--no-on-demand` selects the legacy plain-proxy mode.
Library `startProxy`/`startProxies` remain available for direct proxy serving.

`rpx daemon:stop` stops but does not disable the Linux service. Inspect it with
`systemctl --user status rpx-daemon.service`. To explicitly remove persistence:

```bash
systemctl --user disable --now rpx-daemon.service
rm ~/.config/systemd/user/rpx-daemon.service
systemctl --user daemon-reload
```

> **Shared `:80`/`:443` gateway is off by default.** Binding those privileged
> ports needs root, and if the `sudo` elevation can't complete (no
> `SUDO_PASSWORD`, no cached credential) the daemon logs a warning and keeps
> running with the shared gateway disabled — dedicated IP:port listeners are
> unaffected. To bring the shared gateway back, set `daemon.httpPort` /
> `daemon.httpsPort` in `~/.stacks/rpx/config.json` (e.g. `80` / `443`) or pass
> `--http-port` / `--https-port` to `rpx daemon:start`.

### Quick start

```bash
# Lazy-spawns the daemon if it isn't running, then registers your app
# Definitions survive daemon restarts until you unregister them
rpx register --id pet-store --from localhost:5173 --to pet-store.localhost
rpx register --id training  --from localhost:5174 --to training.localhost

# Inspect what the daemon is routing right now
rpx daemon:status
# rpx daemon: running (pid=12345)
# registered hosts (2)
# - https://pet-store.localhost -> localhost:5173 (id=pet-store, ...)
# - https://training.localhost -> localhost:5174 (id=training, ...)

# Remove an app
rpx unregister pet-store

# Stop the daemon entirely
rpx daemon:stop
```

### Managed services and uid

A service has an immutable random 32-character hexadecimal `uid` and an optional
explicit `id` alias. No id is derived from the hostname, listener, cwd or command.
In a project with a working `pnpm dev` server:

```bash
rpx register --id web --to web.localhost -- pnpm dev
rpx start --force --id web --to new.localhost -- pnpm dev
rpx start -- pnpm dev
rpx sites --json
rpx logs --uid a3f0b2c1
rpx stop --uid a3f0b2c1
```

Registration creates a persistent `sleeping` definition without launching it.
The forced start changes its hostname while keeping its uid, then transitions
through `starting` to `running` after readiness. The identity-free start creates
a separate ephemeral service with an automatic dedicated listener and returns
its uid and public URL. Automatic upstream discovery is environment-sensitive;
persistent and ephemeral starts acknowledge success only once running, and launch
or readiness failure exits non-zero with a retryable failed definition. Identity-free
ephemeral starts may use `--upstream-port` to bypass discovery.

Replace `a3f0b2c1` with a unique uid prefix from `sites --json`. For external
tools that poll live state, use `rpx inspect [selector] --json`: it is strictly
read-only (it never upgrades, restarts, or spawns the daemon) and always emits
the same `{schemaVersion, daemon, services, unavailable?}` envelope, with
`services` holding exactly one entry when a selector is given. Reading logs does
not change state. Stopping a persistent service leaves its definition and
listener in `sleeping`; stopping an ephemeral one removes both and invalidates
its uid. Idle sleep retains either for wake-up. Ephemeral services live only in
daemon memory and disappear on shutdown. `unregister` removes persistent
services; for ephemeral services use `stop`. Static routes are `active` and
reject process actions.

Aliases, whole normalized hostnames, fixed/resolved listener sockets, and
`--cwd-key [marker]` claims must be unique. Cwd alone is not a claim; bare cwd
keys claim the canonical cwd, and marked keys claim a marker within that cwd.
Without `--to`, the default is a dedicated HTTPS listener on `127.0.0.1:auto`.
Its allocated port is a selector, not a persistent creation identity.
`--no-listen` and `listen: false` are unsupported; every service has a public entry.
Listener bind failure restores the previous definition/generation and runtime;
launch failure retains the new definition in `failed`.

`register` and definition-form `start` are create-only. `--force` selects only
the highest supplied locator: uid, id, hostname/fixed listener, then cwd key.
Lower fields are the requested definition, not fallbacks.
`--force --id new --to existing.localhost` fails if the hostname belongs to
another service rather than retargeting it. A missing explicit uid never creates;
renaming requires `--force --uid <existing-uid> --id new` with the full requested
definition. Identical running definitions are a no-op; changed running managed
definitions restart, including through `register --force`.

Management selectors resolve uid prefixes (four or more hex characters), exact
id, normalized hostname, numeric port, then cwd marker. Ambiguity fails with
candidates in both TTY and non-TTY use. Explicit selectors are AND-ed; `--id`
selects hex-shaped aliases explicitly when a uid prefix matches. Bare tokens
fall back to exact id only when the uid tier has no matches.
`--cwd` alone requires a unique service in
that canonical directory. `restart` uses the stored definition, not overrides.

Public states are `sleeping`, `starting`, `running`, `failed`, and `active`;
`ready` is internal. Tables normally shorten uids to eight characters (longer on
collision); `sites --long` and `sites --json` return full uids. `sites --running`
includes starting/running managed services and active static routes. Offline
listing warns, marks runtime unavailable, and omits ephemeral services.

Config items are one explicit additive batch, not a service kind or owner.
`start --config file` and `register --config file` read every top-level `sites` item;
`--id` filtering is unsupported. `--ref <ref>` (repeatable) narrows the batch to the
named items plus the `ref:` dependencies they name, so one service can be started
without importing its siblings. The batch preflights refs, selectors, and the full
dependency graph before atomically writing definitions. Identity-free items are
ephemeral only under `start`; config files must be explicitly named.

`rpx config:resolve [file]` reads a config file with the same loader and
normalization as `start --config` and prints what each site resolves to: its
normalized `cwd`, `cwdKey`, persistence, and the registry uid it matches, or
`registered: false`. It never writes definitions and never talks to the daemon,
so a tool can show a config file's services without importing them.

Open `/config?path=<encoded absolute config path>` on the running
management listener directly; add `embed=1` for an editor iframe. No CLI preparation,
registration, ticket or expiring URL is needed. `rpx dashboard --config ... --json`
is an optional URL helper. rpx owns configuration, identity, live state, scoped
controls, relative paths and preview URLs. This endpoint shares the console's
network trust scope and executes the selected local TS config; see
[project dashboard](../../docs/features/project-dashboard.md). A daemon with the
new route is required; opening the page does not start or upgrade it.

Use `cwd` for the working directory (`dir` remains a deprecated alias); see
[service parameters](../../docs/config.md#service-parameters).

Breaking changes remove `--replace`, `--unique-by`, and implicit ids. Old
`<id>.json` registry files are ignored with a warning and left untouched. There
is no migration command. See [the workflow reference](../../docs/usage.md#uid-service-workflow).

### What lives where

| Path                              | What                                                                 |
| --------------------------------- | -------------------------------------------------------------------- |
| `~/.stacks/rpx/config.json`       | Strict daemon-wide ports, lifecycle defaults, dashboard, and optional convention discovery policy |
| `~/.stacks/rpx/daemon.pid`        | Single-instance lock (atomic `O_CREAT \| O_EXCL`)                    |
| `~/.stacks/rpx/registry.d/<uid>.json` | One file per persistent service                                  |
| `~/.stacks/rpx/sites/<uid>.log` | Managed-service boot log                                               |
| Root CA (via `@stacksjs/tlsx`)    | Persisted between regens; trust prompt happens once, not per app     |

Library daemon-runner entries can be tied to the writer PID and garbage-collected
when it dies. Persistent managed definitions are not deleted merely because
their upstream stops.

### Library API

`runViaDaemon()` now returns `Promise<DaemonRunnerService[]>`, containing
`{ uid, id?, to }` rather than id strings. `DaemonRunnerProxy.id` is optional and
only preserves explicit caller input; the helper no longer derives ids. It
creates fresh uid records, rejects conflicting claims (including two paths on
one hostname), and cleans up by uid. With `detached: true` it returns after
registration; otherwise it stays attached until a signal and removes its entries.
`persistent: true` omits writer-PID garbage collection; it does not disable
attached signal cleanup. Library `viaDaemon: true` remains available, but the
old CLI `start --via-daemon` mode has been removed.
If daemon startup fails, process-owned records are rolled back; records created
with `persistent: true` remain registered for a later daemon start.

```ts
import { ensureDaemonRunning, runViaDaemon, stopDaemon } from '@vuact/rpx'

const services = await runViaDaemon({
  detached: true,
  persistent: true,
  proxies: [
    { id: 'pet-store', from: 'localhost:5173', to: 'pet-store.localhost' },
    { id: 'training',  from: 'localhost:5174', to: 'training.localhost', cleanUrls: true },
  ],
})

// Or just make sure the daemon is running, without registering anything.
const { pid, spawned } = await ensureDaemonRunning()

// Shut it down.
await stopDaemon()
```

## Configuration

`rpx.config.ts` is an explicit project-service file for `rpx register --config`
and `rpx start --config`; it accepts only top-level `sites`. Library proxy
options are passed directly to `startProxy` or `startProxies`. Daemon convention
discovery is machine-wide configuration in
`~/.stacks/rpx/config.json` (or `<rpx-dir>/config.json`), under
`daemon.onDemand`; it is disabled when that object is absent.

```ts
export default {
  sites: [
    { id: 'web', to: 'web.localhost', cwd: '.', command: ['pnpm', 'dev'] },
  ],
}
```

For direct library use, pass options in application code:

```ts
import { startProxy, type ProxyOptions } from '@vuact/rpx'

const options: ProxyOptions = { from: 'localhost:5173', to: 'stacks.localhost' }
await startProxy(options)
```

To learn more, head over to the [documentation](https://reverse-proxy.sh/).

## Testing

```bash
bun test
```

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

“Software that is free, but hopes for a postcard.” We love receiving postcards from around the world showing where `rpx` is being used! We showcase them on our website too.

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
