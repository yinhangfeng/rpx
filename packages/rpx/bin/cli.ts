import skillMarkdown from '../../../skills/rpx/SKILL.md' with { type: 'text' }
import { readFile, realpath } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import * as process from 'node:process'
import { resolveCliPackageDirectory } from './runtime'

const originalCwd = process.cwd()
// Avoid loading a Stacks app's bunfig/preloader when invoked from a project cwd.
const packageDirectory = resolveCliPackageDirectory(import.meta.url)
if (packageDirectory)
  process.chdir(packageDirectory)
import { CLI } from '@stacksjs/clapp'
import type { ManagedServiceInput } from '../src/managed-site'
import { loadConfigManagedSites, normalizeManagedServiceInput } from '../src/managed-site'
import { expandConfigRefs, planConfigBatch, validateConfigBatchSelectorAssumptions } from '../src/config-batch'
import { buildConfigResolveReport } from '../src/config-resolve'
import { selectConfigSites } from '../src/config-select'
import { assertProjectCwd, assertScopedDefinitions, assertScopedPlan, canonicalProjectRoot } from '../src/project-view-scope'
import { prepareProjectDashboard } from '../src/project-view-launch'
import type { DaemonControlResult, DaemonRuntimeStatus, DaemonState, WriteControlRequestOptions } from '../src/daemon-control'
import { readDaemonState, removeControlRequest, waitForControlResult, writeControlRequest } from '../src/daemon-control'
import {
  defaultDaemonSpawnCommand, defaultOnDemandDaemonSpawnCommand, ensureDaemonRunning, getDaemonPidPath, getDaemonRpxDir,
  isDaemonRunning, readDaemonPid, reconcileDevelopmentDnsOnIdle, runDaemon, stopDaemon,
} from '../src/daemon'
import {
  LINUX_USER_DAEMON_UNIT,
  ensureLinuxUserDaemon,
  isLinuxUserDaemonManaged,
  readLinuxUserDaemonStatus,
  restartLinuxUserDaemon,
  stopLinuxUserDaemon,
  type LinuxUserDaemonStatus,
} from '../src/linux-user-systemd'
import {
  startExplicitLinuxUserDaemon,
  startOrReuseLinuxUserDaemon,
  shouldUseLinuxUserDaemon,
  tryRestartLinuxUserDaemon,
} from '../src/linux-user-daemon-lifecycle'
import { getRegistryDir, isPidAlive, readAll, removePersistentService } from '../src/registry'
import type { ListenerTarget, RegistryEntry } from '../src/registry'
import { renderDependencyEnv } from '../src/dependency-env'
import { maybeUpgradeIdleDaemon, type DaemonUpgradeResult } from '../src/daemon-upgrade'
import type { DefinitionCommand, DefinitionCommandResult, ServiceCommandDeps } from '../src/service-commands'
import { commitManagedConfigBatch, executeDefinitionCommand } from '../src/service-commands'
import type { PersistentServiceRecord } from '../src/service-identity'
import { createLogTail } from '../src/log-tail'
import { renderQrTerminal } from '../src/qrcode'
import type { ProcessTreeResourceDto } from '../src/process-resources'
import { isProcessTreeResourceDto } from '../src/process-resources'
import { spawn } from 'node:child_process'

/** Best-effort cross-platform browser launch; never throws. */
function openInBrowser(url: string): void {
  const platform = process.platform
  const command = platform === 'darwin'
    ? 'open'
    : platform === 'win32'
      ? 'cmd'
      : 'xdg-open'
  const args = platform === 'win32' ? ['/c', 'start', '""', url] : [url]
  try {
    const child = spawn(command, args, { stdio: 'ignore', detached: true })
    child.on('error', () => {})
    child.unref()
  }
  catch {
    // Opening the browser is a convenience.
  }
}
import { normalizeCwdKey } from '../src/service-identity'
import type { ServiceSelector, ServiceView } from '../src/service-selector'
import { mergeServiceViews, resolveServiceSelector } from '../src/service-selector'
import { DEFAULT_GATEWAY_CERTS_DIR, DEFAULT_GATEWAY_SITES_DIR, startGateway } from '../src/gateway'
import { isMultiProxyConfig } from '../src/utils'
import { localBuildId, version } from '../src/version'
import { collectInspectReport } from '../src/inspect'

const cli = new CLI('rpx')
const rawArgs = process.argv.slice(2)
const separator = rawArgs.indexOf('--')
const optionArgs = separator < 0 ? rawArgs : rawArgs.slice(0, separator)
const commandArgv = separator < 0 ? [] : rawArgs.slice(separator + 1)

interface ServiceOptions {
  uid?: string
  id?: string
  to?: string
  cwd?: string
  cwdKey?: string | boolean
  serviceType?: 'web' | 'api'
  listenPort?: string | number
  listenPortStart?: string | number
  listenProtocol?: 'http' | 'https'
  listenAddress?: string
  listen?: boolean
  force?: boolean
  config?: string
  from?: string
  env?: string
  idleTimeout?: string
  upstreamPort?: string | number
  checkCwd?: boolean
  cleanUrls?: boolean
  changeOrigin?: boolean
  skipSpawn?: boolean
  rpxDir?: string
  registryDir?: string
  /** 项目页面的命令级范围保护，不替代配置/身份校验。 */
  scopeRoot?: string
  verbose?: boolean
  lines?: string | number
  follow?: boolean
  f?: boolean
  dependsOn?: string[]
  json?: boolean
}

function rawValues(name: string, optional = false): Array<string | null> {
  const values: Array<string | null> = []
  for (let index = 0; index < optionArgs.length; index++) {
    const arg = optionArgs[index]!
    if (arg.startsWith(`--${name}=`)) values.push(arg.slice(name.length + 3))
    else if (arg === `--${name}`) {
      const next = optionArgs[index + 1]
      if (optional && (!next || next.startsWith('-'))) values.push(null)
      else values.push(optionArgs[++index] ?? '')
    }
  }
  return values
}

/** 重复的 --ref：只接受非空值，空值视为用法错误。 */
function refValues(): string[] {
  return rawValues('ref').map(value => {
    if (typeof value !== 'string' || value === '') throw new Error('--ref requires a non-empty ref')
    return value
  })
}

function cwdKey(): string | null | undefined {
  const values = rawValues('cwd-key', true)
  if (values.length > 1) throw new Error('repeated --cwd-key is not allowed')
  const value = values[0]
  if (value !== undefined) normalizeCwdKey(originalCwd, value)
  return value
}

/** Tri-state cwd lifecycle choice: undefined inherits the daemon machine default. */
function checkCwdChoice(): boolean | undefined {
  const enabled = rawValues('check-cwd').length > 0
  const disabled = rawValues('no-check-cwd').length > 0
  if (enabled && disabled) throw new Error('--check-cwd and --no-check-cwd are mutually exclusive')
  if (enabled) return true
  if (disabled) return false
  return undefined
}

function parsePort(value: number | string | undefined): number | undefined {
  if (value === undefined) return undefined
  const port = Number(value)
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error(`invalid port: ${value}`)
  return port
}

function listenerPort(value: number | string | undefined): ListenerTarget['port'] {
  if (value === undefined || value === 'auto' || value === 'upstream') return value
  const port = parsePort(value)
  if (!port) throw new Error(`invalid listener port: ${value}`)
  return port
}

function listener(opts: ServiceOptions): ListenerTarget | undefined {
  if (opts.listenProtocol !== undefined && !['http', 'https'].includes(opts.listenProtocol)) throw new Error('invalid listener protocol')
  if (opts.listenPortStart !== undefined && opts.listenPort !== undefined) throw new Error('cannot set both --listen-port and --listen-port-start')
  const explicit = opts.listenPort !== undefined || opts.listenAddress !== undefined || opts.listenProtocol !== undefined || opts.listenPortStart !== undefined
  if (opts.to !== undefined && explicit) throw new Error('cannot set both --to and listener options')
  if (opts.to) return undefined
  const port = listenerPort(opts.listenPort) ?? 'auto'
  return { protocol: opts.listenProtocol ?? 'https', address: opts.listenAddress ?? (port === 'upstream' ? 'auto' : '127.0.0.1'), port }
}

function parseEnv(): Record<string, string> | undefined {
  const values = rawValues('env')
  if (!values.length) return undefined
  return Object.fromEntries(values.map((value) => {
    const equals = value!.indexOf('=')
    if (equals <= 0) throw new Error('invalid --env; expected KEY=VALUE')
    return [value!.slice(0, equals), value!.slice(equals + 1)]
  }))
}

async function parseDependencyRefs(registryDir: string): Promise<{ dependsOn?: import('../src/types').ResolvedDependency[], dependsOnSelector?: import('../src/types').SelectorDependency[] }> {
  const values = rawValues('depends-on')
  if (!values.length)
    return {}
  const { parseDependencyValue, resolveDependencyRefs } = await import('../src/dependencies')
  const parsed = values.map(value => parseDependencyValue(value!))
  const resolved = await resolveDependencyRefs(parsed, await registryRecords(registryDir), { baseCwd: originalCwd })
  return {
    dependsOn: resolved.dependsOn.length ? resolved.dependsOn : undefined,
    dependsOnSelector: resolved.dependsOnSelector.length ? resolved.dependsOnSelector : undefined,
  }
}

function duration(value?: string): number | undefined {
  if (value === undefined) return undefined
  if (value === '0') return 0
  const match = /^(\d+)(ms|s|m|h)$/.exec(value)
  if (!match) throw new Error(`invalid duration: ${value}`)
  return Number(match[1]) * ({ ms: 1, s: 1000, m: 60_000, h: 3_600_000 }[match[2]!] ?? 1)
}

