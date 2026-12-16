import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { spawnSync } from 'node:child_process'
import * as fsp from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import * as process from 'node:process'
import type { InspectRow } from '../src/inspect'
import { buildInspectReport, collectInspectReport, INSPECT_SCHEMA_VERSION, inspectServiceRow } from '../src/inspect'
import type { ServiceView } from '../src/service-selector'
import type { PersistentServiceRecord } from '../src/service-identity'
import { createPersistentService } from '../src/registry'
import { scaledDeadline, scaledTimeout } from './test-timing'

const CLI = path.join(import.meta.dir, '..', 'bin', 'cli.ts')
const INSPECT_SOURCE = path.join(import.meta.dir, '..', 'src', 'inspect.ts')
const DAEMON_CONTROL = path.join(import.meta.dir, '..', 'src', 'daemon-control.ts')
const a = 'abcd1234a00000000000000000000001'
const b = 'abcd1234b00000000000000000000001'
const OFFLINE = 'daemon is offline or does not support service status'
let rpxDir: string
let registryDir: string

beforeEach(async () => {
  rpxDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'rpx-inspect-test-'))
  registryDir = path.join(rpxDir, 'registry.d')
})
afterEach(async () => { await fsp.rm(rpxDir, { recursive: true, force: true }) })

function run(args: string[], cwd = rpxDir) {
  const separator = args.indexOf('--')
  const flags = ['--rpx-dir', rpxDir, '--registry-dir', registryDir]
  const argv = separator < 0 ? [...args, ...flags] : [...args.slice(0, separator), ...flags, ...args.slice(separator)]
  const result = spawnSync(process.execPath, [CLI, ...argv], { encoding: 'utf8', cwd, timeout: scaledTimeout(10_000) })
  return { exitCode: result.status ?? -1, stdout: result.stdout, stderr: result.stderr }
}
function runStandalone(args: string[], cwd = rpxDir) {
  const result = spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', cwd, timeout: scaledTimeout(10_000) })
  return { exitCode: result.status ?? -1, stdout: result.stdout, stderr: result.stderr }
}
async function seed(uid: string, fields: Partial<PersistentServiceRecord> = {}) {
  return createPersistentService({ uid, kind: 'managed', persistence: 'persistent', generation: 1, createdAt: '2026-09-13T00:00:00Z', cwd: rpxDir, command: ['bun', 'dev'], listen: false, ...fields }, { dir: registryDir })
}
function isAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true }
  catch { return false }
}
async function seedLiveDaemon(version?: string): Promise<{ pid: number, instanceId: string, stop: () => Promise<void> }> {
  const child = Bun.spawn([process.execPath, '-e', 'setTimeout(() => {}, 60000)'], { stdout: 'ignore', stderr: 'ignore' })
  const instanceId = `instance-${a.slice(0, 8)}`
  await fsp.writeFile(path.join(rpxDir, 'daemon.pid'), `${child.pid}\n`)
  await fsp.writeFile(path.join(rpxDir, 'daemon.state.json'), JSON.stringify({
    instanceId, pid: child.pid, ...(version ? { version } : {}), onDemand: true, sharedPorts: [443], createdAt: '2026-09-13T00:00:00Z',
  }))
  return {
    pid: child.pid,
    instanceId,
    stop: async () => { child.kill('SIGKILL'); await child.exited.catch(() => {}) },
  }
}
/** Spawn a stub daemon that answers `status` control requests from `<rpxDir>/control.d`. */
async function spawnStatusResponder(instanceId: string): Promise<{ pid: number, stop: () => Promise<void> }> {
  const script = path.join(rpxDir, 'stub-daemon.ts')
  await fsp.writeFile(script, [
    `import { applyControlRequest, listControlRequests } from ${JSON.stringify(DAEMON_CONTROL)}`,
    'const [controlDir, instanceId] = process.argv.slice(2)',
    'setInterval(async () => {',
    '  for (const request of await listControlRequests(controlDir!)) {',
    '    if (request.daemonInstanceId !== instanceId || request.action !== "status") continue',
    '    await applyControlRequest({ controlDir: controlDir!, request, daemonInstanceId: instanceId!, status: { sites: [], listeners: [], services: [], sharedPorts: [443] } })',
    '  }',
    '}, 25)',
    'console.log("ready")',
  ].join('\n'))
  const child = Bun.spawn([process.execPath, script, path.join(rpxDir, 'control.d'), instanceId], { stdout: 'pipe', stderr: 'ignore' })
  const reader = child.stdout.getReader()
  const decoder = new TextDecoder()
  let output = ''
  const deadline = scaledDeadline(5000)
  while (Date.now() < deadline && !output.includes('ready')) {
    const chunk = await Promise.race([
      reader.read(),
      new Promise<null>(resolve => setTimeout(() => resolve(null), 200)),
    ])
    if (chunk === null) continue
    if (chunk.done) break
    output += decoder.decode(chunk.value, { stream: true })
  }
  expect(output).toContain('ready')
  return {
    pid: child.pid,
    stop: async () => { child.kill('SIGKILL'); await child.exited.catch(() => {}) },
  }
}

