import { describe, expect, it } from 'bun:test'
import { projectDependencyEnv } from '../src/dependency-env'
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

describe('projectDependencyEnv', () => {
  const owner = {
    uid: a,
    kind: 'managed' as const,
    persistence: 'persistent' as const,
    dependsOn: [{ uid: b, alias: 'ibn' }],
  }
  const target = {
    uid: b,
    kind: 'managed' as const,
    persistence: 'persistent' as const,
    listen: { protocol: 'http' as const, resolvedAddress: '127.0.0.1', resolvedPort: 8301 },
  }

  it('reports only templated keys, so a literal secret is never echoed', () => {
    const projected = projectDependencyEnv(owner, [owner, target], {
      VITE_IBN_BASE_API: '${ibn.url}',
      TOKEN: 'secret-literal',
    })
    expect(projected).toEqual({
      injected: { VITE_IBN_BASE_API: 'http://localhost:8301' },
      empty: [],
      unset: [],
      unboundAliases: [],
    })
  })

  it('reports only the aliases a caller still has to bind', () => {
    // A resolved reference is never offered again, whatever form it took:
    // rendering accepts alias, uid and uid prefix, so the projection must too.
    for (const reference of ['ibn', b, b.slice(0, 8), 'dep']) {
      const projected = projectDependencyEnv(owner, [owner, target], { A: `\${${reference}.url}` })
      expect(projected?.unboundAliases).toEqual([])
    }

    // Two templates, one name: the suggestion list stays deduplicated.
    expect(projectDependencyEnv(owner, [owner], { A: '${other.url?}', B: '${other.host?}' })?.unboundAliases)
      .toEqual(['other'])
  })

  it('still names the alias to bind when rendering itself failed', () => {
    const projected = projectDependencyEnv(owner, [owner], { A: '${ibn.url}', C: '${unknown.url}' })
    expect(projected?.error).toContain('unresolved')
    expect(projected?.unboundAliases).toEqual(['unknown'])
  })

  it('returns undefined when nothing is templated', () => {
    expect(projectDependencyEnv(owner, [owner], { TOKEN: 'secret' })).toBeUndefined()
    expect(projectDependencyEnv(owner, [owner], {})).toBeUndefined()
  })

  it('separates empty from unset and reports a render failure', () => {
    const projected = projectDependencyEnv(owner, [owner], {
      A: '${ibn.url}',
      B: '${ibn.url?}',
    })
    // The declared alias has no address here: the hard form fails the render.
    expect(projected?.error).toContain('unresolved')
    expect(projected?.injected).toEqual({})

    const soft = projectDependencyEnv(owner, [owner, target], {
      C: '${unknown.url}',
      D: '${unknown.url?}',
    })
    expect(soft).toEqual({ injected: {}, empty: ['C'], unset: ['D'], unboundAliases: ['unknown'] })
  })
})
