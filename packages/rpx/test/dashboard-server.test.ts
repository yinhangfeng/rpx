import { afterEach, describe, expect, it } from 'bun:test'

// The management listener presents a freshly minted local-CA leaf.
process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0'
import * as fsp from 'node:fs/promises'
import { join } from 'node:path'
import { defaultDashboardOptions } from '../src/dashboard-config'
import { selectLanIPv4 } from '../src/dedicated-listeners'
import { ensureLocalCa } from '../src/local-ca'
import type { GlobalStatusDto, SiteStatusDto } from '../src/dashboard-status'
import { ProcessResourceError } from '../src/process-resources'
import {
  ACTION_HEADER,
  createDashboardSiteMiddleware,
  createLogStreamResponse,
  isConsoleHostname,
  startManagementListener,
} from '../src/dashboard-server'

const uid = 'a'.repeat(32)
const site: SiteStatusDto = {
  uid,
  host: 'demo.localhost',
  kind: 'managed',
  persistence: 'persistent',
  state: 'sleeping',
  pid: null,
  activity: { activeHttp: 0, activeWebSockets: 0, lastAccess: 0 },
  capabilities: { canStart: true, canRestart: false, canStop: false, canTailLogs: true },
}
const staticSite: SiteStatusDto = { ...site, uid: 'b'.repeat(32), host: 'static.localhost', kind: 'static', state: 'active', capabilities: { canStart: false, canRestart: false, canStop: false, canTailLogs: false } }
const resource = { rootPid: 123, cpuPercent: 38.4, rssBytes: 4096, processCount: 3, sampledAt: 1000, sampleWindowMs: 500 }

let tempDirs: string[] = []
async function tempDir(): Promise<string> {
  const dir = join(import.meta.dir, `tmp-dashboard-server-${Date.now()}-${Math.random().toString(36).slice(2)}`)
  await fsp.mkdir(dir, { recursive: true })
  tempDirs.push(dir)
  return dir
}
afterEach(async () => {
  await Promise.all(tempDirs.map(dir => fsp.rm(dir, { recursive: true, force: true }).catch(() => {})))
  tempDirs = []
})

function req(method: string, url: string, init: RequestInit = {}): Request {
  return new Request(url, { method, ...init })
}

describe('dashboard dependency editing', () => {
  const config = defaultDashboardOptions()

  it('requires the action header and forwards alias + selector', async () => {
    const calls: Array<{ uid: string, alias?: string, selector?: string }> = []
    const mw = createDashboardSiteMiddleware({
      config,
      mode: 'daemon',
      resolveSite: () => site,
      setDependency: async (target, input) => {
        calls.push({ uid: target, ...input })
        return { ok: true }
      },
    })

    const missingHeader = await mw(req('POST', 'https://demo.localhost/__rpx__/deps', {
      body: JSON.stringify({ alias: 'ibn', selector: 'cwd:/work/api#api' }),
    }))
    expect(missingHeader?.status).toBe(403)

    const ok = await mw(req('POST', 'https://demo.localhost/__rpx__/deps', {
      headers: { [ACTION_HEADER]: '1', 'content-type': 'application/json' },
      body: JSON.stringify({ alias: 'ibn', selector: 'cwd:/work/api#api' }),
    }))
    expect(ok?.status).toBe(200)
    expect(calls).toEqual([{ uid, alias: 'ibn', selector: 'cwd:/work/api#api' }])
  })

  it('reports the handler error status and refuses non-daemon modes', async () => {
    const failing = createDashboardSiteMiddleware({
      config,
      mode: 'daemon',
      resolveSite: () => site,
      setDependency: async () => ({ status: 400, error: 'invalid dependency alias' }),
    })
    const result = await failing(req('POST', 'https://demo.localhost/__rpx__/deps', {
      headers: { [ACTION_HEADER]: '1', 'content-type': 'application/json' },
      body: JSON.stringify({ alias: '', selector: '' }),
    }))
    expect(result?.status).toBe(400)
    expect(await result?.text()).toContain('invalid dependency alias')

    const library = createDashboardSiteMiddleware({ config, mode: 'single', resolveSite: () => site })
    const refused = await library(req('POST', 'https://demo.localhost/__rpx__/deps', {
      headers: { [ACTION_HEADER]: '1' },
      body: '{}',
    }))
    expect(refused?.status).toBe(405)
  })
})

