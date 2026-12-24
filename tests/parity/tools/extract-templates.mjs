//! Extract the baseline's server-rendered markup into the crate's template
//! assets.
//!
//! The pages rpx serves are fixed templates with a handful of interpolated
//! values, so the port does not *reimplement* them: it renders the baseline's own
//! markup, byte for byte. This script reads the pinned TS baseline, evaluates its
//! template literals the way the runtime would (`\${` becomes `${`, `\\` becomes
//! `\`), and replaces each interpolation with a `{{name}}` placeholder that the
//! Rust side fills in.
//!
//! Run it after re-pointing the baseline:
//!
//! ```text
//! node tests/parity/tools/extract-templates.mjs            # rewrite the assets
//! node tests/parity/tools/extract-templates.mjs --check    # fail on drift
//! ```
//!
//! `--check` is what the harness runs: if the baseline's markup moved, the page
//! comparison must fail loudly instead of quietly comparing two different
//! templates.

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'

const here = dirname(fileURLToPath(import.meta.url))
const repo = resolve(here, '../../..')
const baselineRoot = process.env.RPX_PARITY_BASELINE ?? join(repo, '../rpx-main-baseline')
const sourceDir = join(baselineRoot, 'packages/rpx/src')
const outDir = join(repo, 'crates/rpx/templates')

const check = process.argv.includes('--check')

/** Read a baseline source file, failing with the path we tried. */
function source(name) {
  try {
    return readFileSync(join(sourceDir, name), 'utf8')
  }
  catch (error) {
    throw new Error(`cannot read baseline source ${join(sourceDir, name)}: ${error.message}`)
  }
}

/**
 * Index just past the backtick that closes the template literal starting at
 * `start` (which must point at a backtick).
 *
 * Template literals nest: an interpolation can hold another one, which holds
 * another backtick. Tracking the depth is what keeps the scanner from stopping at
 * the wrong backtick — the bug that silently truncated the app script before.
 */
function closeOfTemplate(text, start) {
  let depth = 0
  // `start` is the opening backtick; scanning from it would close immediately.
  for (let i = start + 1; i < text.length; i += 1) {
    const ch = text[i]
    if (ch === '\\') { i += 1; continue }
    if (ch === '`' && depth === 0)
      return i + 1
    if (ch === '$' && text[i + 1] === '{') { depth += 1; i += 1; continue }
    if (ch === '}' && depth > 0) { depth -= 1; continue }
  }
  throw new Error('unterminated template literal')
}

/**
 * Replace every `${...}` with `{{name}}`.
 *
 * `names` maps the *expression text* to a placeholder name. An expression that is
 * not in the map is a hard error: a new interpolation in the baseline is a new
 * value the Rust side has to supply, and guessing a name would hide it.
 */
function template(text, names, where) {
  // The response body is the *evaluated* template literal: escapes like `\..` or
  // `\u2026` collapse before the bytes reach the browser, so copying the source
  // text would ship something the baseline never sends. Build the literal once
  // with a marker per interpolation and let the engine evaluate it — that makes
  // V8's own escape handling the oracle instead of a hand-written table.
  let patched = ''
  let i = 0
  const filled = []
  while (i < text.length) {
    const ch = text[i]
    if (ch === '\\') {
      // Keep the pair verbatim so the engine collapses it exactly once.
      patched += ch + (text[i + 1] ?? '')
      i += 2
      continue
    }
    if (ch === '$' && text[i + 1] === '{') {
      const end = closeOfInterpolation(text, i + 2)
      const expression = text.slice(i + 2, end).trim()
      const name = names[expression]
      if (!name)
        throw new Error(`${where}: unmapped interpolation \`\${${expression}}\``)
      const marker = `__RPXPLACEHOLDER${filled.length}__`
      filled.push({ marker, name })
      patched += marker
      i = end + 1
      continue
    }
    patched += ch
    i += 1
  }
  // eslint-disable-next-line no-new-func
  let value = new Function(`return \`${patched}\``)()
  for (const { marker, name } of filled)
    value = value.split(marker).join(`{{${name}}}`)
  return value
}

