/**
 * Machine-level daemon configuration.
 *
 * Unlike the project-level `rpx.config.ts` (top-level `sites` consumed by
 * explicit `--config` service imports), this file configures the
 * long-running daemon itself. It lives next to the daemon state:
 * `<rpxDir>/config.json` (default `~/.stacks/rpx/config.json`).
 *
 * Shape:
 * ```json
 * {
 *   "dashboard": { ... },
 *   "daemon": { "httpPort": 0, "httpsPort": 0, "listenPortStart": 8200 }
 * }
 * ```
 *
 * A missing file means built-in defaults: dashboard enabled and the shared
 * :80/:443 gateway *disabled* (`httpPort`/`httpsPort` both 0). Binding those
 * privileged ports needs root — and on a dev box the daemon only ever serves
 * dedicated IP:port listeners — so the gateway stays off unless a machine
 * explicitly opts back in via `daemon.httpPort`/`daemon.httpsPort`. Malformed
 * JSON or invalid values throw — this file is machine-authored and small, so
 * silent fallback would hide typos.
 */
import type { DashboardConfig } from './dashboard-config'
import * as fsp from 'node:fs/promises'
import * as path from 'node:path'
import { defaultDashboardOptions, resolveDashboardConfig } from './dashboard-config'

/** 0 means "do not bind this shared listener". */
export const DAEMON_HTTP_PORT_DISABLED = 0
export const DAEMON_HTTPS_PORT_DISABLED = 0
/** Default maximum wait for a daemon-managed service to become ready: 120 seconds. */
export const DEFAULT_DAEMON_STARTUP_TIMEOUT_MS: number = 120_000
/** Development suffixes used for convention discovery when `daemon.onDemand.tlds` is omitted. */
export const DEFAULT_DISCOVERY_TLDS: string[] = ['localhost', 'test']
/** Default idle sleep for convention-discovered projects: 15 minutes. */
export const DEFAULT_DISCOVERY_IDLE_TIMEOUT_MS: number = 15 * 60_000

const MIN_LISTEN_PORT_START = 1024
const MAX_PORT = 65535
const DEV_TLD_PATTERN = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/
/** Default long-idle threshold for deleting sleeping registry definitions: 10 days. */
export const DEFAULT_REAP_IDLE_DEFINITIONS_AFTER_MS: number = 10 * 24 * 60 * 60_000
/**
 * Default cap on simultaneously running services for *implicit* starts (opening
 * a service URL and letting on-demand boot it): 6. Explicit starts always bypass it.
 */
export const DEFAULT_MAX_AUTO_START_SERVICES: number = 6

/** Machine-wide convention-discovery policy. Its presence enables discovery. */
export interface DaemonOnDemandConfig {
  /** Ordered project roots; a missing directory is simply empty. */
  roots: string[]
  /** Development hostname suffixes used to derive a project directory name. */
  tlds: string[]
  /** Idle sleep duration for convention-discovered projects. Zero disables sleep. */
  idleTimeoutMs: number
}

export interface DaemonMachineConfig {
  /** Shared HTTP redirect/ACME port. 0 disables the listener (default 0 = off). */
  httpPort: number
  /** Shared HTTPS gateway port. 0 disables the listener (default 0 = off). */
  httpsPort: number
  /** Default first port for automatic dedicated listeners. */
  listenPortStart?: number
  /** Max milliseconds every daemon-managed service may take to become ready. */
  startupTimeoutMs: number
  /** Convention discovery is disabled when absent. */
  onDemand?: DaemonOnDemandConfig
  /**
   * Machine default for removing a registry-owned service once its cwd no
   * longer exists. Per-service definitions may explicitly opt in or out.
   * Default `false`.
   */
  checkCwdOnIdle: boolean
  /**
   * Delete persistent registry definitions after they have been sleeping
   * (process stopped, no traffic) for {@link reapIdleDefinitionsAfterMs}.
   * Default `true`.
   */
  reapIdleDefinitions: boolean
  /** Sleeping duration (ms) before an idle definition is reaped. Default 10 days. */
  reapIdleDefinitionsAfterMs: number
  /**
   * Maximum number of managed services that may be running at once for
   * *implicit* starts — opening a service URL and letting on-demand boot it.
   * Once this many services are running or still booting, further implicit
   * starts are refused: the dashboard shows the service with a manual Start
   * button instead of booting it. Explicit `rpx start` / dashboard Start always
   * bypasses the cap. `0` disables the cap. Default 6.
   */
  maxAutoStartServices: number
}

