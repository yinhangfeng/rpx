import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { spawn as nodeSpawn } from 'node:child_process'
import * as fsp from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import * as process from 'node:process'
import {
  acquireDaemonLock,
  ensureDaemonRunning,
  entryToRoute,
  getDaemonPidPath,
  isDaemonRunning,
  readDaemonPid,
  releaseDaemonLock,
  runDaemon,
  stopDaemon,
} from '../src/daemon'
import { createPersistentService, readEntry, replacePersistentService, upsertManagedEntry, withRegistryTransaction, writeEntry } from '../src/registry'
import { claimControlRequestExecution, readControlResult, readDaemonState, readEphemeralClaims, waitForControlResult, writeControlRequest } from '../src/daemon-control'
import type { WriteControlRequestOptions } from '../src/daemon-control'
import type { DaemonOptions } from '../src/daemon'
import type { PersistentServiceRecord } from '../src/service-identity'
import { expandConfigServiceInputs } from '../src/managed-site'
import { executeDefinitionCommand } from '../src/service-commands'
import { readFileSync } from 'node:fs'

let rpxDir: string

beforeEach(async () => {
  rpxDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'rpx-daemon-test-'))
})

afterEach(async () => {
  await fsp.rm(rpxDir, { recursive: true, force: true }).catch(() => {})
})

async function writeMachineConfig(daemon: Record<string, unknown>): Promise<void> {
  await fsp.writeFile(path.join(rpxDir, 'config.json'), JSON.stringify({ daemon }), 'utf8')
}

describe('readDaemonPid', () => {
  it('returns null when no pid file exists', async () => {
    expect(await readDaemonPid(rpxDir)).toBeNull()
  })

  it('returns the parsed pid when the file is valid', async () => {
    await fsp.writeFile(getDaemonPidPath(rpxDir), '12345\n')
    expect(await readDaemonPid(rpxDir)).toBe(12345)
  })

  it('returns null for malformed pid contents', async () => {
    await fsp.writeFile(getDaemonPidPath(rpxDir), 'not a pid')
    expect(await readDaemonPid(rpxDir)).toBeNull()
  })

  it('returns null for negative or zero pids', async () => {
    await fsp.writeFile(getDaemonPidPath(rpxDir), '-1\n')
    expect(await readDaemonPid(rpxDir)).toBeNull()
    await fsp.writeFile(getDaemonPidPath(rpxDir), '0\n')
    expect(await readDaemonPid(rpxDir)).toBeNull()
  })
})

describe('isDaemonRunning', () => {
  it('false when no pid file', async () => {
    expect(await isDaemonRunning(rpxDir)).toBe(false)
  })

  it('false when pid file points at a dead pid', async () => {
    await fsp.writeFile(getDaemonPidPath(rpxDir), '2000000000\n')
    expect(await isDaemonRunning(rpxDir)).toBe(false)
  })

  it('true when pid file points at the current process', async () => {
    await fsp.writeFile(getDaemonPidPath(rpxDir), `${process.pid}\n`)
    expect(await isDaemonRunning(rpxDir)).toBe(true)
  })
})

describe('acquireDaemonLock', () => {
  it('creates the pid file on first acquisition', async () => {
    const pidPath = await acquireDaemonLock(rpxDir)
    const stored = await readDaemonPid(rpxDir)
    expect(pidPath).toBe(getDaemonPidPath(rpxDir))
    expect(stored).toBe(process.pid)
  })

  it('refuses to start when a healthy daemon is already running', async () => {
    // Simulate a healthy lock held by the current process
    await fsp.writeFile(getDaemonPidPath(rpxDir), `${process.pid}\n`)
    expect(acquireDaemonLock(rpxDir)).rejects.toThrow(/already running/)
  })

  it('takes over a stale lock left by a dead pid', async () => {
    await fsp.writeFile(getDaemonPidPath(rpxDir), '2000000000\n')
    const pidPath = await acquireDaemonLock(rpxDir)
    expect(pidPath).toBe(getDaemonPidPath(rpxDir))
    expect(await readDaemonPid(rpxDir)).toBe(process.pid)
  })

  it('takes over a malformed lock file', async () => {
    await fsp.writeFile(getDaemonPidPath(rpxDir), 'garbage\n')
    await acquireDaemonLock(rpxDir)
    expect(await readDaemonPid(rpxDir)).toBe(process.pid)
  })
})

describe('releaseDaemonLock', () => {
  it('removes the pid file', async () => {
    await acquireDaemonLock(rpxDir)
    await releaseDaemonLock(rpxDir)
    expect(await readDaemonPid(rpxDir)).toBeNull()
  })

  it('is a no-op when nothing is locked', async () => {
    await expect(releaseDaemonLock(rpxDir)).resolves.toBeUndefined()
  })
})

describe('entryToRoute', () => {
  it('isolates anonymous uid upstream pools and retains each pool across rebuilds', () => {
    const first = { uid: 'a'.repeat(32), from: ['localhost:1111', 'localhost:2222'], createdAt: '' }
    const second = { uid: 'b'.repeat(32), from: ['localhost:3333', 'localhost:4444'], createdAt: '' }
    const a = entryToRoute(first as Parameters<typeof entryToRoute>[0])
    entryToRoute(second as Parameters<typeof entryToRoute>[0])
    expect(entryToRoute(first as Parameters<typeof entryToRoute>[0]).upstreamPool).toBe(a.upstreamPool)
  })

  it('rebuilds the cached upstream pool when an entry\'s `from` changes in place', () => {
    const base = {
      id: `pool-reconcile-${Math.random().toString(36).slice(2)}`,
      to: 'pool-reconcile.localhost',
      createdAt: new Date().toISOString(),
    }

    const route1 = entryToRoute({ ...base, from: ['localhost:1111', 'localhost:2222'] })
    expect(route1.upstreamPool?.upstreams.map(u => u.url)).toEqual(['localhost:1111', 'localhost:2222'])

    // Same entry id, but the upstream list changed (B swapped for C) — the
    // cached pool from the first call must not be reused as-is.
    const route2 = entryToRoute({ ...base, from: ['localhost:1111', 'localhost:3333'] })
    expect(route2.upstreamPool?.upstreams.map(u => u.url)).toEqual(['localhost:1111', 'localhost:3333'])

    // Calling again with the same `from` should keep reusing that pool
    // (verifies we didn't regress to rebuilding on every call).
    const route3 = entryToRoute({ ...base, from: ['localhost:1111', 'localhost:3333'] })
    expect(route3.upstreamPool).toBe(route2.upstreamPool)
  })
})

describe('runDaemon end-to-end', () => {
  // Ports chosen high to avoid privileged-port + collision issues. Each test
  // picks a distinct pair so they can run in parallel safely.
  const HTTPS_PORT = 18545
  const UPSTREAM_PORT = 18546

  it('routes traffic to a registered upstream and reroutes when the registry changes', async () => {
    // Stub upstream HTTP server — anything we get back proves the daemon
    // forwarded the request through TLS termination + Host-header routing.
    const upstream = Bun.serve({
      port: UPSTREAM_PORT,
      hostname: '127.0.0.1',
      fetch(req: Request) {
        const url = new URL(req.url)
        return new Response(`hello ${url.pathname} via ${req.headers.get('x-forwarded-host') ?? '?'}`)
      },
    })

    const registryDir = path.join(rpxDir, 'registry.d')

    // Pre-provision a self-signed cert per SNI name instead of generating one
    // with tlsx at startup. tlsx's root-CA generation is occasionally flaky under
    // load (intermittent `fopen rpx-root-ca.crt` / ASN.1 errors that wedge the
    // TLS handshake and time the test out). The client sets rejectUnauthorized:
    // false, so a static self-signed cert is all the handshake needs.
    const certsDir = path.join(rpxDir, 'certs')
    await fsp.mkdir(certsDir, { recursive: true })
    const keyPath = path.join(certsDir, 'pet-store.localhost.key')
    const crtPath = path.join(certsDir, 'pet-store.localhost.crt')
    Bun.spawnSync(['openssl', 'req', '-x509', '-newkey', 'rsa:2048', '-keyout', keyPath, '-out', crtPath, '-days', '1', '-nodes', '-subj', '/CN=localhost'])
    // training.localhost is registered mid-test (live reroute) but its cert can
    // exist upfront — reuse the same PEM under the second SNI name.
    await fsp.copyFile(crtPath, path.join(certsDir, 'training.localhost.crt'))
    await fsp.copyFile(keyPath, path.join(certsDir, 'training.localhost.key'))

    // Pre-write an entry before the daemon starts so the initial routing
    // table is non-empty.
    await writeEntry({
      id: 'pet-store',
      from: `localhost:${UPSTREAM_PORT}`,
      to: 'pet-store.localhost',
      pid: process.pid,
      createdAt: new Date().toISOString(),
    }, registryDir)

    let launches = 0
    const daemon = await runDaemon({
      rpxDir,
      registryDir,
      httpsPort: HTTPS_PORT,
      httpPort: 0,
      hostname: '127.0.0.1',
      productionCerts: { certsDir },
      verbose: false,
      gcIntervalMs: 60_000, // don't fire during the test
    })

    try {
      // Initial route works
      const res1 = await fetch(`https://127.0.0.1:${HTTPS_PORT}/foo`, {
        headers: { host: 'pet-store.localhost' },
        tls: { rejectUnauthorized: false },
      })
      expect(res1.status).toBe(200)
      const text1 = await res1.text()
      expect(text1).toContain('hello /foo via pet-store.localhost')

      // Unknown host returns 404 from the daemon
      const res404 = await fetch(`https://127.0.0.1:${HTTPS_PORT}/`, {
        headers: { host: 'no-such-app.localhost' },
        tls: { rejectUnauthorized: false },
      })
      expect(res404.status).toBe(404)

      // Registering a new entry should reroute live (debounce ≤ ~150ms)
      await writeEntry({
        id: 'training',
        from: `localhost:${UPSTREAM_PORT}`,
        to: 'training.localhost',
        pid: process.pid,
        createdAt: new Date().toISOString(),
      }, registryDir)
      await new Promise(r => setTimeout(r, 250))

      const res2 = await fetch(`https://127.0.0.1:${HTTPS_PORT}/health`, {
        headers: { host: 'training.localhost' },
        tls: { rejectUnauthorized: false },
      })
      expect(res2.status).toBe(200)
      const text2 = await res2.text()
      expect(text2).toContain('hello /health via training.localhost')

      expect(daemon.pidPath).toBe(getDaemonPidPath(rpxDir))
      expect(await isDaemonRunning(rpxDir)).toBe(true)
    }
    finally {
      await daemon.stop()
      upstream.stop(true)
    }

    // pid file released on stop
    expect(await readDaemonPid(rpxDir)).toBeNull()
  }, 30_000)
})

