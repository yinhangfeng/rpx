import { afterEach, describe, expect, it } from 'bun:test'
import * as fsp from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import {
  LINUX_USER_DAEMON_UNIT,
  ensureLinuxUserDaemon,
  linuxUserDaemonUnitPath,
  parseLinuxUserDaemonStatus,
  readLinuxUserDaemonStatus,
  renderLinuxUserDaemonUnit,
  restartLinuxUserDaemon,
} from '../src/linux-user-systemd'

const dirs: string[] = []
async function tempDir(): Promise<string> {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'rpx-systemd-edge-'))
  dirs.push(dir)
  return dir
}
afterEach(async () => { await Promise.all(dirs.splice(0).map(dir => fsp.rm(dir, { recursive: true, force: true }))) })

describe('fork edge cases: linux user systemd unit', () => {
  it('builds unit paths and escapes arguments', () => {
    expect(linuxUserDaemonUnitPath('/home/dev')).toBe('/home/dev/.config/systemd/user/rpx-daemon.service')
    expect(() => renderLinuxUserDaemonUnit('relative/rpx')).toThrow(/absolute path/)
    expect(() => renderLinuxUserDaemonUnit('/ok/rpx', 'bad\npath')).toThrow(/control character/)
    const quoted = renderLinuxUserDaemonUnit('/opt/my rpx/rpx', '/usr/bin')
    expect(quoted).toContain('ExecStart="/opt/my rpx/rpx" daemon:start --foreground')
    expect(quoted).toContain('Environment=PATH=/usr/bin')
    const percent = renderLinuxUserDaemonUnit('/opt/100%/rpx', '/usr/bin')
    expect(percent).toContain('ExecStart=/opt/100%%/rpx')
  })

  it('parses every status field combination', () => {
    expect(parseLinuxUserDaemonStatus('')).toEqual({ name: LINUX_USER_DAEMON_UNIT, installed: false, enabled: null, activeState: null, mainPid: null })
    expect(parseLinuxUserDaemonStatus('LoadState=loaded\nUnitFileState=disabled\nActiveState=inactive\nMainPID=0\n')).toEqual({
      name: LINUX_USER_DAEMON_UNIT, installed: true, enabled: false, activeState: 'inactive', mainPid: null,
    })
    expect(parseLinuxUserDaemonStatus('LoadState=not-found\nUnitFileState=enabled\nActiveState=active\nMainPID=4321\n')).toEqual({
      name: LINUX_USER_DAEMON_UNIT, installed: false, enabled: true, activeState: 'active', mainPid: 4321,
    })
    expect(parseLinuxUserDaemonStatus('LoadState=loaded\nMainPID=oops\n').mainPid).toBeNull()
  })

  it('reports missing units, systemctl failures and platform errors', async () => {
    await expect(readLinuxUserDaemonStatus({ platform: 'darwin' })).rejects.toThrow(/supported on Linux only/)
    expect(await readLinuxUserDaemonStatus({ platform: 'linux', runSystemctl: async () => ({ code: 1, stdout: '', stderr: 'Unit rpx-daemon.service could not be found.' }) })).toEqual({
      name: LINUX_USER_DAEMON_UNIT, installed: false, enabled: null, activeState: null, mainPid: null,
    })
    expect(await readLinuxUserDaemonStatus({ platform: 'linux', runSystemctl: async () => ({ code: 1, stdout: '', stderr: '  boom  ' }) })).toMatchObject({
      error: 'systemctl show failed (exit 1): boom',
    })
    expect(await readLinuxUserDaemonStatus({ platform: 'linux', runSystemctl: async () => ({ code: 2, stdout: '', stderr: '' }) })).toMatchObject({
      error: 'systemctl show failed (exit 2): no diagnostic output',
    })
    expect(await readLinuxUserDaemonStatus({ platform: 'linux', runSystemctl: async () => ({ code: 0, stdout: 'LoadState=loaded\nUnitFileState=enabled\nActiveState=active\nMainPID=77\n', stderr: '' }) })).toMatchObject({ installed: true, enabled: true, activeState: 'active', mainPid: 77 })
  })

  it('fails ensure when systemctl rejects or the unit stays unloaded', async () => {
    const homeDir = await tempDir()
    const base = {
      platform: 'linux' as const,
      homeDir,
      resolveInstalledRpx: async () => '/usr/local/bin/rpx',
    }
    await expect(ensureLinuxUserDaemon({ ...base, runSystemctl: async () => ({ code: 3, stdout: '', stderr: '' }) })).rejects.toThrow(/failed \(exit 3\): no diagnostic output/)
    const commands: string[][] = []
    await expect(ensureLinuxUserDaemon({
      ...base,
      runSystemctl: async (args) => {
        commands.push(args)
        if (args.includes('show')) return { code: 0, stdout: 'LoadState=not-found\n', stderr: '' }
        return { code: 0, stdout: '', stderr: '' }
      },
    })).rejects.toThrow(/did not load rpx-daemon.service/)
    expect(commands.some(args => args.includes('daemon-reload'))).toBe(true)
    const status = await fsp.stat(path.join(homeDir, '.config/systemd/user', 'rpx-daemon.service'))
    expect(status.mode & 0o777).toBe(0o644)
  })

  it('propagates status errors from restart', async () => {
    await expect(restartLinuxUserDaemon({
      platform: 'linux',
      runSystemctl: async (args) => args.includes('restart')
        ? { code: 0, stdout: '', stderr: '' }
        : { code: 1, stdout: '', stderr: 'oops' },
    })).rejects.toThrow(/systemctl show failed/)
  })
})
