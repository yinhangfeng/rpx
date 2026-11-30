import { describe, expect, test } from 'bun:test'
import rootPackageJson from '../../../package.json'
import packageJson from '../package.json'

const PLATFORMS = ['linux-x64', 'linux-arm64', 'darwin-x64', 'darwin-arm64'] as const

describe('npm release package', () => {
  test('exposes both commands through the standalone launcher', () => {
    expect(packageJson.bin).toEqual({
      rpx: './launcher.sh',
      'reverse-proxy': './launcher.sh',
    })
  })

  test('carries no binary itself, only the launcher and dist', () => {
    expect(packageJson.files).toEqual(['README.md', 'dist', 'launcher.sh'])
    expect(packageJson.files.filter(file => file.startsWith('bin/'))).toEqual([])
  })

  test('pins one optional dependency per platform', () => {
    // The pins must be exact versions — npm silently skips an optional
    // dependency it cannot resolve, which would leave the launcher with no
    // binary to run. Their values are rewritten from the platform manifests by
    // `sync:platform-packages`, which the release script runs before it
    // publishes; asserting the literal version here would fail every release,
    // because bumpx bumps the versions without rewriting cross-references.
    expect(Object.keys(packageJson.optionalDependencies).sort()).toEqual(
      PLATFORMS.map(platform => `@vuact/${`rpx-${platform}`}`).sort(),
    )
    for (const pin of Object.values(packageJson.optionalDependencies))
      expect(pin).toMatch(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/)
    expect(packageJson.os).toEqual(['darwin', 'linux'])
    expect(packageJson.cpu).toEqual(['x64', 'arm64'])
  })

  test('builds every shipped binary and no Windows binary', () => {
    const build = packageJson.scripts['build:npm']
    for (const target of PLATFORMS)
      expect(build).toContain(`compile:${target}`)
    expect(build).not.toContain('compile:windows')
  })

  test('stages the compiled binaries into their platform packages', () => {
    expect(rootPackageJson.scripts['sync:platform-packages']).toContain('sync-platform-packages.ts')
  })
})