describe('runDaemon with https: false', () => {
  it('serves the proxy handler over plain HTTP on httpPort and binds nothing on httpsPort', async () => {
    const upstream = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch(req: Request) {
        return new Response(`plain ${new URL(req.url).pathname} via ${req.headers.get('x-forwarded-host') ?? '?'}`)
      },
    })
    const registryDir = path.join(rpxDir, 'registry.d')
    await writeEntry({
      id: 'plain-site',
      from: `localhost:${upstream.port}`,
      to: 'plain.localhost',
      pid: process.pid,
      createdAt: new Date().toISOString(),
    }, registryDir)

    const HTTPS_PORT = 18547
    const daemon = await runDaemon({
      rpxDir,
      registryDir,
      https: false,
      httpsPort: HTTPS_PORT,
      httpPort: 0, // ephemeral; the handle reports the bound port
      hostname: '127.0.0.1',
      verbose: false,
      gcIntervalMs: 60_000,
    })

    try {
      expect(daemon.httpsPort).toBe(0)
      expect(daemon.httpPort).toBeGreaterThan(0)

      // Routed over plain HTTP, not redirected to HTTPS.
      const res = await fetch(`http://127.0.0.1:${daemon.httpPort}/foo`, { headers: { host: 'plain.localhost' }, redirect: 'manual' })
      expect(res.status).toBe(200)
      expect(await res.text()).toContain('plain /foo via plain.localhost')

      const miss = await fetch(`http://127.0.0.1:${daemon.httpPort}/`, { headers: { host: 'nope.localhost' } })
      expect(miss.status).toBe(404)

      // The HTTPS port was never bound.
      await expect(fetch(`https://127.0.0.1:${HTTPS_PORT}/`, { tls: { rejectUnauthorized: false } })).rejects.toThrow()
    }
    finally {
      await daemon.stop()
      upstream.stop(true)
    }
  }, 30_000)

  it('refuses https: false in cluster mode instead of silently binding :443', async () => {
    await expect(runDaemon({ rpxDir, https: false, workers: 2, httpPort: 18548, httpsPort: 18549, hostname: '127.0.0.1', verbose: false }))
      .rejects
      .toThrow(/https: false is not supported with workers > 1/)
  })
})

// Helper: write a tiny "fake daemon" script into the test dir. The script
// writes its own pid into the pid file, optionally swallows SIGTERM, and
// otherwise idles forever. Lets us drive ensureDaemonRunning / stopDaemon
// without booting the real Bun.serve stack.
async function writeFakeDaemon(dir: string, opts: { swallowSigterm?: boolean } = {}): Promise<string> {
  const scriptPath = path.join(dir, 'fake-daemon.ts')
  const swallow = opts.swallowSigterm
    ? `process.on('SIGTERM', () => {})`
    : `process.on('SIGTERM', () => { try { unlinkSync(pidPath) } catch {} ; process.exit(0) })`
  const body = `import { writeFileSync, unlinkSync } from 'node:fs'
const pidPath = process.argv[2]
writeFileSync(pidPath, String(process.pid) + '\\n')
${swallow}
process.on('SIGINT', () => { try { unlinkSync(pidPath) } catch {} ; process.exit(0) })
setInterval(() => {}, 60_000)
`
  await fsp.writeFile(scriptPath, body, 'utf8')
  return scriptPath
}

// Track pids we spawn ourselves so tests don't leak processes.
const adoptedPids: Set<number> = new Set()
function adopt(pid: number): void { adoptedPids.add(pid) }
afterEach(() => {
  for (const pid of adoptedPids) {
    try { process.kill(pid, 'SIGKILL') }
    catch {}
  }
  adoptedPids.clear()
})

describe('ensureDaemonRunning', () => {
  it('returns the existing pid without spawning when a daemon is already alive', async () => {
    await fsp.writeFile(getDaemonPidPath(rpxDir), `${process.pid}\n`)
    const result = await ensureDaemonRunning({
      rpxDir,
      // Should never be invoked — fail loud if it is.
      spawnCommand: ['/definitely/not/a/binary'],
    })
    expect(result).toEqual({ pid: process.pid, spawned: false })
  })

  it('clears a stale pid and spawns a fresh daemon', async () => {
    await fsp.writeFile(getDaemonPidPath(rpxDir), '2000000000\n')
    const script = await writeFakeDaemon(rpxDir)
    const result = await ensureDaemonRunning({
      rpxDir,
      spawnCommand: [process.execPath, script, getDaemonPidPath(rpxDir)],
      startupTimeoutMs: 3000,
    })
    adopt(result.pid)
    expect(result.spawned).toBe(true)
    expect(result.pid).not.toBe(2000000000)
    expect(await isDaemonRunning(rpxDir)).toBe(true)
  })

  it('spawns a daemon and waits for the pid file to appear', async () => {
    const script = await writeFakeDaemon(rpxDir)
    const result = await ensureDaemonRunning({
      rpxDir,
      spawnCommand: [process.execPath, script, getDaemonPidPath(rpxDir)],
      startupTimeoutMs: 3000,
    })
    adopt(result.pid)
    expect(result.spawned).toBe(true)
    expect(result.pid).toBeGreaterThan(0)
    const stored = await readDaemonPid(rpxDir)
    expect(stored).toBe(result.pid)
  })

  it('fails fast when the spawned process exits without ever writing a pid file', async () => {
    // `true` exits 0 immediately and never writes the pid file. Early-exit
    // detection reports the exit code immediately instead of burning the
    // whole readiness timeout.
    await expect(
      ensureDaemonRunning({
        rpxDir,
        spawnCommand: ['true'],
        startupTimeoutMs: 250,
        pollIntervalMs: 25,
      }),
    ).rejects.toThrow(/exited during startup/)
  })

  it('surfaces ENOENT from a missing spawn binary', async () => {
    await expect(
      ensureDaemonRunning({
        rpxDir,
        spawnCommand: ['/totally/not/a/real/binary-rpx-test'],
        startupTimeoutMs: 1000,
        pollIntervalMs: 25,
      }),
    ).rejects.toThrow()
  })
})

describe('stopDaemon', () => {
  it('returns stopped: false when no pid file is present', async () => {
    const result = await stopDaemon({ rpxDir, timeoutMs: 200 })
    expect(result).toEqual({ stopped: false, pid: null, forced: false })
  })

  it('cleans up a stale pid file without signalling anything', async () => {
    await fsp.writeFile(getDaemonPidPath(rpxDir), '2000000000\n')
    const result = await stopDaemon({ rpxDir, timeoutMs: 200 })
    expect(result.stopped).toBe(false)
    expect(result.pid).toBe(2000000000)
    expect(await readDaemonPid(rpxDir)).toBeNull()
  })

  it('SIGTERMs a real subprocess and waits for it to exit cleanly', async () => {
    const script = await writeFakeDaemon(rpxDir)
    const pidPath = getDaemonPidPath(rpxDir)
    const child = nodeSpawn(process.execPath, [script, pidPath], {
      detached: true,
      stdio: 'ignore',
    })
    child.unref()
    adopt(child.pid!)

    // Wait for the child to write its pid file.
    const start = Date.now()
    while (Date.now() - start < 3000) {
      if ((await readDaemonPid(rpxDir)) !== null)
        break
      await new Promise(r => setTimeout(r, 25))
    }

    const result = await stopDaemon({ rpxDir, timeoutMs: 3000 })
    expect(result.stopped).toBe(true)
    expect(result.forced).toBe(false)
    expect(result.pid).toBe(child.pid!)
    expect(await readDaemonPid(rpxDir)).toBeNull()
  }, 10_000)

  it('escalates to SIGKILL when SIGTERM is ignored', async () => {
    const script = await writeFakeDaemon(rpxDir, { swallowSigterm: true })
    const pidPath = getDaemonPidPath(rpxDir)
    const child = nodeSpawn(process.execPath, [script, pidPath], {
      detached: true,
      stdio: 'ignore',
    })
    child.unref()
    adopt(child.pid!)

    const start = Date.now()
    while (Date.now() - start < 3000) {
      if ((await readDaemonPid(rpxDir)) !== null)
        break
      await new Promise(r => setTimeout(r, 25))
    }

    const result = await stopDaemon({ rpxDir, timeoutMs: 300, forceAfterTimeout: true })
    expect(result.stopped).toBe(true)
    expect(result.forced).toBe(true)
    expect(result.pid).toBe(child.pid!)
    // Give the OS a moment to reap.
    await new Promise(r => setTimeout(r, 50))
    expect(await readDaemonPid(rpxDir)).toBeNull()
  }, 10_000)
})

