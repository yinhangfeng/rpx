import type { PersistentServiceRecord } from '../src/service-identity'
import { describe, expect, it } from 'bun:test'
import { mergeServiceViews, resolveServiceSelector } from '../src/service-selector'

const cwd = '/work/app'

function record(uid: string, overrides: Partial<PersistentServiceRecord> = {}): PersistentServiceRecord {
  return {
    uid,
    kind: 'managed',
    persistence: 'persistent',
    id: `service-${uid.slice(0, 4)}`,
    cwd,
    command: ['bun', 'dev'],
    generation: 1,
    createdAt: '2026-09-13T00:00:00.000Z',
    ...overrides,
  }
}

const uidA = 'abcd0000000000000000000000000000'
const uidB = 'abcd1111111111111111111111111111'
const uidC = 'cdef2222222222222222222222222222'

describe('service selector', () => {
  it('does not fall through after an ambiguous uid tier', () => {
    const services = mergeServiceViews([
      record(uidA, { id: 'first' }),
      record(uidB, { id: 'abcd' }),
    ])

    expect(resolveServiceSelector(services, { token: 'abcd' })).toMatchObject({
      kind: 'ambiguous',
      tier: 'uid',
      services: [{ uid: uidA }, { uid: uidB }],
    })
  })

  it('requires at least four hexadecimal characters for a uid prefix', () => {
    const services = mergeServiceViews([record(uidA, { id: 'abc' })])

    expect(resolveServiceSelector(services, { token: 'abc' })).toMatchObject({ kind: 'match', service: { id: 'abc' } })
    expect(resolveServiceSelector(mergeServiceViews([record(uidC, { id: 'abcd' })]), { token: 'abcd' })).toMatchObject({ kind: 'match', service: { id: 'abcd' } })
    expect(resolveServiceSelector(services, { uid: 'abc' })).toEqual({ kind: 'not-found' })
    expect(resolveServiceSelector(services, { id: 'abc' })).toEqual({ kind: 'match', service: expect.objectContaining({ id: 'abc' }) })
  })

  it('uses the uid tier before a colliding hex-shaped id and requires explicit id selection', () => {
    const services = mergeServiceViews([
      record(uidA, { id: 'web' }),
      record(uidC, { id: 'abcd' }),
    ])

    expect(resolveServiceSelector(services, { token: 'abcd' })).toMatchObject({
      kind: 'match',
      service: { uid: uidA },
    })
    expect(resolveServiceSelector(services, { id: 'abcd' })).toMatchObject({
      kind: 'match',
      service: { uid: uidC, id: 'abcd' },
    })
  })

  it('matches ids exactly and hostname selectors after normalization', () => {
    const services = mergeServiceViews([record(uidA, { id: 'web', to: 'web.localhost' })])

    expect(resolveServiceSelector(services, { id: 'we' })).toEqual({ kind: 'not-found' })
    expect(resolveServiceSelector(services, { to: 'WEB.LOCALHOST.' })).toMatchObject({
      kind: 'match',
      service: { uid: uidA },
    })
    expect(resolveServiceSelector(services, { to: 'invalid..localhost' })).toEqual({ kind: 'not-found' })
  })

  it('returns every address sharing a numeric listener port in uid order', () => {
    const services = mergeServiceViews([
      record(uidC, { listen: { protocol: 'https', resolvedAddress: '127.0.0.1', resolvedPort: 8443 } }),
      record(uidA, { listen: { protocol: 'https', resolvedAddress: '192.168.1.8', resolvedPort: 8443 } }),
    ])

    expect(resolveServiceSelector(services, { listenPort: 8443 })).toMatchObject({
      kind: 'ambiguous',
      tier: 'listen-port',
      services: [{ uid: uidA }, { uid: uidC }],
    })
  })

  it('uses numeric listener and cwd marker bare-token tiers after higher tiers have no candidates', () => {
    const services = mergeServiceViews([
      record(uidA, { cwd, cwdKey: 'worker' }),
      record(uidB, { listen: { protocol: 'https', resolvedAddress: '127.0.0.1', resolvedPort: 8443 } }),
    ])

    expect(resolveServiceSelector(services, { token: '8443' })).toMatchObject({
      kind: 'match',
      service: { uid: uidB },
    })
    expect(resolveServiceSelector(services, { token: 'worker', cwd })).toMatchObject({
      kind: 'match',
      service: { uid: uidA },
    })
  })

  it('intersects bare-token evidence with explicit cwd selectors instead of bypassing them', () => {
    const services = mergeServiceViews([
      record(uidA, { listen: { protocol: 'https', resolvedAddress: '127.0.0.1', resolvedPort: 8443 } }),
      record(uidB, { cwd, cwdKey: null, listen: { protocol: 'https', resolvedAddress: '127.0.0.1', resolvedPort: 8443 } }),
      record(uidC, { cwd, cwdKey: 'worker' }),
    ])

    expect(resolveServiceSelector(services, { token: '8443', cwd, cwdKey: 'missing' })).toEqual({ kind: 'not-found' })
    expect(resolveServiceSelector(services, { token: '8443', cwd, cwdKey: null })).toMatchObject({
      kind: 'match',
      service: { uid: uidB },
    })
    expect(resolveServiceSelector(services, { token: 'worker', cwd, cwdKey: undefined })).toMatchObject({
      kind: 'match',
      service: { uid: uidC },
    })
    expect(resolveServiceSelector(services, { token: 'worker', cwd, cwdKey: null })).toMatchObject({
      kind: 'conflict',
      matches: [
        { selector: 'cwd-key', services: [{ uid: uidC }] },
        { selector: 'cwd', services: [{ uid: uidB }] },
      ],
    })
  })

  it('selects cwd-only candidates and uses an exact cwd marker without fallback', () => {
    const services = mergeServiceViews([
      record(uidA, { cwd, cwdKey: null }),
      record(uidB, { cwd, cwdKey: 'api' }),
      record(uidC, { cwd: '/work/other', cwdKey: 'api' }),
    ])

    expect(resolveServiceSelector(services, { cwd })).toMatchObject({
      kind: 'ambiguous',
      tier: 'cwd',
      services: [{ uid: uidA }, { uid: uidB }],
    })
    expect(resolveServiceSelector(services, { cwd, cwdKey: 'api' })).toMatchObject({
      kind: 'match',
      service: { uid: uidB },
    })
    expect(resolveServiceSelector(services, { cwd, cwdKey: 'missing' })).toEqual({ kind: 'not-found' })
  })

  it('ANDs explicit selectors and rejects cross-uid evidence', () => {
    const services = mergeServiceViews([
      record(uidA, { id: 'web', to: 'web.localhost' }),
      record(uidB, { id: 'api', to: 'other.localhost' }),
    ])

    expect(resolveServiceSelector(services, { id: 'web', to: 'other.localhost', cwd })).toMatchObject({
      kind: 'conflict',
      matches: [
        { selector: 'id', services: [{ uid: uidA }] },
        { selector: 'to', services: [{ uid: uidB }] },
        { selector: 'cwd', services: [{ uid: uidA }, { uid: uidB }] },
      ],
    })
  })

  it('returns not-found when every applicable explicit selector has no match', () => {
    const services = mergeServiceViews([record(uidA)])

    expect(resolveServiceSelector(services, { id: 'missing', listenPort: 9443 })).toEqual({ kind: 'not-found' })
  })

  it('overlays persistent definitions by uid and appends daemon-owned ephemeral definitions', () => {
    const views = mergeServiceViews(
      [record(uidA, { pid: 11 })],
      {
        services: [
          { uid: uidA, state: 'failed', pid: 22 },
          {
            uid: uidB,
            kind: 'managed',
            persistence: 'ephemeral',
            id: 'preview',
            cwd: '/work/preview',
            command: ['bun', 'dev'],
            generation: 4,
            createdAt: '2026-09-13T00:00:00.000Z',
            state: 'running',
          },
        ],
      },
    )

    expect(views).toEqual([
      expect.objectContaining({ uid: uidA, persistence: 'persistent', state: 'failed', pid: 22 }),
      expect.objectContaining({ uid: uidB, persistence: 'ephemeral', state: 'running', id: 'preview' }),
    ])
  })

  it('appends only complete managed ephemeral definitions and preserves their fields', () => {
    const views = mergeServiceViews(
      [record(uidA)],
      {
        services: [
          { uid: 'd'.repeat(32), kind: 'managed', persistence: 'ephemeral', generation: 2, createdAt: '2026-09-13T01:00:00.000Z' },
          { uid: 'e'.repeat(32), kind: 'managed', persistence: 'ephemeral', cwd: '/work/preview', generation: 3, createdAt: '2026-09-13T01:00:00.000Z' },
          { uid: 'f'.repeat(32), kind: 'managed', persistence: 'ephemeral', cwd: '/work/preview', command: [], generation: 4, createdAt: '2026-09-13T01:00:00.000Z' },
          { uid: '1'.repeat(32), kind: 'managed', persistence: 'ephemeral', cwd: '/work/preview', command: ['bun', 'dev'], generation: 5, createdAt: '2026-09-13T01:00:00.000Z', listen: { protocol: 'tcp' as 'https', resolvedAddress: '127.0.0.1', resolvedPort: 8443 } },
          { uid: '2'.repeat(32), kind: 'static', persistence: 'ephemeral', id: 'static-preview', generation: 6, createdAt: '2026-09-13T01:00:00.000Z' },
          {
            uid: uidB,
            kind: 'managed',
            persistence: 'ephemeral',
            id: 'preview',
            cwd: '/work/preview',
            cwdKey: null,
            command: ['bun', 'dev'],
            generation: 7,
            createdAt: '2026-09-13T01:00:00.000Z',
            state: 'running',
            listen: { protocol: 'https', resolvedAddress: '127.0.0.1', resolvedPort: 9443 },
          },
        ],
      },
    )

    expect(views).toHaveLength(2)
    expect(views).toEqual([
      expect.objectContaining({ uid: uidA, persistence: 'persistent' }),
      expect.objectContaining({
        uid: uidB,
        kind: 'managed',
        persistence: 'ephemeral',
        id: 'preview',
        cwd: '/work/preview',
        cwdKey: null,
        command: ['bun', 'dev'],
        generation: 7,
        createdAt: '2026-09-13T01:00:00.000Z',
        state: 'running',
        listen: { protocol: 'https', resolvedAddress: '127.0.0.1', resolvedPort: 9443 },
      }),
    ])
  })
})
