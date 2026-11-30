import { afterEach, describe, expect, it } from 'bun:test'
import { lstat, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { createProjectExecutor } from '../src/project-view-exec'

const roots: string[] = []
async function fixture(code: string, options: { configTimeoutMs?: number; outputBytes?: number } = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'rpx-project-exec-test-'))); roots.push(root)
  const cli = join(root, 'cli.ts'), config = join(root, 'rpx.config.ts')
  await writeFile(cli, code); await writeFile(config, 'export default {}')
  await mkdir(join(root, 'state'))
  return { root, config, exec: createProjectExecutor({ command: [process.execPath, cli], rpxDir: join(root, 'state'), registryDir: join(root, 'state/registry.d'), ...options }) }
}
afterEach(async () => {
  for (const root of roots.splice(0)) {
    if (dirname(root) !== await realpath(tmpdir()) || !basename(root).startsWith('rpx-project-exec-test-') || (await lstat(root)).isSymbolicLink()) throw new Error('unsafe test cleanup')
    await rm(root, { recursive: true, force: false })
  }
})

describe('bounded project CLI subprocess', () => {
  it('loads config inside a separate process and validates its schema/path', async () => {
    const f = await fixture("console.log(JSON.stringify({schemaVersion:1,configPath:process.argv[3],sites:[]}));")
    expect(await f.exec.loadConfig(f.config)).toMatchObject({ schemaVersion: 1, configPath: f.config, sites: [] })
  })
  it('returns the target ref uid, never the first successful dependency row', async () => {
    const f = await fixture("const a=process.argv.slice(2);if(!a.includes('--scope-root')||!a.includes('--rpx-dir')||!a.includes('--registry-dir'))process.exit(2);console.log(JSON.stringify([{ok:true,id:'db [dependency]',uid:'a'.repeat(32)},{ok:true,id:'web',uid:'b'.repeat(32),publicUrl:'https://localhost:8900'}]));")
    expect(await f.exec.run({ action: 'start', scopeRoot: f.root, configPath: f.config, ref: 'web' })).toEqual({ ok: true, uid: 'b'.repeat(32), publicUrl: 'https://localhost:8900' })
  })
  it('rejects a forged uid or failed result rather than manufacturing success', async () => {
    const f = await fixture("console.log(JSON.stringify([{ok:true,id:'web',uid:'nope'}]));")
    expect(await f.exec.run({ action: 'start', scopeRoot: f.root, configPath: f.config, ref: 'web' })).toEqual({ ok: false, reason: 'invalid-output' })
  })
  it('bounds hanging configuration code and oversized stdout/stderr', async () => {
    const hung = await fixture('while(true){}', { configTimeoutMs: 60 })
    await expect(hung.exec.loadConfig(hung.config)).rejects.toThrow('timeout')
    const huge = await fixture("console.log('x'.repeat(10000));", { outputBytes: 32 })
    await expect(huge.exec.loadConfig(huge.config)).rejects.toThrow('invalid-output')
  })
  it('does not disclose CLI command/env/error strings to the project UI', async () => {
    const f = await fixture("console.log(JSON.stringify({ok:false,message:'secret token in project command'}));process.exit(1);")
    expect(await f.exec.run({ action: 'stop', scopeRoot: f.root, uid: 'a'.repeat(32) })).toEqual({ ok: false, reason: 'failed' })
  })
  it('honours cancellation before launching', async () => {
    const f = await fixture('while(true){}')
    const c = new AbortController(); c.abort()
    await expect(f.exec.loadConfig(f.config, c.signal)).rejects.toThrow('unavailable')
  })
})
