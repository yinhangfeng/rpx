import { describe, expect, it } from 'bun:test'
import { renderDashboardHtml, renderTrustPage } from '../src/dashboard-page'

const siteBootstrap = {
  scope: 'site',
  status: {
    uid: 'a'.repeat(32),
    host: 'demo.localhost',
    kind: 'managed',
    persistence: 'persistent',
    state: 'running',
    pid: 123,
    command: ['pnpm', 'dev'],
    cwd: '/home/dev/demo',
    env: { NODE_ENV: 'development' },
    activity: { activeHttp: 0, activeWebSockets: 0, lastAccess: 0 },
    capabilities: { canStart: false, canRestart: true, canStop: true, canTailLogs: true },
  },
}

async function htmlOf(res: Response): Promise<string> {
  return res.text()
}

describe('renderDashboardHtml', () => {
  it('returns a no-store HTML response', async () => {
    const res = renderDashboardHtml({ scope: 'site', bootstrap: siteBootstrap, sitePath: '/__rpx__' })
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toContain('text/html')
    expect(res.headers.get('cache-control')).toBe('no-store')
    const html = await htmlOf(res)
    expect(html).toContain('<!doctype html>')
  })

  it('renders the services table only in global scope', async () => {
    const globalPage = await htmlOf(renderDashboardHtml({
      scope: 'global',
      bootstrap: { scope: 'global', status: { services: [] } },
      sitePath: '/__rpx__',
    }))
    const sitePage = await htmlOf(renderDashboardHtml({
      scope: 'site',
      bootstrap: siteBootstrap,
      sitePath: '/__rpx__',
    }))
    expect(globalPage).toContain('id="services-table"')
    expect(sitePage).not.toContain('id="services-table"')
    expect(sitePage).toContain('id="detail-container"')
  })

  it('cannot be broken out of the bootstrap script tag', async () => {
    const evil = '</script><img src=x onerror=alert(1)>'
    const html = await htmlOf(renderDashboardHtml({
      scope: 'site',
      bootstrap: { scope: 'site', status: { ...siteBootstrap.status, host: evil, id: evil } },
      sitePath: '/__rpx__',
    }))
    expect(html).not.toContain('</script><img')
    // Both angle brackets are unicode-escaped in the JSON bootstrap.
    expect(html).toContain('\\u003c/script\\u003e')
  })

  it('injects the configured site path for status endpoint marker', async () => {
    const html = await htmlOf(renderDashboardHtml({ scope: 'site', bootstrap: siteBootstrap, sitePath: '/__panel__' }))
    expect(html).toContain('/__panel__/status.json')
  })
})

describe('renderTrustPage', () => {
  it('links the CA download and covers the main platforms', async () => {
    const res = renderTrustPage({ caUrl: '/ca.crt', managementUrls: ['https://192.168.1.20:7777'] })
    const html = await htmlOf(res)
    expect(res.headers.get('content-type')).toContain('text/html')
    expect(html).toContain('/ca.crt')
    for (const platform of ['iOS', 'Android', 'macOS', 'Linux', 'Windows'])
      expect(html).toContain(platform)
  })

  it('escapes interpolated URLs', async () => {
    const html = await htmlOf(renderTrustPage({ caUrl: '/ca.crt"><script>x</script>', managementUrls: [] }))
    expect(html).not.toContain('<script>x</script>')
  })
})
