import { afterAll, afterEach, describe, expect, it } from 'bun:test'
import { createSharedProxyServer } from '../src/start'
import { defaultDashboardOptions } from '../src/dashboard-config'

const servers: Array<{ stop: (closeActiveConnections?: boolean) => void }> = []

let upstream: ReturnType<typeof Bun.serve>
let upstreamPort = 0

afterAll(() => {
  upstream?.stop(true)
})

afterEach(() => {
  servers.forEach(s => s.stop(true))
  servers.length = 0
})

describe('createSharedProxyServer dashboard', () => {
  it('serves read-only status/html, refuses mutations, and keeps proxying', async () => {
    upstream = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: (req) => new Response(`app:${new URL(req.url).pathname}`),
    })
    upstreamPort = upstream.port!

    const proxy = createSharedProxyServer({
      routeEntries: [{ host: 'single-dash.localhost', route: { sourceHost: `127.0.0.1:${upstreamPort}`, changeOrigin: false } }],
      listenPort: 0,
      sslConfig: null,
      originGuard: null,
      verbose: false,
    })
    expect(proxy).not.toBeNull()
    servers.push(proxy!)

    const base = `http://127.0.0.1:${proxy!.port}`

    const status = await fetch(`${base}/__rpx__/status.json`, { headers: { host: 'single-dash.localhost' } })
    expect(status.status).toBe(200)
    const dto = await status.json() as {
      host: string
      state: string
      capabilities: { canStart: boolean; canRestart: boolean; canStop: boolean; canTailLogs: boolean }
      upstream: string
    }
    expect(dto.host).toBe('single-dash.localhost')
    expect(dto.state).toBe('active')
    expect(dto.capabilities).toEqual({ canStart: false, canRestart: false, canStop: false, canTailLogs: false })
    expect(dto.upstream).toContain('127.0.0.1')

    const html = await fetch(`${base}/__rpx__/`, { headers: { host: 'single-dash.localhost' } })
    expect(html.status).toBe(200)
    expect(await html.text()).toContain('rpx dashboard')

    // Mutations/logs do not exist in single-proxy mode.
    expect((await fetch(`${base}/__rpx__/action/start`, { method: 'POST', headers: { 'X-RPX-Action': '1', host: 'single-dash.localhost' } })).status).toBe(405)
    expect((await fetch(`${base}/__rpx__/log`, { headers: { host: 'single-dash.localhost' } })).status).toBe(404)

    // Normal proxying is unaffected.
    const proxied = await fetch(`${base}/hello`, { headers: { host: 'single-dash.localhost' } })
    expect(await proxied.text()).toBe('app:/hello')
  })

  it('disables the panel with dashboard: false and falls through to the app', async () => {
    const localUpstream = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: (req) => new Response(`app:${new URL(req.url).pathname}`),
    })
    servers.push(localUpstream)
    const proxy = createSharedProxyServer({
      routeEntries: [{ host: 'disabled.localhost', route: { sourceHost: `127.0.0.1:${localUpstream.port}`, changeOrigin: false } }],
      listenPort: 0,
      sslConfig: null,
      originGuard: null,
      verbose: false,
      dashboard: false,
    })
    servers.push(proxy!)

    const res = await fetch(`http://127.0.0.1:${proxy!.port}/__rpx__/status.json`, {
      headers: { host: 'disabled.localhost' },
    })
    expect(await res.text()).toBe('app:/__rpx__/status.json')
    // Defaults object is still available for callers.
    expect(defaultDashboardOptions().sitePath).toBe('/__rpx__')
  })

  it('answers 404 itself for blockReservedPaths and never proxies them', async () => {
    const localUpstream = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: (req) => new Response(`app:${new URL(req.url).pathname}`),
    })
    servers.push(localUpstream)
    const proxy = createSharedProxyServer({
      routeEntries: [{ host: 'gw.localhost', route: { sourceHost: `127.0.0.1:${localUpstream.port}`, changeOrigin: false } }],
      listenPort: 0,
      sslConfig: null,
      originGuard: null,
      verbose: false,
      dashboard: false,
      blockReservedPaths: ['/__rpx__'],
    })
    servers.push(proxy!)

    const blocked = await fetch(`http://127.0.0.1:${proxy!.port}/__rpx__/status.json`, {
      headers: { host: 'gw.localhost' },
    })
    expect(blocked.status).toBe(404)
    expect(await blocked.text()).toBe('Not Found')

    const normal = await fetch(`http://127.0.0.1:${proxy!.port}/index`, {
      headers: { host: 'gw.localhost' },
    })
    expect(await normal.text()).toBe('app:/index')
  })
})
