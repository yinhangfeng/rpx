/**
 * The rpx daemon: a single long-running process that fronts :443 and :80, holds
 * the shared Root CA + host cert, and routes traffic per the registry.
 *
 * Lifecycle:
 *   1. acquireDaemonLock() — atomic create of `daemon.pid` (or take over a
 *      stale one whose writer is gone). Bails if a healthy daemon is already
 *      running.
 *   2. Bootstrap TLS (reuses the Root CA persisted by https.ts).
 *   3. Bun.serve :443 with the proxy fetch handler; HTTP→HTTPS redirect on :80.
 *   4. Watch the registry, rebuild the routing table on every change. Periodic
 *      PID GC reaps entries from writers that died `kill -9`.
 *   5. SIGINT/SIGTERM → drain in-flight, release lock, exit 0.
 *
 * Tests inject a `rpxDir`/`registryDir`/non-priv ports, so all the heavy I/O
 * paths are reachable without touching `~/.stacks/rpx` or :443.
 */
/* eslint-disable no-console */
import type { DashboardConfig, DashboardOptions } from './dashboard-config'
import type { ActionResult, ActionVerb, DependencyBindingInput, ManagementListenerHandle } from './dashboard-server'
import type { DashboardDependencyCandidate, DashboardEnvResolution, DashboardRelationshipsDto, DashboardRelationshipTarget, DashboardUnresolvedDependency, GlobalStatusDto, SiteStatusDto } from './dashboard-status'
import type { DedicatedListenerHandle, ListenerTargetDeps } from './dedicated-listeners'
import type { HostRoutes } from './host-routes'
import type { UpstreamPool } from './load-balancer'
import type { ProcessResourceCoordinatorOptions, ProcessTreeResourceDto } from './process-resources'
import type { OnNoRoute, ProxyFetchHandler, ProxyRoute, ProxyServer as ProxyServerLike } from './proxy-handler'
import type { ListenerTarget, RegistryEntry } from './registry'
import type { ServiceUid } from './service-identity'
import type { ServiceView } from './service-selector'
import type { ResolvedSite } from './site-resolver'
import type { SiteSnapshot, SiteSupervisorOptions } from './site-supervisor'
import type { DefaultTlsContext, SniTlsEntry } from './sni'
import type { LocalCaConfig, OnDemandTlsConfig, PathRewrite, ProductionTlsConfig, ProxyOptions, SSLConfig, TlsOption } from './types'
import * as fsp from 'node:fs/promises'
import * as path from 'node:path'
import * as process from 'node:process'
import { AsyncResource } from 'node:async_hooks'
import { spawn as nodeSpawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { isIP } from 'node:net'
import { homedir, networkInterfaces } from 'node:os'
import { readAcmeChallenge } from './acme-challenge'
import { resolveAuth } from './auth'
import { applyControlRequest, claimControlRequestExecution, completeControlRequestExecution, listControlRequests, readDaemonState, recoverControlRequestsForOtherDaemonInstances, removeControlRequest, removeDaemonState, removeEphemeralClaims, writeDaemonState, writeEphemeralClaims } from './daemon-control'
import { daemonLogPath, installDaemonFileLogger, readDaemonLogTail } from './daemon-log'
import { loadDashboardConfig } from './dashboard-config'
import { renderDashboardHtml } from './dashboard-page'
import { createDashboardSiteMiddleware, isConsoleHostname, startManagementListener } from './dashboard-server'
import { buildGlobalStatus, buildSiteStatus, localUrlForEntry, normalizeState, publicUrlForEntry } from './dashboard-status'
import { projectDependencyEnv } from './dependency-env'
import { isValidDependencyAlias, parseDependencyValue, serializeSelector } from './dependency-selectors'
import { resolveDependencyRefs, sameDependencyEdges } from './dependencies'
import { DedicatedListenerRegistry, loopbackAliasesFor } from './dedicated-listeners'
import { promoteDependencySelectors } from './dependencies'
import { effectiveDependencyUids, parseDependencySelector, resolveRawSelector, resolveSelector } from './dependency-selectors'
import { reconcileStaleDevelopmentDns, syncDevelopmentDnsFromRegistry, tearDownDevelopmentDns } from './dns'
import { chownToInvokingUser } from './file-owner'
import { matchesWildcard, reactiveIssuanceAllowed } from './host-match'
import { buildHostRoutes, matchHostList, matchHostRoute, normalizePathPrefix } from './host-routes'
import { removeStaleRpxHosts } from './hosts'
import { buildRegistryTlsProxyOptions, canonicalRpxCaDir, certIncludesSanHostnames, certIncludesSanIps, checkExistingCertificates, clearSslConfigCache, devSslToSniEntries, generateCertificate, SHARED_DEV_HOST_CERT_PATH } from './https'
import { resolveImgx } from './imgx'
import { resolveScan } from './scan'
import { resolveRedirect } from './redirect'
import { createUpstreamPool, primaryUpstreamUrl, resolveUpstreamUrls, startHealthChecks, stopHealthChecks } from './load-balancer'
import { ensureLocalCa, resolveLocalCaConfig } from './local-ca'
import { log } from './logger'
import { loadMachineConfig } from './machine-config'
import { OnDemandCertManager, resolveCertificateReloadStrategy } from './on-demand'
import { findAvailablePort } from './port-manager'
import { createProcessResourceCoordinator, ProcessResourceError } from './process-resources'
import { createProjectExecutor } from './project-view-exec'
import { createProjectOpenHandler, PROJECT_OPEN_PATH } from './project-open-server'
import { createProjectViewHandler, PROJECT_VIEW_PATH } from './project-view-server'
import { createProxyFetchHandler, createProxyWebSocketHandler } from './proxy-handler'
import { gcStaleEntries, isManagedEntry, isPersistentManagedEntry, isPidAlive, isRoutableEntry, readAll, readEntry, runOutsideRegistryTransaction, updatePersistentRuntime, validateDependencyEdges, watchRegistry, withRegistryTransaction } from './registry'
import { generateServiceUid } from './service-identity'
import { createManagedSiteResolver, createSiteResolver } from './site-resolver'
import { renderAutoStartPausedPage, renderFailedPage, renderStartingPage } from './site-splash'
import { SiteSupervisor } from './site-supervisor'
import { buildListenerTls, buildSniTlsConfig, capTlsContexts, fallbackTlsContext, withLowMemoryTls } from './sni'
import { resolveStaticRoute } from './static-files'
import { debugLog, execSudoSync, proxyIdleTimeout, proxyMaxRequestBodySize, shouldReusePort } from './utils'
import { localBuildId, version } from './version'

export interface DaemonOptions {
  verbose?: boolean
  listenerFactory?: (uid: ServiceUid, target: ListenerTarget, fetch: ProxyFetchHandler) => Promise<DedicatedListenerHandle>
  listenerTargetDeps?: ListenerTargetDeps
  /**
   * Override the privileged-port elevation (re-exec via sudo). Injected by tests
   * to exercise the best-effort degrade path without spawning real `sudo`.
   * Defaults to {@link elevateDaemonToRoot}.
   */
  elevateToRoot?: (rpxDir: string, httpsPort: number, httpPort: number, verbose: boolean) => Promise<DaemonHandle>
  /** Override the root check for deterministic privileged-port tests. */
  isRoot?: () => boolean
  /** Default first port for automatic dedicated listeners. */
  listenPortStart?: number
  supervisorOptions?: Pick<SiteSupervisorOptions, 'launcher' | 'probePort' | 'pickPort' | 'discoverPorts' | 'discoverUpstreams' | 'discoverListenPorts' | 'probePinnedPort' | 'upstreamSettleMs' | 'upstreamUpgradeWindowMs' | 'upstreamWatchIntervalMs' | 'pinOwnershipTimeoutMs' | 'reapIntervalMs' | 'pollIntervalMs' | 'restartDelayMs' | 'killGraceMs' | 'now' | 'checkCwdOnIdleDefault' | 'reapIdleDefinitions' | 'reapIdleDefinitionsAfterMs' | 'maxAutoStartServices' | 'markSleepingSince'>
  /** Inject process resource sampling and time for deterministic tests. */
  processResourceOptions?: ProcessResourceCoordinatorOptions
  /** Override `~/.stacks/rpx`. Used by tests to avoid touching the real dir. */
  rpxDir?: string
  /** Override the registry directory. Defaults to `<rpxDir>/registry.d`. */
  registryDir?: string
  /** 项目配置只能交给此 CLI 子进程执行；库消费者须显式提供，不能猜应用入口。 */
  projectViewCommand?: readonly string[]
  /** HTTPS listen port. Defaults to 443. */
  httpsPort?: number
  /** HTTP redirect port. Defaults to 80. Pass 0 to skip the redirect server. */
  httpPort?: number
  /** Listener bind address. Defaults to `0.0.0.0`. */
  hostname?: string
  /**
   * Override the machine-level dashboard config (default `<rpxDir>/config.json`,
   * dashboard enabled). `false` disables every dashboard surface. Tests inject
   * high-port configs; embedders do not need to author a config file.
   */
  dashboard?: DashboardConfig
  /**
   * TLS bootstrap options forwarded to httpsConfig. `false` runs the daemon as
   * a plain-HTTP gateway: the proxy handler is served on `httpPort` and nothing
   * is bound on `httpsPort` (no redirect, no cert bootstrap, no on-demand
   * ACME). Not available with `workers > 1`.
   */
  https?: boolean | TlsOption
  /**
   * Production per-domain SNI certs (real PEMs on disk). When usable certs are
   * found, the listener serves them per SNI server name instead of the dev
   * self-signed shared cert.
   */
  productionCerts?: ProductionTlsConfig
  /**
   * On-demand TLS: lazily issue real certs for approved unknown hosts via ACME
   * http-01 (served from this daemon's `:80` listener). Opt-in via `enabled`.
   * Seeded with the `productionCerts`/`certsDir` certs already on disk.
   */
  onDemandTls?: OnDemandTlsConfig
  /**
   * LAN production mode: a local Root CA under `dir` signs one leaf for the
   * given hosts / IPs, served per SNI name and as the default TLS context.
   * See {@link LocalCaConfig}.
   */
  localCa?: LocalCaConfig
  /** Memory guard on the live SNI set; see `SharedProxyConfig.maxTlsContexts`. */
  maxTlsContexts?: number
  /** Enable persistent registry-owned process management. */
  onDemand?: boolean
  /**
   * Directory an external ACME client (e.g. a `tlsx acme:renew --webroot <dir>`
   * cron) drops http-01 challenge tokens into. When set, the `:80` listener
   * serves `/.well-known/acme-challenge/<token>` from `<webroot>/<token>` before
   * redirecting to HTTPS, so certs can be issued/renewed without freeing `:80`.
   * This is independent of `onDemandTls` (which uses an in-memory challenge
   * store) — both are checked, so webroot renewal works even when on-demand TLS
   * is disabled. Omit to disable webroot challenge serving.
   */
  acmeChallengeWebroot?: string
  /** PID-GC interval in ms. Defaults to 5000. */
  gcIntervalMs?: number
  /**
   * Run as a multi-core cluster: a coordinator owns the singletons (lock, certs,
   * DNS, hosts, :80 ACME/redirect) and spawns this many worker processes that
   * bind :443 with `reusePort` and serve traffic. Defaults to 1 (single process).
   * Also settable via `RPX_WORKERS`. On Linux the kernel load-balances accepted
   * connections across workers; on macOS `SO_REUSEPORT` doesn't, so it falls back
   * to effectively one active worker (still correct, just not parallel).
   */
  workers?: number
}

export interface DaemonHandle {
  /** Stop the daemon, drain in-flight, release the lock. */
  stop: () => Promise<void>
  /** Resolves when the daemon has fully shut down. */
  done: Promise<void>
  httpsPort: number
  httpPort: number
  pidPath: string
  /**
   * Pre-warm an on-demand cert for `host` (issue it now if approved & missing,
   * rebuilding the `:443` listener). Resolves `true` if a cert is available
   * afterwards. No-op resolving `false` when on-demand TLS isn't enabled. Lets a
   * tunnel server warm a subdomain's cert at registration time.
   */
  ensureCert: (host: string) => Promise<boolean>
  /**
   * Snapshot of the on-demand sites this daemon is supervising (empty when
   * on-demand sites are disabled, or for the cluster coordinator / workers).
   */
  listSites: () => SiteSnapshot[]
}

const DEFAULT_GC_INTERVAL_MS = 5000

export function getDaemonRpxDir(): string {
  return path.join(homedir(), '.stacks', 'rpx')
}

export function getDaemonPidPath(rpxDir: string = getDaemonRpxDir()): string {
  return path.join(rpxDir, 'daemon.pid')
}

/**
 * Read the PID stored in `daemon.pid`, or `null` if no file / unparseable.
 */
export async function readDaemonPid(rpxDir: string = getDaemonRpxDir()): Promise<number | null> {
  try {
    const raw = await fsp.readFile(getDaemonPidPath(rpxDir), 'utf8')
    const n = Number.parseInt(raw.trim(), 10)
    if (!Number.isFinite(n) || n <= 0)
      return null
    return n
  }
  catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT')
      return null
    throw err
  }
}

/**
 * True if `daemon.pid` points at a process that is still alive.
 */
export async function isDaemonRunning(rpxDir: string = getDaemonRpxDir()): Promise<boolean> {
  const pid = await readDaemonPid(rpxDir)
  return pid !== null && isPidAlive(pid)
}

/**
 * Acquire the daemon's single-instance lock by atomically creating
 * `daemon.pid`. If the file exists but holds a stale PID we take it over;
 * otherwise we throw.
 *
 * `O_CREAT | O_EXCL` (`'wx'`) guarantees only one process wins the create
 * race, so we don't need an external lock library.
 */
export async function acquireDaemonLock(rpxDir: string = getDaemonRpxDir()): Promise<string> {
  await fsp.mkdir(rpxDir, { recursive: true })
  const pidPath = getDaemonPidPath(rpxDir)

  while (true) {
    try {
      const fh = await fsp.open(pidPath, 'wx')
      try {
        await fh.write(`${process.pid}\n`)
      }
      finally {
        await fh.close()
      }
      await chownToInvokingUser(rpxDir)
      await chownToInvokingUser(pidPath)
      return pidPath
    }
    catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST')
        throw err
    }

    // File exists — figure out whether it's a real owner or a stale leftover.
    const existing = await readDaemonPid(rpxDir)
    if (existing !== null && isPidAlive(existing))
      throw new Error(`rpx daemon already running (pid=${existing})`)

    // Stale: remove and retry. The retry loses the race iff a different
    // process recreates the file in between, which we'll detect on the next
    // iteration.
    await fsp.unlink(pidPath).catch(() => {})
  }
}

export async function releaseDaemonLock(rpxDir: string = getDaemonRpxDir()): Promise<void> {
  await fsp.unlink(getDaemonPidPath(rpxDir)).catch(() => {})
}

/**
 * Upstream pools for registry-backed routes, keyed by entry id so pool state
 * (health, round-robin cursor, active-connection counts) survives across
 * `rebuild()` calls — the registry watcher rebuilds the whole routing table
 * from scratch on every add/remove/change, and recreating pools each time
 * would otherwise reset load-balancer state on unrelated registry churn.
 */
const registryUpstreamPools = new Map<string, UpstreamPool>()

/**
 * Drop cached pools for entries no longer present in the registry (and stop
 * their active-health-check timers) so a removed/renamed route's pool doesn't
 * leak forever.
 */
function pruneRegistryUpstreamPools(liveIds: Set<string>): void {
  for (const [id, pool] of registryUpstreamPools) {
    if (!liveIds.has(id)) {
      stopHealthChecks(pool)
      registryUpstreamPools.delete(id)
    }
  }
}

/**
 * Whether `pool`'s upstream URLs (in order) still match what `from` currently
 * resolves to. Order-sensitive because round-robin/weighted-round-robin
 * cursor state is positional.
 */
function poolMatchesFrom(pool: UpstreamPool, from: RegistryEntry['from']): boolean {
  const currentUrls = resolveUpstreamUrls(from ?? 'localhost:1')
  if (pool.upstreams.length !== currentUrls.length)
    return false
  return pool.upstreams.every((u, i) => u.url === currentUrls[i])
}

/**
 * Translate a registry entry into the routing shape consumed by the proxy
 * fetch handler. The entry's `from` is normalized to `host:port`, or (for a
 * multi-upstream `from`) load-balanced via a per-entry-id cached pool.
 *
 * Exported for tests, which exercise the entry-id-keyed pool cache/reconcile
 * logic directly rather than through a full daemon + live HTTP round trip.
 */
export function entryToRoute(entry: RegistryEntry, activity?: ProxyRoute['activity']): ProxyRoute {
  const cleanUrls = entry.cleanUrls ?? false
  const basePath = normalizePathPrefix(entry.path)
  const auth = resolveAuth(entry.auth)
  if (entry.redirect) {
    return { redirect: resolveRedirect(entry.redirect), basePath, auth, activity }
  }
  if (entry.static) {
    return {
      static: resolveStaticRoute(entry.static, cleanUrls),
      cleanUrls,
      imgx: resolveImgx(entry.imgx),
      scan: resolveScan(entry.scan),
      basePath,
      auth,
      activity,
    }
  }
  const from = entry.from ?? 'localhost:1'
  const primaryFrom = primaryUpstreamUrl(from)
  const fromUrl = new URL(primaryFrom.startsWith('http') ? primaryFrom : `http://${primaryFrom}`)

  const entryKey = entry.uid ?? entry.id
  if (!entryKey)
    throw new Error('registry route requires uid or id')
  let pool = registryUpstreamPools.get(entryKey)
  // A registry entry keeps its `id` across in-place edits (e.g. `from` gets
  // updated to add/remove/replace an upstream). A cached pool that no longer
  // matches the entry's current upstream list is stale — rebuild it rather
  // than silently keep routing to the old addresses.
  if (pool && !poolMatchesFrom(pool, from)) {
    stopHealthChecks(pool)
    pool = undefined
  }
  if (!pool) {
    pool = createUpstreamPool(from, entry.loadBalancer)
    startHealthChecks(pool)
    registryUpstreamPools.set(entryKey, pool)
  }

  return {
    sourceHost: fromUrl.host,
    upstreamPool: pool,
    cleanUrls,
    changeOrigin: entry.changeOrigin ?? false,
    imgx: resolveImgx(entry.imgx),
    scan: resolveScan(entry.scan),
    pathRewrites: entry.pathRewrites,
    basePath,
    auth,
    activity,
  }
}

