import type { ResolvedSite, SiteResolver } from '../src/site-resolver'
import type { SiteLauncher, SiteProcessHandle, SiteSnapshot } from '../src/site-supervisor'
import type { RegistryEntry } from '../src/registry'
import type { NormalizedManagedServiceInput } from '../src/managed-site'
import type { ServiceUid } from '../src/service-identity'
import { afterEach, describe, expect, it, spyOn } from 'bun:test'
import * as fsp from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { log } from '../src/logger'
import { isDecisive, SiteSupervisor } from '../src/site-supervisor'

/** A controllable fake process: tests resolve `exit` to simulate it dying. */
function fakeProc(pid: number): { handle: SiteProcessHandle, signals: NodeJS.Signals[], exit: (code: number | null) => void } {
  const signals: NodeJS.Signals[] = []
  let resolveExit!: (code: number | null) => void
  const exited = new Promise<number | null>((r) => { resolveExit = r })
  return {
    signals,
    exit: code => resolveExit(code),
    handle: {
      pid,
      exited,
      // Realistic: a signalled dev server exits, so the supervisor's kill resolves.
      stop: (signal = 'SIGTERM') => {
        signals.push(signal)
        resolveExit(null)
      },
    },
  }
}

const stacksSite = (overrides: Partial<ResolvedSite> = {}): ResolvedSite => ({
  uid: PERSISTENT_UID,
  persistence: 'persistent',
  definition: managedDefinition({ id: 'myapp.localhost', to: 'myapp.localhost', cwd: '/home/dev/Code/myapp', command: ['./buddy', 'dev'] }),
  publicEntry: { id: 'myapp.localhost', to: 'myapp.localhost' },
  host: 'myapp.localhost',
  id: 'myapp.localhost',
  dir: '/home/dev/Code/myapp',
  command: './buddy dev',
  env: { STACKS_PROXY_MANAGED: '1', APP_URL: 'https://myapp.localhost' },
  routes: [
    { path: '/', portEnv: 'PORT', defaultPort: 3000, readyGate: true },
    { path: '/api', portEnv: 'PORT_API', defaultPort: 3008, stripPrefix: false, readyGate: false },
    { path: '/docs', portEnv: 'PORT_DOCS', defaultPort: 3006, stripPrefix: true, readyGate: false },
  ],
  selfRegisters: false,
  idleTimeoutMs: 60_000,
  source: 'discovered',
  ...overrides,
} as ResolvedSite)

const EPHEMERAL_UID = '22222222222222222222222222222222' as ServiceUid
const PERSISTENT_UID = '33333333333333333333333333333333' as ServiceUid

function managedDefinition(overrides: Partial<NormalizedManagedServiceInput> = {}): NormalizedManagedServiceInput {
  return {
    id: 'ephemeral-api',
    to: 'ephemeral-api.localhost',
    cwd: '/srv/ephemeral-api',
    command: ['bun', 'run', 'dev'],
    idleTimeoutMs: 25,
    checkCwdOnIdle: false,
    ...overrides,
  }
}

function resolverFor(site: ResolvedSite | null): SiteResolver {
  return {
    resolve: host => (site && host === site.host ? site : null),
    resolveId: id => (site && id === site.id ? site : null),
    list: () => site ? [site] : [],
  }
}