describe('isConsoleHostname', () => {
  it('accepts loopback and wildcard spellings a local browser can send', () => {
    for (const host of ['localhost', 'LOCALHOST', 'localhost.', 'app.localhost', '127.0.0.1', '127.0.0.2', '::1', '[::1]', '0.0.0.0', '[::]'])
      expect(isConsoleHostname(host)).toBe(true)
  })

  it('refuses a foreign name, which is what DNS rebinding would use', () => {
    for (const host of ['evil.example', 'rpx.example.com', '', 'attacker.localhost.evil.example'])
      expect(isConsoleHostname(host)).toBe(false)
  })
})

describe('createDashboardSiteMiddleware', () => {
  const config = defaultDashboardOptions()

  it('returns null for non-prefix paths (normal proxying continues)', async () => {
    const mw = createDashboardSiteMiddleware({
      config, mode: 'daemon',
      resolveSite: () => site,
    })
    expect(await mw(req('GET', 'https://demo.localhost/app.js'))).toBeNull()
    expect(await mw(req('GET', 'https://demo.localhost/__rpx_other/x'))).toBeNull()
  })

  it('refuses a foreign Host on the reserved prefix and never touches the proxy path', async () => {
    const mw = createDashboardSiteMiddleware({
      config, mode: 'daemon',
      resolveSite: () => site,
      allowHost: isConsoleHostname,
    })
    expect((await mw(req('GET', 'https://evil.example/__rpx__/')))?.status).toBe(403)
    expect((await mw(req('GET', 'https://evil.example/__rpx__/status.json')))?.status).toBe(403)
    // Proxied requests are the app's business, not the panel's.
    expect(await mw(req('GET', 'https://evil.example/app.js'))).toBeNull()
    expect((await mw(req('GET', 'http://localhost:8200/__rpx__/')))?.status).toBe(200)
  })

  it('serves the HTML app at the prefix root without waking anything', async () => {
    let resolvedHost = ''
    const mw = createDashboardSiteMiddleware({
      config, mode: 'daemon',
      resolveSite: (host) => { resolvedHost = host; return site },
    })
    const res = await mw(req('GET', 'https://demo.localhost/__rpx__/'))
    expect(res?.status).toBe(200)
    expect(res?.headers.get('content-type')).toContain('text/html')
    expect(resolvedHost).toBe('demo.localhost')
  })

  it('adds the current management URL to site dashboard bootstrap data', async () => {
    let managementUrl = 'https://127.0.0.1:7777/'
    const mw = createDashboardSiteMiddleware({
      config,
      mode: 'daemon',
      resolveSite: () => site,
      managementUrl: () => managementUrl,
    })

    const first = await (await mw(req('GET', 'https://demo.localhost/__rpx__/')))!.text()
    expect(first).toContain('\"managementUrl\":\"https://127.0.0.1:7777/\"')

    managementUrl = 'https://127.0.0.1:7778/'
    const second = await (await mw(req('GET', 'https://demo.localhost/__rpx__/')))!.text()
    expect(second).toContain('\"managementUrl\":\"https://127.0.0.1:7778/\"')
  })

  it('serves status.json for the requested host and 404 for unknown hosts', async () => {
    const mw = createDashboardSiteMiddleware({
      config, mode: 'daemon',
      resolveSite: host => host === 'demo.localhost' ? site : null,
    })
    const ok = await mw(req('GET', 'https://demo.localhost/__rpx__/status.json'))
    expect(ok?.status).toBe(200)
    expect(await ok?.json()).toMatchObject({ host: 'demo.localhost' })
    const missing = await mw(req('GET', 'https://other.localhost/__rpx__/status.json'))
    expect(missing?.status).toBe(404)
  })

  it('serves on-demand resources for the resolved service', async () => {
    const requested: string[] = []
    const mw = createDashboardSiteMiddleware({
      config,
      mode: 'daemon',
      resolveSite: host => host === 'demo.localhost' ? { ...site, pid: 123, state: 'running' } : null,
      resources: async (requestedUid) => { requested.push(requestedUid); return resource },
    })

    const ok = await mw(req('GET', 'https://demo.localhost/__rpx__/resources.json'))
    expect(ok?.status).toBe(200)
    expect(ok?.headers.get('cache-control')).toBe('no-store')
    expect(await ok?.json()).toEqual(resource)
    expect(requested).toEqual([uid])
    expect((await mw(req('GET', 'https://other.localhost/__rpx__/resources.json')))?.status).toBe(404)
  })

  it('maps resource availability errors without affecting status routes', async () => {
    const mw = createDashboardSiteMiddleware({
      config,
      mode: 'daemon',
      resolveSite: () => site,
      resources: async () => { throw new ProcessResourceError('target-unavailable', 'service has no live process') },
    })

    const unavailable = await mw(req('GET', 'https://demo.localhost/__rpx__/resources.json'))
    expect(unavailable?.status).toBe(409)
    expect(await unavailable?.json()).toEqual({ code: 'target-unavailable', error: 'service has no live process' })
    expect((await mw(req('GET', 'https://demo.localhost/__rpx__/status.json')))?.status).toBe(200)
  })

  it.each([
    ['unsupported-platform', 501],
    ['sample-failed', 500],
  ] as const)('maps %s resource errors to HTTP %d', async (code, expectedStatus) => {
    const mw = createDashboardSiteMiddleware({
      config,
      mode: 'daemon',
      resolveSite: () => site,
      resources: async () => { throw new ProcessResourceError(code, code) },
    })
    expect((await mw(req('GET', 'https://demo.localhost/__rpx__/resources.json')))?.status).toBe(expectedStatus)
  })

  it('rejects invalid resource DTOs and hides resources in single-proxy mode', async () => {
    const invalid = createDashboardSiteMiddleware({
      config,
      mode: 'daemon',
      resolveSite: () => site,
      resources: async () => ({ ...resource, cpuPercent: Number.NaN }),
    })
    expect((await invalid(req('GET', 'https://demo.localhost/__rpx__/resources.json')))?.status).toBe(500)

    const single = createDashboardSiteMiddleware({ config, mode: 'single', resolveSite: () => site })
    expect((await single(req('GET', 'https://demo.localhost/__rpx__/resources.json')))?.status).toBe(404)
  })

  it('rejects action requests without the custom header (CSRF barrier)', async () => {
    const action = async () => ({ ok: true as const })
    const mw = createDashboardSiteMiddleware({ config, mode: 'daemon', resolveSite: () => site, action })
    const res = await mw(req('POST', 'https://demo.localhost/__rpx__/action/start'))
    expect(res?.status).toBe(403)
  })

  it('rejects non-POST action requests and unknown verbs', async () => {
    const mw = createDashboardSiteMiddleware({
      config, mode: 'daemon', resolveSite: () => site,
      action: async () => ({ ok: true }),
    })
    expect((await mw(req('GET', 'https://demo.localhost/__rpx__/action/start', { headers: { [ACTION_HEADER]: '1' } })))?.status).toBe(405)
    expect((await mw(req('POST', 'https://demo.localhost/__rpx__/action/detonate', { headers: { [ACTION_HEADER]: '1' } })))?.status).toBe(404)
  })

  it('runs a valid action and maps failure statuses', async () => {
    const calls: Array<[string, string]> = []
    const mw = createDashboardSiteMiddleware({
      config, mode: 'daemon', resolveSite: () => site,
      action: async (u, verb) => { calls.push([u, verb]); return verb === 'restart' ? { status: 409, error: 'operation in progress' } : { ok: true } },
    })
    const ok = await mw(req('POST', 'https://demo.localhost/__rpx__/action/start', { headers: { [ACTION_HEADER]: '1' } }))
    expect(ok?.status).toBe(200)
    expect(calls).toEqual([[uid, 'start']])
    const conflict = await mw(req('POST', 'https://demo.localhost/__rpx__/action/restart', { headers: { [ACTION_HEADER]: '1' } }))
    expect(conflict?.status).toBe(409)
  })

  it('passes the selected port to the pin-upstream action and rejects bad ports', async () => {
    const calls: Array<[string, string, number | null | undefined]> = []
    const mw = createDashboardSiteMiddleware({
      config, mode: 'daemon', resolveSite: () => site,
      action: async (u, verb, port) => { calls.push([u, verb, port]); return { ok: true } },
    })
    const header = { [ACTION_HEADER]: '1' }
    expect((await mw(req('POST', 'https://demo.localhost/__rpx__/action/pin-upstream?port=8000', { headers: header })))?.status).toBe(200)
    expect((await mw(req('POST', 'https://demo.localhost/__rpx__/action/pin-upstream?port=auto', { headers: header })))?.status).toBe(200)
    expect((await mw(req('POST', 'https://demo.localhost/__rpx__/action/pin-upstream?port=nope', { headers: header })))?.status).toBe(400)
    expect(calls).toEqual([[uid, 'pin-upstream', 8000], [uid, 'pin-upstream', null]])
  })

  it('refuses logs and actions in single-proxy mode', async () => {
    const mw = createDashboardSiteMiddleware({ config, mode: 'single', resolveSite: () => site })
    expect((await mw(req('GET', 'https://demo.localhost/__rpx__/log')))?.status).toBe(404)
    expect((await mw(req('POST', 'https://demo.localhost/__rpx__/action/start', { headers: { [ACTION_HEADER]: '1' } })))?.status).toBe(405)
    // read-only inspection still works
    expect((await mw(req('GET', 'https://demo.localhost/__rpx__/status.json')))?.status).toBe(200)
  })

  it('404s log requests for sites without logs', async () => {
    const mw = createDashboardSiteMiddleware({
      config, mode: 'daemon', resolveSite: () => staticSite, logPathFor: () => undefined,
    })
    expect((await mw(req('GET', 'https://static.localhost/__rpx__/log')))?.status).toBe(404)
  })

  it('404s unknown sub-paths instead of forwarding them', async () => {
    const mw = createDashboardSiteMiddleware({ config, mode: 'daemon', resolveSite: () => site })
    expect((await mw(req('GET', 'https://demo.localhost/__rpx__/nope')))?.status).toBe(404)
  })
})

