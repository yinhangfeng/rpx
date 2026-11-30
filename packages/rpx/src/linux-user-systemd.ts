import * as fsp from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import * as process from 'node:process'

export const LINUX_USER_DAEMON_UNIT = 'rpx-daemon.service' as const

export interface LinuxUserDaemonStatus {
  name: typeof LINUX_USER_DAEMON_UNIT
  installed: boolean
  enabled: boolean | null
  activeState: string | null
  mainPid: number | null
  error?: string
}

export interface SystemctlResult {
  code: number
  stdout: string
  stderr: string
}

export interface LinuxUserSystemdDependencies {
  platform?: NodeJS.Platform
  homeDir?: string
  resolveInstalledRpx?: () => Promise<string>
  runSystemctl?: (args: string[]) => Promise<SystemctlResult>
}

export function linuxUserDaemonUnitPath(homeDir: string): string {
  return join(homeDir, '.config', 'systemd', 'user', LINUX_USER_DAEMON_UNIT)
}

function escapeSystemdArg(value: string): string {
  if (/\0|\r|\n/.test(value))
    throw new Error('rpx systemd launcher path contains an invalid control character')
  const escaped = value.replace(/%/g, '%%')
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(escaped))
    return escaped
  return '"' + escaped.replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"'
}

export function renderLinuxUserDaemonUnit(executable: string, environmentPath: string | undefined = process.env.PATH): string {
  if (!isAbsolute(executable))
    throw new Error('rpx systemd launcher must be an absolute path')
  const pathEnvironment = environmentPath === undefined
    ? ''
    : `Environment=${escapeSystemdArg(`PATH=${environmentPath}`)}\n`
  return `[Unit]
Description=rpx daemon

[Service]
Type=simple
${pathEnvironment}ExecStart=${escapeSystemdArg(executable)} daemon:start --foreground
Restart=on-failure
RestartSec=2

[Install]
WantedBy=default.target
`
}

function statusFields(output: string): Record<string, string> {
  return Object.fromEntries(output.split(/\r?\n/).flatMap((line) => {
    const index = line.indexOf('=')
    return index === -1 ? [] : [[line.slice(0, index), line.slice(index + 1)]]
  }))
}

export function parseLinuxUserDaemonStatus(output: string): LinuxUserDaemonStatus {
  const fields = statusFields(output)
  const installed = fields.LoadState === 'loaded'
  const enabled = fields.UnitFileState === 'enabled'
    ? true
    : fields.UnitFileState === 'disabled'
      ? false
      : null
  const parsedPid = Number.parseInt(fields.MainPID ?? '', 10)
  return {
    name: LINUX_USER_DAEMON_UNIT,
    installed,
    enabled,
    activeState: fields.ActiveState || null,
    mainPid: Number.isInteger(parsedPid) && parsedPid > 0 ? parsedPid : null,
  }
}

function isMissingUnit(result: SystemctlResult): boolean {
  return /not[- ]found|could not be found|not loaded/i.test(`${result.stdout}\n${result.stderr}`)
}

async function defaultResolveInstalledRpx(): Promise<string> {
  const candidate = Bun.which('rpx')
  if (!candidate)
    throw new Error('cannot resolve installed rpx from PATH; install @vuact/rpx before starting the Linux user service')
  const resolved = await fsp.realpath(candidate)
  if (resolved.includes('/oneteam_workspaces/') || resolved.includes('/workdir/'))
    throw new Error(`refusing to install a user service from task/worktree launcher: ${resolved}`)
  return resolved
}

async function defaultRunSystemctl(args: string[]): Promise<SystemctlResult> {
  let child: ReturnType<typeof Bun.spawn> & { stdout: ReadableStream<Uint8Array>, stderr: ReadableStream<Uint8Array> }
  try {
    child = Bun.spawn(['systemctl', ...args], { stdout: 'pipe', stderr: 'pipe' }) as typeof child
  }
  catch (error) {
    throw new Error('failed to launch systemctl --user: ' + (error instanceof Error ? error.message : String(error)))
  }
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ])
  return { code, stdout, stderr }
}

function platformOf(deps: LinuxUserSystemdDependencies): NodeJS.Platform {
  return deps.platform ?? process.platform
}

