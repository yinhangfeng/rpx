import { afterEach, describe, expect, it } from 'bun:test'
import * as fsp from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { defaultDashboardOptions } from '../src/dashboard-config'
import { ProcessResourceError } from '../src/process-resources'
import type { GlobalStatusDto, SiteStatusDto } from '../src/dashboard-status'
import {
  ACTION_HEADER,
  assertDashboardDto,
  createDashboardSiteMiddleware,
  createLogStreamResponse,
  startManagementListener,
} from '../src/dashboard-server'
import { ensureLocalCa } from '../src/local-ca'
import type { SiteStatusDto as SiteStatusDtoType } from '../src/dashboard-status'

const uid = 'a'.repeat(32)
const dirs: string[] = []
afterEach(async () => { await Promise.all(dirs.splice(0).map(dir => fsp.rm(dir, { recursive: true, force: true }))) })
async function tempDir(): Promise<string> {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'rpx-dash-edge-'))
  dirs.push(dir)
  return dir
}
const site: SiteStatusDto = {
  uid, host: 'demo.localhost', kind: 'managed', persistence: 'persistent', state: 'sleeping', pid: null,
  activity: { activeHttp: 0, activeWebSockets: 0, lastAccess: 0 },
  capabilities: { canStart: true, canRestart: false, canStop: false, canTailLogs: true },
}
const noLog: SiteStatusDto = { ...site, capabilities: { ...site.capabilities, canTailLogs: false } }
const req = (method: string, url: string, init: RequestInit = {}): Request => new Request(url, { method, ...init })
const config = defaultDashboardOptions()

