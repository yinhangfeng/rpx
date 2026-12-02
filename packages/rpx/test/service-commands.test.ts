import { beforeEach, describe, expect, it } from 'bun:test'
import * as fsp from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { commitManagedConfigBatch, executeConfigBatch, executeDefinitionCommand, type ServiceCommandDeps } from '../src/service-commands'
import { createPersistentService, readAll, withRegistryTransaction } from '../src/registry'
import { writeDaemonState, writeEphemeralClaims } from '../src/daemon-control'
import type { PersistentServiceRecord } from '../src/service-identity'

let root: string
let registryDir: string
let controls: Array<{ action: string, uid?: string }>

const uid = 'a'.repeat(32)
const input = (overrides: Record<string, unknown> = {}) => ({
  id: 'web', to: 'web.localhost', cwd: '/work/web', command: ['bun', 'dev'],
  idleTimeoutMs: 30_000, checkCwdOnIdle: false,
  ...overrides,
})

function record(overrides: Partial<PersistentServiceRecord> = {}): PersistentServiceRecord {
  return { uid, kind: 'managed', persistence: 'persistent', id: 'web', to: 'web.localhost', cwd: '/work/web', command: ['bun', 'dev'], idleTimeoutMs: 30_000, checkCwdOnIdle: false, generation: 1, createdAt: '2026-09-13T00:00:00.000Z', ...overrides }
}

function deps(overrides: Partial<ServiceCommandDeps> = {}): ServiceCommandDeps {
  return {
    registryDir,
    snapshot: async () => ({ services: [], externalClaims: [] }),
    control: async request => { controls.push({ action: request.action, uid: request.uid }); return { ok: true } },
    ...overrides,
  }
}

beforeEach(async () => {
  root = await fsp.mkdtemp(path.join(os.tmpdir(), 'rpx-service-command-test-'))
  registryDir = path.join(root, 'registry.d')
  controls = []
})

