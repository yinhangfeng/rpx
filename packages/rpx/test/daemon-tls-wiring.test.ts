import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test'
import * as fsp from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { runDaemon, runDaemonWorker } from '../src/daemon'
import type { DaemonHandle } from '../src/daemon'
import { OnDemandCertManager } from '../src/on-demand'
import { removeEntry, upsertManagedEntry, writeEntry } from '../src/registry'
import { fallbackTlsContext } from '../src/sni'
import type { DefaultTlsContext } from '../src/sni'

let rpxDir: string
let registryDir: string
let material: DefaultTlsContext
let certPath: string
let keyPath: string
let daemon: DaemonHandle | undefined
let asked: string[]
let restoreSpies: () => void
let originalWorkerBin: string | undefined

function freePort(): number {
  const listener = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } })
  const port = listener.port
  listener.stop(true)
  return port
}

async function waitUntil(check: () => boolean | Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 5000
  while (Date.now() < deadline) {
    if (await check())
      return
    await Bun.sleep(20)
  }
  throw new Error('daemon TLS wiring did not converge')
}

async function redirect(host: string): Promise<void> {
  const response = await fetch(`http://127.0.0.1:${daemon!.httpPort}/`, { headers: { host }, redirect: 'manual' })
  expect(response.status).toBe(301)
  await response.text()
}

beforeEach(async () => {
  daemon = undefined
  asked = []
  originalWorkerBin = process.env.RPX_WORKER_BIN
  rpxDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'rpx-daemon-tls-wiring-'))
  registryDir = path.join(rpxDir, 'registry.d')
  const fallback = await fallbackTlsContext()
  expect(fallback).not.toBeNull()
  material = fallback!
  certPath = path.join(rpxDir, 'wildcard.crt')
  keyPath = path.join(rpxDir, 'wildcard.key')
  await fsp.writeFile(certPath, material.cert)
  await fsp.writeFile(keyPath, material.key)
  const spy = spyOn(OnDemandCertManager.prototype, 'ensureCert').mockImplementation(async (host) => {
    asked.push(host)
    return false // Observe eligibility without contacting ACME or replacing TLS.
  })
  restoreSpies = () => spy.mockRestore()
})

afterEach(async () => {
  try {
    await daemon?.stop()
  }
  finally {
    restoreSpies?.()
    if (originalWorkerBin === undefined)
      delete process.env.RPX_WORKER_BIN
    else
      process.env.RPX_WORKER_BIN = originalWorkerBin
    await fsp.rm(rpxDir, { recursive: true, force: true })
  }
})

const productionCerts = () => ({ domains: { '*.example.com': { certPath, keyPath } } })

async function addRoute(id: string, host: string, pid = process.pid): Promise<void> {
  await writeEntry({ id, to: host, from: '127.0.0.1:3000', pid, createdAt: new Date().toISOString() }, registryDir)
}