/**
 * Bootstrap the daemon's TLS material. Reuses the persisted Root CA and any
 * existing trusted host cert; mints fresh ones if none exist.
 *
 * The host cert SAN list includes every hostname in the registry (e.g.
 * `postline.localhost`, `api.postline.localhost`). Chrome does not treat
 * `*.localhost` as matching `<app>.localhost`, so those names must be explicit.
 */
function pickPrimaryRegistryHost(hosts: string[]): string {
  const appHost = hosts.find(h => !/^api\./.test(h) && !/^docs\./.test(h) && !/^dashboard\./.test(h))
  return appHost ?? hosts[0] ?? 'rpx.localhost'
}

/**
 * Daemon TLS options may customize leaf paths and SANs, but the Root CA is a
 * daemon-wide trust boundary and must always remain under this daemon's rpxDir.
 */
export function mergeDaemonTlsOptions(base: TlsOption, override: TlsOption | undefined, rootCaDir: string): TlsOption & { rootCaDir: string } {
  return { ...base, ...override, rootCaDir }
}

async function bootstrapTls(opts: DaemonOptions, registryDir: string, rpxDir: string, extraHosts: string[] = [], force = false): Promise<SSLConfig> {
  const entries = await readAll(registryDir, opts.verbose)
  // `extraHosts` covers on-demand sites that are booting but haven't published a
  // registry route yet — so their "starting…" splash is served with a cert that
  // already names them (no browser warning before the app even loads).
  const registryHosts = [...new Set([...entries.map(e => e.to).filter((host): host is string => Boolean(host)), ...extraHosts])]
  const primary = pickPrimaryRegistryHost(registryHosts)
  const hostnames = [...new Set([primary, ...registryHosts, 'rpx.localhost'])]

  const rootCaDir = canonicalRpxCaDir(rpxDir)
  const proxyOpts = buildRegistryTlsProxyOptions(registryHosts, primary, opts.verbose, rootCaDir)
  if (typeof opts.https === 'object' && typeof proxyOpts.https === 'object')
    proxyOpts.https = mergeDaemonTlsOptions(proxyOpts.https, opts.https, rootCaDir)
  // The IPs the leaf must answer for (every local/LAN address), so
  // `https://<ip>:port` is trusted without per-IP config. Read back from the
  // resolved options in case an `opts.https` override changed them, and keep
  // only real IPs so a stray '' / non-IP override can't force endless regen.
  const wantIps = (typeof proxyOpts.https === 'object'
    && proxyOpts.https.altNameIPs?.filter((ip): ip is string => typeof ip === 'string' && isIP(ip) !== 0)) || []

  let sslConfig = await checkExistingCertificates(proxyOpts)
  // `force` regenerates even when the coverage check passes — needed for on-demand
  // hosts, because the dev cert's `*.localhost` wildcard makes the check think a
  // new `<app>.localhost` is already covered, yet Chrome rejects `*.localhost` and
  // demands an EXPLICIT per-host SAN. Forcing adds the host name literally.
  //
  // The IP check is separate: tlsx's hostname SAN matcher never matches an
  // iPAddress SAN, so a cert minted before this box grew a new NIC (or before
  // rpx started covering LAN IPs at all) would silently miss it. Re-mint so
  // `https://<new-ip>:port` is trusted too.
  const coversHosts = certIncludesSanHostnames(SHARED_DEV_HOST_CERT_PATH, hostnames)
  const coversIps = certIncludesSanIps(SHARED_DEV_HOST_CERT_PATH, wantIps)
  if (sslConfig && (force || !coversHosts || !coversIps)) {
    debugLog('daemon', `regenerating shared cert for host(s): ${hostnames.join(', ')}${coversIps ? '' : `; new IP SAN(s): ${wantIps.join(', ')}`}`, opts.verbose)
    clearSslConfigCache()
    sslConfig = null
  }

  if (!sslConfig) {
    debugLog('daemon', 'no usable cert on disk, generating one via tlsx', opts.verbose)
    await generateCertificate({ ...proxyOpts, forceRegenerate: true } as ProxyOptions & { forceRegenerate?: boolean })
    sslConfig = await checkExistingCertificates(proxyOpts)
  }
  if (!sslConfig)
    throw new Error('failed to bootstrap TLS for rpx daemon')
  return sslConfig
}

/**
 * Binding :443/:80 requires root. When the daemon is launched as a normal user
 * (the common case — `./buddy dev`), re-exec it through `sudo` so the elevated
 * copy can bind the privileged ports. HOME/PATH are forwarded explicitly (via
 * `env`) so the root daemon reads the *user's* `~/.stacks/rpx` state, certs and
 * registry instead of root's home. The password is fed on stdin only — never
 * placed in argv — so it can't leak via `ps`, and the root daemon doesn't need
 * it (it can already sudo).
 *
 * Returns a launcher handle: this unprivileged process has done its job once
 * the elevated daemon has written its pid, so `done` resolves immediately and
 * the launcher exits, leaving the root daemon running independently (its pid
 * file is how everyone else finds it).
 */
async function elevateDaemonToRoot(
  rpxDir: string,
  httpsPort: number,
  httpPort: number,
  verbose: boolean,
): Promise<DaemonHandle> {
  const sudoPassword = process.env.SUDO_PASSWORD
  const home = process.env.HOME ?? homedir()
  const inner = [process.execPath, ...process.argv.slice(1)]
  const forwardedEnv = [`HOME=${home}`, `PATH=${process.env.PATH ?? ''}`]
  if (verbose)
    forwardedEnv.push('RPX_VERBOSE=1')
  // Forward rpx/Stacks-rpx config env so on-demand-site overrides
  // (e.g. STACKS_RPX_SITE_ROOTS) survive the privileged re-exec — sudo otherwise
  // drops the environment. Passed as `env KEY=VAL` argv, so no shell-quoting risk.
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && key !== 'RPX_VERBOSE' && /^(?:RPX_|STACKS_RPX_)/.test(key))
      forwardedEnv.push(`${key}=${value}`)
  }

  // `sudo -S` reads the password from stdin; `-n` (no password) relies on a
  // cached credential. Either way we never block on an interactive prompt.
  const sudoArgs = sudoPassword
    ? ['-S', '-p', '', 'env', ...forwardedEnv, ...inner]
    : ['-n', 'env', ...forwardedEnv, ...inner]

  debugLog('daemon', `elevating daemon via sudo for privileged ports ${httpsPort}/${httpPort}`, verbose)
  const child = nodeSpawn('sudo', sudoArgs, { detached: true, stdio: ['pipe', 'ignore', 'ignore'] })

  let spawnError: Error | null = null
  let sudoExitCode: number | null = null
  child.once('error', (err) => { spawnError = err })
  child.once('exit', (code) => { sudoExitCode = code ?? 0 })

  if (sudoPassword && child.stdin) {
    child.stdin.write(`${sudoPassword}\n`)
    child.stdin.end()
  }
  child.unref()

  const pidPath = getDaemonPidPath(rpxDir)
  const deadline = Date.now() + 15000
  while (Date.now() < deadline) {
    if (spawnError)
      throw spawnError
    const pid = await readDaemonPid(rpxDir)
    if (pid !== null && isPidAlive(pid)) {
      if (verbose)
        log.success(`rpx daemon elevated to root (pid=${pid}, https on :${httpsPort})`)
      return {
        httpsPort,
        httpPort,
        pidPath,
        done: Promise.resolve(),
        stop: async () => {
          // The daemon is root-owned; a normal user can't signal it. `./buddy
          // dev` intentionally leaves the shared daemon running across sessions.
          try { process.kill(pid, 'SIGTERM') }
          catch { /* EPERM — root-owned shared daemon */ }
        },
        // On-demand issuance runs inside the elevated child's own runDaemon
        // handle; this caller-side stub can't reach it directly.
        ensureCert: () => Promise.resolve(false),
        // The supervisor lives in the elevated child too; not reachable here.
        listSites: () => [],
      }
    }
    // sudo exits fast when auth fails; while the daemon runs it stays alive.
    if (sudoExitCode !== null && sudoExitCode !== 0) {
      throw new Error(
        `rpx daemon could not elevate to bind :${httpsPort} (sudo exited ${sudoExitCode}). `
        + 'Set SUDO_PASSWORD in .env or run `sudo -v` first.',
      )
    }
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  throw new Error(`rpx daemon failed to elevate within 15000ms (rpxDir=${rpxDir})`)
}

/**
 * Start the daemon. Returns a handle that resolves `done` once the daemon has
 * cleanly shut down (signal received and listeners closed).
 *
 * The promise itself resolves as soon as the daemon is *ready* — i.e. both
 * listeners are bound and the initial routing table is populated. Use
 * `handle.done` for the lifetime promise.
 */
let crashGuardsInstalled = false

/**
 * A reverse proxy must outlive a single bad request. A stray uncaught exception
 * or unhandled rejection — a malformed upstream response, a registry-watcher
 * callback bug, a `void`-ed promise — would otherwise crash the whole daemon and
 * drop :443 for *every* host behind it. Log and keep serving; systemd still
 * restarts a genuinely fatal exit, but one bad request no longer takes the
 * gateway down. Idempotent so the worker/coordinator entry points can each call
 * it without stacking duplicate handlers.
 */
function installDaemonCrashGuards(): void {
  if (crashGuardsInstalled)
    return
  crashGuardsInstalled = true
  process.on('uncaughtException', (err) => {
    log.error(`rpx daemon: uncaught exception (continuing): ${(err as Error)?.stack ?? err}`)
  })
  process.on('unhandledRejection', (reason) => {
    log.error(`rpx daemon: unhandled rejection (continuing): ${reason}`)
  })
}

/**
 * The daemon's gate for reactive issuance from a plaintext hit: the same
 * {@link reactiveIssuanceAllowed} the gateway (`startProxies`) applies, so a
 * host covered by a loaded wildcard route certificate (deeper names included)
 * never spends the domain's Let's Encrypt quota, and an unrouted host is not
 * issued for. One difference: with on-demand sites an unrouted host may be a
 * site about to boot, so it stays eligible unless a wildcard route covers it.
 */
export function daemonReactiveIssuanceAllowed(
  hostname: string,
  routeHosts: Set<string>,
  hasServerName: (name: string) => boolean,
  onDemandSites = false,
): boolean {
  if (reactiveIssuanceAllowed(hostname, routeHosts, hasServerName))
    return true
  return onDemandSites && ![...routeHosts].some(pattern => matchesWildcard(hostname, pattern))
}

/**
 * The shared `:80` handler: serve ACME http-01 challenges, kick off on-demand
 * issuance for an approved-but-uncovered host, then 301 to HTTPS. The request
 * target is parsed defensively — scanners constantly send malformed/relative
 * targets, and a thrown `new URL` would reject the fetch handler and make Bun
 * drop the connection with no response. A bad target becomes a 400 instead.
 * `shouldEnsureCert` gates that issuance (see {@link daemonReactiveIssuanceAllowed}).
 */
export function handleHttpRedirect(
  req: Request,
  onDemand: OnDemandCertManager | null,
  acmeChallengeWebroot?: string,
  shouldEnsureCert?: (host: string) => boolean,
): Response {
  let u: URL
  try {
    u = new URL(req.url)
  }
  catch {
    return new Response('Bad Request', { status: 400 })
  }
  const host = (req.headers.get('host') ?? u.hostname).split(':')[0]

  if (u.pathname.startsWith('/.well-known/acme-challenge/')) {
    // On-demand TLS (rpx's own ACME client) keeps its tokens in memory.
    if (onDemand) {
      const keyAuth = onDemand.challengeStore.handlePath(u.pathname)
      if (keyAuth !== undefined)
        return new Response(keyAuth, { status: 200, headers: { 'content-type': 'text/plain' } })
    }
    // An external `tlsx acme:renew --webroot` drops tokens on disk. Serve those
    // too, independent of on-demand TLS, so webroot renewal works with no cert
    // manager running. Only redirect a challenge request once BOTH stores miss.
    if (acmeChallengeWebroot) {
      const keyAuth = readAcmeChallenge(acmeChallengeWebroot, u.pathname)
      if (keyAuth != null)
        return new Response(keyAuth, { status: 200, headers: { 'content-type': 'text/plain' } })
    }
    if (onDemand)
      return new Response('challenge not found', { status: 404 })
  }

  // First plaintext hit for an approved-but-uncovered host: kick off issuance so
  // the cert exists for the subsequent HTTPS request (don't block the redirect).
  if (onDemand && !onDemand.hasCert(host) && (!shouldEnsureCert || shouldEnsureCert(host)))
    onDemand.ensureCert(host).catch(() => {})

  return new Response(null, {
    status: 301,
    headers: { Location: `https://${host}${u.pathname}${u.search}` },
  })
}

