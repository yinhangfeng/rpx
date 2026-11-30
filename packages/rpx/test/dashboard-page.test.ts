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
    registration: {
      uid: 'a'.repeat(32),
      kind: 'managed',
      persistence: 'persistent',
      createdAt: '2026-09-20T00:00:00.000Z',
      command: ['pnpm', 'dev'],
      cwd: '/home/dev/demo',
      idleTimeoutMs: 1800000,
      generation: 1,
    },
    relationships: {
      dependencies: [{
        uid: 'b'.repeat(32),
        id: 'api',
        host: 'api.localhost',
        state: 'running',
        siteUrl: 'https://api.localhost',
        dashboardUrl: 'https://api.localhost/__rpx__/',
        alias: 'api',
      }],
      usedBy: [{
        uid: 'c'.repeat(32),
        id: 'web',
        host: 'web.localhost',
        state: 'sleeping',
        siteUrl: 'https://web.localhost',
        dashboardUrl: 'https://web.localhost/__rpx__/',
      }],
      unresolvedDependencies: [{ selector: 'host:cache.localhost', alias: 'cache', state: 'missing' }],
    },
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

  it('renders a same-tab target Dashboard link for every linkable global row', async () => {
    const row = {
      ...siteBootstrap.status,
      dashboardUrl: 'https://demo.localhost/__rpx__/',
    }
    const html = await htmlOf(renderDashboardHtml({
      scope: 'global',
      bootstrap: { scope: 'global', status: { services: [row] } },
      sitePath: '/__rpx__',
    }))
    expect(html).toContain('\"dashboardUrl\":\"https://demo.localhost/__rpx__/\"')
    expect(html).toContain('class="service-row-link"')
    expect(html).not.toContain('fetch(statusUrl(_expandedUid))')
    expect(html).not.toContain('id="detail-container"')
  })

  it('leaves a global row without a target Dashboard URL unlinked', async () => {
    const html = await htmlOf(renderDashboardHtml({
      scope: 'global',
      bootstrap: { scope: 'global', status: { services: [{ ...siteBootstrap.status, dashboardUrl: undefined }] } },
      sitePath: '/__rpx__',
    }))
    expect(html).toContain('s.dashboardUrl ?')
  })

  it('includes relationship detail sections with two safe target links', async () => {
    const html = await htmlOf(renderDashboardHtml({ scope: 'site', bootstrap: siteBootstrap, sitePath: '/__rpx__' }))
    for (const expected of [
      'Dependencies', 'Used by', 'Unresolved dependencies', 'Open site', 'Open dashboard',
      'target="_blank"', 'rel="noopener noreferrer"',
      'https://api.localhost', 'https://api.localhost/__rpx__/',
    ])
      expect(html).toContain(expected)
  })

  it('does not put relationships into a status bootstrap when they are absent', async () => {
    const html = await htmlOf(renderDashboardHtml({
      scope: 'site',
      bootstrap: { scope: 'site', status: { ...siteBootstrap.status, relationships: undefined } },
      sitePath: '/__rpx__',
    }))
    expect(html).not.toContain('\"relationships\":')
  })

  it('renders a Registration region from escaped formatted registration JSON', async () => {
    const html = await htmlOf(renderDashboardHtml({ scope: 'site', bootstrap: siteBootstrap, sitePath: '/__rpx__' }))

    expect(html).toContain('Registration')
    expect(html).toContain('data-region="registration"')
    expect(html).toContain('esc(JSON.stringify(registration, null, 2))')
    expect(html).toContain('\"registration\":{')
    expect(html).toContain('\"idleTimeoutMs\":1800000')
  })

  it('uses a shared idle label that reports active connections instead of elapsed idle time', async () => {
    const html = await htmlOf(renderDashboardHtml({ scope: 'site', bootstrap: siteBootstrap, sitePath: '/__rpx__' }))

    expect(html).toContain('function idleLabel(s)')
    expect(html).toContain("return active ? 'active' : fmtMs(s.idleMs)")
    expect(html).toContain('globalCell(s, idleLabel(s))')
    expect(html).toContain('setText(cells[7], idleLabel(s))')
    expect(html).toContain("fmtMs(s.uptimeMs) + ' / ' + idleLabel(s)")
  })

  it('polls process resources independently while the page is visible', async () => {
    const siteHtml = await htmlOf(renderDashboardHtml({ scope: 'site', bootstrap: siteBootstrap, sitePath: '/__rpx__' }))
    const globalHtml = await htmlOf(renderDashboardHtml({
      scope: 'global',
      bootstrap: { scope: 'global', status: { services: [], sharedPorts: [] } },
      sitePath: '/__rpx__',
    }))

    expect(siteHtml).toContain('<dt data-boot-hide>Resources</dt>')
    expect(siteHtml).toContain("return sitePath + '/resources.json'")
    expect(globalHtml).toContain('id="global-resources"')
    expect(globalHtml).toContain("return '/resources.json'")
    expect(globalHtml).not.toContain('<th>CPU</th>')
    for (const expected of [
      'RESOURCE_POLL_MS = 3000',
      'resourcePending',
      "document.addEventListener('visibilitychange', scheduleResourcePoll)",
      'value.cpuPercent.toFixed(1)',
      "' GiB'",
      "' MiB'",
      "' · stale'",
    ])
      expect(siteHtml).toContain(expected)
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

  it('keeps the site open-service link but removes in-page global detail navigation', async () => {
    const html = await htmlOf(renderDashboardHtml({
      scope: 'global',
      bootstrap: { scope: 'global', status: { services: [] } },
      sitePath: '/__rpx__',
    }))
    expect(html).toContain('data-field="open-link"')
    expect(html).not.toContain('data-action="back"')
    expect(html).not.toContain('fetch(statusUrl(_expandedUid))')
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
