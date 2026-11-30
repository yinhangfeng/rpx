import { afterEach, describe, expect, test } from 'bun:test'
import { chmod, lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { tmpdir } from 'node:os'

const roots: string[] = []
const launcher = join(import.meta.dir, '..', 'packages', 'rpx', 'launcher.sh')

async function fixture(options: {
  pinned: string
  nested?: { version: string; marker: string }
  sibling?: { version: string; marker: string }
}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'rpx-launcher-test-')))
  roots.push(root)
  const scoped = join(root, 'node_modules', '@vuact')
  const launcherDir = join(scoped, 'rpx')
  await mkdir(launcherDir, { recursive: true })
  await writeFile(join(launcherDir, 'launcher.sh'), await readFile(launcher))
  await writeFile(join(launcherDir, 'package.json'), JSON.stringify({
    name: '@vuact/rpx',
    version: options.pinned,
    optionalDependencies: { '@vuact/rpx-linux-x64': options.pinned },
  }))
  const platform = (await import('node:process')).platform
  const arch = process.arch
  const name = platform === 'darwin' ? `rpx-darwin-${arch}` : `rpx-linux-${arch}`
  const install = async (dir: string, spec: { version: string; marker: string }) => {
    await mkdir(join(dir, 'bin'), { recursive: true })
    await writeFile(join(dir, 'package.json'), JSON.stringify({ name: `@vuact/${name}`, version: spec.version }))
    await writeFile(join(dir, 'bin', 'rpx'), `#!/bin/sh\necho ${spec.marker}\n`)
    await chmod(join(dir, 'bin', 'rpx'), 0o755)
  }
  if (options.nested) await install(join(launcherDir, 'node_modules', '@vuact', name), options.nested)
  if (options.sibling) await install(join(scoped, name), options.sibling)
  return { root, run: () => Bun.spawn(['sh', join(launcherDir, 'launcher.sh')], { stdout: 'pipe' }) }
}

afterEach(async () => {
  for (const root of roots.splice(0)) {
    if (dirname(root) !== await realpath(tmpdir()) || !basename(root).startsWith('rpx-launcher-test-') || (await lstat(root)).isSymbolicLink())
      throw new Error('unsafe test cleanup')
    await rm(root, { recursive: true, force: false })
  }
})

describe('launcher platform resolution', () => {
  test('runs the sibling build when a stale nested copy holds a different version', async () => {
    // 全局安装会留下旧的嵌套平台包，而新构建放在同级目录；嵌套优先会跑错二进制。
    const f = await fixture({
      pinned: '2.0.0',
      nested: { version: '1.0.0', marker: 'nested' },
      sibling: { version: '2.0.0', marker: 'sibling' },
    })
    expect((await new Response(f.run().stdout).text()).trim()).toBe('sibling')
  })

  test('keeps using the nested copy when that is the pinned version', async () => {
    const f = await fixture({
      pinned: '2.0.0',
      nested: { version: '2.0.0', marker: 'nested' },
      sibling: { version: '1.0.0', marker: 'sibling' },
    })
    expect((await new Response(f.run().stdout).text()).trim()).toBe('nested')
  })

  test('falls back to nesting order when no copy matches the pin', async () => {
    const f = await fixture({
      pinned: '3.0.0',
      nested: { version: '1.0.0', marker: 'nested' },
      sibling: { version: '2.0.0', marker: 'sibling' },
    })
    expect((await new Response(f.run().stdout).text()).trim()).toBe('nested')
  })

  test('uses the sibling when the launcher carries no readable pin', async () => {
    const f = await fixture({ pinned: '2.0.0', sibling: { version: '2.0.0', marker: 'sibling' } })
    expect((await new Response(f.run().stdout).text()).trim()).toBe('sibling')
  })
})