// `opts` IS used throughout; pickier's no-unused-vars mis-fires on this fn after
// the on-demand serve refactor (its --fix would wrongly rename to `_opts`).
// eslint-disable-next-line pickier/no-unused-vars
export async function runDaemon(opts: DaemonOptions = {}): Promise<DaemonHandle> {
  const maxRequestBodySize = proxyMaxRequestBodySize()
  installDaemonCrashGuards()
  const verbose = opts.verbose ?? false
  const rpxDir = opts.rpxDir ?? getDaemonRpxDir()
  const registryDir = opts.registryDir ?? path.join(rpxDir, 'registry.d')
  const rootCaDir = canonicalRpxCaDir(rpxDir)
  // Every daemon process (solo, cluster coordinator — workers take the
  // RPX_DAEMON_WORKER early return and install their own) appends to
  // <rpxDir>/daemon.log. The tee keeps the original console, so a foreground
  // daemon mirrors every line to the terminal; a detached child's terminal is
  // /dev/null and the line lands in the file only.
  const daemonLogger = installDaemonFileLogger(rpxDir)
  // Machine-level config (<rpxDir>/config.json): shared ports, dashboard, and
  // optional convention discovery. Read it once; CLI flags/tests may still
  // override explicitly transient daemon properties.
  // Read once; explicit opts override the file (CLI flags/tests/embedders).
  const machineConfig = await loadMachineConfig(rpxDir)
  const discoveryConfig = opts.onDemand === false ? undefined : machineConfig.daemon.onDemand
  const onDemandEnabled = opts.onDemand === true || discoveryConfig !== undefined
  const httpsPort = opts.httpsPort ?? machineConfig.daemon.httpsPort
  const httpPort = opts.httpPort ?? machineConfig.daemon.httpPort
  // `https: false`: plain HTTP on `httpPort`, nothing on `httpsPort`.
  const plainHttp = opts.https === false
  // Whether a shared gateway listener is planned. In HTTPS mode this is the
  // shared :443 (0 disables it); in plain-HTTP mode the proxy handler itself
  // is the gateway, and port 0 means an ephemeral port (not "disabled").
  // Flipped to false if the bind itself fails below, so hostname routes never
  // pretend to be reachable.
  let sharedGatewayAvailable = plainHttp || httpsPort > 0
  const startedAt = Date.now()
  // `DaemonOptions.dashboard` overrides the file (tests/embedders); the
  // RPX_DISABLE_DASHBOARD=1 env is the operator/test kill switch.
  const dashboardConfig = opts.dashboard
  ?? (process.env.RPX_DISABLE_DASHBOARD === '1' ? false : machineConfig.dashboard)
  // Config validation before the lock, the ports, or any cert work.
  if (opts.localCa)
    resolveLocalCaConfig(opts.localCa, opts.onDemandTls)
  /*
   * Dual-stack by default.
   *
   * `0.0.0.0` is IPv4 only, so a site behind rpx was unreachable from an
   * IPv6-only client even on a box with a global v6 address — and the failure
   * is invisible from anywhere with working IPv4: the operator can open the
   * site, the visitor cannot. `::` accepts both families on Linux (v6only is
   * off by default), and `serveDualStack` falls back to `0.0.0.0` on a host
   * without IPv6 rather than refusing to start.
   *
   * An explicit `hostname` from the caller is left exactly as given: someone
   * who asked to bind one address meant it.
   */
  const hostname = opts.hostname ?? '::'
  const hostnameIsDefault = opts.hostname == null
  const gcIntervalMs = opts.gcIntervalMs ?? DEFAULT_GC_INTERVAL_MS

  // A spawned cluster worker (RPX_DAEMON_WORKER=1) serves :443 only and is
  // configured entirely via RPX_WORKER_* env (set by the coordinator). Handled
  // before the privileged-port check because a worker never self-elevates — it
  // inherits the coordinator's privileges and gets its port from env.
  if (process.env.RPX_DAEMON_WORKER === '1') {
    return runDaemonWorker({
      rpxDir: process.env.RPX_WORKER_RPXDIR ?? rpxDir,
      registryDir: process.env.RPX_WORKER_REGISTRYDIR ?? registryDir,
      httpsPort: Number.parseInt(process.env.RPX_WORKER_HTTPSPORT ?? '', 10) || httpsPort,
      hostname: process.env.RPX_WORKER_HOSTNAME ?? hostname,
      verbose: process.env.RPX_WORKER_VERBOSE === '1' || verbose,
    })
  }

  // Privileged ports need root. If we were launched unprivileged (the usual
  // `./buddy dev` case), re-exec through sudo and hand off to the elevated
  // copy — it becomes the real daemon. Tests inject high ports and so skip this.
  //
  // Elevation is best-effort: a missing SUDO_PASSWORD / expired sudo cache must
  // not abort startup. If it fails we keep running *this* unprivileged process
  // as the daemon with the shared gateway disabled — dedicated IP:port
  // listeners (the common dev flow) are unaffected.
  const needsPrivilegedPort = (!plainHttp && httpsPort > 0 && httpsPort < 1024) || (httpPort > 0 && httpPort < 1024)
  const alreadyRoot = opts.isRoot?.() ?? (typeof process.getuid === 'function' && process.getuid() === 0)
  if (process.platform !== 'win32' && needsPrivilegedPort && !alreadyRoot) {
    const elevate = opts.elevateToRoot ?? elevateDaemonToRoot
    try {
      return await elevate(rpxDir, httpsPort, httpPort, verbose)
    }
    catch (error) {
      sharedGatewayAvailable = false
      log.warn(`warning: could not elevate to bind privileged ports :${httpsPort}/:${httpPort} (${(error as Error).message}); shared gateway disabled, dedicated listeners are unaffected`)
    }
  }

  // Cluster coordinator: owns the singletons and spawns N workers that bind :443.
  const workers = Math.max(1, opts.workers ?? (Number.parseInt(process.env.RPX_WORKERS ?? '', 10) || 1))
  if (workers > 1) {
    if (plainHttp)
      throw new Error('rpx daemon: https: false is not supported with workers > 1 (the cluster shares the HTTPS port only); run a single process')
    if (onDemandEnabled)
      throw new Error('rpx daemon: on-demand process management requires workers=1')
    return runDaemonCoordinator(opts, { rpxDir, registryDir, httpsPort, httpPort, hostname, verbose, gcIntervalMs, workers })
  }

  const pidPath = await acquireDaemonLock(rpxDir)

  // Module-scoped state so the watcher and fetch handler share one routing view.
  // Routing table keyed by host pattern; each host owns an ordered list of
  // path-scoped routes. Lookup prefers an exact host match, then the
  // most-specific `*.suffix` wildcard (see `matchHostList`); within a host the
  // longest matching path prefix wins (see `matchHostRoute`).
  let routingTable: HostRoutes<ProxyRoute> = new Map()
  let supervisor: SiteSupervisor | null = null
  let stopped = false
  const daemonInstanceId = randomUUID()
  const live = new Map<ServiceUid, RegistryEntry>()
  const ephemeral = new Map<ServiceUid, RegistryEntry>()
  const detached = new Map<ServiceUid, number>()
  const blocked = new Set<ServiceUid>()
  const failedReplacements = new Map<ServiceUid, number>()
  let operations: Promise<unknown> = Promise.resolve()
  const lifecycleContext = new AsyncResource('rpx-daemon-lifecycle')
  function serialize<T>(operation: () => Promise<T>): Promise<T> {
    const next = lifecycleContext.runInAsyncScope(() => operations.then(operation))
    operations = next.catch(() => {})
    return next
  }
  const getRoute = (host: string, pathname: string): ProxyRoute | undefined =>
  matchHostRoute(routingTable, host, pathname)

  function rebuild(entries: RegistryEntry[]): void {
    if (!sharedGatewayAvailable) {
      // Hostname (`--to`) routes live on the shared HTTPS listener. With it
      // unavailable they can never be reached — warn naming the offenders so
      // an old CLI or a hand-authored registry file doesn't fail silently.
      const unreachable = entries
        .filter((e): e is RegistryEntry & { to: string } => isRoutableEntry(e) && typeof e.to === 'string' && e.to.length > 0)
        .map(e => e.to)
      if (unreachable.length > 0)
        log.warn(`warning: shared HTTPS gateway is disabled or failed to bind; hostname routes are unreachable: ${unreachable.join(', ')} (remove --to for IP:port access)`)
    }
    routingTable = buildHostRoutes(
      entries
      // When the shared gateway is down, never install half-reachable hostname
      // routes: every request would 502/503 against an absent listener.
        .filter((e): e is RegistryEntry & { to: string } => sharedGatewayAvailable && isRoutableEntry(e) && typeof e.to === 'string' && e.to.length > 0)
        .map(e => ({ host: e.to, path: e.path, route: entryToRoute(e, supervisor?.activityFor(e.uid!)) })),
    )
    pruneRegistryUpstreamPools(new Set(entries.map(e => e.uid!)))
    const hosts = Array.from(routingTable.keys())
    debugLog('daemon', `routing table now covers ${hosts.length} host(s): ${hosts.join(', ') || '<empty>'}`, verbose)
  }

  // Initial GC + load before binding so the very first request finds a route.
  await gcStaleEntries(registryDir, verbose).catch((err) => {
    debugLog('daemon', `initial gc failed: ${err}`, verbose)
  })
  // Reap rpx-owned /etc/hosts lines whose dev-session owner is gone; they
  // outrank DNS, so a leftover line hijacks the domain even after the
  // registry entry and resolver file are cleaned up.
  await removeStaleRpxHosts({ verbose }).catch((err) => {
    debugLog('daemon', `stale hosts GC on start failed: ${err}`, verbose)
  })
  let initialEntries = await readAll(registryDir, verbose)
  if (onDemandEnabled) {
    const startedAt = new Date().toISOString()
    for (const entry of initialEntries) {
      if (isManagedEntry(entry) && (entry.from !== undefined || entry.pid !== undefined))
        await updatePersistentRuntime(entry.uid!, entry.generation, { sleepingSinceAt: entry.sleepingSinceAt ?? startedAt }, { dir: registryDir, verbose })
      else if (isManagedEntry(entry) && entry.sleepingSinceAt === undefined)
        await updatePersistentRuntime(entry.uid!, entry.generation, { sleepingSinceAt: startedAt }, { dir: registryDir, verbose })
    }
    initialEntries = await readAll(registryDir, verbose)
  }
  rebuild(initialEntries)

  await reconcileStaleDevelopmentDns({ rpxDir, verbose }).catch((err) => {
    debugLog('daemon', `DNS reconcile on start failed: ${err}`, verbose)
  })
  await syncDevelopmentDnsFromRegistry(initialEntries, { rpxDir, verbose, enabled: sharedGatewayAvailable, ownerPid: process.pid }).catch((err) => {
    debugLog('daemon', `DNS setup on start failed: ${err}`, verbose)
  })

  // Production per-domain SNI: serve real PEM certs (e.g. Let's Encrypt) keyed
  // by server name on the one listener. Falls back to the dev shared cert when
  // no usable production certs are configured.
  let sniTls: Array<{ serverName: string, cert: string, key: string }> = []
  if (opts.productionCerts && !plainHttp) {
    sniTls = await buildSniTlsConfig(opts.productionCerts, verbose)
    if (verbose && sniTls.length > 0)
      log.info(`SNI: serving ${sniTls.length} real cert(s): ${sniTls.map(e => e.serverName).join(', ')}`)
  }
  // LAN production mode: the local-CA leaf goes first in the SNI set (so the
  // memory cap can never drop it) and doubles as the default context for
  // connections that send no SNI (an IP-literal URL).
  let defaultTls: DefaultTlsContext | null = null
  if (opts.localCa && !plainHttp) {
    const local = await ensureLocalCa(opts.localCa, { verbose, onDemandTls: opts.onDemandTls })
    const localHosts = new Set(local.entries.map(e => e.serverName))
    sniTls = [...local.entries, ...sniTls.filter(e => !localHosts.has(e.serverName))]
    defaultTls = local.defaultTls
    if (verbose)
      log.info(`Local CA: ${local.leafMinted ? `minted leaf (${local.renewalReason})` : 'reusing leaf'} for ${[...localHosts].join(', ')}; valid until ${local.notAfter.toISOString()}`)
  }
  // Real certs: a name none of them matches gets a neutral certificate, never
  // whichever tenant's certificate Bun would otherwise default to.
  if (!defaultTls && !plainHttp && (sniTls.length > 0 || opts.onDemandTls?.enabled))
    defaultTls = await fallbackTlsContext(verbose)

  // On-demand sites (opt-in): when a request finds no live route, resolve the
  // host to a project, boot its dev server, and hold the request behind a
  // "starting…" splash until the freshly-published route goes live.
  // Hosts whose on-demand site is booting (but hasn't published a route yet) —
  // included in the dev cert SAN so their splash has a valid certificate.
  const onDemandCertHosts = new Set<string>()
  const managedResolver = createManagedSiteResolver(initialEntries)
  for (const entry of initialEntries) live.set(entry.uid!, entry)
  const discoveryResolver = discoveryConfig
    ? createSiteResolver(discoveryConfig)
    : null
  const resolver = {
    resolve: (host: string) => managedResolver.resolve(host) ?? discoveryResolver?.resolve(host) ?? null,
    resolveId: (id: string) => managedResolver.resolveId?.(id) ?? discoveryResolver?.resolveId?.(id) ?? null,
    list: () => [...managedResolver.list!(), ...(discoveryResolver?.list?.() ?? [])],
  }
  // Declared before the supervisor is wired: its `onSiteActivating` hook reads
  // both, and a site can begin starting while this function is still awaiting
  // the TLS bootstrap far below. Reading a `let` declared after that await
  // throws a TDZ ReferenceError instead of skipping the pre-warm.
  let devSslConfig: SSLConfig | null = null
  let onDemand: OnDemandCertManager | null = null
  let onNoRoute: OnNoRoute | undefined
  if (onDemandEnabled) {
    supervisor = new SiteSupervisor({
      ...opts.supervisorOptions,
      checkCwdOnIdleDefault: opts.supervisorOptions?.checkCwdOnIdleDefault ?? machineConfig.daemon.checkCwdOnIdle,
      reapIdleDefinitions: opts.supervisorOptions?.reapIdleDefinitions ?? machineConfig.daemon.reapIdleDefinitions,
      reapIdleDefinitionsAfterMs: opts.supervisorOptions?.reapIdleDefinitionsAfterMs ?? machineConfig.daemon.reapIdleDefinitionsAfterMs,
      maxAutoStartServices: opts.supervisorOptions?.maxAutoStartServices ?? machineConfig.daemon.maxAutoStartServices,
      publishRuntime,
      clearRuntimeAndRoutes,
      // A pin is persisted by the supervisor; keep the daemon's in-memory live
      // entry / managed resolver in sync so a crash-wake or control start in the
      // same daemon still resolves the pin instead of an old record.
      onPersistentRuntimeUpdated: (record) => {
        const current = live.get(record.uid)
        if (!current)
          return
        live.set(record.uid, { ...current, ...record, source: current.source } as RegistryEntry)
        refreshRoutes()
      },
      closeListener: deleteEphemeral,
      resolver,
      registryDir,
      rpxDir,
      verbose,
      startupTimeoutMs: machineConfig.daemon.startupTimeoutMs,
      // The routing table is rebuilt in place on every registry change; the
      // closure reads the current value so "is this host live yet?" stays fresh.
      isHostRoutable: host => matchHostList(routingTable, host) !== undefined,
      // Cover a booting host in the dev cert before its route exists.
      onSiteActivating: host => { void ensureHostInDevCert(host) },
    })
    // Browser top-level navigations get the dashboard panel in boot mode
    // (live logs + auto-open when ready); non-HTML requests (fetch/XHR, the
    // app's own API calls) keep the plain 503/502 splash so they never
    // mistake the interstitial for a successful app response. When the
    // dashboard is disabled (`dashboard: false`) everyone gets the splash.
    const canRenderBootPanel = (req: Request, serviceType: 'web' | 'api' | undefined): boolean =>
    dashOpts !== null
      && serviceType !== 'api'
      && (req.headers.get('accept') ?? '').split(',').map(part => part.trim().split(';')[0]).includes('text/html')

    /** The boot panel for the URL the visitor originally asked for. */
    const bootPanel = (req: Request, host: string, splash: () => Response): Response => {
      const status = siteDtoForHost(host)
      // No registry entry and no supervised state — nothing to drive the panel
      // (its bootstrap requires a DTO); fall back to the plain splash.
      if (!status)
        return splash()
      let returnTo = '/'
      try {
        const u = new URL(req.url)
        returnTo = `${u.pathname}${u.search}` || '/'
      }
      catch { /* default */ }
      return renderDashboardHtml({
        scope: 'site',
        bootstrap: { status, returnTo, daemonVersion: version },
        sitePath: dashOpts?.sitePath ?? '/__rpx__',
        boot: true,
      })
    }

    onNoRoute = async (host, pathname, req) => {
      const site = resolver.resolve(host)
      if (site?.uid && blocked.has(site.uid)) {
        return canRenderBootPanel(req, site.serviceType)
          ? bootPanel(req, host, () => renderStartingPage({ host, sinceMs: 0, logTail: '' }))
          : renderStartingPage({ host, sinceMs: 0, logTail: '' })
      }
      const status = await serialize(() => supervisor!.onRequest(host, req))
      // Auto-start paused: the machine already runs the configured maximum of
      // services. Serve the panel (with its Start button) instead of booting.
      if (status.kind === 'sleeping') {
        const paused = () => renderAutoStartPausedPage({ host, limit: status.gate.limit, running: status.gate.running })
        if (site?.serviceType === 'api' && req.headers.get('upgrade')?.toLowerCase() !== 'websocket')
          return apiStartupFailure(req, `auto-start paused: ${status.gate.running}/${status.gate.limit} services are already running — start ${host} manually`)
        return canRenderBootPanel(req, site?.serviceType) ? bootPanel(req, host, paused) : paused()
      }
      if (site?.serviceType === 'api' && req.headers.get('upgrade')?.toLowerCase() !== 'websocket') {
        try {
          await supervisor!.waitForHostReady(host, req.signal)
          if (!getRoute(host, pathname))
            return apiStartupFailure(req, 'service became ready but no route is available for this request')
          return { retry: true }
        }
        catch (error) {
          if (req.signal.aborted)
            return undefined
          return apiStartupFailure(req, error)
        }
      }
      switch (status.kind) {
        case 'ready':
        return { retry: true }
        case 'starting':
        return canRenderBootPanel(req, site?.serviceType)
          ? bootPanel(req, host, () => renderStartingPage({ host: status.host, sinceMs: status.sinceMs, logTail: status.logTail }))
          : renderStartingPage({ host: status.host, sinceMs: status.sinceMs, logTail: status.logTail })
        case 'failed':
        return canRenderBootPanel(req, site?.serviceType)
          ? bootPanel(req, host, () => renderFailedPage({ host: status.host, error: status.error, logTail: status.logTail }))
          : renderFailedPage({ host: status.host, error: status.error, logTail: status.logTail })
        case 'unknown':
        default:
        return undefined
      }
    }
    if (verbose)
      log.info('rpx: on-demand sites enabled')
  }

  const fetchHandler = createProxyFetchHandler(getRoute, verbose, onNoRoute)
  const wsHandler = createProxyWebSocketHandler(verbose)
  const dedicatedListeners = new DedicatedListenerRegistry()
  const daemonListenPortStart = opts.listenPortStart ?? machineConfig.daemon.listenPortStart
  const dedicatedRoutes = new Map<string, ProxyRoute>()
  const dedicatedTls = new Map<string, { cert: string, key: string }>()
  const dedicatedTlsIps = new Set<string>()

  // ── dashboard ──────────────────────────────────────────────────────────
  const dashOpts: DashboardOptions | null = dashboardConfig === false ? null : dashboardConfig
  const processResources = createProcessResourceCoordinator(opts.processResourceOptions)
  let managementListener: ManagementListenerHandle | null = null

  function apiStartupFailure(req: Request, error: unknown): Response {
    const message = error instanceof Error ? error.message : String(error)
    const payload: { error: string, message: string, dashboardUrl?: string } = {
      error: 'service_startup_failed',
      message,
    }
    if (dashOpts) {
      const dashboardUrl = new URL(req.url)
      dashboardUrl.pathname = `${dashOpts.sitePath.replace(/\/$/, '')}/`
      dashboardUrl.search = ''
      dashboardUrl.hash = ''
      payload.dashboardUrl = dashboardUrl.href
      payload.message = `${message}. Inspect service status and logs at ${dashboardUrl.href}`
    }
    return new Response(JSON.stringify(payload), {
      status: 502,
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
      },
    })
  }

  function daemonResources(): Promise<ProcessTreeResourceDto> {
    return processResources.get(`daemon:${process.pid}`, process.pid)
  }

  function siteResources(uid: ServiceUid): Promise<ProcessTreeResourceDto> {
    const site = supervisor?.list().find(candidate => candidate.uid === uid)
    if (!site?.pid)
      throw new ProcessResourceError('target-unavailable', 'service has no live process')
    return processResources.get(`service:${uid}:${site.pid}`, site.pid)
  }

  function entriesForStatus(): RegistryEntry[] {
    return [...live.values(), ...ephemeral.values()]
  }

  function entryForHost(host: string): RegistryEntry | undefined {
    const normalized = host.toLowerCase().replace(/\.$/, '')
    return entriesForStatus().find(entry => entry.to?.toLowerCase().replace(/\.$/, '') === normalized)
  }

  function entryForUid(uid: ServiceUid): RegistryEntry | undefined {
    return live.get(uid) ?? ephemeral.get(uid)
  }

  function siteDtoBaseForEntry(entry: RegistryEntry): SiteStatusDto {
    const sites = supervisor?.list() ?? []
    const site = sites.find(item => item.uid === entry.uid)
    const activity = supervisor?.activitySnapshotFor(entry.uid!)
    const managed = entry.kind !== 'static'
    const state = site?.state ?? (managed ? 'sleeping' : 'active')
    const running = state === 'running' || state === 'starting'
    const publicUrl = publicUrlForEntry(entry)
    const localUrl = localUrlForEntry(entry)
    // A sleeping service under the auto-start cap: surface why the page did not
    // boot it, so the panel can ask for a manual Start instead.
    const wakeBlocked = state === 'sleeping' ? supervisor?.autoStartGate() : undefined
    return buildSiteStatus({
      entry,
      site: site
        ? { state: site.status, pid: site.pid, uptimeMs: site.uptimeMs, idleMs: site.idleMs, ports: site.ports, upstreams: supervisor?.upstreamsFor(entry.uid!), error: site.error }
        : undefined,
      activity,
      publicUrl,
      localUrl,
      ...(publicUrl ? { dashboardUrl: dashboardUrlForSite(publicUrl) } : {}),
      ...(wakeBlocked ? { wakeBlocked } : {}),
      capabilities: {
        start: managed && !running,
        restart: managed && running,
        stop: managed && running,
        logs: managed,
      },
    })
  }

  function dashboardUrlForSite(siteUrl: string): string | undefined {
    if (!dashOpts)
      return undefined
    try {
      const url = new URL(siteUrl)
      url.pathname = `${dashOpts.sitePath}/`
      url.search = ''
      url.hash = ''
      return url.toString()
    }
    catch {
      return undefined
    }
  }

  function relationshipTarget(entry: RegistryEntry, alias?: string): DashboardRelationshipTarget {
    const status = siteDtoBaseForEntry(entry)
    const dashboardUrl = status.publicUrl ? dashboardUrlForSite(status.publicUrl) : undefined
    const target: DashboardRelationshipTarget = {
      uid: status.uid,
      ...(status.id ? { id: status.id } : {}),
      host: status.host,
      state: status.state,
      ...(status.publicUrl ? { siteUrl: status.publicUrl } : {}),
      ...(dashboardUrl ? { dashboardUrl } : {}),
      ...(alias ? { alias } : {}),
      ...(status.cwd ? { cwd: status.cwd } : {}),
      ...(status.cwdKey !== undefined ? { cwdKey: status.cwdKey } : {}),
    }
    return target
  }

  function dependencyAlias(owner: RegistryEntry, targetUid: ServiceUid, entries: readonly RegistryEntry[]): string | undefined {
    const direct = owner.dependsOn?.find(edge => edge.uid === targetUid)
    if (direct?.alias)
      return direct.alias
    return owner.dependsOnSelector?.find(edge => edge.alias && resolveRawSelector(entries, edge.selector) === targetUid)?.alias
  }

  function unresolvedDependencies(owner: RegistryEntry, entries: readonly RegistryEntry[]): DashboardUnresolvedDependency[] {
    const unresolved: DashboardUnresolvedDependency[] = []
    for (const edge of owner.dependsOnSelector ?? []) {
      try {
        const resolution = resolveSelector(entries, parseDependencySelector(edge.selector))
        if (resolution.kind !== 'match') {
          unresolved.push({
            selector: edge.selector,
            ...(edge.alias ? { alias: edge.alias } : {}),
            state: resolution.kind === 'ambiguous' ? 'ambiguous' : 'missing',
          })
        }
      }
      catch {
        unresolved.push({
          selector: edge.selector,
          ...(edge.alias ? { alias: edge.alias } : {}),
          state: 'missing',
        })
      }
    }
    return unresolved
  }

  function relationshipsForEntry(owner: RegistryEntry, entries: readonly RegistryEntry[]): DashboardRelationshipsDto | undefined {
    const byUid = new Map(entries.filter((entry): entry is RegistryEntry & { uid: ServiceUid } => !!entry.uid).map(entry => [entry.uid, entry]))
    const dependencies = effectiveDependencyUids(owner, entries)
      .map(uid => byUid.get(uid))
      .filter((entry): entry is RegistryEntry & { uid: ServiceUid } => !!entry)
      .map(entry => relationshipTarget(entry, dependencyAlias(owner, entry.uid, entries)))
    const usedBy = entries
      .filter(entry => entry.uid && entry.uid !== owner.uid && effectiveDependencyUids(entry, entries).includes(owner.uid!))
      .map(entry => relationshipTarget(entry, dependencyAlias(entry, owner.uid!, entries)))
    const unresolved = unresolvedDependencies(owner, entries)
    return dependencies.length || usedBy.length || unresolved.length
      ? { dependencies, usedBy, unresolvedDependencies: unresolved }
      : undefined
  }

  function siteDtoForEntry(entry: RegistryEntry, entries = entriesForStatus()): SiteStatusDto {
    const dto = siteDtoBaseForEntry(entry)
    const relationships = relationshipsForEntry(entry, entries)
    if (relationships)
      dto.relationships = relationships
    const envResolved = envResolutionForEntry(entry, entries)
    if (envResolved)
      dto.envResolved = envResolved
    const candidates = dependencyCandidatesFor(entry, entries)
    if (candidates.length)
      dto.dependencyCandidates = candidates
    return dto
  }

  /**
   * Render the record's env templates against the live registry so the panel can
   * show which variables a binding actually injects, and which stay empty or
   * absent because no alias is bound.
   */
  function envResolutionForEntry(entry: RegistryEntry, entries: readonly RegistryEntry[]): DashboardEnvResolution | undefined {
    return projectDependencyEnv(entry, entries, entry.env)
  }

  /** Every other registered managed service, with a selector that names it. */
  function dependencyCandidatesFor(owner: RegistryEntry, entries: readonly RegistryEntry[]): DashboardDependencyCandidate[] {
    if (!isPersistentManagedEntry(owner))
      return []
    // One state lookup per entry, not one whole status DTO per candidate.
    const states = new Map(entries.map(entry => [entry.uid, stateForEntry(entry)]))
    return entries
      .filter((entry): entry is RegistryEntry & { uid: ServiceUid } =>
        !!entry.uid && entry.uid !== owner.uid && isPersistentManagedEntry(entry) && !!(entry.cwdKey || entry.id))
      .map((entry) => {
        const label = entry.id ?? entry.cwdKey ?? entry.uid.slice(0, 8)
        // Reuse the one selector serializer so the dashboard cannot drift from
        // the syntax the CLI accepts.
        const selector = entry.cwdKey && entry.cwd
          ? serializeSelector({ kind: 'cwd', value: entry.cwd, cwdKey: entry.cwdKey })
          : serializeSelector({ kind: 'id', value: entry.id! })
        return {
          uid: entry.uid,
          label,
          selector,
          ...(entry.cwd ? { cwd: entry.cwd } : {}),
          state: states.get(entry.uid)!,
        }
      })
      .sort((left, right) => left.label.localeCompare(right.label))
  }

  /** Just the public state of an entry, without building a whole status DTO. */
  function stateForEntry(entry: RegistryEntry): SiteStatusDto['state'] {
    const site = supervisor?.list().find(item => item.uid === entry.uid)
    return normalizeState(entry.kind, site?.status)
  }

  /**
   * A site the supervisor is booting but which has no registry entry yet
   * (on-demand discovery sites only publish their entry once ready). Synthesize
   * the dashboard DTO from the supervisor snapshot so `/__rpx__` and the boot
   * panel — status.json, log SSE, actions — work during the boot itself.
   */
  function siteDtoForSnapshot(snap: SiteSnapshot): SiteStatusDto {
    const entry: RegistryEntry = {
      uid: snap.uid,
      kind: 'managed',
      persistence: snap.persistence,
      ...(snap.id ? { id: snap.id } : {}),
      to: snap.host,
      ...(snap.dir ? { cwd: snap.dir } : {}),
      createdAt: '',
    }
    const running = snap.state === 'running' || snap.state === 'starting'
    const wakeBlocked = snap.state === 'sleeping' ? supervisor?.autoStartGate() : undefined
    const dto = buildSiteStatus({
      entry,
      site: {
        state: snap.status,
        pid: snap.pid,
        uptimeMs: snap.uptimeMs,
        idleMs: snap.idleMs,
        ports: snap.ports,
        upstreams: supervisor?.upstreamsFor(snap.uid),
        error: snap.error,
      },
      activity: supervisor?.activitySnapshotFor(snap.uid),
      publicUrl: `https://${snap.host}`,
      ...(wakeBlocked ? { wakeBlocked } : {}),
      capabilities: {
        start: !running,
        restart: running,
        stop: running,
        logs: true,
      },
    })
    // The synthetic entry carries no creation timestamp; don't surface "".
    delete dto.createdAt
    return dto
  }

  function supervisedSnapshotForHost(host: string): SiteSnapshot | undefined {
    const wanted = host.toLowerCase().replace(/\.$/, '')
    return supervisor?.list().find(item => item.host.toLowerCase().replace(/\.$/, '') === wanted)
  }

  /** Resolve a host's dashboard DTO from the registry, falling back to a booting supervised site. */
  function siteDtoForHost(host: string): SiteStatusDto | null {
    const entry = entryForHost(host)
    if (entry)
      return siteDtoForEntry(entry)
    const snap = supervisedSnapshotForHost(host)
    return snap ? siteDtoForSnapshot(snap) : null
  }

  function siteDtoForUid(uid: ServiceUid): SiteStatusDto | null {
    const entry = entryForUid(uid)
    if (entry)
      return siteDtoForEntry(entry)
    const snap = supervisor?.list().find(item => item.uid === uid)
    return snap ? siteDtoForSnapshot(snap) : null
  }

  function runDashboardAction(uid: ServiceUid, verb: ActionVerb, upstreamPort?: number | null): Promise<ActionResult> {
    // A Dashboard request is not a registry transaction, even when the listener
    // that serves it was created inside one.
    return runOutsideRegistryTransaction(() => runDashboardActionIn(uid, verb, upstreamPort))
  }

  async function runDashboardActionIn(uid: ServiceUid, verb: ActionVerb, upstreamPort?: number | null): Promise<ActionResult> {
    if (!supervisor)
      return { status: 503, error: 'daemon does not support service control; restart with --on-demand' }
    const entry = entryForUid(uid)
    if (entry && entry.kind !== 'managed')
      return { status: 400, error: 'static service has no managed process' }
    if (verb === 'pin-upstream') {
      try {
        await serialize(() => supervisor!.pinUpstream(uid, upstreamPort ?? null))
        return { ok: true }
      }
      catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        return { status: /unknown service uid/.test(message) ? 404 : 400, error: message }
      }
    }
    if (startingServices.has(uid) && verb !== 'stop')
      return { status: 409, error: 'service operation in progress' }
    try {
      if (verb === 'stop')
        await serialize(() => supervisor!.stopByUid(uid, { explicit: true }))
      else
        await serialize(() => verb === 'restart' ? supervisor!.restartByUid(uid) : supervisor!.startByUid(uid))
      return { ok: true }
    }
    catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      const status = /in progress/i.test(message) ? 409 : 500
      return { status, error: message }
    }
  }

  /**
   * Rebind one dependency alias from the dashboard.
   *
   * `selector` is a registry selector (`cwd:`/`id:`/`host:`/uid); an empty or
   * null selector removes the alias. The record is rewritten with a new
   * generation, so the registry watcher reinstalls it and restarts a running
   * service. `config:` imports stay a CLI concern: importing another project
   * file needs the batch planner, not a single-record edit.
   */
  function setDashboardDependency(
    uid: ServiceUid,
    input: DependencyBindingInput,
  ): Promise<{ ok: true, changed?: boolean } | { status: number, error: string }> {
    return runOutsideRegistryTransaction(() => setDashboardDependencyIn(uid, input))
  }

  async function setDashboardDependencyIn(
    uid: ServiceUid,
    input: DependencyBindingInput,
  ): Promise<{ ok: true, changed?: boolean } | { status: number, error: string }> {
    const alias = input.alias?.trim() ?? ''
    if (!isValidDependencyAlias(alias))
      return { status: 400, error: 'invalid dependency alias' }
    const selector = input.selector?.trim() ?? ''

    let parsed: ReturnType<typeof parseDependencyValue> | undefined
    if (selector !== '') {
      try {
        parsed = parseDependencyValue(`${alias}=${selector}`)
      }
      catch (error) {
        return { status: 400, error: (error as Error).message }
      }
      if (parsed.parsed.kind === 'config')
        return { status: 400, error: 'config: imports are registered with the CLI; bind a cwd:/id:/host: selector here' }
    }

    try {
      return await withRegistryTransaction({ dir: registryDir, verbose }, async (transaction) => {
        // Read the base edges from the record inside the transaction, never from
        // the daemon's cached entry: that copy can lag one registry event behind,
        // which would both miss an unchanged binding and undo a pending one.
        const record = transaction.records.find(item => item.uid === uid)
        if (!record)
          return { status: 404, error: 'unknown service' }
        if (!isPersistentManagedEntry(record))
          return { status: 400, error: 'only persistent managed services accept dependencies' }

        let dependsOn = (record.dependsOn ?? []).filter(edge => edge.alias !== alias)
        let dependsOnSelector = (record.dependsOnSelector ?? []).filter(edge => edge.alias !== alias)

        if (parsed) {
          try {
            const resolved = await resolveDependencyRefs(
              [parsed],
              transaction.records.filter(item => item.uid !== uid),
              { baseCwd: record.cwd ?? rpxDir },
            )
            dependsOn = [...dependsOn, ...resolved.dependsOn]
            dependsOnSelector = [...dependsOnSelector, ...resolved.dependsOnSelector]
          }
          catch (error) {
            return { status: 400, error: (error as Error).message }
          }
        }

        // Re-saving the same edges must not bump the generation: that would
        // reinstall the definition and restart a running service for nothing.
        if (sameDependencyEdges(record, { dependsOn, dependsOnSelector }))
          return { ok: true, changed: false }

        const prospective = { ...record, dependsOn, dependsOnSelector }
        // A cycle or an unusable edge is the caller's mistake, not a server
        // failure: validate here so the answer is 400 with the reason, instead
        // of a 500 from inside the transaction.
        try {
          validateDependencyEdges(transaction.records.map(item => item.uid === uid ? prospective : item))
        }
        catch (error) {
          return { status: 400, error: error instanceof Error ? error.message : String(error) }
        }

        await transaction.replace(uid, record.generation, prospective)
        return { ok: true, changed: true }
      })
    }
    catch (error) {
      return { status: 500, error: error instanceof Error ? error.message : String(error) }
    }
  }

  function siteLogPath(uid: ServiceUid): string | undefined {
    const entry = entryForUid(uid)
    if (entry)
      return entry.kind === 'managed' ? path.join(rpxDir, 'sites', `${uid}.log`) : undefined
    // Booting on-demand discovery site (no entry yet): its log still exists.
    return supervisor?.list().some(item => item.uid === uid)
      ? path.join(rpxDir, 'sites', `${uid}.log`)
      : undefined
  }

  // Read-only inspection works even on a daemon without `--on-demand` (static
  // routes only); actions simply fail when no supervisor exists.
  const dashboardMiddleware = dashOpts
    ? createDashboardSiteMiddleware({
    config: dashOpts,
    mode: 'daemon',
    resolveSite: (host) => siteDtoForHost(host),
    // Hostname routes are the only names this gateway answers a panel on; a
    // foreign Host would be a DNS-rebinding attempt.
    allowHost: host => isConsoleHostname(host) || entriesForStatus().some(entry => entry.to?.toLowerCase().replace(/\.$/, '') === host.replace(/\.$/, '')),
    managementUrl: () => managementListener?.urls[0],
    managementLocalUrl: () => managementListener?.urls.find(url => url.startsWith('http://localhost:')),
    daemonVersion: () => version,
    resources: siteResources,
    logPathFor: siteLogPath,
    action: runDashboardAction,
    setDependency: setDashboardDependency,
  })
    : null

  /** Wrap the proxy fetch with the reserved-prefix short-circuit. */
  async function dashboardOrProxy(req: Request, server: ProxyServerLike): Promise<Response | undefined> {
    try {
      const dash = dashboardMiddleware ? await dashboardMiddleware(req) : null
      if (dash)
        return dash
    }
    catch (error) {
      debugLog('dashboard', `site middleware error: ${(error as Error)?.message ?? error}`, verbose)
      return new Response(JSON.stringify({ error: 'dashboard error' }), { status: 500, headers: { 'content-type': 'application/json' } })
    }
    return fetchHandler(req, server)
  }
  // ── dashboard end ──────────────────────────────────────────────────────

  async function tlsForDedicated(target: ListenerTarget): Promise<Bun.TLSOptions | Bun.TLSOptions[]> {
    const address = target.resolvedAddress!
    let material = dedicatedTls.get(address)
    if (!material) {
      dedicatedTlsIps.add(address)
      const dir = path.join(rpxDir, 'dedicated-ca')
      // A listener answers on its own address *and* on the loopback alias, and
      // an IP-literal URL sends no SNI, so the default context has to match both
      // the `localhost` name and every loopback/LAN address of this box.
      const local = await ensureLocalCa({
        dir,
        rootCaDir,
        hosts: ['rpx.localhost', 'localhost'],
        ips: [...dedicatedTlsIps],
      }, { verbose })
      material = { cert: local.cert, key: local.key }
      dedicatedTls.set(address, material)
    }
    // `localhost` needs no SNI entry of its own: the alias speaks plain HTTP and
    // the default context already serves this leaf for any unmatched name.
    return buildListenerTls({
      sni: [{ serverName: 'rpx.localhost', cert: material.cert, key: material.key } satisfies SniTlsEntry],
      defaultTls: material,
    })
  }

  function refreshRoutes(): void {
    const entries = [...live.values(), ...ephemeral.values()]
    managedResolver.replace(entries.filter(entry => !detached.has(entry.uid!)))
    rebuild(entries.filter(entry => !blocked.has(entry.uid!) && !detached.has(entry.uid!)))
    dedicatedRoutes.clear()
    for (const entry of entries) {
      if (entry.listen && entry.from && !blocked.has(entry.uid!) && !detached.has(entry.uid!))
        dedicatedRoutes.set(entry.uid!, entryToRoute(entry, supervisor?.activityFor(entry.uid!)))
    }
  }

  async function snapshotClaims(): Promise<void> {
    await writeEphemeralClaims(rpxDir, {
      version: 1, daemonInstanceId, updatedAt: new Date().toISOString(),
      claims: dedicatedListeners.list().filter(item => ephemeral.has(item.uid)).map(({ uid, target }) => ({
        uid, protocol: target.protocol!, address: target.resolvedAddress!, port: target.resolvedPort!,
      })),
    })
  }

  async function deleteEphemeral(uid: ServiceUid): Promise<void> {
    if (stopped || !ephemeral.has(uid)) return
    await withRegistryTransaction({ dir: registryDir }, async () => {
      dedicatedListeners.close(uid)
      ephemeral.delete(uid)
      refreshRoutes()
      await snapshotClaims()
    })
  }

  async function clearRuntimeAndRoutes(site: ResolvedSite): Promise<void> {
    const uid = site.uid!
    if (site.source !== 'registry') {
      const entry = ephemeral.get(uid)
      if (entry) ephemeral.set(uid, { ...entry, from: undefined, pid: undefined })
      refreshRoutes()
      return
    }
    blocked.add(uid)
    const map = site.persistence === 'ephemeral' ? ephemeral : live
    const old = map.get(uid)
    if (old) map.set(uid, { ...old, from: undefined, pid: undefined })
    refreshRoutes()
    try {
      if (site.persistence !== 'ephemeral') {
        await withRegistryTransaction({ dir: registryDir }, async transaction => {
          const current = transaction.records.find(record => record.uid === uid)
          if (current?.kind === 'managed' && current.generation === site.generation)
            await transaction.updateRuntime(uid, current.generation, { listen: current.listen })
        })
      }
    }
    catch (error) {
      if (old) map.set(uid, old)
      blocked.delete(uid)
      refreshRoutes()
      throw error
    }
    blocked.delete(uid)
  }

  async function publishRuntime(site: ResolvedSite, runtime: { pid: number | undefined, ports: Record<string, number> }): Promise<void> {
    const uid = site.uid!
    if (site.source !== 'registry') {
      const defaultRoute = site.routes.find(route => normalizePathPrefix(route.path) === '/') ?? site.routes[0]
      const port = defaultRoute && runtime.ports[defaultRoute.portEnv]
      const pathRewrites: PathRewrite[] = []
      for (const route of site.routes) {
        if (route === defaultRoute) continue
        const routePort = runtime.ports[route.portEnv]
        if (routePort === undefined) continue
        pathRewrites.push({
          from: normalizePathPrefix(route.path),
          to: `127.0.0.1:${routePort}`,
          stripPrefix: route.stripPrefix ?? false,
        })
      }
      const entry: RegistryEntry = {
        uid, kind: 'managed', persistence: 'ephemeral', id: site.id, to: site.host, cwd: site.dir,
        command: Array.isArray(site.command) ? site.command : ['sh', '-c', site.command],
        env: site.env, routes: site.routes, selfRegisters: site.selfRegisters,
        idleTimeoutMs: site.idleTimeoutMs, checkCwdOnIdle: site.checkCwdOnIdle,
        upstreamPort: site.upstreamPort, listen: site.listen, generation: site.generation ?? 1,
        createdAt: new Date().toISOString(), pid: runtime.pid, from: port ? `127.0.0.1:${port}` : undefined,
        pathRewrites: pathRewrites.length > 0 ? pathRewrites : undefined,
      }
      ephemeral.set(uid, entry)
      refreshRoutes()
      return
    }
    const map = site.persistence === 'ephemeral' ? ephemeral : live
    const entry = map.get(uid)
    if (stopped || blocked.has(uid) || !entry || entry.generation !== site.generation) return
    const defaultRoute = site.routes.find(route => normalizePathPrefix(route.path) === '/') ?? site.routes[0]
    const port = defaultRoute && runtime.ports[defaultRoute.portEnv]
    const from = port ? `127.0.0.1:${port}` : undefined
    const persisted = site.persistence !== 'ephemeral'
      ? await updatePersistentRuntime(uid, entry.generation!, { from, pid: runtime.pid, listen: entry.listen, sleepingSinceAt: undefined }, { dir: registryDir })
      : undefined
    const pathRewrites = [...(persisted?.pathRewrites ?? [])]
    for (const route of site.routes) {
      const from = normalizePathPrefix(route.path)
      if (route !== defaultRoute && !pathRewrites.some(rewrite => rewrite.from === from))
        pathRewrites.push({ from, to: `127.0.0.1:${runtime.ports[route.portEnv]}`, stripPrefix: route.stripPrefix ?? false })
    }
    const next = { ...entry, pid: runtime.pid, from, pathRewrites }
    if (stopped || blocked.has(uid) || map.get(uid) !== entry) return
    map.set(uid, next)
    refreshRoutes()
  }

  async function bindDedicated(uid: ServiceUid, target: ListenerTarget): Promise<DedicatedListenerHandle> {
    const localFetch = createProxyFetchHandler(() => dedicatedRoutes.get(uid), verbose, async (_host, _pathname, req) => {
      if (stopped || blocked.has(uid) || detached.has(uid)) return undefined
      const acceptsHtml = (req.headers.get('accept') ?? '').split(',').map(part => part.trim().split(';')[0]).includes('text/html')
      const isApiService = entryForUid(uid)?.serviceType === 'api'
      // Implicit wake: honor the machine's auto-start cap. Past it the site
      // stays asleep and the panel asks for a manual Start instead.
      const wake = await serialize(() => supervisor!.startByUidIfAllowed(uid))
      if ('gate' in wake) {
        const { limit, running } = wake.gate
        if (isApiService && req.headers.get('upgrade')?.toLowerCase() !== 'websocket')
          return apiStartupFailure(req, `auto-start paused: ${running}/${limit} services are already running — start ${uid} manually`)
        if (acceptsHtml && dashOpts) {
          const dto = siteDtoForUid(uid)
          if (dto) {
            let returnTo = '/'
            try {
              const u = new URL(req.url)
              returnTo = `${u.pathname}${u.search}` || '/'
            }
            catch { /* default */ }
            return renderDashboardHtml({
              scope: 'site',
              bootstrap: { status: dto, returnTo, daemonVersion: version },
              sitePath: dashOpts.sitePath,
              boot: true,
            })
          }
        }
        return renderAutoStartPausedPage({ host: uid, limit, running })
      }
      const status = wake.snapshot
      if (status.state === 'running') return { retry: true }
      if (isApiService && req.headers.get('upgrade')?.toLowerCase() !== 'websocket') {
        try {
          await supervisor!.waitForUidReady(uid, req.signal)
          if (!dedicatedRoutes.get(uid))
            return apiStartupFailure(req, 'service became ready but no route is available for this request')
          return { retry: true }
        }
        catch (error) {
          if (req.signal.aborted)
            return undefined
          return apiStartupFailure(req, error)
        }
      }
      if (acceptsHtml && dashOpts && !isApiService) {
        const dto = siteDtoForUid(uid)
        if (dto) {
          let returnTo = '/'
          try {
            const u = new URL(req.url)
            returnTo = `${u.pathname}${u.search}` || '/'
          }
          catch { /* default */ }
          return renderDashboardHtml({
            scope: 'site',
            bootstrap: { status: dto, returnTo, daemonVersion: version },
            sitePath: dashOpts.sitePath,
            boot: true,
          })
        }
      }
      if (status.state === 'failed') return renderFailedPage({ host: uid, error: status.error ?? 'failed', logTail: '' })
      return renderStartingPage({ host: uid, sinceMs: 0, logTail: '' })
    })
    // A dedicated listener serves exactly one service, so its reserved
    // /__rpx__ prefix shows that service's own panel (the IP:port equivalent
    // of the per-host dashboard), falling through to the proxy otherwise.
    const dedicatedDashboard = dashOpts
      ? createDashboardSiteMiddleware({
      config: dashOpts,
      mode: 'daemon',
      resolveSite: () => siteDtoForUid(uid),
      // This listener answers on its own address and the loopback alias only.
      allowHost: host => isConsoleHostname(host)
        || host === target.resolvedAddress?.toLowerCase()
        || host === target.localAddress?.toLowerCase(),
      managementUrl: () => managementListener?.urls[0],
      managementLocalUrl: () => managementListener?.urls.find(url => url.startsWith('http://localhost:')),
      daemonVersion: () => version,
      resources: siteResources,
      logPathFor: siteLogPath,
      action: runDashboardAction,
      setDependency: setDashboardDependency,
    })      : null
    const fetchHandler = async (req: Request, bunServer: unknown): Promise<Response | undefined> => {
      if (dedicatedDashboard) {
        try {
          const dash = await dedicatedDashboard(req)
          if (dash)
            return dash
        }
        catch (error) {
          debugLog('dashboard', `site middleware error: ${(error as Error)?.message ?? error}`, verbose)
          return new Response(JSON.stringify({ error: 'dashboard error' }), { status: 500, headers: { 'content-type': 'application/json' } })
        }
      }
      return localFetch(req, bunServer as ProxyServerLike)
    }
    if (opts.listenerFactory) return opts.listenerFactory(uid, target, fetchHandler)
    const tls = target.protocol === 'https' ? await tlsForDedicated(target) : undefined
    const options = {
      port: target.resolvedPort!,
      maxRequestBodySize,
      idleTimeout: proxyIdleTimeout(),
      fetch: (req: Request, bunServer: unknown) => fetchHandler(req, bunServer),
      websocket: createProxyWebSocketHandler(verbose),
    }
    // The configured address is the contract; the loopback alias is the
    // convenience that makes `http://localhost:<port>` reach the same service on
    // the same port. The alias speaks plain HTTP on purpose: `localhost` needs
    // no certificate and no TLS, and OAuth redirect URIs insist on `http` there.
    // Bind it second and best-effort — another process may already own the
    // loopback port (a dev server on 127.0.0.1:5173 is the common case), and
    // that must not take the listener's own address down.
    const servers: Array<ReturnType<typeof Bun.serve>> = [Bun.serve({ ...options, tls, hostname: target.resolvedAddress })]
    let localAddress: string | undefined
    for (const hostname of loopbackAliasesFor(target.resolvedAddress, target.port)) {
      try {
        servers.push(Bun.serve({ ...options, hostname }))
        localAddress = hostname
      }
      catch (error) {
        const code = (error as NodeJS.ErrnoException)?.code
        // Only an occupied (or unassignable) loopback address is survivable;
        // anything else is a real resource problem and must surface.
        if (code !== 'EADDRINUSE' && code !== 'EADDRNOTAVAIL') {
          for (const server of servers) server.stop(false)
          throw error
        }
        log.warn(`warning: ${hostname}:${target.resolvedPort} is unavailable (${code}); ${entryForUid(uid)?.id ?? uid} serves ${target.resolvedAddress}:${target.resolvedPort} only`)
      }
    }
    // Record what actually bound: the published localhost URL is derived from
    // this, so a squatter on the loopback port cannot make rpx advertise a
    // link that points at some other process.
    if (localAddress)
      target.localAddress = localAddress
    else
      delete target.localAddress
    return { target, close: () => { for (const server of servers) server.stop(false) } }
  }

  async function installDefinition(entry: RegistryEntry, restartRunning = true): Promise<void> {
    const uid = entry.uid!
    const old = live.get(uid)
    const changed = old && old.generation !== entry.generation
    const wasRunning = supervisor?.list().some(site => site.uid === uid && (site.state === 'running' || site.state === 'starting'))
    const prepared = await withRegistryTransaction({ dir: registryDir }, async transaction => {
      const current = transaction.records.find(record => record.uid === uid)
      if (!current || current.generation !== entry.generation) throw new Error('stale service generation')
      const replacement = await dedicatedListeners.prepare(uid, entry, target => bindDedicated(uid, target), { ...opts.listenerTargetDeps, listenPortStart: opts.listenerTargetDeps?.listenPortStart ?? daemonListenPortStart }).catch(async error => {
        if (current.pendingReplacement) {
          const previous = current.pendingReplacement.previous
          const adoptRuntime = old?.generation === previous.generation && wasRunning
          const snapshot = adoptRuntime ? previous : {
            ...previous,
            pid: undefined,
            ...(previous.kind === 'managed' ? { from: undefined } : {}),
            listen: old?.generation === previous.generation && dedicatedListeners.get(uid)
              ? dedicatedListeners.get(uid)!.target
              : previous.listen ? { ...previous.listen, resolvedAddress: undefined, resolvedPort: undefined } : previous.listen,
          }
          await transaction.restore(uid, current.generation, snapshot)
          failedReplacements.set(uid, current.generation)
          const restored = transaction.records.find(record => record.uid === uid)!
          if (old?.generation === previous.generation) {
            supervisor?.adoptGeneration(uid, previous.generation, restored.generation)
            live.set(uid, { ...old, ...restored } as RegistryEntry)
            refreshRoutes()
          }
        }
        throw Object.assign(new Error(error instanceof Error ? error.message : String(error)), { code: 'listener-preparation-failed' })
      })
      try {
        if (replacement.target) {
          await transaction.updateRuntime(uid, current.generation, { from: current.from, pid: current.pid, listen: replacement.target })
          entry = { ...entry, listen: replacement.target }
        }
        return replacement
      }
      catch (error) { await replacement.rollback(); throw error }
    })
    try {
      if (changed) await supervisor?.detachByUid(uid, old.generation!)
    }
    catch (error) { await prepared.rollback(); throw error }
    const commit = () => {
      live.set(uid, entry)
      detached.delete(uid)
      if (entry.generation !== (failedReplacements.get(uid) ?? -2) + 1) failedReplacements.delete(uid)
      prepared.commit()
      refreshRoutes()
    }
    if (entry.pendingReplacement) {
      await withRegistryTransaction({ dir: registryDir }, async transaction => {
        if (transaction.records.find(record => record.uid === uid)?.generation !== entry.generation) {
          await prepared.rollback()
          throw new Error('stale service generation')
        }
        commit()
        await transaction.commitReplacement(uid, entry.generation!)
      })
    }
    else commit()
    if (restartRunning && !entry.pendingReplacement && changed && wasRunning && entry.kind === 'managed') await supervisor?.startByUid(uid)
  }

  async function promoteDanglingSelectors(entries: RegistryEntry[]): Promise<void> {
    const promotions = promoteDependencySelectors(entries)
    if (promotions.length === 0)
      return
    await withRegistryTransaction({ dir: registryDir, verbose }, async (transaction) => {
      for (const promotion of promotions) {
        const current = transaction.records.find(record => record.uid === promotion.uid)
        if (!current)
          continue
        await transaction.promoteDependencies?.(promotion.uid, {
          dependsOn: promotion.dependsOn,
          ...(promotion.dependsOnSelector.length ? { dependsOnSelector: promotion.dependsOnSelector } : {}),
        })
        if (verbose)
          debugLog('daemon', `promoted dependency selectors for ${promotion.uid.slice(0, 8)}`, verbose)
      }
    }).catch((error) => {
      debugLog('daemon', `dependency promotion failed: ${(error as Error)?.message ?? error}`, verbose)
    })
  }

  async function reconcileDedicatedListeners(entries: RegistryEntry[]): Promise<void> {
    for (const entry of entries) {
      if (detached.get(entry.uid!) === entry.generation && !entry.pendingReplacement) continue
      const old = live.get(entry.uid!)
      if (!entry.pendingReplacement && old?.generation === entry.generation && (!entry.listen || dedicatedListeners.get(entry.uid!))) {
        if (entry.kind === 'static') live.set(entry.uid!, entry)
        continue
      }
      try { await installDefinition(entry) }
      catch (error) {
        const restored = await readEntry(entry.uid!, registryDir, verbose)
        if (!entry.pendingReplacement || (error as { code?: string }).code !== 'listener-preparation-failed'
          || !restored || restored.generation !== entry.generation! + 1 || restored.pendingReplacement) throw error
        await installDefinition(restored)
      }
    }
    for (const [uid, entry] of live) {
      if (entries.some(candidate => candidate.uid === uid)) continue
      await supervisor?.detachByUid(uid, entry.generation!)
      dedicatedListeners.close(uid)
      live.delete(uid)
      detached.delete(uid)
      failedReplacements.delete(uid)
    }
    refreshRoutes()
  }

  if (onDemandEnabled) {
    try {
      await reconcileDedicatedListeners(initialEntries)
    }
    catch (error) {
      dedicatedListeners.closeAll()
      await releaseDaemonLock(rpxDir)
      throw error
    }
  }

  // Bootstrap the dev shared cert once when there's no real SNI set, so a single
  // SNI listener with on-demand can still answer hosts that aren't covered yet.
  // Skipped in plain-HTTP mode and when the shared HTTPS listener is disabled —
  // dedicated listeners mint their own certs on demand.
  if (!plainHttp && sharedGatewayAvailable && sniTls.length === 0)
    devSslConfig = await bootstrapTls(opts, registryDir, rpxDir)

  // On-demand TLS manager (opt-in). Holds the live SNI set; lazily issues real
  // certs for approved unknown hosts via ACME http-01 served from our :80
  // listener (Bun can't issue at handshake time — see on-demand.ts header).
  const onDemandCfg = opts.onDemandTls
  onDemand = onDemandCfg?.enabled && !plainHttp && sharedGatewayAvailable
    ? new OnDemandCertManager({
    config: onDemandCfg,
    certsDir: onDemandCfg.certsDir ?? opts.productionCerts?.certsDir ?? path.join(rpxDir, 'on-demand-certs'),
    initial: sniTls,
    verbose,
    // A supervised production process restarts after the PEM is safely on
    // disk. Local foreground use keeps the sub-second in-process rebind.
    onCertAdded: (entries) => {
      if (resolveCertificateReloadStrategy() === 'restart') {
        debugLog('on-demand', 'certificate installed; restarting supervised gateway to reload TLS', verbose)
        setTimeout(() => process.kill(process.pid, 'SIGTERM'), 10).unref()
      }
      else {
        void rebuildTls(entries)
      }
    },
  })
    : null

  /** Build the TLS option for Bun.serve from the current SNI set (or dev cert). */
  function tlsFor(entries: Array<{ serverName: string, cert: string, key: string }>): Bun.TLSOptions | Bun.TLSOptions[] {
    if (entries.length > 0)
      return buildListenerTls({ sni: entries, defaultTls, maxTlsContexts: opts.maxTlsContexts, verbose })
    // No real certs: fall back to the dev self-signed shared cert.
    return withLowMemoryTls({
      key: devSslConfig!.key,
      cert: devSslConfig!.cert,
      ca: devSslConfig!.ca,
      requestCert: false,
      rejectUnauthorized: false,
    })
  }

  /**
   * Bind, falling back to IPv4 when the host has no IPv6.
   *
   * Only when the address was our own dual-stack default; an operator's
   * explicit choice is never second-guessed.
   */
  function serveDualStack(options: Parameters<typeof Bun.serve>[0]): ReturnType<typeof Bun.serve> {
    try {
      return Bun.serve(options)
    }
    catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      const unsupported = /EAFNOSUPPORT|EADDRNOTAVAIL|address family/i.test(message)

      if (!hostnameIsDefault || (options as { hostname?: string }).hostname !== '::' || !unsupported)
        throw error

      debugLog('daemon', `no IPv6 on this host (${message}); binding 0.0.0.0`, opts.verbose)
      return Bun.serve({ ...options, hostname: '0.0.0.0' } as Parameters<typeof Bun.serve>[0])
    }
  }

  /** (Re)create the :443 listener. Factored so on-demand can rebuild it. */
  function serveHttps(entries: Array<{ serverName: string, cert: string, key: string }>): ReturnType<typeof Bun.serve> {
    return serveDualStack({
      maxRequestBodySize,
      port: httpsPort,
      hostname,
      // Opt-in (RPX_REUSE_PORT): multi-instance :443 sharing on Linux. Off by
      // default — see shouldReusePort(). rpx never spawns its own cluster.
      reusePort: shouldReusePort(),
      idleTimeout: proxyIdleTimeout(),
      tls: tlsFor(entries),
      fetch(req: Request, server: unknown) {
        return dashboardOrProxy(req, server as ProxyServerLike)
      },
      websocket: wsHandler,
      error(err: Error) {
        debugLog('daemon', `https server error: ${err}`, verbose)
        return new Response(`Server Error: ${err.message}`, { status: 500 })
      },
    })
  }

  const registryHostsForTls = (entries: RegistryEntry[]) =>
  [...new Set(entries.map(e => e.to).filter((host): host is string => Boolean(host)))]

  const devTlsEntries = (entries: RegistryEntry[]) => {
    if (!devSslConfig)
      return sniTls
    return devSslToSniEntries([...registryHostsForTls(entries), ...onDemandCertHosts, 'rpx.localhost'], devSslConfig)
  }

  let httpsServer: ReturnType<typeof Bun.serve> | null = null
  if (!plainHttp && sharedGatewayAvailable) {
    try {
      httpsServer = serveHttps(
        onDemand
          ? onDemand.sniEntries()
          : (sniTls.length > 0 ? sniTls : devTlsEntries(initialEntries)),
      )
    }
    catch (error) {
      // A busy/unavailable shared port must not kill the whole daemon:
      // dedicated listeners (IP:port) keep working. Hostname (--to) routes are
      // simply unreachable until the daemon is restarted with a free port.
      sharedGatewayAvailable = false
      log.warn(`warning: could not bind shared HTTPS on :${httpsPort} (${(error as Error).message}); hostname routes are disabled, dedicated listeners are unaffected`)
    }
  }

  /**
   * Bun has no working SNICallback and `server.reload({ tls })` does not update
   * certs at runtime (verified Bun 1.3.14/1.4.0). So to serve a freshly-issued
   * cert we tear the old listener down and re-bind with the augmented SNI set.
   * The rebind is sub-second; if the OS hasn't freed the port yet we retry on a
   * short async backoff. In-flight requests on the old listener drain
   * (`stop(false)`). Only ever invoked from the (async) issuance callback.
   */
  // Single-flight rebuild state. Concurrent on-demand issuances must never run
  // two `stop(false)`/`serveHttps()` swaps at once (they'd race the `httpsServer`
  // reference and could leave :443 unbound or serving a stale SNI set). Instead
  // we record the newest desired set and let one in-flight rebuild converge to it.
  let rebuildLatest: Array<{ serverName: string, cert: string, key: string }> | null = null
  let rebuilding = false

  async function rebuildTls(entries: Array<{ serverName: string, cert: string, key: string }>): Promise<void> {
    if (stopped || plainHttp)
      return
    rebuildLatest = entries // newest desired SNI set
    if (rebuilding)
      return // an in-flight rebuild will pick up `rebuildLatest` and converge
    rebuilding = true
    try {
      while (!stopped && rebuildLatest) {
        const target = rebuildLatest
        rebuildLatest = null
        debugLog('daemon', `rebuilding :443 with ${target.length} SNI cert(s)`, verbose)
        httpsServer?.stop(false)
        let lastErr: unknown
        let rebound = false
        // A slow OS port release must not permanently unbind :443. Retry with
        // growing backoff for ~30s (25,50,100,200,400,then 500ms) instead of the
        // old 20×25ms (=0.5s), which gave up while the old socket was still held.
        const REBIND_MAX_ATTEMPTS = 60
        const REBIND_BACKOFF_CAP_MS = 500
        for (let attempt = 0; !stopped && !rebound; attempt++) {
          try {
            httpsServer = serveHttps(target)
            rebound = true
            break
          }
          catch (err) {
            // EADDRINUSE while the old socket releases — back off and retry.
            lastErr = err
            if (attempt >= REBIND_MAX_ATTEMPTS)
              break
            await new Promise(resolve => setTimeout(resolve, Math.min(25 * 2 ** Math.min(attempt, 4), REBIND_BACKOFF_CAP_MS)))
          }
        }
        if (!rebound)
          log.error(`rpx: CRITICAL — could not rebind :443 after ${REBIND_MAX_ATTEMPTS} attempts issuing cert; HTTPS unbound until the next cert event or a gateway restart: ${(lastErr as Error)?.message}`)
        // Loop: if a newer rebuild was requested mid-rebind, apply it next.
      }
    }
    finally {
      rebuilding = false
    }
  }

  const shouldEnsureCert = (host: string): boolean => {
    const site = supervisor ? resolver.resolve(host) : null
    const bootable = !!site && (!site.uid || (!blocked.has(site.uid) && !detached.has(site.uid)))
    return daemonReactiveIssuanceAllowed(host, new Set(routingTable.keys()), name => !!onDemand?.hasServerName(name), bootable)
  }
  let httpServer: ReturnType<typeof Bun.serve> | null = null
  if (plainHttp) {
    // Plain-HTTP gateway: the proxy handler itself answers on `httpPort` (0 =
    // an ephemeral port, reported through the handle). No redirect, no :443.
    try {
      httpServer = serveDualStack({
        port: httpPort,
        hostname,
        reusePort: shouldReusePort(),
        maxRequestBodySize,
        idleTimeout: proxyIdleTimeout(),
        fetch(req: Request, server: unknown) {
          return dashboardOrProxy(req, server as ProxyServerLike)
        },
        websocket: wsHandler,
        error(err: Error) {
          debugLog('daemon', `http server error: ${err}`, verbose)
          return new Response(`Server Error: ${err.message}`, { status: 500 })
        },
      })
    }
    catch (error) {
      // A busy shared port must not kill the whole daemon; dedicated
      // listeners (IP:port) keep working.
      sharedGatewayAvailable = false
      log.warn(`warning: could not bind shared HTTP on :${httpPort} (${(error as Error).message}); hostname routes are disabled, dedicated listeners are unaffected`)
    }
  }
  else if (httpPort > 0) {
    try {
      httpServer = serveDualStack({
        port: httpPort,
        hostname,
        fetch(req: Request) {
          return handleHttpRedirect(req, onDemand, opts.acmeChallengeWebroot, shouldEnsureCert)
        },
        error() {
          return new Response('Bad Request', { status: 400 })
        },
      })
    }
    catch (error) {
      // Most commonly another web server (e.g. system nginx) already owns :80.
      // HTTPS direct access and dedicated listeners are unaffected — only the
      // http→https redirect and ACME http-01 on this port are unavailable.
      log.warn(`warning: could not bind shared HTTP on :${httpPort} (${(error as Error).message}); HTTP redirect and ACME http-01 are disabled, HTTPS and dedicated listeners are unaffected`)
    }
  }

  if (verbose) {
    if (plainHttp && httpServer)
      log.success(`rpx daemon listening on http://${hostname}:${httpServer.port} (https disabled)`)
    else if (sharedGatewayAvailable && httpsServer)
      log.success(`rpx daemon listening on https://${hostname}:${httpsServer.port}${httpServer ? ` (http→https on :${httpServer.port})` : ''}`)
    else
      log.success(`rpx daemon running with dedicated listeners only (shared 80/443 gateway disabled)`)
    log.info(`pid file: ${pidPath}`)
    log.info(`registry: ${registryDir}`)
  }

  function globalStatus(): GlobalStatusDto {
    const entries = entriesForStatus()
    const services = entries.map(entry => siteDtoForEntry(entry, entries))
    const sharedPorts = [httpsServer?.port, httpServer?.port].filter((port): port is number => typeof port === 'number')
    return buildGlobalStatus({
      services,
      listeners: dedicatedListeners.list(),
      sharedPorts,
      daemon: {
        instanceId: daemonInstanceId,
        version,
        pid: process.pid,
        hostname: hostname,
        uptimeMs: Date.now() - startedAt,
        rpxDir,
      },
      dashboard: {
        sitePath: dashOpts!.sitePath,
        management: managementListener ? { urls: managementListener.urls } : null,
        ca: { url: '/ca.crt' },
        tailLines: dashOpts!.tailLines,
      },
    })
  }

  // Bind the independent HTTPS management console. Failure here must never
  // take down proxying: log it, retry once after a short delay, then give up.
  async function startDashboardConsole(): Promise<void> {
    if (!dashOpts || dashOpts.management === false || dashOpts.management.enabled === false)
      return
    const ips = new Set<string>(['127.0.0.1', '::1'])
    for (const values of Object.values(networkInterfaces())) {
      for (const value of values ?? []) {
        if (value.family === 'IPv4' && !value.internal)
          ips.add(value.address)
      }
    }
    const local = await ensureLocalCa(
      { dir: path.join(rpxDir, 'dashboard-ca'), rootCaDir, hosts: ['localhost', 'rpx-dashboard.localhost'], ips: [...ips] },
      { verbose },
    )
    const projectPath = PROJECT_VIEW_PATH
    const executor = opts.projectViewCommand?.length && onDemandEnabled
      ? createProjectExecutor({ command: opts.projectViewCommand, rpxDir, registryDir })
      : undefined
    const projectView = executor ? createProjectViewHandler({
      rpxDir,
      path: projectPath,
      openPath: PROJECT_OPEN_PATH,
      panelPath: `${dashOpts.sitePath}/`,
      modelDeps: {
        loadConfig: executor.loadConfig,
        resolveConfig: executor.resolveConfig,
        run: executor.run,
        live: async () => globalStatus(),
        canonicalDirectory: directory => fsp.realpath(directory),
      },
    }) : undefined
    // 跳转入口只登记、不启动；启动仍由服务地址上的隐式唤醒负责。
    const projectOpen = executor
      ? createProjectOpenHandler({ executor, registryDir, path: PROJECT_OPEN_PATH })
      : undefined
    managementListener = await startManagementListener({
      ...(projectView ? { projectView } : {}),
      ...(projectOpen ? { projectOpen } : {}),
      config: dashOpts,
      tls: { cert: local.cert, key: local.key },
      globalStatus: async () => globalStatus(),
      siteStatus: async (uid) => siteDtoForUid(uid),
      setDependency: setDashboardDependency,
      globalResources: daemonResources,
      siteResources,
      logPathFor: siteLogPath,
      action: runDashboardAction,
      caCertPem: local.caCert,
    })
    const publication = {
      version: 1,
      updatedAt: new Date().toISOString(),
      daemonInstanceId,
      sitePath: dashOpts.sitePath,
      ...(projectView ? { projectViews: { schemaVersion: 2, path: projectPath } } : {}),
      ...(projectOpen ? { projectOpen: { schemaVersion: 1, path: PROJECT_OPEN_PATH } } : {}),
      management: {
        // Mixed by design: the published address keeps TLS, loopback is plain HTTP.
        protocol: managementListener.urls[0]?.startsWith('http://') ? 'http' as const : 'https' as const,
        host: managementListener.hostname,
        port: managementListener.actualPort,
        urls: managementListener.urls,
      },
      ca: { url: '/ca.crt' },
    }
    await fsp.writeFile(path.join(rpxDir, 'dashboard.json'), `${JSON.stringify(publication, null, 2)}\n`, 'utf8')
    if (verbose)
      log.success(`rpx dashboard console: ${managementListener.urls.join(', ')}`)
  }

  startDashboardConsole().catch((error) => {
    debugLog('dashboard', `management listener failed (retrying once): ${(error as Error)?.message ?? error}`, verbose)
    setTimeout(() => {
      // Release any partially bound listener before retrying.
      managementListener?.stop()
      managementListener = null
      startDashboardConsole().catch((retryError) => {
        log.error(`rpx dashboard console unavailable; proxying continues: ${(retryError as Error)?.message ?? retryError}`)
      })
    }, 500)
  })

  async function syncDevTlsWithRegistry(entries: RegistryEntry[]): Promise<void> {
    if (stopped || sniTls.length > 0 || onDemand || !devSslConfig)
      return
    try {
      const refreshed = await bootstrapTls(opts, registryDir, rpxDir, [...onDemandCertHosts])
      devSslConfig = refreshed
      await rebuildTls(devTlsEntries(entries))
    }
    catch (err) {
      debugLog('daemon', `TLS sync on registry change failed: ${err}`, verbose)
    }
  }

  /**
   * Ensure the dev cert names `host` now — called when an on-demand site begins
   * booting, so its "starting…" splash is served with a valid certificate before
   * the site has published any route. No-op in real-SNI / on-demand-TLS modes, or
   * when the host is already covered.
   */
  async function ensureHostInDevCert(host: string): Promise<void> {
    if (stopped || sniTls.length > 0 || onDemand || !devSslConfig || !host)
      return
    if (onDemandCertHosts.has(host))
      return
    onDemandCertHosts.add(host)
    try {
      // Force regeneration so the host gets an EXPLICIT SAN (the cert's
      // `*.localhost` wildcard would otherwise satisfy the coverage check while
      // Chrome still rejects it).
      devSslConfig = await bootstrapTls(opts, registryDir, rpxDir, [...onDemandCertHosts], true)
      const entries = await readAll(registryDir, verbose)
      await rebuildTls(devTlsEntries(entries))
    }
    catch (err) {
      debugLog('daemon', `dev cert refresh for ${host} failed: ${err}`, verbose)
    }
  }

  const watcher = watchRegistry(
    async () => {
      await serialize(async () => {
        if (stopped) return
        const entries = await readAll(registryDir, verbose)
        await promoteDanglingSelectors(entries)
        if (supervisor) await reconcileDedicatedListeners(entries)
        else rebuild(entries)
        void syncDevTlsWithRegistry(entries)
        void syncDevelopmentDnsFromRegistry(entries, { rpxDir, verbose, enabled: sharedGatewayAvailable, ownerPid: process.pid }).catch(err => {
          debugLog('daemon', `DNS sync on registry change failed: ${err}`, verbose)
        })
      })
    },
    { dir: registryDir, verbose },
  )

  const controlDir = path.join(rpxDir, 'control.d')
  if (onDemandEnabled) {
    const gatewayServer = plainHttp ? httpServer : httpsServer
    await recoverControlRequestsForOtherDaemonInstances(controlDir, daemonInstanceId)
    await withRegistryTransaction({ dir: registryDir }, async () => {
      await snapshotClaims()
      await writeDaemonState({ rpxDir, instanceId: daemonInstanceId, pid: process.pid, version, ...(localBuildId ? { buildId: localBuildId } : {}), onDemand: true, sharedPorts: [httpsServer?.port, httpServer?.port].filter((port): port is number => typeof port === 'number'), sharedGatewayPort: gatewayServer && typeof gatewayServer.port === 'number' ? gatewayServer.port : null, startupTimeoutMs: machineConfig.daemon.startupTimeoutMs, listenPortStart: daemonListenPortStart })
    })
  }

  const pendingCompletions = new Map<string, Promise<void>>()
  const startingServices = new Set<ServiceUid>()
  const rejectControl = async (request: Parameters<typeof applyControlRequest>[0]['request'], error: unknown) => {
    await applyControlRequest({ controlDir, request, daemonInstanceId,
    reject: { code: (error as { code?: string })?.code ?? 'service-operation-failed', message: error instanceof Error ? error.message : String(error) },
  }).catch(err => debugLog('daemon', `cannot write control rejection: ${err}`, verbose))
}
let controlBusy = false
const controlInterval = onDemandEnabled ? setInterval(() => {
  if (controlBusy || !supervisor)
    return
  controlBusy = true
  void (async () => {
    for (const request of await listControlRequests(controlDir)) {
      if (pendingCompletions.has(request.requestId)) continue
      // Instance isolation is the protocol gate: never dispatch a stale request,
      // including requests whose action is not implemented by this daemon.
      if (request.daemonInstanceId !== daemonInstanceId) {
        await applyControlRequest({ controlDir, request, daemonInstanceId })
        continue
      }
      // A hostname request is rejected immediately when no shared gateway is
      // bound; the rest of this action assumes an identity-free IP:port shape.
      if (request.action === 'create-ephemeral' && request.definition.to && !sharedGatewayAvailable) {
        try {
          await applyControlRequest({ controlDir, request, daemonInstanceId,
          reject: { code: 'shared-gateway-unavailable', message: 'shared HTTPS gateway is disabled or failed to bind; hostname (--to) routes are unavailable — omit "to" for IP:port access' } })
        }
        catch (error) { await rejectControl(request, error) }
        continue
      }
      try {
        if (request.action === 'process-resources') {
          const completion = (request.target.kind === 'daemon'
            ? daemonResources()
            : siteResources(request.target.uid))
            .then(async (resource) => { await applyControlRequest({ controlDir, request, daemonInstanceId, resource }) })
            .catch(error => rejectControl(request, error))
            .finally(() => { pendingCompletions.delete(request.requestId) })
          pendingCompletions.set(request.requestId, completion)
          continue
        }
        let acknowledgeReady: (() => Promise<void>) | undefined
        let startingUid: ServiceUid | undefined
        await serialize(async () => {
          if (stopped) throw new Error('daemon is shutting down')
          if (request.action === 'status') {
            const sites = supervisor!.list()
            const services = [...live.values(), ...ephemeral.values()].map(entry => {
              const { source: _source, pendingReplacement: _pending, pinnedUpstreamPort: _pinned, ...record } = entry
              return { ...record, state: sites.find(site => site.uid === entry.uid)?.state ?? (entry.kind === 'static' ? 'active' : 'sleeping') } as ServiceView
            })
            const sharedPorts = [httpsServer?.port, httpServer?.port].filter((port): port is number => typeof port === 'number')
            await applyControlRequest({ controlDir, request, daemonInstanceId, status: { sites, listeners: dedicatedListeners.list(), services, sharedPorts } })
            return
          }
          const execution = await claimControlRequestExecution(controlDir, request)
          if (execution.kind === 'completed') {
            await removeControlRequest(controlDir, request.requestId)
            return
          }
          if (execution.kind === 'existing') {
            await completeControlRequestExecution({ controlDir, request, daemonInstanceId,
            reject: { code: 'control-request-recovery-required', message: 'claimed request cannot be safely replayed' },
          })
          return
        }
        if (request.action === 'create-ephemeral') {
          const uid = generateServiceUid()
          let entry = { ...request.definition, uid, kind: 'managed', persistence: 'ephemeral', generation: 1, createdAt: new Date().toISOString() } as RegistryEntry
          await withRegistryTransaction({ dir: registryDir }, async transaction => {
            const prepared = await dedicatedListeners.prepare(uid, entry, async target => {
              const claims = [...transaction.records.flatMap(record => record.pendingReplacement ? [record, record.pendingReplacement.previous] : [record]), ...ephemeral.values()]
              if (claims.some(record => record.listen && (record.listen.resolvedAddress ?? record.listen.address) === target.resolvedAddress
                && (record.listen.resolvedPort ?? record.listen.port) === target.resolvedPort)) throw new Error('listener claim conflict')
              return bindDedicated(uid, target)
            }, {
              ...opts.listenerTargetDeps,
              listenPortStart: request.definition.listenPortStart ?? opts.listenerTargetDeps?.listenPortStart ?? daemonListenPortStart,
              pickPort: async (preferred, address) => {
                const claims = [...transaction.records.flatMap(record => record.pendingReplacement ? [record, record.pendingReplacement.previous] : [record]), ...ephemeral.values()]
                const pick = opts.listenerTargetDeps?.pickPort ?? findAvailablePort
                let port = await pick(preferred, address ?? '127.0.0.1')
                while (claims.some(record => record.listen && (record.listen.resolvedAddress ?? record.listen.address) === address
                  && (record.listen.resolvedPort ?? record.listen.port) === port)) {
                  if (port >= 65535) throw new Error('no unclaimed listener port available')
                  port = await pick(port + 1, address ?? '127.0.0.1')
                }
                return port
              },
            })
            entry = { ...entry, listen: prepared.target }
            ephemeral.set(uid, entry)
            prepared.commit()
            try { await snapshotClaims() }
            catch (error) { ephemeral.delete(uid); dedicatedListeners.close(uid); throw error }
            refreshRoutes()
          })
          await supervisor!.startByUid(uid)
          startingUid = uid
          startingServices.add(uid)
          acknowledgeReady = async () => {
            const site = await supervisor!.waitUntilRunning(uid)
            const service = { ...entry, state: site.state, publicUrl: publicUrlForEntry(entry) } as ServiceView
            await applyControlRequest({ controlDir, request, daemonInstanceId, service })
          }
          return
        }
        const entry = ephemeral.get(request.uid) ?? await readEntry(request.uid, registryDir, verbose)
        if (!entry || entry.generation !== request.generation) {
          if (failedReplacements.get(request.uid) === request.generation && ['start', 'restart', 'reconcile'].includes(request.action))
            throw Object.assign(new Error('listener replacement was rolled back'), { code: 'listener-preparation-failed' })
          await applyControlRequest({ controlDir, request, daemonInstanceId,
          reject: { code: 'stale-service-generation', message: 'control request does not match the persisted generation' },
        })
        return
      }
      if (startingServices.has(request.uid) && request.action !== 'stop' && request.action !== 'detach')
        throw Object.assign(new Error('service startup is already in progress'), { code: 'service-operation-in-progress' })
      if (request.action !== 'detach' && request.action !== 'reconcile' && entry.kind !== 'managed') throw new Error('static service has no managed process')
      if (entry.persistence !== 'ephemeral' && (live.get(entry.uid!)?.generation !== entry.generation || detached.has(entry.uid!)))
        await installDefinition(entry, false)
      const uid = request.uid
      if (request.action === 'reconcile') {
        await applyControlRequest({ controlDir, request, daemonInstanceId })
        return
      }
      if (request.action === 'detach') {
        await supervisor!.detachByUid(uid, request.generation)
        detached.set(uid, request.generation)
        dedicatedListeners.close(uid)
        refreshRoutes()
      }
      else if (request.action === 'stop') {
        await supervisor!.stopByUid(uid, { explicit: true })
        await deleteEphemeral(uid)
      }
      else {
        const status = request.action === 'restart' ? await supervisor!.restartByUid(uid) : await supervisor!.startByUid(uid)
        startingUid = uid
        startingServices.add(uid)
        acknowledgeReady = async () => {
          await supervisor!.waitUntilRunning(status.uid)
          await applyControlRequest({ controlDir, request, daemonInstanceId })
        }
        return
      }
      await applyControlRequest({ controlDir, request, daemonInstanceId })
    })
    if (acknowledgeReady) {
      const completion = acknowledgeReady().catch(error => rejectControl(request, error)).finally(() => {
        pendingCompletions.delete(request.requestId)
        startingServices.delete(startingUid!)
      })
      pendingCompletions.set(request.requestId, completion)
    }
  }
  catch (error) {
    await rejectControl(request, error)
  }
}
})().catch(err => debugLog('daemon', `control request failed: ${err}`, verbose)).finally(() => { controlBusy = false })
}, 50) : null
controlInterval?.unref?.()

