import type { DaemonState } from './daemon-control'
import { isLinuxUserDaemonManaged, type LinuxUserDaemonStatus } from './linux-user-systemd'

export interface LinuxUserDaemonEligibility {
  platform: NodeJS.Platform
  foreground?: boolean
  customRpxDir?: boolean
  customRegistryDir?: boolean
  customHttpsPort?: boolean
  customHttpPort?: boolean
  customHostname?: boolean
  customListenPortStart?: boolean
  customCertsDir?: boolean
  customWorkers?: boolean
  noOnDemand?: boolean
}

export interface LinuxUserDaemonLifecycleDependencies {
  daemonRunning: () => Promise<boolean>
  readDaemonPid: () => Promise<number | null>
  readUnitStatus: () => Promise<LinuxUserDaemonStatus>
  ensureUnit: () => Promise<LinuxUserDaemonStatus>
  restartUnit: () => Promise<LinuxUserDaemonStatus>
  stopDirect: () => Promise<void>
  waitForState: (expectedPid?: number) => Promise<DaemonState>
  beforeMigrate?: () => void | Promise<void>
}

function requireActiveUnitPid(status: LinuxUserDaemonStatus, action: string): number {
  if (status.activeState !== 'active' || status.mainPid === null)
    throw new Error(`${action} did not leave rpx-daemon.service active with a main PID`)
  return status.mainPid
}

export function shouldUseLinuxUserDaemon(eligibility: LinuxUserDaemonEligibility): boolean {
  return eligibility.platform === 'linux'
    && !eligibility.foreground
    && !eligibility.customRpxDir
    && !eligibility.customRegistryDir
    && !eligibility.customHttpsPort
    && !eligibility.customHttpPort
    && !eligibility.customHostname
    && !eligibility.customListenPortStart
    && !eligibility.customCertsDir
    && !eligibility.customWorkers
    && !eligibility.noOnDemand
}

export async function startExplicitLinuxUserDaemon(
  deps: LinuxUserDaemonLifecycleDependencies,
): Promise<{ state: DaemonState, migrated: boolean }> {
  const running = await deps.daemonRunning()
  const pid = running ? await deps.readDaemonPid() : null
  const status = pid === null ? null : await deps.readUnitStatus()
  if (status?.error)
    throw new Error(status.error)
  const migrated = pid !== null && (!status || !isLinuxUserDaemonManaged(status, pid))
  if (migrated) {
    await deps.beforeMigrate?.()
    await deps.stopDirect()
  }

  const started = await deps.ensureUnit()
  const state = await deps.waitForState(requireActiveUnitPid(started, 'starting'))
  return { state, migrated }
}

export async function startOrReuseLinuxUserDaemon(
  deps: LinuxUserDaemonLifecycleDependencies,
): Promise<DaemonState> {
  if (await deps.daemonRunning())
    return deps.waitForState()

  const started = await deps.ensureUnit()
  return deps.waitForState(requireActiveUnitPid(started, 'starting'))
}

export async function tryRestartLinuxUserDaemon(
  pid: number,
  deps: LinuxUserDaemonLifecycleDependencies,
): Promise<DaemonState | null> {
  const status = await deps.readUnitStatus()
  if (!isLinuxUserDaemonManaged(status, pid))
    return null
  const restarted = await deps.restartUnit()
  return deps.waitForState(requireActiveUnitPid(restarted, 'restarting'))
}
