import { afterEach, describe, expect, it } from 'bun:test'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createProjectExecutor } from '../src/project-view-exec'

const roots: string[] = []
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }).catch(() => {}))) })
async function fixture(cliSource: string, options: { outputBytes?: number } = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'rpx-project-exec-edge-')))
  roots.push(root)
  const cli = join(root, 'cli.ts')
  const config = join(root, 'rpx.config.ts')
  await writeFile(cli, cliSource)
  await writeFile(config, 'export default { sites: [{ ref: "web", cwd: ".", command: ["true"] }] }')
  await mkdir(join(root, 'state'))
  const exec = createProjectExecutor({ command: [process.execPath, cli], rpxDir: join(root, 'state'), registryDir: join(root, 'state/registry.d'), ...options })
  return { root, cli, config, exec }
}

describe('fork edge cases: project executor register and child errors', () => {
  it('registers a config ref without requiring stdout details', async () => {
    const f = await fixture("console.log(JSON.stringify({ok:true}));")
    expect(await f.exec.register({ configPath: f.config, ref: 'web', scopeRoot: f.root })).toEqual({ ok: true })
  })

  it('rejects invalid register operations before spawning', async () => {
    const f = await fixture('process.exit(9)')
    expect(await f.exec.register({ configPath: 'relative.ts', ref: 'web', scopeRoot: f.root })).toEqual({ ok: false, reason: 'invalid-request' })
    expect(await f.exec.register({ configPath: f.config, ref: '', scopeRoot: f.root })).toEqual({ ok: false, reason: 'invalid-request' })
    expect(await f.exec.register({ configPath: f.config, ref: 'web', scopeRoot: 'relative' })).toEqual({ ok: false, reason: 'invalid-request' })
  })

  it('maps register subprocess failure and oversized stderr', async () => {
    const failing = await fixture("console.log(JSON.stringify({message:'outside-project'}));process.exit(1);")
    expect(await failing.exec.register({ configPath: failing.config, ref: 'web', scopeRoot: failing.root })).toEqual({ ok: false, reason: 'outside-project' })
    const noisy = await fixture("process.stderr.write('x'.repeat(500));", { outputBytes: 64 })
    expect(await noisy.exec.register({ configPath: noisy.config, ref: 'web', scopeRoot: noisy.root })).toEqual({ ok: false, reason: 'invalid-output' })
  })

  it('reports unavailable when the child process cannot be spawned', async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'rpx-project-exec-edge-')))
    roots.push(root)
    await writeFile(join(root, 'rpx.config.ts'), 'export default { sites: [] }')
    const exec = createProjectExecutor({ command: ['/definitely/not/a/real/binary'], rpxDir: root, registryDir: join(root, 'registry') })
    expect(await exec.run({ action: 'start', scopeRoot: root, configPath: join(root, 'rpx.config.ts'), ref: 'web' })).toEqual({ ok: false, reason: 'unavailable' })
  })

  it('accepts configs without a default export object wrapper', async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'rpx-project-exec-edge-')))
    roots.push(root)
    const config = join(root, 'rpx.config.ts')
    await writeFile(config, 'export const sites = [{ ref: "web", cwd: ".", command: ["true"] }]\nexport default { sites }\n')
    const exec = createProjectExecutor({ command: [process.execPath, join(root, 'cli.ts')], rpxDir: root, registryDir: join(root, 'registry') })
    const report = await exec.loadConfig(config)
    expect(report.sites.map(site => site.ref)).toEqual(['web'])
  })
})
