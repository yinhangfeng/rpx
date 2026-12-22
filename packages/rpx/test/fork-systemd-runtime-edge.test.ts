import { afterEach, describe, expect, it } from 'bun:test'
import * as fsp from 'node:fs/promises'
import * as os from 'node:os'
import { join } from 'node:path'
import { ensureLinuxUserDaemon, readLinuxUserDaemonStatus, renderLinuxUserDaemonUnit } from '../src/linux-user-systemd'

const roots: string[] = []
afterEach(async () => { await Promise.all(roots.splice(0).map(root => fsp.rm(root, { recursive: true, force: true }).catch(() => {}))) })
async function tempDir(): Promise<string> {
  const dir = await fsp.mkdtemp(join(os.tmpdir(), 'rpx-systemd-runtime-'))
  roots.push(dir)
  return dir
}

describe('fork edge cases: linux user systemd default dependencies', () => {
  it('omits PATH when the environment has no PATH variable', () => {
    const previous = process.env.PATH
    try {
      delete process.env.PATH
      const unit = renderLinuxUserDaemonUnit('/usr/local/bin/rpx')
      expect(unit).not.toContain('Environment=')
      expect(unit).toContain('ExecStart=/usr/local/bin/rpx daemon:start --foreground')
    }
    finally {
      if (previous !== undefined) process.env.PATH = previous
    }
  })

  it('resolves installed rpx from PATH and refuses worktree launchers', async () => {
    const home = await tempDir()
    const scriptedRun = async () => ({ code: 0, stdout: 'LoadState=loaded\nActiveState=active\nMainPID=123\n', stderr: '' })
    const realWhich = Bun.which
    try {
      ;(Bun as any).which = () => undefined
      await expect(ensureLinuxUserDaemon({ platform: 'linux', homeDir: home, runSystemctl: scriptedRun })).rejects.toThrow(/cannot resolve installed rpx/)
      const executable = join(home, 'rpx')
      await fsp.writeFile(executable, '#!/bin/sh\nexit 0\n')
      await fsp.chmod(executable, 0o755)
      ;(Bun as any).which = () => executable
      const status = await ensureLinuxUserDaemon({ platform: 'linux', homeDir: home, runSystemctl: scriptedRun })
      expect(status.installed).toBe(true)
      const worktreeHome = await tempDir()
      const worktreeBin = join(worktreeHome, 'workdir', 'bin')
      await fsp.mkdir(worktreeBin, { recursive: true })
      const worktreeExe = join(worktreeBin, 'rpx')
      await fsp.writeFile(worktreeExe, '#!/bin/sh\nexit 0\n')
      await fsp.chmod(worktreeExe, 0o755)
      ;(Bun as any).which = () => worktreeExe
      await expect(ensureLinuxUserDaemon({ platform: 'linux', homeDir: worktreeHome, runSystemctl: scriptedRun })).rejects.toThrow(/refusing to install/)
    }
    finally {
      ;(Bun as any).which = realWhich
    }
  })

  it('runs the default systemctl command and wraps spawn failures', async () => {
    const realSpawn = Bun.spawn
    const body = (text: string) => new Response(text).body!
    try {
      ;(Bun as any).spawn = () => ({
        exited: Promise.resolve(0),
        stdout: body('LoadState=loaded\nUnitFileState=enabled\nActiveState=active\nMainPID=321\n'),
        stderr: body(''),
      })
      const status = await readLinuxUserDaemonStatus({ platform: 'linux' })
      expect(status).toMatchObject({ installed: true, enabled: true, activeState: 'active', mainPid: 321 })
      ;(Bun as any).spawn = () => {
        throw Object.assign(new Error('spawn denied'), { code: 'EACCES' })
      }
      await expect(readLinuxUserDaemonStatus({ platform: 'linux' })).rejects.toThrow(/failed to launch systemctl --user: spawn denied/)
    }
    finally {
      ;(Bun as any).spawn = realSpawn
    }
  })
})
