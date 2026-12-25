import type { ManagedRegistryEntry } from '../src/registry'
import type { ResolverProbes } from '../src/site-resolver'
import type { ServiceUid } from '../src/service-identity'
import type { OnDemandSitesConfig } from '../src/types'
import { describe, expect, it } from 'bun:test'
import {
  createSiteResolver,
  detectProjectPreset,
  expandHome,
  listDiscoverableSites,
  projectNameFromHost,
  resolvedSiteFromRegistry,
  siteIdForHost,
} from '../src/site-resolver'

/**
 * A fake filesystem: `dirs` are directories, `files` maps a path to its text
 * (presence ⇒ the file exists). Lets the resolver run without touching disk.
 */
function fakeProbes(opts: { dirs?: string[], files?: Record<string, string> } = {}): ResolverProbes {
  const dirs = new Set(opts.dirs ?? [])
  const files = opts.files ?? {}
  return {
    dirExists: p => dirs.has(p),
    fileExists: p => p in files || dirs.has(p),
    readText: p => (p in files ? files[p] : null),
  }
}

const HOME = '/home/dev'
const UID = '11111111111111111111111111111111' as ServiceUid

describe('resolvedSiteFromRegistry', () => {
  it.each([undefined, 0, 20 * 60_000, 30 * 60_000])('uses fifteen minutes only when a persisted timeout is missing (%s)', (idleTimeoutMs) => {
    const entry: ManagedRegistryEntry = {
      uid: UID,
      kind: 'managed',
      persistence: 'persistent',
      cwd: '/srv/app',
      command: ['bun', 'dev'],
      generation: 1,
      createdAt: '2026-09-13T00:00:00.000Z',
      idleTimeoutMs,
    }

    expect(resolvedSiteFromRegistry(entry).idleTimeoutMs).toBe(idleTimeoutMs ?? 900_000)
  })

  it('uses a dashboard pin as the effective upstream only when the definition sets none', () => {
    const base: ManagedRegistryEntry = {
      uid: UID,
      kind: 'managed',
      persistence: 'persistent',
      cwd: '/srv/app',
      command: ['bun', 'dev'],
      generation: 1,
      createdAt: '2026-09-13T00:00:00.000Z',
    }
    const pinned = resolvedSiteFromRegistry({ ...base, pinnedUpstreamPort: 8000 })
    // A dashboard pin is a runtime overlay, not a definition port: it does not
    // suppress upstream discovery.
    expect(pinned.upstreamPort).toBeUndefined()
    expect(pinned.pinnedUpstreamPort).toBe(8000)
    // A definition port wins; the stale pin is not effective and is not checked.
    const fixed = resolvedSiteFromRegistry({ ...base, upstreamPort: 3000, pinnedUpstreamPort: 8000 })
    expect(fixed.upstreamPort).toBe(3000)
    expect(fixed.pinnedUpstreamPort).toBeUndefined()
    // A pin on a multi-backend definition is inert.
    const multi = resolvedSiteFromRegistry({ ...base, pinnedUpstreamPort: 8000, routes: [
      { path: '/', portEnv: 'PORT' }, { path: '/api', portEnv: 'PORT_API' },
    ] })
    expect(multi.pinnedUpstreamPort).toBeUndefined()
  })

  it('carries API type and defaults legacy registry records to web', () => {
    const api = resolvedSiteFromRegistry({
      uid: UID,
      kind: 'managed',
      persistence: 'persistent',
      id: 'api',
      to: 'api.localhost',
      cwd: '/srv/api',
      command: ['bun', 'run', 'dev'],
      serviceType: 'api',
      generation: 1,
      createdAt: '2026-09-13T00:00:00.000Z',
    })
    const legacy = resolvedSiteFromRegistry({
      uid: '2'.repeat(32),
      kind: 'managed',
      persistence: 'persistent',
      id: 'web',
      to: 'web.localhost',
      cwd: '/srv/web',
      command: ['bun', 'run', 'dev'],
      generation: 1,
      createdAt: '2026-09-13T00:00:00.000Z',
    })

    expect(api).toMatchObject({ serviceType: 'api', definition: { serviceType: 'api' } })
    expect(legacy).toMatchObject({ serviceType: 'web', definition: { serviceType: 'web' } })
  })

  it('preserves persistent uid identity and does not create a config projection', () => {
    const entry: ManagedRegistryEntry = {
      uid: UID,
      kind: 'managed',
      persistence: 'persistent',
      id: 'api',
      to: 'api.localhost',
      cwd: '/srv/api',
      command: ['bun', 'run', 'dev'],
      generation: 4,
      createdAt: '2026-09-13T00:00:00.000Z',
    }

    expect(resolvedSiteFromRegistry(entry)).toMatchObject({
      uid: UID,
      id: 'api',
      persistence: 'persistent',
      generation: 4,
      definition: { uid: UID, kind: 'managed', persistence: 'persistent', id: 'api' },
      publicEntry: { id: 'api', to: 'api.localhost' },
    })
    expect(resolvedSiteFromRegistry(entry).checkCwdOnIdle).toBeUndefined()
    expect(resolvedSiteFromRegistry(entry).sleepingSinceAt).toBeUndefined()
  })

  it('projects the persisted sleeping timestamp for the idle-definition reaper', () => {
    const entry: ManagedRegistryEntry = {
      uid: UID,
      kind: 'managed',
      persistence: 'persistent',
      id: 'api',
      to: 'api.localhost',
      cwd: '/srv/api',
      command: ['bun', 'run', 'dev'],
      sleepingSinceAt: '2026-09-01T00:00:00.000Z',
      generation: 2,
      createdAt: '2026-09-13T00:00:00.000Z',
    }

    expect(resolvedSiteFromRegistry(entry)).toMatchObject({
      sleepingSinceAt: '2026-09-01T00:00:00.000Z',
      definition: { sleepingSinceAt: '2026-09-01T00:00:00.000Z' },
    })
  })

  it('honors an explicit checkCwdOnIdle opt-in from the registry record', () => {
    const entry: ManagedRegistryEntry = {
      uid: UID,
      kind: 'managed',
      persistence: 'persistent',
      id: 'api',
      to: 'api.localhost',
      cwd: '/srv/api',
      command: ['bun', 'run', 'dev'],
      checkCwdOnIdle: true,
      generation: 1,
      createdAt: '2026-09-13T00:00:00.000Z',
    }

    expect(resolvedSiteFromRegistry(entry)).toMatchObject({ checkCwdOnIdle: true })
  })
})