/** Index of the `}` that closes the interpolation whose body starts at `start`. */
function closeOfInterpolation(text, start) {
  let depth = 0
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i]
    if (ch === '\\') { i += 1; continue }
    if (ch === '`') { i = closeOfTemplate(text, i) - 1; continue }
    if (ch === '\'' || ch === '"') {
      const quote = ch
      i += 1
      while (i < text.length && text[i] !== quote) {
        if (text[i] === '\\') i += 1
        i += 1
      }
      continue
    }
    if (ch === '{') { depth += 1; continue }
    if (ch === '}') {
      if (depth === 0) return i
      depth -= 1
    }
  }
  throw new Error('unterminated interpolation')
}

/** Slice out the template literal that follows `marker` in `text`. */
function literalAfter(text, marker, where) {
  const at = text.indexOf(marker)
  if (at < 0)
    throw new Error(`${where}: cannot find ${marker}`)
  const tick = text.indexOf('`', at)
  if (tick < 0)
    throw new Error(`${where}: no template literal after ${marker}`)
  const end = closeOfTemplate(text, tick)
  return { body: text.slice(tick + 1, end - 1), start: tick }
}

/** Static text of a template literal (no interpolation allowed). */
function staticLiteral(text, marker, where) {
  const { body } = literalAfter(text, marker, where)
  // `\${...}` in the source is *text* to the runtime, so only an unescaped
  // interpolation is a real one; `template()` with an empty map enforces that.
  return template(body, {}, where)
}

const DASHBOARD_NAMES = {
  DASHBOARD_ICON: 'icon',
  'bootMode ? \'Starting service\' : \'rpx dashboard\'': 'title',
  STYLE: 'style',
  'bootMode ? \' class="boot-mode"\' : \'\'': 'boot_class',
  globalSection: 'section',
  'escapeHtml(statusLiteral)': 'status_literal',
  'safeBootstrapJson(bootstrapWithMeta)': 'bootstrap',
  APP_SCRIPT: 'script',
}

const GLOBAL_SECTION_NAMES = {
  'globalDaemonVersion ? `rpx v${escapeHtml(globalDaemonVersion)} · ` : \'\'': 'daemon_version_span',
}

const SITE_HEADER_NAMES = {
  siteHomeLink: 'home_link',
  'daemonVersion ? `<span id="site-daemon-version" class="daemon-version">rpx v${escapeHtml(daemonVersion)}</span>` : \'\'': 'version_span',
}

const SPLASH_PAGE_NAMES = {
  refresh: 'refresh_meta',
  'escapeHtml(title)': 'title',
  STYLE: 'style',
  body: 'body',
}

const assets = new Map()

function asset(name, content, provenance) {
  if (assets.has(name))
    throw new Error(`duplicate asset ${name}`)
  assets.set(name, { content, provenance })
}

// --- dashboard-page.ts ------------------------------------------------------

