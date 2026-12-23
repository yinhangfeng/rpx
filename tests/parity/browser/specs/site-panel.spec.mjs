//! The per-site console panel, reached through the service's own listener.
//!
//! `/__rpx__/` on the dedicated listener answers in every lifecycle state: the
//! listener is bound before the managed process is, so the panel is what a user
//! sees while a service is sleeping, booting, failed or running. Four states are
//! compared against the TypeScript baseline at both viewports.

import { expect, test } from '@playwright/test'

import { observe } from '../lib/observe.mjs'
import { scenario } from '../lib/parity.mjs'
import { dashboardConfig } from '../lib/sandbox.mjs'

/** Nodes the panel is built from; a missing one is a difference, not a skip. */
const SELECTORS = [
  'body',
  '#site-header',
  '#site-home-link',
  '#site-daemon-version',
  '#boot-banner',
  '#detail-container',
  '#site-detail',
  '#site-detail h1',
  '#site-detail dl.kv',
  '[data-field="state"]',
  '[data-field="state-text"]',
  '[data-field="pid"]',
  '[data-field="uptime"]',
  '[data-field="resources"]',
  '[data-field="command"]',
  '[data-field="cwd"]',
  '[data-field="connections"]',
  '[data-region="actions"]',
  '[data-region="env"]',
  '[data-region="dependencies"]',
  '[data-region="dependency-editors"]',
  '[data-region="log"]',
  '#log-region',
]

/**
 * Write a dev server that answers HTTP but logs nothing.
 *
 * The running/starting fixtures must not put *probe* traffic in their own log:
 * the two daemons probe for readiness differently (see DIV-003), so an access
 * log would make the panel diff depend on how many rounds readiness took.
 */
function quietServer(sandbox, rel = 'project/serve.py') {
  sandbox.write(rel, [
    'import http.server, sys',
    'class Quiet(http.server.SimpleHTTPRequestHandler):',
    '    def log_message(self, *args):',
    '        pass',
    "http.server.ThreadingHTTPServer(('127.0.0.1', int(sys.argv[1])), Quiet).serve_forever()",
    '',
  ].join('\n'))
  return ['python3', rel.replace('project/', ''), String(sandbox.listenPortStart + 10)]
}

/**
 * Register the panel's service against this side's own listener.
 *
 * The listener port comes from the shared block, so both sides bind the same
 * one; the upstream is only reached when the state under test needs a live
 * process.
 */
async function registerPanel(sandbox, command, { startupTimeoutMs } = {}) {
  sandbox.writeJson('project/package.json', { name: 'app', private: true })
  sandbox.writeJson('state/config.json', dashboardConfig({
    dashboardPort: sandbox.dashboardPort,
    extra: startupTimeoutMs
      ? { daemon: { ...dashboardConfig({ dashboardPort: sandbox.dashboardPort }).daemon, startupTimeoutMs } }
      : {},
  }))
  const result = await sandbox.cli([
    'register',
    '--cwd', sandbox.project,
    '--id', 'app',
    '--listen-port', String(sandbox.listenPortStart),
    '--listen-address', '127.0.0.1',
    '--listen-protocol', 'http',
    '--skip-spawn',
    '--json',
    '--',
    ...command,
  ])
  if (result.code !== 0)
    throw new Error(`register failed: ${result.stderr || result.stdout}`)
}

/** The panel URL: the service's own listener, not the shared gateway. */
function panelURL(sandbox) {
  return `http://127.0.0.1:${sandbox.listenPortStart}/__rpx__/`
}

test.describe('site panel', () => {
  for (const viewport of ['desktop', 'mobile']) {
    test(`sleeping service (${viewport})`, async () => {
      await scenario({
        name: 'site-sleeping',
        viewports: [viewport],
        selectors: SELECTORS,
        fixture: async (sandbox) => {
          await registerPanel(sandbox, quietServer(sandbox))
        },
        run: async ({ page, sandbox }) => {
          const response = await page.goto(panelURL(sandbox), { waitUntil: 'load' })
          expect(response?.status(), 'panel status').toBe(200)
          await page.waitForFunction(() => (document.querySelector('[data-field="state-text"]')?.textContent ?? '') !== '')
          return observe(page, { selectors: SELECTORS })
        },
      })
    })

    test(`failed service (${viewport})`, async () => {
      await scenario({
        name: 'site-failed',
        viewports: [viewport],
        selectors: SELECTORS,
        fixture: async (sandbox) => {
          await registerPanel(sandbox, ['sh', '-c', 'echo boom >&2; exit 7'])
        },
        run: async ({ page, sandbox }) => {
          // The start fails by design; the panel has to report why.
          await sandbox.cli(['start', 'app'])
          const response = await page.goto(panelURL(sandbox), { waitUntil: 'load' })
          expect(response?.status(), 'panel status').toBe(200)
          await page.waitForFunction(() => document.querySelector('[data-field="state-text"]')?.textContent === 'failed')
          return observe(page, { selectors: SELECTORS })
        },
      })
    })

    test(`starting service (${viewport})`, async () => {
      await scenario({
        name: 'site-starting',
        viewports: [viewport],
        selectors: SELECTORS,
        fixture: async (sandbox) => {
          const server = quietServer(sandbox)
          await registerPanel(
            sandbox,
            // The boot window has to outlast the settle loop: the page is
            // captured only once its DOM stops changing, and a shorter sleep let
            // the service reach `running` mid-settle.
            ['sh', '-c', `echo booting >&2; sleep 12; exec ${server.join(' ')}`],
            { startupTimeoutMs: 20_000 },
          )
        },
        run: async ({ page, sandbox }) => {
          // Do not await the start: the panel must be captured inside the boot
          // window, which is exactly the state a user sees.
          const starting = sandbox.cli(['start', 'app'])
          await page.goto(panelURL(sandbox), { waitUntil: 'load' })
          await page.waitForFunction(() => document.querySelector('[data-field="state-text"]')?.textContent === 'starting')
          const observed = await observe(page, { selectors: SELECTORS })
          await starting.catch(() => {})
          return observed
        },
      })
    })

    test(`running service (${viewport})`, async () => {
      await scenario({
        name: 'site-running',
        viewports: [viewport],
        selectors: SELECTORS,
        fixture: async (sandbox) => {
          await registerPanel(sandbox, quietServer(sandbox))
        },
        run: async ({ page, sandbox }) => {
          await sandbox.cliOk(['start', 'app'])
          const response = await page.goto(panelURL(sandbox), { waitUntil: 'load' })
          expect(response?.status(), 'panel status').toBe(200)
          await page.waitForFunction(() => document.querySelector('[data-field="state-text"]')?.textContent === 'running')
          return observe(page, { selectors: SELECTORS })
        },
      })
    })
  }
})