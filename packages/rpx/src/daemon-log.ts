/**
 * Size-capped file logging for the long-running daemon process.
 *
 * The daemon's `log.*` calls go to stdout/stderr, which are useless once the
 * daemon runs detached (the lazy spawn path uses `stdio: 'ignore'`). This
 * module tees the global `console` into `<rpxDir>/daemon.log` and performs
 * in-process size-based rotation:
 *
 *   daemon.log  -> daemon.log.1 -> daemon.log.2
 *
 * Rotation happens right before a write that would cross `maxBytes`, so a
 * single oversized message still lands intact at the start of the new file.
 *
 * The daemon always owns the log file itself (so rotation works regardless of
 * how it was launched): every console line is appended to daemon.log; when
 * stdio is a TTY (foreground mode) it is additionally mirrored to the original
 * terminal. Detached children are spawned with `stdio: 'ignore'`, so they
 * write to the file only and never duplicate lines.
 */
import { closeSync, fstatSync, openSync, renameSync, writeSync } from 'node:fs'
import { mkdirSync } from 'node:fs'
import * as fsp from 'node:fs/promises'
import { format } from 'node:util'
import { join } from 'node:path'
import { chownToInvokingUser } from './file-owner'

/** 5 MiB per generation. */
export const DEFAULT_DAEMON_LOG_MAX_BYTES: number = 5 * 1024 * 1024
/** daemon.log + daemon.log.1 + daemon.log.2 -> 15 MiB ceiling. */
export const DEFAULT_DAEMON_LOG_KEEP: number = 2

export function daemonLogPath(rpxDir: string): string {
  return join(rpxDir, 'daemon.log')
}

function envNumber(name: string): number | undefined {
  const raw = process.env[name]
  if (raw === undefined)
    return undefined
  const n = Number(raw)
  return Number.isFinite(n) && n > 0 ? n : undefined
}

export interface DaemonLogger {
  readonly path: string
  /** Stop patching console and release the file descriptor. Idempotent. */
  stop: () => void
}

// Only one file logger may patch the global console per process. In practice a
// process is exactly one daemon (coordinator, workers, and the sudo launcher
// are separate processes); repeat installs return the active logger instead of
// wrapping patched methods in nested closures.
let activeLogger: DaemonLogger | null = null

export function activeDaemonLogger(): DaemonLogger | null {
  return activeLogger
}

type ConsoleMethod = 'log' | 'info' | 'warn' | 'error' | 'debug'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type ConsoleFn = (...args: any[]) => void

// Pristine console methods captured at module load. The module is imported at
// process start, before any patch is installed, so these always reference the
// runtime's originals — restoring them is identity-stable across repeated
// install/stop cycles (no accumulating `.bind()` wrappers). Bun/Node console
// methods already bind their receiver internally.
const PRISTINE_CONSOLE: Record<ConsoleMethod, ConsoleFn> = {
  log: console.log,
  info: console.info,
  warn: console.warn,
  error: console.error,
  debug: console.debug,
}

/**
 * Replace one global console method with a tee.
 */
function patchConsoleMethod(method: ConsoleMethod, tag: string, writeLine: (tag: string, args: unknown[]) => void): ConsoleFn {
  const original = PRISTINE_CONSOLE[method]
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const consoleAny = console as any
  const key: string = method
  consoleAny[key] = (...args: unknown[]): void => {
    writeLine(tag, args)
    original(...args)
  }
  return original
}

function restoreConsoleMethod(method: ConsoleMethod): void {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const consoleAny = console as any
  const key: string = method
  consoleAny[key] = PRISTINE_CONSOLE[method]
}

const LOG_METHODS: ReadonlyArray<{ method: ConsoleMethod, tag: string }> = [
  { method: 'log', tag: '' },
  { method: 'info', tag: '[info]' },
  { method: 'warn', tag: '[warn]' },
  { method: 'error', tag: '[error]' },
  { method: 'debug', tag: '[debug]' },
]

/**
 * Tee console.log/info/warn/error/debug into `<rpxDir>/daemon.log`. The
 * original console methods keep working, so a foreground daemon still prints
 * to the terminal while the detached one's terminal is /dev/null.
 *
 * Disable with `RPX_DAEMON_LOG=0`. Tune with `RPX_DAEMON_LOG_MAX_BYTES` and
 * `RPX_DAEMON_LOG_KEEP`.
 */