function paths(opts: ServiceOptions) {
  const rpxDir = resolve(originalCwd, opts.rpxDir ?? getDaemonRpxDir())
  return { rpxDir, registryDir: resolve(originalCwd, opts.registryDir ?? join(rpxDir, 'registry.d')) }
}

function rawOptionPresent(name: string): boolean {
  return optionArgs.some(arg => arg === '--' + name || arg.startsWith('--' + name + '='))
}

function usesLinuxUserDaemon(opts: ServiceOptions & Partial<DaemonStartOptions>, daemonStart = false): boolean {
  return shouldUseLinuxUserDaemon({
    platform: process.platform,
    foreground: daemonStart && (opts.foreground || process.env.RPX_DAEMON_FOREGROUND === '1'),
    customRpxDir: rawOptionPresent('rpx-dir'),
    customRegistryDir: rawOptionPresent('registry-dir'),
    customHttpsPort: daemonStart && rawOptionPresent('https-port'),
    customHttpPort: daemonStart && rawOptionPresent('http-port'),
    customHostname: daemonStart && rawOptionPresent('hostname'),
    customListenPortStart: daemonStart && rawOptionPresent('listen-port-start'),
    customCertsDir: daemonStart && rawOptionPresent('certs-dir'),
    customWorkers: daemonStart && rawOptionPresent('workers'),
    noOnDemand: daemonStart && (opts.onDemand === false || rawOptionPresent('no-on-demand')),
  })
}

async function registryRecords(registryDir: string): Promise<PersistentServiceRecord[]> {
  // readAll adds only a legacy presentation field; uid records are validated by the registry.
  return (await readAll(registryDir)).map(({ source: _source, ...entry }) => entry as PersistentServiceRecord)
}

async function waitForServiceDaemonState(rpxDir: string, pid: number): Promise<DaemonState> {
  const deadline = Date.now() + 5000
  do {
    const state = await readDaemonState(rpxDir)
    if (state?.pid === pid) {
      if (!state.onDemand) throw new Error('daemon does not support service control; restart it with `rpx daemon:stop && rpx daemon:start` (legacy --no-on-demand daemon is running)')
      return state
    }
    await Bun.sleep(25)
  } while (Date.now() < deadline)
  throw new Error('timed out waiting for service daemon state')
}

async function waitForLinuxUserDaemonState(rpxDir: string, expectedPid?: number): Promise<DaemonState> {
  const deadline = Date.now() + 15_000
  do {
    const state = await readDaemonState(rpxDir)
    const pid = expectedPid ?? state?.pid
    if (state?.onDemand && pid !== undefined && state.pid === pid && await isDaemonRunning(rpxDir))
      return state
    await Bun.sleep(25)
  } while (Date.now() < deadline)
  throw new Error('timed out waiting for Linux user service daemon state')
}

function linuxUserDaemonDeps(opts: ServiceOptions & Partial<DaemonStartOptions>) {
  const { rpxDir } = paths(opts)
  return {
    daemonRunning: () => isDaemonRunning(rpxDir),
    readDaemonPid: () => readDaemonPid(rpxDir),
    readUnitStatus: () => readLinuxUserDaemonStatus(),
    ensureUnit: () => ensureLinuxUserDaemon(),
    restartUnit: () => restartLinuxUserDaemon(),
    stopDirect: async () => { await stopDaemon({ rpxDir, verbose: opts.verbose }) },
    waitForState: (pid?: number) => waitForLinuxUserDaemonState(rpxDir, pid),
    beforeMigrate: () => console.log('migrating detached rpx daemon into Linux user service; managed services will stop during the one-time migration'),
  }
}

async function readLinuxUserDaemonStatusSafely(): Promise<LinuxUserDaemonStatus> {
  try {
    return await readLinuxUserDaemonStatus()
  }
  catch (error) {
    return {
      name: LINUX_USER_DAEMON_UNIT,
      installed: false,
      enabled: null,
      activeState: null,
      mainPid: null,
      error: error instanceof Error ? error.message : String(error),
    }
  }
}

async function startOrReuseServiceDaemon(opts: ServiceOptions): Promise<DaemonState> {
  if (usesLinuxUserDaemon(opts))
    return startOrReuseLinuxUserDaemon(linuxUserDaemonDeps(opts))
  const { rpxDir, registryDir } = paths(opts)
  const ensured = await ensureDaemonRunning({ rpxDir, spawnCommand: [...defaultOnDemandDaemonSpawnCommand(), '--rpx-dir', rpxDir, '--registry-dir', registryDir], spawnCwd: originalCwd, waitForState: true, startupTimeoutMs: 15_000, verbose: opts.verbose })
  return waitForServiceDaemonState(rpxDir, ensured.pid)
}

async function controlResult(request: WriteControlRequestOptions): Promise<DaemonControlResult> {
  const written = await writeControlRequest(request)
  const state = ['start', 'restart', 'create-ephemeral'].includes(request.action) ? await readDaemonState(dirname(request.controlDir)) : null
  const startupTimeout = state?.startupTimeoutMs
  const timeoutMs = request.action === 'status'
    ? 1000
    : request.action === 'process-resources'
      ? 2000
      : typeof startupTimeout === 'number' && Number.isFinite(startupTimeout) && startupTimeout > 0 ? startupTimeout + 10_000 : 5000
  return waitForControlResult(written, request.controlDir, { timeoutMs })
}

function requireApplied(result: DaemonControlResult): void {
  if (result.outcome !== 'applied') throw new Error(`${result.error?.code ?? 'control_rejected'}: ${result.error?.message ?? 'daemon rejected operation'}`)
}

async function daemonRuntimeStatus(rpxDir: string, state: DaemonState): Promise<DaemonRuntimeStatus> {
  const controlDir = join(rpxDir, 'control.d')
  const request = await writeControlRequest({ controlDir, daemonInstanceId: state.instanceId, action: 'status' })
  try {
    const result = await waitForControlResult(request, controlDir, { timeoutMs: 1000 })
    requireApplied(result)
    if (!result.status) throw new Error('daemon status is missing')
    return result.status
  }
  catch (error) {
    await removeControlRequest(controlDir, request.requestId)
    throw error
  }
}

const daemonUpgradePreflights = new Map<string, Promise<DaemonUpgradeResult>>()

async function preflightServiceDaemon(opts: ServiceOptions, state: DaemonState, start: () => Promise<DaemonState> = () => startOrReuseServiceDaemon(opts)): Promise<DaemonUpgradeResult> {
  const { rpxDir } = paths(opts)
  const key = `${rpxDir}\0${state.instanceId}`
  const pending = daemonUpgradePreflights.get(key)
  if (pending) return pending

  if (usesLinuxUserDaemon(opts)) {
    const unit = await readLinuxUserDaemonStatusSafely()
    if (unit.error)
      return { state, upgraded: false }
    if (!isLinuxUserDaemonManaged(unit, state.pid))
      return { state, upgraded: false }
  }

  const preflight = maybeUpgradeIdleDaemon(state, version, {
    status: current => daemonRuntimeStatus(rpxDir, current),
    replace: async () => {
      if (usesLinuxUserDaemon(opts)) {
        const replacement = await tryRestartLinuxUserDaemon(state.pid, linuxUserDaemonDeps(opts))
        if (!replacement)
          throw new Error('Linux user daemon stopped being systemd-managed before idle upgrade')
        return replacement
      }
      await stopDaemon({ rpxDir, verbose: opts.verbose })
      return start()
    },
    debug: opts.verbose ? message => console.error(message) : undefined,
  }, localBuildId)
  daemonUpgradePreflights.set(key, preflight)
  try {
    return await preflight
  }
  catch (error) {
    daemonUpgradePreflights.delete(key)
    throw error
  }
}

async function ensureServiceDaemon(opts: ServiceOptions): Promise<DaemonState> {
  const state = await startOrReuseServiceDaemon(opts)
  return (await preflightServiceDaemon(opts, state)).state
}

async function maybeUpgradeExistingServiceDaemon(opts: ServiceOptions): Promise<DaemonUpgradeResult | null> {
  const { rpxDir } = paths(opts)
  const state = await readDaemonState(rpxDir)
  if (!state?.onDemand || !await isDaemonRunning(rpxDir)) return null
  return preflightServiceDaemon(opts, state)
}

async function snapshot(opts: ServiceOptions, autoUpgrade = true) {
  const { rpxDir, registryDir } = paths(opts)
  const preflight = autoUpgrade ? await maybeUpgradeExistingServiceDaemon(opts) : null
  const records = await registryRecords(registryDir)
  const state = preflight?.state ?? await readDaemonState(rpxDir)
  let runtime: DaemonRuntimeStatus | undefined = preflight?.status
  let unavailable: string | undefined
  if (state?.onDemand && !runtime) {
    try {
      runtime = await daemonRuntimeStatus(rpxDir, state)
    }
    catch (error) {
      unavailable = error instanceof Error ? error.message : String(error)
    }
  }
  else if (!state?.onDemand) unavailable = 'daemon is offline or does not support service status'
  if (!runtime) console.warn(`warning: runtime unavailable; ephemeral services omitted (${unavailable})`)
  const services = mergeServiceViews(records, runtime)
  for (const service of services) {
    const bound = runtime?.listeners.find(item => item.uid === service.uid)
    if (bound) service.listen = bound.target
  }
  return { records, services, runtime, state, unavailable }
}

type Snapshot = Awaited<ReturnType<typeof snapshot>>

function shortUid(uid: string, services: readonly ServiceView[]): string {
  let length = 8
  while (length < uid.length && services.some(service => service.uid !== uid && service.uid.startsWith(uid.slice(0, length)))) length++
  return uid.slice(0, length)
}

