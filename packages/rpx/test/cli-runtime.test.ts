import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import * as fsp from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import * as process from 'node:process'
import { pathToFileURL } from 'node:url'
import { resolveCliPackageDirectory } from '../bin/runtime'
import { applyControlRequest, listControlRequests, writeDaemonState, writeEphemeralClaims } from '../src/daemon-control'
import { DEFAULT_MANAGEMENT_PORT } from '../src/dashboard-config'
import { createPersistentService, isPidAlive } from '../src/registry'
import { version } from '../src/version'
import { scaledDeadline, scaledTimeout } from './test-timing'

const CLI = join(import.meta.dir, '..', 'bin', 'cli.ts')
let rpxDir: string
let registryDir: string
let dashboardPort: number
let daemon: ReturnType<typeof Bun.spawn> | undefined
beforeEach(async () => {
  rpxDir = await fsp.mkdtemp(join(tmpdir(), 'rpx-cli-runtime-'))
  registryDir = join(rpxDir, 'registry.d')
  dashboardPort = freePort()
  await fsp.writeFile(join(rpxDir, 'config.json'), JSON.stringify({
    dashboard: { management: { host: '127.0.0.1', port: dashboardPort } },
  }))
})
afterEach(async () => {
  if (daemon) {
    daemon.kill('SIGTERM')
    await daemon.exited
    daemon = undefined
  }
  await fsp.rm(rpxDir, { recursive: true, force: true })
})
function argv(args: string[]) {
  const index = args.indexOf('--')
  const flags = ['--rpx-dir', rpxDir, '--registry-dir', registryDir]
  return [process.execPath, CLI, ...(index < 0 ? [...args, ...flags] : [...args.slice(0, index), ...flags, ...args.slice(index)])]
}
function run(args: string[]) {
  const result = spawnSync(argv(args)[0]!, argv(args).slice(1), { encoding: 'utf8', cwd: rpxDir, timeout: scaledTimeout(10_000) })
  return { exitCode: result.status ?? -1, stdout: result.stdout, stderr: result.stderr }
}
async function runAsync(args: string[]) {
  const child = Bun.spawn(argv(args), { cwd: rpxDir, stdout: 'pipe', stderr: 'pipe' })
  const [exitCode, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
  return { exitCode, stdout, stderr }
}
async function boot(discoveredPort?: number) {
  const module = pathToFileURL(join(import.meta.dir, '..', 'src', 'daemon.ts')).href
  const script = join(rpxDir, 'daemon.ts')
  await fsp.writeFile(script, `import { runDaemon } from '${module}'
const handle = await runDaemon({ rpxDir: Bun.argv[2], registryDir: Bun.argv[3], https: false, httpPort: 0, hostname: '127.0.0.1', onDemand: true, gcIntervalMs: 60000, verbose: false, ${discoveredPort ? `supervisorOptions: { discoverPorts: async () => [${discoveredPort}] },` : ''} })
await handle.done`)
  daemon = Bun.spawn([process.execPath, script, rpxDir, registryDir], { stdout: 'ignore', stderr: 'ignore' })
  const deadline = scaledDeadline(5000)
  while (Date.now() < deadline) {
    if (await fsp.access(join(rpxDir, 'daemon.state.json')).then(() => true).catch(() => false)) return
    await Bun.sleep(25)
  }
  throw new Error('test daemon did not start')
}
async function bootWithPorts(httpPort: number, httpsPort: number) {
  const module = pathToFileURL(join(import.meta.dir, '..', 'src', 'daemon.ts')).href
  const script = join(rpxDir, 'daemon-custom-ports.ts')
  const source = 'import { runDaemon } from ' + JSON.stringify(module) + '\n'
    + "const handle = await runDaemon({ rpxDir: Bun.argv[2], registryDir: Bun.argv[3], https: false, httpPort: Number(Bun.argv[4]), httpsPort: Number(Bun.argv[5]), hostname: '127.0.0.1', onDemand: true, gcIntervalMs: 60000, verbose: false })\n"
    + 'await handle.done\n'
  await fsp.writeFile(script, source)
  daemon = Bun.spawn([process.execPath, script, rpxDir, registryDir, String(httpPort), String(httpsPort)], { stdout: 'ignore', stderr: 'ignore' })
  const deadline = scaledDeadline(5000)
  while (Date.now() < deadline) {
    if (await fsp.access(join(rpxDir, 'daemon.state.json')).then(() => true).catch(() => false)) return
    await Bun.sleep(25)
  }
  throw new Error('test daemon did not start')
}
async function configureReplacementDaemon() {
  await fsp.writeFile(join(rpxDir, 'config.json'), `${JSON.stringify({
    daemon: { httpPort: 0, httpsPort: 0 },
    dashboard: false,
  }, null, 2)}\n`)
}
async function rewriteDaemonVersion(daemonVersion?: string) {
  const statePath = join(rpxDir, 'daemon.state.json')
  const state = JSON.parse(await fsp.readFile(statePath, 'utf8'))
  if (daemonVersion === undefined) delete state.version
  else state.version = daemonVersion
  await fsp.writeFile(statePath, `${JSON.stringify(state, null, 2)}\n`)
}
// `|| 0`: on the discover-ports path rpx injects no PORT, and Bun >=1.4 rejects
// a NaN port instead of silently picking one, so fall back to an ephemeral port.
const worker = ['--', process.execPath, '-e', 'console.log("worker-started"); Bun.serve({hostname: "127.0.0.1", port: Number(process.env.PORT) || 0, fetch: () => new Response("ok")})']
const server = ['--', process.execPath, '-e', 'Bun.serve({hostname: "127.0.0.1", port: Number(process.env.PORT), fetch: () => new Response("ok")})']
function freePort(): number {
  const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('') })
  const port = server.port!
  server.stop(true)
  return port
}
function sites() {
  const result = run(['sites', '--json'])
  expect(result.exitCode).toBe(0)
  return JSON.parse(result.stdout)
}
async function waitForState(uid: string, state: string) {
  const deadline = scaledDeadline(5000)
  do {
    const entry = sites().find((item: { uid: string }) => item.uid === uid)
    if (entry?.state === state) return entry
    await Bun.sleep(25)
  } while (Date.now() < deadline)
  throw new Error(`service ${uid} did not reach ${state}: ${JSON.stringify(sites())}; ${run(['logs', uid]).stdout}`)
}

