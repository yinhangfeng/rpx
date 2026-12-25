/**
 * Pure builders for the dashboard's HTTP JSON contract.
 *
 * The web DTO is intentionally a new explicit shape (with its own validators)
 * rather than a leak of the file-control `ServiceView`: the UI is a stable
 * surface and must not change when daemon-control request versions evolve.
 */
import type { DedicatedListenerSnapshot } from './dedicated-listeners'
import type { DependencyEnvProjection } from './dependency-env'
import type { RegistryEntry } from './registry'
import type { SiteActivitySnapshot } from './site-activity'
import type { AutoStartGate } from './site-supervisor'
import { isLoopbackBindAddress, isWildcardBindAddress } from './dedicated-listeners'

export type DashboardServiceState = 'sleeping' | 'starting' | 'running' | 'failed' | 'active'

export interface SiteActivityDto {
  activeHttp: number
  activeWebSockets: number
  lastAccess: number
}

/**
 * One HTTP port the managed process opened, as shown in the `/__rpx__` panel.
 * `selected` marks the port rpx proxies to; `pinned` marks a manual choice that
 * survives restarts (stored as the runtime `pinnedUpstreamPort`).
 */
export interface UpstreamCandidateDto {
  port: number
  kind: 'web' | 'json' | 'other'
  selected: boolean
  pinned: boolean
}

export interface SiteCapabilities {
  canStart: boolean
  canRestart: boolean
  canStop: boolean
  canTailLogs: boolean
}

/** A directly related service, projected for Dashboard navigation and status. */
export interface DashboardRelationshipTarget {
  uid: string
  id?: string
  host: string
  state: DashboardServiceState
  siteUrl?: string
  dashboardUrl?: string
  alias?: string
  /** Checkout the target runs from, so a per-task worktree is identifiable. */
  cwd?: string
  cwdKey?: string | null
}

/** One service the dashboard may bind as a dependency. */
export interface DashboardDependencyCandidate {
  uid: string
  /** Human label: id, cwd key, or uid prefix. */
  label: string
  /** Ready-to-store selector, e.g. `cwd:/work/api#api`. */
  selector: string
  cwd?: string
  state: DashboardServiceState
}

/** How the record's env templates currently resolve (shared with the CLI projection). */
export type DashboardEnvResolution = DependencyEnvProjection

/** A dependency selector that does not currently identify one service. */
export interface DashboardUnresolvedDependency {
  selector: string
  alias?: string
  state: 'missing' | 'ambiguous'
}

export interface DashboardRelationshipsDto {
  dependencies: DashboardRelationshipTarget[]
  usedBy: DashboardRelationshipTarget[]
  unresolvedDependencies: DashboardUnresolvedDependency[]
}

export interface SiteStatusDto {
  uid: string
  id?: string
  host: string
  kind: 'managed' | 'static'
  persistence: 'persistent' | 'ephemeral'
  state: DashboardServiceState
  pid: number | null
  uptimeMs?: number
  idleMs?: number
  idleTimeoutMs?: number
  error?: string
  upstream?: string
  upstreamPort?: number
  /** Discovered HTTP ports of the managed process, with the current pick. */
  upstreams?: UpstreamCandidateDto[]
  ports?: Record<string, number>
  pathRewrites?: RegistryEntry['pathRewrites']
  command?: string[]
  cwd?: string
  cwdKey?: string | null
  env?: Record<string, string>
  createdAt?: string
  generation?: number
  listener?: Exclude<RegistryEntry['listen'], false | undefined>
  /** Current persistent registry record, matching the on-disk registration JSON. */
  registration?: Omit<RegistryEntry, 'source'>
  publicUrl?: string
  /** Loopback URL a browser on this machine can open (plain HTTP for LAN listeners). */
  localUrl?: string
  /** Target-specific reserved-prefix Dashboard URL, when the service is publicly reachable. */
  dashboardUrl?: string
  relationships?: DashboardRelationshipsDto
  /** How this service's env templates resolve right now. */
  envResolved?: DashboardEnvResolution
  /** Other registered services this one may bind as a dependency. */
  dependencyCandidates?: DashboardDependencyCandidate[]
  /**
   * Set on a sleeping service when an implicit (page-open) start was refused
   * because the machine already runs the configured maximum of services. The
   * dashboard uses it to explain why a manual Start is required.
   */
  wakeBlocked?: AutoStartGate
  activity: SiteActivityDto
  capabilities: SiteCapabilities
}