describe('SiteSupervisor', () => {
  let rpxDir: string
  const supervisors: SiteSupervisor[] = []

  afterEach(async () => {
    await Promise.all(supervisors.map(s => s.stopAll()))
    supervisors.length = 0
    if (rpxDir)
      await fsp.rm(rpxDir, { recursive: true, force: true }).catch(() => {})
  })

  async function mkdir(): Promise<string> {
    rpxDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'rpx-sites-'))
    return rpxDir
  }

  it('does not publish a readiness probe that finishes after the stop barrier', async () => {
    await mkdir()
    const proc = fakeProc(4242)
    let release!: (ready: boolean) => void
    let published = 0
    const sup = new SiteSupervisor({
      resolver: resolverFor(stacksSite({ routes: [{ portEnv: 'PORT', readyGate: true }] })), rpxDir,
      launcher: () => proc.handle, pickPort: async () => 3000,
      probePort: () => new Promise(resolve => { release = resolve }),
      publishRuntime: async () => { published++ }, clearRuntimeAndRoutes: async () => {},
    })
    supervisors.push(sup)
    await sup.startByUid(PERSISTENT_UID)
    await waitFor(() => !!release)
    await sup.stopByUid(PERSISTENT_UID, { explicit: true })
    release(true)
    await new Promise(resolve => setTimeout(resolve, 5))
    expect(published).toBe(0)
    expect(sup.list()[0]?.state).toBe('sleeping')
  })

  for (const nextGeneration of ['sleeping', 'wake', 'restart'] as const) {
    it(`discards late same-number validation after stop with ${nextGeneration} generation`, async () => {
      await mkdir()
      const first = fakeProc(4242)
      const second = fakeProc(4243)
      const pending: Array<() => void> = []
      const published: Array<number | undefined> = []
      const completed: number[] = []
      const check = async (pid: number) => {
        await new Promise<void>(resolve => { pending.push(resolve) })
        completed.push(pid)
      }
      let launches = 0
      const sup = new SiteSupervisor({
        resolver: resolverFor(stacksSite({
          upstreamPort: 3000, listen: { port: 'upstream', resolvedAddress: '127.0.0.2' },
          routes: [{ portEnv: 'PORT', readyGate: true }],
        })), rpxDir,
        assertSameNumberUpstreamIsLoopback: check,
        launcher: () => launches++ === 0 ? first.handle : second.handle,
        probePort: async () => true,
        publishRuntime: async (_site, runtime) => { published.push(runtime.pid) },
        clearRuntimeAndRoutes: async () => {},
      })
      supervisors.push(sup)
      try {
        await sup.startByUid(PERSISTENT_UID)
        await waitFor(() => pending.length === 1)
        await sup.stopByUid(PERSISTENT_UID, { explicit: true })
        if (nextGeneration === 'wake')
          await sup.onRequest('myapp.localhost')
        else if (nextGeneration === 'restart')
          await sup.restartByUid(PERSISTENT_UID)
        if (nextGeneration !== 'sleeping') {
          await waitFor(() => pending.length === 2)
          pending[1]!()
          await waitFor(() => sup.list()[0]?.state === 'running')
        }
        pending[0]!()
        await waitFor(() => completed.includes(4242))
        await new Promise(resolve => setTimeout(resolve, 5))
        expect(published).toHaveLength(nextGeneration === 'sleeping' ? 0 : 1)
        expect(published).toStrictEqual(nextGeneration === 'sleeping' ? [] : [4243])
        expect(sup.list()[0]?.state).toBe(nextGeneration === 'sleeping' ? 'sleeping' : 'running')
      }
      finally {
        for (const release of pending) release()
        await sup.stopAll()
      }
    })
  }

  it('treats detach as intentional and never clears runtime twice on process exit', async () => {
    await mkdir()
    const proc = fakeProc(4242)
    const calls: string[] = []
    const sup = new SiteSupervisor({
      resolver: resolverFor(stacksSite({ generation: 1 })), rpxDir,
      launcher: () => proc.handle, pickPort: async preferred => preferred, probePort: async () => true,
      publishRuntime: async () => {}, clearRuntimeAndRoutes: async () => { calls.push('clear') },
    })
    supervisors.push(sup)
    await sup.startByUid(PERSISTENT_UID)
    await waitFor(() => sup.list()[0]?.state === 'running')
    await sup.detachByUid(PERSISTENT_UID, 1)
    await Promise.resolve()
    expect(calls).toEqual(['clear'])
  })

  it('returns unknown for a host that resolves to no site', async () => {
    await mkdir()
    const sup = new SiteSupervisor({ resolver: resolverFor(null), rpxDir, registryDir: rpxDir })
    supervisors.push(sup)
    expect(await sup.onRequest('nope.localhost')).toEqual({ kind: 'unknown' })
  })

  it('boots a site on first request and reports starting', async () => {
    await mkdir()
    const launched: Array<string | string[]> = []
    const activating: string[] = []
    const proc = fakeProc(4242)
    const launcher: SiteLauncher = (spec) => {
      launched.push(spec.command)
      return proc.handle
    }
    let portReady = false
    const sup = new SiteSupervisor({
      resolver: resolverFor(stacksSite()),
      rpxDir,
      registryDir: rpxDir,
      launcher,
      pickPort: async preferred => preferred,
      probePort: async () => portReady,
      isHostRoutable: () => false,
      onSiteActivating: host => activating.push(host),
      pollIntervalMs: 5,
    })
    supervisors.push(sup)

    const first = await sup.onRequest('myapp.localhost')
    expect(first.kind).toBe('starting')
    expect(launched).toEqual(['./buddy dev'])
    // The cert pre-warm hook fired with the booting host.
    expect(activating).toEqual(['myapp.localhost'])

    // A second request while booting doesn't relaunch.
    const second = await sup.onRequest('myapp.localhost')
    expect(second.kind).toBe('starting')
    expect(launched.length).toBe(1)

    portReady = true
    void portReady
  })

  describe('auto-start cap', () => {
    const siteA = stacksSite({ uid: PERSISTENT_UID, id: 'a.localhost', host: 'a.localhost' })
    const siteB = stacksSite({ uid: EPHEMERAL_UID, id: 'b.localhost', host: 'b.localhost' })
    const twoSites: SiteResolver = {
      resolve: host => [siteA, siteB].find(site => site.host === host) ?? null,
      resolveId: id => [siteA, siteB].find(site => site.id === id) ?? null,
      list: () => [siteA, siteB],
    }

    it('refuses implicit starts at the cap and lifts the gate when a service sleeps', async () => {
      await mkdir()
      const launched: string[] = []
      let pid = 5000
      const sup = new SiteSupervisor({
        resolver: twoSites,
        rpxDir,
        registryDir: rpxDir,
        launcher: () => {
          launched.push('boot')
          return fakeProc(pid++).handle
        },
        pickPort: async preferred => preferred,
        // Never ready: the booting site keeps counting toward the cap.
        probePort: async () => false,
        maxAutoStartServices: 1,
        pollIntervalMs: 5,
      })
      supervisors.push(sup)

      expect((await sup.onRequest('a.localhost')).kind).toBe('starting')
      expect(sup.autoStartGate()).toEqual({ reason: 'auto-start-limit', limit: 1, running: 1 })

      const blocked = await sup.onRequest('b.localhost')
      expect(blocked.kind).toBe('sleeping')
      if (blocked.kind === 'sleeping')
        expect(blocked.gate).toEqual({ reason: 'auto-start-limit', limit: 1, running: 1 })
      expect(launched).toHaveLength(1)

      await sup.stopByUid(PERSISTENT_UID, { explicit: true })
      expect(sup.autoStartGate()).toBeUndefined()
      expect((await sup.onRequest('b.localhost')).kind).toBe('starting')
      expect(launched).toHaveLength(2)
    })

    it('lets explicit starts bypass the cap', async () => {
      await mkdir()
      const launched: string[] = []
      let pid = 6000
      const sup = new SiteSupervisor({
        resolver: twoSites,
        rpxDir,
        registryDir: rpxDir,
        launcher: () => {
          launched.push('boot')
          return fakeProc(pid++).handle
        },
        pickPort: async preferred => preferred,
        probePort: async () => false,
        maxAutoStartServices: 1,
        pollIntervalMs: 5,
      })
      supervisors.push(sup)

      await sup.startByUid(PERSISTENT_UID)
      // The cap is reached, yet an explicit start still boots the service.
      expect(sup.autoStartGate()).toEqual({ reason: 'auto-start-limit', limit: 1, running: 1 })
      await sup.startByUid(EPHEMERAL_UID)
      expect(launched).toHaveLength(2)
    })

    it('disables the cap when the limit is 0', async () => {
      await mkdir()
      const sup = new SiteSupervisor({
        resolver: twoSites,
        rpxDir,
        registryDir: rpxDir,
        launcher: () => fakeProc(7000).handle,
        pickPort: async preferred => preferred,
        probePort: async () => false,
        maxAutoStartServices: 0,
        pollIntervalMs: 5,
      })
      supervisors.push(sup)
      await sup.onRequest('a.localhost')
      expect(sup.autoStartGate()).toBeUndefined()
      expect((await sup.onRequest('b.localhost')).kind).toBe('starting')
    })
  })

  it('injects the chosen ports into the launch env', async () => {
    await mkdir()
    let captured: Record<string, string> = {}
    const proc = fakeProc(1)
    const launcher: SiteLauncher = (spec) => {
      captured = spec.env
      return proc.handle
    }
    const sup = new SiteSupervisor({
      resolver: resolverFor(stacksSite()),
      rpxDir,
      registryDir: rpxDir,
      launcher,
      pickPort: async preferred => preferred,
      probePort: async () => false,
      pollIntervalMs: 5,
    })
    supervisors.push(sup)
    await sup.onRequest('myapp.localhost')
    expect(captured.PORT).toBe('3000')
    expect(captured.PORT_API).toBe('3008')
    expect(captured.PORT_DOCS).toBe('3006')
    expect(captured.APP_URL).toBe('https://myapp.localhost')
    expect(captured.RPX_SITE_HOST).toBe('myapp.localhost')
  })

  it('starts a registry-owned site by id once and executes argv directly', async () => {
    await mkdir()
    const proc = fakeProc(313)
    const launches: Array<string | string[]> = []
    const site = stacksSite({
      id: 'managed',
      command: ['pnpm', 'dev'] as unknown as string,
      source: 'registry' as ResolvedSite['source'],
      generation: 3,
    })
    const sup = new SiteSupervisor({
      resolver: resolverFor(site),
      rpxDir,
      registryDir: rpxDir,
      launcher: (spec) => { launches.push(spec.command); return proc.handle },
      pickPort: async preferred => preferred,
      probePort: async () => false,
      clearRuntimeAndRoutes: async () => undefined,
      pollIntervalMs: 5,
    })
    supervisors.push(sup)

    expect((await sup.startById('managed')).kind).toBe('starting')
    expect((await sup.startById('managed')).kind).toBe('starting')
    expect(launches).toEqual([['pnpm', 'dev']])
    expect(sup.list()).toEqual([expect.objectContaining({
      id: 'managed', source: 'registry', status: 'starting', pid: 313, activeConnections: 0,
    })])
  })

  it('reports a missing executable as a site failure without crashing the daemon', async () => {
    await mkdir()
    const site = stacksSite({
      id: 'missing-command',
      command: ['rpx-test-command-that-does-not-exist'] as unknown as string,
      source: 'registry' as ResolvedSite['source'],
      generation: 3,
    })
    const sup = new SiteSupervisor({
      resolver: resolverFor(site),
      rpxDir,
      registryDir: rpxDir,
      pickPort: async preferred => preferred,
      probePort: async () => false,
      clearRuntimeAndRoutes: async () => undefined,
    })
    supervisors.push(sup)

    expect(await sup.startById('missing-command')).toMatchObject({
      kind: 'failed',
      error: 'failed to spawn: Executable not found in $PATH: "rpx-test-command-that-does-not-exist"',
    })
    await new Promise(resolve => setTimeout(resolve, 10))
  })

  it('stops a registry-owned site by id without deleting its definition', async () => {
    await mkdir()
    const proc = fakeProc(314)
    const removed: string[] = []
    const site = stacksSite({ id: 'managed', source: 'registry' as ResolvedSite['source'] })
    const sup = new SiteSupervisor({
      resolver: resolverFor(site),
      rpxDir,
      registryDir: rpxDir,
      launcher: () => proc.handle,
      pickPort: async preferred => preferred,
      probePort: async () => false,
      removeEntry: async id => { removed.push(id) },
      pollIntervalMs: 5,
    })
    supervisors.push(sup)

    await sup.startById('managed')
    await sup.stopById('managed')
    expect(proc.signals).toContain('SIGTERM')
    expect(removed).toEqual([])
  })

  it('publishes a registry entry with pathRewrites once the ready gate passes', async () => {
    await mkdir()
    const proc = fakeProc(777)
    const written: RegistryEntry[] = []
    let routable = false
    const sup = new SiteSupervisor({
      resolver: resolverFor(stacksSite()),
      rpxDir,
      registryDir: rpxDir,
      launcher: () => proc.handle,
      pickPort: async preferred => preferred,
      probePort: async () => true, // gate passes immediately
      isHostRoutable: () => routable,
      writeEntry: async (entry) => { written.push(entry); routable = true },
      removeEntry: async () => {},
      pollIntervalMs: 5,
    })
    supervisors.push(sup)

    await sup.onRequest('myapp.localhost')
    // Let the readiness loop publish.
    await waitFor(() => written.length > 0)

    expect(written.length).toBe(1)
    const entry = written[0]
    expect(entry.id).toBe('myapp.localhost')
    expect(entry.from).toBe('localhost:3000')
    expect(entry.to).toBe('myapp.localhost')
    expect(entry.pid).toBe(777)
    expect(entry.pathRewrites).toEqual([
      { from: '/api', to: 'localhost:3008', stripPrefix: false },
      { from: '/docs', to: 'localhost:3006', stripPrefix: true },
    ])

    // Now routable → onRequest reports ready so the daemon retries routing.
    await waitFor(async () => (await sup.onRequest('myapp.localhost')).kind === 'ready')
  })

  it('does not create a config-owned runtime projection for a dedicated input', async () => {
    await mkdir()
    const proc = fakeProc(778)
    const written: RegistryEntry[] = []
    const site = stacksSite({
      id: 'config-dedicated',
      host: 'config-dedicated',
      source: 'config',
      listen: { protocol: 'http', address: '127.0.0.2', port: 8443, resolvedAddress: '127.0.0.2', resolvedPort: 8443 },
      routes: [{ path: '/', portEnv: 'PORT', defaultPort: 3000, readyGate: true }],
    })
    const sup = new SiteSupervisor({
      resolver: resolverFor(site),
      rpxDir,
      registryDir: rpxDir,
      launcher: () => proc.handle,
      pickPort: async preferred => preferred,
      probePort: async () => true,
      writeEntry: async entry => { written.push(entry) },
      pollIntervalMs: 5,
    })
    supervisors.push(sup)

    await sup.startById(site.id!)

    expect(written).toEqual([])
  })

  it('fails the site when the process exits before becoming ready', async () => {
    await mkdir()
    const proc = fakeProc(9)
    const sup = new SiteSupervisor({
      resolver: resolverFor(stacksSite()),
      rpxDir,
      registryDir: rpxDir,
      launcher: () => proc.handle,
      pickPort: async preferred => preferred,
      probePort: async () => false,
      pollIntervalMs: 5,
    })
    supervisors.push(sup)
    await sup.onRequest('myapp.localhost')
    proc.exit(1)
    await waitFor(async () => (await sup.onRequest('myapp.localhost')).kind === 'failed', 2000)
    const status = await sup.onRequest('myapp.localhost')
    expect(status.kind).toBe('failed')
  })

  it('moves a site to failed when readiness validation throws', async () => {
    await mkdir()
    const proc = fakeProc(10)
    const site = stacksSite({ id: 'managed', source: 'registry', generation: 1 })
    const sup = new SiteSupervisor({
      resolver: resolverFor(site),
      rpxDir,
      registryDir: rpxDir,
      launcher: () => proc.handle,
      pickPort: async preferred => preferred,
      probePort: async () => true,
      updateManagedRuntime: async () => { throw new Error('unsafe bind') },
      clearRuntimeAndRoutes: async () => undefined,
      pollIntervalMs: 5,
    })
    supervisors.push(sup)

    await sup.startById('managed')
    await waitFor(() => sup.statusById('managed').kind === 'failed')
    expect(sup.statusById('managed')).toMatchObject({ kind: 'failed', error: expect.stringContaining('unsafe bind') })
  })

  it('uses generation-safe removal when a sleeping managed CWD disappears', async () => {
    await mkdir()
    const removed: Array<[string, number]> = []
    const site = stacksSite({
      id: 'missing-cwd', source: 'registry', generation: 7, dir: path.join(rpxDir, 'missing'), checkCwdOnIdle: true,
    })
    const sup = new SiteSupervisor({
      resolver: resolverFor(site),
      rpxDir,
      registryDir: rpxDir,
      removePersistentService: async (uid, generation) => { removed.push([uid, generation]) },
      reapIntervalMs: 5,
    })
    supervisors.push(sup)

    await waitFor(() => removed.length > 0)
    // The reaper ticks every 5ms, so stop it before asserting an exact call list.
    await sup.stopAll()
    expect(removed[0]).toEqual([PERSISTENT_UID, 7])
    expect(removed.every(([, generation]) => generation === 7)).toBe(true)
  })

  it('reaps a uid-only persistent service when its CWD disappears', async () => {
    await mkdir()
    const removed: Array<[string, number]> = []
    const site = stacksSite({
      id: undefined, uid: PERSISTENT_UID, source: 'registry', generation: 8,
      dir: path.join(rpxDir, 'missing'), checkCwdOnIdle: true,
    })
    const sup = new SiteSupervisor({
      resolver: resolverFor(site), rpxDir, registryDir: rpxDir,
      removePersistentService: async (uid, generation) => { removed.push([uid, generation]) },
      reapIntervalMs: 5,
    })
    supervisors.push(sup)

    await waitFor(() => removed.length > 0)
    await sup.stopAll()
    expect(removed[0]).toEqual([PERSISTENT_UID, 8])
    expect(removed.every(([, generation]) => generation === 8)).toBe(true)
  })

  it('keeps a sleeping managed service whose CWD disappears when checking is not opted in', async () => {
    await mkdir()
    const removed: Array<[string, number]> = []
    const site = stacksSite({
      id: 'missing-cwd', source: 'registry', generation: 7,
      dir: path.join(rpxDir, 'missing'), checkCwdOnIdle: false,
    })
    const sup = new SiteSupervisor({
      resolver: resolverFor(site),
      rpxDir,
      registryDir: rpxDir,
      removePersistentService: async (uid, generation) => { removed.push([uid, generation]) },
      reapIntervalMs: 5,
    })
    supervisors.push(sup)

    await new Promise(resolve => setTimeout(resolve, 50))
    expect(removed).toEqual([])
  })

  it('reaps a missing CWD when the machine default opts in and the service does not decide', async () => {
    await mkdir()
    const removed: Array<[string, number]> = []
    const site = stacksSite({
      id: 'missing-cwd', source: 'registry', generation: 3,
      dir: path.join(rpxDir, 'missing'), checkCwdOnIdle: undefined,
    })
    const sup = new SiteSupervisor({
      resolver: resolverFor(site),
      rpxDir,
      registryDir: rpxDir,
      checkCwdOnIdleDefault: true,
      reapIdleDefinitions: false,
      removePersistentService: async (uid, generation) => { removed.push([uid, generation]) },
      reapIntervalMs: 5,
    })
    supervisors.push(sup)

    await waitFor(() => removed.length > 0)
    await sup.stopAll()
    expect(removed[0]).toEqual([PERSISTENT_UID, 3])
    expect(removed.every(([, generation]) => generation === 3)).toBe(true)
  })

  it('deletes a sleeping registry definition older than the long-idle TTL and records the sleeping timestamp on stop', async () => {
    await mkdir()
    const removed: Array<[string, number]> = []
    const marked: Array<[string, string | undefined]> = []
    const sleptAt = new Date(Date.now() - 11 * 24 * 60 * 60_000).toISOString()
    const site = stacksSite({
      id: 'stale-sleeping', source: 'registry', generation: 2,
      checkCwdOnIdle: false, sleepingSinceAt: sleptAt,
    })
    const sup = new SiteSupervisor({
      resolver: resolverFor(site),
      rpxDir,
      registryDir: rpxDir,
      checkCwdOnIdleDefault: false,
      reapIdleDefinitions: true,
      reapIdleDefinitionsAfterMs: 10 * 24 * 60 * 60_000,
      markSleepingSince: async (s, at) => { marked.push([s.uid!, at]) },
      removePersistentService: async (uid, generation) => { removed.push([uid, generation]) },
      reapIntervalMs: 5,
    })
    supervisors.push(sup)

    await waitFor(() => removed.length > 0)
    await sup.stopAll()
    expect(removed[0]).toEqual([PERSISTENT_UID, 2])
    expect(removed.every(([, generation]) => generation === 2)).toBe(true)
  })

  it('keeps a sleeping definition younger than the long-idle TTL', async () => {
    await mkdir()
    const removed: Array<[string, number]> = []
    const sleptAt = new Date(Date.now() - 60_000).toISOString()
    const site = stacksSite({
      id: 'fresh-sleeping', source: 'registry', generation: 2,
      checkCwdOnIdle: false, sleepingSinceAt: sleptAt,
    })
    const sup = new SiteSupervisor({
      resolver: resolverFor(site),
      rpxDir,
      registryDir: rpxDir,
      reapIdleDefinitions: true,
      reapIdleDefinitionsAfterMs: 10 * 24 * 60 * 60_000,
      removePersistentService: async (uid, generation) => { removed.push([uid, generation]) },
      reapIntervalMs: 5,
    })
    supervisors.push(sup)

    await new Promise(resolve => setTimeout(resolve, 50))
    expect(removed).toEqual([])
  })

  it('does not long-idle reap a running definition even with an old sleeping timestamp', async () => {
    await mkdir()
    const removed: Array<[string, number]> = []
    const proc = fakeProc(56)
    const sleptAt = new Date(Date.now() - 11 * 24 * 60 * 60_000).toISOString()
    const site = stacksSite({ source: 'registry', generation: 2, checkCwdOnIdle: false, sleepingSinceAt: sleptAt })
    const sup = new SiteSupervisor({
      resolver: resolverFor(site),
      rpxDir,
      registryDir: rpxDir,
      launcher: () => proc.handle,
      pickPort: async preferred => preferred,
      probePort: async () => true,
      publishRuntime: async () => undefined,
      clearRuntimeAndRoutes: async () => undefined,
      reapIdleDefinitions: true,
      reapIdleDefinitionsAfterMs: 10_000,
      removePersistentService: async (uid, generation) => { removed.push([uid, generation]) },
      pollIntervalMs: 5,
      reapIntervalMs: 5,
    })
    supervisors.push(sup)

    await sup.startByUid(PERSISTENT_UID)
    await waitFor(() => sup.list()[0]?.state === 'running')
    await new Promise(resolve => setTimeout(resolve, 50))
    expect(removed).toEqual([])
  })

  it('records a sleeping timestamp when a running site is stopped', async () => {
    await mkdir()
    const proc = fakeProc(57)
    const marked: Array<[string, string | undefined]> = []
    const site = stacksSite({ source: 'registry', generation: 2, checkCwdOnIdle: false })
    const sup = new SiteSupervisor({
      resolver: resolverFor(site),
      rpxDir,
      registryDir: rpxDir,
      launcher: () => proc.handle,
      pickPort: async preferred => preferred,
      probePort: async () => true,
      publishRuntime: async () => undefined,
      clearRuntimeAndRoutes: async () => undefined,
      markSleepingSince: async (s, at) => { marked.push([s.uid!, at]) },
      pollIntervalMs: 5,
    })
    supervisors.push(sup)

    await sup.startByUid(PERSISTENT_UID)
    await waitFor(() => sup.list()[0]?.state === 'running')
    await sup.stopByUid(PERSISTENT_UID, { explicit: false })
    expect(marked).toHaveLength(1)
    expect(marked[0]?.[0]).toBe(PERSISTENT_UID)
    expect(Number.isFinite(Date.parse(marked[0]?.[1] ?? ''))).toBe(true)
  })

  it('reaps an idle site, signalling and removing its routes', async () => {
    await mkdir()
    const proc = fakeProc(55)
    const removed: string[] = []
    let clock = 1_000_000
    let routable = false
    const sup = new SiteSupervisor({
      resolver: resolverFor(stacksSite({ idleTimeoutMs: 1000 })),
      rpxDir,
      registryDir: rpxDir,
      launcher: () => proc.handle,
      pickPort: async preferred => preferred,
      probePort: async () => true,
      isHostRoutable: () => routable,
      writeEntry: async () => { routable = true },
      removeEntry: async (id) => { removed.push(id) },
      now: () => clock,
      pollIntervalMs: 5,
      reapIntervalMs: 5,
      killGraceMs: 20,
    })
    supervisors.push(sup)

    await sup.onRequest('myapp.localhost')
    await waitFor(() => routable)
    // Advance the clock well past the idle timeout; the reaper should stop it.
    clock += 10_000
    await waitFor(() => removed.includes('myapp.localhost'), 2000)
    expect(proc.signals).toContain('SIGTERM')
    expect(removed).toContain('myapp.localhost')
  })

  it('reboots a site that crashes after going live', async () => {
    await mkdir()
    const procs = [fakeProc(100), fakeProc(200)]
    let launches = 0
    const removed: string[] = []
    let routable = false
    const sup = new SiteSupervisor({
      resolver: resolverFor(stacksSite()),
      rpxDir,
      registryDir: rpxDir,
      launcher: () => procs[launches++]!.handle,
      pickPort: async preferred => preferred,
      probePort: async () => true,
      isHostRoutable: () => routable,
      writeEntry: async () => { routable = true },
      removeEntry: async (id) => { removed.push(id) },
      pollIntervalMs: 5,
      killGraceMs: 20,
    })
    supervisors.push(sup)

    await sup.onRequest('myapp.localhost')
    await waitFor(async () => (await sup.onRequest('myapp.localhost')).kind === 'ready')
    expect(launches).toBe(1)

    // The live dev server crashes — its route is dropped and state cleared.
    procs[0]!.exit(1)
    await waitFor(() => removed.includes('myapp.localhost'))
    routable = false

    // The next request reboots it (a second launch).
    const after = await sup.onRequest('myapp.localhost')
    expect(after.kind).toBe('starting')
    expect(launches).toBe(2)
  })

  it('stopAll signals every running site', async () => {
    await mkdir()
    const proc = fakeProc(123)
    const sup = new SiteSupervisor({
      resolver: resolverFor(stacksSite()),
      rpxDir,
      registryDir: rpxDir,
      launcher: () => proc.handle,
      pickPort: async preferred => preferred,
      probePort: async () => false,
      pollIntervalMs: 5,
    })
    // Registered before the first await that can reject: the only one of these
    // eight supervisors the afterEach could not reach, so its 30s reaper and
    // readiness loop outlived a failing run (#2271).
    supervisors.push(sup)
    await sup.onRequest('myapp.localhost')
    await sup.stopAll()
    expect(proc.signals).toContain('SIGTERM')
  })

  it('does not report a readiness timeout for a site still booting at stopAll', async () => {
    // The readiness loop exits on `stopped` as well as on the deadline, and used
    // to fall through to the timeout failure either way — so every shutdown
    // logged "did not become ready within 120s" for each still-booting site, a
    // failure that never happened. Worse for tests: the warn lands a poll after
    // the file that caused it has ended, so it is attributed to whatever file
    // runs next.
    await mkdir()
    const proc = fakeProc(321)
    const sup = new SiteSupervisor({
      resolver: resolverFor(stacksSite()),
      rpxDir,
      registryDir: rpxDir,
      launcher: () => proc.handle,
      pickPort: async preferred => preferred,
      probePort: async () => false, // never becomes ready, so it is mid-boot at stopAll
      pollIntervalMs: 5,
    })
    supervisors.push(sup)

    const warnSpy = spyOn(log, 'warn').mockImplementation(() => {})
    try {
      await sup.onRequest('myapp.localhost')
      await sup.stopAll()
      // Let the readiness loop wake once more past the stop — the stray warn
      // arrived a poll interval later, which is exactly why it used to surface
      // under an unrelated test file's name.
      await new Promise(resolve => setTimeout(resolve, 60))

      const warnings = warnSpy.mock.calls.map(call => String(call[0]))
      expect(warnings.filter(w => w.includes('did not become ready'))).toEqual([])
    }
    finally {
      warnSpy.mockRestore()
    }
  })

  it('deduplicates concurrent cold-start requests (single-flight boot)', async () => {
    await mkdir()
    let launches = 0
    const proc = fakeProc(777)
    const sup = new SiteSupervisor({
      resolver: resolverFor(stacksSite()),
      rpxDir,
      registryDir: rpxDir,
      launcher: () => { launches++; return proc.handle },
      pickPort: async (preferred) => { await new Promise(resolve => setTimeout(resolve, 25)); return preferred },
      probePort: async () => false,
      pollIntervalMs: 50,
    })
    supervisors.push(sup)
    const [a, b, c] = await Promise.all([
      sup.onRequest('myapp.localhost'), sup.onRequest('myapp.localhost'), sup.onRequest('myapp.localhost'),
    ])
    expect(launches).toBe(1)
    expect(a.kind).toBe('starting')
    expect(b.kind).toBe('starting')
    expect(c.kind).toBe('starting')
  })

  it('refreshes lastAccess via touch() so active sites are not reaped', async () => {
    await mkdir()
    let now = 1_000
    const proc = fakeProc(888)
    let routable = false
    const sup = new SiteSupervisor({
      resolver: resolverFor(stacksSite({ idleTimeoutMs: 100 })),
      rpxDir, registryDir: rpxDir, launcher: () => proc.handle,
      pickPort: async preferred => preferred, probePort: async () => true,
      isHostRoutable: () => routable, writeEntry: async () => { routable = true }, removeEntry: async () => {},
      now: () => now, pollIntervalMs: 5, reapIntervalMs: 15,
    })
    supervisors.push(sup)
    await sup.onRequest('myapp.localhost')
    await waitFor(async () => (await sup.onRequest('myapp.localhost')).kind === 'ready')
    now += 80
    sup.touch('myapp.localhost')
    now += 80
    await new Promise(resolve => setTimeout(resolve, 40))
    expect(proc.signals).toEqual([])
  })

  it('blocks cross-site non-navigation subresources from cold-booting a site', async () => {
    await mkdir()
    let launches = 0
    const sup = new SiteSupervisor({
      resolver: resolverFor(stacksSite()),
      rpxDir, registryDir: rpxDir,
      launcher: () => { launches++; return fakeProc(999).handle },
      pickPort: async preferred => preferred, probePort: async () => false,
    })
    supervisors.push(sup)
    const subresource = new Request('https://myapp.localhost/pixel.png', {
      headers: { 'Sec-Fetch-Site': 'cross-site', 'Sec-Fetch-Mode': 'no-cors' },
    })
    const res = await sup.onRequest('myapp.localhost', subresource)
    expect(res.kind).toBe('unknown')
    expect(launches).toBe(0)
  })
})

