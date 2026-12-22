import { describe, expect, it } from 'bun:test'
import { projectDependencyEnv, renderDependencyEnv } from '../src/dependency-env'
import type { PersistentServiceRecord } from '../src/service-identity'

const apiUid = 'abcd'.repeat(8)
const otherUid = 'abcd' + 'e'.repeat(28)
const webUid = 'b'.repeat(32)
function record(partial: Partial<PersistentServiceRecord>): PersistentServiceRecord {
  return { uid: 'x'.repeat(32), kind: 'managed', persistence: 'persistent', cwd: '/tmp', command: ['echo'], generation: 1, createdAt: '2026-01-01', ...partial } as PersistentServiceRecord
}
function owner(overrides: Partial<PersistentServiceRecord> = {}) {
  return record({ uid: webUid, dependsOn: [{ uid: apiUid, alias: 'api' }], ...overrides })
}

describe('fork edge cases: dependency env address fallback and references', () => {
  it('derives listener endpoints from unresolved address/port fields and rejects incomplete ones', () => {
    const raw = record({ uid: apiUid, listen: { protocol: 'http', address: '127.0.0.1', port: 8201 } })
    const rendered = renderDependencyEnv({ owner: owner(), records: [raw, owner()], env: { API: '${api.host}:${api.port}' } })
    expect(rendered.env.API).toBe('localhost:8201')
    const incomplete = record({ uid: apiUid, listen: { protocol: 'http', address: 'auto', port: 'auto' } })
    expect(() => renderDependencyEnv({ owner: owner(), records: [incomplete, owner()], env: { API: '${api.host}' } })).toThrow(/unresolved/)
  })

  it('rejects undeclared explicit uids and ambiguous uid prefixes', () => {
    const raw = record({ uid: apiUid, listen: { protocol: 'http', address: '127.0.0.1', port: 8201, resolvedAddress: '127.0.0.1', resolvedPort: 8201 } })
    const undeclared = owner({ dependsOn: [] })
    expect(() => renderDependencyEnv({ owner: undeclared, records: [raw, undeclared], env: { API: `\${${apiUid}.host}` } })).toThrow(/not declared/)
    const second = record({ uid: otherUid, listen: { protocol: 'http', address: '127.0.0.1', port: 8202, resolvedAddress: '127.0.0.1', resolvedPort: 8202 } })
    const ambiguousOwner = owner({ dependsOn: [{ uid: apiUid }, { uid: otherUid }] })
    expect(() => renderDependencyEnv({ owner: ambiguousOwner, records: [raw, second, ambiguousOwner], env: { API: '${abcd.host}' } })).toThrow(/ambiguous/)
  })

  it('rejects malformed template expressions', () => {
    expect(() => renderDependencyEnv({ owner: owner(), records: [owner()], env: { API: '${dep}' } })).toThrow(/expected <name>\.<helper>/)
  })

  it('reports unbound aliases while skipping malformed templates', () => {
    const env = { BAD: '${dep}', GOOD: '${missing.host}' }
    const projection = projectDependencyEnv(owner({ dependsOn: [] }), [owner({ dependsOn: [] })], env)
    expect(projection?.unboundAliases).toEqual(['missing'])
    expect(projection?.error).toBeDefined()
  })
})