const gcInterval = setInterval(() => {
  gcStaleEntries(registryDir, verbose)
    .then((removed) => {
    if (removed > 0)
      debugLog('daemon', `gc reaped ${removed} stale entries`, verbose)
  })
    .catch((err) => {
    debugLog('daemon', `periodic gc failed: ${err}`, verbose)
  })
  removeStaleRpxHosts({ verbose })
    .then((removed) => {
    if (removed.length > 0)
      debugLog('daemon', `gc reaped stale hosts entries: ${removed.join(', ')}`, verbose)
  })
    .catch((err) => {
    debugLog('daemon', `periodic hosts gc failed: ${err}`, verbose)
  })
}, gcIntervalMs)
// Don't keep the event loop alive just for GC.
if (typeof gcInterval.unref === 'function')
  gcInterval.unref()

let resolveDone!: () => void
const done = new Promise<void>((r) => { resolveDone = r })

async function stop(): Promise<void> {
  if (stopped)
    return done
  stopped = true
  clearInterval(gcInterval)
  if (controlInterval)
    clearInterval(controlInterval)
  watcher.close()
  await operations
  const failures: unknown[] = []
  const cleanup = async (operation: () => unknown) => {
    try { await operation() }
    catch (error) { failures.push(error) }
  }
  await cleanup(() => managementListener?.stop())
  await cleanup(() => fsp.rm(path.join(rpxDir, 'dashboard.json'), { force: true }))
  await cleanup(() => supervisor?.stopAll())
  await Promise.all(pendingCompletions.values())
  for (const uid of dedicatedListeners.ids()) await cleanup(() => dedicatedListeners.close(uid))
  await cleanup(() => httpsServer?.stop(false))
  await cleanup(() => httpServer?.stop(false))
  await tearDownDevelopmentDns({ rpxDir, verbose }).catch((err) => {
    debugLog('daemon', `DNS teardown failed: ${err}`, verbose)
  })
  pruneRegistryUpstreamPools(new Set())
  await cleanup(() => removeEphemeralClaims(rpxDir, daemonInstanceId))
  ephemeral.clear()
  await cleanup(() => removeDaemonState(rpxDir))
  await cleanup(() => releaseDaemonLock(rpxDir))
  process.removeListener('SIGINT', onSignal)
  process.removeListener('SIGTERM', onSignal)
  if (verbose)
    log.info('rpx daemon stopped')
  daemonLogger.stop()
  resolveDone()
  if (failures.length) throw new AggregateError(failures, `daemon shutdown failed: ${failures.map(String).join('; ')}`)
  return done
}

