import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test'
import * as fsp from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import type { DaemonHandle } from '../src/daemon'
import { runDaemon, runDaemonWorker } from '../src/daemon'
import { upsertManagedEntry } from '../src/registry'
import { createSharedProxyServer, setupProxy, startProxies, startProxy, startServer } from '../src/start'

const DEFAULT_LIMIT = 512 * 1024 * 1024
let originalLimit: string | undefined
let rpxDir: string
let daemon: DaemonHandle | undefined
const servers: Array<ReturnType<typeof Bun.serve>> = []

function setLimit(value: string | undefined): void {
  if (value === undefined)
    delete process.env.RPX_MAX_REQUEST_BODY_SIZE
  else
    process.env.RPX_MAX_REQUEST_BODY_SIZE = value
}

beforeEach(async () => {
  originalLimit = process.env.RPX_MAX_REQUEST_BODY_SIZE
  daemon = undefined
  rpxDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'rpx-upload-limit-'))
})

afterEach(async () => {
  try {
    await daemon?.stop()
  }
  finally {
    try {
      for (const server of servers.splice(0))
        server.stop(true)
    }
    finally {
      setLimit(originalLimit)
      await fsp.rm(rpxDir, { recursive: true, force: true })
    }
  }
})

const options = {
  from: 'localhost:3000', to: 'upload.test', cleanUrls: false, https: false,
  cleanup: false, verbose: false, vitePluginUsage: false, hostsManagement: false, viaDaemon: false,
}

function shared(routeEntries: Parameters<typeof createSharedProxyServer>[0]['routeEntries'] = []) {
  const server = createSharedProxyServer({ routeEntries, listenPort: 0, sslConfig: null, originGuard: null, dashboard: false, verbose: false })
  expect(server).not.toBeNull()
  servers.push(server!)
  return server!
}

describe('upload transport ceiling', () => {
  for (const { value, expected } of [{ value: undefined, expected: DEFAULT_LIMIT }, { value: '65536', expected: 65536 }]) {
    it(`applies ${expected} bytes to library, worker, and daemon shared/dedicated HTTP listeners`, async () => {
      setLimit(value)
      const originalServe = Bun.serve
      const limits: Array<number | undefined> = []
      const spy = spyOn(Bun, 'serve').mockImplementation((opts) => {
        limits.push(opts.maxRequestBodySize)
        return originalServe(opts)
      })
      try {
        shared()
        daemon = await runDaemonWorker({ rpxDir, registryDir: path.join(rpxDir, 'registry.d'), httpsPort: 0, hostname: '127.0.0.1', verbose: false })
        await daemon.stop()
        daemon = undefined
        await upsertManagedEntry({
          id: 'upload', command: [process.execPath, '-e', ''], cwd: rpxDir,
          generation: 1, createdAt: new Date().toISOString(), source: 'registry',
          listen: { protocol: 'http', address: '127.0.0.1', port: 'auto' },
        }, path.join(rpxDir, 'registry.d'))
        daemon = await runDaemon({ rpxDir, https: false, httpPort: 0, hostname: '127.0.0.1', onDemand: true, dashboard: false, verbose: false })
        expect(limits).toEqual([expected, expected, expected, expected])
      }
      finally {
        spy.mockRestore()
      }
    })
  }

  it('rejects invalid limits before listeners, locks, logs, or other startup effects', async () => {
    const spy = spyOn(Bun, 'serve')
    try {
      for (const value of ['0', '-1', 'NaN', 'Infinity', '1.5', '9007199254740992']) {
        setLimit(value)
        expect(() => createSharedProxyServer({ routeEntries: [], listenPort: 0, sslConfig: null, originGuard: null, verbose: false })).toThrow('positive safe integer')
        expect(() => startProxy(options)).toThrow('positive safe integer')
        await expect(startServer(options)).rejects.toThrow('positive safe integer')
        await expect(setupProxy({ ...options, fromPort: 3000, originalFrom: options.from, sourceUrl: new URL('http://localhost:3000'), ssl: null })).rejects.toThrow('positive safe integer')
        await expect(startProxies({ ...options, proxies: [] })).rejects.toThrow('positive safe integer')
        await expect(runDaemon({ rpxDir, https: false, httpPort: 0, dashboard: false })).rejects.toThrow('positive safe integer')
        await expect(runDaemonWorker({ rpxDir, registryDir: path.join(rpxDir, 'registry.d'), httpsPort: 0, hostname: '127.0.0.1', verbose: false })).rejects.toThrow('positive safe integer')
      }
      expect(spy).not.toHaveBeenCalled()
      expect(await fsp.readdir(rpxDir)).toEqual([])
    }
    finally {
      spy.mockRestore()
    }
  })

  it('forwards a streamed upload larger than Bun\'s previous 128 MiB default', async () => {
    setLimit(undefined)
    const upstream = Bun.serve({
      hostname: '127.0.0.1', port: 0, maxRequestBodySize: DEFAULT_LIMIT, idleTimeout: 0,
      async fetch(request) {
        const reader = request.body!.getReader()
        let size = 0
        while (true) {
          const { value, done } = await reader.read()
          if (done)
            break
          size += value.byteLength
        }
        return new Response(String(size))
      },
    })
    servers.push(upstream)
    const proxy = shared([{ host: 'upload.test', route: { sourceHost: `127.0.0.1:${upstream.port}` } }])
    const chunk = new Uint8Array(1024 * 1024)
    const count = 129
    let remaining = count
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (remaining-- > 0)
          controller.enqueue(chunk)
        else
          controller.close()
      },
    })
    const response = await fetch(`http://127.0.0.1:${proxy.port}/upload`, {
      method: 'POST', headers: { host: 'upload.test', 'content-length': String(count * chunk.byteLength) }, body,
      signal: AbortSignal.timeout(20_000),
    })
    expect(response.status).toBe(200)
    expect(await response.text()).toBe(String(count * chunk.byteLength))
  }, 30_000)

  it('accepts bodies under an override and rejects larger bodies without forwarding', async () => {
    setLimit('1024')
    let calls = 0
    const upstream = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(request) {
      calls++
      return new Response(String((await request.arrayBuffer()).byteLength))
    } })
    servers.push(upstream)
    const proxy = shared([{ host: 'upload.test', route: { sourceHost: `127.0.0.1:${upstream.port}` } }])
    const accepted = await fetch(`http://127.0.0.1:${proxy.port}/upload`, { method: 'POST', headers: { host: 'upload.test' }, body: 'x'.repeat(512) })
    expect(accepted.status).toBe(200)
    expect(await accepted.text()).toBe('512')
    const rejected = await fetch(`http://127.0.0.1:${proxy.port}/upload`, { method: 'POST', headers: { host: 'upload.test' }, body: 'x'.repeat(2048) })
    expect(rejected.status).toBe(413)
    await rejected.body?.cancel()
    expect(calls).toBe(1)
  })
})
