import { describe, expect, it } from 'bun:test'
import { prefersLocalOrigin, projectOpenLink, projectRowLinks } from '../src/project-view-client'

const row = {
  ref: 'web',
  publicUrl: 'https://10.0.0.2:8200',
  dashboardUrl: 'https://10.0.0.2:8200/__rpx__/',
  localUrl: 'http://localhost:8200',
  localDashboardUrl: 'http://localhost:8200/__rpx__/',
}

describe('prefersLocalOrigin', () => {
  it('treats every loopback spelling as local', () => {
    for (const host of ['localhost', 'LOCALHOST', 'localhost.', 'app.localhost', '127.0.0.1', '127.0.0.5', '::1', '[::1]'])
      expect(prefersLocalOrigin(host)).toBe(true)
  })

  it('treats anything else as remote', () => {
    for (const host of ['10.0.0.2', 'example.test', '192.168.1.20', ''])
      expect(prefersLocalOrigin(host)).toBe(false)
  })
})

describe('projectRowLinks', () => {
  it('keeps a page opened on loopback on loopback', () => {
    const links = projectRowLinks(row, { config: '/work/rpx.config.ts' }, '/open', '/__rpx__/', true)
    expect(links.preview).toBe('http://localhost:8200/')
    expect(links.panel).toBe('http://localhost:8200/__rpx__/')
  })

  it('keeps a page opened on the LAN address on the published address', () => {
    const links = projectRowLinks(row, { config: '/work/rpx.config.ts' }, '/open', '/__rpx__/', false)
    expect(links.preview).toBe('https://10.0.0.2:8200/')
    expect(links.panel).toBe('https://10.0.0.2:8200/__rpx__/')
  })

  it('falls back to the published address when the listener has no local URL', () => {
    const links = projectRowLinks(
      { ...row, localUrl: null, localDashboardUrl: null },
      { config: '/work/rpx.config.ts' },
      '/open',
      '/__rpx__/',
      true,
    )
    expect(links.preview).toBe('https://10.0.0.2:8200/')
    expect(links.panel).toBe('https://10.0.0.2:8200/__rpx__/')
  })

  it('falls back to the /open entry while the site has no address at all', () => {
    const links = projectRowLinks(
      { ref: 'web', publicUrl: null, dashboardUrl: null, localUrl: null, localDashboardUrl: null },
      { config: '/work/rpx.config.ts' },
      '/open',
      '/__rpx__/',
      true,
    )
    expect(links.preview).toContain('/open?')
    expect(links.preview).toContain('ref=web')
    // The page states its own origin so a proxy-rewritten Host cannot flip it.
    expect(links.preview).toContain('local=1')
  })

  it('marks the /open entry as remote when the page is not on loopback', () => {
    const links = projectRowLinks(
      { ref: 'web', publicUrl: null, dashboardUrl: null, localUrl: null, localDashboardUrl: null },
      { config: '/work/rpx.config.ts' },
      '/open',
      '/__rpx__/',
      false,
    )
    expect(links.preview).not.toContain('local=1')
    expect(projectOpenLink('/open', '/work/rpx.config.ts', 'web', '/__rpx__/', true)).toContain('local=1')
  })
})
