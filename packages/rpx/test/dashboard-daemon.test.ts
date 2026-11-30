import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import * as fsp from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import * as process from 'node:process'
import { createWorkerDashboardGuard, runDaemon } from '../src/daemon'
import type { DaemonHandle } from '../src/daemon'
import { defaultDashboardOptions } from '../src/dashboard-config'
import { readEntry, writeEntry } from '../src/registry'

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

describe('daemon dashboard site prefix', () => {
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
        host: string
        state: string
        pid: number | null
        capabilities: { canStart: boolean }
        command: string[]
      }
      expect(dto.host).toBe('dashdemo.localhost')
      expect(dto.state).toBe('sleeping')
      expect(dto.pid).toBeNull()
      expect(dto.capabilities.canStart).toBe(true)
      expect(dto.command).toEqual(['echo', 'hi'])
      // The registry record must still show no running pid (no boot happened).
      const record = await readEntry('a'.repeat(32), path.join(rpxDir, 'registry.d'))
      expect(record?.pid).toBeUndefined()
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