export function installDaemonFileLogger(
  rpxDir: string,
  options: { maxBytes?: number, keep?: number } = {},
): DaemonLogger {
  if (process.env.RPX_DAEMON_LOG === '0')
    return { path: '', stop: () => {} }
  // Same-process reuse (e.g. tests boot a second daemon): a logger pointed at a
  // different rpxDir is stale — replace it; the same dir means reuse as-is.
  if (activeLogger) {
    if (activeLogger.path === daemonLogPath(rpxDir))
      return activeLogger
    activeLogger.stop()
    activeLogger = null
  }

  const maxBytes = options.maxBytes
    ?? envNumber('RPX_DAEMON_LOG_MAX_BYTES')
    ?? DEFAULT_DAEMON_LOG_MAX_BYTES
  const keep = Math.max(
    1,
    Math.floor(options.keep ?? envNumber('RPX_DAEMON_LOG_KEEP') ?? DEFAULT_DAEMON_LOG_KEEP),
  )
  const filePath = daemonLogPath(rpxDir)

  mkdirSync(rpxDir, { recursive: true, mode: 0o700 })
  let fd = openLogFile(filePath)
  let size = fstatSync(fd).size
  let stopped = false

  function rotate(): void {
    try {
      closeSync(fd)
    }
    catch { /* may already be closed */ }
    // .(keep-1) -> .keep, ..., daemon.log -> .1; the oldest generation is
    // overwritten. Missing generations are normal on first rotations.
    for (let i = keep; i >= 1; i--) {
      const source = i === 1 ? filePath : `${filePath}.${i - 1}`
      const target = `${filePath}.${i}`
      try {
        renameSync(source, target)
      }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
          throw error
      }
    }
    fd = openLogFile(filePath)
    size = 0
  }

  const writeLine = (tag: string, args: unknown[]): void => {
    if (stopped)
      return
    const prefix = tag ? `${tag} ` : ''
    const line = `${new Date().toISOString()} ${prefix}${format(...args)}\n`
    let bytes: number
    try {
      // writeSync on an O_APPEND fd is atomic per call on POSIX.
      bytes = writeSync(fd, line)
    }
    catch {
      /* never let logging kill the daemon */
      return
    }
    size += bytes
    // Rotation after crossing the cap (not before): renaming a file that the
    // process is mid-write on can deadlock in Bun's synchronous fs layer. The
    // overshoot is bounded by a single log line.
    if (size > maxBytes)
      rotate()
  }

  const installedMethods: ReadonlyArray<{ method: ConsoleMethod, original: ConsoleFn }> = LOG_METHODS.map((entry) => {
    const original = patchConsoleMethod(entry.method, entry.tag, writeLine)
    return { method: entry.method, original }
  })

  const stop = (): void => {
    if (stopped)
      return
    stopped = true
    for (const entry of installedMethods)
      restoreConsoleMethod(entry.method)
    try {
      closeSync(fd)
    }
    catch { /* already closed */ }
    if (activeLogger === logger)
      activeLogger = null
  }
  process.once('exit', stop)

  const logger: DaemonLogger = { path: filePath, stop }
  activeLogger = logger
  return logger
}

function openLogFile(filePath: string): number {
  // a: O_APPEND|O_CREAT|O_WRONLY, 0600 like the per-site logs.
  const fd = openSync(filePath, 'a', 0o600)
  fsp.chmod(filePath, 0o600).catch(() => {})
  void chownToInvokingUser(filePath).catch(() => {})
  return fd
}

/**
 * Read up to `maxBytes` from the end of a log file. Used to surface why a
 * detached daemon died when its readiness wait times out. Missing file → ''.
 */
export async function readDaemonLogTail(filePath: string, maxBytes = 8192): Promise<string> {
  let handle: fsp.FileHandle
  try {
    handle = await fsp.open(filePath, 'r')
  }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT')
      return ''
    throw error
  }
  try {
    const stat = await handle.stat()
    const start = Math.max(0, stat.size - maxBytes)
    const length = stat.size - start
    if (length === 0)
      return ''
    const buffer = Buffer.alloc(length)
    const { bytesRead } = await handle.read(buffer, 0, length, start)
    return buffer.subarray(0, bytesRead).toString('utf8')
  }
  finally {
    await handle.close()
  }
}
