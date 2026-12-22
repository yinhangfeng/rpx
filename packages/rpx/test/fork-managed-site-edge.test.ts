import { describe, expect, it } from 'bun:test'
import { expandConfigServiceInputs, normalizeManagedServiceInput, validateAgainstRegistry, validateManagedSiteConflicts } from '../src/managed-site'

describe('fork edge cases: managed site normalization and conflict validation', () => {
  it('rejects malformed commands, cwd and ids', async () => {
    await expect(normalizeManagedServiceInput({ cwd: '/repo/app', command: [] })).rejects.toThrow(/non-empty executable/)
    await expect(normalizeManagedServiceInput({ cwd: '/repo/app', command: [''] })).rejects.toThrow(/non-empty executable/)
    await expect(normalizeManagedServiceInput({ cwd: '/repo/app', command: [1 as unknown as string] })).rejects.toThrow(/arguments must be strings/)
    await expect(normalizeManagedServiceInput({ id: 'bad id', cwd: '/repo/app', command: ['true'] })).rejects.toThrow(/invalid managed site id/)
    await expect(expandConfigServiceInputs('/repo/rpx.config.ts', { config: { sites: [{ command: ['true'] } as any] } })).rejects.toThrow(/requires cwd/)
  })

  it('accepts missing config load result as empty sites', async () => {
    const sites = await expandConfigServiceInputs('/repo/rpx.config.ts', { tryLoadConfig: async () => undefined as any })
    expect(sites).toEqual([])
  })

  it('tracks cwd claims and detects duplicate claims within one batch', async () => {
    const site = await normalizeManagedServiceInput({ cwd: '/repo/app', cwdKey: 'dev', command: ['true'] }, { realpath: async value => value })
    expect(site.cwdKey).toBe('dev')
    expect(() => validateManagedSiteConflicts([site])).not.toThrow()
    expect(() => validateManagedSiteConflicts([site, site])).toThrow(/duplicate managed site claim/)
  })

  it('validates against registry with replacement and conflict options', async () => {
    const site = await normalizeManagedServiceInput({ id: 'web', to: 'web.test', cwd: '/repo/app', command: ['true'] })
    expect(() => validateAgainstRegistry([site], [])).not.toThrow()
    expect(() => validateAgainstRegistry([site], [{ id: 'web', to: 'other.test', cwd: '/repo/old' }])).not.toThrow()
    expect(() => validateAgainstRegistry([site], [{ id: 'other', to: 'web.test', cwd: '/repo/other' }])).toThrow(/managed site conflict/)
    expect(() => validateAgainstRegistry([site], [{ id: 'web' }], { allowSameIdReplacement: false })).toThrow(/managed site conflict on id:web/)
  })
})
