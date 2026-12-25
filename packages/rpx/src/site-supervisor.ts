/**
 * The on-demand site supervisor: boots a project's dev server the first time its
 * host is visited, holds the request behind a "starting…" splash until the
 * site's ready gate passes, publishes the routes so the daemon proxies it, and
 * stops the process again after an idle period.
 *
 * Lifecycle for an rpx-managed site (the common case):
 *   1. `onRequest(host)` resolves the host to a {@link ResolvedSite}; on the first
 *      hit it picks a free port per backend, spawns the dev command (its own
 *      process group, output to a per-site log), and returns `{ kind: 'starting' }`.
 *   2. A background readiness loop probes the `readyGate` ports until they answer
 *      (or the startup deadline / an early process exit fails the site).
 *   3. On ready it writes the registry entry (host → frontend port, with
 *      `pathRewrites` for the other backends) and waits for the daemon's routing
 *      table to pick it up; subsequent requests route normally.
 *   4. An idle reaper SIGTERMs the process group (→ SIGKILL) and removes the
 *      registry entry once `idleTimeoutMs` elapses with no traffic.
 *
 * A `selfRegisters` site skips port injection + route publishing — rpx only
 * boots the command (which writes its own registry entries) and reaps it on idle;
 * readiness is "the host became routable".
 *
 * Everything external — process launch, port probing, port selection, the clock,
 * registry writes, the routability check — is dependency-injected so the whole
 * state machine is unit-testable without spawning a process or binding a port.
 */