const onSignal = (sig: NodeJS.Signals) => {
  debugLog('daemon', `received ${sig}, shutting down`, verbose)
  stop().catch(() => {})
}
process.once('SIGINT', onSignal)
process.once('SIGTERM', onSignal)

return {
  stop,
  done,
  httpsPort: httpsServer && typeof httpsServer.port === 'number' ? httpsServer.port : (plainHttp ? 0 : httpsPort),
  httpPort: httpServer && typeof httpServer.port === 'number' ? httpServer.port : httpPort,
  pidPath,
  ensureCert: (host: string) => (onDemand ? onDemand.ensureCert(host) : Promise.resolve(false)),
  listSites: () => supervisor?.list() ?? [],
}
}

// ───────────────────────── cluster: coordinator + workers ─────────────────────

interface WorkerCtx {
  rpxDir: string
  registryDir: string
  httpsPort: number
  hostname: string
  verbose: boolean
}

interface CoordinatorCtx extends WorkerCtx {
  httpPort: number
  gcIntervalMs: number
  workers: number
}

type SniEntry = { serverName: string, cert: string, key: string }
interface ClusterSni {
  sni: SniEntry[]
  dev: { key: string, cert: string, ca?: string } | null
  /** Default (no-SNI) context, e.g. the local-CA leaf. Absent in older files. */
  defaultTls?: DefaultTlsContext | null
  /** Named-context ceiling, including aliases added by workers. Absent in older files. */
  maxTlsContexts?: number
}

