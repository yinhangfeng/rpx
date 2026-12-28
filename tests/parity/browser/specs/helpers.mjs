//! Shared fixtures and interaction helpers for the browser parity specs.
//!
//! Both sides are registered through the same CLI flags and the same fixture
//! files, so the only variable between them is the implementation under test.

import { dashboardConfig } from '../lib/sandbox.mjs'

/** Debug timestamped step log, gated by RPX_PARITY_DEBUG. */
export function stepLog(label) {
  if (process.env.RPX_PARITY_DEBUG === '1')
    console.warn(`[step] ${label} @${Math.round(performance.now())}`)
}

/**
 * Write a dev server that answers HTTP but prints no access log.
 *
 * The running fixtures must not put probe traffic in their own log: the two
 * daemons probe for readiness differently (DIV-003), so an access log would
 * make the panel depend on how many rounds readiness took.
 */
export function quietServer(sandbox, rel = 'project/serve.py', port = sandbox.listenPortStart + 10) {
  sandbox.write(rel, [
    'import http.server, sys',
    'class Quiet(http.server.SimpleHTTPRequestHandler):',
    '    def log_message(self, *args):',
    '        pass',
    "http.server.ThreadingHTTPServer(('127.0.0.1', int(sys.argv[1])), Quiet).serve_forever()",
    '',
  ].join('\n'))
  return ['python3', rel.replace('project/', ''), String(port)]
}

/**
 * Write a child that serves HTML on one port and JSON on another, so upstream
 * discovery has to classify and choose between two HTTP backends.
 */
export function multiPortServer(sandbox, { htmlPort, jsonPort }) {
  sandbox.write('project/multi.py', [
    'import http.server, sys, threading',
    'class HTML(http.server.BaseHTTPRequestHandler):',
    '    def log_message(self, *args): pass',
    '    def do_GET(self):',
    '        body = b"<!doctype html><title>app</title>app"',
    '        self.send_response(200)',
    '        self.send_header("content-type", "text/html; charset=utf-8")',
    '        self.send_header("content-length", str(len(body)))',
    '        self.end_headers()',
    '        self.wfile.write(body)',
    'class JSON(http.server.BaseHTTPRequestHandler):',
    '    def log_message(self, *args): pass',
    '    def do_GET(self):',
    '        body = b"{ \\"ok\\": true }"',
    '        self.send_response(200)',
    '        self.send_header("content-type", "application/json")',
    '        self.send_header("content-length", str(len(body)))',
    '        self.end_headers()',
    '        self.wfile.write(body)',
    'html = http.server.ThreadingHTTPServer(("127.0.0.1", int(sys.argv[1])), HTML)',
    'json = http.server.ThreadingHTTPServer(("127.0.0.1", int(sys.argv[2])), JSON)',
    'threading.Thread(target=json.serve_forever, daemon=True).start()',
    'html.serve_forever()',
    '',
  ].join('\n'))
  return ['python3', 'multi.py', String(htmlPort), String(jsonPort)]
}

/**
 * Write the shared dashboard config, optionally with a custom startup timeout.
 */
export function writeConfig(sandbox, { startupTimeoutMs } = {}) {
  const base = dashboardConfig({ dashboardPort: sandbox.dashboardPort })
  sandbox.writeJson('state/config.json', startupTimeoutMs
    ? { ...base, daemon: { ...base.daemon, startupTimeoutMs } }
    : base)
}

/**
 * Register one service on its own dedicated listener (the one that serves the
 * per-site panel). `command` is the child command; `extra` are CLI flags.
 */
export async function registerListenerService(sandbox, command, { id = 'app', extra = [] } = {}) {
  sandbox.writeJson('project/package.json', { name: 'app', private: true })
  const result = await sandbox.cli([
    'register',
    '--cwd', sandbox.project,
    '--id', id,
    '--listen-port', String(sandbox.listenPortStart),
    '--listen-address', '127.0.0.1',
    '--listen-protocol', 'http',
    '--skip-spawn',
    '--json',
    ...extra,
    '--',
    ...command,
  ])
  if (result.code !== 0)
    throw new Error(`register ${id} failed: ${result.stderr || result.stdout}`)
}

/**
 * Register a managed service without spawning it. Used as a dependency target:
 * it never needs the shared 80/443 gateway the sandbox cannot bind. Its listener
 * port is auto-allocated by the daemon on both sides.
 */
export async function registerPlainService(sandbox, command, { id, extra = [] } = {}) {
  const result = await sandbox.cli([
    'register',
    '--cwd', sandbox.project,
    '--id', id,
    '--skip-spawn',
    '--json',
    ...extra,
    '--',
    ...command,
  ])
  if (result.code !== 0)
    throw new Error(`register ${id} failed: ${result.stderr || result.stdout}`)
}

/** Panel URL: the service's own listener, not the shared gateway. */
export function panelURL(sandbox) {
  return `http://127.0.0.1:${sandbox.listenPortStart}/__rpx__/`
}

/**
 * Dispatch a click directly on the node through the page.
 *
 * The wide console table renders its action buttons outside the default
 * viewport, so Playwright's actionability stalls scrolling them into place. The
 * buttons are wired through a delegated listener, so a synthetic `click()` on
 * the node bubbles to the same handler; this exercises the real interaction
 * without depending on viewport geometry. No force click is used.
 */
export async function clickAction(page, selector) {
  await page.evaluate(sel => document.querySelector(sel)?.click(), selector)
}

/**
 * Wait for a matching action XHR to complete (response received). The only
 * pre-action wait used in the specs: a target request finishing, then a
 * selector text/state change.
 */
export async function waitRequestFinished(page, predicate) {
  const response = await page.waitForResponse(r => predicate(r.request()))
  return response
}

/** Match a POST to a management action endpoint (`/action/<verb>`). */
export function actionRequest(verb) {
  return request => request.method() === 'POST'
    && /\/action\/[a-z]+$/.test(new URL(request.url()).pathname)
    && new URL(request.url()).pathname.endsWith(`/action/${verb}`)
}

/** Match a POST to the per-site dependencies endpoint (`/__rpx__/deps`). */
export function depsRequest() {
  return request => request.method() === 'POST'
    && new URL(request.url()).pathname.endsWith('/deps')
}