describe('resolveCliPackageDirectory', () => {
  test('returns the package directory for the JavaScript CLI', () => {
    expect(resolveCliPackageDirectory('file:///workspace/packages/rpx/dist/bin/cli.js')).toBe('/workspace/packages/rpx/dist')
  })
  test('does not chdir for a standalone Bun executable', () => {
    expect(resolveCliPackageDirectory('file:///$bunfs/root/rpx-linux-x64')).toBeNull()
  })
})

describe('CLI daemon auto-upgrade', () => {
  afterEach(async () => {
    const pid = Number.parseInt(await fsp.readFile(join(rpxDir, 'daemon.pid'), 'utf8').catch(() => ''), 10)
    if (Number.isInteger(pid) && pid > 0 && pid !== process.pid)
      spawnSync(process.execPath, [CLI, 'daemon:stop', '--rpx-dir', rpxDir], { encoding: 'utf8', cwd: rpxDir, timeout: scaledTimeout(10_000) })
  }, scaledTimeout(20_000))

  test('upgrades an idle outdated daemon before a connected command continues', async () => {
    await configureReplacementDaemon()
    await boot()
    const before = JSON.parse(await fsp.readFile(join(rpxDir, 'daemon.state.json'), 'utf8'))
    await rewriteDaemonVersion('0.0.1')

    const result = run(['sites', '--json'])
    expect(result.exitCode, result.stderr).toBe(0)

    const after = JSON.parse(await fsp.readFile(join(rpxDir, 'daemon.state.json'), 'utf8'))
    expect(after.pid).not.toBe(before.pid)
    expect(after.instanceId).not.toBe(before.instanceId)
    expect(after.version).toBe(version)
  }, scaledTimeout(20_000))

  test('daemon:start upgrades an idle outdated daemon', async () => {
    await configureReplacementDaemon()
    await boot()
    const before = JSON.parse(await fsp.readFile(join(rpxDir, 'daemon.state.json'), 'utf8'))
    await rewriteDaemonVersion('0.0.1')

    const result = run(['daemon:start', '--https-port', '0', '--http-port', '0'])
    expect(result.exitCode, result.stderr).toBe(0)
    const after = JSON.parse(await fsp.readFile(join(rpxDir, 'daemon.state.json'), 'utf8'))
    expect(after.pid).not.toBe(before.pid)
    expect(after.version).toBe(version)
  }, scaledTimeout(20_000))

  test('daemon:status remains read-only for an outdated daemon and does not start an absent one', async () => {
    expect(run(['daemon:status']).stdout).toContain('rpx daemon: not running')
    expect(await fsp.access(join(rpxDir, 'daemon.pid')).then(() => true).catch(() => false)).toBe(false)

    await configureReplacementDaemon()
    await boot()
    const before = JSON.parse(await fsp.readFile(join(rpxDir, 'daemon.state.json'), 'utf8'))
    await rewriteDaemonVersion('0.0.1')

    const result = run(['daemon:status'])
    expect(result.exitCode, result.stderr).toBe(0)
    const after = JSON.parse(await fsp.readFile(join(rpxDir, 'daemon.state.json'), 'utf8'))
    expect(after.pid).toBe(before.pid)
    expect(after.version).toBe('0.0.1')
  }, scaledTimeout(20_000))

  test('runs upgrade preflight before register mutates the persistent registry', async () => {
    await boot()
    await rewriteDaemonVersion('0.0.1')
    await fsp.writeFile(join(rpxDir, 'config.json'), JSON.stringify({ daemon: { listenPortStart: 80 } }))

    const result = run(['register', '--id', 'preflight', ...worker])
    expect(result.exitCode).not.toBe(0)
    expect(result.stderr).toContain('listenPortStart')
    expect(await fsp.readdir(registryDir).catch(() => [])).toEqual([])
  }, scaledTimeout(20_000))

  test('keeps an outdated daemon while a managed service is running', async () => {
    await configureReplacementDaemon()
    await boot()
    expect(run(['register', '--id', 'busy', ...worker]).exitCode).toBe(0)
    const [registered] = sites()
    expect(run(['start', registered.uid]).exitCode).toBe(0)
    await waitForState(registered.uid, 'running')
    const before = JSON.parse(await fsp.readFile(join(rpxDir, 'daemon.state.json'), 'utf8'))
    await rewriteDaemonVersion('0.0.1')

    const quiet = run(['sites', '--json'])
    expect(quiet.exitCode, quiet.stderr).toBe(0)
    expect(quiet.stderr).not.toContain('daemon upgrade skipped')
    const verbose = run(['sites', '--json', '--verbose'])
    expect(verbose.exitCode, verbose.stderr).toBe(0)
    expect(verbose.stderr).toContain('daemon upgrade skipped: managed service is running or starting')

    const after = JSON.parse(await fsp.readFile(join(rpxDir, 'daemon.state.json'), 'utf8'))
    expect(after.pid).toBe(before.pid)
    expect(after.instanceId).toBe(before.instanceId)
  }, scaledTimeout(20_000))

  test('does not upgrade an outdated daemon for local logs', async () => {
    await configureReplacementDaemon()
    await boot()
    expect(run(['register', '--id', 'logged', ...worker]).exitCode).toBe(0)
    const [registered] = sites()
    await fsp.mkdir(join(rpxDir, 'sites'), { recursive: true })
    await fsp.writeFile(join(rpxDir, 'sites', `${registered.uid}.log`), 'local log\n')
    const before = JSON.parse(await fsp.readFile(join(rpxDir, 'daemon.state.json'), 'utf8'))
    await rewriteDaemonVersion('0.0.1')

    const result = run(['logs', registered.uid, '--verbose'])
    expect(result.exitCode, result.stderr).toBe(0)
    expect(result.stdout).toContain('local log')
    expect(result.stderr).not.toContain('daemon upgrade')
    const after = JSON.parse(await fsp.readFile(join(rpxDir, 'daemon.state.json'), 'utf8'))
    expect(after.pid).toBe(before.pid)
  }, scaledTimeout(20_000))

  test('upgrades a legacy idle daemon and preserves persistent registrations', async () => {
    await configureReplacementDaemon()
    await boot()
    expect(run(['register', '--id', 'sleeping', ...worker]).exitCode).toBe(0)
    const [registered] = sites()
    const recordPath = join(registryDir, `${registered.uid}.json`)
    const beforeRecord = JSON.parse(await fsp.readFile(recordPath, 'utf8'))
    const beforeState = JSON.parse(await fsp.readFile(join(rpxDir, 'daemon.state.json'), 'utf8'))
    await rewriteDaemonVersion()

    const result = run(['sites', '--json'])
    expect(result.exitCode, result.stderr).toBe(0)
    const afterState = JSON.parse(await fsp.readFile(join(rpxDir, 'daemon.state.json'), 'utf8'))
    expect(afterState.pid).not.toBe(beforeState.pid)
    expect(afterState.version).toBe(version)
    const afterRecord = JSON.parse(await fsp.readFile(recordPath, 'utf8'))
    const { sleepingSinceAt: _beforeSleeping, pid: _beforePid, from: _beforeFrom, ...beforeDefinition } = beforeRecord
    const { sleepingSinceAt: _afterSleeping, pid: _afterPid, from: _afterFrom, ...afterDefinition } = afterRecord
    expect(afterDefinition).toEqual(beforeDefinition)
  }, scaledTimeout(20_000))
})

