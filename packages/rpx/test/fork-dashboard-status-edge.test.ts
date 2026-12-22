import { describe, expect, it } from 'bun:test'
import type { RegistryEntry } from '../src/registry'
import { buildSiteStatus, isGlobalStatusDto, isSiteStatusDto, localUrlForEntry } from '../src/dashboard-status'

function entry(overrides: Partial<RegistryEntry> = {}): RegistryEntry {
  return {
    uid: 'a'.repeat(32), kind: 'managed', persistence: 'persistent', createdAt: '2026-09-15T00:00:00.000Z',
    to: 'demo.localhost', cwd: '/home/dev/demo', command: ['pnpm', 'dev'], generation: 2, ...overrides,
  }
}
const caps = { start: true, restart: true, stop: true, logs: true }

describe('fork edge cases: dashboard status builders', () => {
  it('returns undefined for unresolved listeners and parses upstream array/rewrites', () => {
    expect(localUrlForEntry({ listen: { protocol: 'https', address: 'auto', port: 'auto' } })).toBeUndefined()
    const dto = buildSiteStatus({
      entry: entry({ to: undefined, from: [{ url: 'http://one' }] as any, pathRewrites: [{ from: '/a', to: '/b' }] }),
      capabilities: caps,
      publicUrl: 'http://[bad',
    })
    expect(dto.upstream).toBe('http://one')
    expect(dto.pathRewrites).toEqual([{ from: '/a', to: '/b' }])
    expect(dto.host).toBe('a'.repeat(32))
  })

  it('rejects malformed optional DTO fields', () => {
    const valid = buildSiteStatus({ entry: entry(), capabilities: caps })
    expect(isSiteStatusDto(valid)).toBe(true)
    expect(isSiteStatusDto({ ...valid, registration: { fn: () => {} } })).toBe(false)
    expect(isSiteStatusDto({ ...valid, envResolved: { bad: true } })).toBe(false)
    expect(isSiteStatusDto({ ...valid, envResolved: { injected: { A: 1 }, empty: [], unset: [] } })).toBe(false)
    expect(isSiteStatusDto({ ...valid, envResolved: { injected: {}, empty: [], unset: 'no' } })).toBe(false)
    expect(isSiteStatusDto({ ...valid, envResolved: { injected: {}, empty: [], unset: [], unboundAliases: [1] } })).toBe(false)
    expect(isGlobalStatusDto(null)).toBe(false)
  })
})