function select(services: ServiceView[], selector: ServiceSelector): ServiceView {
  const result = resolveServiceSelector(services, selector)
  if (result.kind === 'match') return result.service
  if (result.kind === 'not-found') throw new Error('not_found: no service matches selector')
  const candidates = (result.kind === 'ambiguous'
    ? result.services
    : [...new Map(result.matches.flatMap(match => match.services).map(service => [service.uid, service])).values()]
  ).sort((a, b) => a.uid.localeCompare(b.uid))
  throw new Error(`${result.kind === 'ambiguous' ? 'multiple services match' : 'selector conflict'}\n${candidates.map(service => `  ${shortUid(service.uid, services)}  id=${service.id ?? '-'}  cwd=${service.cwd ?? '-'}  to=${service.to ?? '-'}`).join('\n')}`)
}

async function managementSelector(token: string | undefined, opts: ServiceOptions, view: Snapshot): Promise<ServiceView> {
  const services = view.services
  const marker = cwdKey()
  const port = opts.listenPort === undefined ? undefined : listenerPort(opts.listenPort)
  if (port !== undefined && typeof port !== 'number') throw new Error('management --listen-port requires a numeric port')
  const numericToken = token !== undefined && /^\d+$/.test(token) ? Number(token) : undefined
  const selectedPort = port ?? numericToken
  const sharedPorts = view.runtime?.sharedPorts ?? view.state?.sharedPorts ?? []
  const candidates = selectedPort !== undefined && sharedPorts.includes(selectedPort)
    ? services.map(service => service.to ? { ...service, listen: { protocol: 'https' as const, resolvedPort: selectedPort } } : service)
    : services
  const explicit = opts.uid !== undefined || opts.id !== undefined || opts.to !== undefined || port !== undefined
  const cwd = opts.cwd !== undefined || marker !== undefined || (!token && !explicit) ? await realpath(resolve(originalCwd, opts.cwd ?? '.')) : undefined
  const selector: ServiceSelector = { token, uid: opts.uid, id: opts.id, to: opts.to, listenPort: port, cwd, cwdKey: marker }
  if (token && cwd === undefined && !explicit) {
    const initial = resolveServiceSelector(candidates, selector)
    if (initial.kind !== 'not-found') return services.find(service => service.uid === select(candidates, selector).uid)!
    selector.cwd = await realpath(originalCwd)
  }
  return services.find(service => service.uid === select(candidates, selector).uid)!
}

function publicUrl(service: ServiceView): string | undefined {
  if (service.publicUrl) return service.publicUrl
  if (service.to) return `https://${service.to}`
  const target = service.listen
  if (!target || !target.resolvedAddress || !target.resolvedPort) return undefined
  const address = target.resolvedAddress.includes(':') ? `[${target.resolvedAddress}]` : target.resolvedAddress
  return `${target.protocol ?? 'https'}://${address}:${target.resolvedPort}`
}

interface CommandJson {
  ok: boolean
  verb: 'start' | 'register' | 'stop' | 'restart' | 'unregister'
  action?: string
  uid?: string | null
  id?: string | null
  publicUrl?: string | null
  state?: string | null
  pid?: number | null
  skipSpawn?: boolean
  restarted?: boolean
  changedFields?: string[] | null
  code?: string | null
  message?: string
}

function emitJson(value: unknown): void {
  console.log(JSON.stringify(value, null, 2))
}

function positiveInteger(value: string | number | undefined, name: string): number | undefined {
  if (value === undefined) return undefined
  const n = Number(value)
  if (!Number.isInteger(n) || n <= 0) throw new Error(`${name} must be a positive integer`)
  return n
}

function followLog(logPath: string, startLines: number): void {
  const tail = createLogTail({
    logPath,
    tailLines: startLines,
    onData: chunk => process.stdout.write(chunk),
    onError: (error) => {
      console.error(error.message)
      process.exit(1)
    },
  })
  const cleanup = (): void => {
    void tail.stop().finally(() => process.exit(0))
  }
  process.once('SIGINT', cleanup)
  process.once('SIGTERM', cleanup)
  void tail.start()
}

/** 项目页面动作只复用现有 daemon，不借动作入口升级/启动整个 daemon。 */
async function scopedServiceDaemon(opts: ServiceOptions): Promise<DaemonState> {
  const state = await readDaemonState(paths(opts).rpxDir)
  if (!state?.onDemand || !isPidAlive(state.pid)) throw new Error('daemon_unavailable')
  return state
}

async function manage(verb: 'start' | 'stop' | 'restart' | 'logs' | 'unregister', token: string | undefined, opts: ServiceOptions): Promise<void> {
  if (cli.args.length > 1) throw new Error('only one selector is allowed')
  if (separator >= 0) throw new Error(`${verb} does not accept command argv`)
  if (verb === 'start') {
    const definitionOnly = ['force', 'env', 'idle-timeout', 'upstream-port', 'listen-address', 'listen-protocol', 'no-listen', 'check-cwd', 'no-check-cwd', 'skip-spawn']
    if (definitionOnly.some(name => optionArgs.some(arg => arg === `--${name}` || arg.startsWith(`--${name}=`)))) throw new Error('definition options require a command after --')
  }
  const { rpxDir, registryDir } = paths(opts)
  const view = await snapshot(opts, opts.scopeRoot === undefined && verb !== 'logs')
  const service = await managementSelector(token, opts, view)
  if (opts.scopeRoot) {
    const root = await canonicalProjectRoot(opts.scopeRoot)
    await assertProjectCwd(root, service.cwd)
  }
  const label = `${shortUid(service.uid, view.services)}${service.id ? ` (${service.id})` : ''}`
  if (verb === 'logs') {
    const n = positiveInteger(opts.lines, '--lines')
    const logPath = join(rpxDir, 'sites', `${service.uid}.log`)
    if (opts.f === true || opts.follow === true) {
      followLog(logPath, n ?? 15)
      return
    }
    const text = await readFile(logPath, 'utf8').catch(() => { throw new Error(`no log for ${label}; looked in ${logPath}`) })
    const lines = text.replace(/\n$/, '').split('\n')
    process.stdout.write(n === undefined ? text : `${lines.slice(-n).join('\n')}${text.endsWith('\n') ? '\n' : ''}`)
    return
  }
  if (verb === 'unregister' && service.persistence === 'ephemeral') throw new Error(`ephemeral service ${label} is not registered; use stop`)
  if (verb !== 'unregister' && service.kind === 'static') throw new Error('static service has no managed process')
  if (!view.runtime && (verb !== 'unregister' || view.state || await isDaemonRunning(rpxDir))) throw new Error(`daemon_unavailable: ${view.unavailable}`)
  if (verb === 'unregister') {
    // Reference scan BEFORE daemon detach: a failure here must leave the
    // running service intact rather than half-detached.
    const { hasDependentReferences } = await import('../src/dependencies')
    const dependents = hasDependentReferences(service.uid, await registryRecords(registryDir))
    if (dependents.length > 0)
      throw new Error(`cannot unregister ${label}: referenced by ${dependents.map(uid => uid.slice(0, 8)).join(', ')}`)
  }
  if (view.runtime && view.state) {
    requireApplied(await controlResult({ controlDir: join(rpxDir, 'control.d'), daemonInstanceId: view.state.instanceId, action: verb === 'unregister' ? 'detach' : verb, uid: service.uid, generation: service.generation }))
  }
  if (verb === 'unregister') {
    // Transaction re-checks references atomically against any promotion that
    // raced between the scan and the remove.
    await removePersistentService(service.uid, service.generation, { dir: registryDir })
  }
  if (opts.json) {
    emitJson({
      ok: true,
      verb,
      action: { start: 'started', stop: 'stopped', restart: 'restarted', unregister: 'unregistered' }[verb],
      uid: service.uid, id: service.id ?? null,
      publicUrl: publicUrl(service) ?? null, state: service.state ?? null, pid: service.pid ?? null,
    } satisfies CommandJson)
    return
  }
  console.log(`${{ start: 'started', stop: 'stopped', restart: 'restarted', unregister: 'unregistered' }[verb]} ${label}`)
}

async function definitionUid(token: string | undefined, opts: ServiceOptions): Promise<string | undefined> {
  if (token === undefined && opts.uid === undefined) return undefined
  if (!opts.force) throw new Error('definition uid requires --force')
  const records = await registryRecords(paths(opts).registryDir)
  const resolveUid = (uid: string) => {
    const match = resolveServiceSelector(records, { uid })
    if (match.kind === 'not-found') throw new Error('uid_not_found: no persistent definition exists for uid')
    return select(records, { uid }).uid
  }
  const uid = resolveUid(opts.uid ?? token!)
  if (token && resolveUid(token) !== uid) throw new Error('positional uid and --uid conflict')
  return uid
}

async function normalizeInput(input: ManagedServiceInput) {
  if (input.id !== undefined && !/^[a-zA-Z0-9._-]{1,128}$/.test(input.id)) throw new Error('invalid id')
  return normalizeManagedServiceInput({ ...input, cwd: await realpath(resolve(input.cwdBase ?? originalCwd, input.cwd)) })
}

