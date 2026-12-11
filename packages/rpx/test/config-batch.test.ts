import { describe, expect, it } from 'bun:test'
import { planConfigBatch, validateConfigBatchSelectorAssumptions } from '../src/config-batch'
import { parseDependencySelector } from '../src/dependency-selectors'
import type { NormalizedConfigManagedSite, NormalizedManagedServiceInput } from '../src/managed-site'
import type { PersistentServiceRecord, ServiceUid } from '../src/service-identity'

const apiUid = 'a'.repeat(32)
const webUid = 'b'.repeat(32)
const cacheUid = 'c'.repeat(32)

function input(overrides: Partial<NormalizedManagedServiceInput> = {}): NormalizedManagedServiceInput {
  return {
    id: 'site',
    to: 'site.localhost',
    cwd: '/workspace/site',
    command: ['bun', 'dev'],
    idleTimeoutMs: 30_000,
    ...overrides,
  }
}

function site(index: number, overrides: {
  ref?: string
  dependsOn?: string[]
  input?: Partial<NormalizedManagedServiceInput>
} = {}): NormalizedConfigManagedSite {
  return {
    index,
    ref: overrides.ref,
    dependsOn: overrides.dependsOn ?? [],
    input: input({
      id: overrides.input?.id ?? 'site-' + index,
      to: overrides.input?.to ?? 'site-' + index + '.localhost',
      cwd: overrides.input?.cwd ?? '/workspace/site-' + index,
      ...overrides.input,
    }),
  }
}

function record(overrides: Partial<PersistentServiceRecord> = {}): PersistentServiceRecord {
  return {
    uid: cacheUid,
    kind: 'managed',
    persistence: 'persistent',
    id: 'cache',
    to: 'cache.localhost',
    cwd: '/workspace/cache',
    command: ['bun', 'dev'],
    idleTimeoutMs: 30_000,
    generation: 1,
    createdAt: '2026-09-18T00:00:00.000Z',
    ...overrides,
  }
}

function options(uids: ServiceUid[] = [apiUid, webUid]) {
  return {
    verb: 'start' as const,
    force: false,
    configDir: '/workspace',
    generateUid: () => {
      const uid = uids.shift()
      if (!uid)
        throw new Error('test uid exhausted')
      return uid
    },
  }
}

