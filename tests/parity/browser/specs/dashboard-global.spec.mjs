//! The global console page (`/` on the management listener).
//!
//! State is fixture-driven: the page renders its rows from the bootstrap
//! document the daemon inlines, so a scenario only has to produce the registry
//! records (and, for boot states, the log files) the daemon reads.

import { expect, test } from '@playwright/test'

import { observe } from '../lib/observe.mjs'
import { scenario } from '../lib/parity.mjs'
import { dashboardConfig } from '../lib/sandbox.mjs'

/**
 * Register one managed service whose command is a plain file server.
 *
 * `--listen-port` is taken from the shared port block, so both sides allocate
 * the same listener and the same upstream; `--skip-spawn` keeps registration
 * from racing the daemon (the scenario starts the service when it wants one).
 */
async function registerService(sandbox, { id = 'app', upstream }) {
  const result = await sandbox.cli([
    'register',
    '--cwd', sandbox.project,
    '--id', id,
    '--listen-port', String(sandbox.listenPortStart),
    '--listen-address', '127.0.0.1',
    '--listen-protocol', 'http',
    '--skip-spawn',
    '--json',
    '--',
    'python3', '-m', 'http.server', String(upstream),
  ])
  if (result.code !== 0)
    throw new Error(`register ${id} failed: ${result.stderr || result.stdout}`)
}

/** Nodes the console is built from; a missing one is a difference, not a skip. */
const SELECTORS = [
  'body',
  'h1',
  'p.meta',
  '#global-daemon-version',
  '#global-status-meta',
  '#global-resources',
  '#global-trust-link',
  'h2',
  '.table-wrap',
  '#services-table',
  '#services-table colgroup',
  '#services-table thead tr',
  '#services-table thead th',
  '#services-body',
  '#toast',
]

test.describe('global dashboard', () => {
  for (const viewport of ['desktop', 'mobile']) {
    test(`empty state (${viewport})`, async () => {
      await scenario({
        name: 'global-empty',
        viewports: [viewport],
        selectors: SELECTORS,
        requests: true,
        fixture: async (sandbox) => {
          sandbox.writeJson('state/config.json', dashboardConfig({ dashboardPort: sandbox.dashboardPort }))
        },
        run: async ({ page, sandbox }) => {
          const response = await page.goto(`${sandbox.dashboardURL}/`, { waitUntil: 'load' })
          expect(response?.status(), 'dashboard status').toBe(200)
          // The inline script paints the first state synchronously from the
          // bootstrap document; the meta line is its own proof that it ran
          // (the baseline renders no rows at all when no service is known).
          await page.waitForFunction(() => (document.getElementById('global-status-meta')?.textContent ?? '').trim() !== '')
          return observe(page, { selectors: SELECTORS })
        },
      })
    })
  }
})
test.describe('global dashboard · service rows', () => {
  for (const viewport of ['desktop', 'mobile']) {
    test(`registered service, not started (${viewport})`, async () => {
      await scenario({
        name: 'global-service-sleeping',
        viewports: [viewport],
        selectors: SELECTORS,
        requests: true,
        fixture: async (sandbox) => {
          sandbox.writeJson('state/config.json', dashboardConfig({ dashboardPort: sandbox.dashboardPort }))
          // The upstream is never started: the row must still render its URL,
          // kind and lifecycle buttons from the record alone.
          await registerService(sandbox, { upstream: sandbox.listenPortStart + 10 })
        },
        run: async ({ page, sandbox }) => {
          const response = await page.goto(`${sandbox.dashboardURL}/`, { waitUntil: 'load' })
          expect(response?.status(), 'dashboard status').toBe(200)
          await page.waitForFunction(() => (document.getElementById('services-body')?.textContent ?? '').trim() !== '')
          return observe(page, { selectors: SELECTORS })
        },
      })
    })

    test(`registered service, running (${viewport})`, async () => {
      await scenario({
        name: 'global-service-running',
        viewports: [viewport],
        selectors: SELECTORS,
        requests: true,
        fixture: async (sandbox) => {
          sandbox.writeJson('state/config.json', dashboardConfig({ dashboardPort: sandbox.dashboardPort }))
          await registerService(sandbox, { upstream: sandbox.listenPortStart + 10 })
        },
        run: async ({ page, sandbox }) => {
          // Start through the CLI so the page sees a live process: pid, uptime
          // and the enabled Stop button all come from the runtime, not a poll.
          await sandbox.cliOk(['start', 'app'])
          const response = await page.goto(`${sandbox.dashboardURL}/`, { waitUntil: 'load' })
          expect(response?.status(), 'dashboard status').toBe(200)
          await page.waitForFunction(() =>
            (document.getElementById('services-body')?.textContent ?? '').includes('running'))
          return observe(page, { selectors: SELECTORS })
        },
      })
    })
  }
})