async function define(verb: 'start' | 'register', token: string | undefined, opts: ServiceOptions): Promise<void> {
  cwdKey()
  if (cli.args.length > 1) throw new Error('only one selector is allowed')
  if (!opts.from && (opts.cleanUrls || opts.changeOrigin)) throw new Error('--clean-urls and --change-origin require static --from registration')
  if (opts.from && (rawValues('env').length || opts.idleTimeout !== undefined || opts.upstreamPort !== undefined || opts.serviceType !== undefined || checkCwdChoice() !== undefined)) throw new Error('managed process options are not valid for static registration')
  if (opts.config && separator >= 0) throw new Error('--config and a command after -- are mutually exclusive')
  if (rawValues('ref').length > 0 && !opts.config) throw new Error('--ref requires --config')
  if (opts.config && rawValues('depends-on').length > 0 && rawValues('ref').length === 0) throw new Error('--depends-on with --config requires an explicit --ref')
  if (opts.config && (token || opts.uid || opts.id || opts.to || opts.cwd || cwdKey() !== undefined || opts.from || opts.listenPort !== undefined || opts.listenPortStart !== undefined || opts.listenProtocol !== undefined || opts.listenAddress !== undefined || opts.listen === false || opts.idleTimeout !== undefined || opts.upstreamPort !== undefined || opts.serviceType !== undefined || checkCwdChoice() !== undefined)) throw new Error('--config accepts only --force; register may additionally use --skip-spawn')
  if (verb === 'start' && opts.config && opts.skipSpawn) throw new Error('start --config does not accept --skip-spawn')
  if (verb === 'start' && !opts.config && separator < 0 && !opts.from) return manage('start', token, opts)
  if (opts.from && (verb !== 'register' || separator >= 0 || !opts.to)) throw new Error('static registration requires --from and --to without command argv')
  if (!opts.from && !opts.config && commandArgv.length === 0) throw new Error('register requires a command after -- or --config')
  const uid = await definitionUid(token, opts)
  const { rpxDir, registryDir } = paths(opts)
  if (opts.scopeRoot && !opts.config) throw new Error('--scope-root definitions require --config')
  const obtainDaemon = () => opts.scopeRoot ? scopedServiceDaemon(opts) : ensureServiceDaemon(opts)
  if (!opts.skipSpawn && !opts.scopeRoot) await obtainDaemon()
  const deps: ServiceCommandDeps = { rpxDir, registryDir, beforeRestart: ({ changedFields }) => { if (!opts.json) console.log(`changed fields: ${changedFields.join(', ')}`) } }
  let lastService: ServiceView | undefined
  const batchRows: CommandJson[] = []
  deps.control = async (request) => {
    const state = await obtainDaemon()
    if (request.action === 'restart' && !opts.json) console.log(`restarting ${request.uid!.slice(0, 8)} (definition changed)`)
    const base = { controlDir: join(rpxDir, 'control.d'), daemonInstanceId: state.instanceId }
    const result = await controlResult(request.action === 'create-ephemeral'
      ? { ...base, action: request.action, definition: request.definition! }
      : { ...base, action: request.action, uid: request.uid!, generation: request.generation! })
    lastService = result.service
    return result.outcome === 'applied' ? { ok: true } : { ok: false, code: result.error?.code, message: result.error?.message }
  }
  const buildRow = (result: DefinitionCommandResult, id?: string, resolvedPublicUrl?: string): CommandJson => ({
    ok: result.ok,
    verb,
    action: verb === 'start' ? result.action === 'unchanged' ? 'already running' : result.ok ? 'started' : undefined : result.ok ? 'registered' : undefined,
    uid: (result.uid ?? lastService?.uid) ?? null, id: id ?? lastService?.id ?? null,
    publicUrl: resolvedPublicUrl ?? null, state: lastService?.state ?? null, pid: lastService?.pid ?? null,
    skipSpawn: opts.skipSpawn || undefined,
    restarted: result.restarted || undefined, changedFields: result.changedFields ?? null,
    code: result.code ?? null, message: result.message,
  })
  const render = async (result: DefinitionCommandResult, id?: string) => {
    const resultUid = result.uid ?? lastService?.uid
    if (!result.ok) {
      if (opts.json) {
        const row = buildRow(result, id)
        if (!row.message) row.message = `${result.code}: ${result.message}${resultUid ? `; uid=${resultUid}; logs: ${join(rpxDir, 'sites', `${resultUid}.log`)}` : ''}`
        if (opts.config) { batchRows.push(row); emitJson(batchRows); process.exit(1) }
        emitJson(row)
        process.exit(1)
      }
      throw new Error(`${result.code}: ${result.message}${resultUid ? `; uid=${resultUid}; logs: ${join(rpxDir, 'sites', `${resultUid}.log`)}` : ''}`)
    }
    if (verb === 'register' && !opts.skipSpawn) {
      const state = await obtainDaemon()
      const deadline = Date.now() + 5000
      do {
        const status = await controlResult({ controlDir: join(rpxDir, 'control.d'), daemonInstanceId: state.instanceId, action: 'status' })
        requireApplied(status)
        lastService = status.status?.services?.find(service => service.uid === resultUid)
        if (lastService && (lastService.to || lastService.listen === false || publicUrl(lastService))) break
        await Bun.sleep(25)
      } while (Date.now() < deadline)
      if (!lastService || (!lastService.to && lastService.listen !== false && !publicUrl(lastService))) throw new Error(`timed out waiting for registered service ${resultUid}; logs: ${join(rpxDir, 'sites', `${resultUid}.log`)}`)
    }
    let resolvedPublicUrl = lastService ? publicUrl(lastService) : undefined
    if (resultUid && !resolvedPublicUrl && !opts.skipSpawn) {
      const current = await registryRecords(registryDir)
      const entry = current.find(record => record.uid === resultUid)
      if (entry) resolvedPublicUrl = publicUrl(entry)
    }
    if (opts.json) {
      const row = buildRow(result, id, resolvedPublicUrl)
      if (opts.config) { batchRows.push(row); lastService = undefined; return }
      emitJson(row)
      lastService = undefined
      return
    }
    if (result.changedFields?.length && !result.restarted) console.log(`changed fields: ${result.changedFields.join(', ')}`)
    const action = verb === 'start' ? result.action === 'unchanged' ? 'already running' : 'started' : 'registered'
    console.log(`${action} ${resultUid?.slice(0, 8) ?? '-'}${id ? ` (${id})` : ''}${resolvedPublicUrl ? ` ${resolvedPublicUrl}` : ''}${opts.skipSpawn ? ' (daemon spawn skipped)' : ''}`)
    lastService = undefined
  }
  if (opts.config) {
    const configPath = resolve(originalCwd, opts.config)
    // A runtime --depends-on / --env applies to the selected refs only: the
    // checkout it names belongs to this start, not to the config file.
    const cliDependencies = rawValues('depends-on').map((value) => {
      if (typeof value !== 'string' || value === '') throw new Error('--depends-on requires a non-empty selector')
      return value
    })
    const cliEnv = parseEnv()
    const selected = selectConfigSites(await loadConfigManagedSites(configPath), refValues())
    const withCliOverrides = selected.map((site) => {
      const dependsOn = cliDependencies.length > 0 ? [...site.dependsOn, ...cliDependencies] : site.dependsOn
      const input = cliEnv ? { ...site.input, env: { ...site.input.env, ...cliEnv } } : site.input
      return { ...site, dependsOn, input }
    })
    const sites = await expandConfigRefs(withCliOverrides, { configPath })
    const records = await registryRecords(registryDir)
    const scope = opts.scopeRoot ? await canonicalProjectRoot(opts.scopeRoot) : undefined
    if (scope) await assertScopedDefinitions(scope, sites.map(site => site.input), records)
    const plan = await planConfigBatch(sites, records, {
      verb,
      force: opts.force === true,
      configDir: dirname(configPath),
    })
    if (scope) {
      assertScopedPlan(scope, plan, records)
      const byUid = new Map(plan.persistentRecords.map(record => [record.uid, record]))
      for (const item of plan.items) {
        for (const dependency of item.input.dependsOn ?? []) await assertProjectCwd(scope, byUid.get(dependency.uid)?.cwd)
      }
      if (!opts.skipSpawn) await obtainDaemon()
    }
    const committed = await commitManagedConfigBatch(plan.commitItems, deps, {
      offline: opts.skipSpawn,
      verifyPlan: current => {
        validateConfigBatchSelectorAssumptions(current, plan.selectorAssumptions)
        if (scope) assertScopedPlan(scope, plan, current)
      },
    })
    const batchUids = new Map(plan.items.filter(item => item.uid).map(item => [item.uid!, item.index]))
    const dependencyIndexes = new Set<number>()
    for (const item of plan.items) {
      for (const dependency of item.input.dependsOn ?? []) {
        const index = batchUids.get(dependency.uid)
        if (index !== undefined)
          dependencyIndexes.add(index)
      }
    }
    const labels = new Map(plan.items.map(item => [
      item.index,
      (item.ref ?? item.input.id ?? item.input.to ?? item.uid?.slice(0, 8) ?? 'ephemeral')
        + (dependencyIndexes.has(item.index) ? ' [dependency]' : ''),
    ]))
    if (verb === 'register') {
      for (const [index, item] of plan.items.entries()) {
        if (!item.persistent)
          continue
        await render(committed.filter(result => result.uid === item.uid)[0]!, labels.get(index))
      }
      if (opts.json) emitJson(batchRows)
      return
    }

    const state = await ensureServiceDaemon(opts)
    const current = await registryRecords(registryDir)
    for (const index of plan.startOrder) {
      const item = plan.items.find(candidate => candidate.index === index)!
      const label = labels.get(index)
      const result = item.persistent
        ? await controlResult({ controlDir: join(rpxDir, 'control.d'), daemonInstanceId: state.instanceId, action: 'start', uid: item.uid!, generation: current.find(record => record.uid === item.uid)!.generation })
        : await controlResult({ controlDir: join(rpxDir, 'control.d'), daemonInstanceId: state.instanceId, action: 'create-ephemeral', definition: item.input })
      lastService = result.service
      if (result.outcome !== 'applied') {
        await render({ ok: false, uid: item.uid, code: result.error?.code, message: result.error?.message }, label)
        if (opts.json) return
        return
      }
      await render({ ok: true, uid: item.uid, action: 'started' }, label)
    }
    if (opts.json) emitJson(batchRows)
    return
  }
  let definition: DefinitionCommand
  if (opts.from) {
    listener(opts)
    definition = { verb: 'register-static', uid, force: opts.force === true, input: { id: opts.id, to: opts.to, from: opts.from, cwd: opts.cwd ? await realpath(resolve(originalCwd, opts.cwd)) : undefined, cwdKey: cwdKey(), cleanUrls: opts.cleanUrls, changeOrigin: opts.changeOrigin } }
  }
  else {
    const upstreamPort = opts.upstreamPort === undefined ? undefined : listenerPort(opts.upstreamPort)
    const serviceListenPortStart = listenPortStart(opts.listenPortStart)
    if (upstreamPort !== undefined && typeof upstreamPort !== 'number') throw new Error('upstream port must be numeric')
    const dependencyRefs = await parseDependencyRefs(registryDir)
    const input = await normalizeInput({ id: opts.id, to: opts.to, cwd: opts.cwd ?? originalCwd, cwdBase: originalCwd, cwdKey: cwdKey(), rawCwdKeys: rawValues('cwd-key', true), command: commandArgv, serviceType: opts.serviceType, env: parseEnv(), idleTimeoutMs: duration(opts.idleTimeout), checkCwdOnIdle: checkCwdChoice(), upstreamPort, listen: listener(opts), listenPortStart: serviceListenPortStart, ...dependencyRefs })
    definition = { verb, uid, force: opts.force === true, input }
  }
  if (definition.input.to && !opts.skipSpawn) {
    // `--to` is a hostname/SNI route; it only exists while the shared HTTPS
    // gateway is actually bound. Registering it against an IP:port-only daemon
    // would produce a service nobody can reach — fail with the reason instead.
    const daemon = await ensureServiceDaemon(opts)
    // Older daemons don't publish sharedGatewayPort; they always serve :443,
    // so infer gateway availability from sharedPorts for them.
    const sharedGateway = daemon.sharedGatewayPort ?? (daemon.sharedPorts?.includes(443) || daemon.sharedPorts?.includes(80) ? (daemon.sharedPorts.find(p => p === 443) ?? 80) : null)
    if (sharedGateway == null)
      throw new Error(`shared gateway unavailable: --to hostname routes require the daemon's shared 80/443 listener, but it is disabled or failed to bind. Remove --to for IP:port access, or enable a shared port in <rpxDir>/config.json ("daemon": {"httpsPort": 443})`)
  }
  await render(await executeDefinitionCommand(definition, deps), opts.id)
}