const row = (uid: string, fields: Partial<InspectRow> = {}): InspectRow => ({
  uid, id: null, cwdKey: null, kind: 'managed', persistence: 'persistent', state: 'running',
  cwd: '/tmp/project', to: null, publicUrl: null, localUrl: null, pid: 4242, idleTimeoutMs: 900_000, activeConnections: 0, ...fields,
})
const dto = (uid: string, fields: Partial<InspectRow> = {}) => inspectServiceRow(row(uid, fields))

describe('rpx inspect command', () => {
  it('appears in help and emits the offline envelope without failing', async () => {
    await seed(a, { id: 'alpha', to: 'alpha.localhost', listen: undefined })
    const help = runStandalone(['--help'])
    expect(`${help.stdout}\n${help.stderr}`).toContain('inspect [selector]')

    const result = run(['inspect', '--json'])
    expect(result.exitCode).toBe(0)
    expect(result.stderr).toContain('runtime unavailable')
    expect(JSON.parse(result.stdout)).toEqual({
      schemaVersion: INSPECT_SCHEMA_VERSION,
      daemon: { running: false, pid: null },
      services: [dto(a, { id: 'alpha', cwd: rpxDir, cwdKey: null, state: null, to: 'alpha.localhost', pid: null, idleTimeoutMs: null, activeConnections: null })],
      unavailable: OFFLINE,
    })
    // Nothing was created for a read-only query.
    expect(await fsp.readdir(rpxDir)).not.toContain('control.d')
    expect((await fsp.readdir(rpxDir)).some(name => name.startsWith('daemon.'))).toBe(false)

    const text = run(['inspect'])
    expect(text.exitCode).toBe(0)
    expect(text.stderr).toContain(`runtime unavailable; ephemeral services omitted (${OFFLINE})`)
    expect(text.stdout).toContain('rpx daemon: not running')
    expect(text.stdout).toContain(a.slice(0, 8))
    expect(text.stdout).toContain('id=alpha')
  })

  it('narrows to one service with the sites selector grammar and row semantics', async () => {
    await seed(a, { id: 'alpha', to: 'alpha.localhost', listen: undefined })
    await seed(b, { id: 'beta', listen: { protocol: 'https', address: '127.0.0.1', port: 8443, resolvedAddress: '127.0.0.1', resolvedPort: 8443 } })
    for (const [flags, uid] of [[[a], a], [['--id', 'alpha'], a], [['alpha.localhost'], a], [['--uid', a], a], [['beta'], b], [['8443'], b]] as const) {
      const report = JSON.parse(run(['inspect', ...flags, '--json']).stdout)
      expect(Array.isArray(report.services)).toBe(true)
      expect(report.services.map((service: { uid: string }) => service.uid)).toEqual([uid])
      // Every published field must agree with the `sites --json` row for the same service.
      const sitesRow = JSON.parse(run(['sites', ...flags, '--json']).stdout)
      expect(report.services[0]).toEqual(dto(uid, sitesRow))
      expect(report.daemon).toEqual({ running: false, pid: null })
      expect(report.unavailable).toBe(OFFLINE)
    }
    const listed = JSON.parse(run(['inspect', '--json']).stdout)
    expect(listed.services.map((service: { uid: string }) => service.uid).sort()).toEqual([a, b])

    const text = run(['inspect', '--id', 'alpha'])
    expect(text.exitCode).toBe(0)
    expect(text.stdout).toContain('id=alpha')
    expect(text.stdout).not.toContain('id=beta')
    // Six selectors times two CLI spawns: budget for emulated runs, where each
    // spawn costs seconds.
  }, scaledTimeout(30_000))

  it('rejects unknown, ambiguous and malformed selectors without a fatal state change', async () => {
    await seed(a, { id: 'alpha' })
    await seed(b, { id: 'beta' })
    const missing = run(['inspect', 'missing'])
    expect(missing.exitCode).not.toBe(0)
    expect(missing.stdout).toBe('')
    expect(missing.stderr).toContain('not_found')
    const ambiguous = run(['inspect', 'abcd1234'])
    expect(ambiguous.exitCode).not.toBe(0)
    expect(ambiguous.stderr).toContain('multiple services match')
    const port = run(['inspect', '--listen-port', 'auto'])
    expect(port.exitCode).not.toBe(0)
    expect(port.stderr).toContain('inspect --listen-port requires a numeric port')
    expect(run(['inspect', a, b]).exitCode).not.toBe(0)
  })

  it('reads a live daemon without upgrading, restarting or spawning it', async () => {
    await seed(a, { id: 'alpha' })
    const stub = await spawnStatusResponder(`instance-${b.slice(0, 8)}`)
    try {
      const statePath = path.join(rpxDir, 'daemon.state.json')
      const pidPath = path.join(rpxDir, 'daemon.pid')
      await fsp.writeFile(pidPath, `${stub.pid}\n`)
      // An outdated daemon version is exactly what makes `sites` upgrade a daemon.
      await fsp.writeFile(statePath, JSON.stringify({
        instanceId: `instance-${b.slice(0, 8)}`, pid: stub.pid, version: '0.0.1', onDemand: true, sharedPorts: [443], createdAt: '2026-09-13T00:00:00Z',
      }))
      const stateBefore = await fsp.readFile(statePath, 'utf8')
      const result = run(['inspect', '--json'])
      expect(result.exitCode).toBe(0)
      const report = JSON.parse(result.stdout)
      expect(report.daemon).toEqual({ running: true, pid: stub.pid })
      expect(report.unavailable).toBeUndefined()
      expect(report.services.map((service: { uid: string }) => service.uid)).toEqual([a])
      // The daemon was read, never replaced: same process, same state, same pid file.
      expect(isAlive(stub.pid)).toBe(true)
      expect(await fsp.readFile(statePath, 'utf8')).toBe(stateBefore)
      expect((await fsp.readFile(pidPath, 'utf8')).trim()).toBe(String(stub.pid))
      const controlDir = await fsp.readdir(path.join(rpxDir, 'control.d'))
      expect(controlDir.filter(name => name.endsWith('.request.json'))).toEqual([])
      expect(controlDir.filter(name => name.endsWith('.execution.json'))).toEqual([])
    }
    finally { await stub.stop() }
  }, scaledTimeout(20_000))

  it('reports a running daemon that cannot answer status as unavailable, not fatal', async () => {
    await seed(a, { id: 'alpha' })
    const daemon = await seedLiveDaemon('0.0.1')
    try {
      const result = run(['inspect', '--json'])
      expect(result.exitCode).toBe(0)
      const report = JSON.parse(result.stdout)
      expect(report.daemon).toEqual({ running: true, pid: daemon.pid })
      expect(report.unavailable).toContain('timed out waiting for daemon control request')
      expect(report.services.map((service: { uid: string }) => service.uid)).toEqual([a])
      expect(isAlive(daemon.pid)).toBe(true)
      expect((await fsp.readFile(path.join(rpxDir, 'daemon.pid'), 'utf8')).trim()).toBe(String(daemon.pid))
      const controlDir = await fsp.readdir(path.join(rpxDir, 'control.d'))
      expect(controlDir).toEqual([])
    }
    finally { await daemon.stop() }
  })

  it('keeps the inspect wiring free of daemon lifecycle calls', async () => {
    const cli = await fsp.readFile(CLI, 'utf8')
    const start = cli.indexOf("cli.command('inspect [selector]'")
    expect(start).toBeGreaterThan(-1)
    const end = cli.indexOf('selectorOptions(cli.command(', start + 1)
    expect(end).toBeGreaterThan(start)
    const block = cli.slice(start, end)
    for (const banned of [
      'ensureDaemonRunning', 'ensureServiceDaemon', 'startOrReuseServiceDaemon', 'maybeUpgradeExistingServiceDaemon',
      'preflightServiceDaemon', 'stopDaemon', 'ensureDetached', 'daemon:start', 'ensureLinuxUserDaemon',
    ]) expect(block).not.toContain(banned)
    expect(block).toContain('snapshot: autoUpgrade => snapshot(opts, autoUpgrade)')

    // The module itself may only depend on read-only helpers.
    const source = await fsp.readFile(INSPECT_SOURCE, 'utf8')
    for (const banned of ['daemon.ts', 'daemon-control', 'daemon-upgrade', 'service-commands', 'linux-user', 'child_process'])
      expect(source).not.toContain(banned)
    expect(source).toContain('deps.snapshot(false)')
  })
})

