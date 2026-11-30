import { expect, test } from 'bun:test'
import {
  LINUX_USER_DAEMON_UNIT,
  parseLinuxUserDaemonStatus,
  renderLinuxUserDaemonUnit,
} from '../src/linux-user-systemd'
import * as fsp from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import {
  ensureLinuxUserDaemon,
  isLinuxUserDaemonManaged,
  linuxUserDaemonUnitPath,
  readLinuxUserDaemonStatus,
  restartLinuxUserDaemon,
  stopLinuxUserDaemon,
} from '../src/linux-user-systemd'

test('renders a user unit that foregrounds an installed rpx launcher', () => {
  const unit = renderLinuxUserDaemonUnit('/opt/npm/bin/rpx')

  expect(unit).toContain('Description=rpx daemon')
  expect(unit).toContain('ExecStart=/opt/npm/bin/rpx daemon:start --foreground')
  expect(unit).toContain('Restart=on-failure')
  expect(unit).toContain('RestartSec=2')
  expect(unit).toContain('WantedBy=default.target')
  expect(unit).not.toContain('/oneteam_workspaces/')
})

test('preserves the caller PATH in the Linux user service', () => {
  const unit = renderLinuxUserDaemonUnit('/opt/npm/bin/rpx', '/usr/bin:/home/dev/bin')

  expect(unit).toContain('Environment=PATH=/usr/bin:/home/dev/bin')
})

test('escapes systemd specifiers and preserves an explicitly empty PATH', () => {
  expect(renderLinuxUserDaemonUnit('/opt/npm/bin/rpx', '/opt/%h/bin')).toContain('Environment=PATH=/opt/%%h/bin')
  expect(renderLinuxUserDaemonUnit('/opt/npm/bin/rpx', '')).toContain('Environment=PATH=\n')
})

test('parses loaded enabled active state and main pid', () => {
  expect(parseLinuxUserDaemonStatus([
    'LoadState=loaded',
    'UnitFileState=enabled',
    'ActiveState=active',
    'MainPID=4242',
  ].join('\n'))).toEqual({
    name: LINUX_USER_DAEMON_UNIT,
    installed: true,
    enabled: true,
    activeState: 'active',
    mainPid: 4242,
  })
})

function activeUnitOutput(pid = 4242): string {
  return 'LoadState=loaded\nUnitFileState=enabled\nActiveState=active\nMainPID=' + pid + '\n'
}

test('writes reloads enables and starts the Linux user service', async () => {
  const homeDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'rpx-systemd-home-'))
  const calls: string[][] = []
  try {
    const status = await ensureLinuxUserDaemon({
      platform: 'linux',
      homeDir,
      resolveInstalledRpx: async () => '/opt/npm/bin/rpx',
      runSystemctl: async (args) => {
        calls.push(args)
        return args[1] === 'show'
          ? { code: 0, stdout: activeUnitOutput(), stderr: '' }
          : { code: 0, stdout: '', stderr: '' }
      },
    })

    expect(calls).toEqual([
      ['--user', 'daemon-reload'],
      ['--user', 'enable', '--now', LINUX_USER_DAEMON_UNIT],
      ['--user', 'show', LINUX_USER_DAEMON_UNIT, '--property=LoadState', '--property=UnitFileState', '--property=ActiveState', '--property=MainPID'],
    ])
    expect(await fsp.readFile(linuxUserDaemonUnitPath(homeDir), 'utf8')).toContain('ExecStart=/opt/npm/bin/rpx daemon:start --foreground')
    expect(status).toMatchObject({ installed: true, enabled: true, activeState: 'active', mainPid: 4242 })
  }
  finally {
    await fsp.rm(homeDir, { recursive: true, force: true })
  }
})

test('fails rather than falling back when systemd enable fails', async () => {
  const homeDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'rpx-systemd-home-'))
  try {
    await expect(ensureLinuxUserDaemon({
      platform: 'linux',
      homeDir,
      resolveInstalledRpx: async () => '/opt/npm/bin/rpx',
      runSystemctl: async (args) => args[1] === 'daemon-reload'
        ? { code: 0, stdout: '', stderr: '' }
        : { code: 1, stdout: '', stderr: 'Failed to connect to bus' },
    })).rejects.toThrow('enable --now rpx-daemon.service')
  }
  finally {
    await fsp.rm(homeDir, { recursive: true, force: true })
  }
})

test('restart and stop use systemctl user lifecycle commands', async () => {
  const calls: string[][] = []
  const deps = {
    platform: 'linux' as const,
    runSystemctl: async (args: string[]) => {
      calls.push(args)
      return args[1] === 'show'
        ? { code: 0, stdout: activeUnitOutput(8123), stderr: '' }
        : { code: 0, stdout: '', stderr: '' }
    },
  }

  await expect(restartLinuxUserDaemon(deps)).resolves.toMatchObject({ mainPid: 8123 })
  await expect(stopLinuxUserDaemon(deps)).resolves.toBeUndefined()
  expect(calls).toEqual([
    ['--user', 'restart', LINUX_USER_DAEMON_UNIT],
    ['--user', 'show', LINUX_USER_DAEMON_UNIT, '--property=LoadState', '--property=UnitFileState', '--property=ActiveState', '--property=MainPID'],
    ['--user', 'stop', LINUX_USER_DAEMON_UNIT],
  ])
})

test('reports missing unit without treating it as an error', async () => {
  await expect(readLinuxUserDaemonStatus({
    platform: 'linux',
    runSystemctl: async () => ({ code: 0, stdout: 'LoadState=not-found\nActiveState=inactive\nMainPID=0\n', stderr: '' }),
  })).resolves.toEqual({
    name: LINUX_USER_DAEMON_UNIT,
    installed: false,
    enabled: null,
    activeState: 'inactive',
    mainPid: null,
  })
})

test('rejects non-Linux systemd lifecycle calls', async () => {
  await expect(ensureLinuxUserDaemon({ platform: 'darwin' })).rejects.toThrow('Linux user systemd')
})

test('recognizes only matching active service ownership', () => {
  const active = parseLinuxUserDaemonStatus(activeUnitOutput(4242))
  expect(isLinuxUserDaemonManaged(active, 4242)).toBe(true)
  expect(isLinuxUserDaemonManaged(active, 4243)).toBe(false)
  expect(isLinuxUserDaemonManaged({ ...active, activeState: 'inactive' }, 4242)).toBe(false)
})