describe('service commands', () => {
  it('updates a managed definition when its service type changes', async () => {
    await createPersistentService(record(), { dir: registryDir })

    const result = await executeDefinitionCommand({
      verb: 'register',
      uid,
      force: true,
      input: input({ serviceType: 'api' }),
    }, deps())

    expect(result).toMatchObject({
      ok: true,
      action: 'updated',
      changedFields: ['serviceType'],
    })
    expect((await readAll(registryDir))[0]).toMatchObject({ generation: 2, serviceType: 'api' })
  })

  it('does not treat a dashboard upstream pin as a definition change', async () => {
    const existing = record()
    await createPersistentService(existing, { dir: registryDir })
    const { updatePersistentRuntime } = await import('../src/registry')
    await updatePersistentRuntime(uid, existing.generation, { pinnedUpstreamPort: 8000 }, { dir: registryDir })

    // Re-applying the same definition must be a no-op: the pin is runtime state,
    // so a pinned service is not restarted by `rpx start --config`.
    const result = await commitManagedConfigBatch([
      { record: record(), operation: 'replace', expectedGeneration: existing.generation },
    ], deps())

    expect(result).toMatchObject([{ ok: true, uid, action: 'unchanged' }])
    expect(controls).toEqual([])
    const stored = (await readAll(registryDir))[0]!
    expect(stored.pinnedUpstreamPort).toBe(8000)
    expect(stored.upstreamPort).toBeUndefined()
  })

  it('atomically commits a new managed record and a forced replacement', async () => {
    const existing = record()
    await createPersistentService(existing, { dir: registryDir })
    const createdUid = 'b'.repeat(32)
    const created = { ...record({ uid: createdUid, id: 'api', to: 'api.localhost', cwd: '/work/api', listen: undefined, generation: 1 }), createdAt: '2026-09-18T00:00:00.000Z' }
    const replacement = { ...record({ command: ['bun', 'run', 'dev'], generation: existing.generation + 1 }) }

    const result = await commitManagedConfigBatch([
      { record: created, operation: 'create' },
      { record: replacement, operation: 'replace', expectedGeneration: existing.generation },
    ], deps())

    expect(result).toMatchObject([
      { ok: true, uid: createdUid, action: 'created' },
      { ok: true, uid, action: 'updated' },
    ])
    expect(controls).toEqual([])
    expect(await readAll(registryDir)).toMatchObject(expect.arrayContaining([
      expect.objectContaining({ uid: createdUid, id: 'api', generation: 1 }),
      expect.objectContaining({ uid, command: ['bun', 'run', 'dev'], generation: 2, pendingReplacement: undefined }),
    ]))
  })

  it('rolls back every managed config write when a later record conflicts', async () => {
    const existing = record()
    const blocking = record({ uid: 'c'.repeat(32), id: 'blocking', to: 'taken.localhost', cwd: '/work/blocking' })
    await createPersistentService(existing, { dir: registryDir })
    await createPersistentService(blocking, { dir: registryDir })
    const created = record({ uid: 'b'.repeat(32), id: 'api', to: 'api.localhost', cwd: '/work/api' })
    const replacement = record({ to: 'taken.localhost', command: ['bun', 'run', 'dev'], generation: 2 })

    await expect(commitManagedConfigBatch([
      { record: created, operation: 'create' },
      { record: replacement, operation: 'replace', expectedGeneration: existing.generation },
    ], deps())).rejects.toThrow(/claim/i)

    expect(controls).toEqual([])
    expect(await readAll(registryDir)).toEqual(expect.arrayContaining([
      expect.objectContaining(existing),
      expect.objectContaining(blocking),
    ]))
    expect((await readAll(registryDir)).find(item => item.uid === created.uid)).toBeUndefined()
  })

  it('keeps an identical forced managed config definition unchanged', async () => {
    const existing = record()
    await createPersistentService(existing, { dir: registryDir })

    const result = await commitManagedConfigBatch([
      { record: { ...existing, generation: existing.generation + 1 }, operation: 'replace', expectedGeneration: existing.generation },
    ], deps())

    expect(result).toEqual([{ ok: true, uid, action: 'unchanged' }])
    expect((await readAll(registryDir)).find(item => item.uid === uid)).toMatchObject({ generation: existing.generation })
  })

  it('commits a skip-spawn config batch without writing a daemon status request', async () => {
    const rpxDir = path.join(root, 'rpx')
    await writeDaemonState({ rpxDir, instanceId: 'current', pid: process.pid, onDemand: true })
    const created = record({ uid: 'b'.repeat(32), id: 'api', to: 'api.localhost', cwd: '/work/api', listen: undefined })

    await expect(commitManagedConfigBatch([
      { record: created, operation: 'create' },
    ], deps({ rpxDir }), { offline: true })).resolves.toMatchObject([{ ok: true, action: 'created' }])

    await expect(fsp.access(path.join(rpxDir, 'control.d'))).rejects.toThrow()
    expect(controls).toEqual([])
  })

  it('does not retarget force to a lower-priority hostname match', async () => {
    await createPersistentService(record(), { dir: registryDir })

    const result = await executeDefinitionCommand({
      verb: 'start', force: true, input: input({ id: 'new', to: 'web.localhost' }),
    }, deps())

    expect(result).toMatchObject({ ok: false, code: 'claim_conflict' })
    expect(controls).toEqual([])
  })

  it('restarts a running service after register force changes its definition', async () => {
    await createPersistentService(record(), { dir: registryDir })

    const result = await executeDefinitionCommand({
      verb: 'register', uid, force: true, input: input({ command: ['bun', 'run', 'dev'] }),
    }, deps({ snapshot: async () => ({ services: [{ ...record(), state: 'running' }], externalClaims: [] }) }))

    expect(result).toMatchObject({ ok: true, action: 'updated', restarted: true, uid, changedFields: ['command'] })
    expect(controls).toEqual([{ action: 'restart', uid }])
  })

  it('keeps a uid-only forced register persistent and reports changed fields before control', async () => {
    await createPersistentService(record(), { dir: registryDir })
    const events: string[] = []

    const result = await executeDefinitionCommand({
      verb: 'register', uid, force: true, input: input({ id: undefined, to: undefined, listen: { protocol: 'https', address: '127.0.0.1', port: 'auto' } }),
    }, deps({
      snapshot: async () => ({ services: [{ ...record(), state: 'running' }], externalClaims: [] }),
      beforeRestart: ({ changedFields }) => { events.push(changedFields.join(',')) },
      control: async request => { events.push(request.action); return { ok: true } },
    }))

    expect(result).toMatchObject({ ok: true, uid, action: 'updated', changedFields: ['id', 'to', 'listen'], restarted: true })
    expect(events).toEqual(['id,to,listen', 'restart'])
    expect(await readAll(registryDir)).toEqual([expect.objectContaining({ uid, persistence: 'persistent', generation: 2 })])
    expect((await readAll(registryDir))[0]?.id).toBeUndefined()
  })

  it('continues restart control when beforeRestart presentation throws', async () => {
    await createPersistentService(record(), { dir: registryDir })

    const result = await executeDefinitionCommand({
      verb: 'register', uid, force: true, input: input({ command: ['bun', 'run', 'dev'] }),
    }, deps({
      snapshot: async () => ({ services: [{ ...record(), state: 'running' }], externalClaims: [] }),
      beforeRestart: () => { throw new Error('renderer unavailable') },
    }))

    expect(result).toMatchObject({ ok: true, uid, action: 'updated', changedFields: ['command'], restarted: true })
    expect(controls).toEqual([{ action: 'restart', uid }])
    expect((await readAll(registryDir))[0]).toMatchObject({ uid, generation: 2, command: ['bun', 'run', 'dev'] })
  })

  it('keeps uid-only force updates persistent and notifies changed fields before restart', async () => {
    await createPersistentService(record(), { dir: registryDir })
    const events: string[] = []
    const result = await executeDefinitionCommand({ verb: 'start', uid, force: true, input: input({ id: undefined, to: undefined, listen: { protocol: 'https', address: '127.0.0.1', port: 'auto' } }) }, deps({
      snapshot: async () => ({ services: [{ ...record(), state: 'running' }], externalClaims: [] }),
      beforeRestart: ({ changedFields }) => { events.push(changedFields.join(',')) },
      control: async request => { events.push(request.action); return { ok: true } },
    }))
    expect(result).toMatchObject({ ok: true, uid, restarted: true })
    expect(events).toEqual(['id,to,listen', 'restart'])
    expect(await readAll(registryDir)).toHaveLength(1)
  })

  it('rejects create-only claim collisions and an explicit uid miss', async () => {
    await createPersistentService(record(), { dir: registryDir })

    await expect(executeDefinitionCommand({ verb: 'start', force: false, input: input() }, deps())).resolves.toMatchObject({ ok: false, code: 'claim_conflict' })
    await expect(executeDefinitionCommand({ verb: 'start', force: true, uid: 'b'.repeat(32), input: input({ id: 'missing' }) }, deps())).resolves.toMatchObject({ ok: false, code: 'uid_not_found' })
  })

  it('creates when the highest supplied locator misses and lower claims match', async () => {
    await createPersistentService(record(), { dir: registryDir })

    const result = await executeDefinitionCommand({
      verb: 'register', force: true, input: input({ id: 'new', to: 'web.localhost' }),
    }, deps())

    expect(result).toMatchObject({ ok: false, code: 'claim_conflict' })
    expect(await readAll(registryDir)).toHaveLength(1)
  })

  it('allows rename only through an explicit uid locator', async () => {
    await createPersistentService(record(), { dir: registryDir })

    const renamed = await executeDefinitionCommand({ verb: 'register', uid, force: true, input: input({ id: 'renamed' }) }, deps())
    expect(renamed).toMatchObject({ ok: true, action: 'updated', changedFields: ['id'] })

    const notRenamed = await executeDefinitionCommand({ verb: 'register', force: true, input: input({ id: 'third', to: 'web.localhost' }) }, deps())
    expect(notRenamed).toMatchObject({ ok: false, code: 'claim_conflict' })
  })

  it('rejects a hostname-located rename even when force is set', async () => {
    await createPersistentService(record(), { dir: registryDir })

    const result = await executeDefinitionCommand({
      verb: 'register', force: true, input: input({ id: undefined, to: 'web.localhost' }),
    }, deps())

    expect(result).toMatchObject({ ok: false, code: 'uid_required_for_rename' })
    expect((await readAll(registryDir))[0]).toMatchObject({ id: 'web' })
  })

  it('keeps an identical running start a no-op and starts a sleeping service', async () => {
    await createPersistentService(record({ from: '127.0.0.1:3000', pid: process.pid }), { dir: registryDir })
    const running = await executeDefinitionCommand({ verb: 'start', force: true, input: input() }, deps({ snapshot: async () => ({ services: [{ ...record(), state: 'running' }], externalClaims: [] }) }))
    expect(running).toMatchObject({ ok: true, action: 'unchanged' })
    expect(controls).toEqual([])

    const sleeping = await executeDefinitionCommand({ verb: 'start', force: true, input: input() }, deps())
    expect(sleeping).toMatchObject({ ok: true, action: 'started', uid })
    expect(controls).toEqual([{ action: 'start', uid }])
  })

  it('reports stable changed field names and permits forced managed-static conversion', async () => {
    await createPersistentService(record(), { dir: registryDir })

    const result = await executeDefinitionCommand({
      verb: 'register-static', uid, force: true, input: { id: 'web', to: 'web.localhost', from: '127.0.0.1:3000' },
    }, deps())

    expect(result).toMatchObject({ ok: true, uid, action: 'updated', changedFields: ['kind', 'from', 'cwd', 'command', 'idleTimeoutMs', 'checkCwdOnIdle'] })
    expect((await readAll(registryDir))[0]).toMatchObject({ uid, kind: 'static', from: '127.0.0.1:3000' })
  })

  it('restores the previous definition with a fresh generation after listener preparation fails', async () => {
    await createPersistentService(record({ from: '127.0.0.1:3000', pid: process.pid }), { dir: registryDir })
    const before = (await readAll(registryDir))[0]
    const result = await executeDefinitionCommand({ verb: 'start', uid, force: true, input: input({ command: ['bun', 'new'] }) }, deps({
      snapshot: async () => ({ services: [{ ...record(), state: 'running' }], externalClaims: [] }),
      control: async () => ({ ok: false, code: 'listener-preparation-failed', message: 'port unavailable' }),
    }))
    expect(result).toMatchObject({ ok: false, code: 'listener-preparation-failed' })
    expect((await readAll(registryDir))[0]).toEqual({ ...before, generation: 3 })
  })

  it('checks sleeping listener replacements without launching and rolls back bind failures', async () => {
    await createPersistentService(record(), { dir: registryDir })
    const result = await executeDefinitionCommand({ verb: 'register', uid, force: true, input: input({ to: undefined, listen: { port: 9443 } }) }, deps({
      snapshot: async () => ({ services: [{ ...record(), state: 'sleeping' }], externalClaims: [] }),
      control: async request => { controls.push(request); return { ok: false, code: 'listener-preparation-failed' } },
    }))
    expect(result.ok).toBe(false)
    expect(controls).toMatchObject([{ action: 'reconcile', uid }])
    expect((await readAll(registryDir))[0]).toMatchObject({ generation: 3, to: 'web.localhost' })
  })

  for (const claim of ['id', 'hostname', 'listener'] as const) {
    it(`reserves the previous ${claim} during a failing concurrent replacement`, async () => {
      const old = record(claim === 'listener' ? { to: undefined, listen: { protocol: 'http', address: '127.0.0.1', port: 9443 } } : {})
      await createPersistentService(old, { dir: registryDir })
      let entered!: () => void
      let release!: () => void
      const ready = new Promise<void>(resolve => { entered = resolve })
      const gate = new Promise<void>(resolve => { release = resolve })
      const pending = executeDefinitionCommand({ verb: 'start', uid, force: true, input: input({ id: 'new', to: 'new.localhost' }) }, deps({
        snapshot: async () => ({ services: [{ ...old, state: 'running' }], externalClaims: [] }),
        control: async () => { entered(); await gate; return { ok: false, code: 'listener-preparation-failed' } },
      }))
      await ready
      try {
        const competitor = await executeDefinitionCommand({ verb: 'register-static', force: false, input: claim === 'id'
          ? { id: 'web', to: 'competitor.localhost', from: '127.0.0.1:3000' }
          : claim === 'hostname' ? { id: 'competitor', to: 'web.localhost', from: '127.0.0.1:3000' }
            : { id: 'competitor', from: '127.0.0.1:3000', listen: old.listen } }, deps())
        expect(competitor).toMatchObject({ ok: false, code: 'claim_conflict' })
      }
      finally { release(); await pending }
      expect(await readAll(registryDir)).toHaveLength(1)
      expect((await readAll(registryDir))[0]).toEqual({ ...JSON.parse(JSON.stringify(old)), generation: 3, serviceType: 'web', source: 'registry' })
    })
  }

  for (const unavailable of [true, false]) {
    for (const listener of [true, false]) {
    it(`releases a ${listener ? 'listener' : 'hostname'} reservation after ${unavailable ? 'offline control' : 'explicit rejection'} without reusing generations`, async () => {
      await createPersistentService(record(), { dir: registryDir })
      const result = await executeDefinitionCommand({ verb: 'start', uid, force: true, input: input({ command: ['replacement'], ...(listener ? { to: undefined, listen: { protocol: 'http', address: '127.0.0.1', port: 9443 } } : {}) }) }, {
        registryDir,
        ...(unavailable ? {} : { control: async () => ({ ok: false, code: 'service-operation-in-progress' }) }),
      })
      expect(result.ok).toBe(false)
      expect((await readAll(registryDir))[0]).toMatchObject({ generation: 3, command: ['bun', 'dev'] })
      expect((await readAll(registryDir))[0]?.pendingReplacement).toBeUndefined()
      await withRegistryTransaction({ dir: registryDir }, async transaction => {
        await transaction.replace(uid, 3, record({ command: ['next'] }))
        await transaction.remove(uid, 4)
      })
      expect(await readAll(registryDir)).toEqual([])
    })
    }
  }

  it('does not roll back a newer concurrent generation after listener failure', async () => {
    await createPersistentService(record(), { dir: registryDir })
    await executeDefinitionCommand({ verb: 'start', uid, force: true, input: input({ command: ['bun', 'new'] }) }, deps({
      snapshot: async () => ({ services: [{ ...record(), state: 'running' }], externalClaims: [] }),
      control: async () => {
        await withRegistryTransaction({ dir: registryDir }, async transaction => {
          await transaction.commitReplacement(uid, 2)
          await transaction.replace(uid, 2, record({ command: ['bun', 'concurrent'] }))
        })
        return { ok: false, code: 'listener-preparation-failed', message: 'port unavailable' }
      },
    }))
    expect((await readAll(registryDir))[0]).toMatchObject({ generation: 3, command: ['bun', 'concurrent'] })
  })

  it('retains a changed persistent definition when launch preparation fails', async () => {
    await createPersistentService(record(), { dir: registryDir })

    const result = await executeDefinitionCommand({ verb: 'start', uid, force: true, input: input({ command: ['bun', 'new'] }) }, deps({
      snapshot: async () => ({ services: [{ ...record(), state: 'running' }], externalClaims: [] }),
      control: async request => {
        controls.push({ action: request.action, uid: request.uid })
        await withRegistryTransaction({ dir: registryDir }, transaction => transaction.commitReplacement(uid, request.generation!))
        return { ok: false, code: 'service-operation-failed', message: 'launch failed after listener commit' }
      },
    }))

    expect(result).toMatchObject({ ok: false, uid, code: 'service-operation-failed' })
    expect((await readAll(registryDir))[0]?.command).toEqual(['bun', 'new'])
  })

  it('releases the registry lock before issuing daemon control', async () => {
    await createPersistentService(record(), { dir: registryDir })

    const result = await executeDefinitionCommand({ verb: 'start', force: true, input: input() }, deps({
      control: async request => {
        controls.push({ action: request.action, uid: request.uid })
        await expect(fsp.access(path.join(registryDir, '.registry.lock'))).rejects.toMatchObject({ code: 'ENOENT' })
        return { ok: true }
      },
    }))

    expect(result).toMatchObject({ ok: true, action: 'started', uid })
  })

  it('rejects identity-free registration but creates an ephemeral start', async () => {
    const anonymous = input({ id: undefined, to: undefined, cwdKey: undefined, listen: { protocol: 'https', address: '127.0.0.1', port: 'auto' } })
    await expect(executeDefinitionCommand({ verb: 'register', force: false, input: anonymous }, deps())).resolves.toMatchObject({ ok: false, code: 'persistent_identity_required' })

    const result = await executeDefinitionCommand({ verb: 'start', force: false, input: anonymous }, deps())
    expect(result).toMatchObject({ ok: true, action: 'started' })
    expect(controls).toEqual([{ action: 'create-ephemeral', uid: undefined }])
  })

  it('uses locator semantics for static persistent identity', async () => {
    const withoutCwd = await executeDefinitionCommand({
      verb: 'register-static', force: false, input: { cwdKey: 'project', from: '127.0.0.1:3000' },
    }, deps())
    const unresolvedAuto = await executeDefinitionCommand({
      verb: 'register-static', force: false, input: { listen: { protocol: 'https', address: 'auto', port: 'auto' }, from: '127.0.0.1:3000' },
    }, deps())
    const resolvedListener = await executeDefinitionCommand({
      verb: 'register-static', force: false, input: { listen: { protocol: 'https', address: 'auto', port: 'auto', resolvedAddress: '127.0.0.1', resolvedPort: 8443 }, from: '127.0.0.1:3000' },
    }, deps())

    expect(withoutCwd).toMatchObject({ ok: false, code: 'persistent_identity_required' })
    expect(unresolvedAuto).toMatchObject({ ok: false, code: 'persistent_identity_required' })
    expect(resolvedListener).toMatchObject({ ok: true, action: 'created' })
  })

  it('ignores daemon-resolved listener fields when comparing a running definition', async () => {
    await createPersistentService(record({ to: undefined, listen: { protocol: 'https', address: 'auto', port: 'auto', resolvedAddress: '127.0.0.1', resolvedPort: 8443 } }), { dir: registryDir })

    const result = await executeDefinitionCommand({
      verb: 'register', uid, force: true, input: input({ to: undefined, listen: { protocol: 'https', address: 'auto', port: 'auto' } }),
    }, deps({ snapshot: async () => ({ services: [{ ...record(), state: 'running' }], externalClaims: [] }) }))

    expect(result).toMatchObject({ ok: true, action: 'unchanged', uid })
    expect(result.changedFields).toBeUndefined()
    expect(controls).toEqual([])
    expect((await readAll(registryDir))[0]?.generation).toBe(1)
  })

  it('updates a listener definition when its requested contract changes', async () => {
    await createPersistentService(record({ to: undefined, listen: { protocol: 'https', address: 'auto', port: 'auto', resolvedAddress: '127.0.0.1', resolvedPort: 8443 } }), { dir: registryDir })

    const result = await executeDefinitionCommand({
      verb: 'register', uid, force: true, input: input({ to: undefined, listen: { protocol: 'http', address: '127.0.0.1', port: 9443 } }),
    }, deps({ snapshot: async () => ({ services: [{ ...record(), state: 'running' }], externalClaims: [] }) }))

    expect(result).toMatchObject({ ok: true, action: 'updated', restarted: true, changedFields: ['listen'] })
    expect((await readAll(registryDir))[0]?.generation).toBe(2)
  })

  it('returns a dependency failure without mutating when the snapshot rejects', async () => {
    const result = await executeDefinitionCommand({
      verb: 'register', force: false, input: input(),
    }, deps({ snapshot: async () => { throw new Error('snapshot exploded') } }))

    expect(result).toMatchObject({ ok: false, code: 'dependency_failed', message: 'service command dependency failed: snapshot exploded' })
    expect(await readAll(registryDir)).toEqual([])
  })

  it('returns a dependency failure without mutating for an invalid default daemon snapshot', async () => {
    const rpxDir = path.join(root, 'rpx')
    await fsp.mkdir(rpxDir)
    await fsp.writeFile(path.join(rpxDir, 'daemon.state.json'), '{"broken":true}')

    const result = await executeDefinitionCommand({
      verb: 'register', force: false, input: input(),
    }, { registryDir, rpxDir })

    expect(result).toMatchObject({ ok: false, code: 'dependency_failed', message: 'service command dependency failed: daemon state is invalid' })
    expect(await readAll(registryDir)).toEqual([])
  })

  it('returns a dependency failure with the persisted uid when control rejects', async () => {
    const result = await executeDefinitionCommand({
      verb: 'start', force: false, input: input(),
    }, deps({ control: async () => { throw new Error('control exploded') } }))

    expect(result).toMatchObject({ ok: false, code: 'dependency_failed', message: 'service command dependency failed: control exploded' })
    expect(result.uid).toBeDefined()
    expect((await readAll(registryDir))[0]).toMatchObject({ uid: result.uid, id: 'web' })
  })

  for (const mode of ['create', 'replace', 'batch'] as const) {
    for (const restart of [false, true]) {
      it(`rejects ${mode} against claims published before lock acquisition${restart ? ' by a new daemon instance' : ''}`, async () => {
        const rpxDir = path.join(root, 'rpx')
        const listener = { protocol: 'https' as const, address: '127.0.0.1', port: 9443 }
        if (mode === 'replace') await createPersistentService(record(), { dir: registryDir })
        await writeDaemonState({ rpxDir, instanceId: 'old-instance', pid: process.pid, onDemand: true })
        await writeEphemeralClaims(rpxDir, { version: 1, daemonInstanceId: 'old-instance', updatedAt: '2026-09-13T00:00:00.000Z', claims: [] })
        const locked = Promise.withResolvers<void>()
        const snapshotRead = Promise.withResolvers<void>()
        const holder = withRegistryTransaction({ dir: registryDir }, async () => {
          locked.resolve()
          await snapshotRead.promise
          const instanceId = restart ? 'new-instance' : 'old-instance'
          await writeEphemeralClaims(rpxDir, {
            version: 1, daemonInstanceId: instanceId, updatedAt: '2026-09-14T00:00:00.000Z',
            claims: [{ uid: 'e'.repeat(32), ...listener }],
          })
          if (restart) await writeDaemonState({ rpxDir, instanceId, pid: process.pid, onDemand: true })
        })
        await locked.promise
        const dependencies = deps({ rpxDir, snapshot: async () => {
          snapshotRead.resolve()
          return { services: [], externalClaims: [] }
        } })
        const result = mode === 'batch'
          ? await executeConfigBatch([
              { verb: 'register-static', force: false, input: { to: 'first.localhost', from: '127.0.0.1:3000' } },
              { verb: 'register-static', force: false, input: { listen: listener, from: '127.0.0.1:3001' } },
            ], dependencies, { atomic: true })
          : await executeDefinitionCommand({
              verb: 'register', force: mode === 'replace', uid: mode === 'replace' ? uid : undefined,
              input: input({ to: undefined, listen: listener }),
            }, dependencies)
        await holder
        expect(result).toMatchObject(mode === 'batch'
          ? { ok: false, results: [{ code: 'claim_conflict' }] }
          : { ok: false, code: 'claim_conflict' })
        expect(await readAll(registryDir)).toEqual(mode === 'replace' ? [expect.objectContaining(record())] : [])
        expect(controls).toEqual([])
      })
    }
  }

  for (const mode of ['create', 'replace', 'batch'] as const) {
    for (const contents of [undefined, '{invalid', JSON.stringify({ version: 1, daemonInstanceId: 'old', claims: [] })]) {
      it(`fails closed for ${mode} fixed listeners without a readable current claim snapshot (${contents})`, async () => {
        const rpxDir = path.join(root, 'rpx')
        await writeDaemonState({ rpxDir, instanceId: 'current', pid: process.pid, onDemand: true })
        if (contents !== undefined) await fsp.writeFile(path.join(rpxDir, 'ephemeral.claims.json'), contents)
        if (mode === 'replace') await createPersistentService(record(), { dir: registryDir })
        const command = { verb: 'register' as const, force: mode === 'replace', uid: mode === 'replace' ? uid : undefined, input: input({ to: undefined, listen: { port: 9443 } }) }
        const result = mode === 'batch' ? await executeConfigBatch([command], deps({ rpxDir })) : await executeDefinitionCommand(command, deps({ rpxDir }))
        expect(result.ok).toBe(false)
        expect(await readAll(registryDir)).toEqual(mode === 'replace' ? [expect.objectContaining(record())] : [])
        expect((await executeDefinitionCommand({ verb: 'register', force: false, input: input({ id: 'safe', to: 'safe.localhost' }) }, deps({ rpxDir }))).ok).toBe(true)
      })
    }
  }

  it('rejects claims from a different daemon instance during fixed listener validation', async () => {
    const rpxDir = path.join(root, 'rpx')
    const listener = { protocol: 'https' as const, address: '127.0.0.1', port: 9443 }
    await writeDaemonState({ rpxDir, instanceId: 'current', pid: process.pid, onDemand: true })
    await writeEphemeralClaims(rpxDir, {
      version: 1, daemonInstanceId: 'previous', updatedAt: '2026-09-13T00:00:00.000Z',
      claims: [{ uid: 'e'.repeat(32), ...listener }],
    })
    const result = await executeDefinitionCommand({ verb: 'register', force: false, input: input({ to: undefined, listen: listener }) }, deps({ rpxDir }))
    expect(result).toMatchObject({ ok: false, code: 'mutation_failed' })
    expect(await readAll(registryDir)).toHaveLength(0)
  })

  it('ignores unavailable ephemeral claims when the recorded daemon PID is dead', async () => {
    const rpxDir = path.join(root, 'rpx')
    await writeDaemonState({ rpxDir, instanceId: 'dead', pid: 2000000000, onDemand: true })
    const result = await executeDefinitionCommand({ verb: 'register', force: false, input: input({ to: undefined, listen: { port: 9443 } }) }, deps({ rpxDir }))
    expect(result.ok).toBe(true)
  })

  it('rejects generated uid collisions within an atomic batch before writing', async () => {
    const result = await executeConfigBatch([
      { verb: 'register-static', force: false, input: { to: 'first.localhost', from: '127.0.0.1:3000' } },
      { verb: 'register-static', force: false, input: { to: 'second.localhost', from: '127.0.0.1:3001' } },
    ], deps({ generateUid: () => uid }), { atomic: true })
    expect(result).toMatchObject({ ok: false, results: [{ code: 'mutation_failed', message: `registry entry already exists for uid ${uid}` }] })
    expect(await readAll(registryDir)).toEqual([])
  })

  it('returns a structured failure for an identity-free atomic static item', async () => {
    const result = await executeConfigBatch([
      { verb: 'register-static', force: false, input: { from: '127.0.0.1:3000' } },
    ], deps(), { atomic: true })

    expect(result).toEqual({
      ok: false,
      results: [{
        ok: false,
        code: 'persistent_identity_required',
        message: 'persistent static definitions require identity',
      }],
      failedIndex: 0,
    })
    expect(await readAll(registryDir)).toEqual([])
  })

  it('preserves an existing record when an atomic batch generates its uid', async () => {
    await createPersistentService(record(), { dir: registryDir })
    const result = await executeConfigBatch([
      { verb: 'register-static', force: false, input: { to: 'other.localhost', from: '127.0.0.1:3000' } },
    ], deps({ generateUid: () => uid }), { atomic: true })
    expect(result).toMatchObject({ ok: false, results: [{ code: 'mutation_failed' }] })
    expect(await readAll(registryDir)).toEqual([expect.objectContaining(record())])
  })

  it('rejects existing fixed external claims in an atomic batch without writing earlier items', async () => {
    const externalClaims = [{ kind: 'listener' as const, protocol: 'https' as const, address: '127.0.0.1', port: 9443 }]
    const result = await executeConfigBatch([
      { verb: 'register-static', force: false, input: { to: 'first.localhost', from: '127.0.0.1:3000' } },
      { verb: 'register-static', force: false, input: { listen: { protocol: 'https', address: '127.0.0.1', port: 9443 }, from: '127.0.0.1:3001' } },
    ], deps({ snapshot: async () => ({ services: [], externalClaims }) }), { atomic: true })
    expect(result).toMatchObject({ ok: false, results: [{ code: 'claim_conflict' }] })
    expect(await readAll(registryDir)).toEqual([])
    expect(externalClaims).toEqual([{ kind: 'listener', protocol: 'https', address: '127.0.0.1', port: 9443 }])
  })

  it('stops config batches after the first failure without rolling back earlier items', async () => {
    const result = await executeConfigBatch([
      { verb: 'register', force: false, input: input({ id: 'first', to: 'first.localhost' }) },
      { verb: 'register', force: false, input: input({ id: 'second', to: 'first.localhost' }) },
      { verb: 'register', force: false, input: input({ id: 'third', to: 'third.localhost' }) },
    ], deps())

    expect(result).toMatchObject({ ok: false, failedIndex: 1 })
    expect(result.results).toHaveLength(2)
    expect((await readAll(registryDir)).map(service => service.id)).toEqual(['first'])
  })

  it('returns a structured batch failure after a dependency exception and skips later items', async () => {
    let snapshots = 0
    const result = await executeConfigBatch([
      { verb: 'register', force: false, input: input({ id: 'first', to: 'first.localhost' }) },
      { verb: 'register', force: false, input: input({ id: 'second', to: 'second.localhost' }) },
      { verb: 'register', force: false, input: input({ id: 'third', to: 'third.localhost' }) },
    ], deps({ snapshot: async () => {
      snapshots++
      if (snapshots === 2) throw new Error('snapshot exploded')
      return { services: [], externalClaims: [] }
    } }))

    expect(result).toMatchObject({ ok: false, failedIndex: 1 })
    expect(result.results).toHaveLength(2)
    expect(result.results[1]).toMatchObject({ ok: false, code: 'dependency_failed' })
    expect((await readAll(registryDir)).map(service => service.id)).toEqual(['first'])
  })
})
