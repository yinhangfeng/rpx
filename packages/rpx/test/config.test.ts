import { afterEach, describe, expect, it } from 'bun:test'
import * as fsp from 'node:fs/promises'
import { homedir } from 'node:os'
import * as os from 'node:os'
import { join } from 'node:path'
import { config, defaultConfig, loadConfigFile } from '../src/config'
import { loadConfigManagedSites } from '../src/managed-site'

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

    await fsp.writeFile(join(root, 'rpx.config.ts'), `
      export default {
        sites: [
          { id: 'root-site', dir: './root-app', command: 'pnpm dev' },
        ],
      }
    `, 'utf8')

    const loaded = await loadConfigFile(join(root, 'rpx.config.ts'))

    expect(loaded.sites?.[0]).toMatchObject({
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
        sites: [
          { id: 'config-site', dir: '../apps/demo', command: 'pnpm dev' },
        ],
      }
    `, 'utf8')

    const loaded = await loadConfigFile(configFile)
    const sites = loaded.sites!

    expect(sites[0]).toMatchObject({
      id: 'config-site',
      cwd: join(root, 'apps', 'demo'),
      command: ['sh', '-c', 'pnpm dev'],
    })
  })

  it('loads config-managed sites with refs, raw dependency strings, and config-relative cwd', async () => {
    const root = await fsp.mkdtemp(join(os.tmpdir(), 'rpx-config-test-'))
    tempDirs.push(root)

    const configFile = join(root, 'rpx.config.ts')
    await fsp.writeFile(configFile, `
      export default {
        sites: [
          { ref: 'api', dir: './apps/api', command: 'pnpm dev --filter api' },
          {
            ref: 'web',
            dir: './apps/web',
            command: 'pnpm dev --filter web',
            dependsOn: ['ref:api', 'auth=id:shared-auth'],
          },
        ],
      }
    `, 'utf8')

    const loaded = await loadConfigManagedSites(configFile)

    expect(loaded).toHaveLength(2)
    expect(loaded[0]).toMatchObject({
      index: 0,
      ref: 'api',
      dependsOn: [],
      input: {
        cwd: join(root, 'apps', 'api'),
        command: ['sh', '-c', 'pnpm dev --filter api'],
      },
    })
    expect(loaded[1]).toMatchObject({
      index: 1,
      ref: 'web',
      dependsOn: ['ref:api', 'auth=id:shared-auth'],
      input: {
        cwd: join(root, 'apps', 'web'),
        command: ['sh', '-c', 'pnpm dev --filter web'],
      },
    })
  })

  it('rejects config-managed sites that declare dependsOnSelector', async () => {
    const root = await fsp.mkdtemp(join(os.tmpdir(), 'rpx-config-test-'))
    tempDirs.push(root)

    const configFile = join(root, 'rpx.config.ts')
    await fsp.writeFile(configFile, `
      export default {
        sites: [
          {
            ref: 'web',
            dir: './web',
            command: 'pnpm dev',
            dependsOnSelector: [{ selector: 'id:shared-auth' }],
          },
        ],
      }
    `, 'utf8')

    await expect(loadConfigManagedSites(configFile)).rejects.toThrow('config managed site does not accept dependsOnSelector')
  })

  it('keeps an identity-free config item identity-free after loading', async () => {
    const root = await fsp.mkdtemp(join(os.tmpdir(), 'rpx-config-test-'))
    tempDirs.push(root)

    const configFile = join(root, 'rpx.config.ts')
    await fsp.writeFile(configFile, `
      export default {
        sites: [
          { dir: './ephemeral', command: 'pnpm dev' },
        ],
      }
    `, 'utf8')

    const loaded = await loadConfigFile(configFile)
    const sites = loaded.sites!

    expect(sites[0]).toMatchObject({
      id: undefined,
      to: undefined,
      cwdKey: undefined,
      cwd: join(root, 'ephemeral'),
      command: ['sh', '-c', 'pnpm dev'],
      listen: { protocol: 'https', address: '127.0.0.1', port: 'auto' },
    })
  })

  it('rejects config-managed sites whose dependsOn entries are not strings', async () => {
    const root = await fsp.mkdtemp(join(os.tmpdir(), 'rpx-config-test-'))
    tempDirs.push(root)

    const configFile = join(root, 'rpx.config.ts')
    await fsp.writeFile(configFile, `
      export default {
        sites: [
          {
            ref: 'web',
            dir: './web',
            command: 'pnpm dev',
            dependsOn: ['ref:api', 42],
          },
        ],
      }
    `, 'utf8')

    await expect(loadConfigManagedSites(configFile)).rejects.toThrow('config managed site dependsOn must be an array of dependency strings')
  })

  it('rejects legacy onDemand config before normalizing sites', async () => {
    const root = await fsp.mkdtemp(join(os.tmpdir(), 'rpx-config-test-'))
    tempDirs.push(root)

    const configFile = join(root, 'rpx.config.ts')
    await fsp.writeFile(configFile, `
      export default {
        onDemand: {
          sites: [{ id: 'web', dir: '.', command: 'bun dev' }],
        },
      }
    `, 'utf8')

    await expect(loadConfigManagedSites(configFile)).rejects.toThrow(
      'rpx project config uses removed onDemand; move onDemand.sites to top-level sites',
    )
  })

  it('rejects unsupported top-level keys', async () => {
    const root = await fsp.mkdtemp(join(os.tmpdir(), 'rpx-config-test-'))
    tempDirs.push(root)

    const configFile = join(root, 'rpx.config.ts')
    await fsp.writeFile(configFile, 'export default { sites: [], proxies: [] }', 'utf8')

    await expect(loadConfigManagedSites(configFile)).rejects.toThrow(
      'rpx project config only supports top-level sites; unsupported key: proxies',
    )
  })

  it('rejects non-array top-level sites', async () => {
    const root = await fsp.mkdtemp(join(os.tmpdir(), 'rpx-config-test-'))
    tempDirs.push(root)

    const configFile = join(root, 'rpx.config.ts')
    await fsp.writeFile(configFile, 'export default { sites: {} }', 'utf8')

    await expect(loadConfigManagedSites(configFile)).rejects.toThrow('rpx project config sites must be an array')
  })
})
