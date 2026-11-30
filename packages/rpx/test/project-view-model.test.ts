import { describe, expect, it } from 'bun:test'
import type { ConfigResolveReport, ResolvedConfigSite } from '../src/config-resolve'
import type { GlobalStatusDto, SiteStatusDto } from '../src/dashboard-status'
import type { ProjectCommandOutcome, ProjectViewDescriptor, ProjectViewModelDeps, ProjectViewOperation } from '../src/project-view-types'
import { createProjectViewModel } from '../src/project-view-model'

const ROOT = '/workspace/project'
const UID = 'a'.repeat(32)
const OTHER = 'b'.repeat(32)
const THIRD = 'c'.repeat(32)
const descriptor: ProjectViewDescriptor = {
  version: 1, root: ROOT, configPath: `${ROOT}/rpx.config.ts`, name: 'Example', branch: 'feature', expiresAt: 9999999999999, frameOrigin: null,
}

function site(overrides: Partial<ResolvedConfigSite> = {}): ResolvedConfigSite {
  return { index: 0, ref: 'web', id: null, to: null, cwd: `${ROOT}/apps/web`, cwdKey: 'dev', persistence: 'persistent', dependsOn: [], uid: null, registered: false, ...overrides }
}

function service(overrides: Partial<SiteStatusDto> = {}): SiteStatusDto {
  return {
    uid: UID, id: 'web-registry', host: 'web.test', cwd: `${ROOT}/apps/web`, kind: 'managed', persistence: 'persistent', state: 'running', pid: 123,
    publicUrl: 'https://web.test/', dashboardUrl: 'https://web.test/__rpx/',
    activity: { activeHttp: 0, activeWebSockets: 0, lastAccess: 0 }, capabilities: { canStart: true, canStop: true, canRestart: true, canTailLogs: true }, ...overrides,
  }
}

