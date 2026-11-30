import { describe, expect, test } from 'bun:test'
import { resolveReleaseTag, validateRelease } from './verify-release-tag'

describe('validateRelease', () => {
  test('accepts a stable version as latest', () => {
    expect(validateRelease('v1.2.3', '1.2.3')).toEqual({
      version: '1.2.3',
      distTag: 'latest',
    })
  })

  test('accepts an vuact prerelease as latest', () => {
    expect(validateRelease('v1.2.3-vuact.0', '1.2.3-vuact.0')).toEqual({
      version: '1.2.3-vuact.0',
      distTag: 'latest',
    })
  })

  test('rejects a tag that does not match the package version', () => {
    expect(() => validateRelease('v1.2.4', '1.2.3')).toThrow('must match package version')
  })

  test('rejects prerelease channels other than vuact', () => {
    expect(() => validateRelease('v1.2.3-alpha.0', '1.2.3-alpha.0')).toThrow('unsupported release version')
  })
})

describe('resolveReleaseTag', () => {
  test('uses the explicit Codebase/GitLab tag environment when present', () => {
    expect(resolveReleaseTag('1.2.3', { CI_TAG: 'v1.2.3' }, () => {
      throw new Error('git fallback should not run')
    })).toBe('v1.2.3')
  })

  test('falls back to the exact version tag pointing at HEAD', () => {
    expect(resolveReleaseTag('1.2.3-vuact.1', {}, expected => expected)).toBe('v1.2.3-vuact.1')
  })

  test('rejects an untagged HEAD instead of publishing from a branch build', () => {
    expect(() => resolveReleaseTag('1.2.3-vuact.1', {}, () => '')).toThrow('release tag is required')
  })
})