describe('SiteSupervisor uid lifecycle', () => {
  let rpxDir: string
  const supervisors: SiteSupervisor[] = []

  afterEach(async () => {
    await Promise.all(supervisors.map(supervisor => supervisor.stopAll()))
    supervisors.length = 0
    if (rpxDir)
      await fsp.rm(rpxDir, { recursive: true, force: true }).catch(() => {})
  })

  async function mkdir(): Promise<string> {
    rpxDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'rpx-uid-sites-'))
    return rpxDir
  }

  for (const mode of ['spawn', 'readiness', 'exit', 'success'] as const) {
    it(`waits for control readiness and rejects ${mode} failures`, async () => {
      await mkdir()
      const proc = fakeProc(990)
      let ready = false
      const supervisor = new SiteSupervisor({
        resolver: resolverFor(stacksSite({ uid: PERSISTENT_UID, persistence: 'persistent', source: 'registry', generation: 1 })),
        rpxDir, registryDir: rpxDir,
        launcher: () => { if (mode === 'spawn') throw new Error('spawn failed'); return proc.handle },
        probePort: async () => ready, pickPort: async preferred => preferred,
        publishRuntime: async () => undefined, clearRuntimeAndRoutes: async () => undefined,
        startupTimeoutMs: 50, pollIntervalMs: 5, killGraceMs: 5,
      })
      supervisors.push(supervisor)
      await supervisor.startByUid(PERSISTENT_UID)
      const pending = supervisor.waitUntilRunning(PERSISTENT_UID)
      if (mode === 'exit') proc.exit(1)
      if (mode === 'success') {
        ready = true
        expect(await pending).toMatchObject({ state: 'running' })
      }
      else {
        await expect(pending).rejects.toThrow(mode === 'spawn' ? /spawn failed/ : /ready|timed out/)
        expect(supervisor.list()[0]).toMatchObject({ state: 'failed' })
      }
    })
  }

  it('keeps an ephemeral definition and listener after idle sleep', async () => {
    await mkdir()
    const launches: number[] = []
    const closedListeners: ServiceUid[] = []
    const procs = [fakeProc(901), fakeProc(902)]
    let now = 1_000
    const supervisor = new SiteSupervisor({
      resolver: resolverFor(null),
      rpxDir,
      registryDir: rpxDir,
      launcher: () => {
        const proc = procs[launches.length]!
        launches.push(proc.handle.pid)
        return proc.handle
      },
      generateUid: () => EPHEMERAL_UID,
      probePort: async () => true,
      pickPort: async preferred => preferred,
      now: () => now,
      bindListener: async () => undefined,
      closeListener: async uid => { closedListeners.push(uid) },
      publishRuntime: async () => undefined,
      clearRuntimeAndRoutes: async () => undefined,
      reapIntervalMs: 60_000,
    })
    supervisors.push(supervisor)

    const created = await supervisor.createEphemeral(managedDefinition({ upstreamPort: 3000 }))
    await waitFor(() => supervisor.list()[0]?.state === 'running')
    now += 26
    await supervisor.reapIdleNow()

    expect(supervisor.list()).toContainEqual(expect.objectContaining({ uid: created.uid, persistence: 'ephemeral', state: 'sleeping' }))
    expect(closedListeners).not.toContain(created.uid)
    await supervisor.startByUid(created.uid)
    await waitFor(() => supervisor.list()[0]?.state === 'running')
    expect(launches).toHaveLength(2)
  })

  it('deletes an ephemeral definition on explicit stop after clearing public runtime', async () => {
    await mkdir()
    const closedListeners: ServiceUid[] = []
    const events: string[] = []
    const supervisor = new SiteSupervisor({
      resolver: resolverFor(null),
      rpxDir,
      registryDir: rpxDir,
      launcher: () => fakeProc(903).handle,
      generateUid: () => EPHEMERAL_UID,
      probePort: async () => true,
      pickPort: async preferred => preferred,
      publishRuntime: async () => { events.push('publish') },
      clearRuntimeAndRoutes: async () => { events.push('clear') },
      bindListener: async () => undefined,
      closeListener: async uid => { events.push('close'); closedListeners.push(uid) },
      onEphemeralSetChanged: async () => { events.push('changed') },
    })
    supervisors.push(supervisor)

    const created = await supervisor.createEphemeral(managedDefinition())
    await supervisor.stopByUid(created.uid, { explicit: true })

    expect(supervisor.list().some(service => service.uid === created.uid)).toBe(false)
    expect(closedListeners).toContain(created.uid)
    expect(events.indexOf('clear')).toBeLessThan(events.indexOf('close'))
    expect(events).toContain('changed')
  })

  it('keeps persistent definitions sleeping on explicit stop and keys single flight by uid', async () => {
    await mkdir()
    const launches: number[] = []
    const site = stacksSite({ uid: PERSISTENT_UID, persistence: 'persistent', source: 'registry', generation: 2 })
    const proc = fakeProc(904)
    const supervisor = new SiteSupervisor({
      resolver: resolverFor(site),
      rpxDir,
      registryDir: rpxDir,
      launcher: () => { launches.push(1); return proc.handle },
      probePort: async () => false,
      pickPort: async preferred => preferred,
      clearRuntimeAndRoutes: async () => undefined,
    })
    supervisors.push(supervisor)

    await Promise.all([supervisor.startByUid(PERSISTENT_UID), supervisor.startByUid(PERSISTENT_UID)])
    await supervisor.stopByUid(PERSISTENT_UID, { explicit: true })

    expect(launches).toHaveLength(1)
    expect(supervisor.list()).toContainEqual(expect.objectContaining({ uid: PERSISTENT_UID, persistence: 'persistent', state: 'sleeping' }))
  })

  it('keeps a ready persistent service sleeping after an explicit stop and restarts it', async () => {
    await mkdir()
    const procs = [fakeProc(908), fakeProc(909)]
    const site = stacksSite({ uid: PERSISTENT_UID, persistence: 'persistent', source: 'registry', generation: 2 })
    const supervisor = new SiteSupervisor({
      resolver: resolverFor(site),
      rpxDir,
      registryDir: rpxDir,
      launcher: () => procs.shift()!.handle,
      probePort: async () => true,
      pickPort: async preferred => preferred,
      publishRuntime: async () => undefined,
      clearRuntimeAndRoutes: async () => undefined,
    })
    supervisors.push(supervisor)

    await supervisor.startByUid(PERSISTENT_UID)
    await waitFor(() => supervisor.list()[0]?.state === 'running')
    await supervisor.stopByUid(PERSISTENT_UID, { explicit: true })

    expect(supervisor.list()).toContainEqual(expect.objectContaining({ uid: PERSISTENT_UID, state: 'sleeping' }))
    await supervisor.startByUid(PERSISTENT_UID)
    await waitFor(() => supervisor.list()[0]?.state === 'running')
    expect(supervisor.list()).toContainEqual(expect.objectContaining({ uid: PERSISTENT_UID, state: 'running' }))
  })

  it('does not reap a starting service before its startup timeout', async () => {
    await mkdir()
    const proc = fakeProc(910)
    let now = 1_000
    const site = stacksSite({ uid: PERSISTENT_UID, persistence: 'persistent', source: 'registry', generation: 2, idleTimeoutMs: 25, checkCwdOnIdle: false })
    const supervisor = new SiteSupervisor({
      resolver: resolverFor(site),
      rpxDir,
      registryDir: rpxDir,
      launcher: () => proc.handle,
      probePort: async () => false,
      pickPort: async preferred => preferred,
      now: () => now,
      startupTimeoutMs: 100,
      clearRuntimeAndRoutes: async () => undefined,
    })
    supervisors.push(supervisor)

    await supervisor.startByUid(PERSISTENT_UID)
    now += 26
    await supervisor.reapIdleNow()

    expect(proc.signals).toEqual([])
    expect(supervisor.list()).toContainEqual(expect.objectContaining({ uid: PERSISTENT_UID, state: 'starting' }))
  })

  it('retries a failed start after the restart delay', async () => {
    await mkdir()
    const recovered = fakeProc(911)
    let now = 1_000
    let attempts = 0
    const site = stacksSite({ uid: PERSISTENT_UID, persistence: 'persistent', source: 'registry', generation: 2 })
    const supervisor = new SiteSupervisor({
      resolver: resolverFor(site),
      rpxDir,
      registryDir: rpxDir,
      launcher: () => {
        attempts++
        if (attempts === 1)
          throw new Error('first launch fails')
        return recovered.handle
      },
      probePort: async () => true,
      pickPort: async preferred => preferred,
      now: () => now,
      restartDelayMs: 25,
      clearRuntimeAndRoutes: async () => undefined,
    })
    supervisors.push(supervisor)

    await supervisor.startByUid(PERSISTENT_UID)
    now += 26
    await supervisor.startByUid(PERSISTENT_UID)

    expect(attempts).toBe(2)
    expect(supervisor.list()).toContainEqual(expect.objectContaining({ uid: PERSISTENT_UID, state: 'starting' }))
  })

  it('rejects a static definition passed to the managed ephemeral API', async () => {
    await mkdir()
    const supervisor = new SiteSupervisor({ resolver: resolverFor(null), rpxDir, registryDir: rpxDir })
    supervisors.push(supervisor)

    await expect(supervisor.createEphemeral({ ...managedDefinition(), kind: 'static' } as never)).rejects.toThrow(/managed/i)
  })

  it('keeps an identity-free ephemeral definition free of a public id', async () => {
    await mkdir()
    const supervisor = new SiteSupervisor({
      resolver: resolverFor(null), rpxDir, registryDir: rpxDir, generateUid: () => EPHEMERAL_UID,
      launcher: () => fakeProc(914).handle, probePort: async () => false, pickPort: async preferred => preferred,
    })
    supervisors.push(supervisor)

    const created = await supervisor.createEphemeral(managedDefinition({ id: undefined, to: undefined }))

    expect(created.id).toBeUndefined()
    expect(supervisor.list()).toContainEqual(expect.objectContaining({ uid: EPHEMERAL_UID, id: undefined }))
  })

  it('cleans every runtime and ephemeral listener during shutdown', async () => {
    await mkdir()
    const persistent = stacksSite({ uid: PERSISTENT_UID, persistence: 'persistent', source: 'registry', generation: 2 })
    const proc = fakeProc(912)
    const closed: ServiceUid[] = []
    const supervisor = new SiteSupervisor({
      resolver: resolverFor(persistent),
      rpxDir, registryDir: rpxDir,
      launcher: () => proc.handle, probePort: async () => false, pickPort: async preferred => preferred,
      generateUid: () => EPHEMERAL_UID,
      closeListener: async uid => { closed.push(uid) },
      clearRuntimeAndRoutes: async () => undefined,
    })
    supervisors.push(supervisor)

    await supervisor.startByUid(PERSISTENT_UID)
    await supervisor.createEphemeral(managedDefinition())
    await supervisor.stopAll()

    expect(proc.signals).toContain('SIGTERM')
    expect(supervisor.list()).toEqual([])
    expect(closed).toEqual([EPHEMERAL_UID])
  })

  it('clears runtime before signalling and closing an ephemeral listener during shutdown', async () => {
    await mkdir()
    const events: string[] = []
    let finishClear!: () => void
    const clearComplete = new Promise<void>((resolve) => { finishClear = resolve })
    const proc = fakeProc(913)
    proc.handle.stop = (signal = 'SIGTERM') => {
      events.push(signal)
      proc.signals.push(signal)
      proc.exit(null)
    }
    const supervisor = new SiteSupervisor({
      resolver: resolverFor(null),
      rpxDir, registryDir: rpxDir, generateUid: () => EPHEMERAL_UID,
      launcher: () => proc.handle, probePort: async () => false, pickPort: async preferred => preferred,
      clearRuntimeAndRoutes: async () => {
        events.push('clear start')
        await clearComplete
        events.push('clear complete')
      },
      closeListener: async () => { events.push('listener close') },
    })
    supervisors.push(supervisor)

    await supervisor.createEphemeral(managedDefinition())
    const shutdown = supervisor.stopAll()
    finishClear()
    await shutdown

    expect(events).toEqual(['clear start', 'clear complete', 'SIGTERM', 'listener close'])
  })

  it('surfaces shutdown cleanup failures after attempting every cleanup', async () => {
    await mkdir()
    const site = stacksSite({ uid: EPHEMERAL_UID, persistence: 'ephemeral', source: 'registry', generation: 2 })
    const proc = fakeProc(913)
    const closed: ServiceUid[] = []
    const supervisor = new SiteSupervisor({
      resolver: resolverFor(site),
      rpxDir, registryDir: rpxDir, launcher: () => proc.handle,
      probePort: async () => false, pickPort: async preferred => preferred,
      clearRuntimeAndRoutes: async () => { throw new Error('clear failed') },
      closeListener: async uid => { closed.push(uid) },
    })
    supervisors.push(supervisor)

    await supervisor.startByUid(EPHEMERAL_UID)
    await expect(supervisor.stopAll()).rejects.toThrow(/clear failed/)
    expect(proc.signals).toContain('SIGTERM')
    expect(closed).toEqual([EPHEMERAL_UID])
    expect(supervisor.list()).toEqual([])
  })

  it('accepts every public lifecycle state in the snapshot contract', () => {
    const active: SiteSnapshot['state'] = 'active'
    expect(active).toBe('active')
  })

  it('projects an internal ready site as the public running state', async () => {
    await mkdir()
    const supervisor = new SiteSupervisor({
      resolver: resolverFor(null), rpxDir, registryDir: rpxDir, generateUid: () => EPHEMERAL_UID,
      launcher: () => fakeProc(915).handle, probePort: async () => true, pickPort: async preferred => preferred,
      publishRuntime: async () => undefined,
    })
    supervisors.push(supervisor)

    await supervisor.createEphemeral(managedDefinition({ upstreamPort: 3000 }))
    await waitFor(() => supervisor.list()[0]?.state === 'running')

    expect(supervisor.list()[0]).toMatchObject({ state: 'running', status: 'ready' })
  })

  it('detaches a persistent runtime when its uid generation is replaced', async () => {
    await mkdir()
    const proc = fakeProc(907)
    let current = stacksSite({ uid: PERSISTENT_UID, persistence: 'persistent', source: 'registry', generation: 2 })
    const resolver: SiteResolver = {
      resolve: () => current,
      resolveId: () => current,
      list: () => [current],
    }
    const supervisor = new SiteSupervisor({
      resolver,
      rpxDir,
      registryDir: rpxDir,
      launcher: () => proc.handle,
      probePort: async () => false,
      pickPort: async preferred => preferred,
      clearRuntimeAndRoutes: async () => undefined,
    })
    supervisors.push(supervisor)

    await supervisor.startByUid(PERSISTENT_UID)
    current = stacksSite({ uid: PERSISTENT_UID, persistence: 'persistent', source: 'registry', generation: 3 })
    await supervisor.reconcileDefinitions()

    expect(proc.signals).toContain('SIGTERM')
    expect(supervisor.list()).toEqual([])
  })

  it('uses uid log paths and publishes ready services as running', async () => {
    await mkdir()
    const proc = fakeProc(905)
    const supervisor = new SiteSupervisor({
      resolver: resolverFor(null),
      rpxDir,
      registryDir: rpxDir,
      launcher: () => proc.handle,
      generateUid: () => EPHEMERAL_UID,
      probePort: async () => true,
      pickPort: async preferred => preferred,
      publishRuntime: async () => undefined,
    })
    supervisors.push(supervisor)

    await supervisor.createEphemeral(managedDefinition({ upstreamPort: 3000 }))
    await waitFor(() => supervisor.list()[0]?.state === 'running')
    expect(await fsp.stat(path.join(rpxDir, 'sites', `${EPHEMERAL_UID}.log`))).toBeDefined()
  })

  it('escalates to SIGKILL only after the SIGTERM grace period', async () => {
    await mkdir()
    const signals: NodeJS.Signals[] = []
    let resolveExit!: (code: number | null) => void
    const supervisor = new SiteSupervisor({
      resolver: resolverFor(null),
      rpxDir,
      registryDir: rpxDir,
      generateUid: () => EPHEMERAL_UID,
      launcher: () => ({ pid: 906, exited: new Promise(resolve => { resolveExit = resolve }), stop: signal => { signals.push(signal ?? 'SIGTERM') } }),
      probePort: async () => false,
      pickPort: async preferred => preferred,
      killGraceMs: 5,
    })
    supervisors.push(supervisor)

    const created = await supervisor.createEphemeral(managedDefinition())
    const stopping = supervisor.stopByUid(created.uid, { explicit: true })
    await new Promise(resolve => setTimeout(resolve, 10))
    resolveExit(null)
    await stopping
    expect(signals).toEqual(['SIGTERM', 'SIGKILL'])
  })
})