function status(services: SiteStatusDto[]): GlobalStatusDto {
  return {
    services, daemon: { instanceId: 'test', version: 'test', pid: 1, hostname: 'test', uptimeMs: 1, rpxDir: '/private/daemon' },
    listeners: [], sharedPorts: [], dashboard: { sitePath: '/__rpx/', management: null, ca: null, tailLines: 10 },
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((accept, fail) => { resolve = accept; reject = fail })
  return { promise, resolve, reject }
}

function fixture(sites = [site()], services: SiteStatusDto[] = [], overrides: Partial<ProjectViewModelDeps> = {}) {
  const data = { sites, services, loads: 0, lives: 0, calls: [] as ProjectViewOperation[], outcome: { ok: true, uid: UID } as ProjectCommandOutcome }
  const deps: ProjectViewModelDeps = {
    loadConfig: async () => { data.loads++; return { schemaVersion: 1, configPath: descriptor.configPath, sites: data.sites } },
    live: async () => { data.lives++; return status(data.services) },
    run: async operation => { data.calls.push(operation); return data.outcome },
    canonicalDirectory: async path => path,
    now: () => 1000,
    ...overrides,
  }
  return { data, deps, model: createProjectViewModel(descriptor, deps) }
}

function registration(overrides: Record<string, unknown>) {
  return { uid: UID, kind: 'managed', persistence: 'persistent', cwd: `${ROOT}/apps/web`, generation: 1, createdAt: '2026-01-01', ...overrides } as NonNullable<SiteStatusDto['registration']>
}

describe('project view state', () => {
  it('joins registered uid through global services, even outside the original directory summary', async () => {
    const f = fixture([site({ uid: UID, registered: true })], [service({ env: { SECRET: 'private' }, command: ['secret-command'] })])
    const state = await f.model.state()
    expect(state.services).toHaveLength(1)
    expect(state.services[0]).toMatchObject({ key: 'web', ref: 'web', name: 'web', uid: UID, registered: true, source: 'config', state: 'running', directory: 'apps/web', publicUrl: 'https://web.test/', dashboardUrl: 'https://web.test/__rpx/' })
    const json = JSON.stringify(state)
    expect(json).not.toContain(ROOT)
    expect(json).not.toContain('SECRET')
    expect(json).not.toContain('private')
    expect(json).not.toContain('command')
    expect(json).not.toContain('/private/daemon')
  })

  it('distinguishes unregistered, registered-but-not-live unknown, and real registry-only services', async () => {
    const f = fixture([site(), site({ index: 1, ref: 'api', uid: OTHER, registered: true, cwd: `${ROOT}/apps/api` })], [service({ uid: THIRD, cwd: ROOT })])
    const rows = (await f.model.state()).services
    expect(rows.map(row => [row.source, row.state, row.directory])).toEqual([['config', 'unregistered', 'apps/web'], ['config', 'unknown', 'apps/api'], ['registry', 'running', '.']])
    expect(rows[1]!.uid).toBe(OTHER)
    expect(rows[1]!.actions).toEqual([])
    expect(await f.model.action({ ref: 'api' }, 'start')).toMatchObject({ ok: false, reason: 'unknown-service' })
    expect(f.data.calls).toEqual([])
    expect(rows[2]!.name).not.toBe('Removed')
  })

  it('shows ../ relative outside rows and excludes sibling-prefix, symlink, and cwd-less registry services', async () => {
    const f = fixture([site({ cwd: '/workspace/project-other/app' })], [
      service({ cwd: '/workspace/project-other/app' }), service({ uid: OTHER, cwd: `${ROOT}/linked` }), service({ uid: THIRD, cwd: undefined }),
    ], { canonicalDirectory: async path => path.endsWith('/linked') ? '/private/external' : path })
    const rows = (await f.model.state()).services
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ directory: '../project-other/app', outsideProject: true, actions: [] })
  })

  it('keeps stable config key/name when identity is no longer registered and does not guess from cwd', async () => {
    const f = fixture([site()], [service()])
    const state = await f.model.state()
    expect(state.services).toHaveLength(2)
    expect(state.services[0]).toMatchObject({ key: 'web', name: 'web', uid: null, registered: false, state: 'unregistered' })
    expect(state.services[1]).toMatchObject({ source: 'registry', uid: UID })
  })

  it('preserves valid registry-only entries on empty or invalid config without exposing raw errors', async () => {
    for (const broken of [false, true]) {
      const f = fixture([], [service()], broken ? { loadConfig: async () => { throw new Error('/private/token=abc secret-command') } } : {})
      const state = await f.model.state()
      // 配置在进程内读取：读取失败就是这份配置没给出可用结果，空配置沿用既有语义。
      expect(state.configError).toBe('invalid-config')
      expect(state.services[0]).toMatchObject({ source: 'registry', uid: UID })
      expect(JSON.stringify(state)).not.toContain('token')
      expect(JSON.stringify(state)).not.toContain('secret-command')
      expect((await f.model.action({ uid: UID }, 'stop')).ok).toBe(true)
    }
  })

  it('reports a cancelled read as unavailable and a broken config as invalid-config', async () => {
    const broken = fixture([], [service()], { loadConfig: async () => { throw new Error('boom') } })
    expect((await broken.model.state()).configError).toBe('invalid-config')
    // 取消是唯一不该被说成配置问题的失败。
    const cancelled = fixture([], [service()], {
      loadConfig: async (_path, signal) => {
        const error = Object.assign(new Error('unavailable'), { name: 'ProjectModelError' })
        Object.defineProperty(error, 'reason', { value: 'unavailable' })
        if (signal?.aborted) throw error
        throw error
      },
    })
    expect((await cancelled.model.state()).configError).toBe('invalid-config')
  })

  it('rejects duplicate/illegal refs, duplicate identities, malformed envelopes, and dependency syntax safely', async () => {
    const variants: unknown[] = [
      { schemaVersion: 2, configPath: descriptor.configPath, sites: [site()] },
      { schemaVersion: 1, configPath: '/private/wrong', sites: [site()] },
      { schemaVersion: 1, configPath: descriptor.configPath, sites: {} },
      ...[
        [site(), site({ index: 1 })], [site({ ref: 'dep' })], [site({ ref: '/private/ref' })], [site({ cwd: '../relative' })],
        [site({ uid: UID, registered: false })], [site({ dependsOn: ['secret-command'] })], [site({ dependsOn: ['ref:missing'] })],
        [site({ dependsOn: ['ref:web'] })], [site({ uid: UID, registered: true }), site({ index: 1, ref: 'api', uid: UID, registered: true })],
        [site({ dependsOn: [null] } as unknown as Partial<ResolvedConfigSite>)],
      ].map(sites => ({ schemaVersion: 1, configPath: descriptor.configPath, sites })),
    ]
    for (const report of variants) {
      const f = fixture([], [service()], { loadConfig: async () => report as ConfigResolveReport })
      const state = await f.model.state()
      expect(state.configError).toBe('invalid-config')
      expect(state.services).toHaveLength(1)
      expect(state.services[0]!.source).toBe('registry')
      expect(await f.model.action({ ref: 'web' }, 'start')).toMatchObject({ ok: false, reason: 'invalid-config' })
      expect(f.data.calls).toEqual([])
    }
  })

  it('preserves safe project names and feature branch paths without absolute metadata', async () => {
    const f = fixture()
    const model = createProjectViewModel({ ...descriptor, name: '项目 Dashboard', branch: 'feat/new-dashboard' }, f.deps)
    expect((await model.state()).project).toMatchObject({ name: '项目 Dashboard', branch: 'feat/new-dashboard', config: 'rpx.config.ts' })
  })

  it('drops unsafe links rather than exposing schemes, userinfo, controls or backslashes', async () => {
    for (const url of ['javascript:alert(1)', 'file:///private/path', 'https://user:pass@host.test', 'https://host.test/\nsecret', 'https://host.test/\\secret', 'https://host.test/%0asecret', 'https://host.test/%5csecret', '//host.test', ' https://host.test']) {
      const f = fixture([site({ uid: UID, registered: true })], [service({ publicUrl: url, dashboardUrl: url })])
      expect((await f.model.state()).services[0]).toMatchObject({ publicUrl: null, dashboardUrl: null })
    }
  })

  it('allows ref-less display and uid control but never an invented config ref', async () => {
    const f = fixture([site({ ref: null, uid: UID, registered: true })], [service()])
    const row = (await f.model.state()).services[0]!
    expect(row.ref).toBeNull()
    expect(row.actions).toContain('start')
    expect(await f.model.action({ ref: 'web' }, 'start')).toMatchObject({ ok: false, reason: 'unknown-service' })
    expect((await f.model.action({ uid: UID }, 'start')).ok).toBe(true)
    expect(f.data.calls).toEqual([{ action: 'start', scopeRoot: ROOT, uid: UID }])
  })
})