describe('inspect report contract', () => {
  it('always requests the snapshot with auto-upgrade disabled', async () => {
    const calls: boolean[] = []
    const result = await collectInspectReport(undefined, {
      snapshot: async (autoUpgrade) => { calls.push(autoUpgrade); return { services: [], unavailable: undefined } },
      rows: () => [],
      resolve: () => { throw new Error('resolve must not run without a selector') },
      daemon: async () => ({ running: false, pid: null }),
    })
    expect(calls).toEqual([false])
    expect(result.report).toEqual({ schemaVersion: 1, daemon: { running: false, pid: null }, services: [], unavailable: undefined })
  })

  it('pins the schemaVersion 1 envelope and its field order', () => {
    const report = buildInspectReport({ daemon: { running: true, pid: 99 }, rows: [row(a)] })
    expect(INSPECT_SCHEMA_VERSION).toBe(1)
    expect(Object.keys(report)).toEqual(['schemaVersion', 'daemon', 'services'])
    expect(Object.keys(report.services[0]!)).toEqual([
      'uid', 'id', 'cwd', 'cwdKey', 'kind', 'persistence', 'state', 'to', 'publicUrl', 'localUrl', 'pid', 'idleTimeoutMs', 'activeConnections',
    ])
    expect(report.services[0]).toEqual({
      uid: a, id: null, cwd: '/tmp/project', cwdKey: null, kind: 'managed', persistence: 'persistent', state: 'running',
      to: null, publicUrl: null, localUrl: null, pid: 4242, idleTimeoutMs: 900_000, activeConnections: 0,
    })
  })

  it('copies the snapshot unavailable reason verbatim instead of inventing one', () => {
    const offline = buildInspectReport({ daemon: { running: false, pid: null }, rows: [], unavailable: OFFLINE })
    expect(offline.unavailable).toBe(OFFLINE)
    expect(Object.keys(offline)).toEqual(['schemaVersion', 'daemon', 'services', 'unavailable'])
    const live = buildInspectReport({ daemon: { running: true, pid: 5 }, rows: [], unavailable: undefined })
    expect('unavailable' in live).toBe(false)
    expect(JSON.parse(JSON.stringify(live))).not.toHaveProperty('unavailable')
  })

  it('filters to the resolved selector and keeps serviceRows state semantics', async () => {
    const services = [{ uid: a }, { uid: b }] as ServiceView[]
    const result = await collectInspectReport({ id: 'beta' }, {
      snapshot: async () => ({ services, unavailable: 'daemon is offline or does not support service status' }),
      rows: () => [row(a), row(b, { state: null, id: 'beta' })],
      resolve: (items, selector) => { expect(selector).toEqual({ id: 'beta' }); return items[1]! },
      daemon: async () => ({ running: true, pid: 7 }),
    })
    expect(result.rows.map(item => item.uid)).toEqual([b])
    expect(result.report.services).toEqual([dto(b, { state: null, id: 'beta' })])
    expect(result.report.unavailable).toBe(OFFLINE)
  })
})
