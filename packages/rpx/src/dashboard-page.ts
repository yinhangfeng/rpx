/**
 * Server-rendered dashboard UI: one dependency-free HTML file with inline CSS
 * and vanilla JS, in the spirit of `site-splash.ts`. The server inlines a
 * JSON bootstrap (`window.__RPX__`); afterwards the page only uses fetch/SSE
 * and keeps working across daemon restarts.
 */
import { escapeHtml } from './site-splash'
import type { GlobalStatusDto, SiteStatusDto } from './dashboard-status'

export type DashboardScope = 'site' | 'global'

export interface RenderDashboardOptions {
  scope: DashboardScope
  /** Initial data; the page keeps itself fresh via fetch/SSE afterwards. */
  bootstrap: unknown
  /** Reserved site prefix (site scope only; validated, safe charset). */
  sitePath: string
}

const STYLE = `
  :root { color-scheme: dark }
  * { box-sizing: border-box }
  body {
    margin: 0; min-height: 100vh; padding: 1.25rem;
    font: 13px/1.5 ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif;
    background: #0b0c0f; color: #e7e9ee;
  }
  h1 { font-size: 1.05rem; margin: 0; font-weight: 600 }
  h2 { font-size: .85rem; margin: 1.25rem 0 .5rem; color: #9aa1ad; text-transform: uppercase; letter-spacing: .04em }
  a { color: #8ab4f8; text-decoration: none }
  code, pre {
    font: 12px/1.45 ui-monospace, SFMono-Regular, Menlo, monospace; color: #cbd2dc;
  }
  code { background: #16181d; padding: .1rem .35rem; border-radius: 4px }
  .meta { color: #9aa1ad; margin-top: .25rem }
  .table-wrap { overflow-x: auto; border: 1px solid #23262d; border-radius: 8px }
  table { border-collapse: collapse; width: 100%; white-space: nowrap }
  th, td { text-align: left; padding: .45rem .7rem; border-bottom: 1px solid #1c1f26 }
  th { color: #9aa1ad; font-weight: 500; background: #101216; position: sticky; top: 0 }
  tr.service-row { cursor: pointer }
  tr.service-row:hover { background: #12151b }
  .dot { display: inline-block; width: 9px; height: 9px; border-radius: 50%; margin-right: .4rem }
  .dot.running, .dot.active { background: #4ade80 }
  .dot.sleeping { background: #6b7280 }
  .dot.starting { background: #facc15 }
  .dot.failed { background: #f87171 }
  .detail { padding: 1rem; border: 1px solid #23262d; border-radius: 8px; background: #101216; max-width: 980px }
  .kv { display: grid; grid-template-columns: 130px 1fr; gap: .3rem .75rem; margin: .75rem 0 }
  .kv dt { color: #9aa1ad }
  .kv dd { margin: 0; overflow-wrap: anywhere }
  .actions { display: flex; gap: .5rem; margin: .75rem 0 }
  button {
    background: #1d2230; color: #e7e9ee; border: 1px solid #323846; border-radius: 6px;
    padding: .35rem .8rem; font: inherit; cursor: pointer;
  }
  button:hover { border-color: #4a5264 }
  button:disabled { opacity: .4; cursor: default }
  .result { margin: .5rem 0; color: #9aa1ad; min-height: 1.2em }
  .result.error { color: #f87171 }
  pre.log {
    margin: .5rem 0 0; padding: .75rem; height: 320px; overflow: auto;
    background: #0a0b0e; border: 1px solid #23262d; border-radius: 8px; white-space: pre-wrap;
  }
  .env-table td:first-child { color: #8ab4f8 }
  .hidden { display: none }
`

/** Escape `<` so JSON embedded in <script> cannot close the script tag. */
function safeBootstrapJson(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(new RegExp('\\u2028', 'g'), '\\u2028')
    .replace(new RegExp('\\u2029', 'g'), '\\u2029')
}

