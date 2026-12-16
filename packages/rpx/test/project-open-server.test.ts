import type { ConfigDefinitionReport, ConfigResolveReport, ResolvedConfigSite } from '../src/config-resolve'
import type { ProjectCommandOutcome } from '../src/project-view-types'
import type { ProjectRegisterOperation } from '../src/project-view-exec'
import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createProjectOpenHandler, normalizeOpenTarget, PROJECT_OPEN_PATH } from '../src/project-open-server'

let configPath: string
let workDir: string

beforeAll(async () => {
  workDir = await mkdtemp(join(tmpdir(), 'rpx-open-'))
  configPath = join(workDir, 'rpx.config.ts')
  await writeFile(configPath, 'export default { sites: [] }\n', 'utf8')
})

afterAll(async () => {
  await rm(workDir, { recursive: true, force: true })
})

function site(overrides: Partial<ResolvedConfigSite> = {}): ResolvedConfigSite {
  return {
    index: 0, ref: 'web', id: 'web', to: 'web.test', cwd: workDir, cwdKey: null,
    persistence: 'persistent', dependsOn: [], uid: null, registered: false, ...overrides,
  }
}

function executor(options: {
  sites: () => ResolvedConfigSite[]
  register?: (operation: ProjectRegisterOperation) => ProjectCommandOutcome | Promise<ProjectCommandOutcome>
  publicUrl?: string
}): { executor: Parameters<typeof createProjectOpenHandler>[0]['executor'], registrations: ProjectRegisterOperation[], loads: () => number } {
  const registrations: ProjectRegisterOperation[] = []
  let loads = 0
  const stub = {
    async loadConfig(): Promise<ConfigDefinitionReport> {
      loads++
      return { schemaVersion: 1, configPath, sites: options.sites().map(item => ({
        index: item.index, ref: item.ref ?? undefined, id: item.id ?? undefined,
        to: item.to ?? undefined, cwd: item.cwd, cwdKey: item.cwdKey, dependsOn: item.dependsOn,
      })) }
    },
    async resolveConfig(config: ConfigDefinitionReport): Promise<ConfigResolveReport> {
      expect(config.configPath).toBe(configPath)
      return { schemaVersion: 1, configPath, sites: options.sites() }
    },
    async run(): Promise<ProjectCommandOutcome> {
      throw new Error('the open entry must never run a start action')
    },
    async register(operation: ProjectRegisterOperation): Promise<ProjectCommandOutcome> {
      registrations.push(operation)
      return options.register ? await options.register(operation) : { ok: true }
    },
  }
  return { executor: stub, registrations, loads: () => loads }
}

function registeredSite(overrides: Partial<ResolvedConfigSite> = {}): ResolvedConfigSite {
  return site({ uid: 'a'.repeat(32), registered: true, ...overrides })
}

function handlerFor(options: Parameters<typeof executor>[0] & { localUrl?: string }) {
  const stub = executor(options)
  const handler = createProjectOpenHandler({
    executor: stub.executor,
    registryDir: join(workDir, 'registry'),
    publicUrlFor: async () => options.publicUrl,
    localUrlFor: async () => options.localUrl,
  })
  return { handler, ...stub }
}

function open(query: string, init?: RequestInit, host = '127.0.0.1:7777'): Request {
  return new Request(`https://${host}${PROJECT_OPEN_PATH}?${query}`, init)
}

function query(target?: string): string {
  const params = new URLSearchParams({ path: configPath, ref: 'web' })
  if (target !== undefined) params.set('target', target)
  return params.toString()
}

