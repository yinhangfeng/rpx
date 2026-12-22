import { describe, expect, it } from 'bun:test'
import type { ConfigDefinitionReport, ConfigResolveReport, ConfigSiteDefinition } from '../src/config-resolve'
import type { GlobalStatusDto, SiteStatusDto } from '../src/dashboard-status'
import type { ProjectCommandOutcome, ProjectViewDescriptor, ProjectViewModelDeps, ProjectViewOperation } from '../src/project-view-types'
import type { PersistentServiceRecord } from '../src/service-identity'
import { resolveConfigDefinitions } from '../src/config-resolve'
import { createProjectViewModel } from '../src/project-view-model'

const ROOT = '/workspace/project'
const UID = 'a'.repeat(32)
const OTHER = 'b'.repeat(32)
const descriptor: ProjectViewDescriptor = {
  version: 1, root: ROOT, configPath: `${ROOT}/rpx.config.ts`, name: 'Example', branch: 'main', expiresAt: 9999999999999, frameOrigin: null,
}
function site(overrides: Partial<ConfigSiteDefinition> & Record<string, unknown> = {}): ConfigSiteDefinition {
  return { index: 0, ref: 'web', cwd: `${ROOT}/apps/web`, cwdKey: 'dev', dependsOn: [], ...overrides } as ConfigSiteDefinition
}
function record(overrides: Partial<PersistentServiceRecord> = {}): PersistentServiceRecord {
  return { uid: UID, kind: 'managed', persistence: 'persistent', cwd: `${ROOT}/apps/web`, cwdKey: 'dev', generation: 1, createdAt: '2026-01-01', ...overrides }
}
function service(overrides: Partial<SiteStatusDto> = {}): SiteStatusDto {
  return {
    uid: UID, id: 'web-registry', host: 'web.test', cwd: `${ROOT}/apps/web`, kind: 'managed', persistence: 'persistent', state: 'running', pid: 123,
    publicUrl: 'https://web.test/', dashboardUrl: 'https://web.test/__rpx/', localUrl: 'http://localhost:8443',
    activity: { activeHttp: 0, activeWebSockets: 0, lastAccess: 0 }, capabilities: { canStart: true, canStop: true, canRestart: true, canTailLogs: true }, ...overrides,
  }
}
function status(services: SiteStatusDto[]): GlobalStatusDto {
  return {
    services, daemon: { instanceId: 'test', version: 'test', pid: 1, hostname: 'test', uptimeMs: 1, rpxDir: '/private/daemon' },
    listeners: [], sharedPorts: [], dashboard: { sitePath: '/__rpx__', management: null, ca: null, tailLines: 10 },
  }
}
function registration(overrides: Record<string, unknown>) {
  return { uid: UID, kind: 'managed', persistence: 'persistent', cwd: `${ROOT}/apps/web`, generation: 1, createdAt: '2026-01-01', ...overrides } as NonNullable<SiteStatusDto['registration']>
}
function fixture(sites = [site()], services: SiteStatusDto[] = [], overrides: Partial<ProjectViewModelDeps> = {}, records: PersistentServiceRecord[] = [], descriptorOverrides: Partial<ProjectViewDescriptor> = {}) {
  const data = { calls: [] as ProjectViewOperation[], outcome: { ok: true, uid: UID } as ProjectCommandOutcome }
  const viewDescriptor = { ...descriptor, ...descriptorOverrides }
  const deps: ProjectViewModelDeps = {
    loadConfig: async () => ({ schemaVersion: 1, configPath: viewDescriptor.configPath, sites }),
    resolveConfig: async report => ({ ...report, sites: resolveConfigDefinitions(report.sites, records) }),
    live: async () => status(services),
    run: async operation => { data.calls.push(operation); return data.outcome },
    canonicalDirectory: async path => path,
    now: () => 1000,
    ...overrides,
  }
  return { data, deps, model: createProjectViewModel(viewDescriptor, deps) }
}

