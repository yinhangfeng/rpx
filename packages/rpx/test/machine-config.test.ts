import { afterEach, describe, expect, it } from 'bun:test'
import * as fsp from 'node:fs/promises'
import { join } from 'node:path'
import {
  DEFAULT_DAEMON_STARTUP_TIMEOUT_MS,
  DEFAULT_DISCOVERY_IDLE_TIMEOUT_MS,
  DEFAULT_DISCOVERY_TLDS,
  DEFAULT_MAX_AUTO_START_SERVICES,
  DEFAULT_REAP_IDLE_DEFINITIONS_AFTER_MS,
  defaultDaemonMachineConfig,
  defaultMachineConfig,
  loadMachineConfig,
  resolveDaemonMachineConfig,
} from '../src/machine-config'
import { defaultDashboardOptions } from '../src/dashboard-config'

let tempDirs: string[] = []

async function tempRpxDir(): Promise<string> {
  const dir = join(import.meta.dir, `tmp-machine-config-${Date.now()}-${Math.random().toString(36).slice(2)}`)
  await fsp.mkdir(dir, { recursive: true })
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  await Promise.all(tempDirs.map(dir => fsp.rm(dir, { recursive: true, force: true }).catch(() => {})))
  tempDirs = []
})

describe('daemon machine config', () => {
  const reapDefaults = {
    startupTimeoutMs: DEFAULT_DAEMON_STARTUP_TIMEOUT_MS,
    checkCwdOnIdle: false,
    reapIdleDefinitions: true,
    reapIdleDefinitionsAfterMs: DEFAULT_REAP_IDLE_DEFINITIONS_AFTER_MS,
    maxAutoStartServices: DEFAULT_MAX_AUTO_START_SERVICES,
  }

  it('disables the shared :80/:443 gateway by default', () => {
    expect(defaultDaemonMachineConfig()).toEqual({ httpPort: 0, httpsPort: 0, ...reapDefaults })
    expect(defaultMachineConfig()).toEqual({ dashboard: defaultDashboardOptions(), daemon: defaultDaemonMachineConfig() })
  })

  it('keeps convention discovery disabled by default', () => {
    expect(defaultDaemonMachineConfig()).toMatchObject({
      startupTimeoutMs: DEFAULT_DAEMON_STARTUP_TIMEOUT_MS,
    })
    expect(defaultDaemonMachineConfig().onDemand).toBeUndefined()
  })

  it.each([undefined, 0, 20 * 60_000])('defaults machine discovery idle sleep to fifteen minutes without replacing an override (%s)', (idleTimeoutMs) => {
    expect(DEFAULT_DISCOVERY_IDLE_TIMEOUT_MS).toBe(900_000)
    expect(resolveDaemonMachineConfig({ onDemand: { roots: ['~/work'], idleTimeoutMs } }).onDemand?.idleTimeoutMs)
      .toBe(idleTimeoutMs ?? 900_000)
  })

  it('normalizes discovery roots and optional defaults', () => {
    expect(resolveDaemonMachineConfig({ onDemand: { roots: ['~/work'] } }).onDemand).toEqual({
      roots: ['~/work'],
      tlds: DEFAULT_DISCOVERY_TLDS,
      idleTimeoutMs: DEFAULT_DISCOVERY_IDLE_TIMEOUT_MS,
    })
  })

  it('returns defaults when config.json is missing', async () => {
    const dir = await tempRpxDir()
    expect(await loadMachineConfig(dir)).toEqual(defaultMachineConfig())
  })

  it('accepts 0 to disable each shared listener', () => {
    expect(resolveDaemonMachineConfig({ httpPort: 0, httpsPort: 0 })).toEqual({ httpPort: 0, httpsPort: 0, ...reapDefaults })
    expect(resolveDaemonMachineConfig({ httpPort: 0, httpsPort: 0, listenPortStart: 8200 })).toEqual({ httpPort: 0, httpsPort: 0, listenPortStart: 8200, ...reapDefaults })
    expect(resolveDaemonMachineConfig({ httpPort: 8080, httpsPort: 8443 })).toEqual({ httpPort: 8080, httpsPort: 8443, ...reapDefaults })
  })

  it('accepts cwd/idle definition reaping policy overrides', () => {
    expect(resolveDaemonMachineConfig({ checkCwdOnIdle: true })).toMatchObject({ checkCwdOnIdle: true })
    expect(resolveDaemonMachineConfig({ reapIdleDefinitions: false })).toMatchObject({ reapIdleDefinitions: false })
    expect(resolveDaemonMachineConfig({ reapIdleDefinitionsAfterMs: 60_000 })).toMatchObject({ reapIdleDefinitionsAfterMs: 60_000 })
    expect(() => resolveDaemonMachineConfig({ checkCwdOnIdle: 'yes' })).toThrow(/checkCwdOnIdle/)
    expect(() => resolveDaemonMachineConfig({ reapIdleDefinitionsAfterMs: 0 })).toThrow(/reapIdleDefinitionsAfterMs/)
  })

  it('defaults the auto-start cap to 6 and accepts 0 to disable it', () => {
    expect(DEFAULT_MAX_AUTO_START_SERVICES).toBe(6)
    expect(defaultDaemonMachineConfig().maxAutoStartServices).toBe(6)
    expect(resolveDaemonMachineConfig({ maxAutoStartServices: 12 })).toMatchObject({ maxAutoStartServices: 12 })
    expect(resolveDaemonMachineConfig({ maxAutoStartServices: 0 })).toMatchObject({ maxAutoStartServices: 0 })
    expect(() => resolveDaemonMachineConfig({ maxAutoStartServices: -1 })).toThrow(/maxAutoStartServices/)
    expect(() => resolveDaemonMachineConfig({ maxAutoStartServices: 2.5 })).toThrow(/maxAutoStartServices/)
    expect(() => resolveDaemonMachineConfig({ maxAutoStartServices: '6' })).toThrow(/maxAutoStartServices/)
  })

  it.each([
    ['negative', { httpPort: -1 }],
    ['too large', { httpsPort: 65_536 }],
    ['string', { httpPort: '0' }],
    ['float', { httpsPort: 443.5 }],
    ['listenPortStart below 1024', { listenPortStart: 800 }],
    ['listenPortStart too large', { listenPortStart: 70_000 }],
    ['listenPortStart string', { listenPortStart: '8200' }],
  ])('rejects %s', (_name, value) => {
    expect(() => resolveDaemonMachineConfig(value)).toThrow(/daemon config/)
  })

  it('rejects non-object daemon section', () => {
    expect(() => resolveDaemonMachineConfig(80)).toThrow(/must be an object/)
  })

  it.each([
    { onDemand: {} },
    { onDemand: { roots: [] } },
    { onDemand: { roots: [''] } },
    { onDemand: { roots: [42] } },
    { onDemand: { roots: ['~/work'], enabled: true } },
    { onDemand: { roots: ['~/work'], sites: [] } },
    { onDemand: { roots: ['~/work'], listenPortStart: 8200 } },
    { onDemand: { roots: ['~/work'], startupTimeoutMs: 10 } },
    { onDemand: { roots: ['~/work'], tlds: ['.localhost'] } },
    { onDemand: { roots: ['~/work'], tlds: ['LOCALHOST'] } },
    { onDemand: { roots: ['~/work'], idleTimeoutMs: -1 } },
    { startupTimeoutMs: 0 },
  ])('rejects invalid discovery config %#', value => {
    expect(() => resolveDaemonMachineConfig(value)).toThrow(/daemon config/)
  })
})

