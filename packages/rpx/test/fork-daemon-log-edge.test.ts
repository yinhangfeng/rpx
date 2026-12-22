import { afterEach, describe, expect, it } from 'bun:test'
import * as fsp from 'node:fs/promises'
import * as os from 'node:os'
import { join } from 'node:path'
import { activeDaemonLogger, installDaemonFileLogger, readDaemonLogTail } from '../src/daemon-log'

const dirs: string[] = []
afterEach(async () => { await Promise.all(dirs.splice(0).map(dir => fsp.rm(dir, { recursive: true, force: true }).catch(() => {}))) })
async function tempDir(): Promise<string> {
  const dir = await fsp.mkdtemp(join(os.tmpdir(), 'rpx-daemon-log-edge-'))
  dirs.push(dir)
  return dir
}

describe('fork edge cases: daemon logger lifecycle and failures', () => {
  it('tracks the active logger and ignores writes after stop', async () => {
    const dir = await tempDir()
    expect(activeDaemonLogger()).toBeNull()
    const logger = installDaemonFileLogger(dir, { maxBytes: 1024 })
    const patchedLog = console.log
    expect(activeDaemonLogger()).toBe(logger)
    logger.stop()
    logger.stop()
    expect(activeDaemonLogger()).toBeNull()
    expect(() => patchedLog('after stop')).not.toThrow()
  })

  it('surfaces rotation errors once and tolerates later writes to a closed fd', async () => {
    const dir = await tempDir()
    await fsp.mkdir(join(dir, 'daemon.log.2'))
    await fsp.writeFile(join(dir, 'daemon.log.2', 'keep'), 'x')
    await fsp.writeFile(join(dir, 'daemon.log.1'), 'old')
    await fsp.appendFile(join(dir, 'daemon.log'), 'existing')
    const logger = installDaemonFileLogger(dir, { maxBytes: 1, keep: 2 })
    try {
      expect(() => console.log('trigger rotation')).toThrow()
      expect(() => console.log('write after failed rotation')).not.toThrow()
    }
    finally {
      logger.stop()
    }
  })

  it('reads empty logs and reports non-ENOENT open errors', async () => {
    const dir = await tempDir()
    const empty = join(dir, 'empty.log')
    await fsp.writeFile(empty, '')
    expect(await readDaemonLogTail(empty)).toBe('')
    const file = join(dir, 'not-dir')
    await fsp.writeFile(file, 'x')
    await expect(readDaemonLogTail(join(file, 'daemon.log'))).rejects.toThrow()
  })
})