const APP_SCRIPT = `
(function () {
  'use strict'
  var boot = window.__RPX__
  var scope = boot.scope
  var sitePath = boot.sitePath
  var POLL_MS = 2500
  var MAX_LOG_LINES = 5000
  var pollTimer = null
  var logSource = null

  function el(id) { return document.getElementById(id) }
  function esc(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;')
  }
  function fmtMs(ms) {
    if (ms == null) return '-'
    var s = Math.floor(ms / 1000)
    var d = Math.floor(s / 86400); s -= d * 86400
    var h = Math.floor(s / 3600); s -= h * 3600
    var m = Math.floor(s / 60); s -= m * 60
    return (d ? d + 'd ' : '') + (h || d ? h + 'h ' : '') + (m || h || d ? m + 'm ' : '') + s + 's'
  }
  function statusUrl(uid) {
    if (scope === 'global') return uid ? '/api/sites/' + encodeURIComponent(uid) + '/status.json' : '/status.json'
    return sitePath + '/status.json'
  }
  function actionUrl(uid, verb) {
    return scope === 'global'
      ? '/api/sites/' + encodeURIComponent(uid) + '/action/' + verb
      : sitePath + '/action/' + verb
  }
  function logUrl(uid) {
    return scope === 'global' ? '/api/sites/' + encodeURIComponent(uid) + '/log' : sitePath + '/log'
  }

  function capabilities(s) {
    var c = s.capabilities || {}
    return '<div class="actions">'
      + (c.canStart ? '<button data-action="start">Start</button>' : '')
      + (c.canRestart ? '<button data-action="restart">Restart</button>' : '')
      + (c.canStop ? '<button data-action="stop">Stop</button>' : '')
      + '</div><div class="result"></div>'
  }

  function envRows(s) {
    if (!s.env || !Object.keys(s.env).length) return '<p class="meta">—</p>'
    var rows = Object.keys(s.env).sort().map(function (k) {
      return '<tr><td>' + esc(k) + '</td><td>' + esc(s.env[k]) + '</td></tr>'
    }).join('')
    return '<table class="env-table"><tbody>' + rows + '</tbody></table>'
  }

  function renderDetail(s) {
    var a = s.activity || {}
    return '<div class="detail" id="site-detail" data-uid="' + esc(s.uid) + '">'
      + '<h1>' + esc(s.id || s.host || s.uid.slice(0, 8)) + '</h1>'
      + '<p class="meta">' + esc(s.publicUrl || (s.host ? 'https://' + s.host : '')) + '</p>'
      + '<dl class="kv">'
      + '<dt>State</dt><dd><span class="dot ' + esc(s.state) + '"></span>' + esc(s.state) + (s.error ? ' — ' + esc(s.error) : '') + '</dd>'
      + '<dt>PID</dt><dd>' + esc(s.pid == null ? '-' : s.pid) + '</dd>'
      + '<dt>Uptime / idle</dt><dd>' + fmtMs(s.uptimeMs) + ' / ' + fmtMs(s.idleMs) + '</dd>'
      + '<dt>Upstream</dt><dd>' + esc(s.upstream || s.upstreamPort || '-') + '</dd>'
      + '<dt>Command</dt><dd><code>' + esc((s.command || []).join(' ')) + '</code></dd>'
      + '<dt>CWD</dt><dd><code>' + esc(s.cwd || '-') + '</code></dd>'
      + '<dt>Connections</dt><dd>HTTP ' + esc(a.activeHttp || 0) + ' · WS ' + esc(a.activeWebSockets || 0) + '</dd>'
      + '</dl>'
      + '<h2>Environment</h2>' + envRows(s)
      + (s.capabilities && (s.capabilities.canStart || s.capabilities.canRestart || s.capabilities.canStop) ? '<h2>Actions</h2>' + capabilities(s) : '')
      + (s.capabilities && s.capabilities.canTailLogs ? '<h2>Logs</h2><pre class="log" id="log-region"></pre>' : '')
      + '</div>'
  }

  function bindDetail(container, s) {
    container.querySelectorAll('button[data-action]').forEach(function (button) {
      button.addEventListener('click', function () {
        var result = container.querySelector('.result')
        result.className = 'result'; result.textContent = '…'
        fetch(actionUrl(s.uid, button.dataset.action), { method: 'POST', headers: { 'X-RPX-Action': '1' } })
          .then(async function (res) {
            var body = await res.text()
            if (!res.ok) { result.className = 'result error'; result.textContent = body; return }
            result.className = 'result'; result.textContent = 'ok'
            refresh()
          })
          .catch(function (err) { result.className = 'result error'; result.textContent = String(err) })
      })
    })
  }

  function tailLogs(s) {
    if (logSource) { logSource.close(); logSource = null }
    var region = el('log-region')
    if (!region || !(s.capabilities && s.capabilities.canTailLogs)) return
    var lines = 0
    var source = new EventSource(logUrl(s.uid))
    logSource = source
    source.onmessage = function (event) {
      var atBottom = region.scrollTop + region.clientHeight >= region.scrollHeight - 4
      var span = document.createElement('span')
      span.textContent = event.data.endsWith('\\n') ? event.data : event.data + '\\n'
      region.appendChild(span)
      lines += 1
      if (lines > MAX_LOG_LINES && region.firstChild) region.removeChild(region.firstChild)
      if (atBottom) region.scrollTop = region.scrollHeight
    }
    source.onerror = function () { /* EventSource auto-reconnects */ }
  }

  function renderSite(s) {
    var container = el('detail-container')
    if (!container) return
    var hadLog = !!el('log-region')
    container.innerHTML = renderDetail(s)
    bindDetail(container, s)
    if (s.capabilities && s.capabilities.canTailLogs && !hadLog) tailLogs(s)
  }

  function renderGlobal(status) {
    var body = el('services-body')
    body.innerHTML = (status.services || []).map(function (s) {
      return '<tr class="service-row" data-uid="' + esc(s.uid) + '">'
        + '<td><span class="dot ' + esc(s.state) + '"></span></td>'
        + '<td>' + esc(s.id || '') + '</td>'
        + '<td>' + esc(s.host) + '</td>'
        + '<td>' + esc(s.kind) + '</td>'
        + '<td>' + esc(s.upstream || (s.listener && s.listener.resolvedPort) || '-') + '</td>'
        + '<td>' + esc(s.pid == null ? '-' : s.pid) + '</td>'
        + '<td>' + fmtMs(s.uptimeMs) + '</td>'
        + '<td>' + fmtMs(s.idleMs) + '</td>'
        + '<td>' + esc((s.activity || {}).activeHttp || 0) + '/' + esc((s.activity || {}).activeWebSockets || 0) + '</td>'
        + '</tr>'
    }).join('')
    var meta = el('global-meta')
    if (meta) meta.textContent = (status.services || []).length + ' services · '
      + (status.sharedPorts || []).join(', ')
  }

  function refresh() {
    fetch(statusUrl(scope === 'site' ? null : expandedUid()), { headers: { 'Accept': 'application/json' } })
      .then(function (res) { return res.json() })
      .then(function (status) {
        if (scope === 'global') {
          renderGlobal(status)
          if (expandedUid()) {
            var s = (status.services || []).find(function (item) { return item.uid === expandedUid() })
            if (s) renderSite(s)
          }
        } else {
          renderSite(status)
        }
      })
      .catch(function () { /* keep last good render */ })
  }

  var _expandedUid = null
  function expandedUid() { return _expandedUid }

  function schedulePoll() {
    if (pollTimer) clearInterval(pollTimer)
    pollTimer = setInterval(function () {
      if (!document.hidden) refresh()
    }, POLL_MS)
  }

  document.addEventListener('click', function (event) {
    if (scope !== 'global') return
    var row = event.target.closest && event.target.closest('tr.service-row')
    if (!row) return
    _expandedUid = _expandedUid === row.dataset.uid ? null : row.dataset.uid
    if (!_expandedUid) { el('detail-container').innerHTML = ''; return }
    fetch(statusUrl(_expandedUid)).then(function (r) { return r.json() }).then(renderSite)
  })

  // First paint from the bootstrap, then take over with polling.
  if (scope === 'global') { renderGlobal(boot.status); schedulePoll() }
  else { renderSite(boot.status); schedulePoll() }
})()
`