describe('normalizeOpenTarget', () => {
  it('keeps a site-relative path with its query and fragment', () => {
    expect(normalizeOpenTarget('/orders?status=open#row-2')).toBe('/orders?status=open#row-2')
  })

  it('treats a missing or empty target as the site root', () => {
    expect(normalizeOpenTarget(null)).toBeUndefined()
    expect(normalizeOpenTarget('')).toBeUndefined()
  })

  it('refuses anything that would leave the opened site', () => {
    expect(normalizeOpenTarget('//evil.test/path')).toBeNull()
    expect(normalizeOpenTarget('https://evil.test')).toBeNull()
    expect(normalizeOpenTarget('/\\evil.test')).toBeNull()
    expect(normalizeOpenTarget('orders')).toBeNull()
  })

  it('refuses control characters that would split the Location header', () => {
    expect(normalizeOpenTarget('/a\r\nset-cookie: x=1')).toBeNull()
    expect(normalizeOpenTarget('/a\u0000')).toBeNull()
  })
})

describe('project open entry', () => {
  it('ignores every other management path', async () => {
    const { handler } = handlerFor({ sites: () => [site()] })
    expect(await handler(new Request('https://127.0.0.1:7777/config?path=%2Ftmp%2Fx'))).toBeNull()
    expect(await handler(new Request('https://127.0.0.1:7777/open/extra'))).toBeNull()
  })

  it('accepts only GET', async () => {
    const { handler } = handlerFor({ sites: () => [site()] })
    const response = await handler(open(query(), { method: 'POST' }))
    expect(response?.status).toBe(405)
    expect(response?.headers.get('allow')).toBe('GET')
  })

  it('rejects unknown or repeated query parameters', async () => {
    const { handler } = handlerFor({ sites: () => [site()] })
    expect((await handler(open(`${query()}&embed=1`)))?.status).toBe(400)
    expect((await handler(open(`${query()}&ref=web`)))?.status).toBe(400)
  })

  it('requires both a config path and a ref', async () => {
    const { handler } = handlerFor({ sites: () => [site()] })
    expect((await handler(open('ref=web')))?.status).toBe(400)
    expect((await handler(open(`path=${encodeURIComponent(configPath)}`)))?.status).toBe(400)
  })

  it('keeps a loopback console on the loopback listener', async () => {
    const { handler } = handlerFor({ sites: () => [registeredSite()], publicUrl: 'https://10.0.0.2:8200', localUrl: 'http://localhost:8200' })
    const response = await handler(open(query('/orders'), undefined, 'localhost:7777'))
    expect(response?.status).toBe(302)
    expect(response?.headers.get('location')).toBe('http://localhost:8200/orders')
  })

  it('keeps a LAN console on the published listener', async () => {
    const { handler } = handlerFor({ sites: () => [registeredSite()], publicUrl: 'https://10.0.0.2:8200', localUrl: 'http://localhost:8200' })
    const response = await handler(open(query('/orders'), undefined, '10.0.0.2:7777'))
    expect(response?.status).toBe(302)
    // From another device `localhost` would name that device, not this machine.
    expect(response?.headers.get('location')).toBe('https://10.0.0.2:8200/orders')
  })

  it('lets the page state its own origin, because a proxy may rewrite Host', async () => {
    const { handler } = handlerFor({ sites: () => [registeredSite()], publicUrl: 'https://10.0.0.2:8200', localUrl: 'http://localhost:8200' })
    // A loopback page behind a proxy whose Host is the LAN address.
    const local = await handler(open(`${query()}&local=1`, undefined, '10.0.0.2:7777'))
    expect(local?.headers.get('location')).toBe('http://localhost:8200/')
    // A remote page behind a proxy that rewrote Host to loopback.
    const remote = await handler(open(`${query()}&local=0`, undefined, 'localhost:7777'))
    expect(remote?.headers.get('location')).toBe('https://10.0.0.2:8200/')
  })

  it('rejects a local flag that is not 0 or 1', async () => {
    const { handler } = handlerFor({ sites: () => [registeredSite()], publicUrl: 'https://10.0.0.2:8200' })
    expect((await handler(open(`${query()}&local=2`)))?.status).toBe(400)
  })

  it('falls back to the published listener when no loopback alias exists', async () => {
    const { handler } = handlerFor({ sites: () => [registeredSite()], publicUrl: 'https://10.0.0.2:8200' })
    const response = await handler(open(query(), undefined, 'localhost:7777'))
    expect(response?.headers.get('location')).toBe('https://10.0.0.2:8200/')
  })

  it('refuses an absolute redirect target instead of becoming an open redirector', async () => {
    const { handler } = handlerFor({ sites: () => [site()] })
    const response = await handler(open(query('https://evil.test/')))
    expect(response?.status).toBe(400)
    expect(response?.headers.get('location')).toBeNull()
  })

  it('reports the refs the configuration actually offers', async () => {
    const { handler, registrations } = handlerFor({ sites: () => [site({ ref: 'api' }), site({ index: 1, ref: 'web', to: 'web.test' })] })
    const response = await handler(open(new URLSearchParams({ path: configPath, ref: 'missing' }).toString()))
    expect(response?.status).toBe(404)
    expect(await response?.json()).toMatchObject({ reason: 'unknown-service', available: ['api', 'web'] })
    // An unknown ref must not register anything.
    expect(registrations).toHaveLength(0)
  })

  it('redirects a registered site to its public URL with the requested target', async () => {
    const { handler, registrations } = handlerFor({
      sites: () => [site({ uid: 'a'.repeat(32), registered: true })],
      publicUrl: 'https://web.test',
    })
    const response = await handler(open(query('/orders?status=open#row-2')))
    expect(response?.status).toBe(302)
    expect(response?.headers.get('location')).toBe('https://web.test/orders?status=open#row-2')
    expect(response?.headers.get('cache-control')).toBe('no-store')
    expect(response?.headers.get('referrer-policy')).toBe('no-referrer')
    expect(registrations).toHaveLength(0)
  })

  it('falls back to the site root when no target is given', async () => {
    const { handler } = handlerFor({
      sites: () => [site({ uid: 'a'.repeat(32), registered: true })],
      publicUrl: 'https://web.test',
    })
    expect((await handler(open(query())))?.headers.get('location')).toBe('https://web.test/')
  })

  it('registers an unregistered site before redirecting, without starting it', async () => {
    let registered = false
    const { handler, registrations, loads } = handlerFor({
      sites: () => [site({ uid: registered ? 'b'.repeat(32) : null, registered })],
      register: () => { registered = true; return { ok: true } },
      publicUrl: 'http://127.0.0.1:8443',
    })
    const response = await handler(open(query('/app')))
    expect(response?.status).toBe(302)
    expect(response?.headers.get('location')).toBe('http://127.0.0.1:8443/app')
    expect(registrations).toEqual([{ configPath, ref: 'web', scopeRoot: workDir }])
    // One resolution to find the site, one to read the uid the registration produced.
    expect(loads()).toBe(2)
  })

  it('refuses a site that cannot be registered at all', async () => {
    const { handler, registrations } = handlerFor({
      sites: () => [site({ persistence: 'ephemeral' })],
      publicUrl: 'https://web.test',
    })
    const response = await handler(open(query()))
    expect(response?.status).toBe(400)
    expect(await response?.json()).toMatchObject({ ok: false, reason: 'invalid-request' })
    expect(registrations).toHaveLength(0)
  })

  it('maps a failed registration to its status instead of redirecting', async () => {
    const { handler } = handlerFor({
      sites: () => [site()],
      register: () => ({ ok: false, reason: 'timeout' }),
      publicUrl: 'https://web.test',
    })
    const response = await handler(open(query()))
    expect(response?.status).toBe(504)
    expect(await response?.json()).toMatchObject({ ok: false, reason: 'timeout' })
  })

  it('refuses to redirect a service that has no public URL yet', async () => {
    const { handler } = handlerFor({ sites: () => [site({ uid: 'a'.repeat(32), registered: true })], publicUrl: undefined })
    const response = await handler(open(query()))
    expect(response?.status).toBe(502)
    expect(await response?.json()).toMatchObject({ ok: false, reason: 'failed' })
  })

  it('rejects a config path that is not an absolute existing file', async () => {
    const { handler } = handlerFor({ sites: () => [site()] })
    const response = await handler(open('path=relative%2Frpx.config.ts&ref=web'))
    expect(response?.status).toBe(400)
  })
})