describe('uid lifecycle CLI against real daemon', () => {
  test('register, start, restart, force update, stop and unregister use persistent uid', async () => {
    const port = freePort()
    const worker = ['--upstream-port', String(port), '--', process.execPath, '-e', `console.log("worker-started"); Bun.serve({hostname: "127.0.0.1", port: ${port}, fetch: () => new Response("ok")})`]
    await boot()
    expect(run(['register', '--id', 'worker', ...worker]).exitCode).toBe(0)
    const [sleeping] = sites()
    expect(sleeping).toMatchObject({ id: 'worker', state: 'sleeping', kind: 'managed', persistence: 'persistent' })
    expect(run(['start', 'worker']).exitCode).toBe(0)
    const running = await waitForState(sleeping.uid, 'running')
    const runningPid = running.pid
    expect(running).toMatchObject({ uid: sleeping.uid, state: 'running', pid: expect.any(Number), activeConnections: 0 })
    expect(run(['start', '--id', 'worker', ...worker]).exitCode).not.toBe(0)
    expect(run(['start', '--force', '--id', 'worker', ...worker]).stdout).toContain('already running')
    expect(sites()[0].pid).toBe(runningPid)
    expect(run(['restart', sleeping.uid.slice(0, 8)]).exitCode).toBe(0)
    expect(sites()[0].pid).not.toBe(runningPid)
    const update = run(['register', '--force', '--id', 'worker', '--env', 'A=new', ...worker])
    expect(update.exitCode, update.stderr).toBe(0)
    expect(update.stdout).toContain('env')
    expect(update.stdout).toContain('restart')
    expect(update.stdout.indexOf('env')).toBeLessThan(update.stdout.indexOf('restarting'))
    expect(run(['logs', 'worker']).stdout).toContain('worker-started')
    expect(run(['stop', '--uid', sleeping.uid]).exitCode).toBe(0)
    expect(run(['stop', 'worker']).exitCode).toBe(0)
    expect(JSON.parse(run(['sites', '--running', '--json']).stdout)).toEqual([])
    expect(sites()[0].state).toBe('sleeping')
    expect(run(['unregister', 'worker']).exitCode).toBe(0)
    expect(sites()).toEqual([])
  }, scaledTimeout(30_000))

  test('lifecycle JSON uses publicUrl without the legacy url field', async () => {
    const port = freePort()
    const definition = ['--id', 'worker', '--upstream-port', String(port), '--listen-protocol', 'http', '--listen-address', '127.0.0.1', '--listen-port', 'auto', ...worker]
    await boot()

    const registered = run(['register', '--json', ...definition])
    const registerRow = JSON.parse(registered.stdout)
    expect(registered.exitCode, registered.stderr).toBe(0)
    expect(registerRow.publicUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)
    // A listener that already binds loopback is its own local URL: no second one.
    expect(registerRow.localUrl).toBeNull()

    const started = run(['start', 'worker', '--json'])
    expect(await waitForState(registerRow.uid, 'running')).toMatchObject({ uid: registerRow.uid })
    const restarted = run(['restart', 'worker', '--json'])
    const stopped = run(['stop', 'worker', '--json'])
    const unregistered = run(['unregister', 'worker', '--json'])

    for (const result of [registered, started, restarted, stopped, unregistered]) {
      expect(result.exitCode, result.stderr).toBe(0)
      const row = JSON.parse(result.stdout)
      expect(row).toHaveProperty('publicUrl')
      expect(row).toHaveProperty('localUrl')
      expect(row).not.toHaveProperty('url')
    }
    expect(JSON.parse(started.stdout).publicUrl).toBe(registerRow.publicUrl)
  }, scaledTimeout(30_000))

  test('ps reports daemon and selected service process trees', async () => {
    const port = freePort()
    const command = ['--upstream-port', String(port), '--', process.execPath, '-e', `Bun.serve({hostname: "127.0.0.1", port: ${port}, fetch: () => new Response("ok")})`]
    await boot()

    const daemonResult = run(['ps', '--json'])
    expect(daemonResult.exitCode, daemonResult.stderr).toBe(0)
    const daemonResource = JSON.parse(daemonResult.stdout)
    const daemonState = JSON.parse(await fsp.readFile(join(rpxDir, 'daemon.state.json'), 'utf8'))
    expect(daemonResource.rootPid).toBe(daemonState.pid)
    expect(typeof daemonResource.processCount).toBe('number')
    expect(daemonResource.processCount).toBeGreaterThanOrEqual(1)
    expect(Number.isFinite(daemonResource.cpuPercent) && daemonResource.cpuPercent >= 0).toBe(true)
    expect(Number.isFinite(daemonResource.rssBytes) && daemonResource.rssBytes >= 0).toBe(true)
    expect(daemonResource.sampleWindowMs).toBeGreaterThanOrEqual(500)

    expect(run(['register', '--id', 'worker', ...command]).exitCode).toBe(0)
    const [sleeping] = sites()
    expect(run(['start', 'worker']).exitCode).toBe(0)
    const running = await waitForState(sleeping.uid, 'running')
    const serviceResult = run(['ps', 'worker', '--json'])
    expect(serviceResult.exitCode, serviceResult.stderr).toBe(0)
    expect(JSON.parse(serviceResult.stdout)).toMatchObject({ rootPid: running.pid, processCount: expect.any(Number) })
    expect(run(['ps', 'worker']).stdout).toMatch(/worker\s+pid=\d+\s+children=\d+\s+cpu=\d+\.\d%\s+rss=/)
  }, scaledTimeout(20_000))

  test('ephemeral synchronous launch failure exits nonzero without a success message', async () => {
    await boot()
    const result = run(['start', '--listen-protocol', 'http', '--', '/not/a/real/executable'])
    expect(result.exitCode).not.toBe(0)
    expect(result.stdout).not.toContain('started ')
    expect(result.stderr).toContain('failed')
    expect(sites()[0]).toMatchObject({ persistence: 'ephemeral', state: 'failed' })
  })

  test('identity-free start returns uid and public URL, is visible and explicit stop deletes it', async () => {
    const port = freePort()
    await boot(port)
    const result = run(['start', '--listen-protocol', 'http', '--env', `PORT=${port}`, ...server])
    expect(result.stderr).toBe('')
    expect(result.exitCode).toBe(0)
    const entry = await waitForState(sites()[0].uid, 'running')
    expect(entry).toMatchObject({ persistence: 'ephemeral', kind: 'managed', state: 'running', id: null })
    expect(result.stdout).toContain(entry.uid.slice(0, 8))
    expect(result.stdout).toContain(entry.publicUrl)
    expect(await (await fetch(entry.publicUrl)).text()).toBe('ok')
    expect((await fsp.readdir(registryDir)).filter(file => file.endsWith('.json'))).toEqual([])
    const unregister = run(['unregister', entry.uid])
    expect(unregister.exitCode).not.toBe(0)
    expect(unregister.stderr).toContain('stop')
    expect(run(['restart', entry.uid]).exitCode).toBe(0)
    expect(run(['stop', '--listen-port', String(entry.listen.resolvedPort)]).exitCode).toBe(0)
    expect(sites()).toEqual([])
    expect(run(['start', entry.uid]).exitCode).not.toBe(0)
  }, scaledTimeout(20_000))

  test('config start includes ephemeral items in declaration order and stops after launch failure', async () => {
    const port = freePort()
    await boot(port)
    const configPath = join(rpxDir, 'batch.config.ts')
    await fsp.writeFile(configPath, `export default { sites: [
      { dir: '.', command: ${JSON.stringify(server.slice(1))}, env: { PORT: '${port}' }, listen: { protocol: 'http', port: 'auto' } },
      { id: 'broken', dir: '.', command: ['/not/a/real/executable'] },
      { id: 'never', dir: '.', command: ${JSON.stringify(worker.slice(1))} }
    ] }`)
    const result = run(['start', '--config', configPath])
    expect(result.exitCode).not.toBe(0)
    expect(result.stdout).toContain('started')
    expect(result.stderr).toContain('logs')
    const entries = sites()
    // Config batches commit every persistent definition before issuing the
    // ordered controls, so the unattempted trailing service remains sleeping.
    expect(entries).toHaveLength(3)
    expect(entries.find((entry: any) => entry.id === 'broken')).toMatchObject({ persistence: 'persistent', state: 'failed' })
    expect(entries.find((entry: any) => entry.id === 'never')).toMatchObject({ persistence: 'persistent', state: 'sleeping' })
    const ephemeral = entries.find((entry: { persistence: string }) => entry.persistence === 'ephemeral')
    expect(ephemeral).toBeDefined()
    expect((await waitForState(ephemeral.uid, 'running')).state).toBe('running')
  }, scaledTimeout(20_000))

  test('config start launches a local ref prerequisite before its dependent', async () => {
    const apiPort = freePort()
    const webPort = freePort()
    await boot()
    const configPath = join(rpxDir, 'dependency-batch.config.ts')
    const app = (port: number) => [process.execPath, '-e', 'Bun.serve({ hostname: "127.0.0.1", port: ' + port + ', fetch: () => new Response("ok") })']
    await fsp.writeFile(configPath, `export default { sites: [
      { ref: 'web', id: 'web', dir: '.', command: ${JSON.stringify(app(webPort))}, upstreamPort: ${webPort}, dependsOn: ['ref:api'] },
      { ref: 'api', id: 'api', dir: '.', command: ${JSON.stringify(app(apiPort))}, upstreamPort: ${apiPort} }
    ] }`)

    const result = run(['start', '--config', configPath, '--json'])
    expect(result.exitCode, result.stderr).toBe(0)
    const rows = JSON.parse(result.stdout)
    expect(rows.map((row: { id: string }) => row.id)).toEqual(['api [dependency]', 'web'])
    expect(rows.every((row: { publicUrl: string | null }) => typeof row.publicUrl === 'string')).toBe(true)
    expect(rows.every((row: Record<string, unknown>) => !Object.hasOwn(row, 'url'))).toBe(true)
    const entries = sites()
    const api = entries.find((entry: any) => entry.id === 'api')
    const web = entries.find((entry: any) => entry.id === 'web')
    // The dependency state in `sites --json` is a live projection: wait for the
    // prerequisite to actually run before asserting that projection.
    await waitForState(api.uid, 'running')
    const settled = sites()
    const settledWeb = settled.find((entry: any) => entry.id === 'web')
    // `sites --json` projects each edge with its target's checkout and state.
    expect(settledWeb?.dependsOn).toEqual([{
      uid: api?.uid,
      alias: 'api',
      state: 'running',
      cwd: rpxDir,
      cwdKey: null,
    }])
    await waitForState(web.uid, 'running')
  }, scaledTimeout(20_000))

  test('includes active static routes in running output and rejects static process actions', async () => {
    await boot()
    expect(run(['register', '--from', '127.0.0.1:5173', '--to', 'static.localhost']).exitCode).toBe(0)
    const entries = JSON.parse(run(['sites', '--running', '--json']).stdout)
    expect(entries).toEqual([expect.objectContaining({ kind: 'static', state: 'active', persistence: 'persistent' })])
    for (const verb of ['start', 'stop', 'restart']) {
      expect(run([verb, 'static.localhost']).exitCode).not.toBe(0)
    }
    expect(run(['register', '--from', '127.0.0.1:5174', '--to', 'second.localhost']).exitCode).toBe(0)
    const shared = run(['logs', '--listen-port', '443'])
    expect(shared.exitCode).not.toBe(0)
    expect(shared.stderr).toContain('not_found')
    expect(run(['unregister', 'static.localhost']).exitCode).toBe(0)
  }, scaledTimeout(15_000))

  test('selects domain services by the daemon configured shared ports', async () => {
    const httpPort = freePort()
    const httpsPort = freePort()
    await bootWithPorts(httpPort, httpsPort)
    expect(run(['register', '--from', '127.0.0.1:5173', '--to', 'custom.localhost']).exitCode).toBe(0)

    const selected = run(['logs', '--listen-port', String(httpPort)])
    expect(selected.stderr).not.toContain('not_found')
    const defaultPort = run(['logs', '--listen-port', '80'])
    expect({ exitCode: defaultPort.exitCode, stderr: defaultPort.stderr }).toEqual({ exitCode: 1, stderr: expect.stringContaining('not_found') })
  }, scaledTimeout(15_000))
})