describe('createLogStreamResponse', () => {
  it('returns SSE headers and an initial comment frame', async () => {
    const dir = await tempDir()
    const file = join(dir, 'site.log')
    await fsp.writeFile(file, 'boot line\n')
    const res = createLogStreamResponse({ logPath: file, tailLines: 10, signal: null })
    expect(res.headers.get('content-type')).toContain('text/event-stream')
    expect(res.headers.get('cache-control')).toBe('no-store')
    const reader = res.body!.getReader()
    const first = await reader.read()
    expect(new TextDecoder().decode(first.value)).toContain(': connected')
    await reader.cancel()
  })

  it('emits the tail as default message events so EventSource.onmessage fires', async () => {
    const dir = await tempDir()
    const file = join(dir, 'site.log')
    await fsp.writeFile(file, 'boot line\n')
    const res = createLogStreamResponse({ logPath: file, tailLines: 10, signal: null })
    const reader = res.body!.getReader()
    let frame = ''
    // Read frames until the tail line shows up (poll starts immediately, but
    // scheduling across the microtask boundary may need a couple of reads).
    for (let attempt = 0; attempt < 10 && !frame.includes('boot line'); attempt++) {
      const { value, done } = await reader.read()
      if (done)
        break
      frame += new TextDecoder().decode(value)
    }
    await reader.cancel()
    expect(frame).toContain('data: boot line')
    // Named events (e.g. `event: data`) are dispatched only to a matching
    // addEventListener and never reach onmessage, which the dashboard uses.
    expect(frame).not.toContain('event:')
  })
})