describe('fork edge cases: dashboard middleware branches', () => {
  it('returns null for unparseable request URLs', async () => {
    const mw = createDashboardSiteMiddleware({ config, mode: 'daemon', resolveSite: () => site })
    expect(await mw({ url: 'not a url', method: 'GET', headers: new Headers() } as unknown as Request)).toBeNull()
  })

  it('absorbs favicon only with a same-panel referer and ignores malformed referers', async () => {
    const mw = createDashboardSiteMiddleware({ config, mode: 'daemon', resolveSite: () => site })
    const badReferer = await mw(req('GET', 'https://demo.localhost/favicon.ico', { headers: { 'sec-fetch-dest': 'image', referer: 'not a url' } }))
    expect(badReferer).toBeNull()
    const goodReferer = await mw(req('GET', 'https://demo.localhost/favicon.ico', { headers: { 'sec-fetch-dest': 'image', referer: 'https://demo.localhost/__rpx__/x' } }))
    expect(goodReferer?.status).toBe(204)
  })

  it('reports dependency body parsing and missing-handler errors', async () => {
    const calls: unknown[] = []
    const mw = createDashboardSiteMiddleware({
      config, mode: 'daemon', resolveSite: () => site,
      setDependency: async (_uid, input) => { calls.push(input); return { ok: true, changed: true } },
    })
    for (const body of ['{', '', 'null', '[]']) {
      const response = await mw(req('POST', 'https://demo.localhost/__rpx__/deps', { headers: { [ACTION_HEADER]: '1', 'content-type': 'application/json' }, body }))
      expect(response?.status).toBe(200)
      expect(await response?.json()).toEqual({ ok: true, changed: true })
    }
    expect(calls).toEqual([{}, {}, {}, {}])
    const getDeps = await mw(req('GET', 'https://demo.localhost/__rpx__/deps', { headers: { [ACTION_HEADER]: '1' } }))
    expect(getDeps?.status).toBe(405)
    const noHandler = createDashboardSiteMiddleware({ config, mode: 'daemon', resolveSite: () => site })
    const refused = await noHandler(req('POST', 'https://demo.localhost/__rpx__/deps', { headers: { [ACTION_HEADER]: '1' }, body: '{}' }))
    expect(refused?.status).toBe(405)
  })

  it('handles unresolved host routes and resource errors', async () => {
    const mw = createDashboardSiteMiddleware({
      config, mode: 'daemon',
      resolveSite: host => host === 'demo.localhost' ? site : null,
      resources: async () => { throw new Error('boom') },
      logPathFor: () => undefined,
      action: async () => ({ status: 400, error: 'nope' }),
    })
    expect((await mw(req('GET', 'https://unknown.localhost/__rpx__/deps')))?.status).toBe(404)
    expect((await mw(req('GET', 'https://unknown.localhost/__rpx__/log')))?.status).toBe(404)
    expect((await mw(req('POST', 'https://unknown.localhost/__rpx__/action/start', { headers: { [ACTION_HEADER]: '1' } })))?.status).toBe(404)
    const resourceFailure = await mw(req('GET', 'https://demo.localhost/__rpx__/resources.json'))
    expect(resourceFailure?.status).toBe(500)
    expect(await resourceFailure?.json()).toEqual({ code: 'sample-failed', error: 'boom' })

    const badLog = createDashboardSiteMiddleware({ config, mode: 'daemon', resolveSite: () => noLog, logPathFor: () => '/tmp/x' })
    expect((await badLog(req('GET', 'https://demo.localhost/__rpx__/log')))?.status).toBe(404)
    const noPath = createDashboardSiteMiddleware({ config, mode: 'daemon', resolveSite: () => site, logPathFor: () => undefined })
    expect((await noPath(req('GET', 'https://demo.localhost/__rpx__/log')))?.status).toBe(404)

    const processError = createDashboardSiteMiddleware({ config, mode: 'daemon', resolveSite: () => site, resources: async () => { throw new ProcessResourceError('unsupported-platform', 'win') } })
    expect((await processError(req('GET', 'https://demo.localhost/__rpx__/resources.json')))?.status).toBe(501)
    const action = createDashboardSiteMiddleware({
      config, mode: 'daemon', resolveSite: () => site,
      action: async (_uid, verb) => verb === 'stop' ? { status: 400, error: 'nope' } : { ok: true },
    })
    const wrongVerb = await action(req('POST', 'https://demo.localhost/__rpx__/action/bogus', { headers: { [ACTION_HEADER]: '1' } }))
    expect(wrongVerb?.status).toBe(404)
    const wrongMethod = await action(req('GET', 'https://demo.localhost/__rpx__/action/start'))
    expect(wrongMethod?.status).toBe(405)
    const failedAction = await action(req('POST', 'https://demo.localhost/__rpx__/action/stop', { headers: { [ACTION_HEADER]: '1' } }))
    expect(failedAction?.status).toBe(400)
    expect(await failedAction?.text()).toContain('nope')
  })

  it('validates DTO guard helper', () => {
    expect(assertDashboardDto({ ok: 1 }, () => true)).toEqual({ ok: 1 })
    expect(() => assertDashboardDto({}, () => false)).toThrow(/failed validation/)
  })

  it('tolerates unparseable urls when resolving route hosts', async () => {
    const mw = createDashboardSiteMiddleware({ config, mode: 'daemon', resolveSite: host => host === '' ? site : null })
    let reads = 0
    const fake = {
      get url() { reads++; return reads === 1 ? 'https://demo.localhost/__rpx__/' : '::::' },
      method: 'GET',
      headers: new Headers(),
    } as unknown as Request
    const response = await mw(fake)
    expect(response?.status).toBe(200)
  })
})

