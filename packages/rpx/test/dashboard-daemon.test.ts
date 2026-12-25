import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import * as fsp from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { X509Certificate } from 'node:crypto'
import * as process from 'node:process'
import { createWorkerDashboardGuard, runDaemon } from '../src/daemon'
import type { DaemonHandle } from '../src/daemon'
import { defaultDashboardOptions } from '../src/dashboard-config'
import { readDaemonState, waitForControlResult, writeControlRequest } from '../src/daemon-control'
import { createPersistentService, readEntry, writeEntry } from '../src/registry'
import type { ListenerTarget } from '../src/registry'
import type { ProxyFetchHandler } from '../src/proxy-handler'
import { version } from '../src/version'

process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0'

let rpxDir: string

async function freePort(): Promise<number> {
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('x') })
  const port = server.port!
  server.stop(false)
  return port
}

beforeEach(async () => {
  rpxDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'rpx-dashboard-test-'))
})

afterEach(async () => {
  await fsp.rm(rpxDir, { recursive: true, force: true }).catch(() => {})
})

async function startPlainDaemon(extra: Record<string, unknown> = {}): Promise<DaemonHandle> {
  return runDaemon({
    rpxDir,
    registryDir: path.join(rpxDir, 'registry.d'),
    https: false,
    httpPort: 0,
    hostname: '127.0.0.1',
    gcIntervalMs: 60_000,
    verbose: false,
    ...extra,
  })
}

async function seedSleeping(): Promise<void> {
  const registryDir = path.join(rpxDir, 'registry.d')
  await writeEntry({
    uid: 'a'.repeat(32),
    id: 'dash-demo',
    kind: 'managed',
    persistence: 'persistent',
    from: '127.0.0.1:18991',
    to: 'dashdemo.localhost',
    command: ['echo', 'hi'],
    cwd: rpxDir,
    generation: 1,
    createdAt: new Date().toISOString(),
  }, registryDir)
}

async function seedRelationshipSites(): Promise<{ apiUid: string }> {
  const registryDir = path.join(rpxDir, 'registry.d')
  const now = new Date().toISOString()
  const apiUid = 'b'.repeat(32)
  await writeEntry({
    uid: apiUid,
    id: 'api',
    kind: 'managed',
    persistence: 'persistent',
    to: 'api.localhost',
    command: ['echo', 'api'],
    cwd: rpxDir,
    generation: 1,
    createdAt: now,
  }, registryDir)
  const api = await readEntry('api', registryDir)
  if (!api?.uid)
    throw new Error('api fixture was not persisted')
  await writeEntry({
    uid: 'c'.repeat(32),
    id: 'web',
    kind: 'managed',
    persistence: 'persistent',
    to: 'web.localhost',
    command: ['echo', 'web'],
    cwd: rpxDir,
    generation: 1,
    createdAt: now,
    dependsOn: [{ uid: api.uid, alias: 'api' }],
    dependsOnSelector: [{ selector: 'host:cache.localhost', alias: 'cache' }],
  }, registryDir)
  await writeEntry({
    uid: 'd'.repeat(32),
    id: 'consumer',
    kind: 'managed',
    persistence: 'persistent',
    to: 'consumer.localhost',
    command: ['echo', 'consumer'],
    cwd: rpxDir,
    generation: 1,
    createdAt: now,
    dependsOnSelector: [{ selector: 'id:api', alias: 'backend' }],
  }, registryDir)
  return { apiUid: api.uid }
}

