import { describe, expect, it } from 'bun:test'
import * as fsp from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import {
  assertDependencyAcyclic,
  canonicalizeCwdSelector,
  dependencyStartupOrder,
  parseDependencySelector,
  parseDependencyValue,
} from '../src/dependency-selectors'
import { promoteDependencySelectors, resolveDependencyRefs, hasDependentReferences } from '../src/dependencies'
import { validateDependencyEdges } from '../src/registry'
import { createPersistentService, removePersistentService } from '../src/registry'
import type { PersistentServiceRecord } from '../src/service-identity'

const apiUid = 'a'.repeat(32)
const webUid = 'b'.repeat(32)
const thirdUid = 'c'.repeat(32)

function record(partial: Partial<PersistentServiceRecord>): PersistentServiceRecord {
  return {
    uid: 'x'.repeat(32),
    kind: 'managed',
    persistence: 'persistent',
    cwd: '/tmp',
    command: ['echo'],
    generation: 1,
    createdAt: new Date().toISOString(),
    ...partial,
  } as PersistentServiceRecord
}

const api = () => record({
  uid: apiUid,
  id: 'api',
  cwd: '/srv/api',
  listen: { protocol: 'http', address: '127.0.0.1', port: 8201, resolvedAddress: '127.0.0.1', resolvedPort: 8201 },
})

describe('review fixes: selectors and promotion', () => {
  it('canonicalizes relative cwd selectors to absolute paths for storage', async () => {
    const parsed = parseDependencyValue('w=cwd:../worker#worker').parsed
    const canonical = await canonicalizeCwdSelector(parsed, '/srv/web', async value => value)
    expect(canonical.value).toBe('/srv/worker')
    expect(canonical.cwdKey).toBe('worker')
  })

  it('absolutizes a not-yet-existing cwd selector (still dangling)', async () => {
    const parsed = parseDependencySelector('cwd:../future')
    const canonical = await canonicalizeCwdSelector(parsed, '/srv/web')
    expect(canonical.value).toBe('/srv/future')
  })

  it('promotes a stored absolute cwd selector uniquely', () => {
    const records = [
      api(),
      record({ uid: webUid, id: 'web', dependsOnSelector: [{ selector: 'cwd:/srv/api' }] }),
    ]
    const promotions = promoteDependencySelectors(records)
    expect(promotions).toEqual([{ uid: webUid, dependsOn: [{ uid: apiUid }], dependsOnSelector: [] }])
  })

  it('does not poison validation when a dangling selector becomes ambiguous', () => {
    const records = [
      record({ uid: apiUid, cwd: '/same', cwdKey: null }),
      record({ uid: thirdUid, cwd: '/same', cwdKey: null }),
      record({ uid: webUid, dependsOnSelector: [{ selector: 'cwd:/same' }] }),
    ]
    // Ambiguity must be tolerated at storage validation ...
    expect(() => validateDependencyEdges(records)).not.toThrow()
    // ... and promotion must leave the selector dangling rather than pick one.
    const promotions = promoteDependencySelectors(records)
    expect(promotions).toEqual([])
  })

  it('drops a dangling selector at promotion when the same uid edge already exists', () => {
    const records = [
      api(),
      record({
        uid: webUid,
        dependsOn: [{ uid: apiUid, alias: 'api' }],
        dependsOnSelector: [{ selector: 'id:api' }],
      }),
    ]
    const promotions = promoteDependencySelectors(records)
    expect(promotions).toEqual([{ uid: webUid, dependsOn: [{ uid: apiUid, alias: 'api' }], dependsOnSelector: [] }])
  })

  it('rejects cycles in the effective graph through selectors', () => {
    const records = [
      record({ uid: apiUid, id: 'api', dependsOnSelector: [{ selector: 'id:web' }] }),
      record({ uid: webUid, id: 'web', dependsOnSelector: [{ selector: 'id:api' }] }),
    ]
    expect(() => assertDependencyAcyclic(records)).toThrow(/cycle/)
  })

  it('computes a dependency closure order with dependencies first', () => {
    const db = record({ uid: thirdUid, id: 'db' })
    const apiRec = record({ uid: apiUid, id: 'api', dependsOn: [{ uid: thirdUid }] })
    const web = record({ uid: webUid, id: 'web', dependsOn: [{ uid: apiUid }] })
    const order = dependencyStartupOrder(webUid, [db, apiRec, web])
    expect(order).toEqual([thirdUid, apiUid, webUid])
  })

  it('finds dependents through resolvable selectors but not dangling ones', () => {
    const records = [
      api(),
      record({ uid: webUid, dependsOnSelector: [{ selector: 'id:api' }] }),
      record({ uid: thirdUid, dependsOnSelector: [{ selector: 'id:future' }] }),
    ]
    expect(hasDependentReferences(apiUid, records)).toEqual([webUid])
  })

  it('stores cwd dangling selectors in canonical absolute form', async () => {
    const result = await resolveDependencyRefs(
      [parseDependencyValue('w=cwd:../future#worker')],
      [api()],
      { baseCwd: '/srv/web', realpath: async value => value },
    )
    expect(result.dependsOnSelector).toEqual([{ alias: 'w', selector: 'cwd:/srv/future#worker' }])
  })
})

describe('review fixes: transaction-level deletion guard', () => {
  let registryDir: string

  function managedRecord(partial: Partial<PersistentServiceRecord>): PersistentServiceRecord {
    return {
      uid: 'x'.repeat(32),
      kind: 'managed',
      persistence: 'persistent',
      cwd: registryDir,
      command: ['echo'],
      generation: 1,
      createdAt: '2026-09-18T00:00:00Z',
      ...partial,
    } as PersistentServiceRecord
  }

  it('refuses to remove a service referenced by a uid edge', async () => {
    registryDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'rpx-dep-guard-'))
    try {
      await createPersistentService(managedRecord({ uid: apiUid }), { dir: registryDir })
      await createPersistentService(managedRecord({ uid: webUid, dependsOn: [{ uid: apiUid }] }), { dir: registryDir })
      await expect(removePersistentService(apiUid, 1, { dir: registryDir })).rejects.toThrow(/referenced by/)
    }
    finally {
      await fsp.rm(registryDir, { recursive: true, force: true })
    }
  })
})