export interface DashboardDaemonMeta {
  instanceId: string
  version: string
  pid: number
  hostname: string
  uptimeMs: number
  rpxDir: string
}

export interface GlobalStatusDto {
  daemon: DashboardDaemonMeta
  services: SiteStatusDto[]
  listeners: DedicatedListenerSnapshot[]
  sharedPorts: number[]
  dashboard: {
    sitePath: string
    management: { urls: string[] } | null
    ca: { url: string; fingerprint?: string } | null
    tailLines: number
  }
}

export interface BuildSiteStatusInput {
  entry: RegistryEntry
  site?: {
    state?: 'sleeping' | 'starting' | 'ready' | 'running' | 'failed' | 'active'
    pid?: number | null
    uptimeMs?: number
    idleMs?: number
    ports?: Record<string, number>
    upstreams?: UpstreamCandidateDto[]
    error?: string
  }
  activity?: SiteActivitySnapshot
  capabilities: {
    start: boolean
    restart: boolean
    stop: boolean
    logs: boolean
  }
  publicUrl?: string
  localUrl?: string
  dashboardUrl?: string
  relationships?: DashboardRelationshipsDto
  /** How this service's env templates resolve right now. */
  envResolved?: DashboardEnvResolution
  /** Other registered services this one may bind as a dependency. */
  dependencyCandidates?: DashboardDependencyCandidate[]
  /** Present when an implicit start was refused by the auto-start cap. */
  wakeBlocked?: AutoStartGate
}

function registrationFor(entry: RegistryEntry): Omit<RegistryEntry, 'source'> | undefined {
  if (entry.persistence !== 'persistent')
    return undefined
  const { source: _source, ...registration } = entry
  // Registry records are persisted as JSON. Re-serializing this in-memory
  // compatibility view drops undefined fields, yielding the exact on-disk
  // object shape rather than a DTO object with undefined-only keys.
  return JSON.parse(JSON.stringify(registration)) as Omit<RegistryEntry, 'source'>
}

/**
 * Public URL a user can open in a browser: hostname-based routes ride the
 * shared gateway on https; listener-only services (`to` absent) are reachable
 * only through their dedicated listener address. Returns undefined when
 * neither is known yet.
 */
export function publicUrlForEntry(entry: Pick<RegistryEntry, 'to' | 'listen'>): string | undefined {
  if (entry.to)
    return `https://${entry.to}`
  const listener = entry.listen
  if (listener && typeof listener === 'object' && listener.resolvedAddress && listener.resolvedPort !== undefined) {
    const address = listener.resolvedAddress.includes(':') ? `[${listener.resolvedAddress}]` : listener.resolvedAddress
    return `${listener.protocol ?? 'https'}://${address}:${listener.resolvedPort}`
  }
  return undefined
}

/**
 * Loopback URL a browser on *this* machine should open. A dedicated listener
 * bound to a concrete LAN address also answers on the loopback address in plain
 * HTTP — `localhost` needs no certificate and no TLS — so the local URL is
 * `http://localhost:<port>` (`http://[::1]:<port>` for an IPv6 bind).
 *
 * A listener that already binds loopback *is* its own local URL, so there is
 * nothing to publish twice; a wildcard bind keeps its configured protocol,
 * which is still an improvement over `https://0.0.0.0:<port>`. Same-number
 * listeners (`port: 'upstream'`) return undefined: that port is the child
 * process's own address, not something rpx can promise a URL for.
 *
 * The URL is derived from `listen.localAddress`, i.e. from what actually
 * bound. A listener whose alias bind lost to another process publishes nothing
 * rather than a link that points at that other process.
 */
export function localUrlForEntry(entry: Pick<RegistryEntry, 'to' | 'listen'>): string | undefined {
  if (entry.to)
    return undefined
  const listener = entry.listen
  if (!listener || typeof listener !== 'object' || listener.port === 'upstream')
    return undefined
  const { resolvedAddress, resolvedPort } = listener
  if (!resolvedAddress || resolvedPort === undefined)
    return undefined
  if (isLoopbackBindAddress(resolvedAddress))
    return undefined
  const localAddress = listener.localAddress
  if (localAddress)
    return `http://${localAddress === '::1' ? '[::1]' : 'localhost'}:${resolvedPort}`
  if (isWildcardBindAddress(resolvedAddress))
    return `${listener.protocol ?? 'https'}://localhost:${resolvedPort}`
  return undefined
}

