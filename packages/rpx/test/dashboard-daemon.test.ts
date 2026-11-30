import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import * as fsp from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import * as process from 'node:process'
import { createWorkerDashboardGuard, runDaemon } from '../src/daemon'
import type { DaemonHandle } from '../src/daemon'
import { defaultDashboardOptions } from '../src/dashboard-config'
import { readDaemonState, waitForControlResult, writeControlRequest } from '../src/daemon-control'
import { createPersistentService, readEntry, writeEntry } from '../src/registry'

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
          dependencies: Array<{ uid: string, id?: string, host: string, state: string, alias?: string, siteUrl?: string, dashboardUrl?: string }>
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
      expect(await res.text()).toContain('rpx dashboard')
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
      expect(publication!.management!.urls!.some(u => u.includes('127.0.0.1'))).toBe(true)

      const statusRes = await fetch(`https://127.0.0.1:${port}/status.json`)
      expect(statusRes.status).toBe(200)
      const body = await statusRes.json() as { services: Array<{ host: string }> }
      expect(body.services.some((s: { host: string }) => s.host === 'dashdemo.localhost')).toBe(true)

      const ca = await fetch(`https://127.0.0.1:${port}/ca.crt`)
      expect(ca.headers.get('content-type')).toBe('application/x-x509-ca-cert')
    }
    finally {
      await daemon.stop()
    }
    expect(await fsp.access(path.join(rpxDir, 'dashboard.json')).then(() => true).catch(() => false)).toBe(false)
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
