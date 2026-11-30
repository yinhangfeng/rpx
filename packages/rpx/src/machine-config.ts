/**
 * Machine-level daemon configuration.
 *
 * Unlike the project-level `rpx.config.ts` (proxy/site options consumed by the
 * Vite plugin and `--config` service definitions), this file configures the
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
 * A missing file means built-in defaults: dashboard enabled and the classic
 * shared gateway on :80/:443. Malformed JSON or invalid values throw — this
 * file is machine-authored and small, so silent fallback would hide typos.
 */
import * as fsp from 'node:fs/promises'
import * as path from 'node:path'
import {
  defaultDashboardOptions,
  resolveDashboardConfig,
  type DashboardConfig,
} from './dashboard-config'

/** 0 means "do not bind this shared listener". */
export const DAEMON_HTTP_PORT_DISABLED = 0
export const DAEMON_HTTPS_PORT_DISABLED = 0

const MIN_LISTEN_PORT_START = 1024
const MAX_PORT = 65535

export interface DaemonMachineConfig {
  /** Shared HTTP redirect/ACME port. 0 disables the listener (default 80). */
  httpPort: number
  /** Shared HTTPS gateway port. 0 disables the listener (default 443). */
  httpsPort: number
  /** Default first port for automatic dedicated listeners. */
  listenPortStart?: number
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

export function defaultDaemonMachineConfig(): DaemonMachineConfig {
  return { httpPort: 80, httpsPort: 443 }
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

  onlyKeys(input, ['httpPort', 'httpsPort', 'listenPortStart'], 'daemon')
  return {
    httpPort: input.httpPort === undefined ? defaults.httpPort : asSharedPort(input.httpPort, 'httpPort'),
    httpsPort: input.httpsPort === undefined ? defaults.httpsPort : asSharedPort(input.httpsPort, 'httpsPort'),
    ...(input.listenPortStart === undefined ? {} : { listenPortStart: asListenPortStart(input.listenPortStart) }),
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
