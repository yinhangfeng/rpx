import { afterEach, describe, expect, it } from 'bun:test'
import { lstat, mkdir, mkdtemp, realpath, rm, symlink, writeFile, readdir } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'
import { assertProjectCwd, assertScopedDefinitions, assertScopedPlan, canonicalProjectRoot, inProjectRoot } from '../src/project-view-scope'
import type { ConfigBatchPlan } from '../src/config-batch'
import type { PersistentServiceRecord } from '../src/service-identity'

const fixtures: string[] = []
async function fixture() {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'rpx-project-scope-test-'))); fixtures.push(base)
  const root = join(base, 'project'), outside = join(base, 'outside')
  await mkdir(root); await mkdir(outside)
  return { base, root, outside }
}
afterEach(async () => {
  for (const root of fixtures.splice(0)) {
    if (dirname(root) !== await realpath(tmpdir()) || !basename(root).startsWith('rpx-project-scope-test-') || (await lstat(root)).isSymbolicLink()) throw new Error('unsafe fixture cleanup')
    await rm(root, { recursive: true, force: false })
  }
})
function record(cwd: string): PersistentServiceRecord {
  return { uid: 'a'.repeat(32), id: 'web', cwd, cwdKey: 'app-dev', kind: 'managed', persistence: 'persistent', command: ['true'], idleTimeoutMs: 900000, generation: 1, createdAt: '2026-01-01T00:00:00.000Z' }
}

describe('command-level project boundary', () => {
  it('uses path segments, not a misleading string prefix', () => {
    expect(inProjectRoot('/repo/project', '/repo/project/apps/a')).toBe(true)
    expect(inProjectRoot('/repo/project', '/repo/project-other')).toBe(false)
    expect(inProjectRoot('/repo/project', '/repo/outside')).toBe(false)
  })
  it('checks unchanged canonical cwd/root and refuses a symlink escape', async () => {
    const f = await fixture()
    expect(await canonicalProjectRoot(f.root)).toBe(f.root)
    await symlink(f.outside, join(f.root, 'link'))
    await expect(assertProjectCwd(f.root, join(f.root, 'link'))).rejects.toThrow('outside-project')
  })
  it('prevents --force from replacing another project same-id definition', async () => {
    const f = await fixture()
    await expect(assertScopedDefinitions(f.root, [{ id: 'web', cwd: f.root, cwdKey: 'app-dev', command: ['true'], idleTimeoutMs: 900000 }], [record(f.outside)])).rejects.toThrow('outside-project')
  })
  it('checks dependency scope again against the current transaction view', async () => {
    const f = await fixture()
    const dependency = record(f.outside)
    const plan = { items: [{ index: 0, persistent: true, input: { cwd: f.root, command: ['true'], idleTimeoutMs: 900000, dependsOn: [{ uid: dependency.uid }] } }], persistentRecords: [dependency], commitItems: [], selectorAssumptions: [], startOrder: [0] } as ConfigBatchPlan
    expect(() => assertScopedPlan(f.root, plan, [dependency])).toThrow('outside-project')
  })
  it('rejects an outside selected config ref before any isolated registry mutation', async () => {
    const f = await fixture()
    const state = join(f.base, 'state'); await mkdir(state)
    const config = join(f.root, 'rpx.config.ts')
    await writeFile(config, 'export default '+JSON.stringify({ sites: [{ ref: 'outside', id: 'outside', cwd: f.outside, command: ['true'] }] })+';')
    const result = spawnSync(process.execPath, [resolve(import.meta.dir, '../bin/cli.ts'), 'register', '--config', config, '--ref', 'outside', '--scope-root', f.root, '--skip-spawn', '--rpx-dir', state, '--registry-dir', join(state, 'registry.d'), '--json'], { encoding: 'utf8', cwd: f.root, timeout: 10000, shell: false })
    expect(result.status).toBe(1)
    expect(result.stdout).toContain('outside-project')
    expect(await readdir(join(state, 'registry.d')).catch(() => [])).toEqual([])
  })
})