describe('expandHome', () => {
  it('expands a bare ~ and ~/…', () => {
    expect(expandHome('~', HOME)).toBe(HOME)
    expect(expandHome('~/Code', HOME)).toBe('/home/dev/Code')
  })
  it('leaves absolute and relative paths untouched', () => {
    expect(expandHome('/abs/path', HOME)).toBe('/abs/path')
    expect(expandHome('Code/x', HOME)).toBe('Code/x')
  })
})

describe('siteIdForHost', () => {
  it('keeps registry-safe chars and trims separators', () => {
    expect(siteIdForHost('myapp.localhost')).toBe('myapp.localhost')
    expect(siteIdForHost('My App!.localhost')).toBe('My-App-.localhost')
    expect(siteIdForHost('-weird-.localhost-')).toBe('weird-.localhost')
  })
})

describe('projectNameFromHost', () => {
  const tlds = ['localhost', 'test']
  it('extracts a single-label project name', () => {
    expect(projectNameFromHost('myapp.localhost', tlds)).toBe('myapp')
    expect(projectNameFromHost('pet-store.test', tlds)).toBe('pet-store')
  })
  it('refuses nested subdomains and bare TLDs', () => {
    expect(projectNameFromHost('docs.myapp.localhost', tlds)).toBeNull()
    expect(projectNameFromHost('localhost', tlds)).toBeNull()
  })
  it('refuses non-dev TLDs', () => {
    expect(projectNameFromHost('myapp.com', tlds)).toBeNull()
  })
})