/** Path of the file the coordinator publishes the live SNI set to for workers. */
function clusterSniPath(rpxDir: string): string {
  return path.join(rpxDir, 'cluster-sni.json')
}

/** Atomically publish the current cert material so a worker never reads a partial file. */
async function writeClusterSni(rpxDir: string, sni: SniEntry[], dev: ClusterSni['dev'], defaultTls: DefaultTlsContext | null = null, maxTlsContexts?: number): Promise<void> {
  const target = clusterSniPath(rpxDir)
  const tmp = `${target}.${process.pid}.tmp`
  await fsp.writeFile(tmp, JSON.stringify({ sni, dev, defaultTls, maxTlsContexts } satisfies ClusterSni), 'utf8')
  await fsp.rename(tmp, target)
}

async function readClusterSni(rpxDir: string): Promise<ClusterSni> {
  try {
    return JSON.parse(await fsp.readFile(clusterSniPath(rpxDir), 'utf8')) as ClusterSni
  }
  catch {
    return { sni: [], dev: null }
  }
}

/** Build the Bun.serve `tls` option from a published SNI set (or the dev fallback). */
function clusterTlsFor(cfg: ClusterSni): Bun.TLSOptions | Bun.TLSOptions[] | undefined {
  // The coordinator caps real entries; workers must apply the same ceiling
  // when appending aliases, including after a SIGHUP certificate reload.
  if (cfg.sni.length > 0)
    return buildListenerTls({ sni: cfg.sni, defaultTls: cfg.defaultTls ?? null, maxTlsContexts: cfg.maxTlsContexts })
  if (cfg.dev)
    return withLowMemoryTls({ key: cfg.dev.key, cert: cfg.dev.cert, ca: cfg.dev.ca, requestCert: false, rejectUnauthorized: false })
  return undefined // no certs published yet; handshakes fail until the first SIGHUP reload
}

