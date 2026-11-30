import { describe, expect, it } from 'bun:test'
import { parseDependencySelector } from '../src/dependency-selectors'
import { parseDependencyValue, resolveDependencyRefs } from '../src/dependencies'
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

describe('dependency selector parsing', () => {
  it('parses alias=selector forms', () => {
    expect(parseDependencyValue('api=id:my-api')).toMatchObject({ alias: 'api', parsed: { kind: 'id', value: 'my-api' } })
    expect(parseDependencyValue('api=port:8201')).toMatchObject({ alias: 'api', parsed: { kind: 'port', value: '8201' } })
    expect(parseDependencyValue('api=host:Auth.LOCALHOST')).toMatchObject({ alias: 'api', parsed: { kind: 'host', value: 'auth.localhost' } })
  })

  it('parses cwd composite forms', () => {
    expect(parseDependencyValue('worker=cwd:../worker#worker'))
      .toMatchObject({ alias: 'worker', parsed: { kind: 'cwd', value: '../worker', cwdKey: 'worker' } })
    expect(parseDependencyValue('api=cwd:'))
      .toMatchObject({ alias: 'api', parsed: { kind: 'cwd', value: '', cwdKey: undefined } })
    expect(parseDependencyValue('api=cwd:#marker'))
      .toMatchObject({ alias: 'api', parsed: { kind: 'cwd', value: '', cwdKey: 'marker' } })
    expect(parseDependencyValue('api=cwd:/srv/api#worker'))
      .toMatchObject({ alias: 'api', parsed: { kind: 'cwd', value: '/srv/api', cwdKey: 'worker' } })
  })

  it('parses bare uid selectors without alias', () => {
    expect(parseDependencyValue(apiUid)).toMatchObject({ alias: undefined, parsed: { kind: 'uid', value: apiUid } })
    expect(parseDependencyValue('aaaa')).toMatchObject({ alias: undefined, parsed: { kind: 'uid', value: 'aaaa' } })
  })

  it('rejects malformed values', () => {
    expect(() => parseDependencyValue('api=nonsense')).toThrow(/scheme/)
    expect(() => parseDependencyValue('api=port:8201=2')).toThrow()
    expect(() => parseDependencyValue('dep=id:x')).toThrow(/dep/)
    expect(() => parseDependencyValue('a b=id:x')).toThrow()
  })

  it('exposes the raw selector parser schemes', () => {
    expect(parseDependencySelector('id:x')).toEqual({ kind: 'id', value: 'x' })
    expect(() => parseDependencySelector('port:notanumber')).toThrow()
    expect(() => parseDependencySelector('xyz:1')).toThrow(/scheme/)
  })
})

describe('dependency ref resolution', () => {
  const records = [
    record({ uid: apiUid, id: 'api', to: 'api.localhost', cwd: '/srv/api', listen: { resolvedPort: 8201, resolvedAddress: '127.0.0.1', protocol: 'http' } }),
    record({ uid: webUid, id: 'web' }),
  ]

  it('resolves uid prefixes, ids, hosts, and ports to uid edges', async () => {
    const result = await resolveDependencyRefs(
      [
        parseDependencyValue('api=id:api'),
        parseDependencyValue('host=host:api.localhost'),
        parseDependencyValue('p=port:8201'),
        parseDependencyValue(apiUid.slice(0, 8)),
      ],
      records,
      { baseCwd: '/tmp', realpath: async value => value },
    )
    // Distinct declarations of the SAME target collapse to one uid edge.
    expect(result.dependsOn).toEqual([{ uid: apiUid, alias: 'api' }])
  })

  it('stores permitted unresolved selectors verbatim', async () => {
    const result = await resolveDependencyRefs(
      [
        parseDependencyValue('future=id:not-yet'),
        parseDependencyValue('h=host:future.localhost'),
        parseDependencyValue('w=cwd:/srv/future#worker'),
      ],
      records,
      { baseCwd: '/tmp', realpath: async value => value },
    )
    expect(result.dependsOn).toEqual([])
    expect(result.dependsOnSelector).toEqual([
      { alias: 'future', selector: 'id:not-yet' },
      { alias: 'h', selector: 'host:future.localhost' },
      { alias: 'w', selector: 'cwd:/srv/future#worker' },
    ])
  })

  it('hard-fails unresolved uid and port selectors', async () => {
    await expect(resolveDependencyRefs([parseDependencyValue('f'.repeat(32))], records, { baseCwd: '/tmp', realpath: async value => value }))
      .rejects.toThrow(/missing|not found|resolve/)
    await expect(resolveDependencyRefs([parseDependencyValue('p=port:9999')], records, { baseCwd: '/tmp', realpath: async value => value }))
      .rejects.toThrow()
  })

  it('hard-fails ambiguous matches', async () => {
    const dupes = [
      record({ uid: apiUid, id: 'dup', cwd: '/same', cwdKey: null }),
      record({ uid: webUid, id: 'other', cwd: '/same', cwdKey: null }),
    ]
    await expect(resolveDependencyRefs([parseDependencyValue('cwd:/same')], dupes, { baseCwd: '/tmp', realpath: async value => value }))
      .rejects.toThrow(/multiple|ambigu/)
  })

  it('resolves empty cwd path against the base cwd with realpath', async () => {
    const result = await resolveDependencyRefs(
      [parseDependencyValue('api=cwd:#worker')],
      [record({ uid: apiUid, cwd: '/real/path', cwdKey: 'worker' })],
      { baseCwd: '/real/path', realpath: async value => value },
    )
    expect(result.dependsOn).toEqual([{ uid: apiUid, alias: 'api' }])
  })

  it('rejects duplicate aliases within one request', async () => {
    await expect(resolveDependencyRefs(
      [parseDependencyValue('api=id:api'), parseDependencyValue('api=id:web')],
      records,
      { baseCwd: '/tmp', realpath: async value => value },
    )).rejects.toThrow(/alias/)
  })
})