describe('loadMachineConfig file handling', () => {
  async function writeConfig(dir: string, body: string): Promise<void> {
    await fsp.writeFile(join(dir, 'config.json'), body, 'utf8')
  }

  it('loads daemon ports alongside dashboard options', async () => {
    const dir = await tempRpxDir()
    await writeConfig(dir, JSON.stringify({
      dashboard: { management: { port: 9000 } },
      daemon: {
        httpPort: 0,
        httpsPort: 0,
        listenPortStart: 8200,
        startupTimeoutMs: 45_000,
        onDemand: { roots: ['/definitely/missing'] },
      },
    }))
    const loaded = await loadMachineConfig(dir)
    expect(loaded.daemon).toEqual({
      httpPort: 0,
      httpsPort: 0,
      listenPortStart: 8200,
      startupTimeoutMs: 45_000,
      onDemand: {
        roots: ['/definitely/missing'],
        tlds: DEFAULT_DISCOVERY_TLDS,
        idleTimeoutMs: DEFAULT_DISCOVERY_IDLE_TIMEOUT_MS,
      },
      checkCwdOnIdle: false,
      reapIdleDefinitions: true,
      reapIdleDefinitionsAfterMs: DEFAULT_REAP_IDLE_DEFINITIONS_AFTER_MS,
      maxAutoStartServices: DEFAULT_MAX_AUTO_START_SERVICES,
    })
    expect(loaded.dashboard === false ? false : loaded.dashboard.management).toMatchObject({ port: 9000 })
  })

  it('rejects unknown top-level and daemon keys', async () => {
    const dir = await tempRpxDir()
    await writeConfig(dir, JSON.stringify({ daemon: { gateway: true } }))
    await expect(loadMachineConfig(dir)).rejects.toThrow(/unknown daemon key.*gateway/i)
  })

  it('rejects malformed JSON', async () => {
    const dir = await tempRpxDir()
    await writeConfig(dir, '{ nope')
    await expect(loadMachineConfig(dir)).rejects.toThrow(/failed to parse/)
  })
})
