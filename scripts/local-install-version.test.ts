import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { localInstallVersion } from './local-install-version'

describe('localInstallVersion', () => {
  test('adds a commit-derived local build suffix', () => {
    expect(localInstallVersion('0.11.54-vuact.28', '846995832fce')).toBe('0.11.54-vuact.28+local.846995832fce')
  })

  test.each([
    ['0.11.54+build', '846995832fce'],
    ['not-semver', '846995832fce'],
    ['0.11.54', 'short'],
    ['0.11.54', '846995832fcz'],
  ])('rejects unsupported input %s / %s', (baseVersion, commitHash) => {
    expect(() => localInstallVersion(baseVersion, commitHash)).toThrow()
  })
})

test('install-local derives and restores a commit-derived package version', () => {
  const script = readFileSync(new URL('./install-local.sh', import.meta.url), 'utf8')

  expect(script).toContain('git -C "$repo_dir" rev-parse --short=12 HEAD')
  expect(script).toContain('local-install-version.ts')
  expect(script).toContain('manifest_backup=$(mktemp')
  expect(script).toContain('mv -f "$manifest_backup" "$pkg_dir/package.json"')
  // The launcher package carries no binary: the platform package is installed
  // first, then the launcher with optional dependencies omitted (its pins point
  // at published versions, not at this +local build).
  expect(script).toContain('npm install -g --force "$platform_tarball"')
  expect(script).toContain('npm install -g --force --omit=optional "$tarball"')
  expect(script).toContain('sync-platform-packages.ts')
})
