import { describe, expect, it } from 'bun:test'
import { DASHBOARD_ICON } from '../src/dashboard-icon'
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
    createdAt: '2026-09-20T00:00:00.000Z',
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

  it('renders discovered upstream candidates with a switch control', async () => {
    const html = await htmlOf(renderDashboardHtml({
      scope: 'site',
      bootstrap: {
        scope: 'site',
        status: {
          ...siteBootstrap.status,
          upstreams: [
            { port: 5678, kind: 'other', selected: false, pinned: false },
            { port: 8000, kind: 'web', selected: true, pinned: true },
          ],
        },
      },
      sitePath: '/__rpx__',
    }))
    // The detail body is rendered client-side from the bootstrap DTO.
    expect(html).toContain('"upstreams":[{"port":5678,"kind":"other","selected":false,"pinned":false},{"port":8000,"kind":"web","selected":true,"pinned":true}]')
    expect(html).toContain('data-region="upstreams"')
    expect(html).toContain('data-upstream="')
    expect(html).toContain('data-upstream="auto"')
    expect(html).toContain('pin-upstream')
    // The panel hides the upstream controls for services the pin action cannot
    // target, hides the block in boot mode, and compares the real kind (`other`).
    expect(html).toContain('upstreamsEditable')
    expect(html).toContain('data-boot-hide')
    expect(html).toContain("current.kind === 'other'")
    expect(html).not.toContain("current.kind === 'unclear'")
    expect(html).toContain('The app port has not answered yet')
  })

  it('gates and renders upstream controls through the real client helpers', async () => {
    const html = await htmlOf(renderDashboardHtml({ scope: 'site', bootstrap: siteBootstrap, sitePath: '/__rpx__' }))
    const start = html.indexOf('// #region upstreams')
    const end = html.indexOf('// #endregion upstreams')
    expect(start).toBeGreaterThan(-1)
    expect(end).toBeGreaterThan(start)
    const esc = (value: unknown) => String(value).replace(/[&<>"']/g, char => (({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    } as Record<string, string>)[char] ?? char))
    const helpers = new Function('esc', `${html.slice(start, end)}\nreturn { upstreamsEditable, upstreamsRegionHtml, upstreamsSig }`)(esc) as {
      upstreamsEditable: (s: Record<string, unknown>) => boolean
      upstreamsRegionHtml: (s: Record<string, unknown>) => string
      upstreamsSig: (s: Record<string, unknown>) => string
    }
    const status = siteBootstrap.status
    const registration = status.registration

    // Only persistent managed single-backend definitions are editable.
    expect(helpers.upstreamsEditable(status)).toBe(true)
    expect(helpers.upstreamsEditable({ ...status, kind: 'static' })).toBe(false)
    expect(helpers.upstreamsEditable({ ...status, persistence: 'ephemeral' })).toBe(false)
    expect(helpers.upstreamsEditable({ ...status, registration: { ...registration, upstreamPort: 8000 } })).toBe(false)
    expect(helpers.upstreamsEditable({ ...status, registration: { ...registration, selfRegisters: true } })).toBe(false)
    expect(helpers.upstreamsEditable({ ...status, registration: { ...registration, listen: false } })).toBe(false)
    expect(helpers.upstreamsEditable({ ...status, registration: { ...registration, routes: [] } })).toBe(false)
    expect(helpers.upstreamsEditable({ ...status, registration: { ...registration, routes: [
      { path: '/', portEnv: 'PORT' }, { path: '/api', portEnv: 'PORT_API' },
    ] } })).toBe(false)
    expect(helpers.upstreamsEditable({ ...status, registration: { ...registration, routes: [{ path: '/', portEnv: 'PORT' }] } })).toBe(true)

    // Unpinned single candidate stays hidden; a lone pinned candidate keeps Auto.
    expect(helpers.upstreamsRegionHtml({ ...status, upstreams: [
      { port: 8000, kind: 'web', selected: true, pinned: false },
    ] })).toBe('')
    const singlePinned = helpers.upstreamsRegionHtml({ ...status, upstreams: [
      { port: 5678, kind: 'other', selected: true, pinned: true },
    ] })
    expect(singlePinned).toContain('data-boot-hide')
    expect(singlePinned).toContain('data-upstream="auto"')
    expect(singlePinned).toContain('your chosen port')
    expect(singlePinned).not.toContain('Proxy this port')
    expect(singlePinned).not.toContain('The other ports keep running')

    // Multiple candidates render switch controls and the watching hint only for
    // an unpinned, non-decisive selected port.
    const multi = helpers.upstreamsRegionHtml({ ...status, upstreams: [
      { port: 5678, kind: 'other', selected: true, pinned: false },
      { port: 8000, kind: 'web', selected: false, pinned: false },
    ] })
    expect(multi).toContain('This dev server listens on 2 HTTP ports.')
    expect(multi).toContain('The app port has not answered yet; rpx will prefer it when it does.')
    expect(multi).toContain('data-upstream="8000"')
    expect(multi).not.toContain('data-upstream="auto"')
    expect(multi).toContain('unclear')

    const pinnedMulti = helpers.upstreamsRegionHtml({ ...status, upstreams: [
      { port: 5678, kind: 'other', selected: true, pinned: true },
      { port: 8000, kind: 'web', selected: false, pinned: false },
    ] })
    expect(pinnedMulti).toContain('current · pinned')
    expect(pinnedMulti).toContain('your choice')
    expect(pinnedMulti).toContain('data-upstream="auto"')
    expect(pinnedMulti).not.toContain('The app port has not answered yet')

    const unselected = helpers.upstreamsRegionHtml({ ...status, upstreams: [
      { port: 5678, kind: 'other', selected: false, pinned: false },
      { port: 8000, kind: 'web', selected: false, pinned: false },
    ] })
    expect(unselected).toContain('rpx has not picked a port yet.')

    // The signature must change whenever the panel would need to re-render.
    expect(helpers.upstreamsSig({ upstreams: [
      { port: 5678, kind: 'other', selected: true, pinned: false },
      { port: 8000, kind: 'web', selected: false, pinned: false },
    ] })).toBe('5678:other:1:0,8000:web:0:0')
    expect(helpers.upstreamsSig({ upstreams: [
      { port: 5678, kind: 'other', selected: true, pinned: true },
      { port: 8000, kind: 'web', selected: false, pinned: false },
    ] })).toBe('5678:other:1:1,8000:web:0:0')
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

  it('renders a same-tab installation instructions link on the global dashboard', async () => {
    const html = await htmlOf(renderDashboardHtml({
      scope: 'global',
      bootstrap: { scope: 'global', status: { services: [] } },
      sitePath: '/__rpx__',
    }))

    expect(html).toContain('id="global-trust-link"')
    expect(html).toContain('href="/trust"')
    expect(html).toContain('>证书安装说明</a>')
    expect(html).not.toContain('id="global-trust-link" target="_blank"')
  })

  it('renders daemon version on global and daemon-owned site Dashboards', async () => {
    const globalHtml = await htmlOf(renderDashboardHtml({
      scope: 'global',
      bootstrap: { scope: 'global', status: { daemon: { version: '0.11.54-vuact.28' }, services: [], sharedPorts: [] } },
      sitePath: '/__rpx__',
    }))
    const siteHtml = await htmlOf(renderDashboardHtml({
      scope: 'site',
      bootstrap: { ...siteBootstrap, daemonVersion: '0.11.54-vuact.28' },
      sitePath: '/__rpx__',
    }))

    expect(globalHtml).toContain('<span id="global-daemon-version" class="daemon-version">rpx v0.11.54-vuact.28 · </span>')
    expect(globalHtml).toContain("setText(el('global-daemon-version'), status.daemon && status.daemon.version ? 'rpx v' + status.daemon.version + ' · ' : '')")
    expect(siteHtml).toContain('id="site-daemon-version"')
    expect(siteHtml).toContain('rpx v0.11.54-vuact.28')
  })

  it('renders a same-tab Home link to the management dashboard on a normal site page', async () => {
    const html = await htmlOf(renderDashboardHtml({
      scope: 'site',
      bootstrap: { ...siteBootstrap, managementUrl: 'https://127.0.0.1:7778/', daemonVersion: '0.11.54-vuact.28' },
      sitePath: '/__rpx__',
    }))

    const headerStart = html.indexOf('id="site-header"')
    const headerEnd = html.indexOf('</div>', headerStart)
    const header = html.slice(headerStart, headerEnd)
    expect(headerStart).toBeGreaterThanOrEqual(0)
    expect(header.indexOf('id="site-home-link"')).toBeLessThan(header.indexOf('id="site-daemon-version"'))
    expect(html).toContain('id="site-home-link"')
    expect(html).toContain('href="https://127.0.0.1:7778/"')
    expect(html).toContain('>Home</a>')
    expect(html).toContain('id="site-daemon-version"')
    expect(html).not.toContain('id="site-home-link" target="_blank"')
  })

  it('hides Home when no management URL is available', async () => {
    const html = await htmlOf(renderDashboardHtml({
      scope: 'site',
      bootstrap: { ...siteBootstrap, daemonVersion: '0.11.54-vuact.28' },
      sitePath: '/__rpx__',
    }))

    expect(html).toContain('id="site-header"')
    expect(html).toContain('id="site-daemon-version"')
    expect(html).not.toContain('id="site-home-link"')
  })

  it('hides Home in boot mode', async () => {
    const html = await htmlOf(renderDashboardHtml({
      scope: 'site',
      bootstrap: { ...siteBootstrap, managementUrl: 'https://127.0.0.1:7778/', daemonVersion: '0.11.54-vuact.28' },
      sitePath: '/__rpx__',
      boot: true,
    }))

    expect(html).toContain('id="site-header"')
    expect(html).toContain('id="site-daemon-version"')
    expect(html).not.toContain('id="site-home-link"')
  })

  it('does not render site Home navigation on the global dashboard', async () => {
    const html = await htmlOf(renderDashboardHtml({
      scope: 'global',
      bootstrap: { scope: 'global', status: { services: [] }, managementUrl: 'https://127.0.0.1:7778/' },
      sitePath: '/__rpx__',
    }))

    expect(html).not.toContain('id="site-home-link"')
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

  it('renders public URL, compact CWD, and a safe open-service action in global rows', async () => {
    const cwd = '/data00/home/dev/oneteam_workspaces/1234567890/workdir/apps/configuration'
    const html = await htmlOf(renderDashboardHtml({
      scope: 'global',
      bootstrap: {
        scope: 'global',
        status: { services: [{ ...siteBootstrap.status, publicUrl: 'https://192.0.2.10:8215', cwd }] },
      },
      sitePath: '/__rpx__',
    }))

    expect(html).toContain('<th>Public URL</th><th>CWD</th>')
    expect(html).toContain('<th>Actions</th>')
    expect(html).toContain('function compactPath(value, max)')
    expect(html).toContain('class="cwd-path" title="')
    expect(html).toContain('class="open-service-button"')
    expect(html).toContain('target="_blank" rel="noopener noreferrer"')
    expect(html).toContain('function safePublicUrl(value)')
    expect(html).toContain("url.protocol !== 'http:' && url.protocol !== 'https:'")
    expect(html).toContain('renderRowActions(cells[12], s)')
    expect(html).toContain('patchDashboardCell(cells[index], dashboardUrl)')
    expect(html).not.toContain('row.replaceWith(next)')
    expect(html).toContain('"publicUrl":"https://192.0.2.10:8215"')
    expect(html).toContain(`"cwd":"${cwd}"`)
  })

  it('renders lifecycle buttons on every global row that reports a capability', async () => {
    const running = { ...siteBootstrap.status, capabilities: { canStart: false, canRestart: true, canStop: true, canTailLogs: true } }
    const sleeping = { ...siteBootstrap.status, uid: 'd'.repeat(32), state: 'sleeping', pid: null, capabilities: { canStart: true, canRestart: false, canStop: false, canTailLogs: true } }
    const staticRow = { ...siteBootstrap.status, uid: 'e'.repeat(32), kind: 'static', state: 'active', capabilities: { canStart: false, canRestart: false, canStop: false, canTailLogs: false } }
    const html = await htmlOf(renderDashboardHtml({
      scope: 'global',
      bootstrap: { scope: 'global', status: { services: [running, sleeping, staticRow] } },
      sitePath: '/__rpx__',
    }))

    // Buttons carry the verb the action endpoint expects and are real buttons.
    expect(html).toContain('function rowActionsHtml(s)')
    expect(html).toContain('<button type="button" class="row-action" data-action="start">Start</button>')
    expect(html).toContain('<button type="button" class="row-action" data-action="restart">Restart</button>')
    expect(html).toContain('<button type="button" class="row-action" data-action="stop">Stop</button>')
    // A row with no capability and no public URL falls back to a placeholder.
    expect(html).toContain("if (!buttons && !open && !local) return '—'")
    // Clicking is delegated once, because rows are reconciled in place.
    expect(html).toContain("actionsBody.addEventListener('click', onRowActionClick)")
    expect(html).toContain("button.closest('td.actions-cell')")
    // Row actions post the same guarded request as the detail panel.
    expect(html).toContain("fetch(actionUrl(s.uid, verb), { method: 'POST', headers: { 'X-RPX-Action': '1' } })")
  })

  it('keeps the global table from reflowing when timer text changes', async () => {
    const html = await htmlOf(renderDashboardHtml({
      scope: 'global',
      bootstrap: { scope: 'global', status: { services: [siteBootstrap.status] } },
      sitePath: '/__rpx__',
    }))

    // Fixed layout + explicit column widths: a duration that gains a digit can
    // no longer widen its column and shift everything to its right.
    expect(html).toContain('#services-table { table-layout: fixed }')
    expect(html).toContain('<colgroup>')
    expect(html).toContain('<col style="width: 7.5rem">')
    expect(html).toContain('#services-table th, #services-table td { overflow: hidden; text-overflow: ellipsis }')
    // Timer cells use tabular numerals so digits do not change width.
    expect(html).toContain('.num { font-variant-numeric: tabular-nums }')
    expect(html).toContain('<td class="num">')
    // Feedback is a fixed overlay, never inserted into the table flow.
    expect(html).toContain('.toast {')
    expect(html).toContain('position: fixed')
    expect(html).toContain('<div id="toast" class="toast" role="status" aria-live="polite" hidden></div>')
    expect(html).toContain('function showToast(message, isError)')
  })

  it('formats registration time in global rows and site details with a stable fallback', async () => {
    const globalHtml = await htmlOf(renderDashboardHtml({
      scope: 'global',
      bootstrap: { scope: 'global', status: { services: [siteBootstrap.status] } },
      sitePath: '/__rpx__',
    }))
    const siteHtml = await htmlOf(renderDashboardHtml({
      scope: 'site',
      bootstrap: siteBootstrap,
      sitePath: '/__rpx__',
    }))

    expect(globalHtml).toContain('<th>Registered</th>')
    expect(globalHtml).toContain('function fmtRegistrationTime(value)')
    expect(globalHtml).toContain('globalCell(s, fmtRegistrationTime(s.createdAt))')
    expect(globalHtml).toContain('setText(globalCellNode(cells[11]), fmtRegistrationTime(s.createdAt))')
    expect(globalHtml).toContain('renderRowActions(cells[12], s)')
    expect(siteHtml).toContain('<dt data-boot-hide>Registered</dt><dd data-field="registered" data-boot-hide>')
    expect(siteHtml).toContain('fmtRegistrationTime(s.createdAt)')
    expect(siteHtml).toContain("setText(field(detail, 'registered'), fmtRegistrationTime(s.createdAt))")
    expect(siteHtml).toContain("return '—'")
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

  it('renders resolved dependency status dots and actions before relationships', async () => {
    const html = await htmlOf(renderDashboardHtml({ scope: 'site', bootstrap: siteBootstrap, sitePath: '/__rpx__' }))

    expect(html).toContain("'<span class=\"relationship-state\"><span class=\"dot ' + esc(target.state) + '\"></span>' + esc(target.state) + '</span>' + actions + '</li>'")

    const detailHtmlStart = html.indexOf('function detailHtml(s)')
    const detailHtmlEnd = html.indexOf('function field(detail, name)', detailHtmlStart)
    const detailHtml = html.slice(detailHtmlStart, detailHtmlEnd)
    expect(detailHtml.indexOf('actionsRegionHtml(s)')).toBeLessThan(detailHtml.indexOf('relationshipsRegionHtml(s.relationships)'))

    const unresolvedStart = html.indexOf('html += unresolved.map(function (dependency) {')
    const unresolvedEnd = html.indexOf("}).join('') + '</ul>'", unresolvedStart)
    const unresolvedHtml = html.slice(unresolvedStart, unresolvedEnd)
    expect(unresolvedHtml).toContain("'<span class=\"relationship-state\">' + esc(dependency.state) + '</span></li>'")
    expect(unresolvedHtml).not.toContain('class=\"dot ')
  })

  it('prefills the dependency alias from the only unbound env alias', async () => {
    const html = await htmlOf(renderDashboardHtml({ scope: 'site', bootstrap: siteBootstrap, sitePath: '/__rpx__' }))

    expect(html).toContain('var latestUnboundAliases = []')
    expect(html).toContain('latestUnboundAliases = unboundAliasesOf(s)')
    expect(html).toContain('var hints = latestUnboundAliases || []')
    // One unbound alias is prefillable; several become a datalist of choices.
    expect(html).toContain('var aliasValue = hints.length === 1 ? esc(hints[0]) : \'\'')
    // Per-row ids: a fixed id would repeat and every input would bind to the
    // first row's (possibly stale) candidates.
    expect(html).toContain("var listId = 'dep-alias-options-' + (++aliasListSeq)")
    expect(html).toContain(`'<datalist id="' + listId + '">'`)
    expect(html).not.toContain('<datalist id="dep-alias-options">')
    expect(html).toContain('Prefilled with the only unbound env alias')
  })

  it('decides what to do with edits the server has not confirmed yet', async () => {
    const html = await htmlOf(renderDashboardHtml({ scope: 'site', bootstrap: siteBootstrap, sitePath: '/__rpx__' }))
    // The reconcile decision is pure and marked, so it can be driven here
    // instead of pinning the shape of the client script.
    const start = html.indexOf('// #region reconcile')
    const end = html.indexOf('// #endregion reconcile')
    expect(start).toBeGreaterThan(-1)
    expect(end).toBeGreaterThan(start)
    const plan = new Function(`${html.slice(start, end)}\nreturn reconcilePlan`)() as (
      server: Record<string, boolean>,
      edits: Record<string, { selector: string | null, until: number }>,
      now: number,
    ) => Array<{ alias: string, op: string, selector?: string }>

    const bound = (alias: string, selector: string | null, until: number) => ({ [alias]: { selector, until } })

    // Unconfirmed bind renders the placeholder; a confirmed one is dropped from
    // local state; an expired one stops being our problem.
    expect(plan({}, bound('x', 'cwd:/a#b', 100), 50)).toEqual([{ alias: 'x', op: 'render', selector: 'cwd:/a#b' }])
    expect(plan({ x: true }, bound('x', 'cwd:/a#b', 100), 50)).toEqual([{ alias: 'x', op: 'confirm' }])
    expect(plan({}, bound('x', 'cwd:/a#b', 100), 200)).toEqual([{ alias: 'x', op: 'drop' }])

    // A pending unbind hides the row while the server still lists it, and hands
    // the alias back once the server agrees or the wait expires.
    expect(plan({ x: true }, bound('x', null, 100), 50)).toEqual([{ alias: 'x', op: 'hide' }])
    expect(plan({}, bound('x', null, 100), 50)).toEqual([{ alias: 'x', op: 'restore' }])
    expect(plan({ x: true }, bound('x', null, 100), 200)).toEqual([{ alias: 'x', op: 'restore' }])

    // The last intent wins: rebinding after an unbind leaves one entry, so the
    // two can never cancel each other out.
    const rebind = { x: { selector: 'cwd:/a#b', until: 100 } }
    expect(plan({}, rebind, 50)).toEqual([{ alias: 'x', op: 'render', selector: 'cwd:/a#b' }])
  })

  it('reads the server view from the DTO, not from the rendered rows', async () => {
    const html = await htmlOf(renderDashboardHtml({ scope: 'site', bootstrap: siteBootstrap, sitePath: '/__rpx__' }))
    // An unresolved selector renders for the same alias, so scanning the DOM
    // would look like a confirmation and drop the pending entry immediately.
    expect(html).toContain("var bound = ((s && s.relationships) || {}).dependencies || []")
    expect(html).toContain('var serverAliases = Object.create(null)')
    expect(html).toContain('var pendingEdits = Object.create(null)')
    // Aliases are user text and may be any letter run, including constructor.
    expect(html).toContain('data-dep-unresolved')
    expect(html).toContain('depResultTimer = setTimeout(function () { node.textContent = \'\'; depResultTimer = 0 }, 2000)')
    // A service that stopped being editable has no list to annotate.
    expect(html).toContain('if (!next) return')
  })

  it('aligns the row caption with the code chips', async () => {
    const html = await htmlOf(renderDashboardHtml({ scope: 'site', bootstrap: siteBootstrap, sitePath: '/__rpx__' }))
    // `.meta` carries a block caption margin; inside a row it must not offset.
    expect(html).toContain('.relationship-row > .meta { margin-top: 0 }')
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
    expect(html).toContain('setText(globalCellNode(cells[9]), idleLabel(s))')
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

describe('dashboard RPX artwork', () => {
  const expectedPaths = [
    'M1 3H7.2C11 3 12.8 5 12.8 7.4C12.8 9.3 11.7 10.7 9.9 11.4L13.8 17H9.7L6.4 12H4.2V17H1Z M4.2 5.8V9.3H7C8.7 9.3 9.5 8.7 9.5 7.55C9.5 6.4 8.7 5.8 7 5.8Z',
    'M15 3H21.5C25.6 3 27.5 5.2 27.5 7.75C27.5 10.5 25.5 12.5 21.4 12.5H18.3V17H15Z M18.3 5.8V9.7H21.1C23.1 9.7 24.1 9.1 24.1 7.75C24.1 6.4 23.1 5.8 21.1 5.8Z',
    'M28.6 3H32.5L35.7 7.8L38.9 3H42.8L37.7 9.8L43.2 17H39.1L35.7 11.9L32.3 17H28.3L33.6 9.8Z',
  ]

  function pathsOf(svg: string): string[] {
    return Array.from(svg.matchAll(/<path\b[^>]*\bd="([^"]+)"/g), match => match[1])
  }

  it('provides a transparent blue wordmark and a blue square favicon with identical RPX outlines', async () => {
    const logo = await Bun.file(new URL('../src/rpx-logo.svg', import.meta.url)).text()
    const favicon = await Bun.file(new URL('../src/rpx-favicon.svg', import.meta.url)).text()

    expect(logo).toContain('viewBox="0 0 44 20"')
    expect(logo).toContain('<g fill="#2563EB" fill-rule="evenodd">')
    expect(logo).not.toMatch(/<rect\b/)
    expect(favicon).toContain('viewBox="0 0 48 48"')
    expect(favicon).toContain('<rect width="48" height="48" rx="8" fill="#2563EB"/>')
    expect(favicon).toContain('<g fill="#FFFFFF" fill-rule="evenodd" transform="translate(2 14)">')
    expect(pathsOf(logo)).toEqual(expectedPaths)
    expect(pathsOf(favicon)).toEqual(expectedPaths)
  })

  it('decodes the data URI to the standalone, self-contained blue RPX favicon', async () => {
    const prefix = 'data:image/svg+xml,'
    expect(DASHBOARD_ICON.startsWith(prefix)).toBe(true)
    const svg = decodeURIComponent(DASHBOARD_ICON.slice(prefix.length))
    const favicon = await Bun.file(new URL('../src/rpx-favicon.svg', import.meta.url)).text()
    const logo = await Bun.file(new URL('../src/rpx-logo.svg', import.meta.url)).text()

    expect(svg).toBe(favicon.trim())
    expect(svg).toMatch(/^<svg\b[^>]*xmlns="http:\/\/www\.w3\.org\/2000\/svg"/)
    expect(svg).toContain('fill="#2563EB"')
    expect(pathsOf(svg)).toEqual(expectedPaths)
    for (const artwork of [logo, svg]) {
      // The namespace is the only URL; all visible letters are inline outlines.
      expect(artwork.replace('xmlns="http://www.w3.org/2000/svg"', '')).not.toMatch(/https?:|\/\/|url\s*\(|(?:href|src)\s*=|<\s*(?:text|image|use|style|script|foreignObject)\b|font/i)
    }
  })

  it('inlines the same favicon on global, site, custom-prefix, and boot dashboards', async () => {
    const pages = [
      renderDashboardHtml({ scope: 'global', bootstrap: { scope: 'global', status: { services: [] } }, sitePath: '/__rpx__' }),
      renderDashboardHtml({ scope: 'site', bootstrap: siteBootstrap, sitePath: '/__rpx__' }),
      renderDashboardHtml({ scope: 'site', bootstrap: siteBootstrap, sitePath: '/__panel__' }),
      renderDashboardHtml({ scope: 'site', bootstrap: siteBootstrap, sitePath: '/__rpx__', boot: true }),
    ]
    for (const page of pages) {
      const html = await htmlOf(page)
      const iconUri = html.match(/<link rel="icon" type="image\/svg\+xml" href="([^"]+)">/)?.[1]
      expect(iconUri).toBe(DASHBOARD_ICON)
      expect(html).not.toContain('<link rel="icon" href="data:,">')
    }
  })
})
