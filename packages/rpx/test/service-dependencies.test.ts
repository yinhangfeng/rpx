import { describe, expect, it } from 'bun:test'
import { validateDependencyEdges } from '../src/registry'
import type { PersistentServiceRecord } from '../src/service-identity'

const apiUid = 'a'.repeat(32)
const webUid = 'b'.repeat(32)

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

describe('service dependency persistence', () => {
  it('accepts a resolved uid edge with local alias', () => {
    const records = [
      record({ uid: apiUid }),
      record({ uid: webUid, dependsOn: [{ uid: apiUid, alias: 'api' }] }),
    ]
    expect(() => validateDependencyEdges(records)).not.toThrow()
  })

  it('rejects a stored uid whose target is missing', () => {
    expect(() => validateDependencyEdges([record({ uid: webUid, dependsOn: [{ uid: apiUid }] })]))
      .toThrow(/dependsOn.*missing|missing.*dependsOn/)
  })

  it('rejects a self dependency edge', () => {
    expect(() => validateDependencyEdges([record({ uid: apiUid, dependsOn: [{ uid: apiUid }] })]))
      .toThrow(/self|cycle/)
  })

  it('rejects the reserved alias name dep', () => {
    const records = [
      record({ uid: apiUid }),
      record({ uid: webUid, dependsOn: [{ uid: apiUid, alias: 'dep' }] }),
    ]
    expect(() => validateDependencyEdges(records)).toThrow(/dep/)
  })

  it('rejects duplicate aliases across the two stored fields', () => {
    const otherUid = 'c'.repeat(32)
    const records = [
      record({ uid: apiUid }),
      record({ uid: otherUid }),
      record({
        uid: webUid,
        dependsOn: [{ uid: apiUid, alias: 'api' }],
        dependsOnSelector: [{ selector: 'id:future', alias: 'api' }],
      }),
    ]
    expect(() => validateDependencyEdges(records)).toThrow(/alias/)
  })

  it('rejects a dangling selector of a non-dangling kind (bare uid text)', () => {
    const records = [
      record({ uid: webUid, dependsOnSelector: [{ selector: apiUid }] }),
    ]
    expect(() => validateDependencyEdges(records)).toThrow(/dangling|selector/)
  })

  it('accepts permitted dangling selector kinds when unresolved', () => {
    const records = [
      record({ uid: webUid, dependsOnSelector: [
        { selector: 'id:future' },
        { selector: 'host:future.localhost' },
        { selector: 'cwd:/srv/future' },
        { selector: 'cwd:/srv/future#worker' },
      ] }),
    ]
    expect(() => validateDependencyEdges(records)).not.toThrow()
  })

  it('rejects an effective graph cycle through resolvable selector edges', () => {
    const records = [
      record({ uid: apiUid, id: 'api', dependsOnSelector: [{ selector: 'id:web' }] }),
      record({ uid: webUid, id: 'web', dependsOn: [{ uid: apiUid }] }),
    ]
    expect(() => validateDependencyEdges(records)).toThrow(/cycle/)
  })

  it('rejects a cycle directly between two resolved edges', () => {
    const records = [
      record({ uid: apiUid, dependsOn: [{ uid: webUid }] }),
      record({ uid: webUid, dependsOn: [{ uid: apiUid }] }),
    ]
    expect(() => validateDependencyEdges(records)).toThrow(/cycle/)
  })
})
