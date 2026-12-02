import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from 'bun:test'
import * as fsp from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import * as process from 'node:process'
import { runViaDaemon } from '../src/daemon-runner'
import { getDaemonPidPath, isDaemonRunning } from '../src/daemon'
import { gcStaleEntries, readAll, withRegistryTransaction } from '../src/registry'
import { scaledDeadline, scaledTimeout } from './test-timing'

let rpxDir: string
let registryDir: string
const adoptedPids: Set<number> = new Set()

beforeEach(async () => {
  rpxDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'rpx-runner-test-'))
  registryDir = path.join(rpxDir, 'registry.d')
})

afterEach(async () => {
  mock.restore()
  for (const pid of adoptedPids) {
    try { process.kill(pid, 'SIGKILL') }
    catch {}
  }
  adoptedPids.clear()
  await fsp.rm(rpxDir, { recursive: true, force: true }).catch(() => {})
})

async function writeFakeDaemon(dir: string): Promise<string> {
  const scriptPath = path.join(dir, 'fake-daemon.ts')
  await fsp.writeFile(scriptPath, `import { writeFileSync, unlinkSync } from 'node:fs'
const pidPath = process.argv[2]
writeFileSync(pidPath, String(process.pid) + '\\n')
process.on('SIGTERM', () => { try { unlinkSync(pidPath) } catch {} ; process.exit(0) })
process.on('SIGINT', () => { try { unlinkSync(pidPath) } catch {} ; process.exit(0) })
setInterval(() => {}, 60_000)
`, 'utf8')
  return scriptPath
}

