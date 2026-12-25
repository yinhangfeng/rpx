/**
 * Server-rendered dashboard UI: one dependency-free HTML file with inline CSS
 * and vanilla JS, in the spirit of `site-splash.ts`. The server inlines a
 * JSON bootstrap (`window.__RPX__`); afterwards the page only uses fetch/SSE
 * and keeps working across daemon restarts.
 */
import { DASHBOARD_ICON } from './dashboard-icon'
import type { GlobalStatusDto, SiteStatusDto } from './dashboard-status'
import { escapeHtml } from './site-splash'

export type DashboardScope = 'site' | 'global'

export interface RenderDashboardOptions {
  scope: DashboardScope
  /** Initial data; the page keeps itself fresh via fetch/SSE afterwards. */
  bootstrap: unknown
  /** Reserved site prefix (site scope only; validated, safe charset). */
  sitePath: string
  /**
   * Boot (interstitial) mode, site scope only: the page stands in for the app
   * while its dev server starts — a status banner sits above the detail card,
   * incidental fields are hidden, and the page redirects to the app (the
   * bootstrap's `returnTo`, default `/`) as soon as the service is running.
   */
  boot?: boolean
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
  .daemon-version { font-weight: 500 }
  .site-header { display: inline-flex; align-items: center; gap: .75rem; margin: 0 0 12px }
  .site-home-link {
    display: inline-flex; align-items: center; min-height: 32px; padding: 0 12px;
    border: 1px solid #334155; border-radius: 8px; color: #cbd5e1; text-decoration: none;
  }
  .site-home-link:hover { border-color: #64748b; color: #f8fafc }
  .global-trust-link { margin-left: .5rem; font-size: .9em }
  .table-wrap { overflow-x: auto; border: 1px solid #23262d; border-radius: 8px }
  table { border-collapse: collapse; width: 100%; white-space: nowrap }
  th, td { text-align: left; padding: .45rem .7rem; border-bottom: 1px solid #1c1f26 }
  th { color: #9aa1ad; font-weight: 500; background: #101216; position: sticky; top: 0 }
  /* The Uptime/Idle columns tick on every poll. Under the default auto table
    layout a duration that gains a digit widens its column and shifts every
    column to its right, so the whole list jumps while the user is reading it.
    Fixed layout takes column widths from the colgroup and ignores content;
    tabular numerals keep the digits themselves from jittering. */
  #services-table { table-layout: fixed }
  #services-table th, #services-table td { overflow: hidden; text-overflow: ellipsis }
  #services-table .service-row-link, #services-table .cwd-path {
    overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  }
  #services-table .cwd-path { max-width: 100% }
  .num { font-variant-numeric: tabular-nums }
  tr.service-row a { display: block; color: inherit; text-decoration: none }
  tr.service-row:hover { background: #12151b }
  .row-actions { display: flex; align-items: center; gap: .3rem }
  /* Four controls (Start/Restart/Stop + Open + Local) do not fit on one line in
    a fixed-width column; wrapping keeps the last one clickable. */
  td.actions-cell { white-space: normal }
  td.actions-cell .open-service-button { margin-left: .3rem }
  .row-action { padding: .15rem .45rem; font-size: 11px; white-space: nowrap; border-radius: 5px }
  .open-service-button {
    display: inline-flex !important; align-items: center; padding: .2rem .55rem;
    border: 1px solid #323846; border-radius: 6px; color: #8ab4f8 !important;
  }
  .open-service-button:hover { border-color: #4a5264 }
  .open-service-button.local-link { color: #9aa1ad !important }
  .url-line { display: block }
  .url-line.local-url { color: #9aa1ad; font-size: .92em }
  .meta-local { margin-left: .5rem; color: #9aa1ad }
  /* Row-action feedback is a fixed overlay so it can never reflow the table. */
  .toast {
    position: fixed; right: 1.25rem; bottom: 1.25rem; z-index: 10;
    max-width: min(60ch, 90vw); padding: .6rem .9rem;
    background: #16181d; border: 1px solid #323846; border-radius: 8px;
    box-shadow: 0 8px 24px rgba(0, 0, 0, .45); color: #cbd2dc;
    overflow-wrap: anywhere;
  }
  .toast.error { border-color: #7f2d2d; color: #fca5a5 }
  .dot { display: inline-block; width: 9px; height: 9px; border-radius: 50%; margin-right: .4rem }
  .dot.running, .dot.active { background: #4ade80 }
  .dot.sleeping { background: #6b7280 }
  .dot.starting { background: #facc15 }
  .dot.failed { background: #f87171 }
  .detail { padding: 1rem; border: 1px solid #23262d; border-radius: 8px; background: #101216; max-width: 980px }
  .kv { display: grid; grid-template-columns: 130px 1fr; gap: .3rem .75rem; margin: .75rem 0 }
  .kv dt { color: #9aa1ad }
  .kv dd { margin: 0; overflow-wrap: anywhere }
  .back { margin: 0 0 .5rem }
  .open-link { margin-right: .5rem }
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
    margin: .5rem 0 0; padding: .75rem; height: clamp(360px, 60vh, 800px); overflow: auto;
    background: #0a0b0e; border: 1px solid #23262d; border-radius: 8px; white-space: pre-wrap;
  }
  .env-table td:first-child { color: #8ab4f8 }
  .relationship-list { margin: .5rem 0; padding: 0; list-style: none }
  .relationship-row { display: flex; flex-wrap: wrap; align-items: center; gap: .4rem .65rem; padding: .4rem 0; border-bottom: 1px solid #1c1f26 }
  .relationship-row:last-child { border-bottom: 0 }
  /* .meta is a block caption elsewhere; inside a row it must sit on the
    same line as the code chips instead of dropping by its margin. */
  .relationship-row > .meta { margin-top: 0 }
  .relationship-state { display: inline-flex; align-items: center; color: #9aa1ad; font-size: .9em }
  .relationship-state .dot { margin-right: .35rem }
  .relationship-actions { display: inline-flex; gap: .5rem; margin-left: auto }
  .relationship-unavailable { color: #6b7280; cursor: not-allowed }
  .dependency-cwd { color: #9aa1ad; max-width: min(46ch, 60vw); overflow: hidden; text-overflow: ellipsis; white-space: nowrap }
  /* Dependency editor: alias | registered service | selector | Bind, with the
    selector taking the slack. Every control shares one themed look; the grid
    keeps the row from reflowing as option labels change length. */
  .deps-editor {
    display: grid; grid-template-columns: 10ch 22ch minmax(18ch, 1fr) auto auto;
    gap: .5rem; align-items: center; margin: 0; max-width: 980px;
  }
  .deps-editor input, .deps-editor select {
    width: 100%; min-width: 0; padding: .35rem .55rem;
    background: #0a0b0e; color: #e7e9ee; font: inherit;
    border: 1px solid #323846; border-radius: 6px;
  }
  .deps-editor input::placeholder { color: #6b7280 }
  .deps-editor input:focus, .deps-editor select:focus { outline: none; border-color: #4a5264 }
  .deps-editor button { white-space: nowrap }
  .deps-hint { margin: 0; font-size: .92em; color: #9aa1ad }
  .deps-editors-head { display: flex; flex-wrap: wrap; align-items: center; gap: .5rem .75rem; margin: .6rem 0 0 }
  .deps-editors-head button { padding: .25rem .6rem; font-size: .95em }
  [data-dep-rows] { display: grid; gap: .4rem; margin: .5rem 0 0 }
  @media (max-width: 720px) {
    .deps-editor { grid-template-columns: 1fr 1fr auto auto }
    .deps-editor [data-dep-selector] { grid-column: 1 / -1 }
    .deps-editor [data-dep-alias] { grid-column: 1 / 2 }
  }
  .upstream-list { margin: .5rem 0 0; padding: 0; list-style: none; border: 1px solid #23262d; border-radius: 8px; overflow: hidden }
  .upstream-row { display: flex; align-items: center; gap: .6rem; padding: .55rem .8rem; border-bottom: 1px solid #1c1f26 }
  .upstream-row:last-child { border-bottom: 0 }
  .upstream-row.selected { background: #131a24; box-shadow: inset 3px 0 0 #4ade80 }
  .upstream-port { min-width: 4.6ch; color: #e7e9ee }
  .upstream-kind { color: #9aa1ad; font-size: .92em }
  .upstream-badge { margin-left: auto; color: #4ade80; font-size: .85em }
  .upstream-switch { margin-left: auto }
  .upstream-actions { display: flex; align-items: center; gap: .75rem; margin-top: .6rem }
  .upstream-actions .meta { margin: 0 }
  .dot.idle { background: #3f4652 }
  .hidden { display: none }
  /* Boot (interstitial) mode: the dashboard stands in for the app while it
    starts. A banner carries the boot state; incidental detail rows are hidden
    via [data-boot-hide], leaving state, actions and the live log. */
  .boot-banner {
    display: flex; align-items: center; gap: .75rem; max-width: 980px;
    margin: 0 0 1rem; padding: .9rem 1rem;
    border: 1px solid #23262d; border-radius: 8px; background: #101216;
  }
  .boot-banner p { margin: 0 }
  #boot-banner-sub { color: #9aa1ad; margin-top: .15rem }
  .boot-banner .spinner {
    width: 16px; height: 16px; flex: none; border-radius: 50%;
    border: 2px solid #3a3f4b; border-top-color: #8ab4f8;
    animation: spin .8s linear infinite;
  }
  .boot-banner .dot { width: 12px; height: 12px; flex: none; border-radius: 50%; background: #f87171 }
  .boot-banner.running .dot { background: #4ade80 }
  .boot-banner.sleeping .dot { background: #6b7280 }
  @keyframes spin { to { transform: rotate(360deg) } }
  body.boot-mode [data-boot-hide] { display: none }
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
  // Boot/interstitial mode (site scope only): banner + auto-redirect once
  // the supervised dev server is running.
  var bootMode = !!boot.boot
  var bootReturnTo = boot.returnTo || '/'
  var bootRedirected = false
  var POLL_MS = bootMode ? 1500 : 2500
  var RESOURCE_POLL_MS = 3000
  var MAX_LOG_LINES = 5000
  var pollTimer = null
  var resourceTimer = null
  var resourcePending = false
  var latestResource = null
  var resourceStale = false
  var logSource = null
  // Candidates for a new dependency row. The editor region is client-owned, so
  // it reads the freshest list instead of baking options into the DOM once.
  var latestCandidates = []
  // Both are refreshed with each status patch and read when a row is created,
  // so they live beside latestCandidates rather than inside the row HTML.
  var latestUnboundAliases = []
  var aliasListSeq = 0
  var depResultTimer = 0
  var NO_DEPENDENCIES_HINT = 'No dependencies. Add one to bind an env alias to a checkout.'
  // Optimistic dependency edits awaiting the server's own DTO: the POST returns
  // before the next status patch reflects it, so keep the local change visible.
  // One entry per alias: the last intent wins, so an add and a remove of the
  // same alias can never both be pending. A null selector means "unbind".
  var pendingEdits = Object.create(null)
  var PENDING_TTL_MS = 8000
  // uid -> latest DTO, so delegated row actions act on the freshest capabilities
  // without re-reading the DOM.
  var servicesByUid = Object.create(null)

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
  function fmtRegistrationTime(value) {
    if (!value) return '—'
    var date = new Date(value)
    if (Number.isNaN(date.getTime())) return '—'
    return date.toLocaleString()
  }
  function idleLabel(s) {
    var a = s.activity || {}
    var active = (a.activeHttp || 0) + (a.activeWebSockets || 0) > 0
    return active ? 'active' : fmtMs(s.idleMs)
  }
  function statusUrl(uid) {
    if (scope === 'global') return uid ? '/api/sites/' + encodeURIComponent(uid) + '/status.json' : '/status.json'
    return sitePath + '/status.json'
  }
  function resourceUrl() {
    if (scope === 'global') return '/resources.json'
    return sitePath + '/resources.json'
  }
  function fmtBytes(bytes) {
    if (bytes == null) return '-'
    if (bytes >= 1024 * 1024 * 1024) return (bytes / (1024 * 1024 * 1024)).toFixed(2) + ' GiB'
    if (bytes >= 1024 * 1024) return (bytes / (1024 * 1024)).toFixed(1) + ' MiB'
    if (bytes >= 1024) return (bytes / 1024).toFixed(1) + ' KiB'
    return bytes + ' B'
  }
  function resourceLabel(value) {
    if (!value) return '-'
    return 'CPU ' + value.cpuPercent.toFixed(1) + '% · RSS ' + fmtBytes(value.rssBytes) + ' · ' + value.processCount + ' processes'
  }
  // The console addresses one service under /api/sites/<uid>; a site panel is
  // already scoped to its own service, so the suffix alone is enough there.
  function siteUrl(uid, suffix) {
    return scope === 'global'
      ? '/api/sites/' + encodeURIComponent(uid) + suffix
      : sitePath + suffix
  }
  function actionUrl(uid, verb) { return siteUrl(uid, '/action/' + verb) }
  // Manual upstream switch: a concrete port pins it, 'auto' returns to discovery.
  function upstreamActionUrl(uid, port) {
    return actionUrl(uid, 'pin-upstream') + '?port=' + encodeURIComponent(port)
  }
  function logUrl(uid) { return siteUrl(uid, '/log') }

  // Polling must not destroy DOM the user is interacting with: skip a text
  // update while the live selection lives inside its node.
  function selectionWithin(node) {
    if (!node) return false
    var sel = document.getSelection()
    if (!sel || sel.rangeCount === 0 || sel.isCollapsed) return false
    var anchor = sel.anchorNode
    return !!anchor && node.contains(anchor)
  }
  function setText(node, value) {
    if (!node || selectionWithin(node)) return
    var text = value == null ? '' : String(value)
    if (node.textContent !== text) node.textContent = text
  }

  // Services without an explicit id fall back to a short uid so the ID column
  // is never blank (listener-only services previously only exposed the uid
  // through the Host column).
  function displayId(s) { return s.id || (s.uid ? s.uid.slice(0, 8) : '') }
  function compactPath(value, max) {
    value = String(value || '')
    max = max || 56
    if (value.length <= max) return value
    var head = Math.floor((max - 1) * .4)
    var tail = max - 1 - head
    return value.slice(0, head) + '…' + value.slice(-tail)
  }
  function safePublicUrl(value) {
    if (!value) return ''
    try {
      var url = new URL(value)
      if (url.protocol !== 'http:' && url.protocol !== 'https:') return ''
      return url.href
    } catch (_) {
      return ''
    }
  }
  function publicUrlOf(s) {
    if (s.publicUrl) return safePublicUrl(s.publicUrl)
    return s.host && s.host !== s.uid ? 'https://' + s.host : ''
  }

  // --- global services table: keyed reconciliation, rows are never rebuilt ---
  function globalCell(s, value) {
    var text = String(value == null ? '' : value)
    return globalCellHtml(s, esc(text))
  }
  function globalCellHtml(s, html) {
    return s.dashboardUrl
      ? '<a class="service-row-link" href="' + esc(s.dashboardUrl) + '">' + html + '</a>'
      : html
  }
  // The public URL stays the first line; a dedicated listener also answers on
  // loopback (plain HTTP), so the local URL rides underneath it.
  function addressCellHtml(s) {
    var publicUrl = safePublicUrl(s.publicUrl)
    var localUrl = safePublicUrl(s.localUrl)
    return '<span class="url-line" data-url="public">' + esc(publicUrl || '—') + '</span>'
      + (localUrl ? '<span class="local-url url-line" data-url="local">' + esc(localUrl) + '</span>' : '')
  }

  // Lifecycle controls live on each row so a service can be started, restarted
  // or stopped without opening its panel. Only the verbs the DTO reports as
  // available are rendered: a sleeping service shows Start, a running one shows
  // Restart/Stop, and a static route (no managed process) shows none.
  // The loopback URL only makes sense for a browser on this machine: a phone on
  // the LAN would open its own localhost. Match the panel's own origin.
  function prefersLocalHost() {
    var host = String(location.hostname || '').toLowerCase().replace(/\.$/, '')
    return host === 'localhost' || host.slice(-10) === '.localhost' || host === '0.0.0.0'
      || host === '::1' || host === '[::1]' || host.indexOf('127.') === 0
  }
  function localUrlFor(s) {
    return prefersLocalHost() ? safePublicUrl(s.localUrl) : ''
  }
  function rowActionSig(s) {
    var c = s.capabilities || {}
    return (c.canStart ? '1' : '0') + (c.canRestart ? '1' : '0') + (c.canStop ? '1' : '0')
      + '|' + (safePublicUrl(s.publicUrl) || '') + '|' + localUrlFor(s)
  }
  function rowActionsHtml(s) {
    var c = s.capabilities || {}
    var buttons = ''
    if (c.canStart) buttons += '<button type="button" class="row-action" data-action="start">Start</button>'
    if (c.canRestart) buttons += '<button type="button" class="row-action" data-action="restart">Restart</button>'
    if (c.canStop) buttons += '<button type="button" class="row-action" data-action="stop">Stop</button>'
    var publicUrl = safePublicUrl(s.publicUrl)
    var open = publicUrl
      ? '<a class="open-service-button" href="' + esc(publicUrl) + '" target="_blank" rel="noopener noreferrer">Open &#8599;</a>'
      : ''
    var localUrl = localUrlFor(s)
    var local = localUrl
      ? '<a class="local-link open-service-button" href="' + esc(localUrl) + '" target="_blank" rel="noopener noreferrer">Local &#8599;</a>'
      : ''
    if (!buttons && !open && !local) return '—'
    return (buttons ? '<span class="row-actions">' + buttons + '</span>' : '') + open + local
  }
  function renderRowActions(cell, s) {
    if (!cell || !s) return
    var sig = rowActionSig(s)
    if (cell.dataset.sig === sig && cell.dataset.pending !== '1') return
    cell.innerHTML = rowActionsHtml(s)
    cell.dataset.sig = sig
    delete cell.dataset.pending
  }

  // Transient feedback for row actions. A toast keeps the table's own layout
  // untouched — surfacing errors inside a fixed-width cell would clip them.
  var toastTimer = null
  function showToast(message, isError) {
    var node = el('toast')
    if (!node) return
    node.textContent = message
    node.className = isError ? 'toast error' : 'toast'
    node.hidden = false
    if (toastTimer) clearTimeout(toastTimer)
    toastTimer = setTimeout(function () { node.hidden = true }, isError ? 10000 : 4000)
  }
  function serviceLabel(s) { return s.id || displayId(s) || s.host }
  // Delegated from #services-body: rows are reconciled in place, so a listener
  // per button would be lost or duplicated across polls.
  function onRowActionClick(event) {
    var target = event.target
    var button = target && target.closest ? target.closest('button[data-action]') : null
    if (!button || button.disabled) return
    var cell = button.closest('td.actions-cell')
    var row = cell && cell.closest('tr.service-row')
    if (!cell || !row) return
    var s = servicesByUid[row.dataset.uid]
    if (!s) return
    var verb = button.dataset.action
    var label = serviceLabel(s)
    cell.dataset.pending = '1'
    cell.querySelectorAll('button[data-action]').forEach(function (item) { item.disabled = true })
    button.textContent = verb.charAt(0).toUpperCase() + verb.slice(1) + '…'
    fetch(actionUrl(s.uid, verb), { method: 'POST', headers: { 'X-RPX-Action': '1' } })
      .then(async function (res) {
        var body = await res.text()
        if (!res.ok) throw new Error(body || 'HTTP ' + res.status)
        showToast(verb + ' ' + label + ': ok')
        refresh()
      })
      .catch(function (err) {
        showToast(verb + ' ' + label + ' failed: ' + String((err && err.message) || err), true)
      })
      .finally(function () {
        // Restore the buttons now; the next poll re-renders them from the new
        // capabilities (a started service no longer offers Start).
        cell.dataset.sig = ''
        renderRowActions(cell, servicesByUid[s.uid])
      })
  }

  function serviceRowHtml(s) {
    var dashboardAttr = ' data-dashboard-url="' + esc(s.dashboardUrl || '') + '"'
    var dot = '<span class="dot ' + esc(s.state) + '"></span>'
    var linkedDot = s.dashboardUrl
      ? '<a class="service-row-link" href="' + esc(s.dashboardUrl) + '">' + dot + '</a>'
      : dot
    var cwd = s.cwd || ''
    return '<tr class="service-row" data-uid="' + esc(s.uid) + '"' + dashboardAttr + '>'
      + '<td>' + linkedDot + '</td>'
      + '<td>' + (s.dashboardUrl ? '<a class="service-row-link" href="' + esc(s.dashboardUrl) + '"><code>' + esc(displayId(s)) + '</code></a>' : '<code>' + esc(displayId(s)) + '</code>') + '</td>'
      + '<td>' + globalCell(s, s.host) + '</td>'
      + '<td>' + globalCellHtml(s, addressCellHtml(s)) + '</td>'
      + '<td>' + (s.dashboardUrl ? '<a class="service-row-link" href="' + esc(s.dashboardUrl) + '"><code class="cwd-path" title="' + esc(cwd) + '">' + esc(compactPath(cwd) || '—') + '</code></a>' : '<code class="cwd-path" title="' + esc(cwd) + '">' + esc(compactPath(cwd) || '—') + '</code>') + '</td>'
      + '<td>' + globalCell(s, s.kind) + '</td>'
      + '<td>' + globalCell(s, s.upstream || (s.listener && s.listener.resolvedPort) || '-') + '</td>'
      + '<td class="num">' + globalCell(s, s.pid == null ? '-' : s.pid) + '</td>'
      + '<td class="num">' + globalCell(s, fmtMs(s.uptimeMs)) + '</td>'
      + '<td class="num">' + globalCell(s, idleLabel(s)) + '</td>'
      + '<td class="num">' + globalCell(s, ((s.activity || {}).activeHttp || 0) + '/' + ((s.activity || {}).activeWebSockets || 0)) + '</td>'
      + '<td class="num">' + globalCell(s, fmtRegistrationTime(s.createdAt)) + '</td>'
      + '<td class="actions-cell" data-sig="' + esc(rowActionSig(s)) + '">' + rowActionsHtml(s) + '</td>'
      + '</tr>'
  }
  function patchDashboardCell(cell, dashboardUrl) {
    if (!cell) return
    var link = cell.querySelector(':scope > .service-row-link')
    if (dashboardUrl) {
      if (!link) {
        link = document.createElement('a')
        link.className = 'service-row-link'
        while (cell.firstChild) link.appendChild(cell.firstChild)
        cell.appendChild(link)
      }
      link.setAttribute('href', dashboardUrl)
    } else if (link) {
      while (link.firstChild) cell.insertBefore(link.firstChild, link)
      link.remove()
    }
  }
  function globalCellNode(cell) {
    return cell && (cell.querySelector(':scope > .service-row-link') || cell)
  }
  function updateServiceRow(row, s) {
    var cells = row.cells
    var dashboardUrl = s.dashboardUrl || ''
    if (row.dataset.dashboardUrl !== dashboardUrl) {
      for (var index = 0; index < 12; index++)
        patchDashboardCell(cells[index], dashboardUrl)
      row.dataset.dashboardUrl = dashboardUrl
    }
    var dot = cells[0] && cells[0].querySelector('.dot')
    if (dot) dot.className = 'dot ' + s.state
    var idCell = cells[1] && cells[1].querySelector('code')
    setText(idCell || cells[1], displayId(s))
    setText(globalCellNode(cells[2]), s.host)
    var safeUrl = safePublicUrl(s.publicUrl)
    var publicNode = cells[3] && cells[3].querySelector('[data-url="public"]')
    setText(publicNode || globalCellNode(cells[3]), safeUrl || '—')
    var safeLocal = safePublicUrl(s.localUrl)
    var localNode = cells[3] && cells[3].querySelector('[data-url="local"]')
    if (safeLocal) {
      if (!localNode && cells[3]) {
        localNode = document.createElement('span')
        localNode.className = 'local-url url-line'
        localNode.setAttribute('data-url', 'local')
        globalCellNode(cells[3]).appendChild(localNode)
      }
      if (localNode) setText(localNode, safeLocal)
    } else if (localNode) {
      localNode.remove()
    }
    var cwd = cells[4] && cells[4].querySelector('.cwd-path')
    if (cwd) {
      setText(cwd, compactPath(s.cwd) || '—')
      cwd.setAttribute('title', s.cwd || '')
    }
    setText(globalCellNode(cells[5]), s.kind)
    setText(globalCellNode(cells[6]), s.upstream || (s.listener && s.listener.resolvedPort) || '-')
    setText(globalCellNode(cells[7]), s.pid == null ? '-' : s.pid)
    setText(globalCellNode(cells[8]), fmtMs(s.uptimeMs))
    setText(globalCellNode(cells[9]), idleLabel(s))
    var a = s.activity || {}
    setText(globalCellNode(cells[10]), (a.activeHttp || 0) + '/' + (a.activeWebSockets || 0))
    setText(globalCellNode(cells[11]), fmtRegistrationTime(s.createdAt))
    renderRowActions(cells[12], s)
    return row
  }
  function patchServices(services) {
    var body = el('services-body')
    if (!body) return
    servicesByUid = Object.create(null)
    services.forEach(function (s) { servicesByUid[s.uid] = s })
    var existing = Object.create(null)
    body.querySelectorAll('tr.service-row').forEach(function (row) { existing[row.dataset.uid] = row })
    var seen = Object.create(null)
    services.forEach(function (s, index) {
      seen[s.uid] = true
      var row = existing[s.uid]
      if (!row) {
        var holder = document.createElement('tbody')
        holder.innerHTML = serviceRowHtml(s)
        row = holder.firstChild
      }
      row = updateServiceRow(row, s)
      // Move only when order actually changed; insertBefore on an existing
      // node never recreates it, so selection and focus stay intact.
      if (body.children[index] !== row)
        body.insertBefore(row, body.children[index] || null)
    })
    Object.keys(existing).forEach(function (uid) {
      if (!seen[uid]) existing[uid].remove()
    })
  }
  function patchGlobalMeta(status) {
    setText(el('global-daemon-version'), status.daemon && status.daemon.version ? 'rpx v' + status.daemon.version + ' · ' : '')
    setText(el('global-status-meta'), (status.services || []).length + ' services · '
      + (status.sharedPorts || []).join(', '))
  }
  function patchResource() {
    var label = resourceLabel(latestResource) + (latestResource && resourceStale ? ' · stale' : '')
    if (scope === 'global') setText(el('global-resources'), ' · ' + label)
    else {
      var detail = el('site-detail')
      setText(detail && field(detail, 'resources'), label)
    }
  }

  // --- site detail: structure is built once, polls patch fields in place ---
  function envResolvedCell(resolved, key) {
    var injected = resolved.injected || {}
    if (Object.prototype.hasOwnProperty.call(injected, key)) return '<code>' + esc(injected[key]) + '</code>'
    if ((resolved.empty || []).indexOf(key) >= 0) return '<span class="relationship-unavailable">empty — alias unbound</span>'
    if ((resolved.unset || []).indexOf(key) >= 0) return '<span class="relationship-unavailable">not defined — alias unbound</span>'
    return '<span class="meta">literal</span>'
  }
  function envRegionHtml(s) {
    if (!s.env || !Object.keys(s.env).length) return '<p class="meta">—</p>'
    var resolved = s.envResolved || {}
    var rows = Object.keys(s.env).sort().map(function (k) {
      return '<tr><td>' + esc(k) + '</td><td><code>' + esc(s.env[k]) + '</code></td><td>'
        + envResolvedCell(resolved, k) + '</td></tr>'
    }).join('')
    var error = resolved.error ? '<p class="error">' + esc(resolved.error) + '</p>' : ''
    return '<table class="env-table"><thead><tr><th>Variable</th><th>Template</th><th>Resolved</th></tr></thead><tbody>'
      + rows + '</tbody></table>' + error
  }
  function registrationSignature(registration) { return JSON.stringify(registration || null) }
  function registrationHtml(s) {
    var registration = s.registration
    if (!registration) return ''
    return '<div data-region="registration" data-sig="' + esc(registrationSignature(registration)) + '">'
      + '<h2>Registration</h2><pre class="log">' + esc(JSON.stringify(registration, null, 2)) + '</pre></div>'
  }
  function relationshipSignature(relationships) { return JSON.stringify(relationships || null) }
  function relationshipLabel(target) { return target.id || target.host || (target.uid || '').slice(0, 8) }
  function relationshipTargetHtml(target) {
    var siteAction = target.siteUrl
      ? '<a href="' + esc(target.siteUrl) + '" target="_blank" rel="noopener noreferrer">Open site</a>'
      : '<span class="relationship-unavailable">Open site unavailable</span>'
    var dashboardAction = target.dashboardUrl
      ? '<a href="' + esc(target.dashboardUrl) + '" target="_blank" rel="noopener noreferrer">Open dashboard</a>'
      : '<span class="relationship-unavailable">Open dashboard unavailable</span>'
    var actions = '<span class="relationship-actions">' + siteAction + dashboardAction + '</span>'
    return '<li class="relationship-row"><code>' + esc(relationshipLabel(target)) + '</code>'
      + (target.alias ? '<span class="meta">as ' + esc(target.alias) + '</span>' : '')
      + '<span class="relationship-state"><span class="dot ' + esc(target.state) + '"></span>' + esc(target.state) + '</span>' + actions + '</li>'
  }
  function relationshipsRegionHtml(relationships) {
    if (!relationships) return ''
    var dependencies = relationships.dependencies || []
    var usedBy = relationships.usedBy || []
    var unresolved = relationships.unresolvedDependencies || []
    if (!dependencies.length && !usedBy.length && !unresolved.length) return ''
    var html = '<div data-region="relationships" data-sig="' + esc(relationshipSignature(relationships)) + '">'
    if (dependencies.length)
      html += '<h2>Dependencies</h2><ul class="relationship-list">' + dependencies.map(relationshipTargetHtml).join('') + '</ul>'
    if (unresolved.length) {
      html += '<h2>Unresolved dependencies</h2><ul class="relationship-list">'
      html += unresolved.map(function (dependency) {
        return '<li class="relationship-row"><code>' + esc(dependency.selector) + '</code>'
          + (dependency.alias ? '<span class="meta">as ' + esc(dependency.alias) + '</span>' : '')
          + '<span class="relationship-state">' + esc(dependency.state) + '</span></li>'
      }).join('') + '</ul>'
    }
    if (usedBy.length)
      html += '<h2>Used by</h2><ul class="relationship-list">' + usedBy.map(relationshipTargetHtml).join('') + '</ul>'
    return html + '</div>'
  }
  function depsUrl(uid) { return siteUrl(uid, '/deps') }
  function dependencyRowHtml(dep, unresolved) {
    var alias = dep.alias || ''
    var label = dep.id || dep.cwdKey || (dep.uid || '').slice(0, 8)
    var cwd = dep.cwd
      ? '<code class="dependency-cwd" title="' + esc(dep.cwd) + '">' + esc(dep.cwd) + '</code>'
      : ''
    var state = dep.state
      ? '<span class="relationship-state"><span class="dot ' + esc(dep.state) + '"></span>' + esc(dep.state) + '</span>'
      : '<span class="relationship-state">' + esc(dep.selector || '') + '</span>'
    // Only a bound edge may claim data-dep-row: an unresolved selector is not
    // the server's answer about that alias, and the optimistic layer keys on it.
    var marker = !alias ? '' : unresolved ? ' data-dep-unresolved="' + esc(alias) + '"' : ' data-dep-row="' + esc(alias) + '"'
    return '<li class="relationship-row"' + marker + '><code>' + esc(alias || label) + '</code>'
      + '<span class="meta">&#8594; ' + esc(label) + '</span>' + cwd + state
      + '<span class="relationship-actions">'
      + (alias ? '<button type="button" data-dep-clear="' + esc(alias) + '">Unbind</button>' : '')
      + '</span></li>'
  }
  function dependencyEditable(s) { return s.kind === 'managed' && s.persistence === 'persistent' }
  // The bound list is server-owned and repainted on every poll; the editor is
  // client-owned so a poll can never wipe a half-filled row.
  function dependenciesBodyHtml(s) {
    if (!dependencyEditable(s)) return ''
    var relationships = s.relationships || {}
    var bound = relationships.dependencies || []
    var unresolved = relationships.unresolvedDependencies || []
    var html = '<h2>Dependencies</h2>'
    if (bound.length || unresolved.length)
      html += '<ul class="relationship-list">' + bound.map(dependencyRowHtml).join('')
        + unresolved.map(function (item) {
          return dependencyRowHtml({ alias: item.alias, selector: item.selector, state: '' }, true)
        }).join('') + '</ul>'
    else
      html += '<p class="meta">' + NO_DEPENDENCIES_HINT + '</p>'
    return html
  }
  function unboundAliasesOf(s) {
    var resolved = (s && s.envResolved) || {}
    return resolved.unboundAliases || []
  }
  function editorRowHtml() {
    var candidates = latestCandidates || []
    var options = candidates.map(function (c) {
      return '<option value="' + esc(c.selector) + '">' + esc(c.label) + (c.cwd ? ' &#8212; ' + esc(c.cwd) : '') + '</option>'
    }).join('')
    var hints = latestUnboundAliases || []
    var aliasValue = hints.length === 1 ? esc(hints[0]) : ''
    var aliasHint = hints.length === 1
      ? 'Prefilled with the only unbound env alias'
      : hints.length > 1
        ? 'Unbound env aliases: ' + hints.join(', ')
        : 'Alias used by env templates'
    // One datalist per row: a fixed id would repeat across rows, and each
    // input list attribute would bind to the first (stale) candidate set.
    var listId = 'dep-alias-options-' + (++aliasListSeq)
    var aliasList = hints.length
      ? '<datalist id="' + listId + '">' + hints.map(function (name) { return '<option value="' + esc(name) + '"></option>' }).join('') + '</datalist>'
      : ''
    var listAttr = hints.length ? ' list="' + listId + '"' : ''
    return '<div class="deps-editor">'
      + '<input data-dep-alias value="' + aliasValue + '"' + listAttr + ' placeholder="alias" aria-label="dependency alias" title="' + esc(aliasHint) + '">'
      + aliasList
      + '<select data-dep-candidate aria-label="registered service" title="Pick a registered service">'
      + '<option value="">pick registered&hellip;</option>' + options + '</select>'
      + '<input data-dep-selector placeholder="cwd:/path/to/checkout#key" aria-label="dependency selector" title="cwd:/id:/host: selector">'
      + '<button type="button" data-dep-bind>Bind</button>'
      + '<button type="button" data-dep-cancel title="Remove this row">Cancel</button>'
      + '</div>'
  }
  function dependencyEditorsShellHtml(s) {
    if (!dependencyEditable(s)) return ''
    return '<div class="deps-editors-head">'
      + '<button type="button" data-dep-add>+ Add dependency</button>'
      + '<p class="deps-hint">The alias is what <code>' + '\${alias.url}' + '</code> in this service env refers to.</p>'
      + '</div>'
      + '<div data-dep-rows></div>'
      + '<div class="result" data-dep-result role="status" aria-live="polite"></div>'
  }
  function patchDependencies(detail, s) {
    var region = detail.querySelector('[data-region="dependencies"]')
    if (!region) return
    var next = dependenciesBodyHtml(s)
    if (region.dataset.sig !== next && !selectionWithin(region)) {
      region.innerHTML = next
      region.dataset.sig = next
      region.dataset.bound = ''
      bindDependencyList(s)
    }
    // A service that is no longer dependency-editable has no list to annotate.
    if (!next) return
    // The poll is the authority. Reconcile on every tick, not only on repaint:
    // when the server's body never changes, a repaint-gated reconcile would
    // leave an optimistic row waiting forever.
    reconcilePending(region, s)
  }
  // #region reconcile
  // Decide what the local view should do about edits the server has not
  // confirmed yet. Pure, so the state machine is testable without a DOM.
  function reconcilePlan(serverAliases, edits, now) {
    var plan = []
    Object.keys(edits).forEach(function (alias) {
      var edit = edits[alias]
      var onServer = serverAliases[alias] === true
      var expired = now > edit.until
      if (edit.selector === null) {
        plan.push({ alias: alias, op: onServer && !expired ? 'hide' : 'restore' })
        return
      }
      if (onServer) { plan.push({ alias: alias, op: 'confirm' }); return }
      if (expired) { plan.push({ alias: alias, op: 'drop' }); return }
      plan.push({ alias: alias, op: 'render', selector: edit.selector })
    })
    return plan
  }
  // #endregion reconcile
  function reconcilePending(region, s) {
    // Truth comes from the DTO, not from the DOM: an unresolved selector row
    // also renders for that alias, and counting it would look like a confirm.
    var serverAliases = Object.create(null)
    var bound = ((s && s.relationships) || {}).dependencies || []
    bound.forEach(function (dep) {
      if (dep.alias) serverAliases[dep.alias] = true
    })
    reconcilePlan(serverAliases, pendingEdits, Date.now()).forEach(function (op) {
      if (op.op === 'render') { renderPendingRow(region, op.alias, op.selector); return }
      if (op.op === 'hide') { dropDependencyRow(op.alias); return }
      delete pendingEdits[op.alias]
      if (op.op === 'confirm') { dropPendingRow(region, op.alias); return }
      dropDependencyRow(op.alias)
      // 'restore' hands the alias back to the server view on the next patch.
      if (op.op === 'restore') region.dataset.sig = ''
    })
  }
  // A success note is transient; an error stays until the next action.
  function showResult(node, text, isError) {
    if (!node) return
    node.className = isError ? 'error result' : 'result'
    node.textContent = text
    if (depResultTimer) { clearTimeout(depResultTimer); depResultTimer = 0 }
    if (text && text !== '\u2026' && !isError)
      depResultTimer = setTimeout(function () { node.textContent = ''; depResultTimer = 0 }, 2000)
  }
  function postDependency(uid, alias, selector, result, applied, failed) {
    showResult(result, '\u2026')
    fetch(depsUrl(uid), {
      method: 'POST',
      headers: { 'X-RPX-Action': '1', 'content-type': 'application/json' },
      body: JSON.stringify({ alias: alias, selector: selector }),
    }).then(async function (res) {
      var text = await res.text()
      if (!res.ok) { showResult(result, text, true); if (failed) failed(); return }
      var unchanged = false
      try { unchanged = JSON.parse(text).changed === false } catch (error) { /* plain text is fine */ }
      showResult(result, unchanged ? 'unchanged' : 'ok')
      if (applied) applied()
      refresh()
    }).catch(function (err) { showResult(result, String(err), true); if (failed) failed() })
  }
  function dependencyRegion() { return document.querySelector('[data-region="dependencies"]') }
  function dependencyRowElement(alias) {
    var region = dependencyRegion()
    if (!region) return null
    var rows = region.querySelectorAll('[data-dep-row]')
    for (var i = 0; i < rows.length; i++) {
      if (rows[i].getAttribute('data-dep-row') === alias) return rows[i]
    }
    return null
  }
  function dependencyListFor(region) {
    var list = region.querySelector('.relationship-list')
    if (list) return list
    var placeholder = region.querySelector('p.meta')
    if (placeholder) placeholder.remove()
    list = document.createElement('ul')
    list.className = 'relationship-list'
    region.appendChild(list)
    return list
  }
  function pruneDependencyList(region) {
    var list = region.querySelector('.relationship-list')
    if (!list || list.children.length) return
    list.remove()
    var placeholder = document.createElement('p')
    placeholder.className = 'meta'
    placeholder.textContent = NO_DEPENDENCIES_HINT
    region.appendChild(placeholder)
  }
  // The POST returns before the next poll reflects it, and waiting for that poll
  // meant the editor row vanished (bind) or the bound row lingered (unbind).
  // Show the intent now; the poll corrects it, and the TTL bounds the wait.
  function insertPendingDependencyRow(alias, selector) {
    pendingEdits[alias] = { selector: selector, until: Date.now() + PENDING_TTL_MS }
    var region = dependencyRegion()
    if (region) renderPendingRow(region, alias, selector)
  }
  function pendingRowElement(region, alias) {
    var rows = region.querySelectorAll('[data-dep-pending="1"]')
    for (var i = 0; i < rows.length; i++) {
      if (rows[i].getAttribute('data-dep-row') === alias) return rows[i]
    }
    return null
  }
  function renderPendingRow(region, alias, selector) {
    if (pendingRowElement(region, alias)) return
    var row = document.createElement('li')
    row.className = 'relationship-row'
    row.setAttribute('data-dep-row', alias)
    row.setAttribute('data-dep-pending', '1')
    row.setAttribute('aria-busy', 'true')
    row.title = 'waiting for the daemon to confirm'
    row.innerHTML = '<code>' + esc(alias) + '</code>'
      + '<span class="meta">&#8594; ' + esc(selector) + '</span>'
      + '<span class="relationship-state">applying&#8230;</span>'
    dependencyListFor(region).appendChild(row)
  }
  function dropPendingRow(region, alias) {
    var row = pendingRowElement(region, alias)
    if (row) row.remove()
    pruneDependencyList(region)
  }
  function dropDependencyRow(alias) {
    var region = dependencyRegion()
    if (!region) return
    var rows = region.querySelectorAll('[data-dep-row]')
    for (var i = 0; i < rows.length; i++) {
      if (rows[i].getAttribute('data-dep-row') === alias) rows[i].remove()
    }
    pruneDependencyList(region)
  }
  function removeDependencyRow(alias) {
    pendingEdits[alias] = { selector: null, until: Date.now() + PENDING_TTL_MS }
    dropDependencyRow(alias)
  }
  function bindDependencyList(s) {
    var region = document.querySelector('[data-region="dependencies"]')
    if (!region || region.dataset.bound === '1') return
    region.dataset.bound = '1'
    region.querySelectorAll('button[data-dep-clear]').forEach(function (button) {
      bindUnbindButton(s, button)
    })
  }
  function bindUnbindButton(s, button) {
    var alias = button.getAttribute('data-dep-clear') || ''
    if (!alias) return
    button.addEventListener('click', function () {
      if (button.disabled) return
      button.disabled = true
      postDependency(s.uid, alias, '', document.querySelector('[data-dep-result]'), function () {
        removeDependencyRow(alias)
      }, function () { button.disabled = false })
    })
  }
  function bindDependencyEditors(s) {
    var shell = document.querySelector('[data-region="dependency-editors"]')
    if (!shell || shell.dataset.bound === '1') return
    shell.dataset.bound = '1'
    var rows = shell.querySelector('[data-dep-rows]')
    var result = shell.querySelector('[data-dep-result]')
    var add = shell.querySelector('[data-dep-add]')
    if (add) add.addEventListener('click', function () {
      if (!rows) return
      var holder = document.createElement('div')
      holder.innerHTML = editorRowHtml()
      var row = holder.firstChild
      if (!row) return
      rows.appendChild(row)
      var aliasInput = row.querySelector('[data-dep-alias]')
      var selectorInput = row.querySelector('[data-dep-selector]')
      var candidateSelect = row.querySelector('[data-dep-candidate]')
      if (candidateSelect && selectorInput)
        candidateSelect.addEventListener('change', function () {
          if (candidateSelect.value) selectorInput.value = candidateSelect.value
        })
      var cancel = row.querySelector('[data-dep-cancel]')
      if (cancel) cancel.addEventListener('click', function () { row.remove() })
      var bind = row.querySelector('[data-dep-bind]')
      if (bind) bind.addEventListener('click', function () {
        var alias = (aliasInput && aliasInput.value || '').trim()
        var selector = (selectorInput && selectorInput.value || '').trim()
        if (!alias || !selector) {
          showResult(result, 'alias and selector are both required', true)
          return
        }
        bind.disabled = true
        postDependency(s.uid, alias, selector, result, function () {
          row.remove()
          insertPendingDependencyRow(alias, selector)
        })
      })
      // A prefilled alias means the next choice is the service, not the alias.
      var focusTarget = aliasInput && aliasInput.value ? (candidateSelect || aliasInput) : aliasInput
      if (focusTarget) focusTarget.focus()
    })
  }
  // #region upstreams
  function upstreamsSig(s) {
    var list = s.upstreams || []
    return list.map(function (u) {
      return u.port + ':' + u.kind + ':' + (u.selected ? '1' : '0') + ':' + (u.pinned ? '1' : '0')
    }).join(',')
  }
  function upstreamKindLabel(kind) {
    if (kind === 'web') return 'web app'
    if (kind === 'json') return 'API'
    return 'unclear'
  }
  function upstreamsEditable(s) {
    // Only a persistent managed single-backend service can pin an upstream. Other
    // services may discover candidates internally for proxying, but the panel
    // must not offer buttons that the pin action will always reject.
    if (!s || s.kind !== 'managed' || s.persistence !== 'persistent') return false
    var reg = s.registration || {}
    if (reg.upstreamPort !== undefined) return false
    if (reg.selfRegisters === true || reg.listen === false) return false
    if (reg.routes !== undefined && reg.routes.length !== 1) return false
    return true
  }
  function upstreamsRegionHtml(s) {
    if (!upstreamsEditable(s)) return ''
    var list = s.upstreams || []
    var pinned = list.some(function (u) { return u.pinned })
    if (list.length < 2 && !pinned) return ''
    var current = null
    for (var i = 0; i < list.length; i++) if (list[i].selected) current = list[i]
    var intro
    if (list.length === 1) {
      intro = current
        ? 'rpx proxies <code>' + esc(current.port) + '</code>' + (pinned ? ' (your chosen port).' : ' (picked automatically).')
        : 'rpx has not picked a port yet.'
    }
    else {
      intro = 'This dev server listens on ' + list.length + ' HTTP ports. '
        + (current
          ? 'rpx proxies <code>' + esc(current.port) + '</code>' + (pinned ? ' (your choice).' : ' (picked automatically).')
          : 'rpx has not picked a port yet.')
        + ' The other ports keep running but are not reachable through this URL.'
        + (!pinned && current && current.kind === 'other'
          ? ' The app port has not answered yet; rpx will prefer it when it does.'
          : '')
    }
    var html = '<div data-region="upstreams" data-sig="' + esc(upstreamsSig(s)) + '" data-boot-hide><h2>Upstream ports</h2>'
      + '<p class="meta">' + intro + '</p>'
      + '<ul class="upstream-list">'
    html += list.map(function (u) {
      return '<li class="upstream-row' + (u.selected ? ' selected' : '') + '">'
        + '<span class="dot ' + (u.selected ? 'running' : 'idle') + '"></span>'
        + '<code class="upstream-port">' + esc(u.port) + '</code>'
        + '<span class="upstream-kind">' + esc(upstreamKindLabel(u.kind)) + '</span>'
        + (u.selected
          ? '<span class="upstream-badge">current' + (u.pinned ? ' · pinned' : '') + '</span>'
          : '<button class="upstream-switch" data-upstream="' + esc(u.port) + '">Proxy this port</button>')
        + '</li>'
    }).join('')
    html += '</ul>'
    if (pinned)
      html += '<div class="upstream-actions"><button data-upstream="auto">Auto-detect again</button><span class="meta">Your choice is remembered across restarts.</span></div>'
    return html + '<div class="result"></div></div>'
  }
  // #endregion upstreams
  function patchUpstreams(detail, s) {
    var region = detail.querySelector('[data-region="upstreams"]')
    var html = upstreamsRegionHtml(s)
    if (!html) {
      if (region) region.remove()
      return
    }
    var holder = document.createElement('div')
    holder.innerHTML = html
    var next = holder.firstChild
    if (!region) {
      var actions = detail.querySelector('[data-region="actions"]')
      detail.insertBefore(next, actions || null)
      bindUpstreams(next, s)
      return
    }
    if (region.dataset.sig !== upstreamsSig(s)) {
      region.replaceWith(next)
      bindUpstreams(next, s)
    }
  }
  function bindUpstreams(region, s) {
    if (!region) return
    region.querySelectorAll('button[data-upstream]').forEach(function (button) {
      button.addEventListener('click', function () {
        var result = region.querySelector('.result')
        if (!result) return
        result.className = 'result'; result.textContent = '…'
        fetch(upstreamActionUrl(s.uid, button.dataset.upstream), { method: 'POST', headers: { 'X-RPX-Action': '1' } })
          .then(async function (res) {
            var body = await res.text()
            if (!res.ok) { result.className = 'error result'; result.textContent = body; return }
            result.className = 'result'; result.textContent = 'ok'
            refresh()
          })
          .catch(function (err) { result.className = 'error result'; result.textContent = String(err) })
      })
    })
  }
  function actionsSig(s) {
    var c = s.capabilities || {}
    return (c.canStart ? '1' : '0') + (c.canRestart ? '1' : '0')
      + (c.canStop ? '1' : '0')
  }
  function actionsRegionHtml(s) {
    var c = s.capabilities || {}
    if (!c.canStart && !c.canRestart && !c.canStop) return ''
    return '<h2>Actions</h2><div class="actions">'
      + (c.canStart ? '<button data-action="start">Start</button>' : '')
      + (c.canRestart ? '<button data-action="restart">Restart</button>' : '')
      + (c.canStop ? '<button data-action="stop">Stop</button>' : '')
      + '</div><div class="result"></div>'
  }
  function detailHtml(s) {
    var a = s.activity || {}
    var back = ''
    return '<div class="detail" id="site-detail" data-uid="' + esc(s.uid) + '">'
      + back
      + '<h1 data-field="title">' + esc(displayId(s) || s.host) + '</h1>'
      + '<p class="meta">'
      + '<a class="open-link" data-field="open-link" target="_blank" rel="noopener noreferrer">Open service &#8599;</a>'
      + '<a class="hidden open-link" data-field="local-link" target="_blank" rel="noopener noreferrer">Open localhost &#8599;</a>'
      + '<span data-field="public-url"></span>'
      + '<span class="meta-local" data-field="local-url"></span></p>'
      + '<dl class="kv">'
      + '<dt>State</dt><dd data-field="state"><span class="dot ' + esc(s.state) + '"></span> '
      +   '<span data-field="state-text">' + esc(s.state) + '</span>'
      +   '<span data-field="state-error">' + (s.error ? esc(' — ' + s.error) : '') + '</span></dd>'
      + '<dt data-boot-hide>PID</dt><dd data-field="pid" data-boot-hide>' + esc(s.pid == null ? '-' : s.pid) + '</dd>'
      + '<dt data-boot-hide>Uptime / idle</dt><dd data-field="uptime" data-boot-hide>' + fmtMs(s.uptimeMs) + ' / ' + idleLabel(s) + '</dd>'
      + '<dt data-boot-hide>Registered</dt><dd data-field="registered" data-boot-hide>' + fmtRegistrationTime(s.createdAt) + '</dd>'
      + '<dt data-boot-hide>Resources</dt><dd data-field="resources" data-boot-hide>-</dd>'
      + '<dt data-boot-hide>Upstream</dt><dd data-field="upstream" data-boot-hide>' + esc(s.upstream || s.upstreamPort || '-') + '</dd>'
      + '<dt>Command</dt><dd><code data-field="command">' + esc((s.command || []).join(' ')) + '</code></dd>'
      + '<dt>CWD</dt><dd><code data-field="cwd">' + esc(s.cwd || '-') + '</code></dd>'
      + '<dt data-boot-hide>Connections</dt><dd data-field="connections" data-boot-hide>HTTP ' + esc(a.activeHttp || 0) + ' · WS ' + esc(a.activeWebSockets || 0) + '</dd>'
      + '</dl>'
      + upstreamsRegionHtml(s)
      + '<div data-region="actions" data-sig="' + esc(actionsSig(s)) + '">' + actionsRegionHtml(s) + '</div>'
      + relationshipsRegionHtml(s.relationships)
      + '<div data-region="dependencies">' + dependenciesBodyHtml(s) + '</div>'
      + '<div data-region="dependency-editors">' + dependencyEditorsShellHtml(s) + '</div>'
      + '<h2 data-boot-hide>Environment</h2><div data-region="env" data-boot-hide>' + envRegionHtml(s) + '</div>'
      + registrationHtml(s)
      + (s.capabilities && s.capabilities.canTailLogs
        ? '<div data-region="log"><h2>Logs</h2><pre class="log" id="log-region"></pre></div>'
        : '')
      + '</div>'
  }
  function field(detail, name) { return detail.querySelector('[data-field="' + name + '"]') }

  // Keep the "Open service" link and the plain-text URL in sync with the DTO.
  function patchOpenLink(detail, s) {
    if (!detail) return
    var url = publicUrlOf(s)
    var link = field(detail, 'open-link')
    if (link) {
      if (url) { link.setAttribute('href', url); link.classList.remove('hidden') }
      else { link.classList.add('hidden'); link.removeAttribute('href') }
    }
    setText(field(detail, 'public-url'), url)
    var localUrl = safePublicUrl(s.localUrl)
    var localLink = field(detail, 'local-link')
    if (localLink) {
      if (localUrl) { localLink.setAttribute('href', localUrl); localLink.classList.remove('hidden') }
      else { localLink.classList.add('hidden'); localLink.removeAttribute('href') }
    }
    setText(field(detail, 'local-url'), localUrl)
  }
  function patchRelationships(detail, relationships) {
    var region = detail.querySelector('[data-region="relationships"]')
    var html = relationshipsRegionHtml(relationships)
    if (!html) {
      if (region) region.remove()
      return
    }
    var holder = document.createElement('div')
    holder.innerHTML = html
    var next = holder.firstChild
    if (!region) {
      var env = detail.querySelector('[data-region="env"]')
      detail.insertBefore(next, env || null)
    } else if (region.dataset.sig !== relationshipSignature(relationships)) {
      region.replaceWith(next)
    }
  }
  function patchRegistration(detail, registration) {
    var region = detail.querySelector('[data-region="registration"]')
    var html = registrationHtml({ registration: registration })
    if (!html) {
      if (region) region.remove()
      return
    }
    if (region && region.dataset.sig === registrationSignature(registration)) return
    var holder = document.createElement('div')
    holder.innerHTML = html
    var next = holder.firstChild
    if (region) region.replaceWith(next)
    else {
      var actions = detail.querySelector('[data-region="actions"]')
      detail.insertBefore(next, actions || null)
    }
  }

  function bindActions(region, s) {
    if (!region) return
    region.querySelectorAll('button[data-action]').forEach(function (button) {
      button.addEventListener('click', function () {
        var result = region.querySelector('.result')
        if (!result) return
        result.className = 'result'; result.textContent = '…'
        fetch(actionUrl(s.uid, button.dataset.action), { method: 'POST', headers: { 'X-RPX-Action': '1' } })
          .then(async function (res) {
            var body = await res.text()
            if (!res.ok) { result.className = 'error result'; result.textContent = body; return }
            result.className = 'result'; result.textContent = 'ok'
            refresh()
          })
          .catch(function (err) { result.className = 'error result'; result.textContent = String(err) })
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
  // Logs stream independently of polling; only (re)connect when the
  // capability itself changes, never on a plain status refresh.
  function syncLogRegion(detail, s) {
    var region = detail.querySelector('[data-region="log"]')
    var canTail = !!(s.capabilities && s.capabilities.canTailLogs)
    if (canTail && !region) {
      var wrap = document.createElement('div')
      wrap.setAttribute('data-region', 'log')
      wrap.innerHTML = '<h2>Logs</h2><pre class="log" id="log-region"></pre>'
      detail.appendChild(wrap)
      tailLogs(s)
    } else if (!canTail && region) {
      if (logSource) { logSource.close(); logSource = null }
      region.remove()
    }
  }

  function mountSite(s) {
    if (logSource) { logSource.close(); logSource = null }
    var container = el('detail-container')
    if (!container) return
    latestCandidates = s.dependencyCandidates || []
    latestUnboundAliases = unboundAliasesOf(s)
    pendingEdits = {}
    container.innerHTML = detailHtml(s)
    patchOpenLink(container, s)
    patchResource()
    bindActions(container.querySelector('[data-region="actions"]'), s)
    bindDependencyList(s)
    bindDependencyEditors(s)
    bindUpstreams(container.querySelector('[data-region="upstreams"]'), s)
    if (s.capabilities && s.capabilities.canTailLogs) tailLogs(s)
    if (bootMode) patchBootBanner(s)
  }
  function patchSite(container, s) {
    var detail = container && container.querySelector('#site-detail')
    if (!detail || detail.dataset.uid !== s.uid) { mountSite(s); return }
    setText(field(detail, 'title'), displayId(s) || s.host)
    patchOpenLink(detail, s)
    var stateNode = field(detail, 'state')
    var stateDot = stateNode && stateNode.querySelector('.dot')
    if (stateDot) stateDot.className = 'dot ' + s.state
    setText(field(detail, 'state-text'), s.state)
    setText(field(detail, 'state-error'), s.error ? ' — ' + s.error : '')
    setText(field(detail, 'pid'), s.pid == null ? '-' : s.pid)
    setText(field(detail, 'uptime'), fmtMs(s.uptimeMs) + ' / ' + idleLabel(s))
    setText(field(detail, 'registered'), fmtRegistrationTime(s.createdAt))
    setText(field(detail, 'upstream'), s.upstream || s.upstreamPort || '-')
    setText(field(detail, 'command'), (s.command || []).join(' '))
    setText(field(detail, 'cwd'), s.cwd || '-')
    var a = s.activity || {}
    setText(field(detail, 'connections'), 'HTTP ' + (a.activeHttp || 0) + ' · WS ' + (a.activeWebSockets || 0))
    var envRegion = detail.querySelector('[data-region="env"]')
    var nextEnv = envRegionHtml(s)
    if (envRegion && envRegion.innerHTML !== nextEnv && !selectionWithin(envRegion))
      envRegion.innerHTML = nextEnv
    patchRelationships(detail, s.relationships)
    latestCandidates = s.dependencyCandidates || []
    latestUnboundAliases = unboundAliasesOf(s)
    patchDependencies(detail, s)
    patchUpstreams(detail, s)
    patchRegistration(detail, s.registration)
    var actionsRegion = detail.querySelector('[data-region="actions"]')
    var sig = actionsSig(s)
    if (actionsRegion && actionsRegion.dataset.sig !== sig) {
      actionsRegion.innerHTML = actionsRegionHtml(s)
      actionsRegion.dataset.sig = sig
      bindActions(actionsRegion, s)
    }
    syncLogRegion(detail, s)
    if (bootMode) patchBootBanner(s)
  }

  // Boot mode banner: spinner + state line while starting, the failure reason
  // when the boot failed. Once the service is running the page hands off to the
  // real app automatically (returnTo, default /) — the route is live by
  // then, so the replacement lands on the app instead of this panel.
  function patchBootBanner(s) {
    var banner = el('boot-banner')
    if (!banner) return
    banner.className = 'boot-banner ' + esc(s.state)
    var icon = banner.querySelector('[data-field="boot-icon"]')
    if (icon) icon.className = s.state === 'starting' ? 'spinner' : 'dot'
    var title = banner.querySelector('[data-field="boot-title"]')
    var sub = banner.querySelector('[data-field="boot-sub"]')
    if (s.state === 'starting') {
      setText(title, 'Starting ' + s.host + '…')
      setText(sub, 'rpx is booting this dev server on demand. Live logs appear below — the page opens the app as soon as it is ready.')
    } else if (s.state === 'failed') {
      setText(title, s.host + ' failed to start')
      setText(sub, s.error || 'Check the logs below, fix the cause, then restart.')
    } else if (s.state === 'sleeping') {
      setText(title, s.host + ' is not running')
      setText(sub, s.wakeBlocked
        ? 'Auto-start is paused: ' + s.wakeBlocked.running + ' of ' + s.wakeBlocked.limit + ' allowed services are already running. Press Start to boot it manually.'
        : 'Use Start below to boot it.')
    } else {
      setText(title, s.host + ' is ready')
      setText(sub, 'Opening the app…')
    }
    if ((s.state === 'running' || s.state === 'active') && !bootRedirected) {
      bootRedirected = true
      window.location.replace(bootReturnTo)
    }
  }

  function refresh() {
    fetch(statusUrl(null), { headers: { 'Accept': 'application/json' } })
      .then(function (res) { return res.json() })
      .then(function (status) {
        if (scope === 'global') {
          patchServices(status.services || [])
          patchGlobalMeta(status)
        } else {
          patchSite(el('detail-container'), status)
        }
      })
      .catch(function () { /* keep last good render */ })
  }

  function schedulePoll() {
    if (pollTimer) clearInterval(pollTimer)
    pollTimer = setInterval(function () {
      if (!document.hidden) refresh()
    }, POLL_MS)
  }

  function refreshResources() {
    if (resourcePending) return
    resourcePending = true
    fetch(resourceUrl(), { headers: { 'Accept': 'application/json' } })
      .then(function (res) {
        if (!res.ok) throw new Error('resource sample unavailable')
        return res.json()
      })
      .then(function (resource) {
        latestResource = resource
        resourceStale = false
        patchResource()
      })
      .catch(function () {
        resourceStale = !!latestResource
        patchResource()
      })
      .finally(function () { resourcePending = false })
  }

  function scheduleResourcePoll() {
    if (resourceTimer) clearInterval(resourceTimer)
    resourceTimer = null
    if (document.hidden) return
    refreshResources()
    resourceTimer = setInterval(refreshResources, RESOURCE_POLL_MS)
  }

  // First paint from the bootstrap, then polls patch in place.
  if (scope === 'global') {
    servicesByUid = Object.create(null)
    ;(boot.status.services || []).forEach(function (s) { servicesByUid[s.uid] = s })
    el('services-body').innerHTML = (boot.status.services || []).map(serviceRowHtml).join('')
    patchGlobalMeta(boot.status)
    // One delegated listener for every row's lifecycle buttons: rows are
    // reconciled in place, so per-row listeners would leak across polls.
    var actionsBody = el('services-body')
    if (actionsBody) actionsBody.addEventListener('click', onRowActionClick)
  } else {
    mountSite(boot.status)
  }
  schedulePoll()
  scheduleResourcePoll()
  document.addEventListener('visibilitychange', scheduleResourcePoll)
})()
`

export function renderDashboardHtml(options: RenderDashboardOptions): Response {
  const { scope, bootstrap, sitePath, boot = false } = options
  // Boot mode only makes sense for a single site's panel.
  const bootMode = boot && scope === 'site'
  const statusLiteral = scope === 'global' ? '/status.json' : `${sitePath}/status.json`
  const bootstrapRecord = bootstrap as Record<string, unknown>
  const managementUrl = typeof bootstrapRecord.managementUrl === 'string' && bootstrapRecord.managementUrl.length > 0
    ? bootstrapRecord.managementUrl
    : undefined
  const daemonVersion = typeof bootstrapRecord.daemonVersion === 'string' && bootstrapRecord.daemonVersion.length > 0
    ? bootstrapRecord.daemonVersion
    : undefined
  const bootstrapWithMeta = { ...bootstrapRecord, scope, sitePath, boot: bootMode }
  const bootBanner = bootMode
    ? `<div id="boot-banner" class="boot-banner starting"><span class="spinner" data-field="boot-icon"></span><p><strong data-field="boot-title">Starting…</strong><br><span id="boot-banner-sub" data-field="boot-sub"></span></p></div>`
    : ''
  const siteHomeLink = scope === 'site' && !bootMode && managementUrl
    ? `<a id="site-home-link" class="site-home-link" href="${escapeHtml(managementUrl)}">Home</a>`
    : ''
  const siteHeader = scope === 'site' && (siteHomeLink || daemonVersion)
    ? `<div id="site-header" class="site-header" aria-label="Dashboard navigation">${siteHomeLink}${daemonVersion ? `<span id="site-daemon-version" class="daemon-version">rpx v${escapeHtml(daemonVersion)}</span>` : ''}</div>`
    : ''
  const globalDaemonVersion = scope === 'global'
    && typeof (bootstrapRecord.status as { daemon?: { version?: unknown } } | undefined)?.daemon?.version === 'string'
    ? (bootstrapRecord.status as { daemon: { version: string } }).daemon.version
    : undefined
  const globalSection = scope === 'global'
  ? `
    <h1>rpx dashboard</h1>
    <p class="meta" id="global-meta"><span id="global-daemon-version" class="daemon-version">${globalDaemonVersion ? `rpx v${escapeHtml(globalDaemonVersion)} · ` : ''}</span><span id="global-status-meta"></span><span id="global-resources"> · -</span><a id="global-trust-link" class="global-trust-link" href="/trust">证书安装说明</a></p>
    <h2>Services</h2>
    <div class="table-wrap">
      <table id="services-table">
        <colgroup>
          <col style="width: 2.5rem">
          <col style="width: 11rem">
          <col style="width: 10rem">
          <col style="width: 16rem">
          <col style="width: 20rem">
          <col style="width: 5.5rem">
          <col style="width: 9rem">
          <col style="width: 5.5rem">
          <col style="width: 7.5rem">
          <col style="width: 7.5rem">
          <col style="width: 5rem">
          <col style="width: 12rem">
          <col style="width: 16rem">
        </colgroup>
        <thead><tr><th></th><th>ID</th><th>Host</th><th>Public URL</th><th>CWD</th><th>Kind</th><th>Upstream / port</th><th>PID</th><th>Uptime</th><th>Idle</th><th>HTTP/WS</th><th>Registered</th><th>Actions</th></tr></thead>
        <tbody id="services-body"></tbody>
      </table>
    </div>
    <div id="toast" class="toast" role="status" aria-live="polite" hidden></div>
    `
    : `${siteHeader}${bootBanner}<div id="detail-container"></div>`

  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="icon" type="image/svg+xml" href="${DASHBOARD_ICON}">
<title>${bootMode ? 'Starting service' : 'rpx dashboard'}</title>
<style>${STYLE}</style>
</head>
<body${bootMode ? ' class="boot-mode"' : ''}>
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