describe('fork edge cases: management listener branches', () => {
  function globalStatus(urls: string[] = []): GlobalStatusDto {
    return {
      daemon: { instanceId: 'i', version: '0', pid: 1, hostname: 'h', uptimeMs: 0, rpxDir: '/tmp/x' },
      services: [site], listeners: [], sharedPorts: [443],
      dashboard: { sitePath: '/__rpx__', management: { urls }, ca: { url: '/ca.crt' }, tailLines: 200 },
    }
  }
  async function freePort(): Promise<number> {
    const probe = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('x') })
    const port = probe.port!
    probe.stop(true)
    return port
  }

  it('rejects disabled management config', async () => {
    await expect(startManagementListener({
      config: { ...config, management: false }, tls: { cert: 'x', key: 'x' },
      globalStatus: async () => globalStatus(), siteStatus: async () => null,
      globalResources: async () => [][0] as any, siteResources: async () => [][0] as any,
      logPathFor: () => undefined, action: async () => ({ ok: true as const }), caCertPem: 'pem',
    })).rejects.toThrow(/disabled by config/)
  })

  it('serves site log, action and global resource routes including error paths', async () => {
    const dir = await tempDir()
    const logFile = path.join(dir, 'site.log')
    await fsp.writeFile(logFile, 'hello\n')
    const port = await freePort()
    let mode = 'normal'
    const handle = await startManagementListener({
      config: { ...config, management: { enabled: true, host: '127.0.0.1', port } },
      tls: { cert: 'x', key: 'x' },
      globalStatus: async () => globalStatus(),
      siteStatus: async (id) => {
        if (id === 'unknown') return null
        if (id === 'nolog') return noLog
        return mode === 'log' ? { ...site, capabilities: { ...site.capabilities, canTailLogs: true } } : site
      },
      globalResources: async () => { throw new Error('global boom') },
      siteResources: async (id) => { if (id === uid) throw new ProcessResourceError('target-unavailable', 'gone'); throw new Error('site boom') },
      logPathFor: id => id === 'nopath' ? undefined : logFile,
      action: async (_u, verb) => verb === 'stop' ? { status: 400, error: 'cannot stop' } : { ok: true },
      caCertPem: 'pem',
      setDependency: async () => ({ ok: true }),
    })
    try {
      const base = `http://localhost:${handle.actualPort}`
      expect((await fetch(`${base}/resources.json`)).status).toBe(500)
      const targetUnavailable = await fetch(`${base}/api/sites/${uid}/resources.json`)
      expect(targetUnavailable.status).toBe(409)
      const siteBoom = await fetch(`${base}/api/sites/${'b'.repeat(32)}/resources.json`)
      expect(siteBoom.status).toBe(500)
      expect((await fetch(`${base}/api/sites/unknown/log`)).status).toBe(404)
      expect((await fetch(`${base}/api/sites/nolog/log`)).status).toBe(404)
      const logRes = await fetch(`${base}/api/sites/${uid}/log`)
      expect(logRes.status).toBe(200)
      await logRes.body?.cancel().catch(() => {})
      expect((await fetch(`${base}/api/sites/${uid}/action/bogus`, { method: 'POST', headers: { [ACTION_HEADER]: '1' } })).status).toBe(404)
      expect((await fetch(`${base}/api/sites/${uid}/action/start`)).status).toBe(405)
      const failedAction = await fetch(`${base}/api/sites/${uid}/action/stop`, { method: 'POST', headers: { [ACTION_HEADER]: '1' } })
      expect(failedAction.status).toBe(400)
      expect(await failedAction.text()).toContain('cannot stop')
      const deps = await fetch(`${base}/api/sites/${uid}/deps`, { method: 'POST', headers: { [ACTION_HEADER]: '1', 'content-type': 'application/json' }, body: '{"alias":"x"}' })
      expect(deps.status).toBe(200)
      const noPath = await fetch(`${base}/api/sites/nopath/log`)
      expect(noPath.status).toBe(404)
      const rebound = await handle.server.fetch(new Request('http://evil.example/status.json'))
      expect(rebound.status).toBe(403)
    }
    finally {
      handle.stop()
    }
  })

  it('closes the log stream on abort and ignores late tail writes', async () => {
    const dir = await tempDir()
    const logFile = path.join(dir, 'tail.log')
    await fsp.writeFile(logFile, 'first\n')
    const abort = new AbortController()
    const response = createLogStreamResponse({ logPath: logFile, tailLines: 10, signal: abort.signal })
    const reader = response.body!.getReader()
    await reader.read()
    abort.abort()
    await fsp.appendFile(logFile, 'late\n')
    await Bun.sleep(320)
    await reader.cancel().catch(() => {})
  })

  it('brackets expanded IPv6 loopback bind hosts', async () => {
    const port = await freePort()
    const handle = await startManagementListener({
      config: { ...config, management: { enabled: true, host: '0:0:0:0:0:0:0:1', port } },
      tls: { cert: 'x', key: 'x' },
      globalStatus: async () => globalStatus(),
      siteStatus: async () => site,
      globalResources: async () => [][0] as any,
      siteResources: async () => [][0] as any,
      logPathFor: () => undefined,
      action: async () => ({ ok: true as const }),
      caCertPem: 'pem',
    })
    try {
      expect(handle.urls).toContain(`http://[0:0:0:0:0:0:0:1]:${handle.actualPort}`)
    }
    finally {
      handle.stop()
    }
  })

  it('fails when no management port attempt succeeds and rethrows non-busy bind errors', async () => {
    const port = await freePort()
    const blocker = Bun.serve({ hostname: '127.0.0.1', port, fetch: () => new Response('blocked') })
    try {
      await expect(startManagementListener({
        config: { ...config, management: { enabled: true, host: '127.0.0.1', port } },
        tls: { cert: 'x', key: 'x' }, maxPortAttempts: 1,
        globalStatus: async () => globalStatus(), siteStatus: async () => site,
        globalResources: async () => [][0] as any, siteResources: async () => [][0] as any,
        logPathFor: () => undefined, action: async () => ({ ok: true as const }), caCertPem: 'pem',
      })).rejects.toThrow(/could not bind management listener near port/)
    }
    finally {
      blocker.stop(true)
    }
    const realServe = Bun.serve
    Bun.serve = (() => { throw Object.assign(new Error('permission denied'), { code: 'EACCES' }) }) as typeof Bun.serve
    try {
      await expect(startManagementListener({
        config: { ...config, management: { enabled: true, host: '127.0.0.1', port } },
        tls: { cert: 'x', key: 'x' },
        globalStatus: async () => globalStatus(), siteStatus: async () => site,
        globalResources: async () => [][0] as any, siteResources: async () => [][0] as any,
        logPathFor: () => undefined, action: async () => ({ ok: true as const }), caCertPem: 'pem',
      })).rejects.toThrow(/permission denied/)
    }
    finally {
      Bun.serve = realServe
    }
  })

  it('rejects non-numeric bound ports and handles TLS loopback alias outcomes', async () => {
    const realServe = Bun.serve
    const port = await freePort()
    try {
      Bun.serve = (() => ({ port: undefined, stop() {} })) as unknown as typeof Bun.serve
      await expect(startManagementListener({
        config: { ...config, management: { enabled: true, host: '127.0.0.1', port } },
        tls: { cert: 'x', key: 'x' },
        globalStatus: async () => globalStatus(), siteStatus: async () => site,
        globalResources: async () => [][0] as any, siteResources: async () => [][0] as any,
        logPathFor: () => undefined, action: async () => ({ ok: true as const }), caCertPem: 'pem',
      })).rejects.toThrow(/bound without a concrete port/)
    }
    finally {
      Bun.serve = realServe
    }
  })

  it('handles TLS LAN binds with loopback alias success, busy port and hard alias failure', async () => {
    const lanAddress = Object.values(os.networkInterfaces()).flat().find(entry => entry && entry.family === 'IPv4' && !entry.internal)?.address
    if (!lanAddress) return
    const dir = await tempDir()
    const ca = await ensureLocalCa({ dir: path.join(dir, 'ca'), hosts: ['localhost'], ips: ['127.0.0.1', lanAddress] })
    const baseDeps = {
      tls: { cert: ca.cert, key: ca.key },
      globalStatus: async () => globalStatus(),
      siteStatus: async () => site,
      globalResources: async () => [][0] as any,
      siteResources: async () => [][0] as any,
      logPathFor: () => undefined,
      action: async () => ({ ok: true as const }),
      caCertPem: ca.cert,
    }
    const probe = Bun.serve({ hostname: lanAddress, port: 0, fetch: () => new Response('x') })
    const port = probe.port!
    probe.stop(true)
    const handle = await startManagementListener({ ...baseDeps, config: { ...config, management: { enabled: true, host: lanAddress, port } } })
    try {
      expect(handle.urls).toContain(`https://${lanAddress}:${handle.actualPort}`)
      expect(handle.urls).toContain(`http://localhost:${handle.actualPort}`)
    }
    finally {
      handle.stop()
    }
    const blocker = Bun.serve({ hostname: '127.0.0.1', port, fetch: () => new Response('busy') })
    try {
      const busyAlias = await startManagementListener({ ...baseDeps, config: { ...config, management: { enabled: true, host: lanAddress, port } } })
      try {
        expect(busyAlias.urls).not.toContain(`http://localhost:${busyAlias.actualPort}`)
      }
      finally {
        busyAlias.stop()
      }
    }
    finally {
      blocker.stop(true)
    }
    const realServe = Bun.serve
    let calls = 0
    Bun.serve = ((opts: Parameters<typeof Bun.serve>[0]) => {
      calls++
      if (calls === 2) throw Object.assign(new Error('alias denied'), { code: 'EACCES' })
      return realServe(opts)
    }) as typeof Bun.serve
    try {
      await expect(startManagementListener({ ...baseDeps, config: { ...config, management: { enabled: true, host: lanAddress, port } } })).rejects.toThrow(/alias denied/)
    }
    finally {
      Bun.serve = realServe
    }
  })
})