function selectorOptions(command: ReturnType<CLI['command']>) {
  return command
    .option('--uid <uid>', 'Full uid or unique hexadecimal prefix')
    .option('--id <id>', 'Explicit service alias (including hex-shaped ids)')
    .option('--to <host>', 'Public hostname')
    .option('--listen-port <port>', 'Public listener port')
    .option('--cwd <path>', 'Canonical service working directory')
    .option('--cwd-key [marker]', 'Exact cwd identity; bare claims the cwd')
    .option('--rpx-dir <path>', 'Override the rpx state dir')
    .option('--registry-dir <path>', 'Override the registry dir')
    .option('--verbose', 'Enable verbose logging')
}

for (const verb of ['start', 'register'] as const) {
  selectorOptions(cli.command(`${verb} [selector]`, verb === 'start' ? 'Create and start a service, or start an existing selector' : 'Register a persistent service definition'))
    .option('--force', 'Create or update using the highest-priority identity')
    .option('--config <path>', 'Read all managed service parameters from a config batch')
    .option('--ref <ref>', 'Limit --config to the named site refs (repeatable, dependencies included)')
    .option('--scope-root <path>', 'Require definitions and dependencies to remain inside this canonical project root')
    .option('--from <upstream>', 'Static route upstream (register only)')
    .option('--service-type <type>', 'Managed service type: web or api')
    .option('--listen-protocol <protocol>', 'Dedicated listener protocol: http or https')
    .option('--listen-address <address>', 'Dedicated listener address')
    .option('--listen-port-start <port>', 'Start automatic listener allocation at this port')
    .option('--env <KEY=VALUE>', 'Process environment (repeatable)')
    .option('--depends-on <selector>', 'Dependency selector, optionally alias=selector (repeatable)')
    .option('--idle-timeout <duration>', 'Idle timeout: ms, s, m, h; default 15m; 0 disables')
    .option('--upstream-port <port>', 'Fixed upstream port')
    .option('--check-cwd', 'Remove the registration when its cwd disappears (off by default)')
    .option('--clean-urls', 'Static route clean URLs')
    .option('--change-origin', 'Static route Origin rewriting')
    .option('--skip-spawn', 'Do not spawn the daemon for registration')
    .option('--json', 'Emit machine-readable JSON instead of a human summary')
    .action((token: string | undefined, opts: ServiceOptions) => define(verb, token, opts))
}
for (const verb of ['stop', 'restart', 'logs', 'unregister'] as const) {
  const command = selectorOptions(cli.command(`${verb} [selector]`, `${verb} a service selected by uid, id, hostname, port or cwd`))
  if (verb === 'stop' || verb === 'restart') command.option('--scope-root <path>', 'Require the service to remain inside this canonical project root')
  if (verb === 'logs') {
    command.option('-f, --follow', 'Follow log output after the last 15 lines')
    command.option('--lines <n>', 'Show the last N log lines')
  }
  else {
    command.option('--json', 'Emit machine-readable JSON instead of a human summary')
  }
  command.action((token: string | undefined, opts: ServiceOptions) => manage(verb, token, opts))
}

function serviceRows(view: Snapshot) {
  return view.services.map((service) => {
    const live = view.runtime?.services?.find(item => item.uid === service.uid)
    const site = view.runtime?.sites.find(item => item.uid === service.uid)
    const state = live?.state as string | undefined
    let listen = service.listen || null
    if (!live && listen) {
      const { resolvedAddress: _address, resolvedPort: _port, ...requested } = listen
      listen = requested
    }
    // Resolve each dependency edge against the same snapshot so a caller sees
    // which checkout an alias points at and whether that target still exists.
    const dependencies = (service.dependsOn ?? []).map((edge) => {
      const target = view.services.find(item => item.uid === edge.uid)
      const targetLive = target ? view.runtime?.services?.find(item => item.uid === target.uid) : undefined
      // The daemon's internal `ready` is the public `running`.
      const targetState = targetLive?.state as string | undefined
      return {
        alias: edge.alias ?? null,
        uid: edge.uid,
        state: target ? (targetState === 'ready' ? 'running' : targetState ?? null) : 'pending',
        cwd: target?.cwd ?? null,
        cwdKey: target?.cwdKey ?? null,
      }
    })
    return {
      uid: service.uid, id: service.id ?? null, cwdKey: service.cwdKey ?? null,
      kind: service.kind, persistence: service.persistence, state: state === 'ready' ? 'running' : state ?? null,
      cwd: service.cwd ?? null, to: service.to ?? null, listen,
      // Keep `null` for "no edges" so the row schema does not change shape for
      // every service that has none.
      dependsOn: dependencies.length ? dependencies : null,
      dependsOnSelector: service.dependsOnSelector ?? null,
      envResolved: envResolution(service, view),
      upstream: live ? service.from ?? null : null, publicUrl: live ? publicUrl(service) ?? null : null,
      pid: live ? site?.pid ?? service.pid ?? null : null, idleTimeoutMs: service.idleTimeoutMs ?? null,
      activeConnections: live ? site?.activeConnections ?? 0 : null,
    }
  })
}

interface CliEnvResolution {
  injected: Record<string, string>
  empty: string[]
  unset: string[]
  error?: string
}

/** How a service's env templates resolve right now, or null when it has none. */
function envResolution(service: RegistryEntry, view: Snapshot): CliEnvResolution | null {
  if (!service.env || Object.keys(service.env).length === 0)
    return null
  try {
    const rendered = renderDependencyEnv({ owner: service, records: view.services, env: service.env })
    if (rendered.templated.length === 0)
      return null
    const skipped = new Set([...rendered.empty, ...rendered.unset])
    // Only templated keys: a literal value may be a secret and `sites` output
    // has never echoed env values.
    const injected = Object.fromEntries(
      Object.entries(rendered.env).filter(([key]) => rendered.templated.includes(key) && !skipped.has(key)),
    )
    return { injected, empty: rendered.empty, unset: rendered.unset }
  }
  catch (error) {
    return { injected: {}, empty: [], unset: [], error: error instanceof Error ? error.message : String(error) }
  }
}

type ServiceRow = ReturnType<typeof serviceRows>[number]

function formatDependencyRow(row: ServiceRow): string {
  // `alias→target(state /checkout)` keeps the two facts a per-task binding
  // needs: which service, and which checkout it is. An edge whose target left
  // the registry reads `pending` instead of disappearing.
  const resolved = (row.dependsOn ?? []).map((edge) => {
    const name = edge.alias ?? edge.uid.slice(0, 8)
    const label = edge.cwdKey ?? edge.uid.slice(0, 8)
    const where = edge.cwd ? ` ${edge.cwd}` : ''
    return `${name}\u2192${label}(${edge.state ?? 'unknown'}${where})`
  })
  const dangling = row.dependsOnSelector?.map(entry => entry.alias ? `${entry.alias}=${entry.selector}` : entry.selector) ?? []
  const unresolvedEnv = row.envResolved
    ? [...(row.envResolved.unset ?? []), ...(row.envResolved.empty ?? [])]
    : []
  const parts: string[] = []
  if (resolved.length)
    parts.push(`deps=${resolved.join(',')}`)
  if (dangling.length)
    parts.push(`pending=${dangling.join(',')}`)
  if (unresolvedEnv.length)
    parts.push(`unbound=${unresolvedEnv.join(',')}`)
  return parts.length ? parts.join('  ') : 'deps=-'
}