import type { DependencyRecordView } from './dependency-selectors'
import type { NormalizedManagedServiceInput } from './managed-site'
import type { RegistryEntry } from './registry'
import type { PersistentServiceRecord, ServiceLifecycleState, ServicePersistence, ServiceUid } from './service-identity'
import type { RouteActivity, SiteActivitySnapshot } from './site-activity'
import type { ResolvedSite, SiteResolver } from './site-resolver'
import type { PathRewrite } from './types'
import * as fsp from 'node:fs/promises'
import * as path from 'node:path'
import * as process from 'node:process'
import { spawn } from 'node:child_process'
import { Buffer } from 'node:buffer'
import { closeSync, fchownSync, fstatSync, openSync, readFileSync, readSync, renameSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { assertSameNumberUpstreamIsLoopback } from './dedicated-listeners'
import { applyRenderedEnv, renderDependencyEnv, UnresolvedDependencyError } from './dependency-env'
import { dependencyStartupOrder } from './dependency-selectors'
import { chownToInvokingUser, invokingUser } from './file-owner'
import { normalizePathPrefix } from './host-routes'
import { log } from './logger'
import { findAvailablePort, testPortConnectivity } from './port-manager'
import { getRegistryDir, readAll, removeEntry as defaultRemoveEntry, removeManagedEntry as defaultRemoveManagedEntry, removePersistentService as defaultRemovePersistentService, updateManagedRuntime as defaultUpdateManagedRuntime, updatePersistentRuntime as defaultUpdatePersistentRuntime, writeEntry as defaultWriteEntry } from './registry'
import { generateServiceUid } from './service-identity'
import { discoverChildHttpPortsDetailed, discoverChildListenPorts, type DiscoveredPort, type UpstreamKind } from './socket-discovery'
import { debugLog } from './utils'

/** A launched site process, abstracted so tests can inject a fake. */
export interface SiteProcessHandle {
  /** OS pid of the launched process (its own group leader). */
  pid: number
  /** Resolves with the exit code (or `null`) when the process exits. */
  exited: Promise<number | null>
  /** Send a signal to the process group. */
  stop: (signal?: NodeJS.Signals) => void
}

/** Spawn a site's dev command. Injected for tests; default spawns a shell. */
export type SiteLauncher = (spec: {
  command: string | string[]
  cwd: string
  env: Record<string, string>
  logPath: string
}) => SiteProcessHandle | Promise<SiteProcessHandle>

/**
 * Why an implicit (page-open) start was refused instead of booting the site.
 * Surfaced so the dashboard can explain the manual Start requirement.
 */
export interface AutoStartGate {
  reason: 'auto-start-limit'
  /** Configured cap (`daemon.maxAutoStartServices`). */
  limit: number
  /** Services currently running or still booting. */
  running: number
}

export type SiteRequestStatus =
| { kind: 'unknown' }
| { kind: 'starting', host: string, sinceMs: number, source: ResolvedSite['source'], logTail: string }
| { kind: 'ready', host: string }
| { kind: 'failed', host: string, error: string, logTail: string }
/** Implicit start refused by the auto-start cap; the caller should render the manual Start panel. */
| { kind: 'sleeping', host: string, gate: AutoStartGate }

/**
 * One HTTP port a managed process opened, as seen by upstream discovery.
 * `selected` marks the port rpx currently proxies to; `pinned` marks a manual
 * choice that survives restarts (persisted as the service's `pinnedUpstreamPort`).
 */
export interface UpstreamCandidate {
  port: number
  kind: UpstreamKind
  selected: boolean
  pinned: boolean
}

/** A point-in-time view of one supervised site, for `rpx sites` / status. */
export interface SiteSnapshot {
  uid: ServiceUid
  persistence: ServicePersistence
  state: ServiceLifecycleState
  id?: string
  host: string
  dir: string
  source: ResolvedSite['source']
  status: 'sleeping' | 'starting' | 'ready' | 'failed'
  pid: number | null
  ports: Record<string, number>
  uptimeMs: number
  idleMs: number
  activeConnections: number
  error?: string
}

export interface SiteSupervisorOptions {
  resolver: SiteResolver
  /** Registry directory shared with the daemon. Defaults to the rpx registry dir. */
  registryDir?: string
  /** rpx state dir; per-site logs go under `<rpxDir>/sites`. Defaults to `~/.stacks/rpx`. */
  rpxDir?: string
  verbose?: boolean
  /** Max ms to wait for the ready gate before failing the site. Default 120s. */
  startupTimeoutMs?: number
  /** Ready-gate poll interval (ms). Default 200. */
  pollIntervalMs?: number
  /** Idle-reaper sweep interval (ms). Default 30s. */
  reapIntervalMs?: number
  /** After a failure, ms before a new request restarts the site. Default 3s. */
  restartDelayMs?: number
  /** Grace before SIGTERM escalates to SIGKILL when stopping a site. Default 4s. */
  killGraceMs?: number
  /** Machine default for cwd-existence reaping when the service definition does not decide explicitly. Default false. */
  checkCwdOnIdleDefault?: boolean
  /** Delete sleeping registry definitions after {@link reapIdleDefinitionsAfterMs}. Default true. */
  reapIdleDefinitions?: boolean
  /** Sleeping duration (ms) before an idle registry definition is deleted. Default 10 days. */
  reapIdleDefinitionsAfterMs?: number
  /**
   * Cap on simultaneously running (or still booting) services for *implicit*
   * starts. Once reached, {@link SiteSupervisor.onRequest} refuses to boot and
   * reports `{ kind: 'sleeping' }` instead; explicit starts (`startByUid`,
   * `restartByUid`, dashboard Start, `rpx start`) always bypass it.
   * `0` (default) disables the cap; the daemon passes `daemon.maxAutoStartServices`.
   */
  maxAutoStartServices?: number
  // ── injection seams ──
  launcher?: SiteLauncher
  /** Probe whether a TCP port answers. Default {@link testPortConnectivity}. */
  probePort?: (port: number) => Promise<boolean>
  /** Pick a free port at/after `preferred`. Default {@link findAvailablePort}. */
  pickPort?: (preferred: number) => Promise<number>
  discoverPorts?: (pid: number) => Promise<number[]>
  /** Classifying upstream discovery; defaults to `/proc`/`lsof` + HTTP probe. */
  discoverUpstreams?: (pid: number) => Promise<DiscoveredPort[]>
  /** Raw listen ports of the process tree (no HTTP probe), for pin ownership checks. */
  discoverListenPorts?: (pid: number) => Promise<number[]>
  /** Non-binding connectivity probe used to detect another process on a pin port. */
  probePinnedPort?: (port: number) => Promise<boolean>
  /**
   * How long after readiness rpx keeps watching for a better upstream. A cold
   * dev server can take many seconds to bind its app port while a plugin's
   * companion server is already up; until a decisive backend (HTML for web,
   * JSON for api) appears, this watcher keeps upgrading the selection.
   * Default 60000ms; `0` disables the upgrade loop (the pinned-port ownership
   * check still runs once after {@link upstreamWatchIntervalMs}).
   */
  upstreamUpgradeWindowMs?: number
  /** Poll interval of the post-boot upstream watcher. Default 3000ms. */
  upstreamWatchIntervalMs?: number
  /**
   * How long a pinned upstream may take to bind before the pin is dropped and
   * the site falls back to discovery. A cold dev server can bind its app port
   * many seconds after an auxiliary server; a port another process already
   * answers on is dropped earlier. Default 60000ms.
   */
  pinOwnershipTimeoutMs?: number
  /**
   * How long to keep watching for additional HTTP ports before settling on one.
   * Auxiliary servers (plugin companions) often bind before the dev server, so a
   * first-sight pick can latch onto the wrong port. Default 1500ms.
   */
  upstreamSettleMs?: number
  assertSameNumberUpstreamIsLoopback?: typeof assertSameNumberUpstreamIsLoopback
  /** True when the daemon's routing table already covers `host`. */
  isHostRoutable?: (host: string) => boolean
  /**
   * Called when a site begins booting, before its route exists — lets the daemon
   * add the host to the dev cert SAN so even the "starting…" splash is served with
   * a valid certificate (no browser warning before the app loads).
   */
  onSiteActivating?: (host: string) => void
  now?: () => number
  writeEntry?: (entry: RegistryEntry, dir?: string, verbose?: boolean) => Promise<void>
  removeEntry?: (id: string, dir?: string, verbose?: boolean) => Promise<void>
  removeManagedEntry?: typeof defaultRemoveManagedEntry
  removePersistentService?: typeof defaultRemovePersistentService
  updateManagedRuntime?: typeof defaultUpdateManagedRuntime
  updatePersistentRuntime?: typeof defaultUpdatePersistentRuntime
  /**
   * Called after a persistent runtime write (e.g. a dashboard pin change) so the
   * daemon can keep its in-memory live entry / resolver in sync with the record.
   */
  onPersistentRuntimeUpdated?: (record: PersistentServiceRecord) => void | Promise<void>
  /** Persist when a registry-owned service became sleeping; defaults to a uid/generation runtime update. */
  markSleepingSince?: (site: ResolvedSite, sleptAt: string) => Promise<void>
  generateUid?: () => ServiceUid
  publishRuntime?: (site: ResolvedSite, runtime: { pid: number | undefined, ports: Record<string, number> }) => Promise<void>
  clearRuntimeAndRoutes?: (site: ResolvedSite) => Promise<void>
  bindListener?: (site: ResolvedSite) => Promise<void>
  closeListener?: (uid: ServiceUid) => Promise<void>
  onEphemeralSetChanged?: () => Promise<void> | void
}

interface SiteState {
  site: RuntimeResolvedSite
  status: 'sleeping' | 'starting' | 'ready' | 'failed'
  handle: SiteProcessHandle | null
  ports: Map<string, number>
  /** Every HTTP port discovery found for this process, with the current pick. */
  upstreams: UpstreamCandidate[]
  /** Last port auto-discovery picked, so a degraded re-scan does not drift. */
  autoSelectedPort?: number
  routeIds: string[]
  startedAt: number
  lastAccess: number
  activeConnections: number
  /** Split counters for the dashboard; `activeConnections` stays their union. */
  activeHttp: number
  activeWebSockets: number
  failedAt: number
  error?: string
  logPath: string
  /** Set once the process has exited (so the readiness loop stops probing). */
  exited: boolean
  /** An explicit lifecycle operation owns the exit; never treat it as a crash. */
  intentionalStop: boolean
  ready: Promise<void>
  cleanup?: Promise<void>
}

type RuntimeResolvedSite = Omit<ResolvedSite, 'uid' | 'persistence' | 'definition'> & {
  uid: ServiceUid
  persistence: ServicePersistence
  definition: NormalizedManagedServiceInput | PersistentServiceRecord
}

const DEFAULT_STARTUP_TIMEOUT_MS = 120_000
const DEFAULT_POLL_INTERVAL_MS = 200
/** How long a booting site keeps looking for a better upstream (cold dev servers). */
const UPSTREAM_UPGRADE_WINDOW_MS = 60_000
/** Poll interval of that watcher. */
const UPSTREAM_WATCH_INTERVAL_MS = 3_000
/** How long a pinned site waits to see its pinned port before re-discovering. */
const PIN_OWNERSHIP_TIMEOUT_MS = 60_000
const DEFAULT_REAP_INTERVAL_MS = 30_000
const DEFAULT_RESTART_DELAY_MS = 3_000
const KILL_GRACE_MS = 4_000
const MAX_SITE_LOG_BYTES = 5 * 1024 * 1024
/** Default sleeping duration before a registry definition is deleted: 10 days. */
const DEFAULT_REAP_IDLE_DEFINITIONS_AFTER_MS = 10 * 24 * 60 * 60_000

/**
 * Whether rpx should discover this site's upstream ports. A dashboard pin is a
 * runtime overlay, not a fixed definition port: pinned sites still discover so
 * the panel keeps its candidate list and the pin can be checked for ownership.
 */
function canDiscoverUpstreams(site: RuntimeResolvedSite): boolean {
  return site.source === 'registry'
    && site.upstreamPort === undefined
    && !site.selfRegisters
    && site.routes.length === 1
}

/**
 * True when the candidates already answer the question "which port is the app":
 * an HTML backend for a `web` service, a JSON backend for an `api` service. A
 * settled decisive set lets discovery finish without waiting out the window.
 */
export function isDecisive(candidates: readonly DiscoveredPort[], serviceType: string | undefined): boolean {
  const best = selectUpstreamPort(candidates, serviceType)
  const kind = candidates.find(item => item.port === best)?.kind
  return isDecisiveKind(kind, serviceType)
}

/** True when this kind is the answer for the service type (HTML for web, JSON for api). */
export function isDecisiveKind(kind: UpstreamKind | undefined, serviceType: string | undefined): boolean {
  return serviceType === 'api' ? kind === 'json' : kind === 'web'
}

/**
 * Pick the upstream to proxy: an HTML root wins for `web` services, a JSON root
 * for `api` services, and the lowest port breaks ties. Candidates arrive sorted
 * by port, so only a strictly better kind replaces the current best.
 */
export function selectUpstreamPort(
  candidates: readonly DiscoveredPort[],
  serviceType: string | undefined,
  preferredPort?: number,
): number | undefined {
  if (candidates.length === 0)
    return undefined
  // Only the preferred backend (HTML for web, JSON for api) outranks the rest;
  // when it is absent the lowest port wins, matching the documented tie rule.
  const score = (kind: UpstreamKind): number => (isDecisiveKind(kind, serviceType) ? 1 : 0)
  let best = candidates[0]!
  for (const candidate of candidates.slice(1)) {
    if (score(candidate.kind) > score(best.kind))
      best = candidate
  }
  // Without a decisive backend (e.g. every probe timed out on a busy dev
  // server) stay on the port this site already used instead of drifting to the
  // lowest — which is usually an auxiliary server.
  if (!isDecisiveKind(best.kind, serviceType) && preferredPort !== undefined
    && candidates.some(item => item.port === preferredPort))
    return preferredPort
  return best.port
}

export class SiteSupervisor {
  private readonly resolver: SiteResolver
  private readonly registryDir: string
  private readonly rpxDir: string
  private readonly verbose: boolean
  private readonly startupTimeoutMs: number
  private readonly pollIntervalMs: number
  private readonly restartDelayMs: number
  private readonly killGraceMs: number
  private readonly launch: SiteLauncher
  private readonly probePort: (port: number) => Promise<boolean>
  private readonly pickPort: (preferred: number) => Promise<number>
  private readonly discoverUpstreams: (pid: number) => Promise<DiscoveredPort[]>
  private readonly discoverListenPorts: (pid: number) => Promise<number[]>
  private readonly probePinnedPort: (port: number) => Promise<boolean>
  private readonly upstreamSettleMs: number
  private readonly upstreamUpgradeWindowMs: number
  private readonly upstreamWatchIntervalMs: number
  private readonly pinOwnershipTimeoutMs: number
  private readonly assertSameNumberUpstreamIsLoopback: typeof assertSameNumberUpstreamIsLoopback
  private readonly isHostRoutable: (host: string) => boolean
  private readonly onSiteActivating?: (host: string) => void
  private readonly now: () => number
  private readonly writeEntry: (entry: RegistryEntry, dir?: string, verbose?: boolean) => Promise<void>
  private readonly removeEntry: (id: string, dir?: string, verbose?: boolean) => Promise<void>
  private readonly removeManagedEntry: typeof defaultRemoveManagedEntry
  private readonly removePersistentService: typeof defaultRemovePersistentService
  private readonly updateManagedRuntime: typeof defaultUpdateManagedRuntime
  private readonly updatePersistentRuntime: typeof defaultUpdatePersistentRuntime
  private readonly onPersistentRuntimeUpdated?: SiteSupervisorOptions['onPersistentRuntimeUpdated']
  private readonly markSleepingSince: (site: ResolvedSite, sleptAt: string) => Promise<void>
  private readonly generateUid: () => ServiceUid
  private readonly publishRuntimeCallback?: SiteSupervisorOptions['publishRuntime']
  private readonly clearRuntimeAndRoutesCallback?: SiteSupervisorOptions['clearRuntimeAndRoutes']
  private readonly bindListener?: SiteSupervisorOptions['bindListener']
  private readonly closeListener?: SiteSupervisorOptions['closeListener']
  private readonly onEphemeralSetChanged?: SiteSupervisorOptions['onEphemeralSetChanged']
  private readonly checkCwdOnIdleDefault: boolean
  private readonly reapIdleDefinitions: boolean
  private readonly reapIdleDefinitionsAfterMs: number
  private readonly maxAutoStartServices: number

  private readonly sites = new Map<ServiceUid, SiteState>()
  private readonly startFlights = new Map<ServiceUid, Promise<SiteState>>()
  private readonly reapedDefinitions = new Set<string>()
  private readonly reaper: ReturnType<typeof setInterval>
  private stopped = false

  constructor(opts: SiteSupervisorOptions) {
    this.resolver = opts.resolver
    this.registryDir = opts.registryDir ?? getRegistryDir()
    this.rpxDir = opts.rpxDir ?? path.join(homedir(), '.stacks', 'rpx')
    this.verbose = opts.verbose ?? false
    this.startupTimeoutMs = opts.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS
    this.pollIntervalMs = opts.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS
    this.restartDelayMs = opts.restartDelayMs ?? DEFAULT_RESTART_DELAY_MS
    this.killGraceMs = opts.killGraceMs ?? KILL_GRACE_MS
    this.launch = opts.launcher ?? makeDefaultLauncher(this.verbose)
    this.probePort = opts.probePort ?? defaultReadinessProbe
    this.pickPort = opts.pickPort ?? (preferred => findAvailablePort(preferred, '127.0.0.1'))
    this.discoverUpstreams = opts.discoverUpstreams ?? (opts.discoverPorts
      ? async (pid: number) => (await opts.discoverPorts!(pid)).map(port => ({ port, kind: 'other' as const }))
      : (pid: number) => discoverChildHttpPortsDetailed(pid))
    this.discoverListenPorts = opts.discoverListenPorts ?? (pid => discoverChildListenPorts(pid))
    this.probePinnedPort = opts.probePinnedPort ?? (port => testPortConnectivity(port, '127.0.0.1', 250, this.verbose))
    this.upstreamSettleMs = opts.upstreamSettleMs ?? 1_500
    this.upstreamUpgradeWindowMs = opts.upstreamUpgradeWindowMs ?? UPSTREAM_UPGRADE_WINDOW_MS
    this.upstreamWatchIntervalMs = opts.upstreamWatchIntervalMs ?? UPSTREAM_WATCH_INTERVAL_MS
    this.pinOwnershipTimeoutMs = opts.pinOwnershipTimeoutMs ?? PIN_OWNERSHIP_TIMEOUT_MS
    this.assertSameNumberUpstreamIsLoopback = opts.assertSameNumberUpstreamIsLoopback ?? assertSameNumberUpstreamIsLoopback
    this.isHostRoutable = opts.isHostRoutable ?? (() => false)
    this.onSiteActivating = opts.onSiteActivating
    this.now = opts.now ?? Date.now
    this.writeEntry = opts.writeEntry ?? defaultWriteEntry
    this.removeEntry = opts.removeEntry ?? defaultRemoveEntry
    this.removeManagedEntry = opts.removeManagedEntry ?? defaultRemoveManagedEntry
    this.removePersistentService = opts.removePersistentService ?? defaultRemovePersistentService
    this.updateManagedRuntime = opts.updateManagedRuntime ?? defaultUpdateManagedRuntime
    this.updatePersistentRuntime = opts.updatePersistentRuntime ?? defaultUpdatePersistentRuntime
    this.onPersistentRuntimeUpdated = opts.onPersistentRuntimeUpdated
    this.markSleepingSince = opts.markSleepingSince ?? (async (site, sleptAt) => {
      if (site.uid && site.generation)
        await this.updatePersistentRuntime(site.uid, site.generation, { sleepingSinceAt: sleptAt }, { dir: this.registryDir, verbose: this.verbose })
    })
    this.generateUid = opts.generateUid ?? generateServiceUid
    this.publishRuntimeCallback = opts.publishRuntime
    this.clearRuntimeAndRoutesCallback = opts.clearRuntimeAndRoutes
    this.bindListener = opts.bindListener
    this.closeListener = opts.closeListener
    this.onEphemeralSetChanged = opts.onEphemeralSetChanged
    this.checkCwdOnIdleDefault = opts.checkCwdOnIdleDefault ?? false
    this.reapIdleDefinitions = opts.reapIdleDefinitions ?? true
    this.reapIdleDefinitionsAfterMs = opts.reapIdleDefinitionsAfterMs ?? DEFAULT_REAP_IDLE_DEFINITIONS_AFTER_MS
    this.maxAutoStartServices = opts.maxAutoStartServices ?? 0

    const reapInterval = opts.reapIntervalMs ?? DEFAULT_REAP_INTERVAL_MS
    this.reaper = setInterval(() => { void this.reapIdle() }, reapInterval)
    if (typeof this.reaper.unref === 'function')
      this.reaper.unref()
  }

  /**
   * Entry point for the daemon's no-route fallback. Resolves the host to a site,
   * boots it on first hit, and returns the current status (never blocks for the
   * full boot — the splash polls). `{ kind: 'unknown' }` means "not an on-demand
   * host" (fall through to 404).
   */
  touch(host: string): void {
    const normalized = host.toLowerCase()
    for (const state of this.sites.values()) {
      if (state.site.host.toLowerCase() === normalized)
        state.lastAccess = this.now()
    }
  }

  async onRequest(host: string, request?: Request): Promise<SiteRequestStatus> {
    if (this.stopped)
      return { kind: 'unknown' }

    const resolved = this.resolver.resolve(host)
    let state = resolved ? this.stateForResolvedSite(resolved) : undefined

    // A failed site retries on the next request once the restart delay elapses,
    // so a browser refresh is all it takes to try again after fixing the cause.
    if (state && state.status === 'failed' && this.now() - state.failedAt >= this.restartDelayMs) {
      this.sites.delete(state.site.uid)
      state = undefined
    }

    // Implicit starts (a page open / an on-demand hit) respect the machine's
    // concurrency cap: past it the site stays asleep and the caller renders the
    // manual Start panel instead of booting a dev server.
    if (!state) {
      const site = resolved
      if (!site)
        return { kind: 'unknown' }
      if (request && isCrossSiteSubresource(request))
        return { kind: 'unknown' }
      const gate = this.autoStartGate()
      if (gate)
        return this.gatedStatus(host, gate)
      state = await this.startFlight(this.runtimeSite(site))
    }

    if (state.status === 'sleeping') {
      const gate = this.autoStartGate()
      if (gate)
        return this.gatedStatus(host, gate)
      state = await this.startFlight(state.site)
    }
    state.lastAccess = this.now()

    if (state.status === 'ready')
      return { kind: 'ready', host }
    if (state.status === 'failed')
      return { kind: 'failed', host, error: state.error ?? 'failed to start', logTail: this.readLogTail(state) }
    return { kind: 'starting', host, sinceMs: this.now() - state.startedAt, source: state.site.source, logTail: this.readLogTail(state, 16) }
  }

  /** Start (or inspect) one named persisted/configured site. Repeated calls are single-flight. */
  async startById(id: string): Promise<SiteRequestStatus> {
    if (this.stopped)
      return { kind: 'unknown' }
    const site = this.resolver.resolveId?.(id)
    if (!site)
      return { kind: 'unknown' }
    let state = this.stateForResolvedSite(site)
    if (!state)
      state = await this.startFlight(this.runtimeSite(site))
    else if (state.status === 'sleeping' || (state.status === 'failed' && this.now() - state.failedAt >= this.restartDelayMs))
      state = await this.startFlight(state.site)
    return this.statusFor(state)
  }

  /** Stop one named site while preserving a registry-owned definition. */
  async stopById(id: string): Promise<boolean> {
    const site = this.resolver.resolveId?.(id)
    if (!site)
      return false
    const state = this.stateForResolvedSite(site)
    if (!state)
      return false
    await this.stopByUid(state.site.uid, { explicit: true })
    return true
  }

  async createEphemeral(definition: NormalizedManagedServiceInput): Promise<SiteSnapshot> {
    if ('kind' in definition && definition.kind !== undefined)
      throw new Error('createEphemeral only accepts managed definitions')
    if (definition.dependsOn?.length || definition.dependsOnSelector?.length)
      throw new Error('ephemeral services cannot declare dependencies')
    const site = this.siteFromDefinition(this.generateUid(), definition, 'ephemeral')
    const state = await this.startFlight(site)
    await this.bindListener?.(site)
    await this.onEphemeralSetChanged?.()
    return this.snapshotFor(state)
  }

  async startByUid(uid: ServiceUid): Promise<SiteSnapshot> {
    let state = this.sites.get(uid)
    if (!state) {
      const site = (this.resolver.list?.() ?? []).find(candidate => candidate.uid === uid)
      if (!site)
        throw new Error(`unknown service uid: ${uid}`)
      state = await this.startFlight(this.runtimeSite(site))
    }
    else if (state.status === 'sleeping' || (state.status === 'failed' && this.now() - state.failedAt >= this.restartDelayMs)) {
      state = await this.startFlight(state.site)
    }
    state.lastAccess = this.now()
    return this.snapshotFor(state)
  }

  /**
   * The current implicit-start gate, or `undefined` when the cap is disabled or
   * not reached. Counts services that are running or still booting, so a burst
   * of page opens cannot all slip past the limit before the first ones settle.
   */
  autoStartGate(): AutoStartGate | undefined {
    const limit = this.maxAutoStartServices
    if (!Number.isFinite(limit) || limit <= 0)
      return undefined
    let running = 0
    for (const state of this.sites.values()) {
      if (state.status === 'ready' || state.status === 'starting')
        running++
    }
    return running >= limit ? { reason: 'auto-start-limit', limit, running } : undefined
  }

  /**
   * Implicit wake addressed by uid (dedicated-listener traffic). Same contract
   * as {@link onRequest}, but honors the auto-start cap. Explicit
   * {@link startByUid} stays the uncapped path used by `rpx start` and the
   * dashboard's Start action.
   */
  async startByUidIfAllowed(uid: ServiceUid): Promise<{ snapshot: SiteSnapshot } | { gate: AutoStartGate }> {
    const gate = this.autoStartGate()
    if (gate) {
      debugLog('sites', `auto-start paused for ${uid} (${gate.running}/${gate.limit} running)`, this.verbose)
      return { gate }
    }
    return { snapshot: await this.startByUid(uid) }
  }

  private gatedStatus(host: string, gate: AutoStartGate): SiteRequestStatus {
    debugLog('sites', `auto-start paused for ${host} (${gate.running}/${gate.limit} running)`, this.verbose)
    return { kind: 'sleeping', host, gate }
  }

  adoptGeneration(uid: ServiceUid, expectedGeneration: number, generation: number): void {
    const state = this.sites.get(uid)
    if (state?.site.generation === expectedGeneration) state.site.generation = generation
  }

  async waitUntilRunning(uid: ServiceUid): Promise<SiteSnapshot> {
    const state = this.sites.get(uid)
    if (!state) throw new Error(`unknown service uid: ${uid}`)
    const deadline = Date.now() + this.startupTimeoutMs
    while (state.status === 'starting' && !this.stopped && !state.intentionalStop && this.sites.get(uid) === state) {
      if (Date.now() >= deadline) {
        this.fail(state, 'service readiness timed out')
        break
      }
      await delay(Math.min(this.pollIntervalMs, 50))
    }
    if (state.status !== 'ready' || this.sites.get(uid) !== state || this.stopped || state.intentionalStop) {
      await state.cleanup
      throw new Error(state.error ?? 'service stopped before becoming ready')
    }
    return this.snapshotFor(state)
  }

  /**
   * Join a host's current startup flight without changing its lifecycle. This
   * is used by API traffic that must keep its original request pending until
   * the existing readiness loop has published a routable service.
   */
  async waitForHostReady(host: string, signal?: AbortSignal): Promise<SiteRequestStatus> {
    const initial = await this.onRequest(host)
    if (initial.kind === 'unknown')
      throw new Error(`unknown service host: ${host}`)
    const resolved = this.resolver.resolve(host)
    const state = resolved ? this.stateForResolvedSite(resolved) : undefined
    if (!state)
      throw new Error(`service state disappeared for host: ${host}`)

    await this.waitForStateReady(state, signal)
    return { kind: 'ready', host }
  }

  /** Wait for a named service's current startup flight without extending it. */
  async waitForUidReady(uid: ServiceUid, signal?: AbortSignal): Promise<SiteSnapshot> {
    const state = this.sites.get(uid)
    if (!state)
      throw new Error(`unknown service uid: ${uid}`)
    await this.waitForStateReady(state, signal)
    return this.snapshotFor(state)
  }

  async stopByUid(uid: ServiceUid, options: { explicit: boolean }): Promise<SiteSnapshot | null> {
    const state = this.sites.get(uid)
    if (!state)
      return null
    state.intentionalStop = true
    await this.clearRuntimeOrRoutes(state)
    await this.killProcess(state)
    if (state.site.persistence === 'ephemeral' && options.explicit) {
      await this.closeListener?.(uid)
      this.sites.delete(uid)
      await this.onEphemeralSetChanged?.()
      return null
    }
    state.status = 'sleeping'
    state.handle = null
    state.routeIds = []
    if (state.site.source === 'registry' && state.site.persistence !== 'ephemeral')
      await this.markSleepingSince(state.site, new Date(this.now()).toISOString()).catch((error) => {
      debugLog('sites', `failed to record sleeping timestamp for ${uid}: ${error}`, this.verbose)
    })
    return this.snapshotFor(state)
  }

  async restartByUid(uid: ServiceUid): Promise<SiteSnapshot> {
    await this.stopByUid(uid, { explicit: false })
    return this.startByUid(uid)
  }

  /**
   * Point a discovered single-backend persistent service at another port it
   * owns, or clear the dashboard pin with `null` (re-discover and auto-pick).
   *
   * The dev process is left running: every candidate port belongs to it, so a
   * switch is a route update, not a restart. The choice is stored as the runtime
   * field `pinnedUpstreamPort`, so it survives restarts without counting as a
   * definition change; `null` clears it and returns to auto-discovery.
   */
  async pinUpstream(uid: ServiceUid, port: number | null): Promise<SiteSnapshot> {
    const state = this.sites.get(uid)
    if (!state)
      throw new Error(`unknown service uid: ${uid}`)
    const site = state.site
    if (site.source !== 'registry' || site.persistence === 'ephemeral' || !site.generation)
      throw new Error('upstream selection requires a persistent managed service')
    // A definition-fixed upstream always wins; a runtime pin on top of it would
    // silently stop working on the next start.
    if (site.upstreamPort !== undefined)
      throw new Error('upstream port is fixed by the service definition')
    if (site.selfRegisters || site.routes.length === 0)
      throw new Error('service has no routable backend to select an upstream for')
    // A dashboard pin only describes one backend; route injection still applies
    // to every route, so multi-backend sites are not pinnable.
    if (site.routes.length > 1)
      throw new Error('upstream selection is only available for single-backend services')
    if (port !== null && (!Number.isInteger(port) || port < 1 || port > 65535))
      throw new Error(`invalid upstream port: ${port}`)

    if (port === null) {
      await this.clearPinnedUpstream(state)
      if (state.handle) {
        const discovered = await this.discoverUpstreams(state.handle.pid).catch(() => [])
        if (this.sites.get(uid) === state) {
          const confirmed = discovered.filter(item => item.probed !== false)
          if (confirmed.length > 0)
            this.applyUpstreams(state, confirmed, state.autoSelectedPort)
        }
      }
    }
    else {
      // A live service must own the port it is pinned to; otherwise rpx would
      // proxy to whatever else listens there (another worktree, another app).
      if (state.handle && (state.status === 'ready' || state.status === 'starting')) {
        const owned = await this.discoverListenPorts(state.handle.pid).catch(() => null)
        if (owned === null)
          throw new Error(`cannot verify ownership of port ${port}`)
        if (!owned.includes(port))
          throw new Error(`port ${port} is not owned by this service (listening: ${owned.join(', ') || 'none'})`)
      }
      // Persist before touching memory: a failed write (stale generation, lock
      // timeout) must leave the running selection untouched.
      await this.persistUpstreamPin(state, port, port)
      site.pinnedUpstreamPort = port
      const candidates = state.upstreams.some(item => item.port === port)
        ? state.upstreams
        : [...state.upstreams, { port, kind: 'other' as UpstreamKind, selected: false, pinned: false }]
      state.upstreams = candidates.map(item => ({ ...item, selected: item.port === port, pinned: item.port === port }))
      this.applySelectedPort(state, port)
    }
    // Only a ready site has a bound upstream: publishing while starting (or
    // sleeping) would point the proxy at a port nothing listens on yet.
    if (state.status === 'ready')
      await this.publishRoutes(state)
    state.lastAccess = this.now()
    return this.snapshotFor(state)
  }

  /** Move the default route's injected port without touching the candidate list. */
  private applySelectedPort(state: SiteState, port: number): void {
    const defaultRoute = state.site.routes.find(route => normalizePathPrefix(route.path) === '/') ?? state.site.routes[0]
    if (defaultRoute)
      state.ports.set(defaultRoute.portEnv, port)
  }

  /**
   * Store (or clear) the manual upstream choice on the persistent record.
   * `updateRuntime` overwrites `from`/`pid` wholesale, so pass the live route
   * together with the pin instead of leaving them undefined. `clearRoute` is
   * used when a stale pin must stop being published before a replacement exists.
   */
  private async persistUpstreamPin(state: SiteState, port: number | null, nextPort?: number, clearRoute = false): Promise<void> {
    const site = state.site
    if (site.source !== 'registry' || site.persistence === 'ephemeral' || !site.generation)
      return
    const defaultRoute = site.routes.find(route => normalizePathPrefix(route.path) === '/') ?? site.routes[0]
    const live = (state.status === 'ready' || state.status === 'starting') && state.handle !== null
    // `nextPort` is the port this pin selects; without it the current one stays.
    const current = !clearRoute && live && defaultRoute ? (nextPort ?? state.ports.get(defaultRoute.portEnv)) : undefined
    // Records are keyed by uid; `id` is optional (a config batch may omit it).
    // `from` is only meaningful for a live process: writing it while sleeping
    // would persist a route to a dead port and block on-demand wake-ups.
    const updated = await this.updatePersistentRuntime(site.uid, site.generation, {
      from: current === undefined ? undefined : `localhost:${current}`,
      pid: live ? state.handle?.pid : undefined,
      listen: site.listen,
      pinnedUpstreamPort: port ?? undefined,
    }, { dir: this.registryDir, verbose: this.verbose })
    try {
      await this.onPersistentRuntimeUpdated?.(updated)
    }
    catch (error) {
      debugLog('sites', `failed to sync runtime update for ${site.uid}: ${error}`, this.verbose)
    }
  }

  async detachByUid(uid: ServiceUid, generation: number): Promise<void> {
    const state = this.sites.get(uid)
    if (!state || state.site.generation !== generation)
      return
    state.intentionalStop = true
    await this.clearRuntimeOrRoutes(state)
    await this.killProcess(state)
    this.sites.delete(uid)
    if (state.site.persistence === 'ephemeral') {
      await this.closeListener?.(uid)
      await this.onEphemeralSetChanged?.()
    }
  }

  /** Stop active states whose persisted definition disappeared or changed generation. */
  async reconcileDefinitions(): Promise<void> {
    for (const state of [...this.sites.values()]) {
      if (state.site.source !== 'registry')
        continue
      const current = (this.resolver.list?.() ?? []).find(site => site.uid === state.site.uid)
      if (!current || current.generation !== state.site.generation)
        await this.detachByUid(state.site.uid, state.site.generation ?? 0)
    }
  }

  private statusFor(state: SiteState): SiteRequestStatus {
    if (state.status === 'ready')
      return { kind: 'ready', host: state.site.host }
    if (state.status === 'failed')
      return { kind: 'failed', host: state.site.host, error: state.error ?? 'failed to start', logTail: this.readLogTail(state) }
    return {
      kind: 'starting',
      host: state.site.host,
      sinceMs: this.now() - state.startedAt,
      source: state.site.source,
      logTail: this.readLogTail(state, 16),
    }
  }

  /** Split HTTP/WS counters for one live site (dashboard); undefined when absent. */
  activitySnapshotFor(uid: ServiceUid): SiteActivitySnapshot | undefined {
    const state = this.sites.get(uid)
    if (!state)
      return undefined
    return { lastAccess: state.lastAccess, activeHttp: state.activeHttp, activeWebSockets: state.activeWebSockets }
  }

  activityFor(uid: ServiceUid): RouteActivity | undefined {
    const state = this.sites.get(uid)
    if (!state)
      return undefined
    const touch = () => { state.lastAccess = this.now() }
    const httpOpen = () => { state.activeConnections++; state.activeHttp++; touch() }
    const httpClose = () => {
      state.activeConnections = Math.max(0, state.activeConnections - 1)
      state.activeHttp = Math.max(0, state.activeHttp - 1)
      touch()
    }
    const websocketOpen = () => { state.activeConnections++; state.activeWebSockets++; touch() }
    const websocketClose = () => {
      state.activeConnections = Math.max(0, state.activeConnections - 1)
      state.activeWebSockets = Math.max(0, state.activeWebSockets - 1)
      touch()
    }
    return {
      httpOpen,
      httpClose,
      websocketOpen,
      websocketMessage: touch,
      websocketClose,
    }
  }

  /** Boot a site: pick ports, spawn the command, and kick off the readiness loop. */
  private async start(site: RuntimeResolvedSite): Promise<SiteState> {
    // Tell the daemon to cover this host in the dev cert now, so the splash that's
    // about to be served already has a matching certificate.
    try {
      this.onSiteActivating?.(site.host)
    }
    catch { /* best-effort cert pre-warm */ }

    const ports = new Map<string, number>()
    const discoversUpstream = canDiscoverUpstreams(site)
    if (!site.selfRegisters && !discoversUpstream) {
      // Distinct free port per env name; routes that share an env share a port.
      for (const route of site.routes) {
        if (ports.has(route.portEnv))
          continue
        const port = site.upstreamPort ?? await this.pickPort(route.defaultPort ?? 3000)
        ports.set(route.portEnv, port)
      }
    }

    const logPath = path.join(this.rpxDir, 'sites', `${site.uid}.log`)
    await fsp.mkdir(path.dirname(logPath), { recursive: true }).catch(() => {})
    await fsp.chmod(path.dirname(logPath), 0o700).catch(() => {})
    await chownToInvokingUser(path.dirname(logPath))
    const logFile = await fsp.open(logPath, 'a', 0o600)
    await logFile.close()
    await fsp.chmod(logPath, 0o600).catch(() => {})
    await chownToInvokingUser(logPath)

    // Render dependency references in env against the current registry. A
    // non-optional template whose alias cannot resolve is a hard spawn blocker
    // (the address is unknown); `${alias.helper?}` drops the key instead, and
    // ordering-only dangling dependencies never block.
    let env = this.buildEnv(site, ports)
    let startError: string | undefined
    if (site.persistence === 'persistent' && site.uid && Object.keys(site.env).length > 0) {
      try {
        const records = await this.dependencyRecordViews()
        let owner = records.find(record => record.uid === site.uid)
        if (!owner) {
          const depFields = this.dependencyFields(site.definition)
          owner = {
            uid: site.uid,
            id: site.id,
            cwd: site.dir,
            listen: site.listen,
            ...depFields,
          }
          records.push(owner)
        }
        // An optional template with no usable binding must leave the variable
        // absent, not empty: the inherited (daemon) environment may still carry
        // it, and an empty value would shadow a `.env` file the child reads.
        env = applyRenderedEnv(env, renderDependencyEnv({ owner, records, env: site.env }))
      }
      catch (error) {
        if (error instanceof UnresolvedDependencyError)
          startError = `unresolved dependency for env ${error.envKey} (${error.selector})`
        else
          throw error
      }
    }

    let handle: SiteProcessHandle | null = null
    if (!startError) {
      try {
        handle = await this.launch({ command: site.command, cwd: site.dir, env, logPath })
      }
      catch (err) {
        startError = `failed to spawn: ${(err as Error).message}`
      }
    }

    const state: SiteState = {
      site,
      status: startError ? 'failed' : 'starting',
      handle,
      ports,
      upstreams: [],
      autoSelectedPort: undefined,
      routeIds: [],
      startedAt: this.now(),
      lastAccess: this.now(),
      activeConnections: 0,
      activeHttp: 0,
      activeWebSockets: 0,
      failedAt: startError ? this.now() : 0,
      error: startError,
      logPath,
      exited: false,
      intentionalStop: false,
      ready: Promise.resolve(),
    }
    this.sites.set(site.uid, state)

    if (startError) {
      log.warn(`rpx: site ${site.host} ${startError}`)
      return state
    }

    log.info(`rpx: booting ${site.host} (${site.dir})`)
    // One exit handler for the whole lifetime: fail a site that dies before it's
    // ready, or — once it's live — drop its route so the next visit reboots it.
    handle!.exited.then(code => this.onProcessExit(state, code)).catch(() => {})
    if (discoversUpstream) {
      state.ready = this.discoverAndDriveReadiness(state).catch((err) => {
        if (this.isCurrentStartingState(state))
          this.fail(state, `upstream discovery failed: ${(err as Error).message}`)
      })
      return state
    }
    // Ports came from config (routes/env or a fixed upstreamPort): there is
    // nothing to discover, but the panel still shows which port is in use.
    // Pinned sites take the discovery path above instead, so their candidates
    // and the pin's ownership are always checked there.
    const defaultRoute = site.routes.find(route => normalizePathPrefix(route.path) === '/') ?? site.routes[0]
    const primaryPort = defaultRoute ? ports.get(defaultRoute.portEnv) : undefined
    if (primaryPort !== undefined) {
      state.upstreams = [{
        port: primaryPort,
        kind: 'other',
        selected: true,
        pinned: false,
      }]
    }
    state.ready = this.driveReadiness(state).catch((err) => {
      debugLog('sites', `readiness loop for ${site.host} threw: ${err}`, this.verbose)
      if (this.isCurrentStartingState(state))
        this.fail(state, `readiness validation failed: ${(err as Error).message}`)
    })
    return state
  }

  private startFlight(site: RuntimeResolvedSite): Promise<SiteState> {
    const current = this.startFlights.get(site.uid)
    if (current)
      return current
    const next = this.startWithDependencies(site).finally(() => this.startFlights.delete(site.uid))
    this.startFlights.set(site.uid, next)
    return next
  }

  private dependencyFields(definition: RuntimeResolvedSite['definition']): { dependsOn?: NormalizedManagedServiceInput['dependsOn'], dependsOnSelector?: NormalizedManagedServiceInput['dependsOnSelector'] } {
    if (!('dependsOn' in definition) && !('dependsOnSelector' in definition))
      return {}
    const fields = definition as Partial<NormalizedManagedServiceInput>
    return { dependsOn: fields.dependsOn, dependsOnSelector: fields.dependsOnSelector }
  }

  /**
   * Record views for dependency resolution: persisted records plus any
   * resolver-provided sites that have no persisted file yet (tests / config
   * parameter collections). Persisted records win for the same uid.
   */
  private async dependencyRecordViews(): Promise<DependencyRecordView[]> {
    let records: DependencyRecordView[] = []
    try {
      records = (await readAll(this.registryDir, this.verbose)) as unknown as DependencyRecordView[]
    }
    catch {
      records = []
    }
    const known = new Set(records.map(record => record.uid))
    for (const resolved of this.resolver.list?.() ?? []) {
      if (!resolved.uid || known.has(resolved.uid))
        continue
      known.add(resolved.uid)
      const definition = resolved.definition
      const depFields = definition ? this.dependencyFields(definition) : {}
      records.push({
        uid: resolved.uid,
        id: resolved.id,
        to: resolved.publicEntry?.to,
        cwd: resolved.dir,
        listen: definition?.listen === false ? false : (definition?.listen ?? resolved.listen),
        ...depFields,
      })
    }
    return records
  }

  /**
   * Boot dependency services before this site. The dependency closure is
   * spawned in topological order; readiness is not awaited and a dependency
   * failure does not block the dependent, but a cycle in the effective graph
   * is rejected outright (otherwise the start flights would deadlock).
   */
  private async ensureDependencies(site: RuntimeResolvedSite): Promise<void> {
    if (site.persistence === 'ephemeral' || !site.uid)
      return

    const records = await this.dependencyRecordViews()
    const owner = records.find(record => record.uid === site.uid)
    if (!owner)
      return
    const hasEdges = (owner.dependsOn?.length ?? 0) > 0 || (owner.dependsOnSelector?.length ?? 0) > 0
    if (!hasEdges)
      return

    const order = dependencyStartupOrder(site.uid, records)
      .filter(uid => uid !== site.uid)

    for (const depUid of order) {
      const existing = this.sites.get(depUid)
      // Ready, currently booting, or intentionally running states do not need
      // another spawn; sleeping/failed deps must be (re)started before the owner.
      if (existing && (existing.status === 'ready' || existing.status === 'starting'))
        continue
      const depSite = (this.resolver.list?.() ?? []).find(candidate => candidate.uid === depUid)
      if (depSite)
        await this.startFlight(this.runtimeSite(depSite)).catch(() => { /* weak guarantee: dependent spawns anyway */ })
    }
  }

  private async startWithDependencies(site: RuntimeResolvedSite): Promise<SiteState> {
    await this.ensureDependencies(site)
    return this.start(site)
  }

  /**
   * Watch the child's HTTP ports until the set is stable, then pick the one
   * that looks like the app and drive readiness against it.
   *
   * A dev command may open several HTTP ports (a plugin's companion server,
   * an API, docs). Auxiliary servers usually bind first, so the first non-empty
   * poll is not trustworthy: keep polling until the set repeats and either an
   * HTML backend showed up or the settle window elapsed. A pin is preferred
   * when the child owns it, but the candidate list still comes from discovery.
   */
  private async discoverAndDriveReadiness(state: SiteState): Promise<void> {
    const deadline = this.now() + this.startupTimeoutMs
    let settleDeadline = this.now() + this.upstreamSettleMs
    let pinDeadline = Math.min(this.now() + this.pinOwnershipTimeoutMs, deadline)
    let previousKey: string | null = null
    let previousPin = state.site.pinnedUpstreamPort
    let latest: DiscoveredPort[] = []
    let pinOwned = false
    const alive = () => this.isCurrentStartingState(state)

    while (this.now() < deadline && alive()) {
      const handle = state.handle
      if (!handle)
        return
      latest = await this.discoverUpstreams(handle.pid)
      if (!alive())
        return
      const pin = state.site.pinnedUpstreamPort
      if (pin !== previousPin) {
        // A pin applied while starting gets a fresh ownership window.
        previousPin = pin
        pinDeadline = Math.min(this.now() + this.pinOwnershipTimeoutMs, deadline)
        settleDeadline = this.now() + this.upstreamSettleMs
        previousKey = null
      }
      pinOwned = false
      if (pin !== undefined) {
        const ownership = await this.pinOwnership(state, pin)
        if (!alive())
          return
        if (state.site.pinnedUpstreamPort !== pin)
          continue
        if (ownership === 'owned') {
          pinOwned = true
        }
        else if (ownership === 'foreign' || this.now() >= pinDeadline) {
          log.warn(`rpx: ${state.site.host} pinned upstream ${pin} is not owned by its process; re-discovering`)
          await this.clearPinnedUpstream(state, pin)
          if (!alive())
            return
          settleDeadline = this.now() + this.upstreamSettleMs
          previousKey = null
          previousPin = undefined
          continue
        }
        else {
          // Not bound yet (or unverifiable): keep waiting; never publish an
          // unowned pin just because some other port already answered.
          previousKey = null
          await delay(this.pollIntervalMs)
          continue
        }
      }
      const confirmed = latest.filter(item => item.probed !== false)
      const key = latest.map(item => `${item.port}:${item.kind}:${item.probed === false ? 'u' : 'c'}`).join(',')
      const stable = confirmed.length > 0 && key === previousKey
      previousKey = key
      const settled = this.now() >= settleDeadline
      const decisive = isDecisive(confirmed, state.site.serviceType)
      if (stable && (pinOwned || decisive || settled))
        break
      // Only settle with a confirmed HTTP listener: a list of unprobed TCP
      // listeners (all probes failed) must keep polling instead of locking onto
      // a non-HTTP port.
      await delay(this.pollIntervalMs)
    }
    if (!alive())
      return
    // A pin that never became owned by the deadline must not be published.
    const pin = state.site.pinnedUpstreamPort
    if (pin !== undefined) {
      const ownership = await this.pinOwnership(state, pin)
      if (!alive())
        return
      if (ownership !== 'owned' && state.site.pinnedUpstreamPort === pin)
        await this.clearPinnedUpstream(state, pin)
      if (!alive())
        return
    }
    const confirmed = latest.filter(item => item.probed !== false)
    if (confirmed.length === 0 && state.site.pinnedUpstreamPort === undefined) {
      this.fail(state, `did not discover an HTTP listener within ${Math.round(this.startupTimeoutMs / 1000)}s`)
      return
    }
    this.applyUpstreams(state, confirmed)
    await this.driveReadiness(state)
  }

  /**
   * Record the discovered candidates and point the default route at the pinned
   * port when present, else the best backend: HTML for `web` services, JSON for
   * `api` services, lowest port on a tie.
   */
  private applyUpstreams(state: SiteState, candidates: DiscoveredPort[], preferredPort?: number): number | undefined {
    const defaultRoute = state.site.routes.find(route => normalizePathPrefix(route.path) === '/') ?? state.site.routes[0]
    if (!defaultRoute)
      return undefined
    const pinnedPort = state.site.pinnedUpstreamPort
    const port = pinnedPort ?? selectUpstreamPort(candidates, state.site.serviceType, preferredPort)
    if (port === undefined)
      return undefined
    // Keep the pinned port in the list even when discovery cannot classify it
    // (a raw WS/TCP upstream), so the panel can still show and reset it.
    const effective = pinnedPort !== undefined && !candidates.some(item => item.port === pinnedPort)
      ? [...candidates, { port: pinnedPort, kind: 'other' as UpstreamKind }]
      : candidates
    state.ports.set(defaultRoute.portEnv, port)
    if (pinnedPort === undefined)
      state.autoSelectedPort = port
    state.upstreams = effective.map(item => ({
      port: item.port,
      kind: item.kind,
      selected: item.port === port,
      pinned: pinnedPort !== undefined && item.port === pinnedPort,
    }))
    const summary = effective.map(item => `${item.port}${item.kind === 'web' ? ' (web)' : item.kind === 'json' ? ' (json)' : ''}`).join(', ')
    log.info(`rpx: ${state.site.host} upstream ${port} of ${summary}`)
    return port
  }

  /**
   * Positive ownership proof for a pin: the child currently owns `pin`
   * ('owned'), another process answers on it ('foreign'), or it is not bound
   * yet / cannot be checked ('pending'). Only 'owned' allows using the pin.
   */
  private async pinOwnership(state: SiteState, pin: number): Promise<'owned' | 'foreign' | 'pending'> {
    const handle = state.handle
    if (!handle)
      return 'pending'
    const owned = await this.discoverListenPorts(handle.pid).catch(() => null)
    if (owned === null)
      return 'pending'
    if (owned.includes(pin))
      return 'owned'
    if (!(await this.probePinnedPort(pin).catch(() => false)))
      return 'pending'
    // The child may have bound the port between the scan and the connectivity
    // probe; confirm with a fresh scan before calling it foreign.
    const again = await this.discoverListenPorts(handle.pid).catch(() => null)
    if (again === null)
      return 'pending'
    return again.includes(pin) ? 'owned' : 'foreign'
  }

  /**
   * Watch the live process after boot. A pinned site gets its pin re-checked
   * and its candidate list refreshed; a non-pinned site keeps looking until a
   * decisive backend appears (a cold app can bind after a companion server).
   */
  private async watchUpstreams(state: SiteState): Promise<void> {
    if (!state.handle || !canDiscoverUpstreams(state.site))
      return
    const alive = () => !this.stopped && !state.exited && !state.intentionalStop && state.status === 'ready'
      && this.sites.get(state.site.uid) === state && state.handle !== null

    const watchedPin = state.site.pinnedUpstreamPort
    if (watchedPin !== undefined) {
      await delay(this.upstreamWatchIntervalMs)
      if (!alive())
        return
      if (state.site.pinnedUpstreamPort !== watchedPin)
        return
      const ownership = await this.pinOwnership(state, watchedPin)
      if (!alive())
        return
      if (state.site.pinnedUpstreamPort !== watchedPin)
        return
      if (ownership === 'owned') {
        // The pin is still ours. Fill the candidate list with real kinds
        // without moving the selected port.
        const discovered = await this.discoverUpstreams(state.handle!.pid).catch(() => [])
        if (!alive())
          return
        if (state.site.pinnedUpstreamPort !== watchedPin)
          return
        const confirmed = discovered.filter(item => item.probed !== false)
        if (confirmed.length > 0)
          this.applyUpstreams(state, confirmed, state.autoSelectedPort)
        return
      }
      if (ownership !== 'foreign')
        return
      log.warn(`rpx: ${state.site.host} pinned upstream ${watchedPin} is not owned by its process; re-discovering`)
      await this.clearPinnedUpstream(state, watchedPin)
      if (!alive())
        return
      const discovered = await this.discoverUpstreams(state.handle!.pid).catch(() => [])
      if (!alive())
        return
      const confirmed = discovered.filter(item => item.probed !== false)
      if (confirmed.length === 0) {
        this.fail(state, `pinned upstream ${watchedPin} is no longer owned and no HTTP listener was found`)
        return
      }
      this.applyUpstreams(state, confirmed, state.autoSelectedPort)
      await this.publishRoutes(state)
      if (!alive())
        return
    }

    // Real clock: the loop sleeps on real timers, so an injected test clock must
    // not be able to make it unbounded.
    const deadline = Date.now() + this.upstreamUpgradeWindowMs
    while (Date.now() < deadline) {
      await delay(this.upstreamWatchIntervalMs)
      if (!alive())
        return
      // A manual choice made while we were watching wins: stop upgrading.
      if (state.site.pinnedUpstreamPort !== undefined)
        return
      const handle = state.handle
      if (!handle)
        return
      const discovered = await this.discoverUpstreams(handle.pid).catch(() => [])
      if (!alive())
        return
      if (state.site.pinnedUpstreamPort !== undefined)
        return
      const confirmed = discovered.filter(item => item.probed !== false)
      if (confirmed.length === 0)
        continue
      const selected = state.upstreams.find(item => item.selected)
      if (selected && isDecisiveKind(selected.kind, state.site.serviceType)) {
        this.refreshCandidates(state, confirmed)
        return
      }
      if (isDecisive(confirmed, state.site.serviceType)) {
        const previous = selected?.port
        const applied = this.applyUpstreams(state, confirmed, state.autoSelectedPort)
        if (applied !== undefined && applied !== previous) {
          log.info(`rpx: ${state.site.host} upstream ${applied} replaces ${previous ?? '-'} (app appeared after boot)`)
          await this.publishRoutes(state)
          if (!alive())
            return
        }
        return
      }
      this.refreshCandidates(state, confirmed)
    }
  }

  /** Keep the candidate list current without moving the selected port. */
  private refreshCandidates(state: SiteState, discovered: DiscoveredPort[]): void {
    const selected = state.upstreams.find(item => item.selected)?.port
    if (selected === undefined || !discovered.some(item => item.port === selected))
      return
    state.upstreams = discovered.map(item => ({
      port: item.port,
      kind: item.kind,
      selected: item.port === selected,
      pinned: state.site.pinnedUpstreamPort !== undefined && item.port === state.site.pinnedUpstreamPort,
    }))
  }

  /**
   * Clear the dashboard pin in memory and on the persistent record, with no
   * route (the caller publishes a replacement when one exists).
   */
  private async clearPinnedUpstream(state: SiteState, expectedPin?: number): Promise<boolean> {
    const pin = state.site.pinnedUpstreamPort
    if (pin === undefined || (expectedPin !== undefined && pin !== expectedPin))
      return false
    state.site.pinnedUpstreamPort = undefined
    state.upstreams = state.upstreams.map(item => ({ ...item, pinned: false }))
    await this.persistUpstreamPin(state, null, undefined, true)
    return true
  }

  private async onProcessExit(state: SiteState, code: number | null): Promise<void> {
    state.exited = true
    if (this.stopped || state.intentionalStop || this.sites.get(state.site.uid) !== state)
      return
    if (state.status === 'ready') {
      log.warn(`rpx: ${state.site.host} exited${code !== null ? ` (code ${code})` : ''} — will reboot on next request`)
      this.sites.delete(state.site.uid)
      await this.clearRuntimeOrRoutes(state)
    }
    else if (state.status === 'starting') {
      this.fail(state, `process exited${code !== null ? ` with code ${code}` : ''} before becoming ready`)
    }
  }

  private isCurrentStartingState(state: SiteState): boolean {
    return !this.stopped && !state.intentionalStop && !state.exited && state.status === 'starting' && this.sites.get(state.site.uid) === state
  }

  private async waitForStateReady(state: SiteState, signal?: AbortSignal): Promise<void> {
    // `state.ready` is settled by the one existing readiness loop. That loop
    // owns the deadline based on this state's startedAt, so a new caller cannot
    // extend it by arriving later. Race only this caller's wait with abort; do
    // not cancel the shared readiness flight.
    await withAbort(state.ready, signal)
    if (state.status !== 'ready' || this.sites.get(state.site.uid) !== state)
      throw new Error(state.error ?? 'service stopped before becoming ready')
  }

  /** Probe the ready gate, publish routes, and flip the site to `ready` (or `failed`). */
  private async driveReadiness(state: SiteState): Promise<void> {
    const { site } = state
    const deadline = this.now() + this.startupTimeoutMs

    const ready = site.listen === false
      ? () => true
      : site.selfRegisters
      ? () => this.isHostRoutable(site.host)
      : await this.makeGateProbe(site, state.ports)

    while (this.now() < deadline && !this.stopped) {
      // `onProcessExit` fails/clears the state if the process died; stop probing.
      if (!this.isCurrentStartingState(state))
        return
      const isReady = await ready()
      if (!this.isCurrentStartingState(state))
        return
      if (isReady) {
        if (site.listen && site.listen.port === 'upstream' && state.handle && site.upstreamPort)
          await this.assertSameNumberUpstreamIsLoopback(state.handle.pid, site.upstreamPort, site.listen.resolvedAddress ?? String(site.listen.address ?? ''))
        if (!this.isCurrentStartingState(state))
          return
        await this.publishRoutes(state)
        if (this.isCurrentStartingState(state)) {
          state.status = 'ready'
          // Idle time starts when the site can serve, not when the boot began:
          // a slow discovery window must not count against the idle timeout.
          state.lastAccess = this.now()
          log.success(`rpx: ${site.host} ready`)
          // Aux servers bind early and cold dev servers bind late: keep watching
          // for a better upstream and re-check a pinned port's ownership.
          void this.watchUpstreams(state).catch(() => {})
        }
        return
      }
      await delay(this.pollIntervalMs)
    }

    // The loop also exits when `stopAll()` flips `stopped`, which is a
    // deliberate shutdown rather than a timeout. Falling through to `fail()`
    // there logged "did not become ready within 120s" for every site that was
    // still booting, on every shutdown — a failure that never happened, and a
    // second teardown on top of the one `stop()` is already running.
    if (this.stopped)
      return

    if (this.isCurrentStartingState(state))
      this.fail(state, `did not become ready within ${Math.round(this.startupTimeoutMs / 1000)}s`)
  }

  /** A predicate that's true once every ready-gate backend's port answers. */
  private async makeGateProbe(site: ResolvedSite, ports: Map<string, number>): Promise<() => Promise<boolean>> {
    const gatePorts = site.routes
      .filter(r => r.readyGate ?? (normalizePathPrefix(r.path) === '/'))
      .map(r => ports.get(r.portEnv))
      .filter((p): p is number => typeof p === 'number')
    // No explicit gate (e.g. all backends opted out) → gate on every port.
    const probePorts = gatePorts.length > 0 ? gatePorts : [...ports.values()]
    return async () => {
      for (const port of probePorts) {
        if (!(await this.probePort(port)))
          return false
      }
      return probePorts.length > 0
    }
  }

  /**
   * Write the registry entry for a ready rpx-managed site (host → frontend port,
   * with `pathRewrites` for the other backends), then wait for the daemon's table
   * to pick it up so the triggering request can be retried seamlessly.
   */
  private async publishRoutes(state: SiteState): Promise<void> {
    const { site, ports } = state
    // Never (re)publish a route after a stop / shutdown or while the state is
    // no longer live; an in-flight watcher can otherwise resurrect a dead route.
    if (this.stopped || state.exited || state.intentionalStop)
      return
    if (state.status !== 'ready' && !this.isCurrentStartingState(state))
      return
    if (this.publishRuntimeCallback) {
      await this.publishRuntimeCallback(site, { pid: state.handle?.pid, ports: Object.fromEntries(ports) })
      return
    }
    if (site.source === 'config')
      return
    if (site.source === 'registry' && site.generation && site.listen === false && site.id) {
      await this.updateManagedRuntime(site.id, {
        generation: site.generation,
        pid: state.handle?.pid,
        listen: false,
      }, this.registryDir, this.verbose)
      state.routeIds = [site.id]
      return
    }
    if (site.selfRegisters || site.routes.length === 0 || !site.id)
      return

    const defaultRoute = site.routes.find(r => normalizePathPrefix(r.path) === '/') ?? site.routes[0]
    const fromPort = ports.get(defaultRoute.portEnv)
    if (fromPort === undefined)
      return

    const pathRewrites: PathRewrite[] = []
    for (const route of site.routes) {
      if (route === defaultRoute)
        continue
      const port = ports.get(route.portEnv)
      if (port === undefined)
        continue
      pathRewrites.push({
        from: normalizePathPrefix(route.path),
        to: `localhost:${port}`,
        stripPrefix: route.stripPrefix ?? false,
      })
    }

    const entry: RegistryEntry = {
      id: site.id,
      from: `localhost:${fromPort}`,
      to: site.listen ? undefined : site.host,
      cwd: site.dir,
      createdAt: new Date(this.now()).toISOString(),
      pathRewrites: pathRewrites.length > 0 ? pathRewrites : undefined,
      // Owned by the site process: if the dev server dies, the daemon's PID-GC
      // reaps this route automatically (we also remove it explicitly on idle).
      pid: state.handle?.pid,
      listen: site.listen || undefined,
    }
    if (site.source === 'registry' && site.generation) {
      await this.updateManagedRuntime(site.id, {
        generation: site.generation,
        from: entry.from,
        pid: entry.pid,
        to: site.listen ? undefined : site.host,
        listen: site.listen,
      }, this.registryDir, this.verbose)
    }
    else {
      await this.writeEntry(entry, this.registryDir, this.verbose)
    }
    state.routeIds = [site.id]

    // Give the daemon's registry watcher a moment to fold the entry into its
    // routing table, so the request that triggered the boot retries into a live
    // route instead of bouncing off the splash again.
    const tableDeadline = this.now() + 2_000
    while (this.now() < tableDeadline && !this.isHostRoutable(site.host)) {
      await delay(50)
    }
  }

  private fail(state: SiteState, error: string): void {
    state.status = 'failed'
    state.error = error
    state.failedAt = this.now()
    log.warn(`rpx: site ${state.site.host} failed — ${error}`)
    // Tear the process down so a retry starts clean.
    state.cleanup = this.killProcess(state)
    if (state.site.source === 'registry' && state.site.persistence !== 'ephemeral')
      void this.markSleepingSince(state.site, new Date(this.now()).toISOString()).catch(() => {})
  }

  statusById(id: string): SiteRequestStatus {
    const state = [...this.sites.values()].find(candidate => candidate.site.id === id)
    return state ? this.statusFor(state) : { kind: 'unknown' }
  }

  /**
   * Discovered upstream candidates for a site, for the dashboard DTO.
   *
   * Deliberately not part of {@link SiteSnapshot}: the control status payload is
   * a strictly validated CLI/daemon contract, and adding a field there breaks
   * older CLIs (they reject the whole status and their commands time out).
   */
  upstreamsFor(uid: ServiceUid): UpstreamCandidate[] {
    const state = this.sites.get(uid)
    return state ? state.upstreams.map(item => ({ ...item })) : []
  }

  /** Build the child env: process env + site env + injected ports. */
  private buildEnv(site: ResolvedSite, ports: Map<string, number>): Record<string, string> {
    const env: Record<string, string> = {}
    for (const [k, v] of Object.entries(process.env)) {
      if (typeof v === 'string')
        env[k] = v
    }
    if (process.env.SUDO_USER && typeof process.getuid === 'function' && process.getuid() === 0) {
      env.USER = process.env.SUDO_USER
      env.LOGNAME = process.env.SUDO_USER
      const passwd = (() => { try { return readFileSync('/etc/passwd', 'utf8') } catch { return '' } })()
      const line = passwd.split('\n').find(l => l.startsWith(`${process.env.SUDO_USER}:`))
      if (line) {
        const home = line.split(':')[5]
        if (home) env.HOME = home
      }
    }
    Object.assign(env, site.env)
    for (const [name, port] of ports)
      env[name] = String(port)
    env.RPX_SITE_HOST = site.host
    env.RPX_SITE_URL = `https://${site.host}`
    return env
  }

  private readLogTail(state: SiteState, lines = 40): string {
    const MAX_TAIL_BYTES = 16 * 1024
    let fd: number | null = null
    try {
      fd = openSync(state.logPath, 'r')
      const size = fstatSync(fd).size
      if (size === 0)
        return ''
      const readLen = Math.min(size, MAX_TAIL_BYTES)
      const buf = Buffer.allocUnsafe(readLen)
      const bytesRead = readSync(fd, buf, 0, readLen, size - readLen)
      const text = buf.toString('utf8', 0, bytesRead)
      return text.split('\n').slice(-lines).join('\n').trim()
    }
    catch {
      return ''
    }
    finally {
      if (fd !== null) {
        try { closeSync(fd) } catch { /* ignore */ }
      }
    }
  }

  /** Stop one site: remove its published routes, then kill its process group. */
  async stop(host: string): Promise<void> {
    const state = [...this.sites.values()].find(candidate => candidate.site.host === host)
    if (!state)
      return
    this.sites.delete(state.site.uid)
    // Deregister the route first so the daemon stops handing traffic to a process
    // we're about to kill (a stale route → connection-refused → 502 window).
    await this.clearRuntimeOrRoutes(state)
    await this.killProcess(state)
    log.info(`rpx: stopped ${host}`)
  }

  private async clearRuntimeOrRoutes(state: SiteState): Promise<void> {
    if (this.clearRuntimeAndRoutesCallback) {
      await this.clearRuntimeAndRoutesCallback(state.site)
      return
    }
    if (state.site.source === 'registry' && state.site.generation && state.site.id) {
      await this.updateManagedRuntime(state.site.id, { generation: state.site.generation }, this.registryDir, this.verbose)
      return
    }
    for (const id of state.routeIds)
      await this.removeEntry(id, this.registryDir, this.verbose).catch(() => {})
  }

  private async killProcess(state: SiteState): Promise<void> {
    const handle = state.handle
    if (!handle)
      return
    state.handle = null
    try {
      handle.stop('SIGTERM')
    }
    catch { /* already gone */ }
    const timer = setTimeout(() => {
      try {
        handle.stop('SIGKILL')
      }
      catch { /* already gone */ }
    }, this.killGraceMs)
    if (typeof timer.unref === 'function')
      timer.unref()
    await Promise.race([handle.exited.catch(() => {}), delay(this.killGraceMs + 500)])
    clearTimeout(timer)
  }

  /** Stop sites idle past their timeout. */
  private async reapIdle(): Promise<void> {
    if (this.stopped)
      return
    const now = this.now()
    for (const site of this.resolver.list?.() ?? []) {
      if (site.source !== 'registry' || !site.uid)
        continue
      const reapKey = `${site.uid}:${site.generation ?? 0}`
      if (this.reapedDefinitions.has(reapKey))
        continue
      const active = this.sites.get(site.uid)
      const checkCwd = site.checkCwdOnIdle ?? this.checkCwdOnIdleDefault
      if (checkCwd) {
        const exists = await fsp.stat(site.dir).then(stat => stat.isDirectory()).catch(() => false)
        if (!exists) {
          this.reapedDefinitions.add(reapKey)
          await this.stopByUid(site.uid, { explicit: true })
          try {
            if (site.generation)
              await this.removePersistentService(site.uid, site.generation, { dir: this.registryDir, verbose: this.verbose })
            else if (site.id)
              await this.removeEntry(site.id, this.registryDir, this.verbose)
          }
          catch {
            this.reapedDefinitions.delete(reapKey)
          }
          continue
        }
      }
      // Long-idle definition GC: only definitions that are genuinely sleeping
      // (no supervised running/starting process) and carry a sleeping timestamp.
      if (this.reapIdleDefinitions && site.persistence !== 'ephemeral'
        && (!active || active.status === 'sleeping') && site.sleepingSinceAt) {
        const sleptAt = Date.parse(site.sleepingSinceAt)
        if (Number.isFinite(sleptAt) && now - sleptAt > this.reapIdleDefinitionsAfterMs) {
          this.reapedDefinitions.add(reapKey)
          await this.stopByUid(site.uid, { explicit: true })
          try {
            if (site.generation)
              await this.removePersistentService(site.uid, site.generation, { dir: this.registryDir, verbose: this.verbose })
            else if (site.id)
              await this.removeEntry(site.id, this.registryDir, this.verbose)
          }
          catch {
            this.reapedDefinitions.delete(reapKey)
          }
        }
      }
    }
    for (const [uid, state] of this.sites) {
      const idle = state.site.idleTimeoutMs
      if (idle <= 0)
        continue
      const idleFor = now - state.lastAccess
      // A still-booting site only reaps once it has also blown the startup budget.
      if (state.activeConnections === 0 && idleFor > idle
        && (state.status !== 'starting' || now - state.startedAt > this.startupTimeoutMs)) {
        debugLog('sites', `reaping ${uid} (idle ${Math.round(idleFor / 1000)}s)`, this.verbose)
        await this.stopByUid(uid, { explicit: false })
      }
    }
  }

  /** A snapshot of every supervised site, for status output. */
  list(): SiteSnapshot[] {
    const now = this.now()
    return [...this.sites.values()].map(s => this.snapshotFor(s))
  }

  private snapshotFor(s: SiteState): SiteSnapshot {
    const now = this.now()
    return {
      uid: s.site.uid,
      persistence: s.site.persistence,
      state: s.status === 'ready' ? 'running' : s.status,
      id: s.site.id,
      host: s.site.host,
      dir: s.site.dir,
      source: s.site.source,
      status: s.status,
      pid: s.handle?.pid ?? null,
      ports: Object.fromEntries(s.ports),
      uptimeMs: now - s.startedAt,
      idleMs: now - s.lastAccess,
      activeConnections: s.activeConnections,
      error: s.error,
    }
  }

  /** Stop the reaper and every running site (daemon shutdown). */
  async stopAll(): Promise<void> {
    this.stopped = true
    clearInterval(this.reaper)
    if (this.startFlights.size > 0)
      await Promise.allSettled([...this.startFlights.values()])
    const states = [...this.sites.values()]
    const outcomes = await Promise.all(states.map(state => this.shutdownState(state)))
    this.sites.clear()
    this.startFlights.clear()
    const failures = outcomes.flatMap(result => result)
    if (failures.length > 0)
      throw new AggregateError(failures, `site supervisor shutdown failed: ${failures.map(error => error.message).join('; ')}`)
  }

  async reapIdleNow(): Promise<void> {
    await this.reapIdle()
  }

  private siteFromDefinition(uid: ServiceUid, definition: NormalizedManagedServiceInput, persistence: ServicePersistence): RuntimeResolvedSite {
    const selfRegisters = definition.selfRegisters === true
    const routes = selfRegisters ? [] : definition.routes ?? [{ path: '/', portEnv: 'PORT', defaultPort: definition.upstreamPort ?? 3000, readyGate: true }]
    const host = definition.to ?? definition.id ?? uid
    const id = definition.id
    return {
      uid, persistence, definition, publicEntry: { id, to: definition.to, listen: definition.listen } as ResolvedSite['publicEntry'],
      host, id, dir: definition.cwd, command: definition.command, env: { ...(definition.env ?? {}) }, routes, selfRegisters,
      idleTimeoutMs: definition.idleTimeoutMs, source: 'registry', checkCwdOnIdle: definition.checkCwdOnIdle,
      upstreamPort: definition.upstreamPort, listen: definition.listen,
      listenPortStart: definition.listenPortStart,
    }
  }

  /** Config entries are parameter collections; runtime allocation happens only here. */
  private runtimeSite(site: ResolvedSite): RuntimeResolvedSite {
    if (site.uid && site.persistence && site.definition)
      return site as RuntimeResolvedSite
    return {
      ...site,
      uid: this.generateUid(),
      persistence: 'ephemeral',
      definition: {
        id: site.id, to: site.host, cwd: site.dir, command: Array.isArray(site.command) ? site.command : ['sh', '-c', site.command],
        env: site.env, idleTimeoutMs: site.idleTimeoutMs, checkCwdOnIdle: site.checkCwdOnIdle,
        upstreamPort: site.upstreamPort, listenPortStart: site.listenPortStart, routes: site.routes, selfRegisters: site.selfRegisters, listen: site.listen,
      } as NormalizedManagedServiceInput,
    }
  }

  private stateForResolvedSite(site: ResolvedSite): SiteState | undefined {
    return site.uid
      ? this.sites.get(site.uid)
      : [...this.sites.values()].find(state => state.site.source !== 'registry' && state.site.host === site.host)
  }

  private async shutdownState(state: SiteState): Promise<Error[]> {
    state.intentionalStop = true
    const failures: Error[] = []
    const recordFailure = (error: unknown) => {
      failures.push(error instanceof Error ? error : new Error(String(error)))
    }

    try {
      await this.clearRuntimeOrRoutes(state)
    }
    catch (error) {
      recordFailure(error)
    }
    try {
      await this.killProcess(state)
    }
    catch (error) {
      recordFailure(error)
    }
    if (state.site.persistence === 'ephemeral') {
      try {
        await this.closeListener?.(state.site.uid)
      }
      catch (error) {
        recordFailure(error)
      }
    }
    return failures
  }
}

function delay(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function abortError(): Error {
  return new DOMException('The operation was aborted', 'AbortError')
}

function withAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (signal?.aborted)
    return Promise.reject(abortError())
  return new Promise((resolve, reject) => {
    const abort = () => {
      signal?.removeEventListener('abort', abort)
      reject(abortError())
    }
    promise.then(value => {
      signal?.removeEventListener('abort', abort)
      resolve(value)
    }, error => {
      signal?.removeEventListener('abort', abort)
      reject(error)
    })
    signal?.addEventListener('abort', abort, { once: true })
  })
}

/**
 * Default readiness probe: an HTTP GET to the port that resolves `true` on ANY
 * response (200, 404, 500 — we only care that the server is *fielding* requests,
 * not what it answers). A plain TCP probe is fooled by dev servers (stx,
 * bun-router, Vite) that hold the socket in LISTEN for a moment — or while the
 * first request compiles — before the handler is wired, which would publish the
 * route too early and bounce the first real request off a 502.
 */
async function probeHttpOrigin(url: string): Promise<boolean> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 2000)
  if (typeof timer.unref === 'function')
    timer.unref()
  try {
    const res = await fetch(url, { signal: controller.signal, redirect: 'manual' })
    await res.body?.cancel().catch(() => {})
    return true
  }
  catch {
    return false
  }
  finally {
    clearTimeout(timer)
  }
}

