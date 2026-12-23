//! The global console page (`/` on the management listener).
//!
//! State is fixture-driven: the page renders its rows from the bootstrap
//! document the daemon inlines, so a scenario only has to produce the registry
//! records (and, for boot states, the log files) the daemon reads.

import { expect, test } from '@playwright/test'

import { observe } from '../lib/observe.mjs'
import { scenario } from '../lib/parity.mjs'
import { dashboardConfig } from '../lib/sandbox.mjs'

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