import { describe, expect, it } from 'bun:test'
import {
  canonicalizeCwdSelector,
  dependencyStartupOrder,
  effectiveDependencyUids,
  hasDependentReferences,
  matchesSelector,
  parseDependencySelector,
  parseDependencyValue,
  resolveRawSelector,
  resolveSelector,
  serializeSelector,
} from '../src/dependency-selectors'
import type { DependencyRecordView, ParsedDependencySelector } from '../src/dependency-selectors'

const A = 'a'.repeat(32)
const B = 'b'.repeat(32)
const rec = (over: Partial<DependencyRecordView> = {}): DependencyRecordView => ({ uid: A, id: 'web', to: 'web.localhost', cwd: '/repo/web', ...over })

describe('fork edge cases: dependency selector parsing', () => {
  it('rejects malformed selector strings', () => {
    expect(() => parseDependencySelector('')).toThrow(/invalid dependency selector/)
    expect(() => parseDependencySelector('not-a-uid')).toThrow(/invalid dependency uid selector/)
    expect(() => parseDependencySelector('abc')).toThrow(/invalid dependency uid selector/)
    expect(() => parseDependencySelector('id:bad id')).toThrow(/invalid dependency id selector/)
    expect(() => parseDependencySelector('port:abc')).toThrow(/invalid dependency port selector/)
    expect(() => parseDependencySelector('port:70000')).toThrow(/out of range/)
    expect(() => parseDependencySelector('host:http://x')).toThrow(/invalid dependency host selector/)
    expect(() => parseDependencySelector('cwd:/repo#bad key')).toThrow(/cwd-key/)
    expect(() => parseDependencySelector('config:/repo')).toThrow(/expected config:<path>#<ref>/)
    expect(() => parseDependencySelector('config:/repo#bad ref')).toThrow(/invalid config ref/)
    expect(() => parseDependencySelector('ref:bad ref', { allowConfigRef: true })).toThrow(/invalid dependency ref selector/)
    expect(() => parseDependencySelector('weird:x')).toThrow(/unknown dependency selector scheme/)
  })

  it('rejects malformed alias forms', () => {
    expect(() => parseDependencyValue('dep=id:web')).toThrow(/reserved/)
    expect(() => parseDependencyValue('bad alias=id:web')).toThrow(/invalid dependency alias/)
  })

  it('handles cwd and config selectors', () => {
    expect(parseDependencySelector('cwd:./web')).toEqual({ kind: 'cwd', value: './web', cwdKey: undefined })
    expect(parseDependencySelector('cwd:/repo#main')).toEqual({ kind: 'cwd', value: '/repo', cwdKey: 'main' })
    expect(parseDependencySelector('config:/repo/rpx.config.ts#web')).toEqual({ kind: 'config', value: '/repo/rpx.config.ts', ref: 'web' })
  })
})

describe('fork edge cases: dependency selector matching and resolution', () => {
  it('matches port and cwd selectors including negative cases', () => {
    const listening = rec({ listen: { resolvedPort: 8443 } })
    expect(matchesSelector(listening, { kind: 'port', value: '8443' })).toBe(true)
    expect(matchesSelector(rec({ listen: false }), { kind: 'port', value: '8443' })).toBe(false)
    expect(matchesSelector(rec({ listen: undefined }), { kind: 'port', value: '8443' })).toBe(false)
    expect(matchesSelector(rec({ listen: {} }), { kind: 'port', value: '8443' })).toBe(false)
    expect(matchesSelector(rec({ cwdKey: 'dev' }), { kind: 'cwd', value: '/repo/web', cwdKey: 'main' })).toBe(false)
    expect(matchesSelector(rec({ cwdKey: null }), { kind: 'cwd', value: '/repo/web' })).toBe(true)
    expect(matchesSelector(rec(), { kind: 'ref', value: 'web' })).toBe(false)
    expect(matchesSelector(rec(), { kind: 'config', value: '/repo/rpx.config.ts', ref: 'web' })).toBe(false)
    expect(matchesSelector(rec(), { kind: 'other', value: 'x' } as unknown as ParsedDependencySelector)).toBe(false)
  })

  it('resolves uids by full value, prefix and ambiguity', () => {
    const A2 = 'a'.repeat(6) + 'f'.repeat(26)
    const records = [rec({ uid: A }), rec({ uid: A2, id: 'twin' }), rec({ uid: B, id: 'api' }), rec({ uid: undefined, id: 'ghost' })]
    expect(resolveSelector(records, parseDependencySelector(A.slice(0, 6)))).toMatchObject({ kind: 'ambiguous' })
    expect(resolveSelector(records, parseDependencySelector(B))).toMatchObject({ kind: 'match', record: { uid: B } })
    expect(resolveSelector(records, parseDependencySelector('ffff'))).toEqual({ kind: 'not-found' })
    expect(resolveSelector([rec({ uid: undefined })], { kind: 'id', value: 'web' })).toEqual({ kind: 'not-found' })
  })

  it('resolves raw selectors and ignores invalid ones', () => {
    const records = [rec({ uid: A, id: 'web' })]
    expect(resolveRawSelector(records, 'id:web')).toBe(A)
    expect(resolveRawSelector(records, 'not a selector')).toBeUndefined()
  })

  it('finds dependent references through direct and selector edges', () => {
    const records = [
      rec({ uid: A, id: 'a' }),
      rec({ uid: B, id: 'b', dependsOn: [{ uid: A }] }),
      rec({ uid: 'c'.repeat(32), id: 'c', dependsOnSelector: [{ selector: 'id:a' }] }),
      rec({ uid: 'd'.repeat(32), id: 'd', dependsOnSelector: [{ selector: 'id:missing' }] }),
      rec({ uid: undefined, id: 'e', dependsOnSelector: [{ selector: 'id:a' }] }),
    ]
    expect(hasDependentReferences(A, records).sort()).toEqual([B, 'c'.repeat(32)].sort())
    expect(effectiveDependencyUids(records[2]!, records)).toEqual([A])
  })

  it('orders dependencies and skips duplicates', () => {
    const C = 'c'.repeat(32)
    const records = [
      rec({ uid: A, id: 'a' }),
      rec({ uid: B, id: 'b', dependsOn: [{ uid: A }, { uid: A }] }),
      rec({ uid: C, id: 'c', dependsOn: [{ uid: B }] }),
    ]
    expect(dependencyStartupOrder(C, records)).toEqual([A, B, C])
    expect(canonicalizeCwdSelector({ kind: 'id', value: 'x' }, '/repo')).resolves.toEqual({ kind: 'id', value: 'x' })
  })
})

describe('fork edge cases: selector canonicalization and serialization', () => {
  it('absolutizes missing cwd paths and propagates unexpected errors', async () => {
    expect(await canonicalizeCwdSelector({ kind: 'cwd', value: './web' }, '/repo', async () => { throw Object.assign(new Error('missing'), { code: 'ENOENT' }) })).toEqual({ kind: 'cwd', value: '/repo/web', cwdKey: undefined })
    await expect(canonicalizeCwdSelector({ kind: 'cwd', value: '/repo' }, '/repo', async () => { throw Object.assign(new Error('denied'), { code: 'EACCES' }) })).rejects.toThrow('denied')
  })

  it('serializes every selector kind', () => {
    expect(serializeSelector({ kind: 'cwd', value: '/repo', cwdKey: 'main' })).toBe('cwd:/repo#main')
    expect(serializeSelector({ kind: 'cwd', value: '/repo' })).toBe('cwd:/repo')
    expect(serializeSelector({ kind: 'ref', value: 'web' })).toBe('ref:web')
    expect(serializeSelector({ kind: 'config', value: '/repo/rpx.config.ts', ref: 'web' })).toBe('config:/repo/rpx.config.ts#web')
    expect(serializeSelector({ kind: 'config', value: '/repo/rpx.config.ts' } as unknown as ParsedDependencySelector)).toBe('config:/repo/rpx.config.ts#')
    expect(serializeSelector({ kind: 'id', value: 'web' })).toBe('id:web')
  })
})