describe('fork edge cases: project view model validation and context', () => {
  it('rejects invalid hostnames and duplicate dependency aliases in config reports', async () => {
    const badHost = fixture([site()], [], {
      resolveConfig: async report => ({
        ...report,
        sites: [{ ...resolveConfigDefinitions([site()], [])[0]!, to: 'bad host' }] as any,
      }),
    })
    expect((await badHost.model.state()).configError).toBe('invalid-config')
    const dupAlias = fixture([site({ dependsOn: ['ref:api', 'ref:api'] }), site({ index: 1, ref: 'api', cwd: `${ROOT}/api` })])
    expect((await dupAlias.model.state()).configError).toBe('invalid-config')
  })

  it('treats canonical directory failures as outside project and rejects malformed live status', async () => {
    const brokenCanon = fixture([site()], [service()], { canonicalDirectory: async () => { throw new Error('boom') } })
    const rows = (await brokenCanon.model.state()).services
    expect(rows[0]).toMatchObject({ outsideProject: true })
    const badStatus = fixture([site()], [], { live: async () => ({}) as GlobalStatusDto })
    expect((await badStatus.model.state()).configError).toBe('unavailable')
    const throwingLive = fixture([site()], [], { live: async () => { throw new Error('boom') } })
    const controller = new AbortController()
    expect((await throwingLive.model.state(false, controller.signal)).configError).toBe('unavailable')
  })

  it('handles rejected resolveConfig with an active signal and invalid urls', async () => {
    const f = fixture([site()], [service({ publicUrl: 'https://[', dashboardUrl: 'http://[bad', localUrl: 'http://[bad' })], {
      resolveConfig: async () => { throw new Error('reject') },
    })
    const controller = new AbortController()
    const state = await f.model.state(false, controller.signal)
    expect(state.configError).toBe('unavailable')
    expect(state.services[0]).toMatchObject({ publicUrl: null, dashboardUrl: null, localUrl: null })
  })

  it('rejects malformed dependency metadata on live registration records', async () => {
    for (const bad of [
      { dependsOn: 'bad' },
      { dependsOn: [{ uid: 'not-a-uid' }] },
      { dependsOnSelector: [{ selector: 42 }] },
      { dependsOnSelector: [{ selector: 'id:missing' }] },
      { dependsOn: [{ uid: OTHER }] },
      { dependsOnSelector: [{ selector: 'bad=' }] },
    ]) {
      const f = fixture([], [service({ registration: registration(bad as any) })])
      const state = await f.model.state()
      expect(state.services[0]!.actions).not.toContain('start')
      expect(state.services[0]!.actions).not.toContain('restart')
    }
  })

  it('stops registry recursion on cyclic dependencies and reports selector scope errors', async () => {
    const cyclic = fixture([], [service({ registration: registration({ dependsOn: [{ uid: UID }] }) })])
    expect((await cyclic.model.state()).services[0]!.actions).toContain('start')
    const outOfScope = fixture([], [service({ registration: registration({ dependsOnSelector: [{ selector: `cwd:/outside#dev` }] }) })])
    const state = await outOfScope.model.state()
    expect(state.services[0]!.actions).not.toContain('start')
    expect(state.services[0]!.actions).not.toContain('restart')
  })

  it('reports invalid dependencies inside startScope for static and registry edges', async () => {
    const staticDep = fixture(
      [site({ dependsOn: ['ref:api'] }), site({ index: 1, ref: 'api', cwd: `${ROOT}/api`, uid: OTHER, registered: true })],
      [service({ uid: OTHER, kind: 'static', cwd: `${ROOT}/api` })],
      {}, [record({ uid: OTHER, kind: 'static', cwd: `${ROOT}/api` })],
    )
    const staticResult = await staticDep.model.action({ ref: 'web' }, 'start')
    expect(staticResult).toMatchObject({ ok: false, reason: 'invalid-request' })
    const moving = fixture(
      [site({ dependsOn: ['ref:api'] }), site({ index: 1, ref: 'api', cwd: `${ROOT}/api`, uid: OTHER, registered: true })],
      [service({ uid: OTHER, cwd: `${ROOT}/moved` })],
      {}, [record({ uid: OTHER, cwd: `${ROOT}/api` })],
    )
    expect(await moving.model.action({ ref: 'web' }, 'start')).toMatchObject({ ok: false, reason: 'outside-project' })
    const badRegistry = fixture(
      [site({ dependsOn: ['id:svc'] })],
      [service({ uid: OTHER, id: 'svc', registration: registration({ uid: OTHER, dependsOn: 'bad' as any }) })],
    )
    expect((await badRegistry.model.state()).services[0]!.actions).toEqual([])
    expect(await badRegistry.model.action({ ref: 'web' }, 'start')).toMatchObject({ ok: false, reason: 'invalid-config' })
  })
})