const dashboardPage = source('dashboard-page.ts')
const style = staticLiteral(dashboardPage, 'const STYLE =', 'dashboard-page.ts STYLE')
const appScript = staticLiteral(dashboardPage, 'const APP_SCRIPT =', 'dashboard-page.ts APP_SCRIPT')
const globalSection = template(
  literalAfter(dashboardPage, "const globalSection = scope === 'global'", 'dashboard-page.ts globalSection').body,
  GLOBAL_SECTION_NAMES,
  'dashboard-page.ts globalSection',
)
const dashboardShell = template(
  literalAfter(dashboardPage, 'const html = `<!doctype html>', 'dashboard-page.ts renderDashboardHtml').body,
  DASHBOARD_NAMES,
  'dashboard-page.ts renderDashboardHtml',
)
const siteHomeLink = template(
  literalAfter(dashboardPage, 'const siteHomeLink = scope === \'site\'', 'dashboard-page.ts siteHomeLink').body.trim(),
  { 'escapeHtml(managementUrl)': 'url' },
  'dashboard-page.ts siteHomeLink',
)
const siteHeader = template(
  literalAfter(dashboardPage, 'const siteHeader = scope === \'site\'', 'dashboard-page.ts siteHeader').body.trim(),
  SITE_HEADER_NAMES,
  'dashboard-page.ts siteHeader',
)
const bootBanner = staticLiteral(dashboardPage, 'const bootBanner = bootMode', 'dashboard-page.ts bootBanner')
const trustBody = template(
  literalAfter(dashboardPage, 'const body = `\n  <main class="detail"', 'dashboard-page.ts renderTrustPage body').body,
  { urls: 'console_block', 'escapeHtml(input.caUrl)': 'ca_url' },
  'dashboard-page.ts renderTrustPage body',
)
const trustShell = template(
  literalAfter(dashboardPage, 'const html = `<!doctype html>\n<html lang="en">\n<head>\n<meta charset="utf-8">\n<meta name="viewport" content="width=device-width, initial-scale=1">\n<title>Trust rpx CA</title>', 'dashboard-page.ts renderTrustPage').body,
  { TRUST_STYLE: 'style', body: 'body' },
  'dashboard-page.ts renderTrustPage',
)

const globalVersion = template(
  literalAfter(dashboardPage, 'globalDaemonVersion ? `rpx v', 'dashboard-page.ts globalSection version').body,
  { 'escapeHtml(globalDaemonVersion)': 'version' },
  'dashboard-page.ts globalSection version',
)
const siteVersion = template(
  literalAfter(dashboardPage, 'daemonVersion ? `<span id="site-daemon-version"', 'dashboard-page.ts siteHeader version').body,
  { 'escapeHtml(daemonVersion)': 'version' },
  'dashboard-page.ts siteHeader version',
)
const trustConsole = template(
  literalAfter(dashboardPage, '? `<p class="meta">Console: ', 'dashboard-page.ts renderTrustPage console').body,
  { "input.managementUrls.map(u => `<a href=\"${escapeHtml(u)}\">${escapeHtml(u)}</a>`).join(' ')": 'links' },
  'dashboard-page.ts renderTrustPage console',
)
const trustConsoleLink = template(
  literalAfter(dashboardPage, 'input.managementUrls.map(u => `<a href=', 'dashboard-page.ts renderTrustPage console link').body,
  { 'escapeHtml(u)': 'url' },
  'dashboard-page.ts renderTrustPage console link',
)

asset('dashboard.css', style, 'packages/rpx/src/dashboard-page.ts · const STYLE')
asset('dashboard.js', appScript, 'packages/rpx/src/dashboard-page.ts · const APP_SCRIPT')
asset('dashboard.html', dashboardShell, 'packages/rpx/src/dashboard-page.ts · renderDashboardHtml')
asset('dashboard-global.html', globalSection, 'packages/rpx/src/dashboard-page.ts · const globalSection')
asset('dashboard-site-header.html', siteHeader, 'packages/rpx/src/dashboard-page.ts · const siteHeader')
asset('dashboard-site-home-link.html', siteHomeLink, 'packages/rpx/src/dashboard-page.ts · const siteHomeLink')
asset('dashboard-boot-banner.html', bootBanner, 'packages/rpx/src/dashboard-page.ts · const bootBanner')
asset('dashboard-global-version.html', globalVersion, 'packages/rpx/src/dashboard-page.ts · globalSection daemon version')
asset('dashboard-site-version.html', siteVersion, 'packages/rpx/src/dashboard-page.ts · siteHeader daemon version')
asset('trust-console.html', trustConsole, 'packages/rpx/src/dashboard-page.ts · renderTrustPage console block')
asset('trust-console-link.html', trustConsoleLink, 'packages/rpx/src/dashboard-page.ts · renderTrustPage console link')
asset('trust.html', trustShell, 'packages/rpx/src/dashboard-page.ts · renderTrustPage shell')
asset('trust-body.html', trustBody, 'packages/rpx/src/dashboard-page.ts · renderTrustPage body')