function hostOf(entry: RegistryEntry, publicUrl?: string): string {
  if (entry.to)
    return entry.to
  if (publicUrl) {
    try {
      return new URL(publicUrl).host
    }
    catch {
      // fall through
    }
  }
  return entry.uid ?? ''
}

export function normalizeState(kind: RegistryEntry['kind'], state: string | undefined): DashboardServiceState {
  if (state === 'ready')
    return 'running'
  if (state === 'sleeping' || state === 'starting' || state === 'running' || state === 'failed' || state === 'active')
    return state
  // No runtime view (e.g. single-proxy managed definition): infer the resting state.
  return kind === 'static' ? 'active' : 'sleeping'
}

/** Assemble one service's dashboard DTO from registry + supervisor data. */
export function buildSiteStatus(input: BuildSiteStatusInput): SiteStatusDto {
  const { entry, site, capabilities } = input
  const dto: SiteStatusDto = {
    uid: entry.uid!,
    host: hostOf(entry, input.publicUrl),
    kind: entry.kind ?? 'managed',
    persistence: entry.persistence ?? 'persistent',
    state: normalizeState(entry.kind, site?.state),
    pid: site?.pid ?? null,
    activity: {
      activeHttp: input.activity?.activeHttp ?? 0,
      activeWebSockets: input.activity?.activeWebSockets ?? 0,
      lastAccess: input.activity?.lastAccess ?? 0,
    },
    capabilities: {
      canStart: capabilities.start,
      canRestart: capabilities.restart,
      canStop: capabilities.stop,
      canTailLogs: capabilities.logs,
    },
  }
  if (entry.id)
    dto.id = entry.id
  if (input.publicUrl)
    dto.publicUrl = input.publicUrl
  if (input.localUrl)
    dto.localUrl = input.localUrl
  if (input.dashboardUrl)
    dto.dashboardUrl = input.dashboardUrl
  if (input.relationships)
    dto.relationships = input.relationships
  if (input.envResolved)
    dto.envResolved = input.envResolved
  if (input.dependencyCandidates?.length)
    dto.dependencyCandidates = input.dependencyCandidates
  if (input.wakeBlocked)
    dto.wakeBlocked = input.wakeBlocked
  const registration = registrationFor(entry)
  if (registration)
    dto.registration = registration
  if (site?.uptimeMs !== undefined)
    dto.uptimeMs = site.uptimeMs
  if (site?.idleMs !== undefined)
    dto.idleMs = site.idleMs
  if (site?.error)
    dto.error = site.error
  if (entry.idleTimeoutMs !== undefined)
    dto.idleTimeoutMs = entry.idleTimeoutMs
  if (typeof entry.from === 'string')
    dto.upstream = entry.from
  else if (Array.isArray(entry.from) && entry.from.length > 0)
    dto.upstream = typeof entry.from[0] === 'string' ? entry.from[0] : entry.from[0]?.url
  if (entry.upstreamPort !== undefined)
    dto.upstreamPort = entry.upstreamPort
  if (site?.ports && Object.keys(site.ports).length > 0)
    dto.ports = site.ports
  if (site?.upstreams && site.upstreams.length > 0)
    dto.upstreams = site.upstreams.map(item => ({ ...item }))
  if (entry.pathRewrites?.length)
    dto.pathRewrites = entry.pathRewrites
  if (entry.command)
    dto.command = entry.command
  if (entry.cwd)
    dto.cwd = entry.cwd
  if (entry.cwdKey !== undefined)
    dto.cwdKey = entry.cwdKey
  if (entry.env)
    dto.env = entry.env
  dto.createdAt = entry.createdAt
  if (entry.generation !== undefined)
    dto.generation = entry.generation
  if (entry.listen && typeof entry.listen === 'object')
    dto.listener = entry.listen
  return dto
}

/**
 * Single-proxy/library mode has no registry, supervisor, or uid: synthesize a
 * read-only DTO straight from the one proxy route. Process/lifecycle fields
 * are absent and every capability is false.
 */