describe('SiteSupervisor startup waiters', () => {
  let rpxDir: string
  const supervisors: SiteSupervisor[] = []

  afterEach(async () => {
    await Promise.all(supervisors.map(supervisor => supervisor.stopAll()))
    supervisors.length = 0
    if (rpxDir)
      await fsp.rm(rpxDir, { recursive: true, force: true }).catch(() => {})
  })

  it('waits for a host readiness flight without extending it and lets one caller abort', async () => {
    rpxDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'rpx-host-waiter-'))
    const proc = fakeProc(1001)
    let ready = false
    const supervisor = new SiteSupervisor({
      resolver: resolverFor(stacksSite()),
      rpxDir,
      registryDir: rpxDir,
      launcher: () => proc.handle,
      pickPort: async preferred => preferred,
      probePort: async () => ready,
      publishRuntime: async () => undefined,
      clearRuntimeAndRoutes: async () => undefined,
      pollIntervalMs: 5,
    })
    supervisors.push(supervisor)

    const abort = new AbortController()
    let pendingSettled = false
    const pending = supervisor.waitForHostReady('myapp.localhost', abort.signal)
      .finally(() => { pendingSettled = true })
    const survivor = supervisor.waitForHostReady('myapp.localhost')

    await Bun.sleep(20)
    expect(pendingSettled).toBe(false)
    expect(supervisor.list()[0]?.state).toBe('starting')
    abort.abort()
    await expect(pending).rejects.toThrow(/abort/i)
    expect(supervisor.list()[0]?.state).toBe('starting')

    ready = true
    await expect(survivor).resolves.toMatchObject({ kind: 'ready' })
    expect(supervisor.list()[0]?.state).toBe('running')
  })
})

