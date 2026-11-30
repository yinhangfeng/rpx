import { afterEach, describe, expect, test } from 'bun:test'
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import process from 'node:process'

/**
 * The launcher ships no binary of its own: it resolves the optional dependency
 * package for the running platform. These cases pin the two layouts that
 * matter — npm's flat node_modules and pnpm's store symlinks — plus the error
 * path a `--omit=optional` install lands in.
 */

const launcher = path.join(import.meta.dir, '..', 'launcher.sh')
const temporaryDirectories: string[] = []

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0))
    rmSync(directory, { recursive: true, force: true })
})

function platformPackage(): string {
  const key = `${process.platform}/${process.arch}`
  const platform = { 'linux/x64': 'rpx-linux-x64', 'linux/arm64': 'rpx-linux-arm64', 'darwin/x64': 'rpx-darwin-x64', 'darwin/arm64': 'rpx-darwin-arm64' }[key]
  if (!platform)
    throw new Error(`unsupported test platform: ${key}`)
  return platform
}

/** A stand-in for the compiled binary that echoes how it was invoked. */
function writeFakeBinary(directory: string): string {
  const binary = path.join(directory, 'bin', 'rpx')
  mkdirSync(path.dirname(binary), { recursive: true })
  writeFileSync(binary, '#!/bin/sh\nprintf \'fake-binary %s\\n\' "$*"\n')
  chmodSync(binary, 0o755)
  return binary
}

function installLauncher(packageDir: string): string {
  mkdirSync(packageDir, { recursive: true })
  const target = path.join(packageDir, 'launcher.sh')
  copyFileSync(launcher, target)
  chmodSync(target, 0o755)
  return target
}

function run(script: string): { code: number, stdout: string, stderr: string } {
  const result = Bun.spawnSync(['sh', script, '--version'], { stdout: 'pipe', stderr: 'pipe' })
  return { code: result.exitCode ?? -1, stdout: result.stdout.toString(), stderr: result.stderr.toString() }
}

describe('launcher binary resolution', () => {
  test('finds the platform package beside it in a flat node_modules', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'rpx-launcher-npm-'))
    temporaryDirectories.push(root)
    const scope = path.join(root, 'node_modules', '@vuact')
    const script = installLauncher(path.join(scope, 'rpx'))
    writeFakeBinary(path.join(scope, platformPackage()))

    const result = run(script)
    expect(result.code).toBe(0)
    expect(result.stdout.trim()).toBe('fake-binary --version')
  })

  test('finds it through pnpm store symlinks', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'rpx-launcher-pnpm-'))
    temporaryDirectories.push(root)
    const storeScope = path.join(root, 'node_modules', '.pnpm', '@vuact+rpx@0.0.0', 'node_modules', '@vuact')
    installLauncher(path.join(storeScope, 'rpx'))
    writeFakeBinary(path.join(storeScope, platformPackage()))

    // pnpm links the package into node_modules and exposes the bin through
    // another symlink; the launcher must resolve both before looking for the
    // sibling, or it searches node_modules/@vuact instead of the store.
    const linkDir = path.join(root, 'node_modules', '@vuact')
    mkdirSync(linkDir, { recursive: true })
    const linked = path.join(linkDir, 'rpx')
    symlinkSync(path.join(storeScope, 'rpx'), linked, 'dir')
    const binDir = path.join(root, 'node_modules', '.bin')
    mkdirSync(binDir, { recursive: true })
    const binLink = path.join(binDir, 'rpx')
    symlinkSync(path.join('..', '@vuact', 'rpx', 'launcher.sh'), binLink, 'file')

    const result = run(binLink)
    expect(result.code).toBe(0)
    expect(result.stdout.trim()).toBe('fake-binary --version')
  })

  test('prefers a platform package npm nested under this one', () => {
    // npm nests the dependency when the top-level slot is already taken by a
    // different copy — the sibling then belongs to another version, so the
    // nested one is the binary this launcher pins.
    const root = mkdtempSync(path.join(tmpdir(), 'rpx-launcher-nested-'))
    temporaryDirectories.push(root)
    const scope = path.join(root, 'node_modules', '@vuact')
    const script = installLauncher(path.join(scope, 'rpx'))
    writeFakeBinary(path.join(scope, platformPackage()))

    const nested = path.join(scope, 'rpx', 'node_modules', '@vuact', platformPackage())
    mkdirSync(path.join(nested, 'bin'), { recursive: true })
    const nestedBinary = path.join(nested, 'bin', 'rpx')
    writeFileSync(nestedBinary, '#!/bin/sh\nprintf \'nested-binary %s\\n\' "$*"\n')
    chmodSync(nestedBinary, 0o755)

    const result = run(script)
    expect(result.code).toBe(0)
    expect(result.stdout.trim()).toBe('nested-binary --version')
  })

  test('explains a skipped optional dependency instead of failing silently', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'rpx-launcher-missing-'))
    temporaryDirectories.push(root)
    const script = installLauncher(path.join(root, 'node_modules', '@vuact', 'rpx'))

    const result = run(script)
    expect(result.code).toBe(1)
    expect(result.stderr).toContain(`@vuact/${platformPackage()}`)
    expect(result.stderr).toContain('optional dependencies were skipped')
  })
})
