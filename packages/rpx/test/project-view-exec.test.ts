import { afterEach, describe, expect, it } from 'bun:test'
import { lstat, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { createProjectExecutor } from '../src/project-view-exec'

const roots: string[] = []
async function fixture(code: string, options: { outputBytes?: number } = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'rpx-project-exec-test-'))); roots.push(root)
  const cli = join(root, 'cli.ts'), config = join(root, 'rpx.config.ts')
  await writeFile(cli, code); await writeFile(config, 'export default {}')
  await mkdir(join(root, 'state'))
  return { root, config, exec: createProjectExecutor({ command: [process.execPath, cli], rpxDir: join(root, 'state'), registryDir: join(root, 'state/registry.d'), ...options }) }
}
/** 配置读取走进程内 import，因此夹具直接写真实 TS 配置。 */
async function configFixture(source: string) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'rpx-project-exec-test-'))); roots.push(root)
  const config = join(root, 'rpx.config.ts')
  await writeFile(config, source); await mkdir(join(root, 'state'))
  const exec = createProjectExecutor({ command: [process.execPath, join(root, 'cli.ts')], rpxDir: join(root, 'state'), registryDir: join(root, 'state/registry.d') })
  return { root, config, exec, write: (next: string) => writeFile(config, next) }
}
afterEach(async () => {
  for (const root of roots.splice(0)) {
    if (dirname(root) !== await realpath(tmpdir()) || !basename(root).startsWith('rpx-project-exec-test-') || (await lstat(root)).isSymbolicLink()) throw new Error('unsafe test cleanup')
    await rm(root, { recursive: true, force: false })
  }
})

describe('bounded project CLI subprocess', () => {
  it('reads the project config in-process, the same way the CLI does', async () => {
    const f = await configFixture('export default { sites: [{ ref: "web", cwd: ".", command: ["true"] }] }')
    const report = await f.exec.loadConfig(f.config)
    expect(report).toMatchObject({ schemaVersion: 1, configPath: f.config })
    expect(report.sites.map(site => site.ref)).toEqual(['web'])
  })
  it('re-reads a changed config instead of serving the module cache', async () => {
    // 刷新按钮必须读得到改动：同进程 import 会缓存，这里用 mtime 查询串绕开。
    const f = await configFixture('export default { sites: [{ ref: "first", cwd: ".", command: ["true"] }] }')
    expect((await f.exec.loadConfig(f.config)).sites.map(site => site.ref)).toEqual(['first'])
    await Bun.sleep(5)
    await f.write('export default { sites: [{ ref: "second", cwd: ".", command: ["true"] }] }')
    expect((await f.exec.loadConfig(f.config)).sites.map(site => site.ref)).toEqual(['second'])
  })
  it('survives a config that calls process.exit and reports it as an invalid config', async () => {
    const f = await configFixture('process.exit(3)\nexport default { sites: [] }')
    await expect(f.exec.loadConfig(f.config)).rejects.toThrow('invalid-config')
    // daemon 仍在运行，后续读取照常工作。
    await f.write('export default { sites: [] }')
    expect((await f.exec.loadConfig(f.config)).sites).toEqual([])
  })
  it('returns the target ref uid, never the first successful dependency row', async () => {
    const f = await fixture("const a=process.argv.slice(2);if(!a.includes('--scope-root')||!a.includes('--rpx-dir')||!a.includes('--registry-dir'))process.exit(2);console.log(JSON.stringify([{ok:true,id:'db [dependency]',uid:'a'.repeat(32)},{ok:true,id:'web',uid:'b'.repeat(32),publicUrl:'https://localhost:8900'}]));")
    expect(await f.exec.run({ action: 'start', scopeRoot: f.root, configPath: f.config, ref: 'web' })).toEqual({ ok: true, uid: 'b'.repeat(32), publicUrl: 'https://localhost:8900' })
  })
  it('rejects a forged uid or failed result rather than manufacturing success', async () => {
    const f = await fixture("console.log(JSON.stringify([{ok:true,id:'web',uid:'nope'}]));")
    expect(await f.exec.run({ action: 'start', scopeRoot: f.root, configPath: f.config, ref: 'web' })).toEqual({ ok: false, reason: 'invalid-output' })
  })
  it('bounds oversized CLI output', async () => {
    const huge = await fixture("console.log('x'.repeat(10000));", { outputBytes: 32 })
    await expect(huge.exec.run({ action: 'stop', scopeRoot: huge.root, uid: 'a'.repeat(32) })).resolves.toEqual({ ok: false, reason: 'invalid-output' })
  })
  it('does not disclose CLI command/env/error strings to the project UI', async () => {
    const f = await fixture("console.log(JSON.stringify({ok:false,message:'secret token in project command'}));process.exit(1);")
    expect(await f.exec.run({ action: 'stop', scopeRoot: f.root, uid: 'a'.repeat(32) })).toEqual({ ok: false, reason: 'failed' })
  })
  it('honours cancellation before reading', async () => {
    const f = await configFixture('export default { sites: [] }')
    const c = new AbortController(); c.abort()
    await expect(f.exec.loadConfig(f.config, c.signal)).rejects.toThrow('unavailable')
  })
  it('falls back to rpx on PATH when the recorded CLI was replaced by an upgrade', async () => {
    // 升级会替换掉 daemon 记下的二进制路径（npm 先解到临时目录再改名）。
    const root = await realpath(await mkdtemp(join(tmpdir(), 'rpx-project-exec-test-'))); roots.push(root)
    const bin = join(root, 'bin'), config = join(root, 'rpx.config.ts')
    await mkdir(bin); await mkdir(join(root, 'state'))
    await writeFile(config, 'export default {}')
    await writeFile(join(bin, 'rpx'), `#!${process.execPath}\nconsole.log(JSON.stringify([{ok:true,uid:'${'a'.repeat(32)}'}]));\n`, { mode: 0o755 })
    const previous = process.env.PATH
    process.env.PATH = bin
    try {
      const exec = createProjectExecutor({
        command: [join(root, 'gone', 'rpx')],
        rpxDir: join(root, 'state'),
        registryDir: join(root, 'state/registry.d'),
      })
      await expect(exec.run({ action: 'stop', scopeRoot: root, uid: 'a'.repeat(32) })).resolves.toEqual({ ok: true, uid: 'a'.repeat(32) })
    } finally {
      process.env.PATH = previous
    }
  })
  it('reports an unavailable runner, never a config error, when no CLI can be found', async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'rpx-project-exec-test-'))); roots.push(root)
    await mkdir(join(root, 'state'))
    const previous = process.env.PATH
    process.env.PATH = join(root, 'empty-path')
    try {
      const exec = createProjectExecutor({
        command: [join(root, 'gone', 'rpx')],
        rpxDir: join(root, 'state'),
        registryDir: join(root, 'state/registry.d'),
      })
      await expect(exec.run({ action: 'stop', scopeRoot: root, uid: 'a'.repeat(32) })).resolves.toEqual({ ok: false, reason: 'unavailable' })
    } finally {
      process.env.PATH = previous
    }
  })
})