describe('fork edge cases: project view actions', () => {
  it('expires between reading context and acting', async () => {
    let calls = 0
    const f = fixture([site()], [], { now: () => ++calls <= 3 ? 1000 : 5000 }, [], { expiresAt: 2000 })
    expect(await f.model.action({ ref: 'web' }, 'start')).toMatchObject({ ok: false, reason: 'expired' })
  })

  it('rejects actions when config path escapes project root', async () => {
    const f = fixture([site()], [], {}, [], { configPath: '/outside/rpx.config.ts' })
    expect(await f.model.action({ ref: 'web' }, 'start')).toMatchObject({ ok: false, reason: 'outside-project' })
  })

  it('rejects stop for an unregistered config site', async () => {
    const f = fixture([site()])
    expect(await f.model.action({ ref: 'web' }, 'stop')).toMatchObject({ ok: false, reason: 'unknown-service' })
  })

  it('rejects lifecycle verbs that are not offered by row capabilities', async () => {
    const f = fixture([site()], [service({ capabilities: { canStart: true, canStop: false, canRestart: false, canTailLogs: true } })], {}, [record()])
    expect(await f.model.action({ ref: 'web' }, 'stop')).toMatchObject({ ok: false, reason: 'invalid-request' })
  })

  it('rejects malformed executor outcomes', async () => {
    const f = fixture([site()], [], { run: async () => ({} as ProjectCommandOutcome) })
    expect(await f.model.action({ ref: 'web' }, 'start')).toMatchObject({ ok: false, reason: 'invalid-output' })
  })

  it('keeps the action result when post-action best-effort refresh throws', async () => {
    let failNow = false
    const f = fixture([site()], [], {
      now: () => { if (failNow) throw new Error('clock broke'); return 1000 },
      run: async () => { failNow = true; return { ok: true, uid: UID } },
    })
    const result = await f.model.action({ ref: 'web' }, 'start')
    expect(result).toMatchObject({ ok: true, uid: UID })
    expect(result.state?.updatedAt).toBe('1970-01-01T00:00:01.000Z')
  })

  it('handles an abort triggered while resolving configuration', async () => {
    const controller = new AbortController()
    const f = fixture([site()], [], {
      resolveConfig: async report => {
        controller.abort()
        return { ...report, sites: resolveConfigDefinitions(report.sites, []) }
      },
    })
    await expect(f.model.state(false, controller.signal)).rejects.toThrow(/unavailable/)
  })

  it('allows selectors that resolve to a live service and deduplicates recursive ref scopes', async () => {
    const selfSelector = fixture([], [service({ registration: registration({ dependsOnSelector: [{ selector: 'id:web-registry' }] }) })])
    expect((await selfSelector.model.state()).services[0]!.actions).toContain('start')
    const duplicateRefs = fixture([
      site({ ref: 'web', dependsOn: ['ref:api', 'ref:db'] }),
      site({ index: 1, ref: 'api', cwd: `${ROOT}/api`, dependsOn: ['ref:shared'] }),
      site({ index: 2, ref: 'db', cwd: `${ROOT}/db`, dependsOn: ['ref:shared'] }),
      site({ index: 3, ref: 'shared', cwd: `${ROOT}/shared` }),
    ])
    const state = await duplicateRefs.model.state()
    expect(state.services.map(item => item.ref)).toEqual(['web', 'api', 'db', 'shared'])
  })
})