describe('config batch planning', () => {
  it('resolves local refs and external selectors into aliased uid edges', async () => {
    const plan = await planConfigBatch([
      site(0, { ref: 'api', input: { id: 'project-api', to: 'api.localhost' } }),
      site(1, { ref: 'web', dependsOn: ['ref:api', 'cache=host:cache.localhost'], input: { id: 'project-web', to: 'web.localhost' } }),
    ], [record()], options())

    const web = plan.persistentRecords.find(item => item.id === 'project-web')
    expect(web?.dependsOn).toEqual([
      { uid: apiUid, alias: 'api' },
      { uid: cacheUid, alias: 'cache' },
    ])
    expect(plan.startOrder).toEqual([0, 1])
    expect(web).not.toHaveProperty('ref')
  })

  it('allows ref parsing only when the config planner opts in', () => {
    expect(() => parseDependencySelector('ref:api')).toThrow(/unknown/i)
    expect(parseDependencySelector('ref:api', { allowConfigRef: true })).toEqual({ kind: 'ref', value: 'api' })
  })

  it.each([
    ['duplicate', [site(0, { ref: 'api' }), site(1, { ref: 'api' })], /duplicate/i],
    ['invalid', [site(0, { ref: 'bad ref' })], /invalid/i],
    ['missing', [site(0, { dependsOn: ['ref:missing'] })], /ref/i],
    ['alias collision', [site(0, { ref: 'api' }), site(1, { dependsOn: ['ref:api', 'api=id:external'] })], /alias/i],
  ])('rejects %s local ref declarations', async (_name, sites, error) => {
    await expect(planConfigBatch(sites, [], options())).rejects.toThrow(error)
  })

  it('accepts an explicit alias on a local ref', async () => {
    const plan = await planConfigBatch([
      site(0, { ref: 'api', input: { id: 'project-api', to: 'api.localhost' } }),
      site(1, { ref: 'web', dependsOn: ['ibn=ref:api'], input: { id: 'project-web', to: 'web.localhost' } }),
    ], [record()], options())

    const web = plan.persistentRecords.find(item => item.id === 'project-web')
    expect(web?.dependsOn).toEqual([{ uid: apiUid, alias: 'ibn' }])
  })

  it('resolves an ordinary selector to a same-batch site', async () => {
    const plan = await planConfigBatch([
      site(0, { input: { id: 'project-api' } }),
      site(1, { dependsOn: ['api=id:project-api'] }),
    ], [], options())

    expect(plan.persistentRecords.find(item => item.id === 'site-1')?.dependsOn).toEqual([{ uid: apiUid, alias: 'api' }])
  })

  it('rejects a changed ordinary selector result before the batch is committed', async () => {
    const plan = await planConfigBatch([
      site(0, { input: { id: 'project-api', cwd: '/workspace/api' } }),
      site(1, { dependsOn: ['api=cwd:/workspace/api'] }),
    ], [], options())
    const concurrent = record({ uid: cacheUid, id: 'cache', cwd: '/workspace/api' })

    expect(() => validateConfigBatchSelectorAssumptions([...plan.persistentRecords, concurrent], plan.selectorAssumptions))
      .toThrow(/changed before commit|multiple/i)
  })

  it('supports forward refs and rejects local dependency cycles', async () => {
    const forward = await planConfigBatch([
      site(0, { ref: 'web', dependsOn: ['ref:api'] }),
      site(1, { ref: 'api' }),
    ], [], options())
    expect(forward.startOrder).toEqual([1, 0])

    await expect(planConfigBatch([
      site(0, { ref: 'api', dependsOn: ['ref:web'] }),
      site(1, { ref: 'web', dependsOn: ['ref:api'] }),
    ], [], options())).rejects.toThrow(/cycle/i)
  })

  it('keeps allowed dangling selectors but rejects unresolved uid and port selectors', async () => {
    const dangling = await planConfigBatch([
      site(0, { dependsOn: ['future=id:not-yet', 'host=host:future.localhost', 'worker=cwd:./future#worker'] }),
    ], [], options())
    expect(dangling.persistentRecords[0]?.dependsOnSelector).toEqual([
      { alias: 'future', selector: 'id:not-yet' },
      { alias: 'host', selector: 'host:future.localhost' },
      { alias: 'worker', selector: 'cwd:/workspace/future#worker' },
    ])

    await expect(planConfigBatch([site(0, { dependsOn: ['d'.repeat(32)] })], [], options())).rejects.toThrow(/resolve/i)
    await expect(planConfigBatch([site(0, { dependsOn: ['port:9999'] })], [], options())).rejects.toThrow(/resolve/i)
  })

  it('permits only independent identity-free start sites', async () => {
    const ephemeral = input({ id: undefined, to: undefined, cwd: '/workspace/ephemeral', listen: { protocol: 'https', address: '127.0.0.1', port: 'auto' } })
    const allowed = await planConfigBatch([site(0, { input: ephemeral })], [], options())
    expect(allowed.items[0]).toMatchObject({ persistent: false })
    expect(allowed.items[0]?.uid).toBeUndefined()
    expect(allowed.persistentRecords).toEqual([])

    await expect(planConfigBatch([site(0, { input: ephemeral, dependsOn: ['id:external'] })], [], options())).rejects.toThrow(/identity/i)
    await expect(planConfigBatch([site(0, { ref: 'api', input: ephemeral }), site(1, { dependsOn: ['ref:api'] })], [], options())).rejects.toThrow(/persistent/i)
    await expect(planConfigBatch([site(0, { input: ephemeral })], [], { ...options(), verb: 'register' })).rejects.toThrow(/identity/i)
  })
})