/**
 * Command used to re-exec this process as a cluster worker. `RPX_WORKER_BIN`
 * overrides the script path — needed when `argv[1]` isn't the rpx entrypoint
 * (e.g. under a test runner, or an unusual deployment layout).
 */
function workerSpawnCommand(): string[] {
  const exec = process.execPath
  const binOverride = process.env.RPX_WORKER_BIN
  // Workers are spawned by the coordinator: they must serve in-process
  // (RPX_DAEMON_WORKER=1 drives the worker early-return), never detach.
  if (binOverride)
    return [exec, binOverride, 'daemon:start', '--foreground']
  const interpName = path.basename(exec).toLowerCase()
  const isInterpreter = interpName === 'bun' || interpName === 'node' || interpName.startsWith('bun-')
  if (isInterpreter && process.argv[1])
    return [exec, process.argv[1], 'daemon:start', '--foreground']
  return [exec, 'daemon:start', '--foreground']
}

/**
 * A cluster worker: binds :443 with `reusePort`, serves the proxy handler, keeps
 * its routing table in sync with the registry, and reloads its TLS certs from
 * the coordinator-published file on `SIGHUP`. It owns none of the singletons
 * (lock, DNS, hosts, :80, ACME issuance) — the coordinator does.
 */
/**
 * Cluster workers have no supervisor or registry writer. They still own the
 * shared :443 socket, so they answer the reserved dashboard prefix themselves
 * (never proxy it to an upstream app) and point callers at the coordinator's
 * management console via `dashboard.json`.
 */
export async function createWorkerDashboardGuard(rpxDir: string): Promise<(req: Request) => Promise<Response | null>> {
  const config = await loadDashboardConfig(rpxDir)
  if (config === false)
    return async () => null
  const sitePath = config.sitePath
  return async (req: Request) => {
    let pathname: string
    try {
      pathname = new URL(req.url).pathname
    }
    catch {
      return null
    }
    if (pathname !== sitePath && !pathname.startsWith(`${sitePath}/`))
      return null
    const hint = await fsp.readFile(path.join(rpxDir, 'dashboard.json'), 'utf8').catch(() => null)
    let urls: string[] = []
    if (hint) {
      try {
        urls = (JSON.parse(hint).management?.urls as string[] | undefined) ?? []
      }
      catch {
        urls = []
      }
    }
    const where = urls.length ? ` Use the management console: ${urls.join(', ')}` : ''
    return new Response(`dashboard is served by the daemon coordinator.${where}`, {
      status: 503,
      headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' },
    })
  }
}

export async function runDaemonWorker(ctx: WorkerCtx): Promise<DaemonHandle> {
  const maxRequestBodySize = proxyMaxRequestBodySize()
  installDaemonCrashGuards()
  const { rpxDir, registryDir, httpsPort, hostname, verbose } = ctx
  // Workers are separate processes (RPX_DAEMON_WORKER=1); each appends to the
  // shared daemon.log via O_APPEND. Lines never duplicate: worker stdout is
  // inherited at the fd level, not re-logged by the coordinator.
  installDaemonFileLogger(rpxDir)

  let routingTable: HostRoutes<ProxyRoute> = new Map()
  const getRoute = (host: string, pathname: string): ProxyRoute | undefined =>
  matchHostRoute(routingTable, host, pathname)
  const rebuild = (entries: RegistryEntry[]): void => {
    routingTable = buildHostRoutes(
      entries
        .filter((e): e is RegistryEntry & { to: string } => isRoutableEntry(e) && typeof e.to === 'string' && e.to.length > 0)
        .map(e => ({ host: e.to, path: e.path, route: entryToRoute(e) })),
    )
    pruneRegistryUpstreamPools(new Set(entries.map(e => e.uid!)))
  }
  rebuild(await readAll(registryDir, verbose))

  const fetchHandler = createProxyFetchHandler(getRoute, verbose)
  const wsHandler = createProxyWebSocketHandler(verbose)

  const workerDashboardGuard = await createWorkerDashboardGuard(rpxDir)

  async function workerDashboardOrProxy(req: Request, server: ProxyServerLike): Promise<Response | undefined> {
    const guarded = await workerDashboardGuard(req).catch(() => null)
    return guarded ?? fetchHandler(req, server)
  }

  let stopped = false
  const serve = (cfg: ClusterSni): ReturnType<typeof Bun.serve> => Bun.serve({
    maxRequestBodySize,
    port: httpsPort,
    hostname,
    reusePort: true, // workers share :443; the kernel load-balances (on Linux)
    idleTimeout: proxyIdleTimeout(),
    tls: clusterTlsFor(cfg),
    fetch(req: Request, server: unknown) {
      return workerDashboardOrProxy(req, server as ProxyServerLike)
    },
    websocket: wsHandler,
    error(err: Error) {
      debugLog('daemon', `worker https error: ${err}`, verbose)
      return new Response(`Server Error: ${err.message}`, { status: 500 })
    },
  })

  let httpsServer = serve(await readClusterSni(rpxDir))

  // Bun can't hot-swap TLS, so reload = tear down + re-bind with the new certs
  // (same approach as the solo daemon's rebuildTls). reusePort keeps the rebind
  // from racing sibling workers off the port.
  async function reloadTls(): Promise<void> {
    if (stopped)
      return
    const cfg = await readClusterSni(rpxDir)
    // reusePort lets us bind the NEW listener *before* tearing the old one down,
    // so there is never a window with no listener on :443 (atomic swap). A SIGHUP
    // storm across siblings can't briefly black-hole the port any more.
    let next: ReturnType<typeof Bun.serve> | null = null
    for (let attempt = 0; attempt < 20 && !stopped; attempt++) {
      try {
        next = serve(cfg)
        break
      }
      catch {
        await new Promise(resolve => setTimeout(resolve, 25))
      }
    }
    if (!next) {
      debugLog('daemon', 'worker reloadTls: could not bind new listener; keeping current', verbose)
      return
    }
    const old = httpsServer
    httpsServer = next
    old.stop(false) // drain the old listener now that the new one is live
  }

  const watcher = watchRegistry(entries => rebuild(entries), { dir: registryDir, verbose })
  const onHup = (): void => { reloadTls().catch(() => {}) }
  process.on('SIGHUP', onHup)
  // `stop()` must never throw while tearing down. The listener API is not
  // guaranteed to still be there — an embedder (or another test in the same
  // process) can replace `process` with a stub that has `on` but not
  // `removeListener`/`off`, and an exception here abandons the rest of the
  // teardown: the watcher stays open and the :443 listener is never drained.
  const detachHup = (): void => {
    const remove = (process as Partial<NodeJS.Process>).removeListener ?? (process as Partial<NodeJS.Process>).off
    if (typeof remove === 'function')
      remove.call(process, 'SIGHUP', onHup)
  }

  let resolveDone!: () => void
  const done = new Promise<void>((r) => { resolveDone = r })
  async function stop(): Promise<void> {
    if (stopped)
      return done
    stopped = true
    detachHup()
    watcher.close()
    httpsServer.stop(false)
    pruneRegistryUpstreamPools(new Set())
    resolveDone()
    return done
  }
  const onSignal = (): void => { stop().then(() => process.exit(0)).catch(() => process.exit(0)) }
  process.once('SIGTERM', onSignal)
  process.once('SIGINT', onSignal)

  if (verbose)
    log.success(`rpx worker (pid ${process.pid}) serving :${httpsPort}`)

  return {
    stop,
    done,
    httpsPort: typeof httpsServer.port === 'number' ? httpsServer.port : httpsPort,
    httpPort: 0,
    pidPath: '',
    ensureCert: () => Promise.resolve(false),
    listSites: () => [],
  }
}

/**
 * The cluster coordinator: owns the lock, certs, DNS, hosts, registry GC, and the
 * :80 listener (ACME http-01 + HTTP→HTTPS redirect). It does NOT bind :443 —
 * instead it spawns {@link CoordinatorCtx.workers} worker processes that do, and
 * republishes the SNI set (+ SIGHUPs the workers) whenever an on-demand cert is
 * issued. Workers that crash are respawned.
 */
