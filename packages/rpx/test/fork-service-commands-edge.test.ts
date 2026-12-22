import { afterEach, describe, expect, it } from 'bun:test'
import * as fsp from 'node:fs/promises'
import * as os from 'node:os'
import { join } from 'node:path'
import { completeControlRequestExecution, listControlRequests, writeDaemonState } from '../src/daemon-control'
import { createPersistentService } from '../src/registry'
import { commitManagedConfigBatch, executeConfigBatch, executeDefinitionCommand, type ServiceCommandDeps } from '../src/service-commands'
import type { PersistentServiceRecord } from '../src/service-identity'

const roots: string[] = []
afterEach(async () => { await Promise.all(roots.splice(0).map(root => fsp.rm(root, { recursive: true, force: true }).catch(() => {}))) })
const uid = 'a'.repeat(32)
function input(overrides: Record<string, unknown> = {}) {
  return { id: 'web', to: 'web.localhost', cwd: '/work/web', command: ['bun', 'dev'], idleTimeoutMs: 30_000, checkCwdOnIdle: false, ...overrides } as any
}
function record(overrides: Partial<PersistentServiceRecord> = {}): PersistentServiceRecord {
  return { uid, kind: 'managed', persistence: 'persistent', id: 'web', to: 'web.localhost', cwd: '/work/web', command: ['bun', 'dev'], idleTimeoutMs: 30_000, checkCwdOnIdle: false, generation: 1, createdAt: '2026-09-13T00:00:00.000Z', ...overrides }
}
async function setup() {
  const root = await fsp.mkdtemp(join(os.tmpdir(), 'rpx-service-command-edge-'))
  roots.push(root)
  const registryDir = join(root, 'registry.d')
  return { root, registryDir, deps: (overrides: Partial<ServiceCommandDeps> = {}): ServiceCommandDeps => ({
    registryDir,
    snapshot: async () => ({ services: [], externalClaims: [] }),
    control: async () => ({ ok: true }),
    ...overrides,
  }) }
}

describe('fork edge cases: service command dependency and atomic batch failures', () => {
  it('wraps snapshot failures and validates plans when nothing changed', async () => {
    const f = await setup()
    await expect(commitManagedConfigBatch([], f.deps({ snapshot: async () => { throw 'snapshot boom' } }))).rejects.toThrow(/dependency_failed: service command dependency failed: snapshot boom/)
    let verified = false
    await expect(commitManagedConfigBatch([], f.deps(), { verifyPlan: () => { verified = true } })).resolves.toEqual([])
    expect(verified).toBe(true)
  })

  it('maps transaction failures to mutation_failed or claim_conflict', async () => {
    const f = await setup()
    await createPersistentService(record(), { dir: f.registryDir })
    await expect(commitManagedConfigBatch([
      { record: record({ command: ['changed'], generation: 2 }), operation: 'replace', expectedGeneration: 99 },
    ], f.deps())).rejects.toThrow(/mutation_failed/)
  })

  it('reports invalid daemon state snapshots and rejected daemon status', async () => {
    const f = await setup()
    const rpxDir = join(f.root, 'rpx-invalid')
    await fsp.mkdir(rpxDir)
    await fsp.writeFile(join(rpxDir, 'daemon.state.json'), '{}')
    const command = { verb: 'register' as const, uid, force: true, input: input() }
    expect(await executeDefinitionCommand(command, f.deps({ snapshot: undefined, rpxDir }))).toMatchObject({ ok: false, code: 'dependency_failed', message: expect.stringContaining('daemon state is invalid') })
    const commit = await commitManagedConfigBatch([{ record: record(), operation: 'create' }], f.deps({ rpxDir })).catch(error => error)
    expect(String(commit)).toContain('daemon state is invalid')

    const liveDir = join(f.root, 'rpx-live')
    await writeDaemonState({ rpxDir: liveDir, instanceId: 'inst', pid: process.pid, onDemand: true })
    let stopped = false
    const responder = (async () => {
      while (!stopped) {
        const requests = await listControlRequests(join(liveDir, 'control.d')).catch(() => [])
        for (const request of requests) {
          await completeControlRequestExecution({
            controlDir: join(liveDir, 'control.d'), request, daemonInstanceId: 'inst',
            reject: { code: 'denied', message: 'daemon said no' },
          }).catch(() => {})
        }
        await Bun.sleep(5)
      }
    })()
    try {
      expect(await executeDefinitionCommand(command, f.deps({ snapshot: undefined, rpxDir: liveDir }))).toMatchObject({ ok: false, code: 'dependency_failed', message: expect.stringContaining('daemon said no') })
    }
    finally {
      stopped = true
      await responder
    }
  })

  it('handles control throws and non-atomic batch success/failure', async () => {
    const f = await setup()
    const anonymous = { id: undefined, to: undefined, cwd: '/work/web', command: ['bun', 'dev'], idleTimeoutMs: 30_000, checkCwdOnIdle: false } as any
    expect(await executeDefinitionCommand({ verb: 'start', force: false, input: anonymous }, f.deps({ control: async () => { throw 'control boom' } }))).toMatchObject({ ok: false, code: 'dependency_failed', message: expect.stringContaining('control boom') })
    await createPersistentService(record(), { dir: f.registryDir })
    expect(await executeDefinitionCommand({ verb: 'start', force: true, uid, input: input({ command: ['new'] }) }, f.deps({
      snapshot: async () => ({ services: [{ ...record(), state: 'running' }], externalClaims: [] }),
      control: async () => { throw new Error('control failed') },
    }))).toMatchObject({ ok: false, code: 'dependency_failed', uid })

    const okResult = await executeConfigBatch([
      { verb: 'register', force: false, input: input({ id: 'other', to: 'other.localhost', cwd: '/work/other', command: ['batch'] }) },
    ], f.deps())
    expect(okResult).toMatchObject({ ok: true, results: [{ ok: true, action: 'created' }] })
    const failing = await executeConfigBatch([
      { verb: 'register', force: false, input: anonymous },
    ], f.deps())
    expect(failing).toMatchObject({ ok: false, failedIndex: 0 })
  })

  it('handles atomic static batch snapshot and claim failures', async () => {
    const f = await setup()
    const commands = [
      { verb: 'register-static' as const, force: false, input: { to: 'first.localhost', from: '127.0.0.1:3000' } },
    ]
    expect(await executeConfigBatch(commands, f.deps({ snapshot: async () => { throw 'snap fail' } }), { atomic: true })).toMatchObject({
      ok: false, failedIndex: 0, results: [{ code: 'dependency_failed', message: expect.stringContaining('snap fail') }],
    })
    await createPersistentService({ uid: 'c'.repeat(32), kind: 'static', persistence: 'persistent', id: 'taken', to: 'taken.localhost', from: '127.0.0.1:3000', generation: 1, createdAt: '2026-01-01' }, { dir: f.registryDir })
    const conflict = await executeConfigBatch([
      { verb: 'register-static' as const, force: false, uid: 'd'.repeat(32), input: { to: 'taken.localhost', from: '127.0.0.1:3001' } },
    ], f.deps(), { atomic: true })
    expect(conflict).toMatchObject({ ok: false, failedIndex: 0, results: [{ ok: false, code: 'claim_conflict' }] })
  })
})