describe('runDaemon persistent on-demand listeners', () => {
  it('does not delete ordinary records because of obsolete config ownership', async () => {
    const registryDir = path.join(rpxDir, 'registry.d')
    await writeEntry({
      id: 'stale-config', from: 'localhost:65530', to: 'stale.localhost', pid: process.pid,
      source: 'config', generation: 1, createdAt: new Date().toISOString(),
    }, registryDir)

    const daemon = await runDaemon({
      rpxDir, registryDir, https: false, httpPort: 0, hostname: '127.0.0.1', onDemand: true, gcIntervalMs: 60_000, verbose: false,
    })
    try {
      expect(await readEntry('stale-config', registryDir)).not.toBeNull()
    }
    finally {
      await daemon.stop()
    }
  })

  it('keeps running with the shared gateway disabled when privileged-port elevation fails', async () => {
    // A privileged shared port (443) would normally re-exec via sudo. When that
    // elevation fails (no SUDO_PASSWORD / expired cache) the daemon must not
    // abort startup: it degrades to dedicated listeners only. Inject a failing
    // elevateToRoot so we exercise the degrade path without real sudo.
    const registryDir = path.join(rpxDir, 'registry.d')
    const publicPort = 18661
    const listenPort = 18662
    const appDir = path.join(rpxDir, 'app')
    await fsp.mkdir(appDir, { recursive: true })
    const fixture = path.join(appDir, 'server.ts')
    await fsp.writeFile(fixture, "Bun.serve({ hostname: '127.0.0.1', port: Number(process.env.PORT), fetch: () => new Response('managed-ok') })")
    await upsertManagedEntry({
      id: 'degrade-elevate', command: [process.execPath, fixture], cwd: appDir, generation: 1,
      createdAt: new Date().toISOString(), upstreamPort: publicPort, idleTimeoutMs: 0,
      listen: { protocol: 'http', address: '127.0.0.1', port: listenPort }, source: 'registry',
    }, registryDir)

    let elevateCalls = 0
    const daemon = await runDaemon({
      rpxDir, registryDir, httpsPort: 443, httpPort: 0, hostname: '127.0.0.1', onDemand: true, gcIntervalMs: 60_000, verbose: false,
      isRoot: () => false,
      elevateToRoot: async () => { elevateCalls++; throw new Error('sudo exited 1') },
    })
    try {
      // Elevation was attempted, failed, and startup continued anyway.
      expect(elevateCalls).toBe(1)
      // Shared gateway is unavailable but the dedicated listener still serves.
      expect(await fetchUntil(`http://127.0.0.1:${listenPort}/`, 'managed-ok')).toBe('managed-ok')
    }
    finally {
      await daemon.stop()
    }
  }, 15_000)

  it('boots and proxies a registry-owned service through its dedicated HTTP listener', async () => {
    const registryDir = path.join(rpxDir, 'registry.d')
    const publicPort = 18641
    const appDir = path.join(rpxDir, 'app')
    await fsp.mkdir(appDir, { recursive: true })
    const fixture = path.join(appDir, 'server.ts')
    await fsp.writeFile(fixture, "Bun.serve({ hostname: '127.0.0.1', port: Number(process.env.PORT), fetch: () => new Response('managed-ok') })")
    await upsertManagedEntry({
      id: 'managed-http', command: [process.execPath, fixture], cwd: appDir, generation: 1,
      createdAt: new Date().toISOString(), upstreamPort: publicPort, idleTimeoutMs: 0,
      listen: { protocol: 'http', address: '127.0.0.2', port: 'upstream' }, source: 'registry',
    }, registryDir)

    const daemon = await runDaemon({
      rpxDir, registryDir, https: false, httpPort: 0, hostname: '127.0.0.1', onDemand: true, gcIntervalMs: 60_000, verbose: false,
    })
    try {
      expect(await fetchUntil(`http://127.0.0.2:${publicPort}/`, 'managed-ok')).toBe('managed-ok')
    }
    finally {
      await daemon.stop()
    }
  }, 15_000)

  it('serves the service dashboard under the reserved prefix on its dedicated listener', async () => {
    const registryDir = path.join(rpxDir, 'registry.d')
    const publicPort = 18651
    const appDir = path.join(rpxDir, 'app')
    await fsp.mkdir(appDir, { recursive: true })
    const fixture = path.join(appDir, 'server.ts')
    await fsp.writeFile(fixture, "Bun.serve({ hostname: '127.0.0.1', port: Number(process.env.PORT), fetch: req => new Response('managed-ok:' + new URL(req.url).pathname) })")
    await upsertManagedEntry({
      id: 'dash-on-dedicated', command: [process.execPath, fixture], cwd: appDir, generation: 1,
      createdAt: new Date().toISOString(), upstreamPort: publicPort, idleTimeoutMs: 0,
      listen: { protocol: 'http', address: '127.0.0.2', port: 'upstream' }, source: 'registry',
    }, registryDir)

    const daemon = await runDaemon({
      rpxDir, registryDir, https: false, httpPort: 0, hostname: '127.0.0.1', onDemand: true, gcIntervalMs: 60_000, verbose: false,
    })
    try {
      const panel = await fetch(`http://127.0.0.2:${publicPort}/__rpx__/status.json`)
      expect(panel.status).toBe(200)
      const body = await panel.json() as { host?: string }
      expect(body.host).toBeDefined()
      // Normal paths still proxy to the upstream.
      expect(await fetchUntil(`http://127.0.0.2:${publicPort}/`, 'managed-ok:/')).toBe('managed-ok:/')
    }
    finally {
      await daemon.stop()
    }
  }, 15_000)

  it('serves a dedicated HTTPS listener with a local-CA IP certificate', async () => {
    const registryDir = path.join(rpxDir, 'registry.d')
    const publicPort = 18644
    const upstreamPort = 18645
    const appDir = path.join(rpxDir, 'app')
    await fsp.mkdir(appDir, { recursive: true })
    const fixture = path.join(appDir, 'server.ts')
    await fsp.writeFile(fixture, "Bun.serve({ hostname: '127.0.0.1', port: Number(process.env.PORT), fetch: () => new Response('https-ok') })")
    await upsertManagedEntry({
      id: 'managed-https', command: [process.execPath, fixture], cwd: appDir, generation: 1,
      createdAt: new Date().toISOString(), upstreamPort, idleTimeoutMs: 0,
      listen: { protocol: 'https', address: '127.0.0.2', port: publicPort }, source: 'registry',
    }, registryDir)

    const daemon = await runDaemon({
      rpxDir, registryDir, https: false, httpPort: 0, hostname: '127.0.0.1', onDemand: true, gcIntervalMs: 60_000, verbose: false,
    })
    try {
      expect(await fetchUntil(`https://127.0.0.2:${publicPort}/`, 'https-ok', 8000, { rejectUnauthorized: false })).toBe('https-ok')
    }
    finally {
      await daemon.stop()
    }
  }, 15_000)

  it('boots and proxies a config-only service through its dedicated HTTP listener', async () => {
    const registryDir = path.join(rpxDir, 'registry.d')
    const publicPort = 18642
    const upstreamPort = 18643
    const appDir = path.join(rpxDir, 'app')
    await fsp.mkdir(appDir, { recursive: true })
    const fixture = path.join(appDir, 'server.ts')
    await fsp.writeFile(fixture, "Bun.serve({ hostname: '127.0.0.1', port: Number(process.env.PORT), fetch: () => new Response('config-ok') })")

    const inputs = await expandConfigServiceInputs(path.join(rpxDir, 'rpx.config.ts'), {
      config: { sites: [{
        id: 'config-http', dir: appDir, command: [process.execPath, fixture], upstreamPort, idleTimeoutMs: 0,
        listen: { protocol: 'http', address: '127.0.0.2', port: publicPort },
      }] },
    })
    await createPersistentService({ ...inputs[0]!, uid: 'c'.repeat(32), kind: 'managed', persistence: 'persistent', generation: 1, createdAt: new Date().toISOString() }, { dir: registryDir })
    const daemon = await runDaemon({
      rpxDir, registryDir, https: false, httpPort: 0, hostname: '127.0.0.1', onDemand: true, gcIntervalMs: 60_000, verbose: false,
    })
    try {
      expect(await fetchUntil(`http://127.0.0.2:${publicPort}/`, 'config-ok')).toBe('config-ok')
    }
    finally {
      await daemon.stop()
    }
  }, 15_000)

  it('runs dedicated listeners only when machine config disables the shared 80/443 gateway', async () => {
    const registryDir = path.join(rpxDir, 'registry.d')
    const appDir = path.join(rpxDir, 'app')
    await fsp.mkdir(appDir, { recursive: true })
    const fixture = path.join(appDir, 'server.ts')
    await fsp.writeFile(fixture, "Bun.serve({ hostname: '127.0.0.1', port: Number(process.env.PORT), fetch: () => new Response('ip-port-ok') })")
    await fsp.writeFile(path.join(rpxDir, 'config.json'), JSON.stringify({
      daemon: { httpPort: 0, httpsPort: 0, listenPortStart: 24010 },
    }))
    await upsertManagedEntry({
      id: 'no-gateway', command: [process.execPath, fixture], cwd: appDir, generation: 1,
      createdAt: new Date().toISOString(), upstreamPort: 18651, idleTimeoutMs: 0,
      listen: { protocol: 'http', address: '127.0.0.1', port: 'auto' }, source: 'registry',
    }, registryDir)

    const daemon = await runDaemon({
      rpxDir, registryDir, hostname: '127.0.0.1', onDemand: true, gcIntervalMs: 60_000, verbose: false,
    })
    try {
      const state = await readDaemonState(rpxDir)
      expect(state?.sharedGatewayPort).toBeNull()
      expect(state?.sharedPorts ?? []).toEqual([])
      expect(state?.listenPortStart).toBe(24010)
      // Dedicated listener still serves the app.
      expect(await fetchUntil('http://127.0.0.1:24010/', 'ip-port-ok')).toBe('ip-port-ok')
    }
    finally {
      await daemon.stop()
    }
  }, 15_000)

  it('rejects a hostname (--to) ephemeral service when the shared gateway is disabled', async () => {
    const registryDir = path.join(rpxDir, 'registry.d')
    await fsp.writeFile(path.join(rpxDir, 'config.json'), JSON.stringify({
      daemon: { httpPort: 0, httpsPort: 0 },
    }))
    const daemon = await runDaemon({
      rpxDir, registryDir, hostname: '127.0.0.1', onDemand: true, gcIntervalMs: 60_000, verbose: false,
    })
    try {
      const state = await readDaemonState(rpxDir)
      const request = await writeControlRequest({
        controlDir: path.join(rpxDir, 'control.d'), daemonInstanceId: state!.instanceId, action: 'create-ephemeral',
        definition: { cwd: rpxDir, command: ['false'], idleTimeoutMs: 30, checkCwdOnIdle: false, listen: { protocol: 'http' as const, address: '127.0.0.1', port: 'auto' as const }, to: 'hosted.localhost' },
      })
      const result = await waitForControlResult(request, path.join(rpxDir, 'control.d'), { timeoutMs: 3000, pollMs: 10 })
      expect(result.outcome).toBe('rejected')
      expect(result.error?.code).toBe('shared-gateway-unavailable')
      expect(result.error?.message).toMatch(/shared HTTPS gateway/i)
    }
    finally { await daemon.stop() }
  })
})