function printServiceRow(row: ServiceRow, view: Snapshot, long?: boolean) {
  console.log(`${long ? row.uid : shortUid(row.uid, view.services)}  id=${row.id ?? '-'}  cwd-key=${row.cwdKey ?? '-'}  ${row.kind}/${row.persistence}  ${row.state ?? 'unavailable'}`)
  console.log(`  cwd=${row.cwd ?? '-'}  url=${row.publicUrl ?? '-'}  pid=${row.pid ?? '-'}  upstream=${row.upstream ?? '-'}  idle=${row.idleTimeoutMs === 0 ? 'off' : row.idleTimeoutMs ?? '-'}  active=${row.activeConnections ?? '-'}`)
  console.log(`  ${formatDependencyRow(row)}`)
}

// Build a selector only from explicit signals so a bare `sites` still lists all
// services instead of implicitly narrowing to the current working directory.
async function optionalSelector(token: string | undefined, opts: ServiceOptions, verb = 'sites'): Promise<ServiceSelector | undefined> {
  const marker = cwdKey()
  const port = opts.listenPort === undefined ? undefined : listenerPort(opts.listenPort)
  if (port !== undefined && typeof port !== 'number') throw new Error(`${verb} --listen-port requires a numeric port`)
  const hasSelector = token !== undefined || opts.uid !== undefined || opts.id !== undefined
    || opts.to !== undefined || port !== undefined || opts.cwd !== undefined || marker !== undefined
  if (!hasSelector) return undefined
  const cwd = opts.cwd !== undefined || marker !== undefined ? await realpath(resolve(originalCwd, opts.cwd ?? '.')) : undefined
  return { token, uid: opts.uid, id: opts.id, to: opts.to, listenPort: port, cwd, cwdKey: marker }
}