export function buildSingleProxyStatus(input: {
  host: string
  upstream?: string
  id?: string
  activity?: SiteActivitySnapshot
}): SiteStatusDto {
  return {
    uid: `single:${input.host}`,
    host: input.host,
    ...(input.id ? { id: input.id } : {}),
    // rpx does not manage this process (no supervisor), but it is a proxied
    // app rather than a static route: show it as active with no actions.
    kind: 'managed',
    persistence: 'persistent',
    state: 'active',
    pid: null,
    ...(input.upstream ? { upstream: input.upstream } : {}),
    activity: {
      activeHttp: input.activity?.activeHttp ?? 0,
      activeWebSockets: input.activity?.activeWebSockets ?? 0,
      lastAccess: input.activity?.lastAccess ?? 0,
    },
    capabilities: { canStart: false, canRestart: false, canStop: false, canTailLogs: false },
  }
}

export interface BuildGlobalStatusInput {
  services: SiteStatusDto[]
  listeners: DedicatedListenerSnapshot[]
  sharedPorts: number[]
  daemon: DashboardDaemonMeta
  dashboard: GlobalStatusDto['dashboard']
}

export function buildGlobalStatus(input: BuildGlobalStatusInput): GlobalStatusDto {
  return {
    daemon: input.daemon,
    services: input.services,
    listeners: input.listeners,
    sharedPorts: input.sharedPorts,
    dashboard: input.dashboard,
  }
}

// --- defensive validators (same style as daemon-control.ts) ---

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function hasOnlyKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(value).every(key => keys.includes(key))
}

const SITE_KEYS = [
  'uid', 'id', 'host', 'kind', 'persistence', 'state', 'pid', 'uptimeMs', 'idleMs',
  'idleTimeoutMs', 'error', 'upstream', 'upstreamPort', 'upstreams', 'ports', 'pathRewrites',
  'command', 'cwd', 'cwdKey', 'env', 'createdAt', 'generation', 'listener', 'registration', 'publicUrl', 'localUrl', 'dashboardUrl', 'relationships',
  'envResolved', 'dependencyCandidates',
  'wakeBlocked', 'activity', 'capabilities',
]

const DASHBOARD_STATES: readonly DashboardServiceState[] = ['sleeping', 'starting', 'running', 'failed', 'active']
const RELATIONSHIP_TARGET_KEYS = ['uid', 'id', 'host', 'state', 'siteUrl', 'dashboardUrl', 'alias', 'cwd', 'cwdKey']
const UNRESOLVED_DEPENDENCY_KEYS = ['selector', 'alias', 'state']
const RELATIONSHIPS_KEYS = ['dependencies', 'usedBy', 'unresolvedDependencies']

function isUpstreamCandidateDto(value: unknown): boolean {
  if (!isPlainObject(value) || !hasOnlyKeys(value, ['port', 'kind', 'selected', 'pinned']))
    return false
  return typeof value.port === 'number' && Number.isInteger(value.port) && value.port > 0 && value.port <= 65535
    && (value.kind === 'web' || value.kind === 'json' || value.kind === 'other')
    && typeof value.selected === 'boolean'
    && typeof value.pinned === 'boolean'
}

function isOptionalString(value: unknown): boolean {
  return value === undefined || typeof value === 'string'
}

function isJsonValue(value: unknown): boolean {
  if (value === null || typeof value === 'string' || typeof value === 'boolean')
    return true
  if (typeof value === 'number')
    return Number.isFinite(value)
  if (Array.isArray(value))
    return value.every(isJsonValue)
  if (!isPlainObject(value))
    return false
  return Object.values(value).every(isJsonValue)
}

function isRegistration(value: unknown): boolean {
  return isPlainObject(value) && !('source' in value) && isJsonValue(value)
}

function isRelationshipTarget(value: unknown): value is DashboardRelationshipTarget {
  return isPlainObject(value)
    && hasOnlyKeys(value, RELATIONSHIP_TARGET_KEYS)
    && typeof value.uid === 'string' && value.uid.length > 0
    && typeof value.host === 'string' && value.host.length > 0
    && typeof value.state === 'string' && DASHBOARD_STATES.includes(value.state as DashboardServiceState)
    && isOptionalString(value.id)
    && isOptionalString(value.siteUrl)
    && isOptionalString(value.publicUrl)
    && isOptionalString(value.localUrl)
    && isOptionalString(value.dashboardUrl)
    && isOptionalString(value.alias)
    && isOptionalString(value.cwd)
    && (value.cwdKey === undefined || value.cwdKey === null || typeof value.cwdKey === 'string')
}

