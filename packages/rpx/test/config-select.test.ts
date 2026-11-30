import { describe, expect, it } from 'bun:test'
import { selectConfigSites } from '../src/config-select'
import type { NormalizedConfigManagedSite } from '../src/managed-site'

function site(index: number, ref: string | undefined, dependsOn: string[] = []): NormalizedConfigManagedSite {
  return {
    index,
    ...(ref === undefined ? {} : { ref }),
    dependsOn,
    input: {
      cwd: `/repo/apps/${ref ?? index}`,
      command: ['true'],
      idleTimeoutMs: 60_000,
    },
  }
}

describe('selectConfigSites', () => {
  it('returns every site when no ref is given', () => {
    const sites = [site(0, 'a'), site(1, 'b')]
    expect(selectConfigSites(sites, []).map(s => s.ref)).toEqual(['a', 'b'])
  })

  it('keeps only the requested ref', () => {
    const sites = [site(0, 'a'), site(1, 'b'), site(2, 'c')]
    expect(selectConfigSites(sites, ['b']).map(s => s.ref)).toEqual(['b'])
  })

  it('selects several refs at once in config order', () => {
    const sites = [site(0, 'a'), site(1, 'b'), site(2, 'c')]
    expect(selectConfigSites(sites, ['c', 'a']).map(s => s.ref)).toEqual(['a', 'c'])
  })

  it('pulls in the refs a selected site depends on, transitively', () => {
    const sites = [site(0, 'db'), site(1, 'cache', ['ref:db']), site(2, 'web', ['ref:cache']), site(3, 'other')]
    expect(selectConfigSites(sites, ['web']).map(s => s.ref)).toEqual(['db', 'cache', 'web'])
  })

  it('leaves registry selectors alone: only ref: dependencies point at config sites', () => {
    const sites = [site(0, 'web', ['0123456789abcdef0123456789abcdef', 'id:db']), site(1, 'other')]
    expect(selectConfigSites(sites, ['web']).map(s => s.ref)).toEqual(['web'])
  })

  it('rejects an unknown ref and lists what is available', () => {
    const sites = [site(0, 'a'), site(1, 'b')]
    expect(() => selectConfigSites(sites, ['zzz'])).toThrow(/unknown config ref "zzz"; available: a, b/)
  })

  it('rejects an unknown ref even when another requested ref exists', () => {
    const sites = [site(0, 'a')]
    expect(() => selectConfigSites(sites, ['a', 'missing'])).toThrow(/unknown config ref "missing"/)
  })

  it('cannot select a site without a ref', () => {
    const sites = [site(0, undefined), site(1, 'a')]
    expect(selectConfigSites(sites, ['a']).map(s => s.ref)).toEqual(['a'])
    expect(() => selectConfigSites(sites, ['0'])).toThrow(/unknown config ref/)
  })

  it('survives a dependency cycle without hanging', () => {
    const sites = [site(0, 'a', ['ref:b']), site(1, 'b', ['ref:a'])]
    expect(selectConfigSites(sites, ['a']).map(s => s.ref)).toEqual(['a', 'b'])
  })
})