function formatBytes(bytes: number): string {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(2)} GiB`
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MiB`
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KiB`
  return `${bytes} B`
}

function printProcessResources(label: string, resource: ProcessTreeResourceDto): void {
  console.log(`${label}  pid=${resource.rootPid}  children=${Math.max(0, resource.processCount - 1)}  cpu=${resource.cpuPercent.toFixed(1)}%  rss=${formatBytes(resource.rssBytes)}`)
}

async function requestProcessResources(opts: ServiceOptions, target: { kind: 'daemon' } | { kind: 'service', uid: string }): Promise<ProcessTreeResourceDto> {
  const { rpxDir } = paths(opts)
  const state = await readDaemonState(rpxDir)
  if (!state || !state.onDemand || !await isDaemonRunning(rpxDir))
    throw new Error('rpx daemon is not running or does not support process resources')
  const controlDir = join(rpxDir, 'control.d')
  const request = await writeControlRequest({ controlDir, daemonInstanceId: state.instanceId, action: 'process-resources', target })
  try {
    const result = await waitForControlResult(request, controlDir, { timeoutMs: 2000 })
    requireApplied(result)
    if (!isProcessTreeResourceDto(result.resource))
      throw new Error('daemon process resource result is missing or invalid')
    return result.resource
  }
  catch (error) {
    await removeControlRequest(controlDir, request.requestId)
    throw error
  }
}

selectorOptions(cli.command('sites [selector]', 'List services, or show one selected by uid, id, hostname, port or cwd'))
  .option('--running', 'Show starting/running managed and active static services')
  .option('--long', 'Show full uids')
  .option('--json', 'Emit normalized service records with full uids')
  .action(async (token: string | undefined, opts: ServiceOptions & { running?: boolean, long?: boolean, json?: boolean }) => {
    if (cli.args.length > 1) throw new Error('only one selector is allowed')
    const view = await snapshot(opts)
    const all = serviceRows(view)
    const selector = await optionalSelector(token, opts)
    if (selector) {
      if (opts.running) throw new Error('--running cannot be combined with a selector')
      const service = select(view.services, selector)
      const row = all.find(item => item.uid === service.uid)!
      if (opts.json) { console.log(JSON.stringify(row, null, 2)); return }
      printServiceRow(row, view, opts.long)
      return
    }
    const rows = opts.running ? all.filter(row => row.kind === 'static' ? row.state === 'active' : row.state === 'starting' || row.state === 'running') : all
    if (opts.json) { console.log(JSON.stringify(rows, null, 2)); return }
    if (!rows.length) { console.log('no services'); return }
    for (const row of rows) printServiceRow(row, view, opts.long)
  })

// Strictly read-only status reader for external tools. It never upgrades,
// restarts, or spawns the daemon, so it is safe to poll: the snapshot is always
// requested with autoUpgrade disabled and daemon liveness comes from the pid file.
selectorOptions(cli.command('inspect [selector]', 'Read live daemon and service state as JSON; never upgrades or starts the daemon'))
  .option('--json', 'Emit the stable inspect JSON envelope (schemaVersion 1)')
  .action(async (token: string | undefined, opts: ServiceOptions & { json?: boolean }) => {
    if (cli.args.length > 1) throw new Error('only one selector is allowed')
    const { rpxDir } = paths(opts)
    const selector = await optionalSelector(token, opts, 'inspect')
    const result = await collectInspectReport(selector, {
      snapshot: autoUpgrade => snapshot(opts, autoUpgrade),
      rows: view => serviceRows(view),
      resolve: (services, item) => select(services, item),
      daemon: async () => {
        const pid = await readDaemonPid(rpxDir)
        const running = pid !== null && isPidAlive(pid)
        return { running, pid: running ? pid : null }
      },
    })
    if (opts.json) {
      console.log(JSON.stringify(result.report, null, 2))
      return
    }
    console.log(result.report.daemon.running ? `rpx daemon: running (pid=${result.report.daemon.pid})` : 'rpx daemon: not running')
    if (!result.rows.length) {
      console.log('no services')
      return
    }
    for (const row of result.rows) printServiceRow(row, result.view)
  })

cli.command('config:resolve [path]', 'Resolve rpx.config.ts sites to service identities without changing the registry')
  .option('--ref <ref>', 'Resolve only the named site refs (repeatable, dependencies included)')
  .option('--rpx-dir <path>', 'Override the rpx state dir')
  .option('--registry-dir <path>', 'Override the registry dir')
  .option('--json', 'Emit the stable resolve JSON envelope (schemaVersion 1)')
  .action(async (target: string | undefined, opts: ServiceOptions & { json?: boolean }) => {
    if (cli.args.length > 1) throw new Error('only one config path is allowed')
    const configPath = resolve(originalCwd, target ?? 'rpx.config.ts')
    const sites = selectConfigSites(await loadConfigManagedSites(configPath), refValues())
    const report = buildConfigResolveReport(configPath, sites, await registryRecords(paths(opts).registryDir))
    if (opts.json) {
      console.log(JSON.stringify(report, null, 2))
      return
    }
    if (report.sites.length === 0) {
      console.log('config defines no services')
      return
    }
    for (const site of report.sites) {
      const label = site.ref ?? site.id ?? site.cwd
      const identity = site.registered ? `registered ${site.uid!.slice(0, 8)}` : 'not registered'
      console.log(`${label}  ${site.cwd}  ${site.persistence}  ${identity}`)
    }
  })

selectorOptions(cli.command('ps [selector]', 'Show process-tree CPU and memory for the daemon or one service'))
  .option('--json', 'Emit the process resource object as JSON')
  .action(async (token: string | undefined, opts: ServiceOptions & { json?: boolean }) => {
    if (cli.args.length > 1) throw new Error('only one selector is allowed')
    const hasSelector = token !== undefined || opts.uid !== undefined || opts.id !== undefined
      || opts.to !== undefined || opts.listenPort !== undefined || opts.cwd !== undefined
      || rawValues('cwd-key', true).length > 0
    let label = 'daemon'
    let target: { kind: 'daemon' } | { kind: 'service', uid: string } = { kind: 'daemon' }
    if (hasSelector) {
      const view = await snapshot(opts)
      const selector = await optionalSelector(token, opts)
      if (!selector) throw new Error('service selector is required')
      const service = select(view.services, selector)
      target = { kind: 'service', uid: service.uid }
      label = service.id ?? shortUid(service.uid, view.services)
    }
    const resource = await requestProcessResources(opts, target)
    if (opts.json) console.log(JSON.stringify(resource, null, 2))
    else printProcessResources(label, resource)
  })

interface GatewayCliOptions {
  sitesDir?: string
  certsDir?: string
  https?: boolean
  httpPort?: number | string
  httpsPort?: number | string
  localCaDir?: string
  localCaHosts?: string
  localCaIps?: string
  installTrust?: boolean
  maxTlsContexts?: number | string
  verbose?: boolean
}
function gatewayPort(value: number | string | undefined): number | undefined {
  if (value === undefined) return undefined
  const port = Number(value)
  if ((typeof value === 'string' && value.trim() === '') || !Number.isInteger(port) || port < 0 || port > 65535) throw new Error('invalid port: ' + JSON.stringify(value))
  return port
}
function daemonWorkers(value: number | string | undefined): number | undefined {
  if (value === undefined) return undefined
  const workers = Number(value)
  if ((typeof value === 'string' && value.trim() === '') || !Number.isInteger(workers) || workers <= 0) throw new Error('invalid workers: ' + JSON.stringify(value))
  return workers
}

function listenPortStart(value: number | string | undefined): number | undefined {
  if (value === undefined) return undefined
  const port = Number(value)
  if ((typeof value === 'string' && value.trim() === '') || !Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('invalid listen port start: ' + JSON.stringify(value))
  return port
}
function parseList(value?: string): string[] { return (value ?? '').split(',').map(entry => entry.trim()).filter(Boolean) }
cli.command('gateway', 'Serve every app fragment under a sites.d directory on :80/:443 (production gateway)')
  .option('--sites-dir <path>', `Directory of per-app <slug>.json fragments (default ${DEFAULT_GATEWAY_SITES_DIR})`)
  .option('--certs-dir <path>', `Fallback directory of real PEM certs when no fragment names one (default ${DEFAULT_GATEWAY_CERTS_DIR})`)
  .option('--no-https', 'Serve plain HTTP on the http port only; bind nothing on the https port')
  .option('--http-port <port>', 'Shared HTTP port: redirect + ACME http-01, or the only listener with --no-https (default 80)')
  .option('--https-port <port>', 'Shared HTTPS port (default 443)')
  .option('--local-ca-dir <path>', 'LAN production mode: directory for a local Root CA and its leaf (enables localCa)')
  .option('--local-ca-hosts <hosts>', 'Comma-separated LAN hostnames the local leaf must cover (e.g. pi-stacks.local)')
  .option('--local-ca-ips <ips>', 'Comma-separated IP addresses the local leaf must cover (e.g. 192.168.1.20)')
  .option('--install-trust', 'Install the local Root CA into the system trust store on start (needs root)')
  .option('--max-tls-contexts <n>', 'Memory guard: most SNI certificates kept live (default 256)')
  .option('--verbose', 'Enable verbose logging (default on; RPX_VERBOSE=false turns it off)')
  .example('rpx gateway --sites-dir /etc/rpx/sites.d')
  .example('rpx gateway --sites-dir /etc/rpx/sites.d --no-https --http-port 8080')
  .example('rpx gateway --local-ca-dir /etc/rpx/local-ca --local-ca-hosts pi-stacks.local --local-ca-ips 192.168.1.20 --install-trust')
  .action(async (opts: GatewayCliOptions) => {
    try {
      const hosts = parseList(opts.localCaHosts)
      const ips = parseList(opts.localCaIps)
      if ((hosts.length || ips.length || opts.installTrust) && !opts.localCaDir) throw new Error('--local-ca-hosts / --local-ca-ips / --install-trust need --local-ca-dir')
      if (opts.localCaDir && !hosts.length) throw new Error('--local-ca-dir needs at least one --local-ca-hosts entry')
      await startGateway({ sitesDir: opts.sitesDir ?? DEFAULT_GATEWAY_SITES_DIR, certsDir: opts.certsDir, https: opts.https !== false, httpPort: gatewayPort(opts.httpPort), httpsPort: gatewayPort(opts.httpsPort), maxTlsContexts: opts.maxTlsContexts === undefined ? undefined : Number.parseInt(String(opts.maxTlsContexts), 10), localCa: opts.localCaDir ? { dir: opts.localCaDir, hosts, ips, installTrust: opts.installTrust === true } : undefined, verbose: opts.verbose === undefined ? undefined : opts.verbose })
    }
    catch (error) {
      console.error('Failed to start rpx gateway: ' + (error as Error).message)
      process.exit(1)
    }
  })

interface DaemonStartOptions extends ServiceOptions {
  httpsPort?: number | string
  httpPort?: number | string
  hostname?: string
  certsDir?: string
  onDemand?: boolean
  foreground?: boolean
  workers?: number | string
  verbose?: boolean
}
cli.command('daemon:start', 'Start the rpx daemon as a background process (shared :80/:443 gateway off by default, on-demand service control)')
  .option('--rpx-dir <path>', 'Override the rpx state dir (default ~/.stacks/rpx)')
  .option('--registry-dir <path>', 'Override the registry dir (default <rpx-dir>/registry.d)')
  .option('--https-port <port>', 'Shared HTTPS gateway port (default: off; set here or via daemon.httpsPort in <rpxDir>/config.json)')
  .option('--http-port <port>', 'Shared HTTP redirect/ACME port; 0 to disable (default: off; set here or via daemon.httpPort in <rpxDir>/config.json)')
  .option('--hostname <host>', 'Bind address (default 0.0.0.0)', { default: '0.0.0.0' })
  .option('--listen-port-start <port>', 'Default starting port for automatic dedicated listeners (1024-65535; default from <rpxDir>/config.json)')
  .option('--certs-dir <path>', 'Directory of real PEM certs for per-domain SNI')
  .option('--workers <n>', 'Run as a multi-core cluster of N worker processes (requires --no-on-demand)')
  .option('--foreground', 'Run attached to this terminal instead of spawning the background daemon (logs stay on stdout/stderr)')
  .option('--no-on-demand', 'Legacy plain-proxy mode: no service control channel, no site supervision (on-demand is the default)')
  .option('--verbose', 'Enable verbose logging')
  .example('rpx daemon:start')
  .example('rpx daemon:start --foreground')
  .action(async (opts: DaemonStartOptions) => {
    try {
      // Defaults: detached background process + on-demand service control.
      const onDemand = opts.onDemand !== false
      const workers = daemonWorkers(opts.workers)
      const httpsPort = gatewayPort(opts.httpsPort)
      const httpPort = gatewayPort(opts.httpPort)
      const listenStart = listenPortStart(opts.listenPortStart)
      if ((workers ?? 1) > 1 && onDemand)
        throw new Error('on-demand service control requires a single worker; pass --no-on-demand for cluster mode')

      const { rpxDir, registryDir } = paths(opts)

      // Foreground: serve inside this process. RPX_DAEMON_FOREGROUND survives
      // the sudo re-exec (the elevation path forwards RPX_* env) so the
      // elevated copy serves instead of detaching again.
      if (opts.foreground || process.env.RPX_DAEMON_FOREGROUND === '1') {
        process.env.RPX_DAEMON_FOREGROUND = '1'
        // Importing gateway (top-level CLI import) pulls in start.ts, which
        // registers its own SIGINT/SIGTERM handlers for legacy standalone
        // proxy mode. Its cleanup() ends in a synchronous process.exit(0),
        // racing the daemon's async shutdown (pid lock release, state
        // removal, DNS teardown) and leaving stale files behind. The daemon
        // process must have exactly one signal owner: runDaemon below.
        process.removeAllListeners('SIGINT')
        process.removeAllListeners('SIGTERM')
        const handle = await runDaemon({ rpxDir, registryDir, projectViewCommand: defaultDaemonSpawnCommand().slice(0, -1), httpsPort, httpPort, hostname: opts.hostname, productionCerts: opts.certsDir ? { certsDir: opts.certsDir } : undefined, workers, listenPortStart: listenStart, onDemand, verbose: opts.verbose ?? true })
        await handle.done
        process.exit(0)
      }

      if (usesLinuxUserDaemon(opts, true)) {
        const result = await startExplicitLinuxUserDaemon(linuxUserDaemonDeps(opts))
        const checked = await preflightServiceDaemon(opts, result.state)
        console.log('rpx daemon active (pid=' + checked.state.pid + ') — service: ' + LINUX_USER_DAEMON_UNIT + '; logs: ' + join(rpxDir, 'daemon.log'))
        process.exit(0)
      }

      // Detached: re-invoke THIS cli in foreground mode and let
      // ensureDaemonRunning supervise the spawn (detached + unref, pid/state
      // readiness, daemon.log-tail quoting on startup failure).
      // defaultDaemonSpawnCommand() ends in `daemon:start --foreground`.
      const spawnCommand = [...defaultDaemonSpawnCommand(),
        '--rpx-dir', rpxDir, '--registry-dir', registryDir,
        '--hostname', opts.hostname ?? '0.0.0.0',
        onDemand ? '--on-demand' : '--no-on-demand',
      ]
      if (httpsPort !== undefined) spawnCommand.push('--https-port', String(httpsPort))
      if (httpPort !== undefined) spawnCommand.push('--http-port', String(httpPort))
      if (listenStart !== undefined) spawnCommand.push('--listen-port-start', String(listenStart))
      if (opts.certsDir) spawnCommand.push('--certs-dir', opts.certsDir)
      if (workers !== undefined) spawnCommand.push('--workers', String(workers))
      if (opts.verbose !== false) spawnCommand.push('--verbose')

      const ensureDetached = () => ensureDaemonRunning({
        rpxDir,
        spawnCommand,
        spawnCwd: originalCwd,
        waitForState: onDemand,
        startupTimeoutMs: 15_000,
        verbose: opts.verbose,
      })
      const ensured = await ensureDetached()
      let pid = ensured.pid
      let started = ensured.spawned

      if (onDemand) {
        const state = await waitForServiceDaemonState(rpxDir, ensured.pid)
        if (!ensured.spawned) {
          const checked = await preflightServiceDaemon(opts, state, async () => {
            const replacement = await ensureDetached()
            return waitForServiceDaemonState(rpxDir, replacement.pid)
          })
          pid = checked.state.pid
          started = checked.upgraded
        }
      }

      if (started)
        console.log(`rpx daemon started (pid=${pid}) — logs: ${join(rpxDir, 'daemon.log')}; stop with \`rpx daemon:stop\``)
      else
        console.log(`rpx daemon already running (pid=${pid})`)
      process.exit(0)
    }
    catch (error) {
      console.error('Failed to start rpx daemon: ' + (error as Error).message)
      process.exit(1)
    }
  })
interface DaemonStopOptions extends ServiceOptions {
  timeout?: number | string
  force?: boolean
}