describe('daemon dashboard site prefix', () => {
  it('preserves persisted dedicated ports across a cold start', async () => {
    const registryDir = path.join(rpxDir, 'registry.d')
    const definitions = [
      { uid: '1'.repeat(32), port: 8200 },
      { uid: '2'.repeat(32), port: 8202 },
      { uid: '3'.repeat(32), port: 8201 },
    ]
    for (const definition of definitions) {
      await createPersistentService({
        uid: definition.uid,
        kind: 'managed',
        persistence: 'persistent',
        command: ['echo', definition.uid],
        cwd: rpxDir,
        listen: {
          protocol: 'https', address: 'auto', port: 'auto',
          resolvedAddress: '127.0.0.1', resolvedPort: definition.port,
        },
        listenPortStart: 8200,
        generation: 1,
        createdAt: new Date().toISOString(),
      }, { dir: registryDir })
    }

    const bound = new Map<string, number>()
    const claimed = new Set<number>()
    const daemon = await startPlainDaemon({
      dashboard: false,
      onDemand: true,
      listenerFactory: async (uid: string, target: { resolvedPort?: number }) => {
        const port = target.resolvedPort!
        if (claimed.has(port))
          throw Object.assign(new Error(`duplicate socket ${port}`), { code: 'EADDRINUSE' })
        claimed.add(port)
        bound.set(uid, port)
        return { target, close: () => { claimed.delete(port) } }
      },
    })
    try {
      expect(definitions.map(item => bound.get(item.uid))).toEqual(definitions.map(item => item.port))
      for (const definition of definitions)
        expect((await readEntry(definition.uid, registryDir))?.listen).toMatchObject({ resolvedPort: definition.port })
    }
    finally {
      await daemon.stop()
    }
  })

  it('serves process resources through a dedicated listener Dashboard', async () => {
    const registryDir = path.join(rpxDir, 'registry.d')
    const uid = 'e'.repeat(32)
    const upstreamPort = await freePort()
    const appDir = path.join(rpxDir, 'dedicated-resource-app')
    const fixture = path.join(appDir, 'server.ts')
    await fsp.mkdir(appDir, { recursive: true })
    await fsp.writeFile(fixture, `Bun.serve({ hostname: '127.0.0.1', port: ${upstreamPort}, fetch: () => new Response('ok') })`)
    let dashboardFetch: ((request: Request) => Promise<Response | undefined>) | undefined
    let sampledPid: number | undefined
    await createPersistentService({
      uid,
      kind: 'managed',
      persistence: 'persistent',
      command: [process.execPath, fixture],
      cwd: appDir,
      upstreamPort,
      idleTimeoutMs: 0,
      listen: { protocol: 'https', address: '127.0.0.1', port: 'auto', resolvedAddress: '127.0.0.1', resolvedPort: 8443 },
      generation: 1,
      createdAt: new Date().toISOString(),
    }, { dir: registryDir })

    const daemon = await startPlainDaemon({
      onDemand: true,
      processResourceOptions: {
        sample: async (rootPid: number) => {
          sampledPid = rootPid
          return { rootPid, cpuPercent: 12.5, rssBytes: 1024, processCount: 1, sampledAt: 1, sampleWindowMs: 500 }
        },
      },
      listenerFactory: async (_uid: string, target: ListenerTarget, fetch: ProxyFetchHandler) => {
        dashboardFetch = request => fetch(request, {} as never)
        return { target, close: () => {} }
      },
    })
    try {
      const start = await dashboardFetch!(new Request('https://127.0.0.1:8443/__rpx__/action/start', {
        method: 'POST',
        headers: { 'X-RPX-Action': '1' },
      }))
      expect(start?.status).toBe(200)
      let running = false
      for (let attempt = 0; attempt < 100; attempt++) {
        const status = await dashboardFetch!(new Request('https://127.0.0.1:8443/__rpx__/status.json'))
        if ((await status?.json() as { state?: string } | undefined)?.state === 'running') {
          running = true
          break
        }
        await Bun.sleep(100)
      }
      expect(running).toBe(true)
      const page = await dashboardFetch!(new Request('https://127.0.0.1:8443/__rpx__/'))
      const pageHtml = await page?.text()
      expect(page?.status).toBe(200)
      expect(pageHtml).toContain('id="site-daemon-version"')
      expect(pageHtml).toContain(`"daemonVersion":"${version}"`)
      const response = await dashboardFetch!(new Request('https://127.0.0.1:8443/__rpx__/resources.json'))
      expect(response?.status).toBe(200)
      expect(await response?.json()).toEqual({ rootPid: sampledPid, cpuPercent: 12.5, rssBytes: 1024, processCount: 1, sampledAt: 1, sampleWindowMs: 500 })
    }
    finally {
      await daemon.stop()
    }
  })

  it('holds dedicated API traffic pending and preserves its Dashboard endpoint', async () => {
    const registryDir = path.join(rpxDir, 'registry.d')
    const uid = 'd'.repeat(32)
    let dedicatedFetch: ((request: Request) => Promise<Response | undefined>) | undefined
    let gateOpen = false
    let upstreamCalls = 0
    const upstream = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: async request => {
        upstreamCalls++
        return new Response(`${request.method} ${await request.text()}`)
      },
    })
    let exit!: (code: number) => void
    const exited = new Promise<number>(resolve => { exit = resolve })
    await createPersistentService({
      uid,
      kind: 'managed',
      persistence: 'persistent',
      id: 'dedicated-api',
      cwd: rpxDir,
      command: ['bun', 'dev'],
      serviceType: 'api',
      upstreamPort: upstream.port,
      idleTimeoutMs: 0,
      listen: { protocol: 'http', address: '127.0.0.1', port: 8443, resolvedAddress: '127.0.0.1', resolvedPort: 8443 },
      generation: 1,
      createdAt: new Date().toISOString(),
    }, { dir: registryDir })

    const daemon = await startPlainDaemon({
      onDemand: true,
      supervisorOptions: {
        launcher: () => ({ pid: process.pid, exited, stop: () => exit(0) }),
        pickPort: async () => upstream.port,
        probePort: async () => gateOpen,
      },
      listenerFactory: async (_uid: string, _target: ListenerTarget, fetch: ProxyFetchHandler) => {
        dedicatedFetch = request => fetch(request, {} as never)
        return { target: _target, close: () => {} }
      },
    })
    try {
      let settled = false
      const pending = dedicatedFetch!(new Request('http://127.0.0.1:8443/health', {
        method: 'POST',
        body: 'payload',
        headers: { 'content-type': 'text/plain' },
      })).then(response => {
        settled = true
        return response
      })
      await Bun.sleep(20)
      expect(settled).toBe(false)
      expect(upstreamCalls).toBe(0)
      gateOpen = true
      const startup = await pending
      expect(startup?.status).toBe(200)
      expect(await startup?.text()).toBe('POST payload')
      expect(upstreamCalls).toBe(1)

      const dashboard = await dedicatedFetch!(new Request('http://127.0.0.1:8443/__rpx__/'))
      expect(dashboard?.status).toBe(200)
      expect(await dashboard?.text()).toContain('rpx dashboard')
    }
    finally {
      await daemon.stop()
      upstream.stop(true)
    }
  })

  it('pauses implicit starts past the auto-start cap and allows a manual Start', async () => {
    const registryDir = path.join(rpxDir, 'registry.d')
    const uids = ['e'.repeat(32), 'f'.repeat(32)]
    const fetches = new Map<string, (request: Request) => Promise<Response | undefined>>()
    const launches: string[] = []
    let exit!: (code: number) => void
    const exited = new Promise<number>(resolve => { exit = resolve })
    for (const [index, uid] of uids.entries()) {
      await createPersistentService({
        uid,
        kind: 'managed',
        persistence: 'persistent',
        id: `cap-${index}`,
        cwd: rpxDir,
        command: ['bun', 'dev'],
        idleTimeoutMs: 0,
        listen: {
          protocol: 'http',
          address: '127.0.0.1',
          port: 8443 + index,
          resolvedAddress: '127.0.0.1',
          resolvedPort: 8443 + index,
        },
        generation: 1,
        createdAt: new Date().toISOString(),
      }, { dir: registryDir })
    }

    const daemon = await startPlainDaemon({
      onDemand: true,
      supervisorOptions: {
        maxAutoStartServices: 1,
        launcher: (spec: { cwd: string }) => {
          launches.push(spec.cwd)
          return { pid: process.pid, exited, stop: () => exit(0) }
        },
        pickPort: async () => 18_000,
        // Never ready, so the first boot keeps counting toward the cap.
        probePort: async () => false,
      },
      listenerFactory: async (uid: string, target: ListenerTarget, fetch: ProxyFetchHandler) => {
        fetches.set(uid, request => fetch(request, {} as never))
        return { target, close: () => {} }
      },
    })
    try {
      const first = fetches.get(uids[0]!)!
      const second = fetches.get(uids[1]!)!

      const booted = await first(new Request('http://127.0.0.1:8443/', { headers: { Accept: 'text/html' } }))
      expect(booted?.status).toBe(200)
      expect(launches).toHaveLength(1)

      // Opening the second service must not boot it: the panel says why.
      const paused = await second(new Request('http://127.0.0.1:8444/', { headers: { Accept: 'text/html' } }))
      expect(paused?.status).toBe(200)
      const status = await (await second(new Request('http://127.0.0.1:8444/__rpx__/status.json')))!.json() as {
        state: string
        wakeBlocked?: { reason: string, limit: number, running: number }
      }
      expect(status.state).toBe('sleeping')
      expect(status.wakeBlocked).toEqual({ reason: 'auto-start-limit', limit: 1, running: 1 })
      expect(launches).toHaveLength(1)

      // The dashboard's Start button is the explicit path and bypasses the cap.
      const started = await second(new Request('http://127.0.0.1:8444/__rpx__/action/start', {
        method: 'POST',
        headers: { 'X-RPX-Action': '1' },
      }))
      expect(started?.status).toBe(200)
      expect(launches).toHaveLength(2)
    }
    finally {
      await daemon.stop()
    }
  })

  it('serves status.json for a sleeping service without waking it', async () => {
    await seedSleeping()
    const daemon = await startPlainDaemon()
    try {
      const port = daemon.httpPort!
      const res = await fetch(`http://127.0.0.1:${port}/__rpx__/status.json`, {
        headers: { host: 'dashdemo.localhost' },
      })
      expect(res.status).toBe(200)
      const dto = await res.json() as {
        uid: string
        host: string
        state: string
        pid: number | null
        capabilities: { canStart: boolean }
        command: string[]
        registration?: Record<string, unknown>
        dashboardUrl?: string
      }
      expect(dto.host).toBe('dashdemo.localhost')
      expect(dto.dashboardUrl).toBe('https://dashdemo.localhost/__rpx__/')
      expect(dto.state).toBe('sleeping')
      expect(dto.pid).toBeNull()
      expect(dto.capabilities.canStart).toBe(true)
      expect(dto.command).toEqual(['echo', 'hi'])
      const registered = await readEntry(dto.uid, path.join(rpxDir, 'registry.d'))
      const { source: _source, ...registration } = registered ?? {}
      expect(dto.registration).toEqual(registration)
      expect(dto.registration).not.toHaveProperty('source')
      // The registry record must still show no running pid (no boot happened).
      const record = await readEntry('a'.repeat(32), path.join(rpxDir, 'registry.d'))
      expect(record?.pid).toBeUndefined()
    }
    finally {
      await daemon.stop()
    }
  })

  it('reports sleeping service resources unavailable without sampling', async () => {
    await seedSleeping()
    let samples = 0
    const daemon = await startPlainDaemon({
      processResourceOptions: {
        sample: async (rootPid: number) => {
          samples++
          return { rootPid, cpuPercent: 1, rssBytes: 1, processCount: 1, sampledAt: Date.now(), sampleWindowMs: 500 }
        },
      },
    })
    try {
      const res = await fetch(`http://127.0.0.1:${daemon.httpPort}/__rpx__/resources.json`, {
        headers: { host: 'dashdemo.localhost' },
      })
      expect(res.status).toBe(409)
      expect(await res.json()).toMatchObject({ code: 'target-unavailable' })
      expect(samples).toBe(0)
    }
    finally {
      await daemon.stop()
    }
  })

  it('does not block status control requests while sampling resources', async () => {
    const deferred = Promise.withResolvers<{ rootPid: number, cpuPercent: number, rssBytes: number, processCount: number, sampledAt: number, sampleWindowMs: number }>()
    const daemon = await startPlainDaemon({
      onDemand: true,
      processResourceOptions: { sample: async () => deferred.promise },
    })
    try {
      const state = await readDaemonState(rpxDir)
      if (!state) throw new Error('daemon state missing')
      const controlDir = path.join(rpxDir, 'control.d')
      const resources = await writeControlRequest({ controlDir, daemonInstanceId: state.instanceId, action: 'process-resources', target: { kind: 'daemon' } })
      await Bun.sleep(75)
      const status = await writeControlRequest({ controlDir, daemonInstanceId: state.instanceId, action: 'status' })
      expect((await waitForControlResult(status, controlDir, { timeoutMs: 500 })).outcome).toBe('applied')
      deferred.resolve({ rootPid: process.pid, cpuPercent: 0, rssBytes: 1, processCount: 1, sampledAt: Date.now(), sampleWindowMs: 500 })
      expect((await waitForControlResult(resources, controlDir, { timeoutMs: 500 })).outcome).toBe('applied')
    }
    finally {
      await daemon.stop()
    }
  })

  it('projects direct and reverse relationships without waking services', async () => {
    const { apiUid } = await seedRelationshipSites()
    const daemon = await startPlainDaemon()
    try {
      const statusFor = (host: string) => fetch(`http://127.0.0.1:${daemon.httpPort}/__rpx__/status.json`, {
        headers: { host },
      }).then(response => response.json() as Promise<{
        relationships?: {
          dependencies: Array<{ uid: string, id?: string, host: string, state: string, alias?: string, siteUrl?: string, dashboardUrl?: string, cwd?: string, cwdKey?: string | null }>
          usedBy: Array<{ id?: string, alias?: string }>
          unresolvedDependencies: Array<{ selector: string, alias?: string, state: string }>
        }
      }>)

      const web = await statusFor('web.localhost')
      expect(web.relationships?.dependencies).toEqual([{
        uid: apiUid,
        id: 'api',
        host: 'api.localhost',
        state: 'sleeping',
        siteUrl: 'https://api.localhost',
        dashboardUrl: 'https://api.localhost/__rpx__/',
        alias: 'api',
        // The checkout identifies which worktree a per-task binding points at.
        cwd: rpxDir,
      }])
      expect(web.relationships?.usedBy).toEqual([])
      expect(web.relationships?.unresolvedDependencies).toEqual([
        { selector: 'host:cache.localhost', alias: 'cache', state: 'missing' },
      ])

      const api = await statusFor('api.localhost')
      expect(api.relationships?.usedBy.map(item => [item.id, item.alias]).sort((left, right) => String(left[0]).localeCompare(String(right[0])))).toEqual([
        ['consumer', 'backend'],
        ['web', 'api'],
      ])

      const records = await Promise.all(['api', 'web', 'consumer'].map(id => readEntry(id, path.join(rpxDir, 'registry.d'))))
      expect(records.every(record => record?.pid === undefined)).toBe(true)
    }
    finally {
      await daemon.stop()
    }
  })

  it('serves the HTML app at the prefix root', async () => {
    await seedSleeping()
    const daemon = await startPlainDaemon()
    try {
      const res = await fetch(`http://127.0.0.1:${daemon.httpPort}/__rpx__/`, {
        headers: { host: 'dashdemo.localhost' },
      })
      expect(res.status).toBe(200)
      expect(res.headers.get('content-type')).toContain('text/html')
      const html = await res.text()
      expect(html).toContain('rpx dashboard')
      expect(html).toContain('id="site-daemon-version"')
      expect(html).toContain(`rpx v${version}`)
    }
    finally {
      await daemon.stop()
    }
  })

  it('rejects action POSTs without the custom header', async () => {
    await seedSleeping()
    const daemon = await startPlainDaemon()
    try {
      const res = await fetch(`http://127.0.0.1:${daemon.httpPort}/__rpx__/action/start`, {
        method: 'POST',
        headers: { host: 'dashdemo.localhost' },
      })
      expect(res.status).toBe(403)
    }
    finally {
      await daemon.stop()
    }
  })

  it('404s status for an unknown host instead of booting anything', async () => {
    await seedSleeping()
    const daemon = await startPlainDaemon()
    try {
      const res = await fetch(`http://127.0.0.1:${daemon.httpPort}/__rpx__/status.json`, {
        headers: { host: 'other.localhost' },
      })
      expect(res.status).toBe(404)
    }
    finally {
      await daemon.stop()
    }
  })

  it('leaves the prefix unhandled when dashboard is disabled', async () => {
    await seedSleeping()
    const daemon = await startPlainDaemon({ dashboard: false })
    try {
      // No dashboard short-circuit: request follows normal proxy/no-route
      // handling, which never answers with the dashboard JSON contract.
      const res = await fetch(`http://127.0.0.1:${daemon.httpPort}/__rpx__/status.json`, {
        headers: { host: 'dashdemo.localhost' },
        redirect: 'manual',
      }).catch(() => null)
      if (res) {
        expect(res.headers.get('content-type') ?? '').not.toContain('application/json')
      }
      expect(await fsp.access(path.join(rpxDir, 'dashboard.json')).then(() => true).catch(() => false)).toBe(false)
    }
    finally {
      await daemon.stop()
    }
  })

  it('starts a managed service through the action endpoint and reports running', async () => {
    const upstreamPort = 18992
    const appDir = path.join(rpxDir, 'app')
    await fsp.mkdir(appDir, { recursive: true })
    const fixture = path.join(appDir, 'server.ts')
    await fsp.writeFile(fixture, `Bun.serve({ hostname: '127.0.0.1', port: ${upstreamPort}, fetch: () => new Response('ok') })`)
    await writeEntry({
      uid: 'c'.repeat(32),
      id: 'dash-action',
      kind: 'managed',
      persistence: 'persistent',
      from: `127.0.0.1:${upstreamPort}`,
      to: 'dashaction.localhost',
      command: [process.execPath, fixture],
      cwd: appDir,
      generation: 1,
      upstreamPort,
      idleTimeoutMs: 0,
      createdAt: new Date().toISOString(),
    }, path.join(rpxDir, 'registry.d'))

    const daemon = await startPlainDaemon({ onDemand: true })
    try {
      const res = await fetch(`http://127.0.0.1:${daemon.httpPort}/__rpx__/action/start`, {
        method: 'POST',
        headers: { host: 'dashaction.localhost', 'X-RPX-Action': '1' },
      })
      expect(res.status).toBe(200)

      let state = ''
      for (let i = 0; i < 100; i++) {
        const status = await fetch(`http://127.0.0.1:${daemon.httpPort}/__rpx__/status.json`, {
          headers: { host: 'dashaction.localhost' },
        }).then(r => r.json() as Promise<{ state: string }>)
        state = status.state
        if (state === 'running')
          break
        await new Promise(r => setTimeout(r, 200))
      }
      expect(state).toBe('running')

      // Traffic proxies to the booted dev server.
      const proxied = await fetch(`http://127.0.0.1:${daemon.httpPort}/`, {
        headers: { host: 'dashaction.localhost' },
      })
      expect(await proxied.text()).toBe('ok')

      const stopped = await fetch(`http://127.0.0.1:${daemon.httpPort}/__rpx__/action/stop`, {
        method: 'POST',
        headers: { host: 'dashaction.localhost', 'X-RPX-Action': '1' },
      })
      expect(stopped.status).toBe(200)
    }
    finally {
      await daemon.stop()
    }
  }, 30_000)

  it('keeps a dashboard pin through a crash and on-demand wake in the same daemon', async () => {
    const webPort = await freePort()
    const auxPort = await freePort()
    const appDir = path.join(rpxDir, 'pinned-app')
    await fsp.mkdir(appDir, { recursive: true })
    const fixture = path.join(appDir, 'server.ts')
    await fsp.writeFile(fixture, `
      const isExit = (req: Request) => new URL(req.url).pathname === '/exit'
      Bun.serve({ hostname: '127.0.0.1', port: ${webPort}, fetch(req) {
        if (isExit(req)) { setTimeout(() => process.exit(0), 5); return new Response('bye') }
        return new Response('<!doctype html><html><body>web app</body></html>', { headers: { 'content-type': 'text/html' } })
      } })
      Bun.serve({ hostname: '127.0.0.1', port: ${auxPort}, fetch(req) {
        if (isExit(req)) { setTimeout(() => process.exit(0), 5); return new Response('bye') }
        return new Response('{"kind":"aux"}', { headers: { 'content-type': 'application/json' } })
      } })
    `)
    const host = 'pinned-action.localhost'
    const uid = 'd'.repeat(32)
    await writeEntry({
      uid,
      id: 'pinned-action',
      kind: 'managed',
      persistence: 'persistent',
      from: `127.0.0.1:${webPort}`,
      to: host,
      command: [process.execPath, fixture],
      cwd: appDir,
      generation: 1,
      idleTimeoutMs: 0,
      createdAt: new Date().toISOString(),
    }, path.join(rpxDir, 'registry.d'))

    const daemon = await startPlainDaemon({
      onDemand: true,
      supervisorOptions: { upstreamSettleMs: 80, upstreamWatchIntervalMs: 120, upstreamUpgradeWindowMs: 500 },
    })
    type Status = { state: string, upstreams?: Array<{ port: number, selected: boolean, pinned: boolean }> }
    const base = `http://127.0.0.1:${daemon.httpPort}/`
    const status = () => fetch(`${base}__rpx__/status.json`, { headers: { host } })
      .then(r => r.json() as Promise<Status>)
    const waitForStatus = async (predicate: (status: Status) => boolean): Promise<Status> => {
      let last: Status = { state: '' }
      for (let i = 0; i < 150; i++) {
        last = await status()
        if (predicate(last))
          return last
        await Bun.sleep(100)
      }
      throw new Error(`status wait timed out: ${JSON.stringify(last)}`)
    }
    try {
      const started = await fetch(`${base}__rpx__/action/start`, {
        method: 'POST',
        headers: { host, 'X-RPX-Action': '1' },
      })
      expect(started.status).toBe(200)
      await waitForStatus(s => s.state === 'running' && (s.upstreams?.length ?? 0) === 2)
      expect((await status()).upstreams?.find(item => item.selected)?.port).toBe(webPort)

      const pinned = await fetch(`${base}__rpx__/action/pin-upstream?port=${auxPort}`, {
        method: 'POST',
        headers: { host, 'X-RPX-Action': '1' },
      })
      expect(pinned.status).toBe(200)
      const afterPin = await waitForStatus(s => s.upstreams?.some(item => item.selected && item.port === auxPort) ?? false)
      expect(afterPin.upstreams?.find(item => item.port === auxPort)?.pinned).toBe(true)
      expect(await fetch(base, { headers: { host } }).then(r => r.text())).toContain('"kind":"aux"')

      // Crash the child; the daemon's live entry must still carry the pin for the
      // next on-demand wake.
      await fetch(`${base}exit`, { headers: { host } }).then(r => r.text())
      await waitForStatus(s => s.state !== 'running')
      await fetch(base, { headers: { host } }).then(r => r.text())
      const woken = await waitForStatus(s => s.state === 'running'
        && (s.upstreams?.length ?? 0) === 2
        && (s.upstreams?.some(item => item.selected && item.port === auxPort) ?? false))
      expect(woken.upstreams?.find(item => item.port === auxPort)?.pinned).toBe(true)
      expect(await fetch(base, { headers: { host } }).then(r => r.text())).toContain('"kind":"aux"')
    }
    finally {
      await daemon.stop()
    }
  }, 40_000)

  it('serves the dashboard boot panel while a discovered site boots, with working status/log and non-HTML splash', async () => {
    const projectRoot = path.join(rpxDir, 'projects')
    const projectDir = path.join(projectRoot, 'booting')
    await fsp.mkdir(projectDir, { recursive: true })
    await fsp.writeFile(path.join(projectDir, 'package.json'), JSON.stringify({ scripts: { dev: 'serve' } }))
    await fsp.writeFile(path.join(rpxDir, 'config.json'), JSON.stringify({
      daemon: { onDemand: { roots: [projectRoot], tlds: ['localhost'] } },
    }))
    // Bind the "dev server" to a fixed free port; the injected pickPort hands
    // that port to rpx, so once the gate opens traffic proxies to this server.
    const upstreamPort = await freePort()
    const upstream = Bun.serve({ hostname: '127.0.0.1', port: upstreamPort, fetch: () => new Response('booted-app') })
    let gateOpen = false
    let exit!: (code: number) => void
    const exited = new Promise<number>(resolve => { exit = resolve })
    const daemon = await startPlainDaemon({
      onDemand: true,
      supervisorOptions: {
        launcher: () => ({ pid: process.pid, exited, stop: () => exit(0) }),
        pickPort: async () => upstreamPort,
        probePort: async () => gateOpen,
      },
    })
    try {
      const base = `http://127.0.0.1:${daemon.httpPort}/`
      const host = 'booting.localhost'

      // Browser navigation: boot panel (200, dashboard HTML), not the 503 splash.
      const panel = await fetch(base, { headers: { host, Accept: 'text/html,application/xhtml+xml' } })
      expect(panel.status).toBe(200)
      const panelHtml = await panel.text()
      expect(panelHtml).toContain('id="boot-banner"')
      expect(panelHtml).toContain('"boot":true')
      // Starting banner title is filled client-side from the bootstrap DTO.
      expect(panelHtml).toContain('boot-banner starting')
      expect(panelHtml).toContain('"host":"booting.localhost"')
      expect(panelHtml).toContain(`"daemonVersion":"${version}"`)
      expect(panelHtml).toContain('Starting…')

      // The panel's own data endpoints resolve the booting site even though it
      // has no registry entry yet (supervisor fallback).
      const status = await fetch(`http://127.0.0.1:${daemon.httpPort}/__rpx__/status.json`, { headers: { host } })
      expect(status.status).toBe(200)
      const dto = await status.json() as { state: string, host: string, capabilities: { canTailLogs: boolean } }
      expect(dto.host).toBe(host)
      expect(dto.state).toBe('starting')
      expect(dto.capabilities.canTailLogs).toBe(true)

      // Log SSE is available during the boot. Abort immediately: only the
      // handshake is asserted, and an open event stream would hold the daemon
      // connection until Bun's idle timeout.
      const logAbort = new AbortController()
      const logStream = await fetch(`http://127.0.0.1:${daemon.httpPort}/__rpx__/log`, { headers: { host }, signal: logAbort.signal })
      expect(logStream.status).toBe(200)
      expect(logStream.headers.get('content-type')).toContain('text/event-stream')
      logAbort.abort()

      // Non-HTML requests (fetch/XHR, the app's API calls) keep the 503 splash.
      const xhr = await fetch(base, { headers: { host, Accept: 'application/json' } })
      expect(xhr.status).toBe(503)
      expect(xhr.headers.get('retry-after')).toBe('2')

      // Open the gate: the site becomes ready and normal traffic proxies.
      gateOpen = true
      let proxied: Response | null = null
      for (let i = 0; i < 100; i++) {
        proxied = await fetch(base, { headers: { host, Accept: 'text/html' } })
        if (proxied.status === 200 && (await proxied.text()) === 'booted-app')
          break
        proxied = null
        await new Promise(r => setTimeout(r, 100))
      }
      expect(proxied).not.toBeNull()
    }
    finally {
      await daemon.stop()
      upstream.stop(true)
    }
  }, 30_000)

  it('holds an API request pending and proxies its original body once ready', async () => {
    let gateOpen = false
    let upstreamCalls = 0
    const upstream = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: async request => {
        upstreamCalls++
        return new Response(`${request.method} ${new URL(request.url).pathname} ${await request.text()}`)
      },
    })
    await createPersistentService({
      uid: 'f'.repeat(32),
      kind: 'managed',
      persistence: 'persistent',
      id: 'api',
      to: 'api.localhost',
      cwd: rpxDir,
      command: ['bun', 'dev'],
      serviceType: 'api',
      upstreamPort: upstream.port,
      generation: 1,
      createdAt: new Date().toISOString(),
    }, { dir: path.join(rpxDir, 'registry.d') })
    let exit!: (code: number) => void
    const exited = new Promise<number>(resolve => { exit = resolve })
    const daemon = await startPlainDaemon({
      onDemand: true,
      supervisorOptions: {
        launcher: () => ({ pid: process.pid, exited, stop: () => exit(0) }),
        pickPort: async () => upstream.port,
        probePort: async () => gateOpen,
      },
    })
    try {
      let settled = false
      const pending = fetch(`http://127.0.0.1:${daemon.httpPort}/health`, {
        method: 'POST',
        body: 'payload',
        headers: { host: 'api.localhost', 'content-type': 'text/plain' },
      }).finally(() => {
        settled = true
      })
      await Bun.sleep(20)
      expect(settled).toBe(false)
      expect(upstreamCalls).toBe(0)

      gateOpen = true
      const response = await pending
      expect(response.status).toBe(200)
      expect(await response.text()).toBe('POST /health payload')
      expect(upstreamCalls).toBe(1)
    }
    finally {
      await daemon.stop()
      upstream.stop(true)
    }
  }, 30_000)

  it('does not hold an API WebSocket upgrade pending during startup', async () => {
    await createPersistentService({
      uid: '3'.repeat(32),
      kind: 'managed',
      persistence: 'persistent',
      id: 'api-websocket',
      to: 'api-websocket.localhost',
      cwd: rpxDir,
      command: ['bun', 'dev'],
      serviceType: 'api',
      generation: 1,
      createdAt: new Date().toISOString(),
    }, { dir: path.join(rpxDir, 'registry.d') })
    let exit!: (code: number) => void
    const exited = new Promise<number>(resolve => { exit = resolve })
    const daemon = await startPlainDaemon({
      onDemand: true,
      supervisorOptions: {
        launcher: () => ({ pid: process.pid, exited, stop: () => exit(0) }),
        pickPort: async () => await freePort(),
        probePort: async () => false,
      },
    })
    try {
      const response = await fetch(`http://127.0.0.1:${daemon.httpPort}/socket`, {
        headers: { host: 'api-websocket.localhost', Upgrade: 'websocket' },
      })
      expect(response.status).toBe(503)
      expect(await response.text()).not.toContain('rpx dashboard')
    }
    finally {
      await daemon.stop()
    }
  })

  it('returns startup failure JSON with a full Dashboard URL for API traffic', async () => {
    await createPersistentService({
      uid: '1'.repeat(32),
      kind: 'managed',
      persistence: 'persistent',
      id: 'api-fail',
      to: 'api-fail.localhost',
      cwd: rpxDir,
      command: ['bun', 'dev'],
      serviceType: 'api',
      generation: 1,
      createdAt: new Date().toISOString(),
    }, { dir: path.join(rpxDir, 'registry.d') })
    const daemon = await startPlainDaemon({
      onDemand: true,
      supervisorOptions: {
        launcher: () => { throw new Error('fixture spawn failure') },
      },
    })
    try {
      const response = await fetch(`http://127.0.0.1:${daemon.httpPort}/health`, {
        headers: { host: 'api-fail.localhost' },
      })
      const payload = await response.json() as { error: string, message: string, dashboardUrl?: string }
      expect(response.status).toBe(502)
      expect(response.headers.get('content-type')).toContain('application/json')
      expect(response.headers.get('cache-control')).toBe('no-store')
      expect(payload.error).toBe('service_startup_failed')
      expect(payload.message).toContain('fixture spawn failure')
      expect(payload.dashboardUrl).toBe(`http://api-fail.localhost/__rpx__/`)
      expect(payload.message).toContain(payload.dashboardUrl!)
    }
    finally {
      await daemon.stop()
    }
  })

  it('omits Dashboard information from API startup failures when Dashboard is disabled', async () => {
    await createPersistentService({
      uid: '2'.repeat(32),
      kind: 'managed',
      persistence: 'persistent',
      id: 'api-no-dashboard',
      to: 'api-no-dashboard.localhost',
      cwd: rpxDir,
      command: ['bun', 'dev'],
      serviceType: 'api',
      generation: 1,
      createdAt: new Date().toISOString(),
    }, { dir: path.join(rpxDir, 'registry.d') })
    const daemon = await startPlainDaemon({
      dashboard: false,
      onDemand: true,
      supervisorOptions: {
        launcher: () => { throw new Error('dashboard disabled spawn failure') },
      },
    })
    try {
      const response = await fetch(`http://127.0.0.1:${daemon.httpPort}/health`, {
        headers: { host: 'api-no-dashboard.localhost' },
      })
      const payload = await response.json() as { error: string, message: string, dashboardUrl?: string }
      expect(response.status).toBe(502)
      expect(payload.error).toBe('service_startup_failed')
      expect(payload.dashboardUrl).toBeUndefined()
      expect(payload.message).not.toContain('__rpx__')
    }
    finally {
      await daemon.stop()
    }
  })
})

