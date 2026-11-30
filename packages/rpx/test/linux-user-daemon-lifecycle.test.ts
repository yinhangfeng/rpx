import { expect, test } from 'bun:test'
import type { DaemonState } from '../src/daemon-control'
import type { LinuxUserDaemonStatus } from '../src/linux-user-systemd'
import {
  startExplicitLinuxUserDaemon,
  startOrReuseLinuxUserDaemon,
  shouldUseLinuxUserDaemon,
  tryRestartLinuxUserDaemon,
} from '../src/linux-user-daemon-lifecycle'

function daemonState(pid = 4242): DaemonState {
  return {
    instanceId: 'instance-' + pid,
    pid,
    version: '0.11.54-vuact.31',
    onDemand: true,
    createdAt: '2026-09-23T00:00:00.000Z',
  }
}

function inactiveUnit(): LinuxUserDaemonStatus {
  return { name: 'rpx-daemon.service', installed: false, enabled: null, activeState: null, mainPid: null }
}

function activeUnit(pid = 4242): LinuxUserDaemonStatus {
  return { name: 'rpx-daemon.service', installed: true, enabled: true, activeState: 'active', mainPid: pid }
}

function lifecycle(overrides: Partial<Parameters<typeof startExplicitLinuxUserDaemon>[0]> = {}) {
  return {
    daemonRunning: async () => false,
    readDaemonPid: async () => null,
    readUnitStatus: async () => inactiveUnit(),
    ensureUnit: async () => activeUnit(),
    restartUnit: async () => activeUnit(5252),
    stopDirect: async () => {},
    waitForState: async (pid?: number) => daemonState(pid),
    ...overrides,
  }
}

test('classifies only the default Linux daemon context for user-systemd ownership', () => {
  expect(shouldUseLinuxUserDaemon({ platform: 'linux' })).toBe(true)
  expect(shouldUseLinuxUserDaemon({ platform: 'darwin' })).toBe(false)
  expect(shouldUseLinuxUserDaemon({ platform: 'linux', customRpxDir: true })).toBe(false)
  expect(shouldUseLinuxUserDaemon({ platform: 'linux', customRegistryDir: true })).toBe(false)
})

test('explicit default Linux start migrates a detached daemon before enabling its unit', async () => {
  const calls: string[] = []
  const result = await startExplicitLinuxUserDaemon(lifecycle({
    daemonRunning: async () => true,
    readDaemonPid: async () => 123,
    beforeMigrate: () => { calls.push('announce-migration') },
    stopDirect: async () => { calls.push('stop-direct') },
    ensureUnit: async () => { calls.push('enable-now'); return activeUnit(456) },
    waitForState: async pid => { calls.push('wait-' + pid); return daemonState(pid) },
  }))

  expect(result).toEqual({ state: daemonState(456), migrated: true })
  expect(calls).toEqual(['announce-migration', 'stop-direct', 'enable-now', 'wait-456'])
})

test('does not stop a detached daemon when user-systemd status is unavailable', async () => {
  const calls: string[] = []
  await expect(startExplicitLinuxUserDaemon(lifecycle({
    daemonRunning: async () => true,
    readDaemonPid: async () => 123,
    readUnitStatus: async () => ({ ...inactiveUnit(), error: 'Failed to connect to bus' }),
    stopDirect: async () => { calls.push('stop-direct') },
  }))).rejects.toThrow('Failed to connect to bus')
  expect(calls).toEqual([])
})

test('explicit start preserves an already unit-managed daemon', async () => {
  const calls: string[] = []
  const result = await startExplicitLinuxUserDaemon(lifecycle({
    daemonRunning: async () => true,
    readDaemonPid: async () => 456,
    readUnitStatus: async () => activeUnit(456),
    stopDirect: async () => { calls.push('stop-direct') },
    ensureUnit: async () => { calls.push('enable-now'); return activeUnit(456) },
    waitForState: async pid => { calls.push('wait-' + pid); return daemonState(pid) },
  }))

  expect(result).toEqual({ state: daemonState(456), migrated: false })
  expect(calls).toEqual(['enable-now', 'wait-456'])
})

test('automatic lazy start reuses a healthy detached daemon without migrating it', async () => {
  const calls: string[] = []
  const state = await startOrReuseLinuxUserDaemon(lifecycle({
    daemonRunning: async () => true,
    readDaemonPid: async () => 123,
    ensureUnit: async () => { calls.push('enable-now'); return activeUnit(456) },
    waitForState: async pid => { calls.push('wait-' + (pid ?? 'any')); return daemonState(123) },
  }))

  expect(state).toEqual(daemonState(123))
  expect(calls).toEqual(['wait-any'])
})

test('automatic lazy start enables the unit when no daemon exists', async () => {
  const calls: string[] = []
  const state = await startOrReuseLinuxUserDaemon(lifecycle({
    ensureUnit: async () => { calls.push('enable-now'); return activeUnit(456) },
    waitForState: async pid => { calls.push('wait-' + pid); return daemonState(pid) },
  }))

  expect(state).toEqual(daemonState(456))
  expect(calls).toEqual(['enable-now', 'wait-456'])
})

test('restarts an active unit-managed daemon for an idle upgrade', async () => {
  const calls: string[] = []
  const state = await tryRestartLinuxUserDaemon(456, lifecycle({
    readUnitStatus: async () => activeUnit(456),
    restartUnit: async () => { calls.push('restart-unit'); return activeUnit(5252) },
    waitForState: async pid => { calls.push('wait-' + pid); return daemonState(pid) },
  }))

  expect(state).toEqual(daemonState(5252))
  expect(calls).toEqual(['restart-unit', 'wait-5252'])
})

test('does not restart an unowned detached daemon during automatic upgrade', async () => {
  const calls: string[] = []
  const state = await tryRestartLinuxUserDaemon(123, lifecycle({
    readUnitStatus: async () => inactiveUnit(),
    restartUnit: async () => { calls.push('restart-unit'); return activeUnit(5252) },
  }))

  expect(state).toBeNull()
  expect(calls).toEqual([])
})
