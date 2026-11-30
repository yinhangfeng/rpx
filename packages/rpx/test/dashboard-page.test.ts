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
    // Log pane uses a tall viewport-relative height instead of the old 320px.
    expect(html).toContain('height: clamp(360px, 60vh, 800px)')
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

  it('includes the back link and open-service link in the page script', async () => {
    const html = await htmlOf(renderDashboardHtml({
      scope: 'global',
      bootstrap: { scope: 'global', status: { services: [] } },
      sitePath: '/__rpx__',
    }))
    expect(html).toContain('data-action="back"')
    expect(html).toContain('data-field="open-link"')
  })

  it('injects the configured site path for status endpoint marker', async () => {
    const html = await htmlOf(renderDashboardHtml({ scope: 'site', bootstrap: siteBootstrap, sitePath: '/__panel__' }))
    expect(html).toContain('/__panel__/status.json')
  })

  it('renders the boot banner and boot mode only when boot is set in site scope', async () => {
    const starting = {
      scope: 'site',
      status: { ...siteBootstrap.status, state: 'starting', pid: null },
      returnTo: '/some/deep/path?x=1',
    }
    const html = await htmlOf(renderDashboardHtml({ scope: 'site', bootstrap: starting, sitePath: '/__rpx__', boot: true }))
    expect(html).toContain('id="boot-banner"')
    expect(html).toContain('class="boot-mode"')
    expect(html).toContain('data-boot-hide')
    // Client script: boot flag, return target and auto-redirect logic.
    expect(html).toContain('"boot":true')
    expect(html).toContain('/some/deep/path?x=1')
    expect(html).toContain('location.replace')
  })

  it('ignores boot mode in global scope', async () => {
    const html = await htmlOf(renderDashboardHtml({
      scope: 'global',
      bootstrap: { scope: 'global', status: { services: [] } },
      sitePath: '/__rpx__',
      boot: true,
    }))
    expect(html).not.toContain('id="boot-banner"')
    expect(html).not.toContain('class="boot-mode"')
    expect(html).not.toContain('"boot":true')
  })

  it('defaults the boot return target to / when no returnTo is provided', async () => {
    const html = await htmlOf(renderDashboardHtml({
      scope: 'site',
      bootstrap: { scope: 'site', status: { ...siteBootstrap.status, state: 'failed' } },
      sitePath: '/__rpx__',
      boot: true,
    }))
    expect(html).toContain('id="boot-banner"')
    // bootReturnTo = boot.returnTo || '/'
    expect(html).toContain("bootReturnTo = boot.returnTo || '/'")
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