describe('detached daemon:start', () => {
  async function stopDetached(): Promise<void> {
    const pid = Number.parseInt(await fsp.readFile(join(rpxDir, 'daemon.pid'), 'utf8').catch(() => ''), 10)
    // daemon:stop does not accept --registry-dir, so bypass argv()/run().
    const result = spawnSync(process.execPath, [CLI, 'daemon:stop', '--rpx-dir', rpxDir], { encoding: 'utf8', cwd: rpxDir, timeout: scaledTimeout(10_000) })
    expect(result.status, `stdout=${result.stdout} stderr=${result.stderr}`).toBe(0)
    // The daemon can exit before its asynchronous lock cleanup completes. The
    // process lifecycle is what matters here; afterEach removes the temp dir.
    const deadline = scaledDeadline(5000)
    while (Date.now() < deadline) {
      if (!isPidAlive(pid)) return
      await Bun.sleep(25)
    }
    throw new Error(`detached daemon pid=${pid} did not stop`)
  }

  test('rejects removed config and roots flags without creating daemon state', async () => {
    for (const args of [
      ['daemon:start', '--config', join(rpxDir, 'rpx.config.ts')],
      ['daemon:start', '--roots', rpxDir],
    ]) {
      const result = run(args)
      expect(result.exitCode).not.toBe(0)
      expect(result.stderr).toContain('Unknown option')
      await expect(fsp.access(join(rpxDir, 'daemon.pid'))).rejects.toThrow()
      await expect(fsp.access(join(rpxDir, 'daemon.state.json'))).rejects.toThrow()
    }
  })

  test('default daemon:start spawns a background on-demand daemon and is idempotent', async () => {
    try {
      // High-port-free smoke: both shared listeners disabled (0), so the test
      // never needs root; the on-demand control channel + state still come up.
      const started = run(['daemon:start', '--https-port', '0', '--http-port', '0'])
      expect(started.exitCode, started.stderr).toBe(0)
      expect(started.stdout).toContain('rpx daemon started (pid=')
      expect(started.stdout).toContain(join(rpxDir, 'daemon.log'))

      // waitForState guarantees state.json exists before the CLI exits.
      const state = JSON.parse(await fsp.readFile(join(rpxDir, 'daemon.state.json'), 'utf8'))
      expect(state.onDemand).toBe(true)
      expect(state.pid).toBeGreaterThan(0)
      expect(state.version).toBe(version)

      let dashboard: { management?: { port?: number } } | null = null
      const dashboardDeadline = scaledDeadline(5000)
      while (Date.now() < dashboardDeadline && !dashboard) {
        dashboard = await fsp.readFile(join(rpxDir, 'dashboard.json'), 'utf8').then(JSON.parse).catch(() => null)
        if (!dashboard) await Bun.sleep(25)
      }
      expect(dashboard).not.toBeNull()
      expect(dashboard?.management?.port).toBe(dashboardPort)
      expect(dashboard?.management?.port).not.toBe(DEFAULT_MANAGEMENT_PORT)

      const status = run(['daemon:status'])
      expect(status.exitCode).toBe(0)
      expect(status.stdout).toContain(`rpx daemon: running (pid=${state.pid})`)
      expect(status.stdout).toContain('log file: ' + join(rpxDir, 'daemon.log'))

      // Second start reuses the live daemon instead of spawning another.
      const again = run(['daemon:start', '--https-port', '0', '--http-port', '0'])
      expect(again.exitCode).toBe(0)
      expect(again.stdout).toContain('rpx daemon already running')
      expect(again.stdout).toContain(`pid=${state.pid}`)

      // The detached daemon owns daemon.log itself.
      const logText = await fsp.readFile(join(rpxDir, 'daemon.log'), 'utf8')
      expect(logText).toContain('pid file')
    }
    finally {
      await stopDetached()
    }
  }, scaledTimeout(30_000))

  test('daemon:restart stops a running daemon before starting its replacement', async () => {
    try {
      await configureReplacementDaemon()
      const started = run(['daemon:start'])
      expect(started.exitCode, started.stderr).toBe(0)
      const before = JSON.parse(await fsp.readFile(join(rpxDir, 'daemon.state.json'), 'utf8'))

      const restarted = run(['daemon:restart'])
      expect(restarted.exitCode, restarted.stderr).toBe(0)
      expect(restarted.stdout).toContain('rpx daemon restarted (pid=')
      const after = JSON.parse(await fsp.readFile(join(rpxDir, 'daemon.state.json'), 'utf8'))
      expect(after.pid).not.toBe(before.pid)
      expect(after.onDemand).toBe(true)
    }
    finally {
      await stopDetached()
    }
  }, scaledTimeout(30_000))

  test('daemon:restart starts the daemon when it is not running', async () => {
    try {
      await configureReplacementDaemon()
      const restarted = run(['daemon:restart'])
      expect(restarted.exitCode, restarted.stderr).toBe(0)
      expect(restarted.stdout).toContain('rpx daemon restarted (pid=')
      const state = JSON.parse(await fsp.readFile(join(rpxDir, 'daemon.state.json'), 'utf8'))
      expect(state.onDemand).toBe(true)
    }
    finally {
      await stopDetached()
    }
  }, scaledTimeout(30_000))

  test('daemon:restart resolves a relative rpx directory from the caller cwd', async () => {
    try {
      await configureReplacementDaemon()
      const relativeRpxDir = relative(tmpdir(), rpxDir)
      const relativeRegistryDir = join(relativeRpxDir, 'registry.d')
      const invoke = (command: string) => spawnSync(process.execPath, [CLI, command, '--rpx-dir', relativeRpxDir, '--registry-dir', relativeRegistryDir], {
        encoding: 'utf8',
        cwd: tmpdir(),
        timeout: scaledTimeout(30_000),
      })
      const started = invoke('daemon:start')
      expect(started.status, started.stderr).toBe(0)
      const before = JSON.parse(await fsp.readFile(join(rpxDir, 'daemon.state.json'), 'utf8'))

      const restarted = invoke('daemon:restart')
      expect(restarted.status, restarted.stderr).toBe(0)
      const after = JSON.parse(await fsp.readFile(join(rpxDir, 'daemon.state.json'), 'utf8'))
      expect(after.pid).not.toBe(before.pid)
      expect(isPidAlive(before.pid)).toBe(false)
    }
    finally {
      await stopDetached()
    }
  }, scaledTimeout(40_000))

  test('daemon:start reports startup failure with a daemon.log tail instead of hanging', async () => {
    try {
      // Reserve the HTTP port with a live server; binding it again must fail.
      // The daemon tolerates a failed shared bind, so instead force a hard
      // failure via an invalid listen-port-start rejected before serving.
      const result = run(['daemon:start', '--listen-port-start', '80'])
      expect(result.exitCode).not.toBe(0)
      expect(result.stderr).toContain('invalid listen port start')
      expect(await fsp.access(join(rpxDir, 'daemon.pid')).then(() => true).catch(() => false)).toBe(false)
    }
    finally {
      await stopDetached()
    }
  }, scaledTimeout(15_000))

  test('--foreground serves in-process and exits cleanly on SIGTERM', async () => {
    const child = Bun.spawn(argv(['daemon:start', '--foreground', '--https-port', '0', '--http-port', '0']), {
      cwd: rpxDir,
      stdout: 'ignore',
      stderr: 'ignore',
    })
    try {
      const deadline = scaledDeadline(10_000)
      while (Date.now() < deadline) {
        if (await fsp.access(join(rpxDir, 'daemon.state.json')).then(() => true).catch(() => false)) break
        await Bun.sleep(25)
      }
      const state = JSON.parse(await fsp.readFile(join(rpxDir, 'daemon.state.json'), 'utf8'))
      expect(state.onDemand).toBe(true)
      child.kill('SIGTERM')
      // A graceful SIGTERM lets the process exit.
      const exited = await Promise.race([
        child.exited.then(() => true),
        new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 5000)),
      ])
      expect(exited).toBe(true)
      // The async shutdown chain releases the pid lock (poll briefly for slow
      // DNS teardown); a stale lock is reaped by daemon:stop regardless.
      let gone = await (async () => {
        const deadline = scaledDeadline(1000)
        while (Date.now() < deadline) {
          if (!await fsp.access(join(rpxDir, 'daemon.pid')).then(() => true).catch(() => false)) return true
          await Bun.sleep(25)
        }
        return false
      })()
      if (!gone) {
        // daemon:stop has no --registry-dir option, so invoke without the
        // shared argv() flags.
        const reaped = spawnSync(process.execPath, [CLI, 'daemon:stop', '--rpx-dir', rpxDir], { encoding: 'utf8', cwd: rpxDir, timeout: scaledTimeout(10_000) })
        expect(reaped.status, `stdout=${reaped.stdout} stderr=${reaped.stderr}`).toBe(0)
        gone = !await fsp.access(join(rpxDir, 'daemon.pid')).then(() => true).catch(() => false)
      }
      expect(gone).toBe(true)
    }
    finally {
      child.kill('SIGKILL')
      await stopDetached()
    }
  }, scaledTimeout(20_000))
})