describe('daemon management console publication', () => {
  it('writes dashboard.json on start and removes it on stop', async () => {
    await seedSleeping()
    const port = await freePort()
    const daemon = await startPlainDaemon({
      dashboard: {
        ...defaultDashboardOptions(),
        management: { enabled: true, host: '127.0.0.1', port },
      },
    })
    try {
      const file = path.join(rpxDir, 'dashboard.json')
      let publication: { management?: { urls?: string[]; port?: number } } | null = null
      for (let i = 0; i < 50; i++) {
        publication = await fsp.readFile(file, 'utf8').then(JSON.parse).catch(() => null)
        if (publication)
          break
        await new Promise(r => setTimeout(r, 50))
      }
      expect(publication).not.toBeNull()
      expect(publication!.management!.port).toBe(port)
      expect(publication!.management!.urls!.some(u => u.includes('localhost'))).toBe(true)

      // A loopback-bound console needs no certificate, so it speaks plain HTTP.
      const statusRes = await fetch(`http://localhost:${port}/status.json`)
      expect(statusRes.status).toBe(200)
      const body = await statusRes.json() as { services: Array<{ host: string }> }
      expect(body.services.some((s: { host: string }) => s.host === 'dashdemo.localhost')).toBe(true)

      const ca = await fetch(`http://localhost:${port}/ca.crt`)
      expect(ca.headers.get('content-type')).toBe('application/x-x509-ca-cert')
    }
    finally {
      await daemon.stop()
    }
    expect(await fsp.access(path.join(rpxDir, 'dashboard.json')).then(() => true).catch(() => false)).toBe(false)
  }, 15_000)
})