export interface MachineConfig {
  dashboard: DashboardConfig
  daemon: DaemonMachineConfig
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function onlyKeys(value: Record<string, unknown>, allowed: readonly string[], where: string): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key))
      throw new Error(`daemon config: unknown ${where} key ${JSON.stringify(key)}`)
  }
}

/** A shared gateway port: 0 (disabled) or 1..65535. */
function asSharedPort(value: unknown, where: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > MAX_PORT)
    throw new Error(`daemon config: ${where} must be 0 (disabled) or an integer between 1 and ${MAX_PORT}`)
  return value
}

function asListenPortStart(value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < MIN_LISTEN_PORT_START || value > MAX_PORT)
    throw new Error(`daemon config: listenPortStart must be an integer between ${MIN_LISTEN_PORT_START} and ${MAX_PORT}`)
  return value
}

function asBoolean(value: unknown, where: string): boolean {
  if (typeof value !== 'boolean')
    throw new Error(`daemon config: ${where} must be a boolean`)
  return value
}

function asPositiveDurationMs(value: unknown, where: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0)
    throw new Error(`daemon config: ${where} must be a positive number of milliseconds`)
  return value
}

function asNonNegativeDurationMs(value: unknown, where: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0)
    throw new Error(`daemon config: ${where} must be a non-negative number of milliseconds`)
  return value
}

function asNonNegativeInteger(value: unknown, where: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0)
    throw new Error(`daemon config: ${where} must be a non-negative integer`)
  return value
}

function asNonEmptyStringArray(value: unknown, where: string): string[] {
  if (!Array.isArray(value) || value.length === 0 || value.some(item => typeof item !== 'string' || item.trim().length === 0))
    throw new Error(`daemon config: ${where} must be a non-empty array of non-empty strings`)
  return [...value]
}

function resolveDaemonOnDemandConfig(input: unknown): DaemonOnDemandConfig {
  if (!isPlainObject(input))
    throw new Error('daemon config: onDemand must be an object')

  onlyKeys(input, ['roots', 'tlds', 'idleTimeoutMs'], 'onDemand')
  const roots = asNonEmptyStringArray(input.roots, 'onDemand.roots')
  const tlds = input.tlds === undefined
    ? [...DEFAULT_DISCOVERY_TLDS]
    : asNonEmptyStringArray(input.tlds, 'onDemand.tlds')
  if (tlds.some(tld => !DEV_TLD_PATTERN.test(tld)))
    throw new Error('daemon config: onDemand.tlds must contain lower-case single-label TLDs')

  return {
    roots,
    tlds,
    idleTimeoutMs: input.idleTimeoutMs === undefined
      ? DEFAULT_DISCOVERY_IDLE_TIMEOUT_MS
      : asNonNegativeDurationMs(input.idleTimeoutMs, 'onDemand.idleTimeoutMs'),
  }
}

