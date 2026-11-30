/**
 * Pure builders for the dashboard's HTTP JSON contract.
 *
 * The web DTO is intentionally a new explicit shape (with its own validators)
 * rather than a leak of the file-control `ServiceView`: the UI is a stable
 * surface and must not change when daemon-control request versions evolve.
 */
import type { DedicatedListenerSnapshot } from './dedicated-listeners'
import type { RegistryEntry } from './registry'
import type { SiteActivitySnapshot } from './site-activity'

export type DashboardServiceState = 'sleeping' | 'starting' | 'running' | 'failed' | 'active'

export interface SiteActivityDto {
  activeHttp: number
  activeWebSockets: number
  lastAccess: number
}

export interface SiteCapabilities {
  canStart: boolean
  canRestart: boolean
  canStop: boolean
  canTailLogs: boolean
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
  ports?: Record<string, number>
  pathRewrites?: RegistryEntry['pathRewrites']
  command?: string[]
  cwd?: string
  env?: Record<string, string>
  createdAt?: string
  generation?: number
  listener?: Exclude<RegistryEntry['listen'], false | undefined>
  publicUrl?: string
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

function normalizeState(kind: RegistryEntry['kind'], state: string | undefined): DashboardServiceState {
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
  if (entry.pathRewrites?.length)
    dto.pathRewrites = entry.pathRewrites
  if (entry.command)
    dto.command = entry.command
  if (entry.cwd)
    dto.cwd = entry.cwd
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
  'idleTimeoutMs', 'error', 'upstream', 'upstreamPort', 'ports', 'pathRewrites',
  'command', 'cwd', 'env', 'createdAt', 'generation', 'listener', 'publicUrl',
  'activity', 'capabilities',
]

export function isSiteStatusDto(value: unknown): value is SiteStatusDto {
  if (!isPlainObject(value) || !hasOnlyKeys(value, SITE_KEYS))
    return false
  const states: string[] = ['sleeping', 'starting', 'running', 'failed', 'active']
  return typeof value.uid === 'string' && value.uid.length > 0
    && typeof value.host === 'string'
    && (value.kind === 'managed' || value.kind === 'static')
    && (value.persistence === 'persistent' || value.persistence === 'ephemeral')
    && typeof value.state === 'string' && states.includes(value.state)
    && (value.pid === null || typeof value.pid === 'number')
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