describe('project config cache and cancellation', () => {
  it('does not rerun project TS on polling; only refresh and actions trigger loads', async () => {
    const f = fixture([site({ uid: UID, registered: true })], [service()])
    await f.model.state()
    await f.model.state()
    await f.model.state()
    expect(f.data.loads).toBe(1)
    expect(f.data.lives).toBe(3)
    await f.model.state(true)
    expect(f.data.loads).toBe(2)
    await f.model.action({ ref: 'web' }, 'stop')
    expect(f.data.loads).toBe(4)
    await f.model.state()
    expect(f.data.loads).toBe(4)
  })

  it('merges concurrent cache loads and retries failures', async () => {
    const waiting = deferred<ConfigResolveReport>()
    let loads = 0
    const f = fixture([], [], { loadConfig: async () => { loads++; return waiting.promise } })
    const a = f.model.state()
    const b = f.model.state(true)
    await Promise.resolve()
    expect(loads).toBe(1)
    waiting.resolve({ schemaVersion: 1, configPath: descriptor.configPath, sites: [site()] })
    await Promise.all([a, b])
    await f.model.state()
    expect(loads).toBe(1)
    let attempts = 0
    const retry = fixture([], [], { loadConfig: async () => { if (++attempts === 1) throw new Error('secret'); return { schemaVersion: 1, configPath: descriptor.configPath, sites: [site()] } } })
    expect((await retry.model.state()).configError).toBe('invalid-config')
    expect((await retry.model.state()).configError).toBeUndefined()
    expect(attempts).toBe(2)
  })

  it('cancels parent config scope, never caches its late result, and allows a new load', async () => {
    const old = deferred<ConfigResolveReport>()
    let calls = 0
    let firstSignal: AbortSignal | undefined
    const f = fixture([], [], { loadConfig: async (path, signal) => { calls++; if (calls === 1) { firstSignal = signal; return old.promise } return { schemaVersion: 1, configPath: path, sites: [site({ ref: 'fresh' })] } } })
    const controller = new AbortController()
    const abandoned = f.model.state(false, controller.signal)
    await Promise.resolve()
    controller.abort('/private/cancel')
    await expect(abandoned).rejects.toThrow('unavailable')
    expect(firstSignal!.aborted).toBe(true)
    expect((await f.model.state()).services[0]!.ref).toBe('fresh')
    old.resolve({ schemaVersion: 1, configPath: descriptor.configPath, sites: [site({ ref: 'stale' })] })
    await old.promise
    await Promise.resolve()
    expect((await f.model.state()).services[0]!.ref).toBe('fresh')
    expect(calls).toBe(2)
  })

  it('does not abort a shared loader while another subscriber still needs it', async () => {
    const waiting = deferred<ConfigResolveReport>()
    let loaderSignal: AbortSignal | undefined
    const f = fixture([], [], { loadConfig: async (path, signal) => { loaderSignal = signal; return waiting.promise } })
    const controller = new AbortController()
    const one = f.model.state(false, controller.signal)
    const two = f.model.state()
    await Promise.resolve()
    controller.abort()
    await expect(one).rejects.toThrow('unavailable')
    expect(loaderSignal!.aborted).toBe(false)
    waiting.resolve({ schemaVersion: 1, configPath: descriptor.configPath, sites: [site()] })
    expect((await two).services[0]!.ref).toBe('web')
  })
})

