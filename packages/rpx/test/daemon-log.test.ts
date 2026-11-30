import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import * as fsp from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import {
  DEFAULT_DAEMON_LOG_KEEP,
  DEFAULT_DAEMON_LOG_MAX_BYTES,
  daemonLogPath,
  installDaemonFileLogger,
  readDaemonLogTail,
} from '../src/daemon-log'

let rpxDir: string
const savedEnv: Record<string, string | undefined> = {}

beforeEach(async () => {
  rpxDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'rpx-daemon-log-'))
  for (const key of ['RPX_DAEMON_LOG', 'RPX_DAEMON_LOG_MAX_BYTES', 'RPX_DAEMON_LOG_KEEP'])
    savedEnv[key] = process.env[key]
})

afterEach(async () => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  await fsp.rm(rpxDir, { recursive: true, force: true })
})

describe('installDaemonFileLogger', () => {
  it('tees console lines into daemon.log with timestamps while keeping the original console', async () => {
    const logger = installDaemonFileLogger(rpxDir)
    console.log('plain line %s', 'x')
    console.warn('careful')
    logger.stop()

    const text = await fsp.readFile(logger.path, 'utf8')
    expect(text).toContain('plain line x')
    expect(text).toContain('[warn] careful')
    // ISO timestamp prefix on every line.
    for (const line of text.trim().split('\n'))
      expect(line).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/)
  })

  it('creates the log file with 0600 permissions', async () => {
    const logger = installDaemonFileLogger(rpxDir)
    logger.stop()
    const mode = (await fsp.stat(logger.path)).mode & 0o777
    expect(mode).toBe(0o600)
  })

  it('rotates before crossing maxBytes and keeps only N generations', async () => {
    const logger = installDaemonFileLogger(rpxDir, { maxBytes: 128, keep: 2 })
    for (let i = 0; i < 20; i++) {
      // ~68 bytes each with the timestamp prefix → forces several rotations.
      console.log(`rotation probe line number ${String(i).padStart(2, '0')} padding`)
    }
    logger.stop()

    async function exists(target: string): Promise<boolean> {
      return fsp.access(target).then(() => true).catch(() => false)
    }
    expect(await exists(daemonLogPath(rpxDir))).toBe(true)
    expect(await exists(`${daemonLogPath(rpxDir)}.1`)).toBe(true)
    expect(await exists(`${daemonLogPath(rpxDir)}.2`)).toBe(true)
    // keep=2 → no third generation.
    expect(await exists(`${daemonLogPath(rpxDir)}.3`)).toBe(false)

    const active = await fsp.stat(daemonLogPath(rpxDir))
    expect(active.size).toBeLessThanOrEqual(256)
  })

  it('keeps a single generation when RPX_DAEMON_LOG_KEEP=1', async () => {
    process.env.RPX_DAEMON_LOG_MAX_BYTES = '64'
    process.env.RPX_DAEMON_LOG_KEEP = '1'
    const logger = installDaemonFileLogger(rpxDir)
    for (let i = 0; i < 10; i++)
      console.log(`keep-one probe ${String(i).padStart(2, '0')} with padding`)
    logger.stop()

    async function exists(target: string): Promise<boolean> {
      return fsp.access(target).then(() => true).catch(() => false)
    }
    expect(await exists(`${daemonLogPath(rpxDir)}.1`)).toBe(true)
    expect(await exists(`${daemonLogPath(rpxDir)}.2`)).toBe(false)
  })

  it('is a no-op when RPX_DAEMON_LOG=0', async () => {
    process.env.RPX_DAEMON_LOG = '0'
    const logger = installDaemonFileLogger(rpxDir)
    console.log('should not be persisted')
    logger.stop()
    await expect(fsp.access(daemonLogPath(rpxDir))).rejects.toThrow()
  })

  it('restores the original console methods on stop', async () => {
    const before = console.log
    const logger = installDaemonFileLogger(rpxDir)
    expect(console.log).not.toBe(before)
    logger.stop()
    expect(console.log).toBe(before)
  })

  it('reuses the active logger for the same rpxDir', async () => {
    const first = installDaemonFileLogger(rpxDir)
    const second = installDaemonFileLogger(rpxDir)
    expect(second).toBe(first)
    first.stop()
  })

  it('exposes the documented default caps', () => {
    expect(DEFAULT_DAEMON_LOG_MAX_BYTES).toBe(5 * 1024 * 1024)
    expect(DEFAULT_DAEMON_LOG_KEEP).toBe(2)
  })
})

describe('readDaemonLogTail', () => {
  it('returns an empty string for a missing log', async () => {
    expect(await readDaemonLogTail(path.join(rpxDir, 'nope.log'))).toBe('')
  })

  it('reads only the last maxBytes', async () => {
    const file = path.join(rpxDir, 'daemon.log')
    await fsp.writeFile(file, 'a'.repeat(100) + '\n' + 'b'.repeat(50))
    const tail = await readDaemonLogTail(file, 50)
    expect(tail).toBe('b'.repeat(50))
  })
})