describe('control snapshot and failure boundaries', () => {
  test('uses one status snapshot, full uid/generation, and fails stale unregister without deleting', async () => {
    const uid = 'a'.repeat(32)
    const record = { uid, id: 'worker', kind: 'managed' as const, persistence: 'persistent' as const, cwd: rpxDir, command: worker.slice(1), listen: false as const, generation: 1, createdAt: '2026-09-13T00:00:00Z' }
    await createPersistentService(record, { dir: registryDir })
    await writeDaemonState({ rpxDir, instanceId: 'test-instance', pid: process.pid, onDemand: true })
    await fsp.writeFile(join(rpxDir, 'daemon.pid'), String(process.pid))
    const actions: string[] = []
    let busy = false
    const timer = setInterval(async () => {
      if (busy) return
      busy = true
      try {
        for (const request of await listControlRequests(join(rpxDir, 'control.d'))) {
          actions.push(request.action)
          if (request.action === 'status') {
            await applyControlRequest({ controlDir: join(rpxDir, 'control.d'), request, daemonInstanceId: 'test-instance', status: { sites: [], listeners: [], services: [{ ...record, state: 'running' }] } })
          }
          else {
            expect(request).toMatchObject({ uid, generation: 1, action: 'detach' })
            await applyControlRequest({ controlDir: join(rpxDir, 'control.d'), request, daemonInstanceId: 'test-instance', reject: { code: 'generation-mismatch', message: 'stale generation' } })
          }
        }
      }
      finally { busy = false }
    }, scaledTimeout(10))
    try {
      const result = await runAsync(['unregister', 'worker'])
      expect(result.exitCode).not.toBe(0)
      expect(result.stderr).toContain('generation-mismatch')
      expect(actions).toEqual(['status', 'detach'])
      expect(await fsp.access(join(registryDir, `${uid}.json`)).then(() => true)).toBe(true)
    }
    finally { clearInterval(timer) }
  })

  test('reports lifecycle acknowledgement timeout with request id and never prints success', async () => {
    const uid = 'd'.repeat(32)
    const record = { uid, id: 'worker', kind: 'managed' as const, persistence: 'persistent' as const, cwd: rpxDir, command: worker.slice(1), listen: false as const, generation: 1, createdAt: '2026-09-13T00:00:00Z' }
    await createPersistentService(record, { dir: registryDir })
    await writeDaemonState({ rpxDir, instanceId: 'timeout', pid: process.pid, onDemand: true })
    let requestId: string | undefined
    let statuses = 0
    let busy = false
    const timer = setInterval(async () => {
      if (busy) return
      busy = true
      try {
        for (const request of await listControlRequests(join(rpxDir, 'control.d'))) {
          if (request.action === 'status') {
            statuses++
            await applyControlRequest({ controlDir: join(rpxDir, 'control.d'), request, daemonInstanceId: 'timeout', status: { sites: [], listeners: [], services: [{ ...record, state: 'running' }] } })
          }
          else requestId = request.requestId
        }
      }
      finally { busy = false }
    }, scaledTimeout(10))
    try {
      const result = await runAsync(['stop', 'worker'])
      expect(result.exitCode).not.toBe(0)
      expect(requestId).toBeDefined()
      expect(result.stderr).toContain(requestId!)
      expect(result.stderr).toContain('timed out')
      expect(result.stdout).not.toContain('stopped')
      expect(statuses).toBe(1)
    }
    finally { clearInterval(timer) }
  }, scaledTimeout(10_000))

  test('timeout and unavailable status never report lifecycle success or mutate definitions', async () => {
    const uid = 'b'.repeat(32)
    await createPersistentService({ uid, id: 'worker', kind: 'managed', persistence: 'persistent', cwd: rpxDir, command: worker.slice(1), listen: false, generation: 1, createdAt: '2026-09-13T00:00:00Z' }, { dir: registryDir })
    await writeDaemonState({ rpxDir, instanceId: 'silent', pid: process.pid, onDemand: true })
    await fsp.writeFile(join(rpxDir, 'daemon.pid'), String(process.pid))
    await writeEphemeralClaims(rpxDir, { version: 1, daemonInstanceId: 'silent', updatedAt: new Date().toISOString(), claims: [] })
    for (const verb of ['stop', 'restart', 'unregister']) {
      const result = run([verb, 'worker'])
      expect(result.exitCode).not.toBe(0)
      expect(result.stdout).not.toContain(`${verb}ed`)
    }
    const result = run(['register', '--force', '--id', 'worker', '--skip-spawn', '--env', 'A=changed', ...worker])
    expect(result.exitCode).not.toBe(0)
    expect(result.stderr).toContain('dependency_failed')
    const persisted = JSON.parse(await fsp.readFile(join(registryDir, `${uid}.json`), 'utf8'))
    expect(persisted.generation).toBe(1)
  }, scaledTimeout(15_000))
})
