import { describe, expect, it } from 'bun:test'
import { sameDependencyEdges } from '../src/dependencies'

const a = 'a'.repeat(32)
const b = 'b'.repeat(32)

describe('sameDependencyEdges', () => {
  it('treats edges as sets, so reordering is not a change', () => {
    expect(sameDependencyEdges(
      { dependsOn: [{ uid: a, alias: 'x' }, { uid: b, alias: 'y' }] },
      { dependsOn: [{ uid: b, alias: 'y' }, { uid: a, alias: 'x' }] },
    )).toBe(true)
  })

  it('ignores an absent field versus an empty one', () => {
    expect(sameDependencyEdges({}, { dependsOn: [], dependsOnSelector: [] })).toBe(true)
  })

  it('detects an added, removed or re-aliased edge', () => {
    expect(sameDependencyEdges({ dependsOn: [{ uid: a, alias: 'x' }] }, { dependsOn: [{ uid: a, alias: 'x' }, { uid: b }] })).toBe(false)
    expect(sameDependencyEdges({ dependsOn: [{ uid: a, alias: 'x' }] }, { dependsOn: [] })).toBe(false)
    expect(sameDependencyEdges({ dependsOn: [{ uid: a, alias: 'x' }] }, { dependsOn: [{ uid: a, alias: 'y' }] })).toBe(false)
  })

  it('compares selector edges by text and alias', () => {
    expect(sameDependencyEdges(
      { dependsOnSelector: [{ selector: 'cwd:/work/api#api', alias: 'ibn' }] },
      { dependsOnSelector: [{ selector: 'cwd:/work/api#api', alias: 'ibn' }] },
    )).toBe(true)
    expect(sameDependencyEdges(
      { dependsOnSelector: [{ selector: 'cwd:/work/api#api', alias: 'ibn' }] },
      { dependsOnSelector: [{ selector: 'cwd:/work/api#api', alias: 'other' }] },
    )).toBe(false)
  })

  it('does not confuse a uid edge with a selector edge', () => {
    expect(sameDependencyEdges({ dependsOn: [{ uid: a, alias: 'ibn' }] }, { dependsOnSelector: [{ selector: a, alias: 'ibn' }] })).toBe(false)
  })
})
