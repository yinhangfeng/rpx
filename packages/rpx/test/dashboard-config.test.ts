import { afterEach, describe, expect, it } from 'bun:test'
import * as fsp from 'node:fs/promises'
import { join } from 'node:path'
import {
  DEFAULT_DASHBOARD_SITE_PATH,
  DEFAULT_MANAGEMENT_HOST,
  DEFAULT_MANAGEMENT_PORT,
  DEFAULT_TAIL_LINES,
  defaultDashboardOptions,
  loadDashboardConfig,
  resolveDashboardConfig,
} from '../src/dashboard-config'

let tempDirs: string[] = []

async function tempRpxDir(): Promise<string> {
  const dir = join(import.meta.dir, `tmp-dashboard-config-${Date.now()}-${Math.random().toString(36).slice(2)}`)
  await fsp.mkdir(dir, { recursive: true })
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  await Promise.all(tempDirs.map(dir => fsp.rm(dir, { recursive: true, force: true }).catch(() => {})))
  tempDirs = []
})

describe('dashboard config defaults', () => {
  it('exposes the documented defaults', () => {
    expect(DEFAULT_DASHBOARD_SITE_PATH).toBe('/__rpx__')
    // `auto` = LAN address over TLS + plain-HTTP loopback on the same port.
    expect(DEFAULT_MANAGEMENT_HOST).toBe('auto')
    expect(DEFAULT_MANAGEMENT_PORT).toBe(7777)
    expect(DEFAULT_TAIL_LINES).toBe(200)
    expect(defaultDashboardOptions()).toEqual({
      sitePath: '/__rpx__',
      management: { enabled: true, host: 'auto', port: 7777 },
      tailLines: 200,
    })
  })

  it('returns defaults when <rpxDir>/config.json is missing', async () => {
    const dir = await tempRpxDir()
    expect(await loadDashboardConfig(dir)).toEqual(defaultDashboardOptions())
  })
})

describe('resolveDashboardConfig', () => {
  it('accepts false as the full opt-out', () => {
    expect(resolveDashboardConfig(false)).toBe(false)
  })

  it('accepts a full valid config', () => {
    expect(resolveDashboardConfig({
      sitePath: '/__panel__',
      management: { enabled: false, host: '127.0.0.1', port: 9000 },
      tailLines: 50,
    })).toEqual({
      sitePath: '/__panel__',
      management: { enabled: false, host: '127.0.0.1', port: 9000 },
      tailLines: 50,
    })
  })

  it('accepts management: false', () => {
    expect(resolveDashboardConfig({ management: false })).toEqual({
      ...defaultDashboardOptions(),
      management: false,
    })
  })

  it('fills defaults for partial options', () => {
    expect(resolveDashboardConfig({ tailLines: 10 })).toEqual({
      ...defaultDashboardOptions(),
      tailLines: 10,
    })
  })

  it('rejects unknown top-level keys', () => {
    expect(() => resolveDashboardConfig({ nope: 1 })).toThrow(/unknown.*nope/i)
  })

  it('rejects unknown nested management keys', () => {
    expect(() => resolveDashboardConfig({ management: { tls: true } })).toThrow(/tls/i)
  })

  it('rejects true as the top-level value', () => {
    expect(() => resolveDashboardConfig(true)).toThrow(/dashboard/)
  })

  it.each([
    ['root', '/'],
    ['empty', ''],
    ['no leading slash', '__rpx__'],
    ['trailing slash', '/__rpx__/'],
    ['whitespace', ' /__rpx__'],
    ['illegal chars', '/rpx panel'],
  ])('rejects sitePath %s', (_name, sitePath) => {
    expect(() => resolveDashboardConfig({ sitePath })).toThrow(/sitePath/)
  })

  it('accepts a multi-segment sitePath', () => {
    expect(() => resolveDashboardConfig({ sitePath: '/.rpx/console' })).not.toThrow()
  })

  it.each([
    ['privileged', 80],
    ['too large', 70000],
    ['zero', 0],
    ['string', '7777'],
    ['float', 7777.5],
  ])('rejects management port %s', (_name, port) => {
    expect(() => resolveDashboardConfig({ management: { port } })).toThrow(/port/)
  })

  it('rejects non-boolean enabled', () => {
    expect(() => resolveDashboardConfig({ management: { enabled: 'yes' } })).toThrow(/enabled/)
  })

  it('rejects empty management host', () => {
    expect(() => resolveDashboardConfig({ management: { host: '' } })).toThrow(/host/)
  })

  it.each([
    ['negative', -1],
    ['too large', 10001],
    ['string', '200'],
  ])('rejects tailLines %s', (_name, tailLines) => {
    expect(() => resolveDashboardConfig({ tailLines })).toThrow(/tailLines/)
  })

  it('accepts tailLines 0 (no initial content)', () => {
    expect(() => resolveDashboardConfig({ tailLines: 0 })).not.toThrow()
  })
})

describe('loadDashboardConfig', () => {
  async function writeConfig(dir: string, content: string): Promise<void> {
    await fsp.writeFile(join(dir, 'config.json'), content)
  }

  it('loads dashboard: false', async () => {
    const dir = await tempRpxDir()
    await writeConfig(dir, JSON.stringify({ dashboard: false }))
    expect(await loadDashboardConfig(dir)).toBe(false)
  })

  it('loads a full config', async () => {
    const dir = await tempRpxDir()
    await writeConfig(dir, JSON.stringify({
      dashboard: { sitePath: '/__panel__', management: { port: 8080 }, tailLines: 10 },
    }))
    expect(await loadDashboardConfig(dir)).toEqual({
      sitePath: '/__panel__',
      management: { enabled: true, host: DEFAULT_MANAGEMENT_HOST, port: 8080 },
      tailLines: 10,
    })
  })

  it('rejects unknown top-level file keys', async () => {
    const dir = await tempRpxDir()
    await writeConfig(dir, JSON.stringify({ gateway: {} }))
    await expect(loadDashboardConfig(dir)).rejects.toThrow(/unknown.*gateway/i)
  })

  it('rejects malformed JSON with the file path in the error', async () => {
    const dir = await tempRpxDir()
    await writeConfig(dir, '{ not json')
    await expect(loadDashboardConfig(dir)).rejects.toThrow(/config\.json/)
  })

  it('rejects non-object JSON', async () => {
    const dir = await tempRpxDir()
    await writeConfig(dir, '42')
    await expect(loadDashboardConfig(dir)).rejects.toThrow(/object/)
  })

  it('propagates non-ENOENT read errors', async () => {
    // A directory named config.json is an EISDIR error, not ENOENT.
    const dir = await tempRpxDir()
    await fsp.mkdir(join(dir, 'config.json'), { recursive: true })
    await expect(loadDashboardConfig(dir)).rejects.toThrow()
  })
})
