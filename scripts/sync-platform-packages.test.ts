import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

const script = path.join(import.meta.dir, 'sync-platform-packages.ts')
const PLATFORMS = ['linux-x64', 'linux-arm64', 'darwin-x64', 'darwin-arm64']
const temporaryDirectories: string[] = []

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0))
    rmSync(directory, { recursive: true, force: true })
})

function scaffold(options: { compiled?: string[], platformVersion?: string, pinnedVersion?: string } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), 'rpx-sync-'))
  temporaryDirectories.push(root)
  const compiled = options.compiled ?? PLATFORMS

  mkdirSync(path.join(root, 'packages', 'rpx', 'bin'), { recursive: true })
  for (const platform of compiled)
    writeFileSync(path.join(root, 'packages', 'rpx', 'bin', `rpx-${platform}`), 'binary')

  for (const platform of PLATFORMS) {
    const directory = path.join(root, 'packages', `rpx-${platform}`)
    mkdirSync(path.join(directory, 'bin'), { recursive: true })
    writeFileSync(path.join(directory, 'package.json'), JSON.stringify({
      name: `@vuact/rpx-${platform}`,
      version: options.platformVersion ?? '1.2.3',
    }))
  }

  writeFileSync(path.join(root, 'packages', 'rpx', 'package.json'), JSON.stringify({
    name: '@vuact/rpx',
    version: '1.2.3',
    optionalDependencies: { '@vuact/rpx-linux-x64': options.pinnedVersion ?? '1.0.0' },
  }))

  return root
}

function run(root: string, extra: string[] = []) {
  return Bun.spawnSync(['bun', script, '--root', root, ...extra], { stdout: 'pipe', stderr: 'pipe' })
}

describe('sync-platform-packages', () => {
  test('copies every compiled binary into its platform package', () => {
    const root = scaffold()
    const result = run(root)
    expect(result.exitCode).toBe(0)

    for (const platform of PLATFORMS) {
      const staged = path.join(root, 'packages', `rpx-${platform}`, 'bin', 'rpx')
      expect(existsSync(staged)).toBe(true)
      expect(statSync(staged).mode & 0o111).not.toBe(0)
    }
  })

  test('pins optionalDependencies to the platform package versions', () => {
    const root = scaffold({ platformVersion: '9.9.9', pinnedVersion: '1.0.0' })
    expect(run(root).exitCode).toBe(0)

    const manifest = JSON.parse(readFileSync(path.join(root, 'packages', 'rpx', 'package.json'), 'utf8'))
    expect(manifest.optionalDependencies).toEqual({
      '@vuact/rpx-linux-x64': '9.9.9',
      '@vuact/rpx-linux-arm64': '9.9.9',
      '@vuact/rpx-darwin-x64': '9.9.9',
      '@vuact/rpx-darwin-arm64': '9.9.9',
    })
  })

  test('stages only the requested platform', () => {
    const root = scaffold({ compiled: ['linux-x64'] })
    expect(run(root, ['--only', 'linux-x64']).exitCode).toBe(0)

    expect(existsSync(path.join(root, 'packages', 'rpx-linux-x64', 'bin', 'rpx'))).toBe(true)
    expect(existsSync(path.join(root, 'packages', 'rpx-darwin-arm64', 'bin', 'rpx'))).toBe(false)
  })

  test('fails loudly when a binary was never compiled', () => {
    const root = scaffold({ compiled: ['linux-x64'] })
    const result = run(root)

    expect(result.exitCode).toBe(1)
    expect(result.stderr.toString()).toContain('missing compiled binaries')
  })
})
