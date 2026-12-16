/**
 * Machine-level dashboard configuration.
 *
 * Unlike the project-level `rpx.config.ts` (top-level `sites`), the dashboard
 * is a capability of the daemon running on this machine. It is therefore read
 * from a small strict JSON file under the rpx state dir:
 * `<rpxDir>/config.json` (default `~/.stacks/rpx/config.json`).
 *
 * A missing file means built-in defaults: the dashboard is fully enabled.
 */
import * as fsp from 'node:fs/promises'
import * as path from 'node:path'

export const DEFAULT_DASHBOARD_SITE_PATH = '/__rpx__'
/**
 * `auto` binds the machine's LAN address with TLS and adds a plain-HTTP
 * loopback alias on the same port: `localhost` needs no certificate, while a
 * remote client still gets a verified TLS endpoint.
 */
export const DEFAULT_MANAGEMENT_HOST = 'auto'
export const DEFAULT_MANAGEMENT_PORT = 7777
export const DEFAULT_TAIL_LINES = 200

const MIN_PORT = 1024
const MAX_PORT = 65535
const MAX_TAIL_LINES = 10000

// Each path segment allows only letters, digits, dot, underscore and dash.
// Validated by splitting (no nested-quantifier regex).
const SITE_PATH_SEGMENT_RE = /^[A-Za-z0-9._-]+$/

export interface ManagementConfig {
  enabled: boolean
  host: string
  port: number
  /**
   * Extra Host names the console answers on, for setups that reach it through a
   * name rpx cannot infer (mDNS, an SSH tunnel alias). Requests carrying any
   * other foreign Host are refused, which is what stops DNS rebinding from
   * reaching the plain-HTTP loopback console.
   */
  allowHosts?: string[]
}

export interface DashboardOptions {
  /** Reserved path prefix on every proxied host, e.g. `/__rpx__`. */
  sitePath: string
  /** Separate management listener; `false` disables the global console. */
  management: false | ManagementConfig
  /** Initial number of log lines sent before SSE follow events. */
  tailLines: number
}

/** `false` on the `dashboard` key disables every dashboard surface. */
export type DashboardConfig = false | DashboardOptions

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function onlyKeys(value: Record<string, unknown>, allowed: readonly string[], where: string): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key))
      throw new Error(`dashboard config: unknown ${where} key ${JSON.stringify(key)}`)
  }
}

function asBoolean(value: unknown, where: string): boolean {
  if (typeof value !== 'boolean')
    throw new Error(`dashboard config: ${where} must be a boolean`)
  return value
}

function asPort(value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < MIN_PORT || value > MAX_PORT)
    throw new Error(`dashboard config: management.port must be an integer between ${MIN_PORT} and ${MAX_PORT}`)
  return value
}

function asTailLines(value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > MAX_TAIL_LINES)
    throw new Error(`dashboard config: tailLines must be an integer between 0 and ${MAX_TAIL_LINES}`)
  return value
}

function asSitePath(value: unknown): string {
  // Split-based validation: /-prefixed, non-root, no trailing slash, and every
  // segment limited to the safe charset (keeps the regex itself non-nested).
  if (typeof value !== 'string' || !value.startsWith('/') || value.endsWith('/') || value === '/')
    throw new Error('dashboard config: sitePath must be a /-prefixed non-root path without trailing slash (e.g. /__rpx__)')
  if (!value.slice(1).split('/').every(segment => SITE_PATH_SEGMENT_RE.test(segment)))
    throw new Error('dashboard config: sitePath contains an invalid segment (e.g. /__rpx__)')
  return value
}

function asHostList(value: unknown, label: string): string[] {
  if (!Array.isArray(value) || value.length > 32)
    throw new Error(`dashboard config: ${label} must be an array of at most 32 host names`)
  return value.map((entry) => {
    if (typeof entry !== 'string' || entry.trim().length === 0 || /[\s/:]/.test(entry.trim()))
      throw new Error(`dashboard config: ${label} entries must be host names without a scheme or port`)
    return entry.trim().toLowerCase()
  })
}

function asHost(value: unknown): string {
  if (typeof value !== 'string' || value.trim().length === 0)
    throw new Error('dashboard config: management.host must be a non-empty bind address')
  return value
}

export function defaultDashboardOptions(): DashboardOptions {
  return {
    sitePath: DEFAULT_DASHBOARD_SITE_PATH,
    management: {
      enabled: true,
      host: DEFAULT_MANAGEMENT_HOST,
      port: DEFAULT_MANAGEMENT_PORT,
    },
    tailLines: DEFAULT_TAIL_LINES,
  }
}

function resolveManagement(value: unknown): false | ManagementConfig {
  if (value === false)
    return false
  if (value === undefined)
    return defaultDashboardOptions().management
  if (!isPlainObject(value))
    throw new Error('dashboard config: management must be false or an object')

  onlyKeys(value, ['enabled', 'host', 'port', 'allowHosts'], 'management')
  return {
    enabled: value.enabled === undefined ? true : asBoolean(value.enabled, 'management.enabled'),
    host: value.host === undefined ? DEFAULT_MANAGEMENT_HOST : asHost(value.host),
    port: value.port === undefined ? DEFAULT_MANAGEMENT_PORT : asPort(value.port),
    ...(value.allowHosts === undefined ? {} : { allowHosts: asHostList(value.allowHosts, 'management.allowHosts') }),
  }
}

/**
 * Strictly validate/normalize a parsed `dashboard` config value.
 * Throws with an actionable message on any unknown key or bad value.
 */
export function resolveDashboardConfig(input: unknown): DashboardConfig {
  if (input === undefined)
    return defaultDashboardOptions()
  if (input === false)
    return false
  if (input === true || !isPlainObject(input))
    throw new Error('dashboard config: dashboard must be false or an object')

  onlyKeys(input, ['sitePath', 'management', 'tailLines'], 'dashboard')
  const defaults = defaultDashboardOptions()
  return {
    sitePath: input.sitePath === undefined ? defaults.sitePath : asSitePath(input.sitePath),
    management: resolveManagement(input.management),
    tailLines: input.tailLines === undefined ? defaults.tailLines : asTailLines(input.tailLines),
  }
}

/**
 * Read `<rpxDir>/config.json`. A missing file yields built-in defaults;
 * malformed JSON or invalid values throw (the file is machine-authored and
 * small — silent fallback would hide typos forever).
 */
export async function loadDashboardConfig(rpxDir: string): Promise<DashboardConfig> {
  const file = path.join(rpxDir, 'config.json')
  let raw: string
  try {
    raw = await fsp.readFile(file, 'utf8')
  }
  catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT')
      return defaultDashboardOptions()
    throw error
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  }
  catch (error) {
    throw new Error(`dashboard config: failed to parse ${file}: ${(error as Error).message}`)
  }

  if (!isPlainObject(parsed))
    throw new Error(`dashboard config: ${file} must contain a JSON object`)
  // `daemon` shares the same machine-level config file (see machine-config.ts);
  // it is irrelevant to the dashboard and simply ignored here.
  onlyKeys(parsed, ['dashboard', 'daemon'], 'top-level')
  return resolveDashboardConfig(parsed.dashboard)
}
