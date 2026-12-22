import { afterEach, describe, expect, it } from 'bun:test'
import * as fsp from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { chownToInvokingUser } from '../src/file-owner'
import { selectConfigSites } from '../src/config-select'
import { ProjectConfigError, resolveProjectConfigPath } from '../src/project-view-config'
import { startOrReuseLinuxUserDaemon } from '../src/linux-user-daemon-lifecycle'
import { normalizeServiceHostname } from '../src/service-identity'
import { resolveDashboardConfig } from '../src/dashboard-config'
import { loadMachineConfig, resolveDaemonMachineConfig } from '../src/machine-config'
import { createLogTail } from '../src/log-tail'
import { discoverChildHttpPorts } from '../src/socket-discovery'
import { assertSameNumberUpstreamIsLoopback, isLoopbackBindAddress, isWildcardBindAddress, listenerBindAddresses, loopbackAliasesFor, normalizeListenerTarget } from '../src/dedicated-listeners'
import type { NormalizedConfigManagedSite } from '../src/managed-site'

const dirs: string[] = []
async function tempDir(prefix = 'rpx-fork-edge-'): Promise<string> {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), prefix))
  dirs.push(dir)
  return dir
}
const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))
async function waitFor(fn: () => boolean, tries = 60, interval = 10): Promise<void> {
  for (let i = 0; i < tries; i++) { if (fn()) return; await sleep(interval) }
  throw new Error('condition not met')
}
const originalPlatform = process.platform
const originalGetuid = process.getuid
const originalSudoUid = process.env.SUDO_UID
const originalSudoGid = process.env.SUDO_GID
afterEach(async () => {
  Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true })
  process.getuid = originalGetuid
  if (originalSudoUid === undefined) delete process.env.SUDO_UID; else process.env.SUDO_UID = originalSudoUid
  if (originalSudoGid === undefined) delete process.env.SUDO_GID; else process.env.SUDO_GID = originalSudoGid
  await Promise.all(dirs.splice(0).map(dir => fsp.chmod(dir, 0o755).catch(() => {}).then(() => fsp.rm(dir, { recursive: true, force: true }))))
})

describe('fork edge cases: file ownership and selectors', () => {
  it('chowns daemon files back to the invoking sudo user', async () => {
    const dir = await tempDir()
    const file = path.join(dir, 'state.json')
    await fsp.writeFile(file, '{}')
    process.getuid = () => 0
    process.env.SUDO_UID = '1000'
    process.env.SUDO_GID = '1000'
    const before = await fsp.stat(file)
    await chownToInvokingUser(file)
    const after = await fsp.stat(file)
    expect(after.uid).toBe(1000)
    expect(after.gid).toBe(1000)
    expect(before.isFile()).toBe(true)
  })

  it('ignores malformed dependency selectors while selecting config sites', () => {
    const sites: NormalizedConfigManagedSite[] = [
      { index: 0, ref: 'web', dependsOn: ['ref:'], input: { cwd: '/repo/web', command: ['true'], idleTimeoutMs: 1000 } },
      { index: 1, ref: 'api', dependsOn: [], input: { cwd: '/repo/api', command: ['true'], idleTimeoutMs: 1000 } },
    ]
    expect(selectConfigSites(sites, ['web']).map(site => site.ref)).toEqual(['web'])
  })

  it('rejects an absolute config path whose parent directory does not exist', async () => {
    await expect(resolveProjectConfigPath('/definitely/not/a/real/rpx-parent/rpx.config.ts')).rejects.toMatchObject({ code: 'invalid-config' })
    await expect(resolveProjectConfigPath('/definitely/not/a/real/rpx-parent/rpx.config.ts')).rejects.toBeInstanceOf(ProjectConfigError)
  })

  it('normalizes hostnames and rejects the empty hostname', () => {
    expect(normalizeServiceHostname('Example.COM.')).toBe('example.com')
    expect(() => normalizeServiceHostname('')).toThrow(/invalid hostname/)
  })
})

describe('fork edge cases: systemd lifecycle guard', () => {
  it('fails when the unit did not become active with a main pid', async () => {
    const deps = {
      daemonRunning: async () => false,
      readDaemonPid: async () => null,
      readUnitStatus: async () => ({ name: 'rpx-daemon.service', installed: false, enabled: null, activeState: null, mainPid: null }),
      ensureUnit: async () => ({ name: 'rpx-daemon.service', installed: true, enabled: true, activeState: 'failed' as const, mainPid: null }),
      restartUnit: async () => ({ name: 'rpx-daemon.service', installed: true, enabled: true, activeState: 'active' as const, mainPid: 1 }),
      stopDirect: async () => {},
      waitForState: async () => { throw new Error('must not wait') },
    }
    await expect(startOrReuseLinuxUserDaemon(deps)).rejects.toThrow(/did not leave rpx-daemon.service active/)
  })
})