describe('daemon unified Root CA', () => {
  it('signs dedicated and Dashboard leaves from the canonical daemon Root CA', async () => {
    const registryDir = path.join(rpxDir, 'registry.d')
    const upstream = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('dedicated') })
    const dedicatedPort = await freePort()
    const dashboardPort = await freePort()
    await createPersistentService({
      uid: 'f'.repeat(32),
      kind: 'static',
      persistence: 'persistent',
      from: '127.0.0.1:' + upstream.port,
      listen: { protocol: 'https', address: '127.0.0.1', port: dedicatedPort },
      generation: 1,
      createdAt: new Date().toISOString(),
    }, { dir: registryDir })
    const daemon = await startPlainDaemon({
      onDemand: true,
      dashboard: {
        ...defaultDashboardOptions(),
        management: { enabled: true, host: '127.0.0.1', port: dashboardPort },
      },
    })
    try {
      // startDashboardConsole() runs detached after the daemon starts, so its
      // leaf (and dashboard.json) may land slightly later on a loaded runner.
      const dashboardCertPath = path.join(rpxDir, 'dashboard-ca', 'rpx-local-host.crt')
      for (let attempt = 0; attempt < 100; attempt++) {
        if (await fsp.access(dashboardCertPath).then(() => true).catch(() => false))
          break
        await new Promise(resolve => setTimeout(resolve, 50))
      }
      const canonicalPath = path.join(rpxDir, 'ca', 'rpx-root-ca.crt')
      const canonical = await fsp.readFile(canonicalPath, 'utf8')
      const ca = new X509Certificate(canonical)
      const dedicated = new X509Certificate(await fsp.readFile(path.join(rpxDir, 'dedicated-ca', 'rpx-local-host.crt'), 'utf8'))
      const dashboard = new X509Certificate(await fsp.readFile(path.join(rpxDir, 'dashboard-ca', 'rpx-local-host.crt'), 'utf8'))

      expect(dedicated.verify(ca.publicKey)).toBe(true)
      expect(dashboard.verify(ca.publicKey)).toBe(true)
      expect(dedicated.subjectAltName).toContain('DNS:rpx.localhost')
      // The listener answers on loopback too, and an IP-literal URL sends no
      // SNI, so the leaf has to name both `localhost` and the loopback address.
      expect(dedicated.subjectAltName).toContain('DNS:localhost')
      expect(dedicated.subjectAltName).toContain('IP Address:127.0.0.1')
      expect(dashboard.subjectAltName).toContain('DNS:rpx-dashboard.localhost')
      const downloaded = await fetch('http://localhost:' + dashboardPort + '/ca.crt')
      expect(await downloaded.text()).toBe(canonical)
    } finally {
      await daemon.stop()
      upstream.stop(true)
    }
  }, 15_000)
})