describe('detectProjectPreset', () => {
  it('classifies a Stacks app by its ./buddy launcher', () => {
    const probes = fakeProbes({ files: { '/p/buddy': '#!/usr/bin/env bun' } })
    const preset = detectProjectPreset('/p', probes)
    expect(preset?.command).toBe('./buddy dev')
    expect(preset?.env?.STACKS_PROXY_MANAGED).toBe('1')
    expect(preset?.urlEnv).toEqual(['APP_URL'])
    expect(preset?.routes?.map(r => r.path)).toEqual(['/', '/api', '/docs'])
  })
  it('classifies a Stacks app by a @stacksjs dependency', () => {
    const probes = fakeProbes({
      files: { '/p/package.json': JSON.stringify({ dependencies: { '@stacksjs/cli': '^1' } }) },
    })
    const preset = detectProjectPreset('/p', probes)
    expect(preset?.command).toBe('bun run dev')
    expect(preset?.routes?.length).toBe(3)
  })
  it('classifies a generic project with a dev script', () => {
    const probes = fakeProbes({
      files: { '/p/package.json': JSON.stringify({ scripts: { dev: 'vite' } }) },
    })
    const preset = detectProjectPreset('/p', probes)
    expect(preset?.command).toBe('bun run dev')
    expect(preset?.routes).toEqual([{ path: '/', portEnv: 'PORT', defaultPort: 3000, readyGate: true }])
  })
  it('returns null for a non-project directory', () => {
    expect(detectProjectPreset('/p', fakeProbes())).toBeNull()
    expect(detectProjectPreset('/p', fakeProbes({ files: { '/p/package.json': '{"name":"x"}' } }))).toBeNull()
  })

  it('honors a rpx.site.json manifest over auto-detection', () => {
    const probes = fakeProbes({
      files: {
        '/p/buddy': '', // would otherwise be detected as Stacks
        '/p/rpx.site.json': JSON.stringify({
          command: 'pnpm dev',
          env: { FOO: 'bar' },
          routes: [{ path: '/', portEnv: 'PORT', defaultPort: 5173 }],
        }),
      },
    })
    const preset = detectProjectPreset('/p', probes)
    expect(preset?.command).toBe('pnpm dev')
    expect(preset?.env).toEqual({ FOO: 'bar' })
    expect(preset?.routes).toEqual([{ path: '/', portEnv: 'PORT', defaultPort: 5173 }])
  })

  it('honors a "rpx" key in package.json and makes a non-project bootable', () => {
    const probes = fakeProbes({
      files: {
        '/p/package.json': JSON.stringify({ name: 'x', rpx: { command: 'make serve', selfRegisters: true } }),
      },
    })
    const preset = detectProjectPreset('/p', probes)
    expect(preset?.command).toBe('make serve')
    expect(preset?.selfRegisters).toBe(true)
    expect(preset?.routes).toBeUndefined()
  })

  it('defaults manifest routes to a single / backend when omitted', () => {
    const probes = fakeProbes({ files: { '/p/rpx.site.json': JSON.stringify({ command: 'bun start' }) } })
    expect(detectProjectPreset('/p', probes)?.routes).toEqual([{ path: '/', portEnv: 'PORT', defaultPort: 3000, readyGate: true }])
  })
})

describe('createSiteResolver — discovery', () => {
  const baseConfig: OnDemandSitesConfig = { enabled: true, roots: ['~/Code'], tlds: ['localhost', 'test'] }

  it('discovers a Stacks app under ~/Code by host convention', () => {
    const probes = fakeProbes({
      dirs: ['/home/dev/Code/myapp'],
      files: { '/home/dev/Code/myapp/buddy': '#!/usr/bin/env bun' },
    })
    const resolver = createSiteResolver(baseConfig, { ...probes, homeDir: HOME })
    const site = resolver.resolve('myapp.localhost')
    expect(site).not.toBeNull()
    expect(site!.dir).toBe('/home/dev/Code/myapp')
    expect(site!.command).toBe('./buddy dev')
    expect(site!.source).toBe('discovered')
    expect(site!.env.APP_URL).toBe('https://myapp.localhost')
    expect(site!.env.STACKS_PROXY_MANAGED).toBe('1')
    expect(site!.routes.map(r => r.path)).toEqual(['/', '/api', '/docs'])
    expect(site!.id).toBe('myapp.localhost')
  })

  it('strips the port from the request host', () => {
    const probes = fakeProbes({
      dirs: ['/home/dev/Code/myapp'],
      files: { '/home/dev/Code/myapp/package.json': JSON.stringify({ scripts: { dev: 'vite' } }) },
    })
    const resolver = createSiteResolver(baseConfig, { ...probes, homeDir: HOME })
    expect(resolver.resolve('myapp.localhost:443')?.host).toBe('myapp.localhost')
  })

  it('returns null when the directory does not exist', () => {
    const resolver = createSiteResolver(baseConfig, { ...fakeProbes(), homeDir: HOME })
    expect(resolver.resolve('ghost.localhost')).toBeNull()
  })

  it('returns null when the directory exists but is not a dev project', () => {
    const probes = fakeProbes({ dirs: ['/home/dev/Code/plain'] })
    const resolver = createSiteResolver(baseConfig, { ...probes, homeDir: HOME })
    expect(resolver.resolve('plain.localhost')).toBeNull()
  })

  it('does not discover nested subdomains', () => {
    const probes = fakeProbes({
      dirs: ['/home/dev/Code/myapp'],
      files: { '/home/dev/Code/myapp/buddy': '' },
    })
    const resolver = createSiteResolver(baseConfig, { ...probes, homeDir: HOME })
    expect(resolver.resolve('docs.myapp.localhost')).toBeNull()
  })

  it.each([undefined, 0, 20 * 60_000])('defaults discovered sites to fifteen minutes while retaining a configured timeout (%s)', (idleTimeoutMs) => {
    const probes = fakeProbes({
      dirs: ['/home/dev/Code/myapp'],
      files: { '/home/dev/Code/myapp/buddy': '' },
    })
    const resolver = createSiteResolver({ ...baseConfig, idleTimeoutMs }, { ...probes, homeDir: HOME })
    expect(resolver.resolve('myapp.localhost')?.idleTimeoutMs).toBe(idleTimeoutMs ?? 900_000)
  })

  it('applies the configured discovery idle timeout', () => {
    const probes = fakeProbes({
      dirs: ['/home/dev/Code/myapp'],
      files: { '/home/dev/Code/myapp/buddy': '' },
    })
    const resolver = createSiteResolver({ ...baseConfig, idleTimeoutMs: 12345 }, { ...probes, homeDir: HOME })
    expect(resolver.resolve('myapp.localhost')?.idleTimeoutMs).toBe(12345)
  })
})

