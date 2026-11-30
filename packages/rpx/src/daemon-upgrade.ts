import type { DaemonRuntimeStatus, DaemonState } from './daemon-control'

export type DaemonVersionDisposition = 'current' | 'newer' | 'legacy' | 'outdated' | 'invalid-cli'

export function compareDaemonVersion(daemonVersion: string | undefined, cliVersion: string): DaemonVersionDisposition {
  try {
    Bun.semver.order(cliVersion, cliVersion)
  }
  catch {
    return 'invalid-cli'
  }

  if (daemonVersion === undefined)
    return 'legacy'

  let order: number
  try {
    order = Bun.semver.order(daemonVersion, cliVersion)
  }
  catch {
    return 'legacy'
  }

  return order === 0 ? 'current' : order < 0 ? 'outdated' : 'newer'
}

export function hasRunningManagedServices(status: DaemonRuntimeStatus): boolean {
  const busy = (state: string | undefined) => state === 'running' || state === 'starting'
  return status.sites.some(site => busy(site.state))
    || (status.services ?? []).some(service => service.kind === 'managed' && busy(service.state))
}

export interface DaemonUpgradeDependencies {
  status: (state: DaemonState) => Promise<DaemonRuntimeStatus>
  replace: (state: DaemonState) => Promise<DaemonState>
  debug?: (message: string) => void
}

export interface DaemonUpgradeResult {
  state: DaemonState
  status?: DaemonRuntimeStatus
  upgraded: boolean
}

export async function maybeUpgradeIdleDaemon(
  state: DaemonState,
  cliVersion: string,
  deps: DaemonUpgradeDependencies,
  cliBuildId?: string,
): Promise<DaemonUpgradeResult> {
  const disposition = compareDaemonVersion(state.version, cliVersion)
  const localBuildChanged = disposition === 'current' && cliBuildId !== undefined && state.buildId !== cliBuildId
  if ((!localBuildChanged && (disposition === 'current' || disposition === 'newer')) || disposition === 'invalid-cli') {
    if (disposition === 'invalid-cli')
      deps.debug?.(`daemon upgrade skipped: invalid CLI version ${cliVersion}`)
    return { state, upgraded: false }
  }

  deps.debug?.(`daemon upgrade check: ${state.version ?? 'legacy'} -> ${cliVersion}`)
  let status: DaemonRuntimeStatus
  try {
    status = await deps.status(state)
  }
  catch (error) {
    deps.debug?.(`daemon upgrade skipped: status unavailable: ${error instanceof Error ? error.message : String(error)}`)
    return { state, upgraded: false }
  }

  if (hasRunningManagedServices(status)) {
    deps.debug?.('daemon upgrade skipped: managed service is running or starting')
    return { state, status, upgraded: false }
  }

  const replacement = await deps.replace(state)
  if (replacement.pid === state.pid || replacement.instanceId === state.instanceId)
    throw new Error('daemon upgrade failed: replacement daemon identity did not change')

  const replacementDisposition = compareDaemonVersion(replacement.version, cliVersion)
  if (replacementDisposition === 'legacy' || replacementDisposition === 'outdated' || replacementDisposition === 'invalid-cli')
    throw new Error(`daemon upgrade failed: replacement version ${replacement.version ?? 'legacy'} is older than CLI ${cliVersion}`)
  if (cliBuildId !== undefined && replacement.buildId !== cliBuildId)
    throw new Error(`daemon upgrade failed: replacement build ID ${replacement.buildId ?? 'release'} does not match CLI build ID ${cliBuildId}`)

  deps.debug?.(`daemon upgraded: pid ${state.pid} -> ${replacement.pid}`)
  return { state: replacement, upgraded: true }
}