describe('runViaDaemon', () => {
  it('writes one registry entry per proxy and ensures the daemon', async () => {
    const script = await writeFakeDaemon(rpxDir)
    await runViaDaemon({
      proxies: [
        { from: 'localhost:5173', to: 'pet-store.localhost' },
        { from: 'localhost:5174', to: 'training.localhost', cleanUrls: true },
      ],
      verbose: false,
      registryDir,
      rpxDir,
      detached: true,
      spawnCommand: [process.execPath, script, getDaemonPidPath(rpxDir)],
    })

    const stored = await readAll(registryDir)
    const pid = (await import('node:fs/promises')).readFile(getDaemonPidPath(rpxDir), 'utf8')
    const pidNum = Number.parseInt((await pid).trim(), 10)
    adoptedPids.add(pidNum)

    expect(stored).toHaveLength(2)
    const byTo = new Map(stored.map(e => [e.to, e]))
    expect(byTo.get('pet-store.localhost')?.from).toBe('localhost:5173')
    expect(byTo.get('training.localhost')?.cleanUrls).toBe(true)
    expect(await isDaemonRunning(rpxDir)).toBe(true)
  })

  it('registers daemon-runner proxies by fresh uid without deriving an id', async () => {
    const script = await writeFakeDaemon(rpxDir)
    const services = await runViaDaemon({
      proxies: [
        { from: 'localhost:1', to: 'demo.localhost' },
      ],
      registryDir,
      rpxDir,
      detached: true,
      spawnCommand: [process.execPath, script, getDaemonPidPath(rpxDir)],
    })

    const fsp2 = await import('node:fs/promises')
    const pidNum = Number.parseInt((await fsp2.readFile(getDaemonPidPath(rpxDir), 'utf8')).trim(), 10)
    adoptedPids.add(pidNum)

    expect(services).toEqual([expect.objectContaining({
      uid: expect.stringMatching(/^[0-9a-f]{32}$/),
      id: undefined,
      to: 'demo.localhost',
    })])
    expect((await readAll(registryDir))[0]).toMatchObject({ uid: services[0].uid, to: 'demo.localhost' })
    expect((await readAll(registryDir))[0]?.id).toBeUndefined()
  })

  it('keeps caller supplied ids as optional aliases', async () => {
    const script = await writeFakeDaemon(rpxDir)
    const [service] = await runViaDaemon({
      proxies: [{ id: 'custom-alias', from: 'localhost:1', to: 'alias.localhost' }],
      registryDir,
      rpxDir,
      detached: true,
      spawnCommand: [process.execPath, script, getDaemonPidPath(rpxDir)],
    })

    const pidNum = Number.parseInt((await fsp.readFile(getDaemonPidPath(rpxDir), 'utf8')).trim(), 10)
    adoptedPids.add(pidNum)
    expect(service).toMatchObject({ id: 'custom-alias', to: 'alias.localhost' })
    expect(service.uid).toMatch(/^[0-9a-f]{32}$/)
    expect((await readAll(registryDir))[0]).toMatchObject({ uid: service.uid, id: 'custom-alias' })
  })

  it('rejects two path routes that try to split one hostname across services atomically', async () => {
    await expect(
      runViaDaemon({
        proxies: [
          { from: 'localhost:1', to: 'shared.localhost', path: '/api' },
          { from: 'localhost:2', to: 'shared.localhost', path: '/docs' },
        ],
        registryDir,
        rpxDir,
        detached: true,
        spawnCommand: ['/never/runs'],
      }),
    ).rejects.toThrow(/claim.*hostname|hostname.*claim/i)

    // The failed batch must not leave the first route behind.
    const entries = await readAll(registryDir)
    expect(entries).toEqual([])
    expect(await isDaemonRunning(rpxDir)).toBe(false)
  })

  it('rolls back process-owned records when daemon startup fails', async () => {
    await expect(runViaDaemon({
      proxies: [{ from: 'localhost:1', to: 'startup-failure.localhost' }],
      registryDir,
      rpxDir,
      detached: true,
      spawnCommand: ['/not/a/real/rpx-daemon'],
      startupTimeoutMs: 100,
    })).rejects.toThrow()

    expect(await readAll(registryDir)).toEqual([])
  })

  it('retains explicitly persistent records when daemon startup fails', async () => {
    await expect(runViaDaemon({
      proxies: [{ from: 'localhost:1', to: 'persistent-startup-failure.localhost' }],
      registryDir,
      rpxDir,
      detached: true,
      persistent: true,
      spawnCommand: ['/not/a/real/rpx-daemon'],
      startupTimeoutMs: 100,
    })).rejects.toThrow()

    const retained = await readAll(registryDir)
    expect(retained).toHaveLength(1)
    expect(retained[0]).toMatchObject({ to: 'persistent-startup-failure.localhost' })
    expect(retained[0]?.pid).toBeUndefined()
  })

  it('PID-GCs a stale daemon-runner record stored under its uid filename', async () => {
    const script = await writeFakeDaemon(rpxDir)
    const [service] = await runViaDaemon({
      proxies: [{ from: 'localhost:1', to: 'stale.localhost' }],
      registryDir,
      rpxDir,
      detached: true,
      spawnCommand: [process.execPath, script, getDaemonPidPath(rpxDir)],
    })
    const pidNum = Number.parseInt((await fsp.readFile(getDaemonPidPath(rpxDir), 'utf8')).trim(), 10)
    adoptedPids.add(pidNum)

    await withRegistryTransaction({ dir: registryDir }, async (transaction) => {
      const current = transaction.records.find(record => record.uid === service.uid)!
      await transaction.replace(service.uid, current.generation, { ...current, pid: 2_000_000_000 })
    })
    expect(await gcStaleEntries(registryDir)).toBe(1)
    expect(await readAll(registryDir)).toEqual([])
  })

  it('cleans up registered proxy records by uid on shutdown', async () => {
    const script = await writeFakeDaemon(rpxDir)
    let onSignal: ((signal: NodeJS.Signals) => void) | undefined
    spyOn(process, 'once').mockImplementation(((event: string, listener: (...args: any[]) => void) => {
      if (event === 'SIGINT') onSignal = listener as (signal: NodeJS.Signals) => void
      return process
    }) as typeof process.once)
    spyOn(process, 'exit').mockImplementation(() => undefined as never)

    void runViaDaemon({
      proxies: [{ from: 'localhost:1', to: 'cleanup.localhost' }],
      registryDir,
      rpxDir,
      spawnCommand: [process.execPath, script, getDaemonPidPath(rpxDir)],
    })
    for (let deadline = scaledDeadline(500); !onSignal && Date.now() < deadline;)
      await Bun.sleep(25)
    const pidNum = Number.parseInt((await fsp.readFile(getDaemonPidPath(rpxDir), 'utf8')).trim(), 10)
    adoptedPids.add(pidNum)
    const [beforeCleanup] = await readAll(registryDir)

    onSignal!('SIGINT')
    for (const deadline = scaledDeadline(500); Date.now() < deadline && (await readAll(registryDir)).length > 0;)
      await Bun.sleep(25)

    expect(beforeCleanup.uid).toMatch(/^[0-9a-f]{32}$/)
    expect(await readAll(registryDir)).toEqual([])
  })

  it('throws when proxies is empty', async () => {
    await expect(
      runViaDaemon({ proxies: [], registryDir, rpxDir, detached: true }),
    ).rejects.toThrow(/no proxies/)
  })
})
