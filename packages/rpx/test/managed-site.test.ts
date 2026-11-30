import { describe, expect, it } from 'bun:test'
import {
  expandConfigServiceInputs,
  normalizeManagedServiceInput,
  validateAgainstRegistry,
  validateManagedSiteConflicts,
} from '../src/managed-site'

describe('normalizeManagedServiceInput', () => {
  it('defaults CLI and project-config services to fifteen minutes of idle sleep', async () => {
    const inline = await normalizeManagedServiceInput({ cwd: '/repo/app', command: ['pnpm', 'dev'] })
    const configured = await expandConfigServiceInputs('/repo/rpx.config.ts', {
      config: { sites: [{ cwd: './app', command: ['pnpm', 'dev'] }] },
    })

    expect(inline.idleTimeoutMs).toBe(900_000)
    expect(configured[0]?.idleTimeoutMs).toBe(900_000)
  })

  it.each([0, 20 * 60_000])('preserves an explicit idle timeout of %d ms for both entry points', async (idleTimeoutMs) => {
    const inline = await normalizeManagedServiceInput({ cwd: '/repo/app', command: ['pnpm', 'dev'], idleTimeoutMs })
    const configured = await expandConfigServiceInputs('/repo/rpx.config.ts', {
      config: { sites: [{ cwd: './app', command: ['pnpm', 'dev'], idleTimeoutMs }] },
    })

    expect(inline.idleTimeoutMs).toBe(idleTimeoutMs)
    expect(configured[0]?.idleTimeoutMs).toBe(idleTimeoutMs)
  })

  it('normalizes config and equivalent CLI parameters identically', async () => {
    const configPath = '/repo/rpx.config.ts'

    const fromConfig = await expandConfigServiceInputs(configPath, {
      tryLoadConfig: async () => ({
        sites: [
          { id: 'web', to: 'WEB.localhost', dir: './app', command: ['pnpm', 'dev'] },
        ],
      }),
      realpath: async value => value,
    })

    const inline = await normalizeManagedServiceInput({
      id: 'web',
      to: 'WEB.localhost',
      cwd: './app',
      cwdBase: '/repo',
      command: ['pnpm', 'dev'],
    }, {
      realpath: async value => value,
    })

    expect(fromConfig).toEqual([inline])
  })

  it('accepts cwd as the canonical config field and resolves it from the config directory', async () => {
    const fromConfig = await expandConfigServiceInputs('/repo/rpx.config.ts', {
      config: { sites: [{ id: 'web', cwd: './app', command: ['pnpm', 'dev'] }] },
      realpath: async value => value,
    })

    expect(fromConfig[0]?.cwd).toBe('/repo/app')
  })

  it('leaves cwd lifecycle checking unset so it inherits the machine default', async () => {
    const normalized = await normalizeManagedServiceInput({
      cwd: '/repo/app',
      command: ['pnpm', 'dev'],
    }, {
      realpath: async value => value,
    })

    expect(normalized.checkCwdOnIdle).toBeUndefined()
  })

  it('defaults service type to web and retains api from project config', async () => {
    const defaulted = await normalizeManagedServiceInput({
      cwd: '/repo/web',
      command: ['bun', 'dev'],
    }, {
      realpath: async value => value,
    })
    const configured = await expandConfigServiceInputs('/repo/rpx.config.ts', {
      config: {
        sites: [{ id: 'api', cwd: './api', command: ['bun', 'dev'], serviceType: 'api' }],
      },
      realpath: async value => value,
    })

    expect(defaulted.serviceType).toBe('web')
    expect(configured[0]?.serviceType).toBe('api')
  })

  it('rejects an unsupported service type', async () => {
    await expect(normalizeManagedServiceInput({
      cwd: '/repo/api',
      command: ['bun', 'dev'],
      serviceType: 'worker' as never,
    })).rejects.toThrow(/service type/i)
  })

  it('normalizes relative cwd against cwdBase and defaults listener identity for identity-free inputs', async () => {
    const normalized = await normalizeManagedServiceInput({
      cwd: './apps/demo',
      cwdBase: '/repo/config',
      command: 'pnpm dev',
      checkCwdOnIdle: false,
    }, {
      realpath: async value => value,
    })

    expect(normalized).toMatchObject({
      id: undefined,
      to: undefined,
      cwd: '/repo/config/apps/demo',
      command: ['sh', '-c', 'pnpm dev'],
      checkCwdOnIdle: false,
      listen: { protocol: 'https', address: '127.0.0.1', port: 'auto' },
    })
  })

  it('realpaths cwd when a bare cwdKey claim is requested', async () => {
    const normalized = await normalizeManagedServiceInput({
      cwd: '/workspace/link',
      cwdKey: null,
      command: ['pnpm', 'dev'],
    }, {
      realpath: async value => value === '/workspace/link' ? '/workspace/real' : value,
    })

    expect(normalized.cwd).toBe('/workspace/real')
    expect(normalized.cwdKey).toBeNull()
  })

  it('realpaths cwd when a marked cwdKey claim is requested', async () => {
    const normalized = await normalizeManagedServiceInput({
      cwd: '/workspace/link',
      cwdKey: 'worker',
      command: ['pnpm', 'worker'],
    }, {
      realpath: async value => value === '/workspace/link' ? '/workspace/real' : value,
    })

    expect(normalized.cwd).toBe('/workspace/real')
    expect(normalized.cwdKey).toBe('worker')
  })

  it('rejects invalid cwdKey markers', async () => {
    await expect(normalizeManagedServiceInput({
      cwd: '/workspace/demo',
      cwdKey: 'bad marker',
      command: ['pnpm', 'dev'],
    })).rejects.toThrow(/invalid cwdKey/i)

    await expect(normalizeManagedServiceInput({
      cwd: '/workspace/demo',
      cwdKey: '',
      command: ['pnpm', 'dev'],
    })).rejects.toThrow(/invalid cwdKey/i)
  })

  it('rejects repeated cwdKey markers in raw input', async () => {
    await expect(normalizeManagedServiceInput({
      cwd: '/workspace/demo',
      cwdKey: 'worker',
      rawCwdKeys: ['worker', 'api'],
      command: ['pnpm', 'dev'],
    })).rejects.toThrow(/repeated cwdKey/i)
  })

  it('rejects a domain combined with an explicit listener', async () => {
    await expect(normalizeManagedServiceInput({
      to: 'demo.localhost',
      cwd: '/workspace/demo',
      command: ['pnpm', 'dev'],
      listen: { port: 8443 },
    })).rejects.toThrow(/both `to` and `listen`/)
  })

  it('requires upstreamPort when listen.port is upstream', async () => {
    await expect(normalizeManagedServiceInput({
      id: 'same-port',
      cwd: '/workspace/demo',
      command: ['pnpm', 'dev'],
      listen: { port: 'upstream' },
    })).rejects.toThrow(/upstreamPort/)
  })

  it('preserves an automatic listener port start preference', async () => {
    const normalized = await normalizeManagedServiceInput({
      id: 'web',
      cwd: '/workspace/demo',
      command: ['pnpm', 'dev'],
      listen: { port: 'auto' },
      listenPortStart: 9000,
    })
    expect(normalized.listenPortStart).toBe(9000)
  })

  it.each([
    ['fixed listener', { listen: { port: 8443 }, listenPortStart: 9000 }],
    ['same-number listener', { listen: { port: 'upstream' as const }, upstreamPort: 8443, listenPortStart: 9000 }],
    ['hostname route', { to: 'web.localhost', listenPortStart: 9000 }],
    ['privileged port', { listenPortStart: 1023 }],
    ['zero port', { listenPortStart: 0 }],
    ['port out of range', { listenPortStart: 65536 }],
  ])('rejects listenPortStart with %s', async (_name, overrides) => {
    await expect(normalizeManagedServiceInput({
      cwd: '/workspace/demo',
      command: ['pnpm', 'dev'],
      ...overrides,
    })).rejects.toThrow(/listen.?port.?start|listener/i)
  })

  it('resolves a fixed listener tuple in shared normalization', async () => {
    const normalized = await normalizeManagedServiceInput({
      id: 'fixed', cwd: '/workspace/demo', command: ['pnpm', 'dev'],
      listen: { protocol: 'http', address: '127.0.0.1', port: 8443 },
    })

    expect(normalized.listen).toEqual({
      protocol: 'http', address: '127.0.0.1', port: 8443,
      resolvedAddress: '127.0.0.1', resolvedPort: 8443,
    })
  })

  it('resolves relative cwd against cwdBase so inline CLI inputs normalize identically to config', async () => {
    const normalized = await normalizeManagedServiceInput({
      id: 'web',
      to: 'web.localhost',
      cwd: './app',
      cwdBase: '/invocation/cwd',
      command: ['pnpm', 'dev'],
    })
    expect(normalized.cwd).toBe('/invocation/cwd/app')
  })

  it('rejects process-only definitions', async () => {
    await expect(normalizeManagedServiceInput({
      id: 'worker',
      cwd: '/workspace/demo',
      command: ['pnpm', 'worker'],
      idleTimeoutMs: 1000,
      listen: false as never,
    })).rejects.toThrow(/listener/i)
  })

  it('defaults identified services without hostnames to dedicated listeners', async () => {
    const normalized = await normalizeManagedServiceInput({ id: 'web', cwd: '/repo', command: ['bun', 'dev'] })
    expect(normalized.listen).toEqual({ protocol: 'https', address: '127.0.0.1', port: 'auto' })
    await expect(expandConfigServiceInputs('/repo/rpx.config.ts', {
      config: { sites: [{ id: 'worker', dir: '.', command: ['bun', 'dev'], listen: false as never }] },
    })).rejects.toThrow(/listener/i)
  })
})

