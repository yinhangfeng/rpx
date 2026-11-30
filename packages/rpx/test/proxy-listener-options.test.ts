import { describe, expect, it, spyOn } from 'bun:test'
import * as fsp from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { runDaemon } from '../src/daemon'
import { upsertManagedEntry } from '../src/registry'
import { createSharedProxyServer } from '../src/start'

const idleCases = [
  { name: 'default', value: undefined, expected: 120 },
  { name: 'override', value: '30', expected: 30 },
  { name: 'disabled', value: '0', expected: 0 },
]

function setIdleTimeout(value: string | undefined): void {
  if (value === undefined)
    delete process.env.RPX_IDLE_TIMEOUT
  else
    process.env.RPX_IDLE_TIMEOUT = value
}

describe('proxy listener transport options', () => {
  for (const { name, value, expected } of idleCases) {
    it(`applies the ${name} idle timeout to the library shared listener`, () => {
      const originalEnv = process.env.RPX_IDLE_TIMEOUT
      const originalServe = Bun.serve
      const calls: Array<Pick<Parameters<typeof Bun.serve>[0], 'port' | 'idleTimeout'>> = []
      const serveSpy = spyOn(Bun, 'serve').mockImplementation((options) => {
        calls.push(options)
        return originalServe(options)
      })
      let server: ReturnType<typeof Bun.serve> | null = null
      try {
        setIdleTimeout(value)
        server = createSharedProxyServer({ routeEntries: [], listenPort: 0, sslConfig: null, originGuard: null, dashboard: false, verbose: false })
        expect(server).not.toBeNull()
        expect(calls).toHaveLength(1)
        expect(calls[0]!.idleTimeout).toBe(expected)
      }
      finally {
        server?.stop(true)
        serveSpy.mockRestore()
        setIdleTimeout(originalEnv)
      }
    })

    it(`applies the ${name} idle timeout to daemon shared and dedicated HTTP listeners`, async () => {
      const originalEnv = process.env.RPX_IDLE_TIMEOUT
      const rpxDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'rpx-listener-options-'))
      const registryDir = path.join(rpxDir, 'registry.d')
      const originalServe = Bun.serve
      const calls: Array<Pick<Parameters<typeof Bun.serve>[0], 'port' | 'idleTimeout'>> = []
      const serveSpy = spyOn(Bun, 'serve').mockImplementation((options) => {
        calls.push(options)
        return originalServe(options)
      })
      let daemon: Awaited<ReturnType<typeof runDaemon>> | undefined
      try {
        setIdleTimeout(value)
        await upsertManagedEntry({
          id: 'listener-options', command: [process.execPath, '-e', 'Bun.serve({ port: 0 })'], cwd: rpxDir,
          generation: 1, createdAt: new Date().toISOString(), idleTimeoutMs: 0,
          listen: { protocol: 'http', address: '127.0.0.1', port: 'auto' }, source: 'registry',
        }, registryDir)
        daemon = await runDaemon({
          rpxDir, registryDir, https: false, httpPort: 0, hostname: '127.0.0.1',
          onDemand: true, dashboard: false, verbose: false, gcIntervalMs: 60_000,
        })
        const shared = calls.find(options => options.port === 0)
        const dedicated = calls.find(options => typeof options.port === 'number' && options.port > 0)
        expect(shared).toBeDefined()
        expect(dedicated).toBeDefined()
        expect(shared!.idleTimeout).toBe(expected)
        expect(dedicated!.idleTimeout).toBe(expected)
      }
      finally {
        try {
          await daemon?.stop()
        }
        finally {
          serveSpy.mockRestore()
          setIdleTimeout(originalEnv)
          await fsp.rm(rpxDir, { recursive: true, force: true })
        }
      }
    })
  }

  it('delivers an upstream response that takes longer than Bun\'s old ten-second default', async () => {
    const originalEnv = process.env.RPX_IDLE_TIMEOUT
    delete process.env.RPX_IDLE_TIMEOUT
    const upstream = Bun.serve({
      hostname: '127.0.0.1', port: 0, idleTimeout: 0,
      async fetch() {
        await Bun.sleep(11_000)
        return new Response('slow-upstream-ok')
      },
    })
    let proxy: ReturnType<typeof Bun.serve> | null = null
    try {
      proxy = createSharedProxyServer({
        routeEntries: [{ host: 'slow.test', route: { sourceHost: `127.0.0.1:${upstream.port}` } }],
        listenPort: 0, sslConfig: null, originGuard: null, dashboard: false, verbose: false,
      })
      expect(proxy).not.toBeNull()
      const response = await fetch(`http://127.0.0.1:${proxy!.port}/`, { headers: { host: 'slow.test' } })
      expect(response.status).toBe(200)
      expect(await response.text()).toBe('slow-upstream-ok')
    }
    finally {
      proxy?.stop(true)
      upstream.stop(true)
      setIdleTimeout(originalEnv)
    }
  }, 20_000)

  it('wires the same timeout into solo and cluster HTTPS listeners', async () => {
    const source = await Bun.file(new URL('../src/daemon.ts', import.meta.url)).text()
    const solo = source.slice(source.indexOf('function serveHttps('), source.indexOf('const registryHostsForTls'))
    const worker = source.slice(source.indexOf('const serve = (cfg: ClusterSni)'), source.indexOf('let httpsServer = serve('))
    expect(solo).toContain('idleTimeout: proxyIdleTimeout()')
    expect(worker).toContain('idleTimeout: proxyIdleTimeout()')
  })
})