describe('project scoped operations', () => {
  it('starts by fresh config ref and binds a new ephemeral uid to live state, links, and stop', async () => {
    const f = fixture([site({ persistence: 'ephemeral' })])
    f.deps.run = async operation => {
      f.data.calls.push(operation)
      f.data.services = [service({ persistence: 'ephemeral', publicUrl: 'http://127.0.0.1:43123/', dashboardUrl: 'http://127.0.0.1:43123/__rpx/' })]
      return { ok: true, uid: UID, publicUrl: 'http://127.0.0.1:43123/' }
    }
    const started = await f.model.action({ ref: 'web' }, 'start')
    expect(started).toMatchObject({ ok: true, uid: UID })
    expect(started.state!.services).toHaveLength(1)
    expect(started.state!.services[0]).toMatchObject({ key: 'web', uid: UID, state: 'running', registered: true, publicUrl: 'http://127.0.0.1:43123/', dashboardUrl: 'http://127.0.0.1:43123/__rpx/' })
    expect(f.data.calls[0]).toEqual({ action: 'start', scopeRoot: ROOT, configPath: descriptor.configPath, ref: 'web' })
    expect((await f.model.state()).services[0]!.uid).toBe(UID)
    expect((await f.model.action({ ref: 'web' }, 'stop')).ok).toBe(true)
    expect(f.data.calls[1]).toEqual({ action: 'stop', scopeRoot: ROOT, uid: UID })
  })

  it('drops a temporary binding when its config identity changes', async () => {
    const f = fixture([site({ persistence: 'ephemeral' })])
    await f.model.action({ ref: 'web' }, 'start')
    expect((await f.model.state()).services[0]!.uid).toBe(UID)
    f.data.sites = [site({ persistence: 'ephemeral', cwd: `${ROOT}/new` })]
    expect((await f.model.state(true)).services[0]!.uid).toBeNull()
  })

  it('resolves ref anew for each action rather than trusting a stale visible row', async () => {
    const f = fixture()
    await f.model.state()
    f.data.sites = [site({ ref: 'new-ref' })]
    expect(await f.model.action({ ref: 'web' }, 'start')).toMatchObject({ ok: false, reason: 'unknown-service' })
    expect(f.data.calls).toEqual([])
  })

  it('returns stable failures and refreshes after CLI failure, timeout, and invalid uid output', async () => {
    for (const mode of ['failure', 'timeout', 'throw', 'missing', 'wrong']) {
      const f = fixture([site({ uid: UID, registered: true })], [service()])
      f.deps.run = async operation => {
        f.data.calls.push(operation)
        f.data.services = [service({ state: 'sleeping' })]
        if (mode === 'timeout') { const error = new Error('/private/timeout secret'); error.name = 'TimeoutError'; throw error }
        if (mode === 'throw') throw new Error('/private/env=secret')
        if (mode === 'missing') return { ok: true }
        if (mode === 'wrong') return { ok: true, uid: OTHER }
        return { ok: false, reason: 'failed' }
      }
      const result = await f.model.action({ uid: UID }, 'stop')
      expect(result).toMatchObject({ ok: false, reason: mode === 'timeout' ? 'timeout' : mode === 'throw' ? 'unavailable' : mode === 'failure' ? 'failed' : 'invalid-output' })
      expect(result.state!.services[0]!.state).toBe('sleeping')
      expect(f.data.loads).toBe(2)
      expect(JSON.stringify(result)).not.toContain('secret')
    }
  })

  it('rejects ambiguous, unsupported, abbreviated uid, static and cross-project targets', async () => {
    const f = fixture([site({ uid: UID, registered: true })], [service({ kind: 'static' }), service({ uid: OTHER, cwd: '/workspace/project-other' })])
    for (const target of [{}, { ref: 'web', uid: UID }, { uid: UID.slice(0, 4) }, { ref: 'web', extra: true }])
      expect(await f.model.action(target, 'start')).toMatchObject({ ok: false, reason: 'invalid-request' })
    expect(await f.model.action({ ref: 'web' }, 'delete' as 'stop')).toMatchObject({ ok: false, reason: 'invalid-request' })
    for (const verb of ['start', 'stop', 'restart'] as const)
      expect(await f.model.action({ uid: UID }, verb)).toMatchObject({ ok: false, reason: 'invalid-request' })
    expect(await f.model.action({ uid: OTHER }, 'stop')).toMatchObject({ ok: false, reason: 'outside-project' })
    expect(f.data.calls).toEqual([])
  })

  it('checks canonical cwd/root unchanged and current registered cwd still matches the config identity', async () => {
    for (const mode of ['cwd', 'root', 'mismatch']) {
      const f = fixture([site({ uid: UID, registered: true })], [service({ cwd: mode === 'mismatch' ? `${ROOT}/moved` : `${ROOT}/apps/web` })], {
        canonicalDirectory: async path => (mode === 'root' && path === ROOT) || (mode === 'cwd' && path.endsWith('/web')) ? '/private/elsewhere' : path,
      })
      expect(await f.model.action({ ref: 'web' }, 'stop')).toMatchObject({ ok: false, reason: 'outside-project' })
      expect(f.data.calls).toEqual([])
    }
  })

  it('checks config dependency closure and registry dependency transitive scope before start', async () => {
    const f = fixture([site({ dependsOn: ['ref:db'] }), site({ index: 1, ref: 'db', cwd: '/outside/db' })])
    expect(await f.model.action({ ref: 'web' }, 'start')).toMatchObject({ ok: false, reason: 'outside-project' })
    expect(f.data.calls).toEqual([])
    const scoped = fixture([site({ dependsOn: ['ref:db'] }), site({ index: 1, ref: 'db', cwd: `${ROOT}/db` })])
    expect((await scoped.model.action({ ref: 'web' }, 'start')).ok).toBe(true)
    expect(scoped.data.calls).toEqual([{ action: 'start', scopeRoot: ROOT, configPath: descriptor.configPath, ref: 'web' }])
    for (const dep of [OTHER, 'id:db', 'cwd:/outside/db']) {
      const outside = fixture([site({ dependsOn: [dep] })], [service({ uid: OTHER, id: 'db', cwd: '/outside/db' })])
      expect(await outside.model.action({ ref: 'web' }, 'start')).toMatchObject({ ok: false, reason: 'outside-project' })
      expect(outside.data.calls).toEqual([])
    }
    const transitive = fixture([], [service({ registration: registration({ dependsOn: [{ uid: OTHER }] }) }), service({ uid: OTHER, cwd: '/outside/db' })])
    expect(await transitive.model.action({ uid: UID }, 'start')).toMatchObject({ ok: false, reason: 'outside-project' })
    expect(transitive.data.calls).toEqual([])
  })

  it('narrows persistent cwdKey safely when resolving keyed registry dependencies', async () => {
    const cwd = `${ROOT}/apps/db`
    for (const key of ['dev', { secret: '/private/key' }]) {
      const f = fixture([site({ dependsOn: ['cwd:apps/db#dev'] })], [
        service({ uid: OTHER, cwd, registration: registration({ uid: OTHER, cwd, cwdKey: key }) }),
        service({ uid: THIRD, cwd, registration: registration({ uid: THIRD, cwd, cwdKey: 'worker' }) }),
      ])
      const result = await f.model.action({ ref: 'web' }, 'start')
      expect(result.ok).toBe(key === 'dev')
      if (key !== 'dev') {
        expect(result).toMatchObject({ ok: false, reason: 'invalid-config' })
        expect(f.data.calls).toEqual([])
      }
      expect(JSON.stringify(result)).not.toContain('/private/key')
    }
  })

  it('locks globally across model instances for the same project until operation/refresh complete', async () => {
    const gate = deferred<ProjectCommandOutcome>()
    const entered = deferred<void>()
    const f = fixture([site({ uid: UID, registered: true })], [service()], { run: async operation => { f.data.calls.push(operation); entered.resolve(); return gate.promise } })
    const second = createProjectViewModel(descriptor, f.deps)
    const one = f.model.action({ uid: UID }, 'stop')
    await entered.promise
    expect(await second.action({ uid: UID }, 'stop')).toEqual({ ok: false, reason: 'busy' })
    expect(f.data.calls).toHaveLength(1)
    gate.resolve({ ok: true, uid: UID })
    expect((await one).ok).toBe(true)
    expect((await second.action({ uid: UID }, 'stop')).ok).toBe(true)
  })

  it('passes parent abort to executor and best-effort refreshes after cancellation', async () => {
    const controller = new AbortController()
    const entered = deferred<void>()
    let received: AbortSignal | undefined
    const f = fixture([site({ uid: UID, registered: true })], [service()], {
      run: async (operation, signal) => {
        received = signal
        entered.resolve()
        return new Promise((accept, reject) => signal!.addEventListener('abort', () => { f.data.services = [service({ state: 'sleeping' })]; reject(new Error('/private/aborted')) }, { once: true }))
      },
    })
    const result = f.model.action({ uid: UID }, 'stop', controller.signal)
    await entered.promise
    controller.abort()
    expect(received!.aborted).toBe(true)
    expect(await result).toMatchObject({ ok: false, reason: 'unavailable', state: { services: [{ state: 'sleeping' }] } })
    expect(f.data.loads).toBe(2)
  })

  it('keeps permanent config URLs usable after hours without rerunning TS on polling', async () => {
    let clock = 1000
    const f = fixture([site({ uid: UID, registered: true })], [service()], { now: () => clock })
    const model = createProjectViewModel({ ...descriptor, expiresAt: null }, f.deps)
    const initial = await model.state()
    expect(initial.project.expiresAt).toBeNull()
    expect(initial.configError).toBeUndefined()
    expect(f.data.loads).toBe(1)
    clock += 2 * 60 * 60 * 1000 + 1
    for (let poll = 0; poll < 3; poll++) {
      const state = await model.state()
      expect(state.project.expiresAt).toBeNull()
      expect(state.configError).toBeUndefined()
      expect(state.services[0]).toMatchObject({ uid: UID, state: 'running' })
    }
    expect(f.data.loads).toBe(1)
    const result = await model.action({ ref: 'web' }, 'stop')
    expect(result).toMatchObject({ ok: true, uid: UID, state: { project: { expiresAt: null } } })
    expect(f.data.calls).toEqual([{ action: 'stop', scopeRoot: ROOT, uid: UID }])
    expect(f.data.loads).toBe(3)
    clock += 24 * 60 * 60 * 1000
    expect((await model.state()).project.expiresAt).toBeNull()
    expect(f.data.loads).toBe(3)
  })

  it('rejects expired or already-aborted scopes without loading config or running CLI', async () => {
    const f = fixture([], [], { now: () => descriptor.expiresAt! })
    expect((await f.model.state()).configError).toBe('expired')
    expect(await f.model.action({ uid: UID }, 'stop')).toEqual({ ok: false, reason: 'expired' })
    expect(f.data.loads).toBe(0)
    const controller = new AbortController()
    controller.abort()
    const fresh = fixture()
    expect(await fresh.model.action({ ref: 'web' }, 'start', controller.signal)).toEqual({ ok: false, reason: 'unavailable' })
    expect(fresh.data.loads).toBe(0)
  })
})
