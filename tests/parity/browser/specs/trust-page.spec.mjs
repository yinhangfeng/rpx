//! The trust / CA instructions page, byte-for-byte and pixel-for-pixel.
//!
//! `/trust` is the static page a developer lands on to install the local CA, so
//! nothing on it may depend on daemon state: it renders the same markup on both
//! sides and must therefore match exactly, at both viewports.

import { expect, test } from '@playwright/test'

import { observe } from '../lib/observe.mjs'
import { scenario } from '../lib/parity.mjs'
import { dashboardConfig } from '../lib/sandbox.mjs'

const SELECTORS = [
  'body',
  'main.detail',
  'main.detail h1',
  'main.detail h2',
  'main.detail p',
  'main.detail p.meta',
  'main.detail a',
  'main.detail code',
  'main.detail p.meta a',
]

for (const viewport of ['desktop', 'mobile']) {
  test(`trust page renders identically (${viewport})`, async () => {
    await scenario({
      name: 'trust-page',
      viewports: [viewport],
      selectors: SELECTORS,
      fixture: async (sandbox) => {
        sandbox.writeJson('state/config.json', dashboardConfig({ dashboardPort: sandbox.dashboardPort }))
      },
      run: async ({ page, sandbox }) => {
        const response = await page.goto(`${sandbox.dashboardURL}/trust`, { waitUntil: 'load' })
        expect(response?.status(), 'trust page status').toBe(200)
        expect(response?.headers()['content-type']).toContain('text/html')
        return observe(page, { selectors: SELECTORS })
      },
    })
  })
}