async function stopDaemonCommand(opts: DaemonStopOptions, report = true): Promise<void> {
  const { rpxDir } = paths(opts)
  if (usesLinuxUserDaemon(opts)) {
    const unit = await readLinuxUserDaemonStatus()
    if (unit.installed && unit.activeState === 'active') {
      if (rawOptionPresent('timeout') || rawOptionPresent('no-force'))
        throw new Error('--timeout and --no-force apply only to direct daemon processes, not rpx-daemon.service')
      await stopLinuxUserDaemon()
      if (report)
        console.log('rpx-daemon.service stopped and remains enabled for future user sessions')
      return
    }
  }
  const result = await stopDaemon({ rpxDir, timeoutMs: opts.timeout === undefined ? undefined : Number.parseInt(String(opts.timeout), 10), forceAfterTimeout: opts.force !== false, verbose: opts.verbose })
  if (!report)
    return
  if (!result.stopped) { console.log(result.pid === null ? 'rpx daemon is not running' : `rpx daemon pid=${result.pid} was already gone (cleaned stale lock)`); return }
  console.log(`rpx daemon pid=${result.pid} stopped${result.forced ? ' (SIGKILL)' : ''}`)
}

cli.command('daemon:stop', 'Stop the running rpx daemon (SIGTERM, escalates to SIGKILL)')
  .option('--rpx-dir <path>', 'Override the rpx state dir (default ~/.stacks/rpx)')
  .option('--timeout <ms>', 'Max ms to wait for graceful shutdown', { default: 5000 })
  .option('--no-force', 'Do not escalate to SIGKILL after timeout')
  .option('--verbose', 'Enable verbose logging')
  .action(async (opts: DaemonStopOptions) => {
    await stopDaemonCommand(opts)
  })
async function waitForStoppedDaemon(pid: number): Promise<void> {
  const deadline = Date.now() + 5000
  while (Date.now() < deadline) {
    if (!isPidAlive(pid))
      return
    await Bun.sleep(25)
  }
  throw new Error(`rpx daemon pid=${pid} is still running after stop completed`)
}

async function startDaemonAfterStop(opts: ServiceOptions): Promise<DaemonState> {
  if (usesLinuxUserDaemon(opts, true)) {
    const result = await startExplicitLinuxUserDaemon(linuxUserDaemonDeps(opts))
    return (await preflightServiceDaemon(opts, result.state)).state
  }
  return startOrReuseServiceDaemon(opts)
}

cli.command('daemon:restart', 'Stop and start the rpx daemon')
  .option('--rpx-dir <path>', 'Override the rpx state dir (default ~/.stacks/rpx)')
  .option('--registry-dir <path>', 'Override the registry dir (default <rpx-dir>/registry.d)')
  .option('--verbose', 'Enable verbose logging')
  .action(async (opts: ServiceOptions) => {
    const previousPid = await readDaemonPid(paths(opts).rpxDir)
    await stopDaemonCommand(opts, false)
    if (previousPid !== null)
      await waitForStoppedDaemon(previousPid)
    const state = await startDaemonAfterStop(opts)
    console.log(`rpx daemon restarted (pid=${state.pid})`)
  })
cli.command('daemon:status', 'Print daemon state and currently registered hosts')
  .option('--rpx-dir <path>', 'Override the rpx state dir (default ~/.stacks/rpx)')
  .option('--registry-dir <path>', 'Override the registry dir (default <rpx-dir>/registry.d)')
  .option('--json', 'Emit machine-readable JSON instead of a human summary')
  .action(async (opts: ServiceOptions & { json?: boolean }) => {
    const { rpxDir, registryDir } = paths(opts)
    const pid = await readDaemonPid(rpxDir)
    const running = await isDaemonRunning(rpxDir)
    const entries = await registryRecords(registryDir)
    const candidateService = usesLinuxUserDaemon(opts) ? await readLinuxUserDaemonStatusSafely() : undefined
    const service = candidateService?.installed || candidateService?.error ? candidateService : undefined
    if (opts.json) {
      console.log(JSON.stringify({
        running,
        pid,
        pidFile: getDaemonPidPath(rpxDir),
        rpxDir,
        registryDir,
        ...(service ? { service } : {}),
        entries: entries.map(({ command: _command, env: _env, ...entry }) => entry),
      }, null, 2))
      return
    }
    if (!running) {
      console.log('rpx daemon: not running')
      if (pid !== null) console.log('(stale pid file at ' + getDaemonPidPath(rpxDir) + ' → pid ' + pid + ')')
    }
    else {
      console.log('rpx daemon: running (pid=' + pid + ')')
      console.log('pid file: ' + getDaemonPidPath(rpxDir))
      console.log('log file: ' + join(rpxDir, 'daemon.log'))
    }
    if (service) {
      if (service.error)
        console.log('Linux user service: unavailable (' + service.error + ')')
      else
        console.log('Linux user service: ' + service.name + ' enabled=' + (service.enabled === null ? 'unknown' : service.enabled) + ' active=' + (service.activeState ?? 'unknown') + ' mainPid=' + (service.mainPid ?? '-'))
    }
    console.log('registry: ' + registryDir)
    if (!entries.length) { console.log('no registered hosts'); return }
    console.log('registered hosts (' + entries.length + '):')
    for (const entry of entries) {
      const url = entry.to ? 'https://' + entry.to : entry.listen && entry.listen.resolvedAddress && entry.listen.resolvedPort ? (entry.listen.protocol ?? 'https') + '://' + entry.listen.resolvedAddress + ':' + entry.listen.resolvedPort : '-'
      console.log('  ' + url + '  →  ' + (entry.from ?? '-') + '  (id=' + (entry.id ?? '-') + (entry.pid !== undefined ? ', pid=' + entry.pid : '') + ')')
    }
  })
cli.command('dns:reconcile', 'Remove stale macOS DNS overrides')
  .option('--rpx-dir <path>', 'Override the rpx state dir')
  .option('--verbose', 'Enable verbose logging')
  .action(async (opts: ServiceOptions) => {
    const { rpxDir } = paths(opts)
    if (await isDaemonRunning(rpxDir)) { console.log('rpx daemon is running — DNS overrides are managed by the daemon'); return }
    await reconcileDevelopmentDnsOnIdle({ rpxDir, verbose: opts.verbose })
    console.log('DNS reconcile complete')
  })
cli.command('dashboard', 'Print dashboard console URLs and a QR code')
  .option('--rpx-dir <path>', 'Override the rpx state dir (default ~/.stacks/rpx)')
  .option('--registry-dir <path>', 'Override the registry dir (default <rpx-dir>/registry.d)')
  .option('--open', 'Open the management console in the default browser')
  .option('--config <path>', 'Print the /config page URL with this file as its path query parameter')
  .option('--project-root <path>', 'Explicit checkout root for project scope and relative paths')
  .option('--embed', 'Return the compact project page without global navigation')
  .option('--json', 'Emit machine-readable JSON instead of a QR code')
  .action(async (opts: ServiceOptions & { open?: boolean, json?: boolean, projectRoot?: string, embed?: boolean }) => {
    const { rpxDir } = paths(opts)
    if (opts.config) {
      const prepared = await prepareProjectDashboard({
        rpxDir,
        configPath: resolve(originalCwd, opts.config),
        ...(opts.projectRoot ? { root: resolve(originalCwd, opts.projectRoot) } : {}),
        embed: opts.embed,
      })
      if (opts.json) console.log(JSON.stringify(prepared, null, 2))
      else console.log(`rpx project dashboard:\n  ${prepared.project.url}`)
      if (opts.open) openInBrowser(prepared.project.url)
      return
    }
    if (opts.projectRoot || opts.embed) throw new Error('project dashboard options require --config')
    const publicationFile = join(rpxDir, 'dashboard.json')
    const publication = await readFile(publicationFile, 'utf8').then(JSON.parse).catch(() => null) as null | {
      sitePath?: string
      management?: { urls?: string[] }
    }
    if (!publication?.management?.urls?.length) {
      console.error('rpx dashboard is not available — start the daemon (`rpx daemon:start`) or check dashboard config')
      process.exit(1)
    }
    const urls = publication.management.urls
    const view = await snapshot(opts).catch(() => null)
    const sitePath = publication.sitePath ?? '/__rpx__'
    const sites = (view?.services ?? [])
      .filter(service => service.to)
      .map(service => ({
        uid: service.uid,
        id: service.id,
        host: service.to!,
        url: `https://${service.to}${sitePath}/`,
      }))

    if (opts.json) {
      console.log(JSON.stringify({ management: { urls }, sites }, null, 2))
    }
    else {
      console.log('rpx dashboard console:')
      for (const url of urls)
        console.log(`  ${url}`)
      if (sites.length) {
        console.log(`\nsite panels (${sites.length}):`)
        for (const site of sites)
          console.log(`  ${site.url}${site.id ? `  (${site.id})` : ''}`)
      }
      console.log('')
      console.log(renderQrTerminal(urls[0]!))
      console.log(`CA download: ${urls[0]}/ca.crt · trust help: ${urls[0]}/trust`)
    }

    if (opts.open)
      openInBrowser(urls[0]!)
  })
cli.command('skill', 'Print instructions for AI coding agents to use rpx')
  .action(() => {
    if (cli.args.length) throw new Error('skill does not accept arguments')
    process.stdout.write(skillMarkdown)
  })
cli.command('version', 'Show the CLI version').action(() => { console.log(version) })
cli.version(version)
cli.help()
cli.run().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error)
  if (rawArgs.includes('--json')) {
    const verb = ['start', 'register', 'stop', 'restart', 'unregister'].includes(rawArgs[0] ?? '') ? rawArgs[0] as CommandJson['verb'] : undefined
    console.log(JSON.stringify({ ok: false, ...(verb ? { verb, publicUrl: null } : {}), code: (error as { code?: string })?.code ?? null, message }, null, 2))
    process.exit(1)
  }
  console.error(message)
  process.exit(1)
})
