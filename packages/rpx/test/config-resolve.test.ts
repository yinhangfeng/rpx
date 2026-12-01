import { describe, expect, it } from 'bun:test'
import { buildConfigResolveReport, CONFIG_RESOLVE_SCHEMA_VERSION, describeConfigSites, resolveConfigDefinitions, resolveConfigSites } from '../src/config-resolve'
import type { NormalizedConfigManagedSite } from '../src/managed-site'
import type { PersistentServiceRecord } from '../src/service-identity'

const CWD = '/repo/apps/web'

function site(overrides: Partial<NormalizedConfigManagedSite['input']> = {}, index = 0, ref = 'web'): NormalizedConfigManagedSite {
  return {
    index,
    ref,
    dependsOn: [],
    input: {
      cwd: CWD,
      cwdKey: 'app-dev',
      command: ['pnpm', 'dev'],
      idleTimeoutMs: 900_000,
      ...overrides,
    },
  }
}

function record(overrides: Partial<PersistentServiceRecord> = {}): PersistentServiceRecord {
  return {
    uid: 'a'.repeat(32),
    kind: 'managed',
    persistence: 'persistent',
    cwd: CWD,
    cwdKey: 'app-dev',
    command: ['pnpm', 'dev'],
    idleTimeoutMs: 900_000,
    generation: 1,
    createdAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  } as PersistentServiceRecord
}

describe('resolveConfigSites', () => {
  it('reports a site whose identity is not in the registry as unregistered', () => {
    const [resolved] = resolveConfigSites([site()], [])
    expect(resolved).toMatchObject({ ref: 'web', cwd: CWD, cwdKey: 'app-dev', persistence: 'persistent', uid: null, registered: false })
  })

  it('matches an existing definition by cwd identity and reports its uid', () => {
    const existing = record()
    const [resolved] = resolveConfigSites([site()], [existing])
    expect(resolved).toMatchObject({ uid: existing.uid, registered: true })
  })

  it('does not match a record that shares the cwd but uses another cwdKey', () => {
    const [resolved] = resolveConfigSites([site()], [record({ cwdKey: 'dev-single' })])
    expect(resolved.registered).toBe(false)
  })

  it('marks a site without a stable identity as ephemeral and never matches it', () => {
    // cwdKey undefined (not null) is what leaves a site without a definition identity.
    const [resolved] = resolveConfigSites([site({ cwdKey: undefined })], [record()])
    expect(resolved).toMatchObject({ persistence: 'ephemeral', registered: false, uid: null })
  })

  it('publishes the fields a tool needs and nothing secret', () => {
    const [resolved] = resolveConfigSites([site({ env: { TOKEN: 'secret' } })], [])
    expect(JSON.stringify(resolved)).not.toContain('secret')
    expect(Object.keys(resolved).sort()).toEqual([
      'cwd',
      'cwdKey',
      'dependsOn',
      'id',
      'index',
      'persistence',
      'ref',
      'registered',
      'to',
      'uid',
    ])
  })

  it('keeps every site, in config order, with its dependency refs', () => {
    const sites = [site({ cwd: '/repo/apps/db' }, 0, 'db'), site({ dependsOn: [] }, 1, 'web')]
    sites[1]!.dependsOn = ['db']
    const resolved = resolveConfigSites(sites, [])
    expect(resolved.map(item => item.ref)).toEqual(['db', 'web'])
    expect(resolved[1]!.dependsOn).toEqual(['db'])
  })
})

describe('cacheable config definitions', () => {
  it('keeps every locator input without caching registry results or secrets', () => {
    const listen = { protocol: 'https' as const, address: '127.0.0.1', port: 8443, resolvedAddress: '127.0.0.1', resolvedPort: 8443 }
    const input = site({ id: 'web-id', cwdKey: undefined, listen, env: { TOKEN: 'secret' } })
    const definitions = describeConfigSites([input])
    expect(definitions[0]).toMatchObject({ id: 'web-id', listen })
    expect(definitions[0]!.cwdKey).toBeUndefined()
    const serialized = JSON.stringify(definitions)
    for (const hidden of ['secret', 'command', 'registered', 'uid']) expect(serialized).not.toContain(hidden)
    listen.port = 9000
    input.dependsOn.push('ref:db')
    expect(definitions[0]!.listen!.port).toBe(8443)
    expect(definitions[0]!.dependsOn).toEqual([])
  })

  it('preserves absent cwdKey versus the explicit cwd-only locator', () => {
    const definitions = describeConfigSites([site({ cwdKey: undefined }), site({ cwdKey: null }, 1, 'cwd-only')])
    expect(resolveConfigDefinitions(definitions, [record({ cwdKey: null })]).map(item => [item.persistence, item.registered]))
      .toEqual([['ephemeral', false], ['persistent', true]])
  })

  it('resolves the same cached definitions against new registry snapshots for every locator', () => {
    const listen = { protocol: 'https' as const, address: '127.0.0.1', port: 8443, resolvedAddress: '127.0.0.1', resolvedPort: 8443 }
    for (const identity of [{ id: 'web-id' }, { to: 'web.test' }, { cwdKey: 'app-dev' }, { cwdKey: null }, { cwdKey: undefined, listen }]) {
      const definitions = describeConfigSites([site(identity)])
      const first = record(identity)
      const second = record({ ...identity, uid: 'b'.repeat(32) })
      expect(resolveConfigDefinitions(definitions, [])[0]).toMatchObject({ uid: null, registered: false })
      expect(resolveConfigDefinitions(definitions, [first])[0]).toMatchObject({ uid: first.uid, registered: true })
      expect(resolveConfigDefinitions(definitions, [])[0]).toMatchObject({ uid: null, registered: false })
      expect(resolveConfigDefinitions(definitions, [second])[0]).toMatchObject({ uid: second.uid, registered: true })
      expect(resolveConfigDefinitions(definitions, [second])).toEqual(resolveConfigSites([site(identity)], [second]))
    }
  })

  it('retains the shared identity precedence instead of falling back to a matching cwd', () => {
    const preferred = record({ id: 'web-id', cwd: '/repo/other' })
    const cwdMatch = record({ uid: 'b'.repeat(32) })
    const definitions = describeConfigSites([site({ id: 'web-id' })])
    expect(resolveConfigDefinitions(definitions, [cwdMatch])[0]!.uid).toBeNull()
    expect(resolveConfigDefinitions(definitions, [cwdMatch, preferred])[0]!.uid).toBe(preferred.uid)
  })
})

describe('buildConfigResolveReport', () => {
  it('wraps the resolution in a versioned envelope', () => {
    const report = buildConfigResolveReport('/repo/rpx.config.ts', [site()], [])
    expect(report.schemaVersion).toBe(CONFIG_RESOLVE_SCHEMA_VERSION)
    expect(report.configPath).toBe('/repo/rpx.config.ts')
    expect(report.sites).toHaveLength(1)
  })
})