async function runDaemonCoordinator(opts: DaemonOptions, ctx: CoordinatorCtx): Promise<DaemonHandle> {
  installDaemonCrashGuards()
  const { rpxDir, registryDir, httpsPort, httpPort, hostname, verbose, gcIntervalMs, workers } = ctx
  const pidPath = await acquireDaemonLock(rpxDir)

  // Bootstrap certs to disk + assemble the initial SNI set.
  let sniTls: SniEntry[] = []
  if (opts.productionCerts)
    sniTls = await buildSniTlsConfig(opts.productionCerts, verbose)
  let defaultTls: DefaultTlsContext | null = null
  if (opts.localCa) {
    const local = await ensureLocalCa(opts.localCa, { verbose, onDemandTls: opts.onDemandTls })
    const localHosts = new Set(local.entries.map(e => e.serverName))
    sniTls = [...local.entries, ...sniTls.filter(e => !localHosts.has(e.serverName))]
    defaultTls = local.defaultTls
  }
  if (!defaultTls && (sniTls.length > 0 || opts.onDemandTls?.enabled))
    defaultTls = await fallbackTlsContext(verbose)
  let devSslConfig: SSLConfig | null = null
  if (sniTls.length === 0)
    devSslConfig = await bootstrapTls(opts, registryDir, rpxDir)
  const dev: ClusterSni['dev'] = devSslConfig
    ? { key: devSslConfig.key, cert: devSslConfig.cert, ca: Array.isArray(devSslConfig.ca) ? devSslConfig.ca.join('\n') : devSslConfig.ca }
    : null

  let stopped = false
  const procs: import('bun').Subprocess[] = []
  function signalWorkers(sig: NodeJS.Signals): void {
    for (const p of procs) {
      try { p.kill(sig) }
      catch { /* already gone */ }
    }
  }
  /** Republish certs (capped at `maxTlsContexts`) then tell workers to reload. */
  async function publishSni(entries: SniEntry[]): Promise<void> {
    await writeClusterSni(rpxDir, capTlsContexts(entries, opts.maxTlsContexts, verbose), dev, defaultTls, opts.maxTlsContexts)
    signalWorkers('SIGHUP')
  }

  // On-demand TLS lives on the coordinator (it owns :80 + ACME). New certs are
  // republished to the workers.
  const onDemandCfg = opts.onDemandTls
  const onDemand: OnDemandCertManager | null = onDemandCfg?.enabled
    ? new OnDemandCertManager({
    config: onDemandCfg,
    certsDir: onDemandCfg.certsDir ?? opts.productionCerts?.certsDir ?? path.join(rpxDir, 'on-demand-certs'),
    initial: sniTls,
    verbose,
    onCertAdded: (entries) => {
      if (resolveCertificateReloadStrategy() === 'restart') {
        debugLog('on-demand', 'certificate installed; restarting supervised gateway to reload TLS', verbose)
        setTimeout(() => process.kill(process.pid, 'SIGTERM'), 10).unref()
      }
      else {
        void publishSni(entries)
      }
    },
  })
    : null

  await writeClusterSni(rpxDir, capTlsContexts(onDemand ? onDemand.sniEntries() : sniTls, opts.maxTlsContexts, verbose), dev, defaultTls, opts.maxTlsContexts)

  // DNS + hosts + registry GC (workers handle routing themselves).
  const initialEntries = await readAll(registryDir, verbose)
  // Match the workers' effective host filter, including anonymous/detached
  // records that are not routable; registry metadata alone is not a route.
  const routedHosts = (entries: RegistryEntry[]): Set<string> => new Set(entries
    .filter((entry): entry is RegistryEntry & { to: string } => isRoutableEntry(entry) && typeof entry.to === 'string' && entry.to.length > 0)
    .map(entry => entry.to))
  let routeHosts = routedHosts(initialEntries)
  await reconcileStaleDevelopmentDns({ rpxDir, verbose }).catch((err) => {
    debugLog('daemon', `DNS reconcile on start failed: ${err}`, verbose)
  })
  await syncDevelopmentDnsFromRegistry(initialEntries, { rpxDir, verbose, ownerPid: process.pid }).catch((err) => {
    debugLog('daemon', `DNS setup on start failed: ${err}`, verbose)
  })
  await gcStaleEntries(registryDir, verbose).catch(() => {})
  await removeStaleRpxHosts({ verbose }).catch(() => {})
  routeHosts = routedHosts(await readAll(registryDir, verbose))
  const watcher = watchRegistry(
    (entries) => {
      routeHosts = routedHosts(entries)
      syncDevelopmentDnsFromRegistry(entries, { rpxDir, verbose, ownerPid: process.pid }).catch((err) => {
        debugLog('daemon', `DNS sync on registry change failed: ${err}`, verbose)
      })
    },
    { dir: registryDir, verbose },
  )
  const gcInterval = setInterval(() => {
    gcStaleEntries(registryDir, verbose).catch(() => {})
    removeStaleRpxHosts({ verbose }).catch(() => {})
  }, gcIntervalMs)
  gcInterval.unref?.()

  // :80 — ACME http-01 challenges + HTTP→HTTPS redirect (kicks off on-demand).
  let httpServer: ReturnType<typeof Bun.serve> | null = null
  if (httpPort > 0) {
    httpServer = Bun.serve({
      port: httpPort,
      hostname,
      fetch(req: Request) {
        return handleHttpRedirect(req, onDemand, opts.acmeChallengeWebroot, host =>
          daemonReactiveIssuanceAllowed(host, routeHosts, name => !!onDemand?.hasServerName(name)))
      },
      error() {
        return new Response('Bad Request', { status: 400 })
      },
    })
  }

  // Crash-loop guard: a worker that dies on startup (bad cert, port held
  // exclusively, OOM) must not be respawned in a tight fork loop. Count restarts
  // in a rolling window, back off exponentially, and give up past a threshold.
  const MAX_RESTARTS = 10
  const RESTART_WINDOW_MS = 60_000
  const MAX_BACKOFF_MS = 30_000
  let restartCount = 0
  let restartWindowStart = Date.now()

  // Spawn (and keep alive) the workers.
  function spawnWorker(): void {
    if (stopped)
      return
    const env: Record<string, string> = {
      ...process.env as Record<string, string>,
      RPX_DAEMON_WORKER: '1',
      RPX_WORKERS: '1', // the child must not recurse into coordinator mode
      RPX_WORKER_RPXDIR: rpxDir,
      RPX_WORKER_REGISTRYDIR: registryDir,
      RPX_WORKER_HTTPSPORT: String(httpsPort),
      RPX_WORKER_HOSTNAME: hostname,
      RPX_WORKER_VERBOSE: verbose ? '1' : '0',
    }
    const proc = Bun.spawn(workerSpawnCommand(), {
      env,
      stdout: 'inherit',
      stderr: 'inherit',
      stdin: 'ignore',
      onExit(exited, code) {
        if (stopped)
          return
        // Prune the dead handle so `procs` only ever holds live workers.
        const idx = procs.indexOf(exited)
        if (idx !== -1)
          procs.splice(idx, 1)

        const now = Date.now()
        if (now - restartWindowStart > RESTART_WINDOW_MS) {
          restartWindowStart = now
          restartCount = 0
        }
        restartCount++
        if (restartCount > MAX_RESTARTS) {
          log.error(`rpx: worker keeps exiting (code ${code}); giving up after ${MAX_RESTARTS} restarts in ${Math.round(RESTART_WINDOW_MS / 1000)}s`)
          return
        }
        const backoff = Math.min(MAX_BACKOFF_MS, 100 * 2 ** Math.min(restartCount, 8))
        debugLog('daemon', `worker exited (code ${code}); respawning in ${backoff}ms (restart ${restartCount}/${MAX_RESTARTS})`, verbose)
        const t = setTimeout(spawnWorker, backoff)
        t.unref?.()
      },
    })
    procs.push(proc)
  }
  for (let i = 0; i < workers; i++)
    spawnWorker()

  if (verbose) {
    log.success(`rpx coordinator listening on https://${hostname}:${httpsPort} via ${workers} worker(s)${httpServer ? ` (http→https on :${httpPort})` : ''}`)
    log.info(`pid file: ${pidPath}`)
  }

  let resolveDone!: () => void
  const done = new Promise<void>((r) => { resolveDone = r })
  async function stop(): Promise<void> {
    if (stopped)
      return done
    stopped = true
    clearInterval(gcInterval)
    watcher.close()
    httpServer?.stop(false)
    signalWorkers('SIGTERM')
    await Promise.race([
      Promise.all(procs.map(p => p.exited)),
      new Promise(resolve => setTimeout(resolve, 3000)),
    ])
    signalWorkers('SIGKILL')
    await tearDownDevelopmentDns({ rpxDir, verbose }).catch((err) => {
      debugLog('daemon', `DNS teardown failed: ${err}`, verbose)
    })
    await releaseDaemonLock(rpxDir)
    await fsp.unlink(clusterSniPath(rpxDir)).catch(() => {})
    if (verbose)
      log.info('rpx coordinator stopped')
    resolveDone()
    return done
  }
  const onSignal = (sig: NodeJS.Signals): void => {
    debugLog('daemon', `coordinator received ${sig}, shutting down`, verbose)
    stop().catch(() => {})
  }
  process.once('SIGINT', onSignal)
  process.once('SIGTERM', onSignal)

  return {
    stop,
    done,
    httpsPort,
    httpPort,
    pidPath,
    ensureCert: (host: string) => (onDemand ? onDemand.ensureCert(host) : Promise.resolve(false)),
    listSites: () => [],
  }
}

export interface EnsureDaemonOptions {
  /** Override `~/.stacks/rpx`. */
  rpxDir?: string
  /**
   * Argv to spawn if no daemon is running. Defaults to re-invoking the current
   * Bun script with `daemon start`. Library consumers (e.g. `./buddy dev`)
   * should pass an explicit command resolving to the `rpx` binary on PATH.
   */
  spawnCommand?: string[]
  /** Working directory for the spawned daemon. Defaults to `process.cwd()`. */
  spawnCwd?: string
  /** Extra env for the spawned daemon. Merged on top of `process.env`. */
  spawnEnv?: Record<string, string>
  /** Max ms to wait for the spawned daemon's pid file to appear. Default 5000. */
  startupTimeoutMs?: number
  /** Polling interval while waiting for the daemon to register. Default 50ms. */
  pollIntervalMs?: number
  /**
   * Wait until the daemon also publishes `daemon.state.json` (on-demand mode),
   * not just its pid file. This catches daemons that register their pid and
   * then crash while binding ports. Defaults to false (pid-file readiness).
   */
  waitForState?: boolean
  verbose?: boolean
}

export interface EnsureDaemonResult {
  pid: number
  /** True if we spawned a new daemon; false if one was already running. */
  spawned: boolean
}

/**
 * Best-effort default for the spawn command used by lazy-spawn. Compiled
 * binaries (`bun build --compile`) self-invoke; source-mode executions invoke
 * the same Bun + script that's running now.
 *
 * Library consumers should not rely on this — pass `spawnCommand` explicitly.
 */
export function defaultDaemonSpawnCommand(): string[] {
  // Bun ships its real binary as `bun` plus a `bun.exe` compatibility shim;
  // on Linux the npm install layout contains both names. process.execPath can
  // resolve to that `bun.exe`, which is NOT a compiled rpx standalone: it
  // treats `daemon:start` as a SCRIPT PATH and dies with
  // `error: Script not found "daemon:start"`. Only the bun-compiled rpx
  // binary (/$bunfs/...) self-invokes by command name.
  const exec = process.execPath
  if (process.argv[1] && !process.argv[1].startsWith('/$bunfs/'))
    return [exec, process.argv[1], 'daemon:start']
  return [exec, 'daemon:start']
}

/**
 * Internal lazy-spawn argv: foreground in-process daemon with on-demand
 * service control (the default daemon mode since the detach change).
 */
export function defaultOnDemandDaemonSpawnCommand(): string[] {
  return [...defaultDaemonSpawnCommand(), '--foreground', '--on-demand']
}

/**
 * Make sure a daemon is running, starting one as a detached child if needed.
 *
 * - If the pid file exists and points at a live process, returns immediately
 *   with `spawned: false`.
 * - Otherwise cleans any stale pid file, spawns the configured command with
 *   `detached: true` + `stdio: 'ignore'` + `unref()` so it survives the caller
 *   exiting, and polls the pid file until the new daemon registers itself.
 *
 * Throws if the daemon never appears within `startupTimeoutMs`.
 */
export async function ensureDaemonRunning(opts: EnsureDaemonOptions = {}): Promise<EnsureDaemonResult> {
  const rpxDir = opts.rpxDir ?? getDaemonRpxDir()
  const verbose = opts.verbose ?? false

  await reconcileStaleDevelopmentDns({ rpxDir, verbose }).catch((err) => {
    debugLog('daemon', `DNS reconcile before ensureDaemonRunning: ${err}`, verbose)
  })

  const existingPid = await readDaemonPid(rpxDir)
  if (existingPid !== null && isPidAlive(existingPid)) {
    debugLog('daemon', `ensureDaemonRunning: already running pid=${existingPid}`, verbose)
    return { pid: existingPid, spawned: false }
  }
  if (existingPid !== null) {
    debugLog('daemon', `ensureDaemonRunning: clearing stale pid=${existingPid}`, verbose)
    await releaseDaemonLock(rpxDir)
  }

  await fsp.mkdir(rpxDir, { recursive: true })

  const command = opts.spawnCommand ?? defaultDaemonSpawnCommand()
  if (command.length === 0)
    throw new Error('ensureDaemonRunning: spawnCommand is empty')

  debugLog('daemon', `spawning daemon: ${command.join(' ')}`, verbose)
  const child = nodeSpawn(command[0]!, command.slice(1), {
    detached: true,
    stdio: 'ignore',
    cwd: opts.spawnCwd ?? process.cwd(),
    // RPX_DAEMON_FOREGROUND tells the spawned copy ("you ARE the daemon
    // process — serve in the foreground, do not detach again"). Without it,
    // a detach-defaulting `daemon:start` would re-spawn itself forever. The
    // sudo elevation path forwards all RPX_* env, so the elevated copy keeps
    // the marker too.
    env: { ...process.env, ...opts.spawnEnv, RPX_DAEMON_FOREGROUND: '1' },
  })
  child.unref()

  // Surface synchronous spawn failures (ENOENT for the binary, etc.) so the
  // caller doesn't have to wait the full timeout to see them.
  let spawnError: Error | null = null
  child.once('error', (err) => { spawnError = err })
  // A child that exits before readiness has died at startup (port conflict,
  // bad config, privilege failure) — stop waiting immediately and quote its
  // daemon.log tail instead of burning the whole timeout.
  let exitedCode: number | null = null
  child.once('exit', (code) => { exitedCode = code })

  const timeoutMs = opts.startupTimeoutMs ?? 5000
  const pollMs = opts.pollIntervalMs ?? 50
  const deadline = Date.now() + timeoutMs

  const ready = async (pid: number): Promise<boolean> => {
    if (!opts.waitForState)
      return true
    // On-demand readiness requires the published state file naming this pid;
    // a stale state from a previous instance must not satisfy the wait.
    const state = await readDaemonState(rpxDir).catch(() => null)
    return state?.pid === pid
  }

  const failWithLog = async (reason: string): Promise<never> => {
    const tail = await readDaemonLogTail(daemonLogPath(rpxDir)).catch(() => '')
    const quoted = tail.trim() ? `\n--- daemon.log ---\n${tail.trim()}\n------------------` : ''
    throw new Error(`${reason} (rpxDir=${rpxDir})${quoted}`)
  }

  while (Date.now() < deadline) {
    if (spawnError)
      throw spawnError
    if (exitedCode !== null)
      return failWithLog(`rpx daemon exited during startup (code ${exitedCode})`)
    const pid = await readDaemonPid(rpxDir)
    if (pid !== null && isPidAlive(pid) && await ready(pid)) {
      debugLog('daemon', `daemon registered with pid=${pid}${opts.waitForState ? ' and state' : ''}`, verbose)
      return { pid, spawned: true }
    }
    await new Promise(resolve => setTimeout(resolve, pollMs))
  }

  if (spawnError)
    throw spawnError
  return failWithLog(`rpx daemon failed to start within ${timeoutMs}ms`)
}

export interface StopDaemonOptions {
  rpxDir?: string
  /** Total ms to wait for the pid to die. Default 5000. */
  timeoutMs?: number
  /** Poll interval while waiting. Default 50ms. */
  pollIntervalMs?: number
  /** Send SIGKILL after `timeoutMs` if SIGTERM didn't take. Default true. */
  forceAfterTimeout?: boolean
  verbose?: boolean
}

export interface StopDaemonResult {
  /** True if a daemon was found and asked to stop. */
  stopped: boolean
  pid: number | null
  /** True if we had to escalate to SIGKILL. */
  forced: boolean
}

/**
 * Stop a running daemon by reading its pid and sending SIGTERM. Polls until
 * the process is gone (or escalates to SIGKILL if `forceAfterTimeout`). The
 * pid file is removed by the daemon's own SIGTERM handler — we clean up only
 * if we had to SIGKILL.
 */
export async function stopDaemon(opts: StopDaemonOptions = {}): Promise<StopDaemonResult> {
  const rpxDir = opts.rpxDir ?? getDaemonRpxDir()
  const verbose = opts.verbose ?? false
  const timeoutMs = opts.timeoutMs ?? 5000
  const pollMs = opts.pollIntervalMs ?? 50
  const force = opts.forceAfterTimeout ?? true

  const pid = await readDaemonPid(rpxDir)
  if (pid === null || !isPidAlive(pid)) {
    if (pid !== null)
      await releaseDaemonLock(rpxDir)
    await reconcileStaleDevelopmentDns({ rpxDir, verbose }).catch(() => {})
    return { stopped: false, pid, forced: false }
  }

  try {
    process.kill(pid, 'SIGTERM')
  }
  catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code === 'ESRCH') {
      await releaseDaemonLock(rpxDir)
      return { stopped: false, pid, forced: false }
    }
    // The shared daemon re-execs through sudo to bind :443, so stopping it
    // from an unprivileged session needs sudo too (SUDO_PASSWORD or cached
    // credentials) rather than dying on EPERM.
    if (code === 'EPERM')
      execSudoSync(`kill -TERM ${pid}`)
    else
      throw err
  }

  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) {
      debugLog('daemon', `daemon pid=${pid} stopped cleanly`, verbose)
      return { stopped: true, pid, forced: false }
    }
    await new Promise(resolve => setTimeout(resolve, pollMs))
  }

  if (!force)
    throw new Error(`rpx daemon (pid=${pid}) did not exit within ${timeoutMs}ms`)

  debugLog('daemon', `daemon pid=${pid} did not exit, escalating to SIGKILL`, verbose)
  try {
    process.kill(pid, 'SIGKILL')
  }
  catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code === 'EPERM')
      execSudoSync(`kill -KILL ${pid}`)
    else if (code !== 'ESRCH')
      throw err
  }
  // SIGKILL bypasses the cleanup handler, so remove the pid file ourselves.
  await releaseDaemonLock(rpxDir)
  await tearDownDevelopmentDns({ rpxDir, verbose }).catch((err) => {
    debugLog('daemon', `DNS teardown after SIGKILL: ${err}`, verbose)
  })
  return { stopped: true, pid, forced: true }
}

/**
 * When the daemon is not running, ensure no stale macOS resolver overrides remain.
 */
export async function reconcileDevelopmentDnsOnIdle(opts: { rpxDir?: string, verbose?: boolean } = {}): Promise<void> {
  const rpxDir = opts.rpxDir ?? getDaemonRpxDir()
  if (await isDaemonRunning(rpxDir))
    return
  await reconcileStaleDevelopmentDns({ rpxDir, verbose: opts.verbose })
}