describe('createWorkerDashboardGuard', () => {
  it('returns 503 for the prefix, null otherwise, and includes console urls', async () => {
    await fsp.writeFile(path.join(rpxDir, 'dashboard.json'), JSON.stringify({
      management: { urls: ['https://192.168.1.20:7777'] },
    }))
    const guard = await createWorkerDashboardGuard(rpxDir)
    const guarded = await guard(new Request('https://dashdemo.localhost/__rpx__/status.json'))
    expect(guarded?.status).toBe(503)
    expect(await guarded?.text()).toContain('192.168.1.20:7777')
    expect(await guard(new Request('https://dashdemo.localhost/app.js'))).toBeNull()
  })

  it('returns null for everything when dashboard disabled', async () => {
    await fsp.writeFile(path.join(rpxDir, 'config.json'), JSON.stringify({ dashboard: false }))
    const guard = await createWorkerDashboardGuard(rpxDir)
    expect(await guard(new Request('https://x.localhost/__rpx__/'))).toBeNull()
  })
})

describe('daemon Dashboard browser subresource guard', () => {
  it('absorbs the browser favicon fallback after a sleeping site Dashboard without waking it', async () => {
    await seedSleeping()
    const daemon = await startPlainDaemon()
    try {
      const base = `http://127.0.0.1:${daemon.httpPort}`
      const host = 'dashdemo.localhost'
      const dashboard = await fetch(`${base}/__rpx__/`, { headers: { host, Accept: 'text/html' } })
      expect(dashboard.status).toBe(200)

      const favicon = await fetch(`${base}/favicon.ico`, {
        headers: { host, referer: `http://${host}/__rpx__/`, 'sec-fetch-dest': 'image' },
      })
      expect(favicon.status).toBe(204)
      const record = await readEntry('a'.repeat(32), path.join(rpxDir, 'registry.d'))
      expect(record?.pid).toBeUndefined()
    }
    finally {
      await daemon.stop()
    }
  })
})
