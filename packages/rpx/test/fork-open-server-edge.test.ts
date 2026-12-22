import { afterEach, describe, expect, it } from 'bun:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ConfigDefinitionReport, ConfigResolveReport, ResolvedConfigSite } from '../src/config-resolve'
import type { ProjectExecutor } from '../src/project-view-exec'
import { ProjectExecutionError } from '../src/project-view-exec'
import { createProjectOpenHandler, PROJECT_OPEN_PATH } from '../src/project-open-server'

const dirs: string[] = []
afterEach(async () => { await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true }).catch(() => {}))) })

async function setup() {
  const dir = await mkdtemp(join(tmpdir(), 'rpx-open-edge-'))
  dirs.push(dir)
  const configPath = join(dir, 'rpx.config.ts')
  await writeFile(configPath, 'export default { sites: [] }\n')
  return { dir, configPath }
}
function site(overrides: Partial<ResolvedConfigSite> = {}): ResolvedConfigSite {
  return { index: 0, ref: 'web', id: 'web', to: 'web.test', cwd: '/tmp', cwdKey: null, persistence: 'persistent', dependsOn: [], uid: 'a'.repeat(32), registered: true, ...overrides }
}
function makeExecutor(configPath: string, sites: () => ResolvedConfigSite[], overrides: Partial<ProjectExecutor> = {}): ProjectExecutor {
  return {
    async loadConfig(): Promise<ConfigDefinitionReport> { return { schemaVersion: 1, configPath, sites: sites().map(s => ({ index: s.index, ref: s.ref ?? undefined, id: s.id ?? undefined, to: s.to ?? undefined, cwd: s.cwd, cwdKey: s.cwdKey, dependsOn: s.dependsOn })) } },
    async resolveConfig(): Promise<ConfigResolveReport> { return { schemaVersion: 1, configPath, sites: sites() } },
    async run() { return { ok: true } },
    async register() { return { ok: true } },
    ...overrides,
  }
}
function openRequest(configPath: string, extra = ''): Request {
  return new Request(`https://127.0.0.1:7777${PROJECT_OPEN_PATH}?path=${encodeURIComponent(configPath)}&ref=web${extra}`)
}

describe('fork edge cases: project open server', () => {
  it('returns null for unparseable request urls', async () => {
    const { dir, configPath } = await setup()
    const handler = createProjectOpenHandler({ executor: makeExecutor(configPath, () => [site()]), registryDir: join(dir, 'registry') })
    expect(await handler({ url: '::::', method: 'GET' } as unknown as Request)).toBeNull()
  })

  it('uses the registry-backed default url lookups and reports missing public URL', async () => {
    const { dir, configPath } = await setup()
    const handler = createProjectOpenHandler({ executor: makeExecutor(configPath, () => [site()]), registryDir: join(dir, 'registry') })
    const local = await handler(openRequest(configPath, '&local=1'))
    expect(local?.status).toBe(502)
    const remote = await handler(openRequest(configPath, '&local=0'))
    expect(remote?.status).toBe(502)
  })

  it('handles a site disappearing after registration and missing uid', async () => {
    let resolving = 0
    const { dir, configPath } = await setup()
    const disappeared = createProjectOpenHandler({
      executor: makeExecutor(configPath, () => [site()], {
        resolveConfig: async () => {
          resolving++
          return resolving === 1
            ? { schemaVersion: 1, configPath, sites: [site({ registered: false })] }
            : { schemaVersion: 1, configPath, sites: [] }
        },
      }),
      registryDir: join(dir, 'registry'),
      publicUrlFor: async () => 'https://web.test',
    })
    const missing = await disappeared(openRequest(configPath))
    expect(missing?.status).toBe(404)
    const noUid = createProjectOpenHandler({
      executor: makeExecutor(configPath, () => [site({ uid: null, registered: true })]),
      registryDir: join(dir, 'registry'),
      publicUrlFor: async () => 'https://web.test',
    })
    const noIdentity = await noUid(openRequest(configPath))
    expect(noIdentity?.status).toBe(502)
    expect(await noIdentity?.json()).toMatchObject({ reason: 'failed' })
  })

  it('maps execution errors and unexpected failures from executor setup', async () => {
    const { dir, configPath } = await setup()
    const execution = createProjectOpenHandler({
      executor: makeExecutor(configPath, () => [site()], {
        loadConfig: async () => { throw new ProjectExecutionError('invalid-config') },
      }),
      registryDir: join(dir, 'registry'),
      publicUrlFor: async () => 'https://web.test',
    })
    const invalid = await execution(openRequest(configPath))
    expect(invalid?.status).toBe(400)
    expect(await invalid?.json()).toMatchObject({ reason: 'invalid-config' })
    const unexpected = createProjectOpenHandler({
      executor: makeExecutor(configPath, () => [site()], {
        loadConfig: async () => { throw new Error('unexpected') },
      }),
      registryDir: join(dir, 'registry'),
      publicUrlFor: async () => 'https://web.test',
    })
    const unavailable = await unexpected(openRequest(configPath))
    expect(unavailable?.status).toBe(503)
    expect(await unavailable?.json()).toMatchObject({ reason: 'unavailable' })
  })
})