export function defaultDaemonMachineConfig(): DaemonMachineConfig {
  return {
    // Shared :80/:443 gateway off by default: binding privileged ports needs
    // root (a failed `sudo` elevation would otherwise abort daemon startup),
    // and the common dev flow only uses dedicated IP:port listeners. Set
    // `daemon.httpPort`/`daemon.httpsPort` in <rpxDir>/config.json to opt in.
    httpPort: DAEMON_HTTP_PORT_DISABLED,
    httpsPort: DAEMON_HTTPS_PORT_DISABLED,
    startupTimeoutMs: DEFAULT_DAEMON_STARTUP_TIMEOUT_MS,
    checkCwdOnIdle: false,
    reapIdleDefinitions: true,
    reapIdleDefinitionsAfterMs: DEFAULT_REAP_IDLE_DEFINITIONS_AFTER_MS,
    maxAutoStartServices: DEFAULT_MAX_AUTO_START_SERVICES,
  }
}

export function defaultMachineConfig(): MachineConfig {
  return { dashboard: defaultDashboardOptions(), daemon: defaultDaemonMachineConfig() }
}

/** Strictly validate/normalize a parsed `daemon` config value. */
export function resolveDaemonMachineConfig(input: unknown): DaemonMachineConfig {
  const defaults = defaultDaemonMachineConfig()
  if (input === undefined)
    return defaults
  if (!isPlainObject(input))
    throw new Error('daemon config: daemon must be an object')

  onlyKeys(input, ['httpPort', 'httpsPort', 'listenPortStart', 'startupTimeoutMs', 'onDemand', 'checkCwdOnIdle', 'reapIdleDefinitions', 'reapIdleDefinitionsAfterMs', 'maxAutoStartServices'], 'daemon')
  return {
    httpPort: input.httpPort === undefined ? defaults.httpPort : asSharedPort(input.httpPort, 'httpPort'),
    httpsPort: input.httpsPort === undefined ? defaults.httpsPort : asSharedPort(input.httpsPort, 'httpsPort'),
    ...(input.listenPortStart === undefined ? {} : { listenPortStart: asListenPortStart(input.listenPortStart) }),
    startupTimeoutMs: input.startupTimeoutMs === undefined
      ? defaults.startupTimeoutMs
      : asPositiveDurationMs(input.startupTimeoutMs, 'startupTimeoutMs'),
    ...(input.onDemand === undefined ? {} : { onDemand: resolveDaemonOnDemandConfig(input.onDemand) }),
    checkCwdOnIdle: input.checkCwdOnIdle === undefined ? defaults.checkCwdOnIdle : asBoolean(input.checkCwdOnIdle, 'checkCwdOnIdle'),
    reapIdleDefinitions: input.reapIdleDefinitions === undefined ? defaults.reapIdleDefinitions : asBoolean(input.reapIdleDefinitions, 'reapIdleDefinitions'),
    reapIdleDefinitionsAfterMs: input.reapIdleDefinitionsAfterMs === undefined
      ? defaults.reapIdleDefinitionsAfterMs
      : asPositiveDurationMs(input.reapIdleDefinitionsAfterMs, 'reapIdleDefinitionsAfterMs'),
    maxAutoStartServices: input.maxAutoStartServices === undefined
      ? defaults.maxAutoStartServices
      : asNonNegativeInteger(input.maxAutoStartServices, 'maxAutoStartServices'),
  }
}

/**
 * Read `<rpxDir>/config.json`. A missing file yields built-in defaults.
 */
export async function loadMachineConfig(rpxDir: string): Promise<MachineConfig> {
  const file = path.join(rpxDir, 'config.json')
  let raw: string
  try {
    raw = await fsp.readFile(file, 'utf8')
  }
  catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT')
      return defaultMachineConfig()
    throw error
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  }
  catch (error) {
    throw new Error(`daemon config: failed to parse ${file}: ${(error as Error).message}`)
  }

  if (!isPlainObject(parsed))
    throw new Error(`daemon config: ${file} must contain a JSON object`)
  onlyKeys(parsed, ['dashboard', 'daemon'], 'top-level')
  return {
    dashboard: resolveDashboardConfig(parsed.dashboard),
    daemon: resolveDaemonMachineConfig(parsed.daemon),
  }
}
