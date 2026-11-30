import { describe, expect, test } from 'bun:test'
import { localBuildIdFromVersion } from '../src/version'

describe('localBuildIdFromVersion', () => {
  test('returns the commit suffix from a local install version', () => {
    expect(localBuildIdFromVersion('0.11.54-vuact.28+local.846995832fce')).toBe('846995832fce')
  })

  test.each([
    '0.11.54-vuact.28',
    '0.11.54-vuact.28+build.1',
    '0.11.54-vuact.28+local.not-a-hash',
  ])('returns undefined for %s', (candidate) => {
    expect(localBuildIdFromVersion(candidate)).toBeUndefined()
  })
})
