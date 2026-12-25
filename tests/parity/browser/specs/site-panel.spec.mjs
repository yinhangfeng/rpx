//! The per-site console panel, reached through the service's own listener.
//!
//! Kept interaction coverage: the dependency bind over `/__rpx__/deps`. The
//! spec fills the alias and selector, clicks bind, waits for the POST to finish,
//! then waits for the bound row to appear. No toast, animation or timing
//! assertions; the static panel body is covered byte-for-byte by the HTTP harness
//! in `tests/parity/pages/`.

import { expect, test } from '@playwright/test'

import { scenario } from '../lib/parity.mjs'
import { collectSite } from '../lib/snapshot.mjs'
import {
  actionRequest,
  clickAction,
  depsRequest,
  panelURL,
  quietServer,
  multiPortServer,
  registerListenerService,
  registerPlainService,
  stepLog,
  waitRequestFinished,
  writeConfig,
} from './helpers.mjs'

test.describe('site panel', () => {
  test('dependency bind writes /__rpx__/deps', async () => {
    await scenario({
      name: 'site-deps-bind',
      fixture: async (sandbox) => {
        writeConfig(sandbox)
        // The dependency target gets its listener auto-allocated on both sides.
        await registerPlainService(sandbox, quietServer(sandbox, 'project/dep.py', sandbox.listenPortStart + 11), {
          id: 'dep',
        })
        await registerListenerService(sandbox, quietServer(sandbox), {
          extra: ['--env', 'API_ORIGIN=${dep.url}'],
        })
      },
      run: async ({ page, sandbox }) => {
        stepLog('goto')
        const response = await page.goto(panelURL(sandbox), { waitUntil: 'load' })
        stepLog('goto:loaded')
        expect(response?.status(), 'panel status').toBe(200)
        await page.waitForFunction(() => !!document.querySelector('[data-dep-add]'))
        stepLog('add:present')
        const initial = await collectSite(page)

        await clickAction(page, '[data-dep-add]')
        await page.locator('[data-dep-alias]').fill('api')
        await page.locator('[data-dep-selector]').fill('id:dep')
        await clickAction(page, '[data-dep-bind]')
        stepLog('clicked:bind')
        await waitRequestFinished(page, depsRequest())
        stepLog('deps:request-finished')
        // The bound row appearing is the reliable signal; the POST body
        // (`{ alias, selector }`) is checked by compareRequests.
        await page.waitForFunction(() =>
          [...document.querySelectorAll('[data-dep-row]')].some(el => el.dataset.depRow === 'api'))
        stepLog('row:present')
        const after = await collectSite(page)
        return { initial, after }
      },
    })
  })
  test('panel Start action wakes the service', async () => {
    await scenario({
      name: 'site-panel-start',
      fixture: async (sandbox) => {
        writeConfig(sandbox)
        await registerListenerService(sandbox, quietServer(sandbox))
      },
      run: async ({ page, sandbox }) => {
        stepLog('goto')
        const response = await page.goto(panelURL(sandbox), { waitUntil: 'load' })
        expect(response?.status(), 'panel status').toBe(200)
        await page.waitForFunction(() => !!document.querySelector('[data-field="state"] .dot'))
        stepLog('state:present')
        const initial = await collectSite(page)

        await clickAction(page, '[data-region="actions"] button[data-action="start"]')
        stepLog('clicked:start')
        await waitRequestFinished(page, actionRequest('start'))
        stepLog('start:request-finished')
        await page.waitForFunction(
          () => (document.querySelector('[data-field="state"] .dot')?.className ?? '') === 'dot running')
        stepLog('state:running')
        const after = await collectSite(page)
        return { initial, after }
      },
    })
  })



  test('upstream ports pin a backend and return to auto-detection', async () => {
    await scenario({
      name: 'site-upstream-pin',
      fixture: async (sandbox) => {
        writeConfig(sandbox)
        await registerListenerService(
          sandbox,
          multiPortServer(sandbox, {
            htmlPort: sandbox.listenPortStart + 10,
            jsonPort: sandbox.listenPortStart + 11,
          }),
        )
      },
      run: async ({ page, sandbox }) => {
        stepLog('goto')
        const response = await page.goto(panelURL(sandbox), { waitUntil: 'load' })
        expect(response?.status(), 'panel status').toBe(200)
        await page.waitForFunction(() => !!document.querySelector('[data-region="actions"] button[data-action="start"]'))
        stepLog('start:present')
        await clickAction(page, '[data-region="actions"] button[data-action="start"]')
        await waitRequestFinished(page, actionRequest('start'))
        stepLog('start:request-finished')
        await page.waitForFunction(() =>
          document.querySelectorAll('[data-region="upstreams"] .upstream-row').length >= 2)
        stepLog('upstreams:present')
        const initial = await collectSite(page)

        const jsonPort = sandbox.listenPortStart + 11
        await clickAction(page, `[data-region="upstreams"] button.upstream-switch[data-upstream="${jsonPort}"]`)
        stepLog('clicked:pin')
        await waitRequestFinished(page, request => request.method() === 'POST'
          && new URL(request.url()).pathname.endsWith('/__rpx__/action/pin-upstream'))
        await page.waitForFunction(port =>
          document.querySelector('[data-region="upstreams"] .upstream-row.selected .upstream-port')?.textContent === String(port),
        jsonPort)
        stepLog('pinned')
        const pinned = await collectSite(page)

        await clickAction(page, '[data-region="upstreams"] button[data-upstream="auto"]')
        stepLog('clicked:auto')
        await waitRequestFinished(page, request => request.method() === 'POST'
          && new URL(request.url()).pathname.endsWith('/__rpx__/action/pin-upstream'))
        await page.waitForFunction(port =>
          document.querySelector('[data-region="upstreams"] .upstream-row.selected .upstream-port')?.textContent === String(port),
        sandbox.listenPortStart + 10)
        stepLog('auto')
        const auto = await collectSite(page)
        return { initial, pinned, auto }
      },
    })
  })

})