describe('createSiteResolver — explicit sites', () => {
  it.each([undefined, 0, 20 * 60_000])('defaults explicit sites to fifteen minutes while retaining an override (%s)', (idleTimeoutMs) => {
    const resolver = createSiteResolver({
      enabled: true,
      sites: [{ id: 'app', to: 'app.localhost', cwd: '/srv/app', command: 'bun dev', selfRegisters: true, idleTimeoutMs }],
    }, { ...fakeProbes(), homeDir: HOME })

    expect(resolver.resolve('app.localhost')?.idleTimeoutMs).toBe(idleTimeoutMs ?? 900_000)
    expect(resolver.resolveId?.('app')?.idleTimeoutMs).toBe(idleTimeoutMs ?? 900_000)
  })

  it('does not synthesize config-owned uid identity or a managed definition', () => {
    const resolver = createSiteResolver({
      enabled: true,
      sites: [{ id: 'api', to: 'api.localhost', dir: '/srv/api', command: 'bun run start', selfRegisters: true }],
    }, { ...fakeProbes(), homeDir: HOME })

    const site = resolver.resolve('api.localhost')!
    expect(site.id).toBe('api')
    expect('uid' in site).toBe(false)
    expect('definition' in site).toBe(false)
    expect('publicEntry' in site).toBe(false)
  })

  it('matches an exact explicit host before discovery', () => {
    const config: OnDemandSitesConfig = {
      enabled: true,
      sites: [{ to: 'api.localhost', dir: '/srv/api', command: 'bun run start', selfRegisters: true }],
    }
    const resolver = createSiteResolver(config, { ...fakeProbes(), homeDir: HOME })
    const site = resolver.resolve('api.localhost')
    expect(site).not.toBeNull()
    expect(site!.dir).toBe('/srv/api')
    expect(site!.command).toBe('bun run start')
    expect(site!.selfRegisters).toBe(true)
    expect(site!.routes).toEqual([])
    expect(site!.source).toBe('config')
  })

  it('matches a wildcard explicit host', () => {
    const config: OnDemandSitesConfig = {
      enabled: true,
      sites: [{ to: '*.preview.localhost', dir: '~/previews', command: 'bun run dev', routes: [{ path: '/', portEnv: 'PORT' }] }],
    }
    const resolver = createSiteResolver(config, { ...fakeProbes(), homeDir: HOME })
    const site = resolver.resolve('feature-x.preview.localhost')
    expect(site).not.toBeNull()
    expect(site!.host).toBe('feature-x.preview.localhost')
    expect(site!.dir).toBe('/home/dev/previews')
    expect(site!.routes).toEqual([{ path: '/', portEnv: 'PORT' }])
  })

  it('honors a per-site idle timeout override', () => {
    const config: OnDemandSitesConfig = {
      enabled: true,
      idleTimeoutMs: 1000,
      sites: [{ to: 'x.localhost', dir: '/x', command: 'c', selfRegisters: true, idleTimeoutMs: 99 }],
    }
    const resolver = createSiteResolver(config, { ...fakeProbes(), homeDir: HOME })
    expect(resolver.resolve('x.localhost')?.idleTimeoutMs).toBe(99)
  })

  it('skips explicit config sites without `to` instead of inferring a host', () => {
    const config: OnDemandSitesConfig = {
      enabled: true,
      sites: [
        { id: 'import-only', dir: '/srv/import-only', command: 'bun run start' },
        { to: 'api.localhost', dir: '/srv/api', command: 'bun run start', selfRegisters: true },
      ],
    }
    const resolver = createSiteResolver(config, { ...fakeProbes(), homeDir: HOME })
    expect(resolver.resolve('import-only.localhost')).toBeNull()
    expect(resolver.resolve('api.localhost')?.host).toBe('api.localhost')
  })

  it('resolves and lists explicit dedicated and hostname sites by id', () => {
    const resolver = createSiteResolver({
      enabled: true,
      roots: [],
      sites: [
        { id: 'dedicated', dir: '/srv/dedicated', command: ['bun', 'dev'], listen: { protocol: 'http', address: '127.0.0.2', port: 8443 } },
        { id: 'worker', to: 'worker.localhost', dir: '/srv/worker', command: ['bun', 'worker'] },
      ],
    }, { ...fakeProbes(), homeDir: HOME, readdir: () => [] })

    expect(resolver.resolveId?.('dedicated')).toMatchObject({ id: 'dedicated', listen: { protocol: 'http', port: 8443 } })
    expect(resolver.resolveId?.('worker')).toMatchObject({ id: 'worker', host: 'worker.localhost' })
    expect(resolver.list?.().map(site => site.id).sort()).toEqual(['dedicated', 'worker'])
  })
})

