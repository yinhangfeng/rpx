import { describe, expect, it } from 'bun:test'
import { expandConfigRefs, planConfigBatch, validateConfigBatchSelectorAssumptions } from '../src/config-batch'
import type { NormalizedConfigManagedSite, NormalizedManagedServiceInput } from '../src/managed-site'
import type { PersistentServiceRecord, ServiceUid } from '../src/service-identity'

const apiUid = 'a'.repeat(32)
const webUid = 'b'.repeat(32)
const cacheUid = 'c'.repeat(32)

function input(overrides: Partial<NormalizedManagedServiceInput> = {}): NormalizedManagedServiceInput {
  return { id: 'site', to: 'site.localhost', cwd: '/workspace/site', command: ['bun', 'dev'], idleTimeoutMs: 30_000, ...overrides }
}
function site(index: number, overrides: { ref?: string, dependsOn?: string[], input?: Partial<NormalizedManagedServiceInput> } = {}): NormalizedConfigManagedSite {
  return {
    index,
    ref: overrides.ref,
    dependsOn: overrides.dependsOn ?? [],
    input: input({ id: overrides.input?.id ?? `site-${index}`, to: overrides.input?.to ?? `site-${index}.localhost`, cwd: overrides.input?.cwd ?? `/workspace/site-${index}`, ...overrides.input }),
  }
}
function record(overrides: Partial<PersistentServiceRecord> = {}): PersistentServiceRecord {
  return { uid: cacheUid, kind: 'managed', persistence: 'persistent', id: 'cache', to: 'cache.localhost', cwd: '/workspace/cache', command: ['bun', 'dev'], idleTimeoutMs: 30_000, generation: 1, createdAt: '2026-09-18T00:00:00.000Z', ...overrides }
}
function options(uids: ServiceUid[] = [apiUid, webUid], overrides: Partial<Parameters<typeof planConfigBatch>[2]> = {}) {
  return { verb: 'start' as const, force: false, configDir: '/workspace', generateUid: () => { const uid = uids.shift(); if (!uid) throw new Error('uid exhausted'); return uid }, ...overrides }
}

describe('fork edge cases: config batch planning validations', () => {
  it('rejects empty configs, existing conflicts, duplicate generated uids and duplicate target uids', async () => {
    await expect(planConfigBatch([], [], options())).rejects.toThrow(/no service items/)
    await expect(planConfigBatch([site(0, { input: { id: 'cache', to: 'cache.localhost', cwd: '/workspace/cache' } })], [record()], options())).rejects.toThrow(/conflict on existing definition/)
    await expect(planConfigBatch([site(0)], [record()], options([cacheUid]))).rejects.toThrow(/duplicate uid/)
    await expect(planConfigBatch([
      site(0, { input: { id: 'cache', to: 'cache.localhost', cwd: '/workspace/cache' } }),
      site(1, { input: { id: 'cache', to: 'cache.localhost', cwd: '/workspace/cache' } }),
    ], [record()], options([], { force: true }))).rejects.toThrow(/multiple sites to uid/)
  })

  it('rejects conflicting listener claims and self/duplicate dependency edges', async () => {
    const listen = { protocol: 'http' as const, address: '127.0.0.1', port: 9443, resolvedAddress: '127.0.0.1', resolvedPort: 9443 }
    await expect(planConfigBatch([
      site(0, { input: { id: 'a', to: undefined, listen } }),
      site(1, { input: { id: 'b', to: undefined, listen } }),
    ], [], options())).rejects.toThrow(/conflict on listener:http:127\.0\.0\.1:9443/)
    await expect(planConfigBatch([site(0, { ref: 'web', dependsOn: ['ref:web'] })], [], options())).rejects.toThrow(/invalid self dependency/)
    const plan = await planConfigBatch([
      site(0, { ref: 'api' }),
      site(1, { ref: 'web', dependsOn: ['ref:api', 'alias2=ref:api'] }),
    ], [], options())
    expect(plan.persistentRecords.find((item: any) => item.ref === undefined && item.id === 'site-1')?.dependsOn).toEqual([{ uid: apiUid, alias: 'api' }])
  })

  it('rejects selectors that resolve to identity-free config sites', async () => {
    const ephemeral = { index: 1, dependsOn: [], input: { cwd: '/workspace/ephemeral', command: ['true'], idleTimeoutMs: 30_000 } as NormalizedManagedServiceInput }
    await expect(planConfigBatch([
      site(0, { ref: 'web', dependsOn: ['cwd:/workspace/ephemeral'] }),
      ephemeral,
    ], [], options())).rejects.toThrow(/must target a persistent config site/)
  })

  it('detects selector assumptions that changed before commit', () => {
    expect(() => validateConfigBatchSelectorAssumptions([record()], [{ ownerUid: webUid, selector: 'id:cache', expectedUid: apiUid }])).toThrow(/changed before commit/)
    expect(() => validateConfigBatchSelectorAssumptions([], [{ ownerUid: webUid, selector: 'id:missing', expectedUid: undefined }])).not.toThrow()
  })
})

describe('fork edge cases: config import expansion', () => {
  it('reports missing and unreadable config files distinctly', async () => {
    await expect(expandConfigRefs([], { configPath: '/x/rpx.config.ts', realpath: async () => { throw Object.assign(new Error('missing'), { code: 'ENOENT' }) } })).rejects.toThrow(/config dependency file not found/)
    await expect(expandConfigRefs([], { configPath: '/x/rpx.config.ts', realpath: async () => { throw Object.assign(new Error('denied'), { code: 'EACCES' }) } })).rejects.toThrow(/denied/)
  })

  it('deduplicates repeated imports of the same file site', async () => {
    const expanded = await expandConfigRefs([
      site(0, { ref: 'web', dependsOn: ['config:../peer/rpx.config.ts#dev'] }),
      site(1, { ref: 'api', dependsOn: ['config:../peer/rpx.config.ts#dev'] }),
    ], {
      configPath: '/repo/web/rpx.config.ts',
      realpath: async path => path,
      loadFile: async () => [site(0, { ref: 'dev' })],
    })
    expect(expanded.map(item => item.ref)).toEqual(['dev', 'web', 'api'])
  })
})
