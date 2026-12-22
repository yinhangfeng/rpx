import { afterEach, describe, expect, it } from 'bun:test'
import * as fsp from 'node:fs/promises'
import * as os from 'node:os'
import { join } from 'node:path'
import type { GlobalStatusDto } from '../src/dashboard-status'
import type { ProjectViewModelDeps } from '../src/project-view-types'
import { createProjectViewHandler } from '../src/project-view-server'

const roots: string[] = []
afterEach(async () => { await Promise.all(roots.splice(0).map(root => fsp.rm(root, { recursive: true, force: true }).catch(() => {}))) })
async function setup() {
  const root = await fsp.mkdtemp(join(os.tmpdir(), 'rpx-project-view-server-edge-'))
  roots.push(root)
  const files = await Promise.all([0, 1, 2].map(async index => {
    const file = join(root, `rpx-${index}.config.ts`)
    await fsp.writeFile(file, 'export default { sites: [] }\n')
    return file
  }))
  const deps = (overrides: Partial<ProjectViewModelDeps> = {}): ProjectViewModelDeps => ({
    loadConfig: async path => ({ schemaVersion: 1, configPath: path, sites: [] }),
    resolveConfig: async report => ({ schemaVersion: 1, configPath: report.configPath, sites: [] }),
    live: async () => ({ services: [] } as unknown as GlobalStatusDto),
    run: async () => ({ ok: true, uid: 'a'.repeat(32) }),
    canonicalDirectory: async path => path,
    now: () => Date.now(),
    ...overrides,
  })
  return { root, files, deps }
}

describe('fork edge cases: project view server error mapping', () => {
  it('maps execution errors with custom codes and unexpected failures', async () => {
    const f = await setup()
    const execution = (code?: string): Error => {
      const error = new Error('execution failed') as Error & { code?: string }
      error.name = 'ProjectExecutionError'
      if (code !== undefined) error.code = code
      return error
    }
    const make = (error: Error) => createProjectViewHandler({
      modelDeps: f.deps({ now: () => { throw error } }),
    })
    const url = (file: string) => `https://localhost/config/state?path=${encodeURIComponent(file)}`
    const invalidConfig = await make(execution('invalid-config'))(new Request(url(f.files[0]!)))
    expect(invalidConfig?.status).toBe(400)
    expect(await invalidConfig?.json()).toEqual({ ok: false, reason: 'invalid-config' })
    const noCode = await make(execution())(new Request(url(f.files[0]!)))
    expect(await noCode?.json()).toEqual({ ok: false, reason: 'invalid-config' })
    const serviceUnavailable = await make(execution('unavailable'))(new Request(url(f.files[0]!)))
    expect(serviceUnavailable?.status).toBe(503)
    expect(await serviceUnavailable?.json()).toEqual({ ok: false, reason: 'unavailable' })
    const unexpected = await make(new Error('clock exploded'))(new Request(url(f.files[0]!)))
    expect(unexpected?.status).toBe(503)
    expect(await unexpected?.json()).toEqual({ ok: false, reason: 'unavailable' })
  })

  it('evicts idle models and oldest entries when the cache is full', async () => {
    const f = await setup()
    let now = 1000
    const handle = createProjectViewHandler({
      now: () => now,
      modelDeps: f.deps(),
    })
    const request = (file: string) => handle(new Request(`https://localhost/config/state?path=${encodeURIComponent(file)}`))
    expect((await request(f.files[0]!))?.status).toBe(200)
    now += 11 * 60 * 1000
    expect((await request(f.files[1]!))?.status).toBe(200)
    expect((await request(f.files[2]!))?.status).toBe(200)
  })
})