async function defaultReadinessProbe(port: number): Promise<boolean> {
  if (await probeHttpOrigin(`http://127.0.0.1:${port}/`))
    return true
  return probeHttpOrigin(`http://[::1]:${port}/`)
}

function rotateLogIfOversized(logPath: string): void {
  try {
    if (statSync(logPath).size >= MAX_SITE_LOG_BYTES)
      renameSync(logPath, `${logPath}.1`)
  }
  catch { /* file missing or cannot rotate */ }
}

function isCrossSiteSubresource(request: Request): boolean {
  const fetchSite = request.headers.get('sec-fetch-site')?.toLowerCase()
  if (fetchSite !== 'cross-site')
    return false
  const fetchMode = request.headers.get('sec-fetch-mode')?.toLowerCase()
  return fetchMode !== 'navigate'
}

/**
 * Default launcher: spawn the dev command via a shell in its own process group,
 * append output to the per-site log. When the daemon runs as root (it self-elevated
 * to bind :443), drop to the invoking user (`SUDO_UID`/`SUDO_GID`) so the dev
 * server's files aren't created root-owned.
 */
function makeDefaultLauncher(verbose: boolean): SiteLauncher {
  const drop = privilegeDrop()
  return async ({ command, cwd, env, logPath }) => {
    const isRoot = process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() === 0
    if (isRoot && !drop && process.env.RPX_ALLOW_ROOT_SITES !== '1')
      throw new Error('refusing to spawn on-demand site as root without SUDO_UID/SUDO_GID (set RPX_ALLOW_ROOT_SITES=1 to override)')
    rotateLogIfOversized(logPath)
    const fd = openSync(logPath, 'a', 0o640)
    if (drop) {
      try { fchownSync(fd, drop.uid, drop.gid) } catch { /* best-effort */ }
    }
    let fdOpen = true
    const closeLog = () => {
      if (!fdOpen)
        return
      fdOpen = false
      closeSync(fd)
    }
    try {
      const argv = Array.isArray(command) ? command : ['sh', '-c', command]
      const child = spawn(argv[0]!, argv.slice(1), {
        cwd,
        env,
        detached: true,
        stdio: ['ignore', fd, fd],
        ...(drop ? { uid: drop.uid, gid: drop.gid } : {}),
      })
      const pid = await new Promise<number>((resolve, reject) => {
        const onError = (error: Error) => reject(error)
        child.once('error', onError)
        child.once('spawn', () => {
          child.off('error', onError)
          if (child.pid === undefined)
            reject(new Error('spawn returned no pid'))
          else
            resolve(child.pid)
        })
      })
      const exited = new Promise<number | null>((resolve) => {
        child.once('exit', (code) => { resolve(code) })
        child.once('error', () => { resolve(null) })
      }).finally(closeLog)
      debugLog('sites', `spawned managed site pid ${pid} (cwd ${cwd})`, verbose)
      return {
        pid,
        exited,
        stop: (signal = 'SIGTERM') => {
          // Negative pid → signal the whole process group (dev servers fork
          // children: frontend/api/docs). Fall back to the leader if that fails.
          try {
            process.kill(-pid, signal)
          }
          catch {
            try {
              child.kill(signal)
            }
            catch { /* already gone */ }
          }
        },
      }
    }
    catch (err) {
      closeLog()
      throw err
    }
  }
}

/** uid/gid to drop to when running elevated, or `null` when not applicable. */
function privilegeDrop(): { uid: number, gid: number } | null {
  return invokingUser()
}