function requireLinux(deps: LinuxUserSystemdDependencies): void {
  if (platformOf(deps) !== 'linux')
    throw new Error('Linux user systemd daemon management is supported on Linux only')
}

async function runChecked(deps: LinuxUserSystemdDependencies, args: string[]): Promise<SystemctlResult> {
  const result = await (deps.runSystemctl ?? defaultRunSystemctl)(args)
  if (result.code !== 0)
    throw new Error(`systemctl ${args.join(' ')} failed (exit ${result.code}): ${result.stderr.trim() || result.stdout.trim() || 'no diagnostic output'}`)
  return result
}

async function writeLinuxUserDaemonUnit(deps: LinuxUserSystemdDependencies): Promise<void> {
  const homeDir = deps.homeDir ?? homedir()
  const unitPath = linuxUserDaemonUnitPath(homeDir)
  const executable = await (deps.resolveInstalledRpx ?? defaultResolveInstalledRpx)()
  const unit = renderLinuxUserDaemonUnit(executable)
  await fsp.mkdir(dirname(unitPath), { recursive: true, mode: 0o755 })
  const temporary = `${unitPath}.${process.pid}.tmp`
  try {
    await fsp.writeFile(temporary, unit, { encoding: 'utf8', mode: 0o644 })
    await fsp.rename(temporary, unitPath)
    await fsp.chmod(unitPath, 0o644)
  }
  finally {
    await fsp.unlink(temporary).catch(() => {})
  }
}

const SHOW_ARGS = [
  '--user',
  'show',
  LINUX_USER_DAEMON_UNIT,
  '--property=LoadState',
  '--property=UnitFileState',
  '--property=ActiveState',
  '--property=MainPID',
]

export async function readLinuxUserDaemonStatus(deps: LinuxUserSystemdDependencies = {}): Promise<LinuxUserDaemonStatus> {
  requireLinux(deps)
  const result = await (deps.runSystemctl ?? defaultRunSystemctl)([...SHOW_ARGS])
  if (result.code !== 0) {
    if (isMissingUnit(result))
      return { name: LINUX_USER_DAEMON_UNIT, installed: false, enabled: null, activeState: null, mainPid: null }
    return {
      name: LINUX_USER_DAEMON_UNIT,
      installed: false,
      enabled: null,
      activeState: null,
      mainPid: null,
      error: `systemctl show failed (exit ${result.code}): ${result.stderr.trim() || result.stdout.trim() || 'no diagnostic output'}`,
    }
  }
  return parseLinuxUserDaemonStatus(result.stdout)
}

async function requireReadableInstalledStatus(deps: LinuxUserSystemdDependencies): Promise<LinuxUserDaemonStatus> {
  const status = await readLinuxUserDaemonStatus(deps)
  if (status.error)
    throw new Error(status.error)
  if (!status.installed)
    throw new Error(`systemctl did not load ${LINUX_USER_DAEMON_UNIT} after it was started`)
  return status
}

export async function ensureLinuxUserDaemon(deps: LinuxUserSystemdDependencies = {}): Promise<LinuxUserDaemonStatus> {
  requireLinux(deps)
  await writeLinuxUserDaemonUnit(deps)
  await runChecked(deps, ['--user', 'daemon-reload'])
  await runChecked(deps, ['--user', 'enable', '--now', LINUX_USER_DAEMON_UNIT])
  return requireReadableInstalledStatus(deps)
}

export async function restartLinuxUserDaemon(deps: LinuxUserSystemdDependencies = {}): Promise<LinuxUserDaemonStatus> {
  requireLinux(deps)
  await runChecked(deps, ['--user', 'restart', LINUX_USER_DAEMON_UNIT])
  return requireReadableInstalledStatus(deps)
}

export async function stopLinuxUserDaemon(deps: LinuxUserSystemdDependencies = {}): Promise<void> {
  requireLinux(deps)
  await runChecked(deps, ['--user', 'stop', LINUX_USER_DAEMON_UNIT])
}

export function isLinuxUserDaemonManaged(status: LinuxUserDaemonStatus, pid: number | null): boolean {
  return status.installed && status.activeState === 'active' && pid !== null && status.mainPid === pid
}