describe('uid daemon composition', () => {
  const uid = 'a'.repeat(32)
  const record = (overrides: Partial<PersistentServiceRecord> = {}): PersistentServiceRecord => ({
    uid, kind: 'managed', persistence: 'persistent', cwd: rpxDir, cwdKey: null,
    command: ['fixture'], idleTimeoutMs: 0, checkCwdOnIdle: false, upstreamPort: 19001,
    generation: 1, createdAt: new Date().toISOString(), listen: { protocol: 'http', address: '127.0.0.1', port: 'auto' }, ...overrides,
  })
  const definition = () => ({ cwd: rpxDir, command: ['fixture'], idleTimeoutMs: 30, checkCwdOnIdle: false, listen: { protocol: 'http' as const, address: '127.0.0.1', port: 'auto' as const } })

  async function harness(options: { beforeBind?: () => Promise<void>, probePort?: () => Promise<boolean>, failProtocol?: () => boolean, failLaunch?: () => boolean, failClose?: () => boolean, beforeSignal?: () => void, discoveredPort?: number, discoverUpstreams?: () => Promise<Array<{ port: number, kind: 'web' | 'json' | 'other' }>>, pickPort?: (preferred: number) => Promise<number> } = {}) {
    const events: string[] = []
    let launches = 0
    const exits: Array<(code: number) => void> = []
    let nextPort = 24000
    const sockets = new Map<number, { uid: string, protocol: string, fetch: (req: Request) => Promise<Response | undefined> }>()
    const daemon = await runDaemon({
      rpxDir, registryDir: path.join(rpxDir, 'registry.d'), https: false, httpPort: 0, hostname: '127.0.0.1', onDemand: true,
      listenerFactory: async (serviceUid, target, fetchHandler) => {
        events.push(`bind:${target.protocol}:${target.resolvedPort}`)
        await options.beforeBind?.()
        if (options.failProtocol?.() && target.protocol === 'https') throw new Error('injected bind failure')
        if (sockets.has(target.resolvedPort!)) throw new Error('socket busy')
        sockets.set(target.resolvedPort!, { uid: serviceUid, protocol: target.protocol!, fetch: fetchHandler })
        return { target, close: () => { events.push(`close:${target.protocol}:${target.resolvedPort}`); sockets.delete(target.resolvedPort!); if (options.failClose?.()) throw new Error('injected close failure') } }
      },
      listenerTargetDeps: { pickPort: async () => ++nextPort },
      supervisorOptions: {
        pickPort: options.pickPort,
        launcher: () => {
          launches++
          if (options.failLaunch?.()) throw new Error('injected launch failure')
          let exit!: (code: number) => void
          const exited = new Promise<number>(resolve => { exit = resolve })
          exits.push(exit)
          return { pid: process.pid, exited, stop: signal => { options.beforeSignal?.(); events.push(`signal:${signal}`); exit(0) } }
        },
        discoverPorts: async () => [options.discoveredPort ?? 19001],
        ...(options.discoverUpstreams ? { discoverUpstreams: options.discoverUpstreams, upstreamSettleMs: 20 } : {}),
        probePort: options.probePort ?? (async () => true), reapIntervalMs: 10, pollIntervalMs: 1, restartDelayMs: 0,
      },
    } as DaemonOptions)
    const state = (await readDaemonState(rpxDir))!
    const controlDir = path.join(rpxDir, 'control.d')
    await fsp.mkdir(controlDir, { recursive: true })
    const send = async (input: Omit<WriteControlRequestOptions, 'controlDir' | 'daemonInstanceId'>) => {
      const request = await writeControlRequest({ ...input, controlDir, daemonInstanceId: state.instanceId } as WriteControlRequestOptions)
      return waitForControlResult(request, controlDir, { timeoutMs: 2000, pollMs: 5 })
    }
    return { daemon, events, sockets, send, state, controlDir, exits, launches: () => launches }
  }

  it('proxies the HTML upstream when a managed command opens several HTTP ports', async () => {
    const dir = path.join(rpxDir, 'registry.d')
    await createPersistentService(record({ upstreamPort: undefined }), { dir })
    const h = await harness({
      discoverUpstreams: async () => [{ port: 5678, kind: 'other' }, { port: 8000, kind: 'web' }],
    })
    try {
      expect((await h.send({ action: 'start', uid, generation: 1 })).outcome).toBe('applied')
      const status = await h.send({ action: 'status' })
      const service = status.status?.services?.find(item => item.uid === uid)
      expect(service?.from).toBe('127.0.0.1:8000')
      expect(h.daemon.listSites()[0]?.ports).toEqual({ PORT: 8000 })
    }
    finally { await h.daemon.stop() }
  })

  it('answers status and stop during readiness without replaying an in-flight request', async () => {
    const dir = path.join(rpxDir, 'registry.d')
    await createPersistentService(record(), { dir })
    const h = await harness({ probePort: async () => false })
    try {
      const request = await writeControlRequest({ controlDir: h.controlDir, daemonInstanceId: h.state.instanceId, action: 'start', uid, generation: 1, requestId: () => 'slow-start' })
      await eventually(() => h.daemon.listSites()[0]?.state === 'starting')
      const status = await h.send({ action: 'status' })
      expect(status.status?.services?.[0]?.state).toBe('starting')
      expect(await readControlResult(request, h.controlDir)).toBeNull()
      const conflict = await h.send({ action: 'restart', uid, generation: 1 } as WriteControlRequestOptions)
      expect(conflict).toMatchObject({ outcome: 'rejected', error: { code: 'service-operation-in-progress' } })
      expect((await h.send({ action: 'stop', uid, generation: 1 } as WriteControlRequestOptions)).outcome).toBe('applied')
      const result = await waitForControlResult(request, h.controlDir, { timeoutMs: 2000, pollMs: 5 })
      expect(result.outcome).toBe('rejected')
      expect(await h.send({ action: 'start', uid, generation: 1, requestId: () => 'slow-start' } as WriteControlRequestOptions)).toEqual(result)
      expect(h.launches()).toBe(1)
      expect(h.daemon.listSites()[0]?.state).toBe('sleeping')
    }
    finally { await h.daemon.stop() }
  })

  it('rejects ephemeral launch failure instead of acknowledging an applied failed service', async () => {
    const h = await harness({ failLaunch: () => true })
    try {
      const result = await h.send({ action: 'create-ephemeral', definition: definition() } as WriteControlRequestOptions)
      expect(result.outcome).toBe('rejected')
      expect(h.daemon.listSites()[0]?.state).toBe('failed')
    }
    finally { await h.daemon.stop() }
  })

  it('creates once, returns uid and listener URL fields, sleeps, wakes and explicitly deletes ephemeral state', async () => {
    const h = await harness()
    try {
      const input = { action: 'create-ephemeral' as const, definition: definition(), requestId: () => 'create-once' }
      const result = await h.send(input)
      expect(result.outcome).toBe('applied')
      expect(h.state.startupTimeoutMs).toBe(120_000)
      expect(result.service?.state).toBe('running')
      expect(result.service?.uid).toMatch(/^[a-f0-9]{32}$/)
      expect(result.service?.id).toBeUndefined()
      expect(result.service?.publicUrl).toBe('http://127.0.0.1:24001')
      expect(result.service?.listen).toMatchObject({ protocol: 'http', resolvedAddress: '127.0.0.1', resolvedPort: 24001 })
      expect(await h.send(input)).toEqual(result)
      expect(h.launches()).toBe(1)
      const ephemeralUid = result.service!.uid
      await eventually(() => h.daemon.listSites().some(site => site.uid === ephemeralUid && site.state === 'sleeping'))
      const status = await h.send({ action: 'status' })
      expect(status.status?.services).toContainEqual(expect.objectContaining({ uid: ephemeralUid, state: 'sleeping', persistence: 'ephemeral' }))
      expect((await readEphemeralClaims(rpxDir, h.state.instanceId))?.claims).toHaveLength(1)
      await h.sockets.get(24001)!.fetch(new Request('http://127.0.0.1:24001/'))
      expect(h.launches()).toBe(2)
      expect((await h.send({ action: 'stop', uid: ephemeralUid, generation: 1 } as WriteControlRequestOptions)).outcome).toBe('applied')
      expect(h.sockets.size).toBe(0)
      expect(h.daemon.listSites()).toEqual([])
      expect((await readEphemeralClaims(rpxDir, h.state.instanceId))?.claims).toEqual([])
      expect((await h.send({ action: 'start', uid: ephemeralUid, generation: 1 } as WriteControlRequestOptions)).outcome).toBe('rejected')
    }
    finally { await h.daemon.stop() }
  })

  it('explicitly deletes daemon-owned ephemeral state after an unexpected process exit', async () => {
    const upstream = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('ephemeral-live') })
    const h = await harness({ discoveredPort: upstream.port })
    try {
      const result = await h.send({ action: 'create-ephemeral', definition: { ...definition(), idleTimeoutMs: 0 } } as WriteControlRequestOptions)
      expect(result.outcome).toBe('applied')
      const ephemeralUid = result.service!.uid
      await eventually(() => h.daemon.listSites()[0]?.state === 'running')
      const listener = h.sockets.get(24001)!
      const request = new Request('http://127.0.0.1:24001/')
      expect(await (await listener.fetch(request))!.text()).toBe('ephemeral-live')
      h.exits[0]!(1)
      await eventually(() => h.daemon.listSites().length === 0)
      const crashed = await h.send({ action: 'status' })
      expect(crashed.status?.services).toContainEqual(expect.objectContaining({ uid: ephemeralUid, state: 'sleeping' }))
      expect(crashed.status?.services?.[0]?.from).toBeUndefined()
      expect(h.sockets.size).toBe(1)
      expect((await readEphemeralClaims(rpxDir, h.state.instanceId))?.claims).toHaveLength(1)
      expect((await h.send({ action: 'stop', uid: ephemeralUid, generation: 1 } as WriteControlRequestOptions)).outcome).toBe('applied')
      const stopped = await h.send({ action: 'status' })
      expect(stopped.status?.services).toEqual([])
      expect(stopped.status?.listeners).toEqual([])
      expect(h.daemon.listSites()).toEqual([])
      expect(h.sockets.size).toBe(0)
      expect((await readEphemeralClaims(rpxDir, h.state.instanceId))?.claims).toEqual([])
      expect(await readEntry(ephemeralUid, path.join(rpxDir, 'registry.d'))).toBeNull()
      expect(await (await listener.fetch(request))!.text()).not.toBe('ephemeral-live')
      expect(h.launches()).toBe(1)
      expect((await h.send({ action: 'start', uid: ephemeralUid, generation: 1 } as WriteControlRequestOptions)).outcome).toBe('rejected')
      expect(h.launches()).toBe(1)
    }
    finally { await h.daemon.stop(); upstream.stop(true) }
  })

  for (const derived of [false, true]) {
    it(`preserves configured path rewrites on readiness with ${derived ? 'overlapping' : 'no'} generated rewrites`, async () => {
      const dir = path.join(rpxDir, 'registry.d')
      const upstream = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: req => new Response(`default:${new URL(req.url).pathname}`) })
      const configured = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: req => new Response(`configured:${new URL(req.url).pathname}`) })
      const explicit = [{ from: '/api', to: `127.0.0.1:${configured.port}`, stripPrefix: true }]
      await createPersistentService(record({
        upstreamPort: upstream.port, pathRewrites: explicit,
        routes: [
          { path: '/', portEnv: 'PORT', readyGate: true },
          ...(derived ? [{ path: '/api', portEnv: 'PORT', stripPrefix: false }, { path: '/docs', portEnv: 'PORT', stripPrefix: true }] : []),
        ],
      }), { dir })
      const h = await harness()
      try {
        expect((await readEntry(uid, dir))?.pathRewrites).toStrictEqual(explicit)
        expect((await h.send({ action: 'start', uid, generation: 1 } as WriteControlRequestOptions)).outcome).toBe('applied')
        await eventually(() => h.daemon.listSites()[0]?.state === 'running')
        const status = await h.send({ action: 'status' })
        expect(status.status?.services?.[0]?.pathRewrites).toStrictEqual([
          ...explicit,
          ...(derived ? [{ from: '/docs', to: `127.0.0.1:${upstream.port}`, stripPrefix: true }] : []),
        ])
        const request = async (pathname: string) => (await h.sockets.get(24001)!.fetch(new Request(`http://127.0.0.1:24001${pathname}`)))!.text()
        expect(await request('/api/item')).toBe('configured:/item')
        expect(await request('/other')).toBe('default:/other')
        expect(await request('/docs/page')).toBe(derived ? 'default:/page' : 'default:/docs/page')
        expect((await readEntry(uid, dir))?.pathRewrites).toStrictEqual(explicit)
      }
      finally { await h.daemon.stop(); upstream.stop(true); configured.stop(true) }
    })
  }

  it('refreshes generated rewrite ports after restart while retaining explicit configuration', async () => {
    const dir = path.join(rpxDir, 'registry.d')
    const first = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('first-backend') })
    const second = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('second-backend') })
    const explicit = [{ from: '/api', to: `127.0.0.1:${first.port}`, stripPrefix: true }]
    await createPersistentService(record({ upstreamPort: undefined, pathRewrites: explicit, routes: [
      { path: '/', portEnv: 'PORT', readyGate: true },
      { path: '/docs', portEnv: 'DOCS_PORT', stripPrefix: true },
    ] }), { dir })
    let port = first.port!
    const h = await harness({ pickPort: async () => port })
    try {
      await h.send({ action: 'start', uid, generation: 1 } as WriteControlRequestOptions)
      await eventually(() => h.daemon.listSites()[0]?.state === 'running')
      port = second.port!
      await h.send({ action: 'restart', uid, generation: 1 } as WriteControlRequestOptions)
      await eventually(() => h.daemon.listSites()[0]?.state === 'running')
      const status = await h.send({ action: 'status' })
      expect(status.status?.services?.[0]?.pathRewrites).toStrictEqual([
        ...explicit, { from: '/docs', to: `127.0.0.1:${second.port}`, stripPrefix: true },
      ])
      const request = async (pathname: string) => (await h.sockets.get(24001)!.fetch(new Request(`http://127.0.0.1:24001${pathname}`)))!.text()
      expect(await request('/docs/page')).toBe('second-backend')
      expect(await request('/api/item')).toBe('first-backend')
    }
    finally { await h.daemon.stop(); first.stop(true); second.stop(true) }
  })

  it('skips claimed fixed ports instead of rejecting an automatic allocation', async () => {
    await createPersistentService(record({ listen: { protocol: 'http', address: '127.0.0.1', port: 24001 } }), { dir: path.join(rpxDir, 'registry.d') })
    const h = await harness()
    try {
      const result = await h.send({ action: 'create-ephemeral', definition: definition() } as WriteControlRequestOptions)
      expect(result.outcome).toBe('applied')
      expect(result.service?.listen).toMatchObject({ resolvedPort: 24002 })
    }
    finally { await h.daemon.stop() }
  })

  it('serializes ephemeral allocation with registry claims and rejects fixed collisions', async () => {
    const h = await harness()
    try {
      const results = await Promise.all([h.send({ action: 'create-ephemeral', definition: definition() } as WriteControlRequestOptions), h.send({ action: 'create-ephemeral', definition: definition() } as WriteControlRequestOptions)])
      expect(results.map(result => result.outcome)).toEqual(['applied', 'applied'])
      const claims = (await readEphemeralClaims(rpxDir, h.state.instanceId))!.claims
      expect(claims.map(claim => claim.port).sort()).toEqual([24001, 24002])
      await expect(createPersistentService(record({ listen: { protocol: 'http', address: '127.0.0.1', port: 24001 } }), {
        dir: path.join(rpxDir, 'registry.d'), externalClaims: claims.map(claim => ({ kind: 'listener', ...claim })),
      })).rejects.toThrow(/conflict/)
    }
    finally { await h.daemon.stop() }
  })

  it('rejects malformed and stale requests without starving subsequent actions or replaying claimed creates', async () => {
    const h = await harness()
    try {
      await fsp.writeFile(path.join(h.controlDir, 'broken.request.json'), '{')
      const request = await writeControlRequest({ controlDir: h.controlDir, daemonInstanceId: h.state.instanceId, action: 'create-ephemeral', definition: definition() })
      await claimControlRequestExecution(h.controlDir, request)
      expect((await waitForControlResult(request, h.controlDir, { timeoutMs: 2000 })).outcome).toBe('rejected')
      expect((await h.send({ action: 'start', uid, generation: 9 } as WriteControlRequestOptions)).outcome).toBe('rejected')
      expect((await h.send({ action: 'status' })).outcome).toBe('applied')
      expect(h.launches()).toBe(0)
      expect(await fsp.readdir(h.controlDir)).toContain('broken.request.malformed.json')
    }
    finally { await h.daemon.stop() }
  })

  it('wakes a stopped shared-host service instead of leaving it stuck on the starting page', async () => {
    const dir = path.join(rpxDir, 'registry.d')
    await createPersistentService(record({ to: 'wake.localhost', listen: undefined }), { dir })
    const h = await harness()
    try {
      await h.send({ action: 'start', uid, generation: 1 } as WriteControlRequestOptions)
      await eventually(() => h.daemon.listSites()[0]?.state === 'running')
      await h.send({ action: 'stop', uid, generation: 1 } as WriteControlRequestOptions)
      expect(h.daemon.listSites()[0]?.state).toBe('sleeping')
      const response = await fetch(`http://127.0.0.1:${h.daemon.httpPort}/`, { headers: { host: 'wake.localhost' } })
      await response.text()
      expect(h.launches()).toBe(2)
    }
    finally { await h.daemon.stop() }
  })

  it('keeps a sleeping replacement asleep and restarts a running watcher generation exactly once', async () => {
    const dir = path.join(rpxDir, 'registry.d')
    const old = record()
    await createPersistentService(old, { dir })
    const h = await harness()
    try {
      const second = await replacePersistentService(uid, 1, { ...old, command: ['second'] }, { dir })
      await eventually(() => h.sockets.size === 1)
      await new Promise(resolve => setTimeout(resolve, 250))
      expect(h.launches()).toBe(0)
      expect((await h.send({ action: 'start', uid, generation: 2 } as WriteControlRequestOptions)).outcome).toBe('applied')
      await eventually(() => h.daemon.listSites()[0]?.state === 'running')
      await replacePersistentService(uid, 2, { ...second, command: ['third'] }, { dir })
      await eventually(() => h.launches() === 2 && h.daemon.listSites()[0]?.state === 'running')
      expect(h.sockets.has(24001)).toBe(true)
      const status = await h.send({ action: 'status' })
      expect(status.status?.services).toContainEqual(expect.objectContaining({ uid, generation: 3, command: ['third'], state: 'running' }))
    }
    finally { await h.daemon.stop() }
  })

  it('preserves the authoritative static upstream when replacing a running managed generation', async () => {
    const dir = path.join(rpxDir, 'registry.d')
    const upstream = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('converted-static') })
    const old = record({ to: 'converted.localhost', listen: undefined })
    await createPersistentService(old, { dir })
    const h = await harness()
    try {
      await h.send({ action: 'start', uid, generation: 1 } as WriteControlRequestOptions)
      await eventually(() => h.daemon.listSites()[0]?.state === 'running')
      await replacePersistentService(uid, 1, { ...old, kind: 'static', command: undefined, from: `127.0.0.1:${upstream.port}` }, { dir })
      await eventually(() => h.daemon.listSites().length === 0)
      expect((await readEntry(uid, dir))?.from).toBe(`127.0.0.1:${upstream.port}`)
      expect(await (await fetch(`http://127.0.0.1:${h.daemon.httpPort}/`, { headers: { host: 'converted.localhost' } })).text()).toBe('converted-static')
    }
    finally { await h.daemon.stop(); upstream.stop(true) }
  })

  it('stops static routes only through detach and does not let the watcher reattach them', async () => {
    const dir = path.join(rpxDir, 'registry.d')
    const upstream = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('static-live') })
    await createPersistentService(record({ kind: 'static', command: undefined, listen: undefined, to: 'static.localhost', from: `127.0.0.1:${upstream.port}` }), { dir })
    const h = await harness()
    const request = () => fetch(`http://127.0.0.1:${h.daemon.httpPort}/`, { headers: { host: 'static.localhost' } })
    try {
      expect(await (await request()).text()).toBe('static-live')
      for (const action of ['start', 'stop', 'restart'] as const)
        expect((await h.send({ action, uid, generation: 1 } as WriteControlRequestOptions)).outcome).toBe('rejected')
      expect((await h.send({ action: 'detach', uid, generation: 1 } as WriteControlRequestOptions)).outcome).toBe('applied')
      expect((await request()).status).toBe(404)
      expect((await h.send({ action: 'detach', uid, generation: 1 } as WriteControlRequestOptions)).outcome).toBe('applied')
      expect(h.launches()).toBe(0)
    }
    finally { await h.daemon.stop(); upstream.stop(true) }
  })

  it('does not discover projects without daemon.onDemand', async () => {
    const projectRoot = path.join(rpxDir, 'projects')
    const projectDir = path.join(projectRoot, 'ghost')
    await fsp.mkdir(projectDir, { recursive: true })
    await fsp.writeFile(path.join(projectDir, 'package.json'), JSON.stringify({ scripts: { dev: 'serve' } }))
    let launches = 0
    const daemon = await runDaemon({
      rpxDir, https: false, httpPort: 0, hostname: '127.0.0.1', onDemand: true,
      supervisorOptions: { launcher: () => { launches++; throw new Error('must not launch') } },
    })
    try {
      const response = await fetch(`http://127.0.0.1:${daemon.httpPort}/`, { headers: { host: 'ghost.localhost' } })
      expect(response.status).toBe(404)
      expect(launches).toBe(0)
      expect(daemon.listSites()).toEqual([])
    }
    finally { await daemon.stop() }
  })

  it('tolerates a missing discovery root without launching a service', async () => {
    await writeMachineConfig({
      onDemand: { roots: [path.join(rpxDir, 'missing-root')] },
    })
    let launches = 0
    const daemon = await runDaemon({
      rpxDir, https: false, httpPort: 0, hostname: '127.0.0.1', onDemand: true,
      supervisorOptions: { launcher: () => { launches++; throw new Error('must not launch') } },
    })
    try {
      const response = await fetch(`http://127.0.0.1:${daemon.httpPort}/`, { headers: { host: 'ghost.localhost' } })
      expect(response.status).toBe(404)
      expect(launches).toBe(0)
    }
    finally { await daemon.stop() }
  })

  it('keeps a registry route ahead of a same-name discovered project', async () => {
    const projectRoot = path.join(rpxDir, 'projects')
    const projectDir = path.join(projectRoot, 'web')
    await fsp.mkdir(projectDir, { recursive: true })
    await fsp.writeFile(path.join(projectDir, 'package.json'), JSON.stringify({ scripts: { dev: 'serve' } }))
    await writeMachineConfig({ onDemand: { roots: [projectRoot], tlds: ['localhost'] } })
    const upstream = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('registry-wins') })
    await createPersistentService(record({
      kind: 'static',
      command: undefined,
      listen: undefined,
      to: 'web.localhost',
      from: `127.0.0.1:${upstream.port}`,
    }), { dir: path.join(rpxDir, 'registry.d') })
    let launches = 0
    const daemon = await runDaemon({
      rpxDir, https: false, httpPort: 0, hostname: '127.0.0.1', onDemand: true,
      supervisorOptions: { launcher: () => { launches++; throw new Error('must not launch') } },
    })
    try {
      const response = await fetch(`http://127.0.0.1:${daemon.httpPort}/`, { headers: { host: 'web.localhost' } })
      expect(await response.text()).toBe('registry-wins')
      expect(launches).toBe(0)
    }
    finally { await daemon.stop(); upstream.stop(true) }
  })

  it('lets no-on-demand override configured discovery without changing config', async () => {
    const projectRoot = path.join(rpxDir, 'projects')
    const projectDir = path.join(projectRoot, 'disabled')
    await fsp.mkdir(projectDir, { recursive: true })
    await fsp.writeFile(path.join(projectDir, 'package.json'), JSON.stringify({ scripts: { dev: 'serve' } }))
    await writeMachineConfig({ onDemand: { roots: [projectRoot], tlds: ['localhost'] } })
    let launches = 0
    const daemon = await runDaemon({
      rpxDir, https: false, httpPort: 0, hostname: '127.0.0.1', onDemand: false,
      supervisorOptions: { launcher: () => { launches++; throw new Error('must not launch') } },
    })
    try {
      const response = await fetch(`http://127.0.0.1:${daemon.httpPort}/`, { headers: { host: 'disabled.localhost' } })
      expect(response.status).toBe(404)
      expect(launches).toBe(0)
      await expect(fsp.access(path.join(rpxDir, 'daemon.state.json'))).rejects.toThrow()
      expect(JSON.parse(await fsp.readFile(path.join(rpxDir, 'config.json'), 'utf8'))).toEqual({
        daemon: { onDemand: { roots: [projectRoot], tlds: ['localhost'] } },
      })
    }
    finally { await daemon.stop() }
  })

  it('publishes the machine startup timeout for every managed-service control request', async () => {
    await writeMachineConfig({ startupTimeoutMs: 25 })
    const h = await harness()
    try {
      expect(h.state.startupTimeoutMs).toBe(25)
      const result = await h.send({ action: 'create-ephemeral', definition: definition() } as WriteControlRequestOptions)
      expect(result.outcome).toBe('applied')
      expect((await readDaemonState(rpxDir))?.startupTimeoutMs).toBe(25)
    }
    finally { await h.daemon.stop() }
  })

  it('keeps directory discovery available alongside registry-managed services', async () => {
    const projectRoot = path.join(rpxDir, 'projects')
    const projectDir = path.join(projectRoot, 'discovered')
    await fsp.mkdir(projectDir, { recursive: true })
    await fsp.writeFile(path.join(projectDir, 'package.json'), JSON.stringify({ scripts: { dev: 'serve' } }))
    await writeMachineConfig({ onDemand: { roots: [projectRoot], tlds: ['localhost'] } })
    const upstream = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('discovered-live') })
    let launches = 0
    let exit!: (code: number) => void
    const exited = new Promise<number>(resolve => { exit = resolve })
    const daemon = await runDaemon({
      rpxDir, https: false, httpPort: 0, hostname: '127.0.0.1', onDemand: true,
      supervisorOptions: {
        launcher: () => { launches++; return { pid: process.pid, exited, stop: () => exit(0) } },
        discoverPorts: async () => [upstream.port!], probePort: async () => true,
      },
    })
    try {
      const url = 'http://127.0.0.1:' + daemon.httpPort + '/'
      const first = await fetch(url, { headers: { host: 'discovered.localhost' } })
      expect(first.status).toBe(503)
      await eventually(() => daemon.listSites().some(site => site.host === 'discovered.localhost' && site.state === 'running'))
      expect(daemon.listSites()).toContainEqual(expect.objectContaining({
        host: 'discovered.localhost', state: 'running', source: 'discovered',
      }))
      expect(launches).toBe(1)
    }
    finally { await daemon.stop(); upstream.stop(true) }
  })

  it('publishes every discovered route with its own upstream and strip rule', async () => {
    const projectRoot = path.join(rpxDir, 'projects')
    const projectDir = path.join(projectRoot, 'stack')
    await fsp.mkdir(projectDir, { recursive: true })
    await fsp.writeFile(path.join(projectDir, 'package.json'), JSON.stringify({ dependencies: { '@stacksjs/foo': '1' } }))
    await writeMachineConfig({ onDemand: { roots: [projectRoot], tlds: ['localhost'] } })
    let exit!: (code: number) => void
    const exited = new Promise<number>(resolve => { exit = resolve })
    let nextPort = 26000
    const daemon = await runDaemon({
      rpxDir, https: false, httpPort: 0, hostname: '127.0.0.1', onDemand: true,
      supervisorOptions: {
        launcher: () => ({ pid: process.pid, exited, stop: () => exit(0) }),
        pickPort: async () => ++nextPort, probePort: async () => true,
      },
    })
    try {
      await fetch(`http://127.0.0.1:${daemon.httpPort}/`, { headers: { host: 'stack.localhost' } })
      await eventually(() => daemon.listSites().some(site => site.host === 'stack.localhost' && site.state === 'running'))
      const state = (await readDaemonState(rpxDir))!
      const request = await writeControlRequest({ controlDir: path.join(rpxDir, 'control.d'), daemonInstanceId: state.instanceId, action: 'status' })
      const service = (await waitForControlResult(request, path.join(rpxDir, 'control.d'), { timeoutMs: 2000, pollMs: 5 })).status?.services?.find(service => service.to === 'stack.localhost')
      expect(service?.pathRewrites).toEqual([
        expect.objectContaining({ from: '/api', stripPrefix: false }),
        expect.objectContaining({ from: '/docs', stripPrefix: true }),
      ])
    }
    finally { await daemon.stop() }
  })

  it('finishes shutdown cleanup and reports listener close errors without leaving daemon state', async () => {
    const h = await harness({ failClose: () => true })
    await h.send({ action: 'create-ephemeral', definition: { ...definition(), idleTimeoutMs: 0 } } as WriteControlRequestOptions)
    await h.send({ action: 'create-ephemeral', definition: { ...definition(), idleTimeoutMs: 0 } } as WriteControlRequestOptions)
    await expect(h.daemon.stop()).rejects.toThrow(/close failure/)
    expect(h.sockets.size).toBe(0)
    expect(await readDaemonState(rpxDir)).toBeNull()
    expect(await readEphemeralClaims(rpxDir, h.state.instanceId)).toBeNull()
    await h.daemon.done
  })

  it('drops ephemeral state and claims on shutdown and daemon restart', async () => {
    const h = await harness()
    const result = await h.send({ action: 'create-ephemeral', definition: definition() } as WriteControlRequestOptions)
    expect(result.outcome).toBe('applied')
    await h.daemon.stop()
    expect(h.events.findIndex(event => event.startsWith('signal:'))).toBeLessThan(h.events.findIndex(event => event.startsWith('close:')))
    expect(await readEphemeralClaims(rpxDir, h.state.instanceId)).toBeNull()
    expect(await readDaemonState(rpxDir)).toBeNull()
    const next = await harness()
    try {
      expect((await next.send({ action: 'status' })).status?.services).toEqual([])
      expect((await next.send({ action: 'start', uid: result.service!.uid, generation: 1 } as WriteControlRequestOptions)).outcome).toBe('rejected')
    }
    finally { await next.daemon.stop() }
  })

  for (const sharedRoute of [false, true]) {
  it(`removes ${sharedRoute ? 'shared' : 'dedicated'} routes before the locked runtime clear and signal barrier`, async () => {
    const dir = path.join(rpxDir, 'registry.d')
    const upstream = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('barrier-upstream') })
    await createPersistentService(record({ upstreamPort: upstream.port, ...(sharedRoute ? { to: 'barrier.localhost', listen: undefined } : {}) }), { dir })
    const order: string[] = []
    const h = await harness({ beforeSignal: () => {
      const persisted = JSON.parse(readFileSync(path.join(dir, `${uid}.json`), 'utf8'))
      expect(persisted.from).toBeUndefined()
      order.push(`runtime-cleared:${uid}`, `signal:SIGTERM:${uid}`)
    } })
    let release!: () => void
    try {
      expect((await h.send({ action: 'start', uid, generation: 1 } as WriteControlRequestOptions)).outcome).toBe('applied')
      await eventually(() => h.daemon.listSites()[0]?.state === 'running')
      const dedicated = sharedRoute
        ? () => fetch(`http://127.0.0.1:${h.daemon.httpPort}/`, { headers: { host: 'barrier.localhost' } })
        : h.sockets.get(24001)!.fetch
      expect(await (await dedicated(new Request('http://127.0.0.1:24001/')))!.text()).toBe('barrier-upstream')
      let locked!: () => void
      const acquired = new Promise<void>(resolve => { locked = resolve })
      const lock = withRegistryTransaction({ dir }, async () => {
        locked()
        await new Promise<void>(resolve => { release = resolve })
      })
      await acquired
      const pending = h.send({ action: 'stop', uid, generation: 1 } as WriteControlRequestOptions)
      await eventually(async () => {
        const response = await dedicated(new Request('http://127.0.0.1:24001/'))
        return await response!.text() !== 'barrier-upstream'
      })
      order.push(`route-removed:${uid}`)
      expect(JSON.parse(readFileSync(path.join(dir, `${uid}.json`), 'utf8')).from).toBeDefined()
      release()
      await lock
      expect((await pending).outcome).toBe('applied')
      expect(order).toEqual([`route-removed:${uid}`, `runtime-cleared:${uid}`, `signal:SIGTERM:${uid}`])
    }
    finally { release?.(); await h.daemon.stop(); upstream.stop(true) }
  }, 10000)
  }

  it('runs all persistent lifecycle actions by uid, clearing disk runtime before SIGTERM', async () => {
    const dir = path.join(rpxDir, 'registry.d')
    await createPersistentService(record(), { dir })
    const h = await harness({ beforeSignal: () => {
      const persisted = JSON.parse(readFileSync(path.join(dir, `${uid}.json`), 'utf8'))
      expect(persisted.from).toBeUndefined()
      expect(persisted.pid).toBeUndefined()
    } })
    try {
      for (const action of ['start', 'restart', 'stop', 'start', 'detach'] as const) {
        const result = await h.send({ action, uid, generation: 1 } as WriteControlRequestOptions)
        expect(result.outcome).toBe('applied')
        if (action === 'start' || action === 'restart') await eventually(() => h.daemon.listSites().some(site => site.uid === uid && site.state === 'running'))
      }
      expect(h.launches()).toBe(3)
      expect(h.sockets.size).toBe(0)
      expect(await readEntry(uid, dir)).not.toBeNull()
    }
    finally { await h.daemon.stop() }
  })

  for (const mode of ['hostname', 'listener'] as const) {
    for (const recovery of ['restart', 'watcher'] as const) {
      it(`recovers ${mode} reservations after uncertain control through ${recovery}`, async () => {
        const dir = path.join(rpxDir, 'registry.d')
        await createPersistentService(record(mode === 'hostname' ? { to: 'old.localhost', listen: false } : {}), { dir })
        let h = recovery === 'watcher' ? await harness() : undefined
        try {
          const result = await executeDefinitionCommand({ verb: 'start', uid, force: true, input: {
            ...definition(), ...(mode === 'hostname' ? { to: 'new.localhost', listen: undefined } : {}), command: ['replacement'],
          } }, { registryDir: dir, control: async () => { throw new Error('response lost') } })
          expect(result.ok).toBe(false)
          if (!h) {
            expect((await readEntry(uid, dir))?.pendingReplacement).toBeDefined()
            h = await harness()
          }
          await eventually(() => !JSON.parse(readFileSync(path.join(dir, `${uid}.json`), 'utf8')).pendingReplacement)
          expect((await readEntry(uid, dir))?.generation).toBe(2)
          await withRegistryTransaction({ dir }, async transaction => {
            await transaction.replace(uid, 2, record())
            await transaction.remove(uid, 3)
          })
          expect(await readEntry(uid, dir)).toBeNull()
        }
        finally { await h?.daemon.stop() }
      })
    }
  }

  it('rolls back a failed reserved listener during daemon restart without republishing stale runtime', async () => {
    const dir = path.join(rpxDir, 'registry.d')
    let staleRequests = 0
    const stale = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => { staleRequests++; return new Response('stale-upstream') } })
    await createPersistentService(record({ from: `127.0.0.1:${stale.port}`, pid: process.pid,
      listen: { protocol: 'http', address: '127.0.0.1', port: 'auto', resolvedAddress: '127.0.0.9', resolvedPort: 24445 },
    }), { dir })
    await withRegistryTransaction({ dir }, transaction => transaction.replace(uid, 1, record({ listen: { protocol: 'https', address: '127.0.0.1', port: 24444 } }), true))
    const h = await harness({ failProtocol: () => true })
    try {
      expect((await readEntry(uid, dir))?.generation).toBe(3)
      expect((await readEntry(uid, dir))?.pendingReplacement).toBeUndefined()
      expect(h.sockets.size).toBe(1)
      const restored = (await readEntry(uid, dir))!
      expect(restored.from).toBeUndefined()
      expect(restored.pid).toBeUndefined()
      expect(restored.listen).toMatchObject({ port: 'auto', resolvedAddress: '127.0.0.1', resolvedPort: 24001 })
      expect(h.daemon.listSites().every(site => site.state !== 'running')).toBe(true)
      const status = (await h.send({ action: 'status' })).status!.services![0]!
      expect(status.state).toBe('sleeping')
      expect(status.from).toBeUndefined()
      expect(status.pid).toBeUndefined()
      const response = await h.sockets.get(24001)!.fetch(new Request('http://127.0.0.1:24001/'))
      expect(await response!.text()).not.toBe('stale-upstream')
      expect(staleRequests).toBe(0)
      expect((await h.send({ action: 'start', uid, generation: 3 } as WriteControlRequestOptions)).outcome).toBe('applied')
      expect(h.daemon.listSites()[0]?.state).toBe('running')
      expect((await readEntry(uid, dir))?.from).toBe('127.0.0.1:19001')
    }
    finally { await h.daemon.stop(); stale.stop(true) }
  })

  for (const cleanup of ['replacement', 'removal'] as const) {
    it(`forgets failed listener generation after ${cleanup}`, async () => {
      const dir = path.join(rpxDir, 'registry.d')
      await createPersistentService(record(), { dir })
      let fail = true
      const h = await harness({ failProtocol: () => fail })
      try {
        const input = { ...definition(), id: 'new', listen: { protocol: 'https' as const, address: '127.0.0.1', port: 24444 } }
        expect((await executeDefinitionCommand({ verb: 'start', uid, force: true, input }, { registryDir: dir, rpxDir })).ok).toBe(false)
        fail = false
        if (cleanup === 'replacement') {
          expect((await executeDefinitionCommand({ verb: 'register', uid, force: true, input }, { registryDir: dir, rpxDir })).ok).toBe(true)
        }
        else {
          await withRegistryTransaction({ dir }, transaction => transaction.remove(uid, 3))
          await eventually(() => h.sockets.size === 0)
        }
        expect(await h.send({ action: 'start', uid, generation: 2 } as WriteControlRequestOptions)).toMatchObject({ outcome: 'rejected', error: { code: 'stale-service-generation' } })
      }
      finally { await h.daemon.stop() }
    })
  }

  for (const claim of ['id', 'hostname', 'listener'] as const) {
    it(`keeps the running service when a concurrent writer claims its old ${claim} during bind failure`, async () => {
      const dir = path.join(rpxDir, 'registry.d')
      const old = record(claim === 'listener'
        ? { id: 'old', listen: { protocol: 'http', address: '127.0.0.1', port: 24443 } }
        : { id: 'old', to: 'old.localhost', listen: false })
      await createPersistentService(old, { dir })
      let failing = false
      let entered!: () => void
      let release!: () => void
      const ready = new Promise<void>(resolve => { entered = resolve })
      const gate = new Promise<void>(resolve => { release = resolve })
      const h = await harness({ failProtocol: () => failing, beforeBind: async () => { if (failing) { entered(); await gate } } })
      try {
        await h.send({ action: 'start', uid, generation: 1 } as WriteControlRequestOptions)
        failing = true
        const replacement = executeDefinitionCommand({ verb: 'start', uid, force: true, input: {
          ...definition(), id: 'new', idleTimeoutMs: 0, listen: { protocol: 'https', address: '127.0.0.1', port: 24444 },
        } }, { registryDir: dir, rpxDir })
        await ready
        const competitor = createPersistentService(record({ uid: 'b'.repeat(32), id: claim === 'id' ? 'old' : 'competitor',
          to: claim === 'hostname' ? 'old.localhost' : undefined,
          listen: claim === 'listener' ? old.listen : false,
        }), { dir }).then(() => 'created', error => String(error))
        release()
        expect(await competitor).toContain('claim conflict')
        expect(await replacement).toMatchObject({ ok: false, code: 'listener-preparation-failed' })
        expect((await readEntry(uid, dir))?.generation).toBe(3)
        expect(h.daemon.listSites()[0]?.state).toBe('running')
        expect(h.launches()).toBe(1)
        expect(h.events.filter(event => event.startsWith('signal:'))).toEqual([])
        if (claim === 'listener') expect(h.sockets.get(24443)?.protocol).toBe('http')
      }
      finally { release?.(); await h.daemon.stop() }
    })
  }

  for (const sameSocket of [false, true]) {
    it(`preserves live generation on ${sameSocket ? 'same-socket' : 'coexisting'} bind rejection and retains new failed generation after relaunch failure`, async () => {
      const dir = path.join(rpxDir, 'registry.d')
      const old = record({ listen: { protocol: 'http', address: '127.0.0.1', port: 24443 } })
      await createPersistentService(old, { dir })
      let failBind = false
      let failLaunch = false
      const h = await harness({ failProtocol: () => failBind, failLaunch: () => failLaunch })
      try {
        expect((await h.send({ action: 'start', uid, generation: 1 } as WriteControlRequestOptions)).outcome).toBe('applied')
        await eventually(() => h.daemon.listSites()[0]?.state === 'running')
        failBind = true
        const before = (await readEntry(uid, dir))!
        const replacement = { cwd: rpxDir, cwdKey: null, command: ['replacement'], idleTimeoutMs: 0, checkCwdOnIdle: false, upstreamPort: 19001, listen: { protocol: 'https' as const, address: '127.0.0.1', port: sameSocket ? 24443 : 24444 } }
        const rejected = await executeDefinitionCommand({ verb: 'start', uid, force: true, input: replacement }, { registryDir: dir, rpxDir })
        expect(rejected).toMatchObject({ ok: false, code: 'listener-preparation-failed' })
        expect(await readEntry(uid, dir)).toEqual({ ...before, generation: 3 })
        expect((await h.send({ action: 'stop', uid, generation: 2 } as WriteControlRequestOptions))).toMatchObject({ outcome: 'rejected', error: { code: 'stale-service-generation' } })
        expect((await h.send({ action: 'stop', uid, generation: 1 } as WriteControlRequestOptions))).toMatchObject({ outcome: 'rejected', error: { code: 'stale-service-generation' } })
        expect(h.events.filter(event => event.startsWith('signal:'))).toEqual([])
        expect(h.sockets.get(24443)?.protocol).toBe('http')
        expect(h.daemon.listSites()[0]?.state).toBe('running')
        expect((await readEntry(uid, dir))?.generation).toBe(3)
        expect((await h.send({ action: 'status' })).status?.services?.[0]?.generation).toBe(3)
        failBind = false
        failLaunch = true
        const beforeRestart = h.launches()
        expect((await executeDefinitionCommand({ verb: 'start', uid, force: true, input: replacement }, { registryDir: dir, rpxDir })).ok).toBe(false)
        expect(h.launches() - beforeRestart).toBe(1)
        expect(h.daemon.listSites()[0]?.state).toBe('failed')
        expect((await readEntry(uid, dir))?.generation).toBe(4)
        expect((await h.send({ action: 'stop', uid, generation: 2 } as WriteControlRequestOptions))).toMatchObject({ outcome: 'rejected', error: { code: 'stale-service-generation' } })
        expect(h.sockets.get(sameSocket ? 24443 : 24444)?.protocol).toBe('https')
      }
      finally { await h.daemon.stop() }
    })
  }

  it('defers a pending listener replacement to its lifecycle control request', async () => {
    const dir = path.join(rpxDir, 'registry.d')
    await createPersistentService(record({ listen: { protocol: 'http', address: '127.0.0.1', port: 24443 } }), { dir })
    const h = await harness()
    try {
      expect((await h.send({ action: 'start', uid, generation: 1 } as WriteControlRequestOptions)).outcome).toBe('applied')
      await eventually(() => h.daemon.listSites()[0]?.state === 'running')
      const launchesBeforeReplacement = h.launches()
      const replacement = { cwd: rpxDir, cwdKey: null, command: ['replacement'], idleTimeoutMs: 0, checkCwdOnIdle: false, upstreamPort: 19001, listen: { protocol: 'https' as const, address: '127.0.0.1', port: 24444 } }

      const result = await executeDefinitionCommand({ verb: 'start', uid, force: true, input: replacement }, {
        registryDir: dir,
        rpxDir,
        control: async request => {
          await new Promise(resolve => setTimeout(resolve, 250))
          expect(h.launches()).toBe(launchesBeforeReplacement)
          const response = await h.send({ action: request.action, uid: request.uid!, generation: request.generation! } as WriteControlRequestOptions)
          return response.outcome === 'applied'
            ? { ok: true }
            : { ok: false, code: response.error?.code, message: response.error?.message }
        },
      })

      expect(result).toMatchObject({ ok: true, restarted: true })
      expect(h.launches()).toBe(launchesBeforeReplacement + 1)
    }
    finally { await h.daemon.stop() }
  })
})

async function eventually(check: () => boolean | Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 2000
  while (!(await check()) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5))
  expect(await check()).toBe(true)
}

async function fetchUntil(url: string, expected: string, timeoutMs = 5000, tls?: { rejectUnauthorized: boolean }): Promise<string> {
  const deadline = Date.now() + timeoutMs
  let text = ''
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(500), tls })
      text = await response.text()
      if (text === expected) return text
    }
    catch {}
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  return text
}
