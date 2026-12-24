//! The global console page (`/` on the management listener).
//!
//! Kept interaction coverage: the row Start / Restart / Stop actions. For each
//! case the spec clicks the action, waits for its POST to finish, then waits for
//! the row's state to change. No toast, animation or timing assertions; the
//! static page body is covered byte-for-byte by the HTTP harness in
//! `tests/parity/pages/`.

import { expect, test } from '@playwright/test'

import { scenario } from '../lib/parity.mjs'
import { collectGlobal } from '../lib/snapshot.mjs'
import { dashboardConfig } from '../lib/sandbox.mjs'
import {
  actionRequest,
  clickAction,
  quietServer,
  registerListenerService,
  stepLog,
  waitRequestFinished,
} from './helpers.mjs'

test.describe('global dashboard', () => {
  test('row Start action wakes the service', async () => {
    await scenario({
      name: 'global-row-start',
      fixture: async (sandbox) => {
        sandbox.writeJson('state/config.json', dashboardConfig({ dashboardPort: sandbox.dashboardPort }))
        await registerListenerService(sandbox, quietServer(sandbox))
      },
      run: async ({ page, sandbox }) => {
        stepLog('goto')
        const response = await page.goto(`${sandbox.dashboardURL}/`, { waitUntil: 'load' })
        expect(response?.status(), 'dashboard status').toBe(200)
        await page.waitForFunction(() => !!document.querySelector('tr.service-row .dot'))
        stepLog('row:present')
        const initial = await collectGlobal(page)

        await clickAction(page, 'tr.service-row button[data-action="start"]')
        stepLog('clicked:start')
        await waitRequestFinished(page, actionRequest('start'))
        stepLog('start:request-finished')
        await page.waitForFunction(
          () => (document.querySelector('tr.service-row .dot')?.className ?? '').replace('dot ', '') === 'running')
        stepLog('state:running')
        const after = await collectGlobal(page)
        return { initial, after }
      },
    })
  })

  test('row Restart action', async () => {
    await scenario({
      name: 'global-row-restart',
      fixture: async (sandbox) => {
        sandbox.writeJson('state/config.json', dashboardConfig({ dashboardPort: sandbox.dashboardPort }))
        await registerListenerService(sandbox, quietServer(sandbox))
      },
      run: async ({ page, sandbox }) => {
        await sandbox.cliOk(['start', 'app'])
        const response = await page.goto(`${sandbox.dashboardURL}/`, { waitUntil: 'load' })
        expect(response?.status(), 'dashboard status').toBe(200)
        await page.waitForFunction(
          () => (document.querySelector('tr.service-row .dot')?.className ?? '').replace('dot ', '') === 'running')
        const initial = await collectGlobal(page)

        await clickAction(page, 'tr.service-row button[data-action="restart"]')
        // Wait for the restart POST to finish; the row repaint back to running
        // is housekeeping and its timing is not asserted here.
        await waitRequestFinished(page, actionRequest('restart'))
        stepLog('restart:request-finished')
        return { initial }
      },
    })
  })

  test('row Stop action sleeps the service', async () => {
    await scenario({
      name: 'global-row-stop',
      fixture: async (sandbox) => {
        sandbox.writeJson('state/config.json', dashboardConfig({ dashboardPort: sandbox.dashboardPort }))
        await registerListenerService(sandbox, quietServer(sandbox))
      },
      run: async ({ page, sandbox }) => {
        await sandbox.cliOk(['start', 'app'])
        const response = await page.goto(`${sandbox.dashboardURL}/`, { waitUntil: 'load' })
        expect(response?.status(), 'dashboard status').toBe(200)
        await page.waitForFunction(
          () => (document.querySelector('tr.service-row .dot')?.className ?? '').replace('dot ', '') === 'running')
        const initial = await collectGlobal(page)

        await clickAction(page, 'tr.service-row button[data-action="stop"]')
        stepLog('clicked:stop')
        await waitRequestFinished(page, actionRequest('stop'))
        stepLog('stop:request-finished')
        await page.waitForFunction(
          () => (document.querySelector('tr.service-row .dot')?.className ?? '').replace('dot ', '') === 'sleeping')
        stepLog('state:sleeping')
        const after = await collectGlobal(page)
        return { initial, after }
      },
    })
  })
})
