import { describe, expect, it } from 'bun:test'
import { mergeServiceViews, resolveServiceSelector } from '../src/service-selector'
import type { PersistentServiceRecord } from '../src/service-identity'

const UID = 'a'.repeat(32)
function record(overrides: Partial<PersistentServiceRecord> = {}): PersistentServiceRecord {
  return { uid: UID, kind: 'managed', persistence: 'persistent', cwd: '/repo/app', command: ['true'], generation: 1, createdAt: '2026-01-01', ...overrides }
}
function runtime(overrides: Record<string, unknown>) {
  return {
    uid: UID, kind: 'managed', persistence: 'ephemeral', cwd: '/repo/app', command: ['true'], generation: 1, createdAt: '2026-01-01',
    ...overrides,
  }
}

describe('fork edge cases: service selector listener validation and empty tokens', () => {
  it('accepts ephemeral daemon runtimes with each listener/address/port form', () => {
    const forms = [
      { listen: { protocol: 'http', address: 'auto', port: 'auto' } },
      { listen: { protocol: 'http', address: '127.0.0.1', port: 8080 } },
      { listen: { protocol: 'https', address: 'auto', port: 'upstream' } },
      { listen: { protocol: 'https', address: 'auto', port: 8080 } },
      { to: 'good.test' },
      { to: 'bad host' },
      { listen: [] },
      { listen: 42 },
    ]
    for (const form of forms) {
      const views = mergeServiceViews([], { services: [runtime(form)] })
      expect(Array.isArray(views)).toBe(true)
    }
    // A valid hostname-only ephemeral definition is retained; invalid public modes are dropped.
    expect(mergeServiceViews([], { services: [runtime({ to: 'good.test' })] })).toHaveLength(1)
    expect(mergeServiceViews([], { services: [runtime({ to: 'bad host' })] })).toHaveLength(0)
  })

  it('returns not-found for an empty selector object', () => {
    expect(resolveServiceSelector([record()], {})).toEqual({ kind: 'not-found' })
  })
})