describe('startManagementListener', () => {
  function globalStatus(urls: string[] = []): GlobalStatusDto {
    return {
      daemon: { instanceId: 'i', version: '0', pid: 1, hostname: 'h', uptimeMs: 0, rpxDir: '/tmp/x' },
      services: [site, staticSite],
      listeners: [],
      sharedPorts: [443],
      dashboard: { sitePath: '/__rpx__', management: { urls }, ca: { url: '/ca.crt' }, tailLines: 200 },
    }
  }

  // A wildcard bind owns the loopback address too, so the plain-HTTP alias only
  // exists when the console binds one concrete (non-loopback) address.
  const lanAddress = (() => {
    try {
      return selectLanIPv4()
    }
    catch {
      return undefined
    }
  })()
  it.skipIf(lanAddress === undefined)('serves the console over plain HTTP on loopback next to the TLS listener', async () => {
    const dir = await tempDir()
    const caMaterial = await ensureLocalCa({ dir: join(dir, 'ca'), hosts: ['localhost'], ips: ['127.0.0.1'] })
    const probe = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('x') })
    const port = probe.port!
    probe.stop(true)
    const handle = await startManagementListener({
      config: { ...defaultDashboardOptions(), management: { enabled: true, host: lanAddress!, port } },
      tls: { cert: caMaterial.cert, key: caMaterial.key },
      globalStatus: async () => globalStatus([]),
      siteStatus: async () => null,
      globalResources: async () => resource,
      siteResources: async () => resource,
      logPathFor: () => undefined,
      action: async () => ({ ok: true }),
      caCertPem: '-----BEGIN CERTIFICATE-----\nFAKE\n-----END CERTIFICATE-----\n',
    })
    try {
      const local = `http://localhost:${handle.actualPort}`
      // The LAN address keeps TLS; loopback is a secure context without it, so a
      // browser on this machine needs no dev CA.
      expect(handle.urls).toContain(local)
      expect(handle.urls.some(url => url.startsWith('https://'))).toBe(true)
      const status = await fetch(`${local}/status.json`)
      expect(status.status).toBe(200)
      expect((await status.json() as { services: unknown[] }).services).toHaveLength(2)
      // A page on another origin whose name resolves here must not read the console.
      const rebound = await fetch(`${local}/status.json`, { headers: { host: 'evil.example:7777' } })
      expect(rebound.status).toBe(403)
      expect(await rebound.text()).toBe('Forbidden host')
    }
    finally {
      handle.stop()
    }
  })

  it('serves global status, per-site routes, CA and trust pages; falls forward on busy port', async () => {
    const dir = await tempDir()
    // Occupy the preferred port to exercise fallback.
    const blocker = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('blocked') })
    const blockedPort = blocker.port!
    const caMaterial = await ensureLocalCa({ dir: join(dir, 'ca'), hosts: ['localhost'], ips: ['127.0.0.1'] })
    const handle = await startManagementListener({
      config: { ...defaultDashboardOptions(), management: { enabled: true, host: '127.0.0.1', port: blockedPort } },
      tls: { cert: caMaterial.cert, key: caMaterial.key },
      globalStatus: async () => globalStatus([`https://127.0.0.1:${blockedPort + 1}`]),
      siteStatus: async u => u === uid ? site : null,
      globalResources: async () => resource,
      siteResources: async u => u === uid ? resource : Promise.reject(new ProcessResourceError('target-unavailable', 'unknown service')),
      logPathFor: () => join(dir, 'missing.log'),
      action: async (_u, verb) => verb === 'stop' ? { status: 400, error: 'static service has no managed process' } : { ok: true },
      caCertPem: '-----BEGIN CERTIFICATE-----\nFAKE\n-----END CERTIFICATE-----\n',
    })
    expect(handle.actualPort).toBeGreaterThanOrEqual(blockedPort + 1)
    // A loopback-bound console is plain HTTP: no certificate, no dev CA.
    const base = `http://localhost:${handle.actualPort}`
    // Loopback-only listeners must not advertise unreachable LAN addresses.
    expect(handle.urls).toEqual([base])
    const tls: RequestInit = {}

    const root = await fetch(`${base}/`, tls)
    expect(root.status).toBe(200)
    expect(await root.text()).toContain('id="services-table"')

    const status = await fetch(`${base}/status.json`, tls)
    const body = await status.json() as { services: unknown[] }
    expect(body.services).toHaveLength(2)

    const siteRes = await fetch(`${base}/api/sites/${uid}/status.json`, tls)
    expect(siteRes.status).toBe(200)
    expect((await siteRes.json() as { uid: string }).uid).toBe(uid)
    expect((await fetch(`${base}/api/sites/unknown/status.json`, tls)).status).toBe(404)

    const globalResource = await fetch(`${base}/resources.json`, tls)
    expect(await globalResource.json()).toEqual(resource)
    const siteResource = await fetch(`${base}/api/sites/${uid}/resources.json`, tls)
    expect(await siteResource.json()).toEqual(resource)
    expect((await fetch(`${base}/api/sites/unknown/resources.json`, tls)).status).toBe(404)

    const ca = await fetch(`${base}/ca.crt`, tls)
    expect(ca.headers.get('content-type')).toBe('application/x-x509-ca-cert')
    expect(await ca.text()).toContain('BEGIN CERTIFICATE')

    const trust = await fetch(`${base}/trust`, tls)
    expect(trust.status).toBe(200)
    expect(await trust.text()).toContain('/ca.crt')

    const noHeader = await fetch(`${base}/api/sites/${uid}/action/start`, { method: 'POST', ...tls })
    expect(noHeader.status).toBe(403)
    const acted = await fetch(`${base}/api/sites/${uid}/action/start`, { method: 'POST', headers: { 'X-RPX-Action': '1' }, ...tls })
    expect(acted.status).toBe(200)

    const badPin = await fetch(`${base}/api/sites/${uid}/action/pin-upstream?port=nope`, {
      method: 'POST', headers: { 'X-RPX-Action': '1' }, ...tls,
    })
    expect(badPin.status).toBe(400)
    const pin = await fetch(`${base}/api/sites/${uid}/action/pin-upstream?port=8000`, {
      method: 'POST', headers: { 'X-RPX-Action': '1' }, ...tls,
    })
    expect(pin.status).toBe(200)

    expect((await fetch(`${base}/nope`, tls)).status).toBe(404)

    handle.stop()
    blocker.stop(false)
  }, 15000)
})
