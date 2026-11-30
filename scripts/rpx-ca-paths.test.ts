import { describe, expect, it } from 'bun:test'
import { canonicalRpxRootCaPath, resolveRpxTrustAnchor } from './rpx-ca-paths'

describe('resolveRpxTrustAnchor', () => {
  it('returns only the daemon canonical Root CA when it exists', () => {
    const home = '/home/dev'
    const canonical = canonicalRpxRootCaPath(home)

    expect(resolveRpxTrustAnchor(home, candidate => candidate === canonical)).toBe(canonical)
  })

  it('does not fall back to legacy SSL CA files', () => {
    const home = '/home/dev'
    const legacy = `${home}/.stacks/ssl/rpx-root-ca.crt`

    expect(resolveRpxTrustAnchor(home, candidate => candidate === legacy)).toBeNull()
  })
})