function isEnvResolution(value: unknown): value is DashboardEnvResolution {
  if (!isPlainObject(value) || !hasOnlyKeys(value, ['injected', 'empty', 'unset', 'unboundAliases', 'error']))
    return false
  if (!isPlainObject(value.injected) || !Object.values(value.injected).every(item => typeof item === 'string'))
    return false
  if (!Array.isArray(value.empty) || !value.empty.every(item => typeof item === 'string'))
    return false
  if (!Array.isArray(value.unset) || !value.unset.every(item => typeof item === 'string'))
    return false
  // Optional like every other added field: an older daemon omits it.
  if (value.unboundAliases !== undefined
    && (!Array.isArray(value.unboundAliases) || !value.unboundAliases.every(item => typeof item === 'string')))
    return false
  return isOptionalString(value.error)
}

function isDependencyCandidate(value: unknown): value is DashboardDependencyCandidate {
  return isPlainObject(value)
    && hasOnlyKeys(value, ['uid', 'label', 'selector', 'cwd', 'state'])
    && typeof value.uid === 'string' && value.uid.length > 0
    && typeof value.label === 'string' && value.label.length > 0
    && typeof value.selector === 'string' && value.selector.length > 0
    && isOptionalString(value.cwd)
    && typeof value.state === 'string' && DASHBOARD_STATES.includes(value.state as DashboardServiceState)
}

function isAutoStartGate(value: unknown): value is AutoStartGate {
  return isPlainObject(value)
    && hasOnlyKeys(value, ['reason', 'limit', 'running'])
    && value.reason === 'auto-start-limit'
    && typeof value.limit === 'number' && Number.isInteger(value.limit) && value.limit > 0
    && typeof value.running === 'number' && Number.isInteger(value.running) && value.running >= 0
}

function isUnresolvedDependency(value: unknown): value is DashboardUnresolvedDependency {
  return isPlainObject(value)
    && hasOnlyKeys(value, UNRESOLVED_DEPENDENCY_KEYS)
    && typeof value.selector === 'string' && value.selector.length > 0
    && isOptionalString(value.alias)
    && (value.state === 'missing' || value.state === 'ambiguous')
}

function isRelationshipsDto(value: unknown): value is DashboardRelationshipsDto {
  return isPlainObject(value)
    && hasOnlyKeys(value, RELATIONSHIPS_KEYS)
    && Array.isArray(value.dependencies) && value.dependencies.every(isRelationshipTarget)
    && Array.isArray(value.usedBy) && value.usedBy.every(isRelationshipTarget)
    && Array.isArray(value.unresolvedDependencies) && value.unresolvedDependencies.every(isUnresolvedDependency)
}

export function isSiteStatusDto(value: unknown): value is SiteStatusDto {
  if (!isPlainObject(value) || !hasOnlyKeys(value, SITE_KEYS))
    return false
  return typeof value.uid === 'string' && value.uid.length > 0
    && typeof value.host === 'string'
    && (value.kind === 'managed' || value.kind === 'static')
    && (value.persistence === 'persistent' || value.persistence === 'ephemeral')
    && typeof value.state === 'string' && DASHBOARD_STATES.includes(value.state as DashboardServiceState)
    && (value.pid === null || typeof value.pid === 'number')
    && (value.registration === undefined || isRegistration(value.registration))
    && isOptionalString(value.publicUrl)
    && isOptionalString(value.localUrl)
    && (value.upstreams === undefined || (Array.isArray(value.upstreams) && value.upstreams.every(isUpstreamCandidateDto)))
    && isOptionalString(value.dashboardUrl)
    && (value.relationships === undefined || isRelationshipsDto(value.relationships))
    && (value.envResolved === undefined || isEnvResolution(value.envResolved))
    && (value.dependencyCandidates === undefined
      || (Array.isArray(value.dependencyCandidates) && value.dependencyCandidates.every(isDependencyCandidate)))
    && (value.wakeBlocked === undefined || isAutoStartGate(value.wakeBlocked))
    && isPlainObject(value.activity)
    && isPlainObject(value.capabilities)
}

export function isGlobalStatusDto(value: unknown): value is GlobalStatusDto {
  if (!isPlainObject(value))
    return false
  return isPlainObject(value.daemon)
    && Array.isArray(value.services) && value.services.every(isSiteStatusDto)
    && Array.isArray(value.listeners)
    && Array.isArray(value.sharedPorts)
    && isPlainObject(value.dashboard)
}