describe('fork edge cases: dashboard and machine config validation', () => {
  it('accepts allowHosts and normalizes entries, rejecting bad shapes', () => {
    expect(resolveDashboardConfig({ management: { allowHosts: ['  Dev.Local ', 'box.lan'] } })).toMatchObject({
      management: { allowHosts: ['dev.local', 'box.lan'] },
    })
    expect(() => resolveDashboardConfig({ management: { allowHosts: 'dev.local' } })).toThrow(/must be an array/)
    expect(() => resolveDashboardConfig({ management: { allowHosts: ['http://dev.local'] } })).toThrow(/without a scheme or port/)
    expect(() => resolveDashboardConfig({ management: { allowHosts: [''] } })).toThrow(/without a scheme or port/)
    expect(() => resolveDashboardConfig({ management: { allowHosts: Array.from({ length: 33 }, (_, i) => `h${i}.lan`) } })).toThrow(/at most 32/)
    expect(() => resolveDashboardConfig({ management: true })).toThrow(/must be false or an object/)
  })

  it('resolves missing daemon config to defaults and validates top-level JSON', async () => {
    expect(resolveDaemonMachineConfig(undefined)).toMatchObject({ maxAutoStartServices: 6 })
    expect(() => resolveDaemonMachineConfig([])).toThrow(/daemon must be an object/)
    expect(() => resolveDaemonMachineConfig({ onDemand: 'yes' })).toThrow(/onDemand must be an object/)

    const dir = await tempDir()
    expect((await loadMachineConfig(dir)).daemon.maxAutoStartServices).toBe(6)

    await fsp.writeFile(path.join(dir, 'config.json'), '[]')
    await expect(loadMachineConfig(dir)).rejects.toThrow(/must contain a JSON object/)

    const unreadable = await tempDir()
    await fsp.writeFile(path.join(unreadable, 'config.json'), '{}')
    await fsp.chmod(unreadable, 0o000)
    await expect(loadMachineConfig(unreadable)).rejects.toThrow()
    await fsp.chmod(unreadable, 0o755)
  })
})

describe('fork edge cases: log tail', () => {
  it('treats a whitespace-only file as having no tail', async () => {
    const dir = await tempDir()
    const file = path.join(dir, 'site.log')
    await fsp.writeFile(file, '\n\n')
    const chunks: string[] = []
    const tail = createLogTail({ logPath: file, tailLines: 5, onData: chunk => chunks.push(chunk), pollIntervalMs: 10 })
    await tail.start()
    await sleep(40)
    expect(chunks).toEqual([])
    await tail.stop()
  })

  it('reports permission errors through onError', async () => {
    const dir = await tempDir()
    const file = path.join(dir, 'site.log')
    await fsp.writeFile(file, 'secret\n')
    await fsp.chmod(file, 0o000)
    const errors: Error[] = []
    const tail = createLogTail({ logPath: file, tailLines: 5, onData: () => {}, onError: error => errors.push(error), pollIntervalMs: 10 })
    await tail.start()
    await waitFor(() => errors.length > 0)
    expect(errors[0]!.message).toContain('EACCES')
    await tail.stop()
    await fsp.chmod(file, 0o644)
    // Stat failures (parent directory unreadable) use the same onError path.
    const dir2 = await tempDir()
    const file2 = path.join(dir2, 'site.log')
    await fsp.writeFile(file2, 'x\n')
    const errors2: Error[] = []
    const tail2 = createLogTail({ logPath: file2, tailLines: 5, onData: () => {}, onError: error => errors2.push(error), pollIntervalMs: 10 })
    await tail2.start()
    await fsp.chmod(dir2, 0o000)
    await waitFor(() => errors2.length > 0)
    expect(errors2[0]!.message).toContain('EACCES')
    await tail2.stop()
    await fsp.chmod(dir2, 0o755)
  })

  it('ignores a concurrent start while a poll tick is already running', async () => {
    const dir = await tempDir()
    const file = path.join(dir, 'site.log')
    await fsp.writeFile(file, 'first\n')
    const chunks: string[] = []
    const tail = createLogTail({ logPath: file, tailLines: 5, onData: chunk => chunks.push(chunk), pollIntervalMs: 50 })
    await Promise.all([tail.start(), tail.start()])
    expect(chunks.join('')).toContain('first')
    await tail.stop()
  })
})

describe('fork edge cases: socket discovery and listener addresses', () => {
  it('skips malformed ps rows and duplicate pids', async () => {
    const ps = 'garbage\n10 1\n11 10\n11 10\n'
    const lsof = 'p11\nn127.0.0.1:5173\n'
    const run = async (command: string) => command === 'ps' ? ps : lsof
    expect(await discoverChildHttpPorts(10, { runCommand: run, probe: async () => true })).toEqual([5173])
  })

  it('rejects automatic discovery on unsupported platforms', async () => {
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true })
    await expect(discoverChildHttpPorts(10)).rejects.toThrow(/supported on Linux and macOS only/)
  })

  it('normalizes bracketed/trailing-dot addresses and reports empty targets', () => {
    expect(isLoopbackBindAddress('[::1]')).toBe(true)
    expect(isLoopbackBindAddress('LOCALHOST.')).toBe(true)
    expect(isWildcardBindAddress('[::]')).toBe(true)
    expect(isWildcardBindAddress('0:0:0:0:0:0:0:0')).toBe(true)
    expect(listenerBindAddresses({ port: 8443 })).toEqual([])
    expect(loopbackAliasesFor('[fd00::5]', 8443)).toEqual(['::1'])
    expect(loopbackAliasesFor('10.0.0.2', 'upstream')).toEqual([])
  })

  it('stops probing when an injected picker cannot advance', async () => {
    const target = await normalizeListenerTarget({
      id: 'demo', command: ['true'], cwd: '/repo', generation: 1, createdAt: new Date().toISOString(),
      listen: { address: 'auto', port: 'auto' },
    }, {
      selectAddress: () => '10.0.0.2',
      pickPort: async () => 8443,
      isPortBusy: async () => true,
    })
    expect(target.resolvedPort).toBe(8443)
  })

  it('rejects same-number validation on non-Linux platforms', async () => {
    Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true })
    await expect(assertSameNumberUpstreamIsLoopback(1, 8443, '10.0.0.2')).rejects.toThrow(/supported on Linux only/)
  })
})
