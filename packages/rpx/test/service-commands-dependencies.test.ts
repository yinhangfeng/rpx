import { beforeEach, describe, expect, it } from 'bun:test'
import * as fsp from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { executeDefinitionCommand, type ServiceCommandDeps } from '../src/service-commands'
import { createPersistentService, readAll } from '../src/registry'
import type { PersistentServiceRecord } from '../src/service-identity'

let root: string
let registryDir: string
const apiUid = 'a'.repeat(32)
const webUid = 'b'.repeat(32)
const uid = webUid

function baseRecord(overrides: Partial<PersistentServiceRecord> = {}): PersistentServiceRecord {
  return {
    uid: webUid,
    kind: 'managed',
    persistence: 'persistent',
    id: 'web',
    cwd: '/work/web',
    command: ['bun', 'dev'],
    idleTimeoutMs: 30_000,
    checkCwdOnIdle: false,
    listen: { protocol: 'http', address: '127.0.0.1', port: 8200, resolvedAddress: '127.0.0.1', resolvedPort: 8200 },
    generation: 1,
    createdAt: '2026-09-17T00:00:00.000Z',
    ...overrides,
  }
}

function apiRecord(overrides: Partial<PersistentServiceRecord> = {}): PersistentServiceRecord {
  return baseRecord({
    uid: apiUid,
    id: 'api',
    cwd: '/work/api',
    listen: { protocol: 'http', address: '127.0.0.1', port: 8201, resolvedAddress: '127.0.0.1', resolvedPort: 8201 },
    ...overrides,
  })
}

const input = (overrides: Record<string, unknown> = {}) => ({
  id: 'web',
  cwd: '/work/web',
  command: ['bun', 'dev'],
  idleTimeoutMs: 30_000,
  checkCwdOnIdle: false,
  listen: { protocol: 'http' as const, address: '127.0.0.1', port: 8200, resolvedAddress: '127.0.0.1', resolvedPort: 8200 },
  ...overrides,
})

function deps(overrides: Partial<ServiceCommandDeps> = {}): ServiceCommandDeps {
  return {
    registryDir,
    snapshot: async () => ({ services: [], externalClaims: [] }),
    control: async () => ({ ok: true }),
    ...overrides,
  }
}

beforeEach(async () => {
  root = await fsp.mkdtemp(path.join(os.tmpdir(), 'rpx-dep-cmd-'))
  registryDir = path.join(root, 'registry.d')
})

describe('service dependency commands', () => {
  it('restarts a running service when dependsOn is added', async () => {
    await createPersistentService(apiRecord({ listen: { protocol: 'http', address: '127.0.0.1', port: 8201, resolvedAddress: '127.0.0.1', resolvedPort: 8201 } }), { dir: registryDir })
    await createPersistentService(baseRecord(), { dir: registryDir })
    const controls: string[] = []

    const result = await executeDefinitionCommand({
      verb: 'register', uid, force: true,
      input: input({ dependsOn: [{ uid: apiUid, alias: 'api' }] }),
    }, deps({
      snapshot: async () => ({ services: [{ uid: webUid, generation: 1, state: 'running' }], externalClaims: [] }),
      control: async request => { controls.push(request.action); return { ok: true } },
    }))

    expect(result).toMatchObject({ ok: true, uid: webUid, restarted: true, changedFields: ['dependsOn'] })
    expect(controls).toEqual(['restart'])
    expect((await readAll(registryDir)).find(record => record.uid === webUid)).toMatchObject({
      generation: 2,
      dependsOn: [{ uid: apiUid, alias: 'api' }],
    })
  })

  it('updates a sleeping service definition without spawning', async () => {
    await createPersistentService(apiRecord({ listen: { protocol: 'http', address: '127.0.0.1', port: 8201, resolvedAddress: '127.0.0.1', resolvedPort: 8201 } }), { dir: registryDir })
    await createPersistentService(baseRecord(), { dir: registryDir })
    const controls: string[] = []

    const result = await executeDefinitionCommand({
      verb: 'register', uid, force: true,
      input: input({ dependsOnSelector: [{ selector: 'id:future', alias: 'future' }] }),
    }, deps({
      control: async request => { controls.push(request.action); return { ok: true } },
    }))

    expect(result.ok).toBe(true)
    expect(result.restarted).not.toBe(true)
    expect(controls).toEqual([])
    expect((await readAll(registryDir)).find(record => record.uid === webUid)).toMatchObject({
      dependsOnSelector: [{ selector: 'id:future', alias: 'future' }],
    })
  })

  it('refuses unregistering a service referenced by a uid edge', async () => {
    await createPersistentService(apiRecord(), { dir: registryDir })
    await createPersistentService(baseRecord({ dependsOn: [{ uid: apiUid, alias: 'api' }] }), { dir: registryDir })

    const { hasDependentReferences } = await import('../src/dependencies')
    const records = await readAll(registryDir)
    expect(hasDependentReferences(apiUid, records)).toEqual([webUid])
  })

  it('refuses unregistering a service referenced by a currently resolvable selector', async () => {
    await createPersistentService(apiRecord(), { dir: registryDir })
    await createPersistentService(baseRecord({ dependsOnSelector: [{ selector: `cwd:/work/api`, alias: 'api' }] }), { dir: registryDir })

    const { hasDependentReferences } = await import('../src/dependencies')
    const records = await readAll(registryDir)
    expect(hasDependentReferences(apiUid, records)).toEqual([webUid])
  })

  it('does not block deletion when a dangling selector matches nothing', async () => {
    await createPersistentService(apiRecord(), { dir: registryDir })
    await createPersistentService(baseRecord({ dependsOnSelector: [{ selector: 'id:future', alias: 'future' }] }), { dir: registryDir })

    const { hasDependentReferences } = await import('../src/dependencies')
    const records = await readAll(registryDir)
    expect(hasDependentReferences(apiUid, records)).toEqual([])
  })
})
