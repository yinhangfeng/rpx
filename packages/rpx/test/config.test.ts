import type { SiteConfig } from '../src/types'
import { afterEach, describe, expect, it } from 'bun:test'
import * as fsp from 'node:fs/promises'
import { homedir } from 'node:os'
import * as os from 'node:os'
import { join } from 'node:path'
import { config, defaultConfig, loadConfigFile } from '../src/config'

let tempDirs: string[] = []

afterEach(async () => {
  await Promise.all(tempDirs.map(dir => fsp.rm(dir, { recursive: true, force: true }).catch(() => {})))
  tempDirs = []
})

describe('config', () => {
  it('has expected default properties', () => {
    expect(defaultConfig).toHaveProperty('from')
    expect(defaultConfig).toHaveProperty('to')
    expect(defaultConfig).toHaveProperty('cleanUrls')
    expect(defaultConfig).toHaveProperty('https')
    expect(defaultConfig).toHaveProperty('cleanup')
    expect(defaultConfig).toHaveProperty('vitePluginUsage')
    expect(defaultConfig).toHaveProperty('verbose')
  })

  it('has correct default values', () => {
    expect(defaultConfig.from).toBe('localhost:5173')
    expect(defaultConfig.to).toBe('stacks.localhost')
    expect(defaultConfig.cleanUrls).toBe(false)
    expect(defaultConfig.vitePluginUsage).toBe(false)
    expect(defaultConfig.verbose).toBe(true)
  })

  it('has correct SSL paths', () => {
    const sslBase = join(homedir(), '.stacks', 'ssl')
    const https = defaultConfig.https as Record<string, unknown>

    expect(https.caCertPath).toBe(join(sslBase, 'stacks.localhost.ca.crt'))
    expect(https.certPath).toBe(join(sslBase, 'stacks.localhost.crt'))
    expect(https.keyPath).toBe(join(sslBase, 'stacks.localhost.crt.key'))
  })

  it('exports the loaded config', () => {
    expect(config).toBeDefined()
    expect(config.from).toBeDefined()
    expect(config.to).toBeDefined()
  })

  it('loads an explicitly provided config file without directory discovery', async () => {
    const root = await fsp.mkdtemp(join(os.tmpdir(), 'rpx-config-test-'))
    tempDirs.push(root)

    await fsp.mkdir(join(root, 'nested'), { recursive: true })
    await fsp.writeFile(join(root, 'rpx.config.ts'), `
      export default {
        onDemand: {
          enabled: true,
          sites: [
            { id: 'root-site', dir: './root-app', command: 'pnpm dev' },
          ],
        },
      }
    `, 'utf8')
    await fsp.writeFile(join(root, 'nested', 'rpx.config.ts'), `
      export default {
        onDemand: {
          enabled: true,
          sites: [
            { id: 'nested-site', dir: './nested-app', command: 'pnpm dev' },
          ],
        },
      }
    `, 'utf8')

    const loaded = await loadConfigFile(join(root, 'rpx.config.ts'))

    expect((loaded.onDemand?.sites as SiteConfig[])[0]).toMatchObject({
      id: 'root-site',
      cwd: join(root, 'root-app'),
      command: ['sh', '-c', 'pnpm dev'],
    })
  })

  it('resolves site dirs relative to the explicit config file path', async () => {
    const root = await fsp.mkdtemp(join(os.tmpdir(), 'rpx-config-test-'))
    tempDirs.push(root)

    const configFile = join(root, 'configs', 'rpx.config.ts')
    await fsp.mkdir(join(root, 'configs'), { recursive: true })
    await fsp.writeFile(configFile, `
      export default {
        onDemand: {
          enabled: true,
          sites: [
            { id: 'config-site', dir: '../apps/demo', command: 'pnpm dev' },
          ],
        },
      }
    `, 'utf8')

    const loaded = await loadConfigFile(configFile)
    const sites = loaded.onDemand?.sites as SiteConfig[]

    expect(sites[0]).toMatchObject({
      id: 'config-site',
      cwd: join(root, 'apps', 'demo'),
      command: ['sh', '-c', 'pnpm dev'],
    })
  })

  it('fails closed when a selected site import is invalid instead of partially applying', async () => {
    const root = await fsp.mkdtemp(join(os.tmpdir(), 'rpx-config-test-'))
    tempDirs.push(root)

    const configFile = join(root, 'rpx.config.ts')
    await fsp.writeFile(configFile, `
      export default {
        onDemand: {
          enabled: true,
          sites: [
            { id: 'alpha', dir: './alpha', command: 'pnpm dev' },
            { id: 'alpha', dir: './beta', command: 'pnpm dev' },
          ],
        },
      }
    `, 'utf8')

    await expect(loadConfigFile(configFile, { selectSiteId: undefined })).rejects.toThrow(/duplicate/i)
  })

  it('allows single-site import even when an unselected sibling is invalid', async () => {
    const root = await fsp.mkdtemp(join(os.tmpdir(), 'rpx-config-test-'))
    tempDirs.push(root)

    const configFile = join(root, 'rpx.config.ts')
    await fsp.writeFile(configFile, `
      export default {
        onDemand: {
          enabled: true,
          sites: [
            { id: 'alpha', dir: './alpha', command: 'pnpm dev' },
            { id: 'broken', to: 'broken.localhost', dir: './broken', command: 'pnpm dev', listen: { protocol: 'https', address: 'auto', port: 8443 } },
          ],
        },
      }
    `, 'utf8')

    const loaded = await loadConfigFile(configFile, { selectSiteId: 'alpha' })
    const sites = loaded.onDemand?.sites as SiteConfig[]

    expect(sites).toHaveLength(1)
    expect(sites[0]).toMatchObject({
      id: 'alpha',
      cwd: join(root, 'alpha'),
    })
  })

  it('keeps an identity-free config item identity-free after loading', async () => {
    const root = await fsp.mkdtemp(join(os.tmpdir(), 'rpx-config-test-'))
    tempDirs.push(root)

    const configFile = join(root, 'rpx.config.ts')
    await fsp.writeFile(configFile, `
      export default {
        onDemand: {
          enabled: true,
          sites: [
            { dir: './ephemeral', command: 'pnpm dev' },
          ],
        },
      }
    `, 'utf8')

    const loaded = await loadConfigFile(configFile)
    const sites = loaded.onDemand?.sites as SiteConfig[]

    expect(sites[0]).toMatchObject({
      id: undefined,
      to: undefined,
      cwdKey: undefined,
      cwd: join(root, 'ephemeral'),
      command: ['sh', '-c', 'pnpm dev'],
      listen: { protocol: 'https', address: '127.0.0.1', port: 'auto' },
    })
  })

  it('selects only explicit ids and does not treat hostnames as selection aliases', async () => {
    const root = await fsp.mkdtemp(join(os.tmpdir(), 'rpx-config-test-'))
    tempDirs.push(root)

    const configFile = join(root, 'rpx.config.ts')
    await fsp.writeFile(configFile, `
      export default {
        onDemand: {
          enabled: true,
          sites: [
            { id: 'alpha', dir: './alpha', command: 'pnpm dev' },
            { to: 'beta.localhost', dir: './beta', command: 'pnpm dev' },
          ],
        },
      }
    `, 'utf8')

    await expect(loadConfigFile(configFile, { selectSiteId: 'beta.localhost' })).rejects.toThrow(/missing managed site id/i)
  })

  it('deep merges explicit config files with nested defaults', async () => {
    const root = await fsp.mkdtemp(join(os.tmpdir(), 'rpx-config-test-'))
    tempDirs.push(root)

    const configFile = join(root, 'rpx.config.ts')
    await fsp.writeFile(configFile, `
      export default {
        https: {
          certPath: '/custom/cert.pem',
        },
        cleanup: {
          hosts: true,
        },
      }
    `, 'utf8')

    const loaded = await loadConfigFile(configFile)
    const https = loaded.https as Record<string, unknown>
    const cleanup = loaded.cleanup as Record<string, unknown>

    expect(https.certPath).toBe('/custom/cert.pem')
    expect(https.caCertPath).toBe((defaultConfig.https as Record<string, unknown>).caCertPath)
    expect(https.keyPath).toBe((defaultConfig.https as Record<string, unknown>).keyPath)
    expect(cleanup.hosts).toBe(true)
    expect(cleanup.certs).toBe(false)
  })
})
