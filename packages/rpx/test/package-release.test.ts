import { describe, expect, test } from 'bun:test'
import packageJson from '../package.json'

describe('npm release package', () => {
  test('exposes both commands through the standalone launcher', () => {
    expect(packageJson.bin).toEqual({
      rpx: './launcher.sh',
      'reverse-proxy': './launcher.sh',
    })
  })

  test('ships exactly the Linux and macOS standalone binaries', () => {
    const binaries = packageJson.files.filter(file => file.startsWith('bin/'))
    expect(binaries).toEqual([
      'bin/rpx-linux-x64',
      'bin/rpx-linux-arm64',
      'bin/rpx-darwin-x64',
      'bin/rpx-darwin-arm64',
    ])
    expect(packageJson.os).toEqual(['darwin', 'linux'])
    expect(packageJson.cpu).toEqual(['x64', 'arm64'])
  })

  test('builds every shipped binary and no Windows binary', () => {
    const build = packageJson.scripts['build:npm']
    for (const target of ['linux-x64', 'linux-arm64', 'darwin-x64', 'darwin-arm64'])
      expect(build).toContain(`compile:${target}`)
    expect(build).not.toContain('compile:windows')
  })
})