describe('expandConfigServiceInputs', () => {
  it('keeps an identity-free config item identity-free for ephemeral start', async () => {
    const inputs = await expandConfigServiceInputs('/repo/rpx.config.ts', {
      tryLoadConfig: async () => ({
        sites: [
          { dir: './app', command: 'pnpm dev' },
        ],
      }),
      realpath: async value => value,
    })

    expect(inputs[0]).toMatchObject({
      id: undefined,
      to: undefined,
      cwdKey: undefined,
      listen: { protocol: 'https', address: '127.0.0.1', port: 'auto' },
    })
  })

  it('keeps declaration order for config batches', async () => {
    const inputs = await expandConfigServiceInputs('/repo/rpx.config.ts', {
      tryLoadConfig: async () => ({
        sites: [
          { id: 'alpha', dir: './alpha', command: 'pnpm alpha' },
          { id: 'beta', dir: './beta', command: 'pnpm beta' },
        ],
      }),
      realpath: async value => value,
    })

    expect(inputs.map(input => input.id)).toEqual(['alpha', 'beta'])
  })
})

describe('conflict validation', () => {
  it('rejects whole-hostname conflicts within one config even on different paths', async () => {
    const sites = await Promise.all([
      normalizeManagedServiceInput({
        id: 'web',
        to: 'demo.localhost',
        cwd: '/workspace/web',
        command: ['pnpm', 'dev'],
        routes: [{ path: '/api', portEnv: 'PORT' }],
      }),
      normalizeManagedServiceInput({
        id: 'docs',
        to: 'DEMO.localhost',
        cwd: '/workspace/docs',
        command: ['pnpm', 'docs'],
        routes: [{ path: '/docs', portEnv: 'PORT' }],
      }),
    ])

    expect(() => validateManagedSiteConflicts(sites)).toThrow(/domain/i)
  })

  it('rejects same-id registry conflicts when replacement is disabled', async () => {
    const site = await normalizeManagedServiceInput({
      id: 'duplicate',
      to: 'demo.localhost',
      cwd: '/workspace/new',
      command: ['pnpm', 'dev'],
    })

    expect(() => validateAgainstRegistry([site], [{ id: 'duplicate', to: 'other.localhost' }], { allowSameIdReplacement: false })).toThrow(/id:duplicate/)
  })
})
