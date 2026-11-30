import { afterEach, describe, expect, it } from 'bun:test'
import { lstat, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { describeProjectConfig, resolveProjectConfigPath } from '../src/project-view-config'

const fixtures: string[] = []
async function fixture() {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'rpx-project-config-test-'))); fixtures.push(base)
  const root = join(base, 'project'); await mkdir(root)
  const configPath = join(root, 'rpx.config.ts')
  await writeFile(configPath, 'throw new Error("must not import from metadata path");')
  return { base, root, configPath }
}
afterEach(async () => {
  for (const root of fixtures.splice(0)) {
    if (dirname(root) !== await realpath(tmpdir()) || !basename(root).startsWith('rpx-project-config-test-') || (await lstat(root)).isSymbolicLink()) throw new Error('unsafe fixture cleanup')
    await rm(root, { recursive: true, force: false })
  }
})

describe('configuration URL context', () => {
  it('resolves an absolute config path without registration, tickets or executing TS', async () => {
    const f = await fixture()
    expect(await resolveProjectConfigPath(f.configPath)).toEqual({ configPath: f.configPath })
    expect(await describeProjectConfig(f.configPath)).toMatchObject({ root: f.root, configPath: f.configPath, name: 'project', expiresAt: null, frameOrigin: null })
  })
  it('does not interpret encoded filename text twice', async () => {
    const f = await fixture(), path = join(f.root, '配置 + & %23.ts')
    await writeFile(path, 'export default {}')
    expect((await resolveProjectConfigPath(path)).configPath).toBe(path)
  })
  it('rejects missing/relative/control/directory paths', async () => {
    const f = await fixture()
    for (const path of ['rpx.config.ts', '\u0000'+f.configPath, f.root]) await expect(resolveProjectConfigPath(path)).rejects.toThrow()
  })
  it('permits a missing config with a known parent so project registrations can remain visible', async () => {
    const f = await fixture(), missing = join(f.root, 'not-written.config.ts')
    expect(await resolveProjectConfigPath(missing)).toEqual({ configPath: missing })
  })
  it('canonicalizes symlinks rather than treating the raw spelling as an identity', async () => {
    const f = await fixture(), alias = join(f.base, 'config-alias.ts')
    await symlink(f.configPath, alias)
    expect((await resolveProjectConfigPath(alias)).configPath).toBe(f.configPath)
  })
  it('validates an optional explicit root still contains the config', async () => {
    const f = await fixture(), other = join(f.base, 'other'); await mkdir(other)
    expect((await resolveProjectConfigPath(f.configPath, f.root)).root).toBe(f.root)
    await expect(resolveProjectConfigPath(f.configPath, other)).rejects.toThrow('outside-project')
  })
})