// --- dashboard-icon.ts ------------------------------------------------------

const iconSource = source('dashboard-icon.ts')
const icon = staticLiteral(iconSource, 'const GLYPH =', 'dashboard-icon.ts GLYPH')
asset('dashboard-icon.svg', icon, 'packages/rpx/src/dashboard-icon.ts · const GLYPH')

// --- site-splash.ts --------------------------------------------------------

const splash = source('site-splash.ts')
const splashStyle = staticLiteral(splash, 'const STYLE =', 'site-splash.ts STYLE')
const splashPageShell = template(
  literalAfter(splash, 'return `<!doctype html>', 'site-splash.ts page').body,
  SPLASH_PAGE_NAMES,
  'site-splash.ts page',
)
const starting = template(
  literalAfter(splash, 'const body = `\n    <div class="row"><div class="spinner">', 'site-splash.ts renderStartingPage').body,
  { 'escapeHtml(opts.host)': 'host', seconds: 'seconds', logBlock: 'log_block' },
  'site-splash.ts renderStartingPage',
)
const failed = template(
  literalAfter(splash, 'const body = `\n    <div class="row"><div class="dot">', 'site-splash.ts renderFailedPage').body,
  { 'escapeHtml(opts.host)': 'host', 'escapeHtml(opts.error)': 'error', logBlock: 'log_block' },
  'site-splash.ts renderFailedPage',
)
const paused = template(
  literalAfter(splash, 'const body = `\n    <div class="row"><div class="dot"></div><h1>${escapeHtml(opts.host)} is not running', 'site-splash.ts renderAutoStartPausedPage').body,
  { 'escapeHtml(opts.host)': 'host', 'opts.running': 'running', 'opts.limit': 'limit' },
  'site-splash.ts renderAutoStartPausedPage',
)
const startingLog = template(
  literalAfter(splash, 'const logBlock = opts.logTail ?', 'site-splash.ts starting logBlock').body,
  { 'escapeHtml(opts.logTail)': 'log_tail' },
  'site-splash.ts starting logBlock',
)
const failedLog = template(
  literalAfter(splash, 'const logBlock = opts.logTail\n    ?', 'site-splash.ts failed logBlock').body,
  { 'escapeHtml(opts.logTail)': 'log_tail' },
  'site-splash.ts failed logBlock',
)

const splashRefresh = template(
  literalAfter(splash, 'refreshSeconds > 0 ? `<meta http-equiv="refresh"', 'site-splash.ts page refresh').body,
  { refreshSeconds: 'seconds' },
  'site-splash.ts page refresh',
)

asset('splash.css', splashStyle, 'packages/rpx/src/site-splash.ts · const STYLE')
asset('splash-refresh.html', splashRefresh, 'packages/rpx/src/site-splash.ts · page() refresh meta')
asset('splash-page.html', splashPageShell, 'packages/rpx/src/site-splash.ts · page()')
asset('splash-starting.html', starting, 'packages/rpx/src/site-splash.ts · renderStartingPage body')
asset('splash-failed.html', failed, 'packages/rpx/src/site-splash.ts · renderFailedPage body')
asset('splash-autostart-paused.html', paused, 'packages/rpx/src/site-splash.ts · renderAutoStartPausedPage body')
const failedEmpty = staticLiteral(splash, '`<p>No output was captured.</p>`', 'site-splash.ts failed empty logBlock')

asset('splash-starting-log.html', startingLog, 'packages/rpx/src/site-splash.ts · renderStartingPage logBlock')
asset('splash-failed-empty.html', failedEmpty, 'packages/rpx/src/site-splash.ts · renderFailedPage empty logBlock')
asset('splash-failed-log.html', failedLog, 'packages/rpx/src/site-splash.ts · renderFailedPage logBlock')