describe('listDiscoverableSites', () => {
  it('enumerates discovered projects under the roots and explicit sites', () => {
    const probes = fakeProbes({
      dirs: ['/home/dev/Code/myapp', '/home/dev/Code/plain', '/home/dev/Code/site'],
      files: {
        '/home/dev/Code/myapp/buddy': '',
        '/home/dev/Code/site/package.json': JSON.stringify({ scripts: { dev: 'vite' } }),
        // 'plain' has neither → not a project, excluded.
      },
    })
    const config: OnDemandSitesConfig = {
      enabled: true,
      roots: ['~/Code'],
      tlds: ['localhost'],
      sites: [{ to: 'explicit.localhost', dir: '/srv/x', command: 'bun run start', selfRegisters: true }],
    }
    const sites = listDiscoverableSites(config, {
      ...probes,
      homeDir: HOME,
      readdir: dir => (dir === '/home/dev/Code' ? ['myapp', 'plain', 'site'] : []),
    })
    const hosts = sites.map(s => s.host).sort()
    expect(hosts).toEqual(['explicit.localhost', 'myapp.localhost', 'site.localhost'])
    expect(sites.find(s => s.host === 'myapp.localhost')?.command).toBe('./buddy dev')
    expect(sites.find(s => s.host === 'explicit.localhost')?.source).toBe('config')
  })

  it('skips wildcard explicit sites (cannot enumerate)', () => {
    const config: OnDemandSitesConfig = {
      enabled: true,
      roots: ['~/none'],
      sites: [{ to: '*.preview.localhost', dir: '~/p', command: 'c', selfRegisters: true }],
    }
    const sites = listDiscoverableSites(config, { ...fakeProbes(), homeDir: HOME, readdir: () => [] })
    expect(sites).toEqual([])
  })

  it('skips explicit config sites without `to` when enumerating discoverable hosts', () => {
    const config: OnDemandSitesConfig = {
      enabled: true,
      roots: ['~/none'],
      sites: [
        { id: 'import-only', dir: '/srv/import-only', command: 'bun run start' },
        { to: 'explicit.localhost', dir: '/srv/x', command: 'bun run start', selfRegisters: true },
      ],
    }
    const sites = listDiscoverableSites(config, { ...fakeProbes(), homeDir: HOME, readdir: () => [] })
    expect(sites.map(site => site.host)).toEqual(['explicit.localhost'])
  })
})