describe('daemon TLS integration wiring', () => {
  it('keeps the published context ceiling when a worker adds wildcard aliases', async () => {
    await fsp.writeFile(path.join(rpxDir, 'cluster-sni.json'), JSON.stringify({
      sni: [], dev: null, defaultTls: material, maxTlsContexts: 1,
    }))
    const originalServe = Bun.serve
    let tlsOptions: unknown
    const spy = spyOn(Bun, 'serve').mockImplementation((options) => {
      tlsOptions = options.tls
      return originalServe(options)
    })
    try {
      daemon = await runDaemonWorker({ rpxDir, registryDir, httpsPort: 0, hostname: '127.0.0.1', verbose: false })
      expect(tlsOptions).toBeUndefined()
      // The first published certificate must retain the neutral default and
      // the coordinator's cap, not silently expand to the worker default.
      await fsp.writeFile(path.join(rpxDir, 'cluster-sni.json'), JSON.stringify({
        sni: [{ serverName: '*.example.com', ...material }], dev: null,
        defaultTls: material, maxTlsContexts: 1,
      }))
      process.emit('SIGHUP', 'SIGHUP')
      await waitUntil(() => Array.isArray(tlsOptions))
      const contexts = tlsOptions as Bun.TLSOptions[]
      expect(contexts.filter(context => context.serverName)).toHaveLength(1)
      expect(contexts[0]!.serverName).toBeUndefined()
      expect(contexts[0]!.cert).toBe(material.cert)
      await fsp.writeFile(path.join(rpxDir, 'cluster-sni.json'), JSON.stringify({
        sni: [{ serverName: '*.example.com', ...material }], dev: null,
        defaultTls: material, maxTlsContexts: 2,
      }))
      process.emit('SIGHUP', 'SIGHUP')
      await waitUntil(() => Array.isArray(tlsOptions)
        && (tlsOptions as Bun.TLSOptions[]).filter(context => context.serverName).length === 2)
      expect((tlsOptions as Bun.TLSOptions[]).map(context => context.serverName)).toEqual([
        undefined, '*.example.com', '*.*.example.com',
      ])
    }
    finally {
      spy.mockRestore()
    }
  })

  it('gates real solo HTTP requests by wildcard coverage and resolvable sleeping sites', async () => {
    await addRoute('covered', 'covered.example.com')
    const boot = await upsertManagedEntry({
      id: 'boot', to: 'boot.new.test', command: [process.execPath, '-e', ''], cwd: rpxDir,
      generation: 1, createdAt: new Date().toISOString(), source: 'registry',
    }, registryDir)
    daemon = await runDaemon({
      rpxDir, registryDir, httpsPort: freePort(), httpPort: freePort(), hostname: '127.0.0.1',
      productionCerts: productionCerts(), onDemand: true, dashboard: false, verbose: false,
      onDemandTls: { enabled: true, allowedSuffixes: ['example.com', 'new.test'] },
    })
    await redirect('a.b.example.com')
    await redirect('unknown.new.test')
    expect(asked).toEqual([])
    await redirect('boot.new.test')
    expect(asked).toEqual(['boot.new.test'])
    expect(boot.uid).toBeDefined()
    await removeEntry('boot', registryDir)
    await waitUntil(async () => {
      const before = asked.length
      await redirect('boot.new.test')
      return asked.length === before
    })
    const before = asked.length
    await redirect('boot.new.test')
    expect(asked).toHaveLength(before)
  }, 15_000)

  it('gates coordinator HTTP with post-GC routes and refreshes on registry add/remove', async () => {
    await addRoute('covered', 'covered.example.com')
    await addRoute('tenant', 'tenant.new.test')
    await addRoute('stale', 'stale.new.test', 2_000_000_000)
    process.env.RPX_WORKER_BIN = path.join(import.meta.dir, '..', 'bin', 'cli.ts')
    daemon = await runDaemon({
      rpxDir, registryDir, workers: 2, httpsPort: freePort(), httpPort: freePort(), hostname: '127.0.0.1',
      productionCerts: productionCerts(), onDemand: false, dashboard: false, verbose: false, maxTlsContexts: 1,
      onDemandTls: { enabled: true, allowedSuffixes: ['example.com', 'new.test'] },
    })
    const published = await Bun.file(path.join(rpxDir, 'cluster-sni.json')).json() as { maxTlsContexts?: number }
    expect(published.maxTlsContexts).toBe(1)
    await redirect('a.b.example.com')
    await redirect('unknown.new.test')
    await redirect('stale.new.test')
    expect(asked).toEqual([])
    await redirect('tenant.new.test')
    expect(asked).toEqual(['tenant.new.test'])
    await addRoute('added', 'added.new.test')
    await waitUntil(async () => {
      await redirect('added.new.test')
      return asked.includes('added.new.test')
    })
    await removeEntry('tenant', registryDir)
    await waitUntil(async () => {
      const before = asked.length
      await redirect('tenant.new.test')
      return asked.length === before
    })
    const before = asked.length
    await redirect('tenant.new.test')
    expect(asked).toHaveLength(before)
  }, 15_000)
})
