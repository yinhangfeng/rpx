import { describe, expect, it } from 'bun:test'
import { promoteDependencySelectors, resolveDependencyRefs } from '../src/dependencies'
import type { DependencyRecordView } from '../src/dependency-selectors'

const A = 'a'.repeat(32)
const B = 'b'.repeat(32)
const C = 'c'.repeat(32)

describe('fork edge cases: dependency ref resolution', () => {
  it('rejects config/ref selectors before the config planner owns them', async () => {
    await expect(resolveDependencyRefs([{ parsed: { kind: 'ref', value: 'web' }, raw: 'ref:web' }], [], { baseCwd: '/repo' }))
      .rejects.toThrow(/resolved by the config batch planner/)
  })

  it('deduplicates identical dangling selectors', async () => {
    const result = await resolveDependencyRefs([
      { parsed: { kind: 'id', value: 'missing' }, raw: 'id:missing' },
      { parsed: { kind: 'id', value: 'missing' }, raw: 'id:missing' },
    ], [], { baseCwd: '/repo' })
    expect(result.dependsOnSelector).toEqual([{ selector: 'id:missing' }])
  })
})

describe('fork edge cases: dependency selector promotion', () => {
  const rec = (over: Partial<DependencyRecordView> & Record<string, unknown> = {}): DependencyRecordView => ({ uid: A, id: 'a', to: 'a.localhost', ...over })

  it('keeps malformed and alias-colliding entries dangling without promoting', () => {
    const records = [
      rec({ uid: A, id: 'a', dependsOn: [{ uid: B, alias: 'shared' }], dependsOnSelector: [{ selector: 'bad selector' }, { selector: 'id:c', alias: 'shared' }] }),
      rec({ uid: B, id: 'b' }),
      rec({ uid: C, id: 'c' }),
      rec({ uid: undefined, id: 'ghost', dependsOnSelector: [{ selector: 'id:b' }] }),
    ]
    expect(promoteDependencySelectors(records)).toEqual([])
  })

  it('drops duplicate edges when a selector already promoted the uid', () => {
    const records = [
      rec({ uid: A, id: 'a', dependsOnSelector: [{ selector: 'id:b' }, { selector: 'id:b' }] }),
      rec({ uid: B, id: 'b' }),
    ]
    expect(promoteDependencySelectors(records)).toEqual([{ uid: A, dependsOn: [{ uid: B }], dependsOnSelector: [] }])
  })
})