export function renderDashboardHtml(options: RenderDashboardOptions): Response {
  const { scope, bootstrap, sitePath } = options
  const statusLiteral = scope === 'global' ? '/status.json' : `${sitePath}/status.json`
  const bootstrapWithMeta = { ...(bootstrap as Record<string, unknown>), scope, sitePath }
  const globalSection = scope === 'global'
    ? `
    <h1>rpx dashboard</h1>
    <p class="meta" id="global-meta"></p>
    <h2>Services</h2>
    <div class="table-wrap">
      <table id="services-table">
        <thead><tr><th></th><th>ID</th><th>Host</th><th>Kind</th><th>Upstream / port</th><th>PID</th><th>Uptime</th><th>Idle</th><th>HTTP/WS</th></tr></thead>
        <tbody id="services-body"></tbody>
      </table>
    </div>
    <div id="detail-container"></div>`
    : `<div id="detail-container"></div>`

  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>rpx dashboard</title>
<style>${STYLE}</style>
</head>
<body>
${globalSection}
<!-- status endpoint: ${escapeHtml(statusLiteral)} -->
<script>
window.__RPX__ = ${safeBootstrapJson(bootstrapWithMeta)}
</script>
<script>${APP_SCRIPT}</script>
</body>
</html>`

  return new Response(html, {
    status: 200,
    headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' },
  })
}

const TRUST_STYLE = STYLE

export function renderTrustPage(input: { caUrl: string; managementUrls: string[] }): Response {
  const urls = input.managementUrls.length
    ? `<p class="meta">Console: ${input.managementUrls.map(u => `<a href="${escapeHtml(u)}">${escapeHtml(u)}</a>`).join(' ')}</p>`
    : ''
  const body = `
  <main class="detail" style="max-width: 720px">
    <h1>Trust the rpx local CA</h1>
    ${urls}
    <p>Download the certificate: <a href="${escapeHtml(input.caUrl)}">${escapeHtml(input.caUrl)}</a></p>
    <h2>iOS</h2>
    <p>Open the link in Safari, allow the profile download, then enable it under
    Settings → General → VPN &amp; Device Management. Finally turn on full trust
    under Settings → General → About → Certificate Trust Settings.</p>
    <h2>Android</h2>
    <p>Download the PEM, then Settings → Security → Encryption &amp; credentials
    → Install a certificate → CA certificate. Browsers on Android may still
    require per-app user-cert opt-in.</p>
    <h2>macOS</h2>
    <p>Open the file in Keychain Access, double-click the rpx certificate,
    expand Trust, set "When using this certificate" to Always Trust.</p>
    <h2>Linux</h2>
    <p>On Fedora/RHEL: <code>sudo cp rpx.crt /etc/pki/ca-trust/source/anchors/ &amp;&amp; sudo update-ca-trust extract</code>.
    On Debian/Ubuntu: copy to <code>/usr/local/share/ca-certificates/</code> and run <code>sudo update-ca-certificates</code>.</p>
    <h2>Windows</h2>
    <p><code>certutil -addstore -user Root rpx.crt</code>, or double-click the
    file → Install Certificate → Current User → Trusted Root Certification Authorities.</p>
  </main>`

  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Trust rpx CA</title>
<style>${TRUST_STYLE}</style>
</head>
<body>${body}</body>
</html>`

  return new Response(html, {
    status: 200,
    headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' },
  })
}

export type { GlobalStatusDto, SiteStatusDto }