// --- project-view-page.ts --------------------------------------------------

const projectViewPage = source('project-view-page.ts')
const projectViewTemplate = source('project-view.stx')
const projectViewStyle = source('project-view.css')
const projectViewClient = source('project-view-client.ts')

/**
 * The baseline serves the browser bundle Bun's transpiler produces. Reproduce it
 * with the same transpiler instead of hand-porting 650 lines of client code: the
 * response body is then the baseline's own bytes, not a copy of its source.
 */
function transpileClient(sourceText) {
  return execFileSync('bun', ['-e', `
    const source = await Bun.stdin.text()
    process.stdout.write(new Bun.Transpiler({ loader: 'ts', target: 'browser' }).transformSync(source))
  `], { input: sourceText, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 })
}

const projectViewClientJs = transpileClient(projectViewClient)

asset('project-view.stx', projectViewTemplate, 'packages/rpx/src/project-view.stx')
asset('project-view.css', projectViewStyle, 'packages/rpx/src/project-view.css')
asset('project-view-client.js', projectViewClientJs, 'packages/rpx/src/project-view-client.ts · Bun.Transpiler({ loader: ts, target: browser })')

// --- write or check --------------------------------------------------------

const header = (provenance) => `<!--
  Generated from the pinned TS baseline; do not edit by hand.
  source: ${provenance}
  regenerate: node tests/parity/tools/extract-templates.mjs
-->
`

let drift = 0
if (!check)
  mkdirSync(outDir, { recursive: true })

const manifest = {}
for (const [name, { content, provenance }] of [...assets].sort(([a], [b]) => a.localeCompare(b))) {
  const text = `${header(provenance)}${content}`
  manifest[name] = {
    provenance,
    sha256: createHash('sha256').update(text).digest('hex'),
  }
  const path = join(outDir, name)
  if (check) {
    let existing
    try {
      existing = readFileSync(path, 'utf8')
    }
    catch {
      console.error(`missing template asset: ${path}`)
      drift += 1
      continue
    }
    if (existing !== text) {
      console.error(`template asset drifted from the baseline: ${name} (${provenance})`)
      drift += 1
    }
    continue
  }
  writeFileSync(path, text)
}

manifest._baseline = {
  root: baselineRoot,
  files: ['packages/rpx/src/dashboard-page.ts', 'packages/rpx/src/dashboard-icon.ts', 'packages/rpx/src/site-splash.ts', 'packages/rpx/src/project-view.stx', 'packages/rpx/src/project-view.css', 'packages/rpx/src/project-view-client.ts'],
}

if (check) {
  const lockPath = join(repo, 'tests/parity/baseline.lock.json')
  const lock = JSON.parse(readFileSync(lockPath, 'utf8'))
  const recorded = lock.templates ?? {}
  for (const [name, entry] of Object.entries(manifest)) {
    if (name.startsWith('_')) continue
    if (recorded[name]?.sha256 !== entry.sha256) {
      console.error(`baseline.lock.json is stale for template ${name}: run extract-templates.mjs`)
      drift += 1
    }
  }
  if (drift > 0) {
    console.error(`\n${drift} template drift(s): the baseline markup changed, re-extract and re-run the page comparison`)
    process.exit(1)
  }
  console.log(`templates: ${Object.keys(manifest).length - 1} assets match the baseline`)
  process.exit(0)
}

writeFileSync(join(outDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`)

const lockPath = join(repo, 'tests/parity/baseline.lock.json')
const lock = JSON.parse(readFileSync(lockPath, 'utf8'))
const templates = Object.fromEntries(Object.entries(manifest).filter(([name]) => !name.startsWith('_')))
lock.templates = templates
writeFileSync(lockPath, `${JSON.stringify(lock, null, 2)}\n`)
console.log(`wrote ${assets.size} template assets and refreshed baseline.lock.json`)