async function waitFor(pred: () => boolean | Promise<boolean>, timeoutMs = 1000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await pred())
      return
    await new Promise(r => setTimeout(r, 5))
  }
  throw new Error('waitFor timed out')
}

describe('SiteSupervisor upstream selection', () => {
  let rpxDir: string
  const supervisors: SiteSupervisor[] = []

  afterEach(async () => {
    await Promise.all(supervisors.map(s => s.stopAll()))
    supervisors.length = 0
    if (rpxDir)
      await fsp.rm(rpxDir, { recursive: true, force: true }).catch(() => {})
  })

  async function mkdir(): Promise<string> {
    rpxDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'rpx-sites-'))
    return rpxDir
  }

  const registrySite = (overrides: Partial<ResolvedSite> = {}): ResolvedSite => stacksSite({
    source: 'registry',
    persistence: 'persistent',
    generation: 1,
    id: 'myapp.localhost',
    to: 'myapp.localhost',
    routes: [{ path: '/', portEnv: 'PORT', defaultPort: 3000, readyGate: true }],
    ...overrides,
  } as Partial<ResolvedSite>)

  const twoPorts = async () => [{ port: 5678, kind: 'other' as const }, { port: 8000, kind: 'web' as const }]

  it('proxies the HTML backend when the command opens several HTTP ports', async () => {
    await mkdir()
    const proc = fakeProc(4242)
    const published: Array<Record<string, number>> = []
    const sup = new SiteSupervisor({
      resolver: resolverFor(registrySite()),
      rpxDir,
      launcher: () => proc.handle,
      discoverUpstreams: twoPorts,
      probePort: async () => true,
      pollIntervalMs: 1,
      upstreamSettleMs: 5,
      publishRuntime: async (_site, runtime) => { published.push(runtime.ports) },
      clearRuntimeAndRoutes: async () => {},
    })
    supervisors.push(sup)
    await sup.startByUid(PERSISTENT_UID)
    await waitFor(() => sup.list()[0]?.state === 'running')
    expect(published.at(-1)?.PORT).toBe(8000)
    expect(sup.upstreamsFor(PERSISTENT_UID)).toEqual([
      { port: 5678, kind: 'other', selected: false, pinned: false },
      { port: 8000, kind: 'web', selected: true, pinned: false },
    ])
    // The control snapshot must stay free of this dashboard-only field.
    expect(sup.list()[0]).not.toHaveProperty('upstreams')
  })

  it('switches the proxied upstream in place and pins the choice', async () => {
    await mkdir()
    const proc = fakeProc(4242)
    const published: Array<Record<string, number>> = []
    const updates: Array<{ id: string, runtime: Record<string, unknown> }> = []
    const sup = new SiteSupervisor({
      resolver: resolverFor(registrySite()),
      rpxDir,
      launcher: () => proc.handle,
      discoverUpstreams: twoPorts,
      discoverListenPorts: async () => [5678, 8000],
      probePort: async () => true,
      pollIntervalMs: 1,
      upstreamSettleMs: 5,
      publishRuntime: async (_site, runtime) => { published.push(runtime.ports) },
      updatePersistentRuntime: (async (uid: string, _generation: number, runtime: Record<string, unknown>) => {
        updates.push({ id: uid, runtime })
        return {} as never
      }) as never,
      onPersistentRuntimeUpdated: () => { throw new Error('injected runtime sync failure') },
      clearRuntimeAndRoutes: async () => {},
    })
    supervisors.push(sup)
    await sup.startByUid(PERSISTENT_UID)
    await waitFor(() => sup.list()[0]?.state === 'running')

    await expect(sup.pinUpstream('f'.repeat(32), 8000)).rejects.toThrow('unknown service uid')
    // Clearing when there is no pin is a harmless re-discovery, not an error.
    await expect(sup.pinUpstream(PERSISTENT_UID, null)).resolves.toBeDefined()
    await sup.pinUpstream(PERSISTENT_UID, 5678)
    expect(proc.signals).toEqual([])
    expect(published.at(-1)?.PORT).toBe(5678)
    const pinned = sup.upstreamsFor(PERSISTENT_UID)
    expect(pinned.find(item => item.selected)?.port).toBe(5678)
    expect(pinned.filter(item => item.pinned).map(item => item.port)).toEqual([5678])
    expect(updates.at(-1)?.runtime.pinnedUpstreamPort).toBe(5678)
    // A live pin keeps the route intact instead of clearing from/pid.
    expect(updates.at(-1)?.runtime.from).toBe('localhost:5678')
    expect(updates.at(-1)?.runtime.pid).toBe(4242)

    await sup.pinUpstream(PERSISTENT_UID, null)
    expect(updates.at(-1)?.runtime).toHaveProperty('pinnedUpstreamPort', undefined)
    const auto = sup.upstreamsFor(PERSISTENT_UID)
    expect(auto.find(item => item.selected)?.port).toBe(8000)
    expect(auto.some(item => item.pinned)).toBe(false)
  })


  it('classifies a JSON backend as decisive for api services only', () => {
    expect(isDecisive([{ port: 4000, kind: 'json' }], 'api')).toBe(true)
    expect(isDecisive([{ port: 4000, kind: 'json' }], 'web')).toBe(false)
    expect(isDecisive([{ port: 8000, kind: 'web' }], 'web')).toBe(true)
    expect(isDecisive([{ port: 5678, kind: 'other' }], 'web')).toBe(false)
  })

  it('pins a sleeping service without publishing a route to a dead port', async () => {
    await mkdir()
    const proc = fakeProc(4242)
    const updates: Array<{ id: string, runtime: Record<string, unknown> }> = []
    let published = 0
    const sup = new SiteSupervisor({
      resolver: resolverFor(registrySite()),
      rpxDir,
      launcher: () => proc.handle,
      discoverUpstreams: twoPorts,
      probePort: async () => true,
      pollIntervalMs: 1,
      upstreamSettleMs: 5,
      publishRuntime: async () => { published++ },
      updatePersistentRuntime: (async (uid: string, _generation: number, runtime: Record<string, unknown>) => {
        updates.push({ id: uid, runtime })
        return {} as never
      }) as never,
      clearRuntimeAndRoutes: async () => {},
    })
    supervisors.push(sup)
    await sup.startByUid(PERSISTENT_UID)
    await waitFor(() => sup.list()[0]?.state === 'running')
    await sup.stopByUid(PERSISTENT_UID, { explicit: true })
    const before = published

    await sup.pinUpstream(PERSISTENT_UID, 8000)
    expect(updates.at(-1)?.runtime.pinnedUpstreamPort).toBe(8000)
    // Sleeping: the pin is recorded, but no route may be published to a dead port.
    expect(updates.at(-1)?.runtime.from).toBeUndefined()
    expect(published).toBe(before)
    expect(sup.upstreamsFor(PERSISTENT_UID).find(item => item.selected)?.port).toBe(8000)
  })

  it('refuses to pin a multi-backend service', async () => {
    await mkdir()
    const proc = fakeProc(4242)
    const sup = new SiteSupervisor({
      resolver: resolverFor(stacksSite({ source: 'registry', generation: 1 })),
      rpxDir,
      launcher: () => proc.handle,
      pickPort: async preferred => preferred,
      probePort: async () => true,
      publishRuntime: async () => {},
      clearRuntimeAndRoutes: async () => {},
    })
    supervisors.push(sup)
    await sup.startByUid(PERSISTENT_UID)
    await waitFor(() => sup.list()[0]?.state === 'running')
    await expect(sup.pinUpstream(PERSISTENT_UID, 8000)).rejects.toThrow('single-backend')
  })


  it('clears a pinned upstream that another process took over', async () => {
    await mkdir()
    const proc = fakeProc(4242)
    const updates: Array<Record<string, unknown>> = []
    const published: Array<Record<string, number>> = []
    const sup = new SiteSupervisor({
      // A dashboard pin: runtime overlay only; discovery still runs for it.
      resolver: resolverFor(registrySite({ pinnedUpstreamPort: 8000 })),
      rpxDir,
      launcher: () => proc.handle,
      // The pinned port is no longer bound by this process; 9999 is.
      discoverListenPorts: async () => [9999],
      probePinnedPort: async () => false,
      discoverUpstreams: async () => [{ port: 9999, kind: 'web' }],
      probePort: async () => true,
      pollIntervalMs: 1,
      upstreamWatchIntervalMs: 1,
      upstreamUpgradeWindowMs: 50,
      pinOwnershipTimeoutMs: 5,
      publishRuntime: async (_site, runtime) => { published.push(runtime.ports) },
      updatePersistentRuntime: (async (_uid: string, _generation: number, runtime: Record<string, unknown>) => {
        updates.push(runtime)
        return {} as never
      }) as never,
      clearRuntimeAndRoutes: async () => {},
    })
    supervisors.push(sup)
    await sup.startByUid(PERSISTENT_UID)
    await waitFor(() => sup.list()[0]?.state === 'running')
    await waitFor(() => sup.upstreamsFor(PERSISTENT_UID).some(item => item.selected && item.port === 9999))
    expect(updates.at(-1)).toHaveProperty('pinnedUpstreamPort', undefined)
    expect(published.at(-1)?.PORT).toBe(9999)
    expect(sup.upstreamsFor(PERSISTENT_UID).some(item => item.pinned)).toBe(false)
  })

  it('keeps a pinned upstream that its process still owns', async () => {
    await mkdir()
    const proc = fakeProc(4242)
    const updates: Array<Record<string, unknown>> = []
    const sup = new SiteSupervisor({
      resolver: resolverFor(registrySite({ pinnedUpstreamPort: 8000 })),
      rpxDir,
      launcher: () => proc.handle,
      discoverListenPorts: async () => [5678, 8000],
      discoverUpstreams: async () => [{ port: 8000, kind: 'web' }],
      probePort: async () => true,
      pollIntervalMs: 1,
      upstreamWatchIntervalMs: 1,
      upstreamUpgradeWindowMs: 50,
      pinOwnershipTimeoutMs: 5,
      publishRuntime: async () => {},
      updatePersistentRuntime: (async (_uid: string, _generation: number, runtime: Record<string, unknown>) => {
        updates.push(runtime)
        return {} as never
      }) as never,
      clearRuntimeAndRoutes: async () => {},
    })
    supervisors.push(sup)
    await sup.startByUid(PERSISTENT_UID)
    await waitFor(() => sup.list()[0]?.state === 'running')
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(updates).toHaveLength(0)
    expect(sup.upstreamsFor(PERSISTENT_UID).find(item => item.selected)?.port).toBe(8000)
  })


  it('refuses to pin a port the live service does not own', async () => {
    await mkdir()
    const proc = fakeProc(4242)
    let listening: number[] = []
    let failScan = false
    const sup = new SiteSupervisor({
      resolver: resolverFor(registrySite()),
      rpxDir,
      launcher: () => proc.handle,
      discoverUpstreams: twoPorts,
      discoverListenPorts: async () => {
        if (failScan)
          throw new Error('injected ownership scan failure')
        return listening
      },
      probePort: async () => true,
      pollIntervalMs: 1,
      upstreamSettleMs: 5,
      publishRuntime: async () => {},
      updatePersistentRuntime: (async () => ({})) as never,
      clearRuntimeAndRoutes: async () => {},
    })
    supervisors.push(sup)
    await sup.startByUid(PERSISTENT_UID)
    await waitFor(() => sup.list()[0]?.state === 'running')
    await expect(sup.pinUpstream(PERSISTENT_UID, 0)).rejects.toThrow('invalid upstream port')
    // No listeners visible: fail closed rather than trusting any arbitrary port.
    await expect(sup.pinUpstream(PERSISTENT_UID, 5678)).rejects.toThrow('not owned by this service')
    failScan = true
    await expect(sup.pinUpstream(PERSISTENT_UID, 5678)).rejects.toThrow('cannot verify ownership')
    failScan = false
    listening = [5678, 8000, 8001]
    // 8002 belongs to another process on this machine.
    await expect(sup.pinUpstream(PERSISTENT_UID, 8002)).rejects.toThrow('not owned by this service')
    // A port not in the classified list is still accepted when the child owns it.
    await sup.pinUpstream(PERSISTENT_UID, 8001)
    expect(sup.upstreamsFor(PERSISTENT_UID).find(item => item.port === 8001)).toMatchObject({
      kind: 'other', selected: true, pinned: true,
    })
    // Its own auxiliary port is fine.
    await sup.pinUpstream(PERSISTENT_UID, 5678)
    expect(sup.upstreamsFor(PERSISTENT_UID).find(item => item.selected)?.port).toBe(5678)
  })


  it('upgrades a non-decisive pick once the app port appears after boot', async () => {
    await mkdir()
    const proc = fakeProc(4242)
    const published: Array<Record<string, number>> = []
    let pass = 0
    const sup = new SiteSupervisor({
      resolver: resolverFor(registrySite()),
      rpxDir,
      launcher: () => proc.handle,
      // First look: only the auxiliary server is up. Later: the app shows up.
      discoverUpstreams: async () => (++pass === 1
        ? [{ port: 5678, kind: 'other' }]
        : [{ port: 5678, kind: 'other' }, { port: 8000, kind: 'web' }]),
      probePort: async () => true,
      pollIntervalMs: 1,
      upstreamSettleMs: 5,
      upstreamWatchIntervalMs: 5,
      upstreamUpgradeWindowMs: 500,
      publishRuntime: async (_site, runtime) => { published.push(runtime.ports) },
      updatePersistentRuntime: (async () => ({})) as never,
      clearRuntimeAndRoutes: async () => {},
    })
    supervisors.push(sup)
    await sup.startByUid(PERSISTENT_UID)
    await waitFor(() => sup.list()[0]?.state === 'running')
    await waitFor(() => sup.upstreamsFor(PERSISTENT_UID).find(item => item.selected)?.port === 8000)
    expect(published.at(-1)?.PORT).toBe(8000)
  })


  it('keeps the remembered auto port when a re-scan cannot classify any port', async () => {
    await mkdir()
    const proc = fakeProc(4242)
    let degrade = false
    const sup = new SiteSupervisor({
      resolver: resolverFor(registrySite()),
      rpxDir,
      launcher: () => proc.handle,
      // Boot sees both kinds; the post-pin re-scan degrades to all "other"
      // (a busy dev server can miss the probe timeout).
      discoverUpstreams: async () => (degrade
        ? [{ port: 5678, kind: 'other' }, { port: 8000, kind: 'other' }]
        : [{ port: 5678, kind: 'other' }, { port: 8000, kind: 'web' }]),
      discoverListenPorts: async () => [5678, 8000],
      probePort: async () => true,
      pollIntervalMs: 1,
      upstreamSettleMs: 5,
      upstreamWatchIntervalMs: 1,
      upstreamUpgradeWindowMs: 50,
      publishRuntime: async () => {},
      updatePersistentRuntime: (async () => ({})) as never,
      clearRuntimeAndRoutes: async () => {},
    })
    supervisors.push(sup)
    await sup.startByUid(PERSISTENT_UID)
    await waitFor(() => sup.list()[0]?.state === 'running')
    expect(sup.upstreamsFor(PERSISTENT_UID).find(item => item.selected)?.port).toBe(8000)

    degrade = true
    await sup.pinUpstream(PERSISTENT_UID, 5678)
    await sup.pinUpstream(PERSISTENT_UID, null)
    // 5678 is the lowest port, but the site already used 8000: stay there.
    expect(sup.upstreamsFor(PERSISTENT_UID).find(item => item.selected)?.port).toBe(8000)
  })

  it('lists discovered candidates and keeps the pin selected when it was set at boot', async () => {
    await mkdir()
    const proc = fakeProc(4242)
    const sup = new SiteSupervisor({
      resolver: resolverFor(registrySite({ pinnedUpstreamPort: 5678 })),
      rpxDir,
      launcher: () => proc.handle,
      discoverUpstreams: twoPorts,
      discoverListenPorts: async () => [5678, 8000],
      probePort: async () => true,
      pollIntervalMs: 1,
      upstreamSettleMs: 5,
      upstreamWatchIntervalMs: 1,
      upstreamUpgradeWindowMs: 50,
      publishRuntime: async () => {},
      clearRuntimeAndRoutes: async () => {},
    })
    supervisors.push(sup)
    await sup.startByUid(PERSISTENT_UID)
    await waitFor(() => sup.list()[0]?.state === 'running')
    const list = sup.upstreamsFor(PERSISTENT_UID)
    expect(list.map(item => item.port).sort()).toEqual([5678, 8000])
    expect(list.find(item => item.selected)?.port).toBe(5678)
    expect(list.find(item => item.port === 5678)?.pinned).toBe(true)
    expect(list.find(item => item.port === 8000)?.kind).toBe('web')
  })

  it('waits for a slow pinned port instead of clearing the pin early', async () => {
    await mkdir()
    const proc = fakeProc(4242)
    let scans = 0
    const cleared: Array<Record<string, unknown>> = []
    const sup = new SiteSupervisor({
      resolver: resolverFor(registrySite({ pinnedUpstreamPort: 8000 })),
      rpxDir,
      launcher: () => proc.handle,
      discoverUpstreams: async () => [{ port: 8000, kind: 'web' }],
      discoverListenPorts: async () => (++scans >= 3 ? [8000] : []),
      probePinnedPort: async () => false,
      probePort: async () => true,
      pollIntervalMs: 1,
      upstreamSettleMs: 5,
      pinOwnershipTimeoutMs: 5_000,
      publishRuntime: async () => {},
      updatePersistentRuntime: (async (_uid: string, _gen: number, runtime: Record<string, unknown>) => {
        if (runtime.pinnedUpstreamPort === undefined)
          cleared.push(runtime)
        return {} as never
      }) as never,
      clearRuntimeAndRoutes: async () => {},
    })
    supervisors.push(sup)
    await sup.startByUid(PERSISTENT_UID)
    await waitFor(() => sup.list()[0]?.state === 'running')
    expect(sup.upstreamsFor(PERSISTENT_UID).find(item => item.selected)?.port).toBe(8000)
    expect(sup.upstreamsFor(PERSISTENT_UID).find(item => item.port === 8000)?.pinned).toBe(true)
    expect(cleared).toHaveLength(0)
  })

  it('clears a pin that became stale after boot and republishes', async () => {
    await mkdir()
    const proc = fakeProc(4242)
    let owned = [8000]
    const published: Array<Record<string, number>> = []
    const updates: Array<Record<string, unknown>> = []
    const sup = new SiteSupervisor({
      resolver: resolverFor(registrySite({ pinnedUpstreamPort: 8000 })),
      rpxDir,
      launcher: () => proc.handle,
      discoverUpstreams: async () => (owned.includes(9999)
        ? [{ port: 9999, kind: 'web' }]
        : [{ port: 8000, kind: 'web' }]),
      discoverListenPorts: async () => owned,
      probePinnedPort: async () => true,
      probePort: async () => true,
      pollIntervalMs: 1,
      upstreamSettleMs: 5,
      upstreamWatchIntervalMs: 20,
      upstreamUpgradeWindowMs: 200,
      publishRuntime: async (_site, runtime) => { published.push(runtime.ports) },
      updatePersistentRuntime: (async (_uid: string, _gen: number, runtime: Record<string, unknown>) => {
        updates.push(runtime)
        return {} as never
      }) as never,
      clearRuntimeAndRoutes: async () => {},
    })
    supervisors.push(sup)
    await sup.startByUid(PERSISTENT_UID)
    await waitFor(() => sup.list()[0]?.state === 'running')
    expect(sup.upstreamsFor(PERSISTENT_UID).find(item => item.selected)?.port).toBe(8000)
    owned = [9999]
    await waitFor(() => sup.upstreamsFor(PERSISTENT_UID).find(item => item.selected)?.port === 9999)
    expect(sup.upstreamsFor(PERSISTENT_UID).some(item => item.pinned)).toBe(false)
    expect(updates.some(runtime => 'pinnedUpstreamPort' in runtime && runtime.pinnedUpstreamPort === undefined)).toBe(true)
    expect(published.at(-1)?.PORT).toBe(9999)
  })

  it('keeps a pinned port that discovery cannot classify', async () => {
    await mkdir()
    const proc = fakeProc(4242)
    const sup = new SiteSupervisor({
      resolver: resolverFor(registrySite({ pinnedUpstreamPort: 8001 })),
      rpxDir,
      launcher: () => proc.handle,
      discoverUpstreams: async () => [{ port: 8000, kind: 'web' }],
      discoverListenPorts: async () => [8000, 8001],
      probePort: async () => true,
      pollIntervalMs: 1,
      upstreamSettleMs: 5,
      publishRuntime: async () => {},
      clearRuntimeAndRoutes: async () => {},
    })
    supervisors.push(sup)
    await sup.startByUid(PERSISTENT_UID)
    await waitFor(() => sup.list()[0]?.state === 'running')
    const list = sup.upstreamsFor(PERSISTENT_UID)
    expect(list.find(item => item.selected)?.port).toBe(8001)
    expect(list.find(item => item.port === 8001)).toMatchObject({ kind: 'other', selected: true, pinned: true })
    expect(list.find(item => item.port === 8000)?.selected).toBe(false)
  })

  it('clears a stale pin without publishing it when rediscovery is empty', async () => {
    await mkdir()
    const proc = fakeProc(4242)
    const published: Array<Record<string, number>> = []
    const updates: Array<Record<string, unknown>> = []
    const sup = new SiteSupervisor({
      resolver: resolverFor(registrySite({ pinnedUpstreamPort: 8000 })),
      rpxDir,
      launcher: () => proc.handle,
      discoverUpstreams: async () => [],
      discoverListenPorts: async () => [],
      probePinnedPort: async () => false,
      probePort: async () => true,
      pollIntervalMs: 1,
      upstreamSettleMs: 5,
      pinOwnershipTimeoutMs: 5,
      startupTimeoutMs: 40,
      publishRuntime: async (_site, runtime) => { published.push(runtime.ports) },
      updatePersistentRuntime: (async (_uid: string, _gen: number, runtime: Record<string, unknown>) => {
        updates.push(runtime)
        return {} as never
      }) as never,
      clearRuntimeAndRoutes: async () => {},
    })
    supervisors.push(sup)
    await sup.startByUid(PERSISTENT_UID)
    await waitFor(() => sup.list()[0]?.status === 'failed')
    expect(published).toHaveLength(0)
    expect(updates.some(runtime => 'pinnedUpstreamPort' in runtime && runtime.pinnedUpstreamPort === undefined)).toBe(true)
    expect(sup.upstreamsFor(PERSISTENT_UID).some(item => item.pinned)).toBe(false)
  })

  it('keeps discovering after a stale pin is cleared and upgrades to a late app port', async () => {
    await mkdir()
    const proc = fakeProc(4242)
    let cleared = false
    const published: Array<Record<string, number>> = []
    const sup = new SiteSupervisor({
      resolver: resolverFor(registrySite({ pinnedUpstreamPort: 8000 })),
      rpxDir,
      launcher: () => proc.handle,
      discoverListenPorts: async () => [5678],
      probePinnedPort: async () => false,
      discoverUpstreams: async () => (cleared
        ? [{ port: 5678, kind: 'other' }, { port: 9999, kind: 'web' }]
        : [{ port: 5678, kind: 'other' }]),
      probePort: async () => true,
      pollIntervalMs: 1,
      upstreamSettleMs: 100,
      pinOwnershipTimeoutMs: 5,
      publishRuntime: async (_site, runtime) => { published.push(runtime.ports) },
      updatePersistentRuntime: (async (_uid: string, _gen: number, runtime: Record<string, unknown>) => {
        if (runtime.pinnedUpstreamPort === undefined)
          cleared = true
        return {} as never
      }) as never,
      clearRuntimeAndRoutes: async () => {},
    })
    supervisors.push(sup)
    await sup.startByUid(PERSISTENT_UID)
    await waitFor(() => sup.list()[0]?.state === 'running')
    expect(sup.upstreamsFor(PERSISTENT_UID).find(item => item.selected)?.port).toBe(9999)
    expect(sup.upstreamsFor(PERSISTENT_UID).some(item => item.pinned)).toBe(false)
    expect(published.at(-1)?.PORT).toBe(9999)
  })

  it('does not settle on unprobed TCP listeners when the HTTP app appears later', async () => {
    await mkdir()
    const proc = fakeProc(4242)
    let polls = 0
    const sup = new SiteSupervisor({
      resolver: resolverFor(registrySite()),
      rpxDir,
      launcher: () => proc.handle,
      discoverUpstreams: async () => (++polls === 1
        ? [{ port: 3000, kind: 'other' as const, probed: false }]
        : [{ port: 4000, kind: 'web' as const }]),
      probePort: async () => true,
      pollIntervalMs: 1,
      upstreamSettleMs: 5,
      publishRuntime: async () => {},
      clearRuntimeAndRoutes: async () => {},
    })
    supervisors.push(sup)
    await sup.startByUid(PERSISTENT_UID)
    await waitFor(() => sup.list()[0]?.state === 'running')
    expect(sup.upstreamsFor(PERSISTENT_UID).find(item => item.selected)?.port).toBe(4000)
  })

  it('does not publish from an in-flight watcher pass after a stop', async () => {
    await mkdir()
    const proc = fakeProc(4242)
    const published: Array<Record<string, number>> = []
    let polls = 0
    let release!: (ports: Array<{ port: number, kind: 'other' | 'web' }>) => void
    const pending = new Promise<Array<{ port: number, kind: 'other' | 'web' }>>((resolve) => { release = resolve })
    const sup = new SiteSupervisor({
      resolver: resolverFor(registrySite()),
      rpxDir,
      launcher: () => proc.handle,
      discoverUpstreams: async () => {
        polls++
        if (polls >= 3)
          return pending
        return [{ port: 5678, kind: 'other' }, { port: 8000, kind: 'web' }]
      },
      probePort: async () => true,
      pollIntervalMs: 1,
      upstreamSettleMs: 5,
      upstreamWatchIntervalMs: 1,
      upstreamUpgradeWindowMs: 50,
      publishRuntime: async (_site, runtime) => { published.push(runtime.ports) },
      clearRuntimeAndRoutes: async () => {},
    })
    supervisors.push(sup)
    await sup.startByUid(PERSISTENT_UID)
    await waitFor(() => sup.list()[0]?.state === 'running')
    await waitFor(() => polls >= 3)
    const before = published.length
    await sup.stopByUid(PERSISTENT_UID, { explicit: true })
    release([{ port: 5678, kind: 'other' }, { port: 9999, kind: 'web' }])
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(published).toHaveLength(before)
  })

  it('does not count the discovery settle window against a short idle timeout', async () => {
    await mkdir()
    const proc = fakeProc(4242)
    const sup = new SiteSupervisor({
      resolver: resolverFor(registrySite({ idleTimeoutMs: 100 })),
      rpxDir,
      launcher: () => proc.handle,
      discoverUpstreams: async () => [{ port: 5678, kind: 'other' }],
      probePort: async () => true,
      pollIntervalMs: 1,
      upstreamSettleMs: 150,
      reapIntervalMs: 5,
      publishRuntime: async () => {},
      clearRuntimeAndRoutes: async () => {},
    })
    supervisors.push(sup)
    await sup.startByUid(PERSISTENT_UID)
    await waitFor(() => sup.list()[0]?.state === 'running')
    await Bun.sleep(30)
    expect(sup.list()[0]?.status).toBe('ready')
    expect(proc.signals).toEqual([])
  })

  it('refuses to pin a self-registering service without a routable backend', async () => {
    await mkdir()
    const proc = fakeProc(4242)
    const sup = new SiteSupervisor({
      resolver: resolverFor(registrySite({ routes: [], selfRegisters: true })),
      rpxDir,
      launcher: () => proc.handle,
      isHostRoutable: () => true,
      probePort: async () => true,
      publishRuntime: async () => {},
      clearRuntimeAndRoutes: async () => {},
    })
    supervisors.push(sup)
    await sup.startByUid(PERSISTENT_UID)
    await waitFor(() => sup.list()[0]?.state === 'running')
    await expect(sup.pinUpstream(PERSISTENT_UID, 8000)).rejects.toThrow('no routable backend')
  })

  it('refuses to pin a service whose definition fixes the upstream port', async () => {
    await mkdir()
    const proc = fakeProc(4242)
    const sup = new SiteSupervisor({
      resolver: resolverFor(registrySite({ upstreamPort: 3000 })),
      rpxDir,
      launcher: () => proc.handle,
      pickPort: async preferred => preferred,
      probePort: async () => true,
      publishRuntime: async () => {},
      clearRuntimeAndRoutes: async () => {},
    })
    supervisors.push(sup)
    await sup.startByUid(PERSISTENT_UID)
    await waitFor(() => sup.list()[0]?.state === 'running')
    await expect(sup.pinUpstream(PERSISTENT_UID, 5678)).rejects.toThrow('fixed by the service definition')
  })

  it('refuses to pin an ephemeral or non-registry site', async () => {
    await mkdir()
    const proc = fakeProc(4242)
    const sup = new SiteSupervisor({
      resolver: resolverFor(stacksSite()),
      rpxDir,
      launcher: () => proc.handle,
      pickPort: async preferred => preferred,
      probePort: async () => true,
      publishRuntime: async () => {},
      clearRuntimeAndRoutes: async () => {},
    })
    supervisors.push(sup)
    await sup.startByUid(PERSISTENT_UID)
    await waitFor(() => sup.list()[0]?.state === 'running')
    await expect(sup.pinUpstream(PERSISTENT_UID, 8000)).rejects.toThrow('persistent managed service')
  })
})
