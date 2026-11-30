import { describe, expect, it } from 'bun:test'
import {
  claimsForService,
  definitionLocator,
  generateServiceUid,
  isServiceUid,
  normalizeCwdKey,
  normalizeServiceHostname,
} from '../src/service-identity'

describe('service identity', () => {
  it('generates a 32-character lowercase hexadecimal uid', () => {
    expect(generateServiceUid(() => Buffer.alloc(16, 0xab))).toBe('abababababababababababababababab')
    expect(isServiceUid('abababababababababababababababab')).toBe(true)
    expect(isServiceUid('ABABABABABABABABABABABABABABABAB')).toBe(false)
  })

  it('normalizes a hostname as a whole-service claim', () => {
    expect(normalizeServiceHostname('Demo.LOCALHOST.')).toBe('demo.localhost')
    expect(claimsForService({ uid: 'a'.repeat(32), kind: 'static', persistence: 'persistent', to: 'demo.localhost', from: '127.0.0.1:3000' }))
      .toContainEqual({ kind: 'hostname', value: 'demo.localhost' })
  })

  it('uses only the highest-priority supplied field as the force locator', () => {
    expect(definitionLocator({ id: 'new', to: 'existing.localhost' })).toEqual({ kind: 'id', value: 'new' })
  })

  it('encodes cwd markers without delimiter collisions while preserving tri-state semantics', () => {
    expect(normalizeCwdKey('/workspace/demo', undefined)).toBeNull()
    expect(normalizeCwdKey('/workspace/demo', null)).toBe('/workspace/demo')

    const ambiguousLeft = normalizeCwdKey('/workspace::demo', 'marker')
    const ambiguousRight = normalizeCwdKey('/workspace', 'demo::marker')

    expect(ambiguousLeft).not.toBe(ambiguousRight)
    expect(ambiguousLeft).toBe('[16,\"/workspace::demo\",\"marker\"]')
    expect(ambiguousRight).toBe('[10,\"/workspace\",\"demo::marker\"]')
  })

  it('accepts valid hostname labels with double hyphens and punycode while rejecting invalid hyphen placement', () => {
    expect(normalizeServiceHostname('my--app.localhost')).toBe('my--app.localhost')
    expect(normalizeServiceHostname('XN--fsqu00a.localhost')).toBe('xn--fsqu00a.localhost')

    expect(() => normalizeServiceHostname('-demo.localhost')).toThrow(/invalid hostname label/)
    expect(() => normalizeServiceHostname('demo-.localhost')).toThrow(/invalid hostname label/)
    expect(() => normalizeServiceHostname('demo..localhost')).toThrow(/invalid hostname label/)
  })
})
