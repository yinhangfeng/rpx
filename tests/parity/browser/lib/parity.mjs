//! The parity scenario runner.
//!
//! One scenario renders the same fixture twice — once through the TypeScript
//! baseline, once through the Rust build — in the same browser at the same
//! viewport, and compares what the user sees.
//!
//! The TypeScript rendering is the reference: it is written to
//! `tests/parity/browser/golden/<scenario>-<viewport>/` and committed. The Rust
//! run is compared against that golden, and the TS run is compared against it
//! too, so a stale golden is reported as staleness instead of quietly becoming
//! the new truth.
//!
//! Both sides run in sequence (never at once), each in its own `HOME`, and every
//! scenario owns a watchdog plus an unconditional teardown: a hung daemon must
//! not be able to leak into the next comparison.

import { chromium } from '@playwright/test'

import { diffPixels, diffStyles, diffText, saveComparisonInputs } from './compare.mjs'
import { readGolden, updateRequested, writeGolden } from './golden.mjs'
import { artifactRoot } from './paths.mjs'
import { freePort, portRange } from './ports.mjs'
import { SIDES, Sandbox } from './sandbox.mjs'

/** Viewports every page is rendered at. */
export const VIEWPORTS = {
  desktop: { viewport: { width: 1440, height: 900 }, isMobile: false, hasTouch: false, deviceScaleFactor: 1 },
  mobile: { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 1 },
}

/**
 * Frozen clock for every page.
 *
 * The console renders relative times ("3s", "12m") and polls on an interval.
 * Installing a paused clock before navigation makes the first paint the only
 * paint: no tick can land between the two sides' screenshots, and a scenario
 * that wants refresh behaviour advances the clock explicitly.
 */
const FROZEN_TIME = new Date('2026-01-01T00:00:00.000Z')

/** Chromium maps the fixture hostname onto loopback for both sides. */
const HOST_RULES = '--host-resolver-rules=MAP *.test 127.0.0.1, MAP *.test. 127.0.0.1'

/** Everything one side observed, keyed the way a failure will name it. */
function describe(value) {
  if (Buffer.isBuffer(value))
    return 'pixels'
  if (typeof value === 'string')
    return 'text'
  return 'json'
}

/** Collect the requests a page issued, path first so ports never appear. */
export function recordRequests(page) {
  const requests = []
  page.on('request', (request) => {
    const url = new URL(request.url())
    const body = request.postData() ?? ''
    requests.push(`${request.method()} ${url.pathname}${url.search}${body ? ` ${body}` : ''}`)
  })
  page.on('response', (response) => {
    const url = new URL(response.url())
    requests.push(`<${response.status()}> ${url.pathname}${url.search}`)
  })
  return requests
}

/** Console output that matters: errors and uncaught exceptions. */
export function recordConsole(page) {
  const lines = []
  page.on('console', (message) => {
    if (message.type() === 'error')
      lines.push(`console.error: ${message.text()}`)
  })
  page.on('pageerror', (error) => {
    lines.push(`pageerror: ${error.message}`)
  })
  return lines
}

/** Ports are allocated once per scenario and shared by both sides. */
const portCache = new Map()
async function scenarioPorts(name) {
  if (!portCache.has(name)) {
    portCache.set(name, {
      dashboardPort: await freePort(),
      httpPort: await freePort(),
      listenPortStart: await portRange(),
    })
  }
  return portCache.get(name)
}

/** Run one side end to end and return what it observed. */
async function runSide({ side, label, name, viewport, fixture, run, selectors, masks, requests, timeoutMs }) {
  const ports = await scenarioPorts(name)
  if (process.env.RPX_PARITY_DEBUG === '1')
    console.warn(`[debug] ${label}/${side} dashboard=${ports.dashboardPort} http=${ports.httpPort} listen=${ports.listenPortStart}`)
  const sandbox = Sandbox.create(side, label, ports)
  const browser = await chromium.launch({ args: [HOST_RULES] })
  let watchdog
  try {
    await fixture(sandbox, { side })
    const context = await browser.newContext({
      viewport: viewport.viewport,
      isMobile: viewport.isMobile,
      hasTouch: viewport.hasTouch,
      deviceScaleFactor: viewport.deviceScaleFactor,
      locale: 'en-US',
      timezoneId: 'UTC',
      colorScheme: 'dark',
      reducedMotion: 'reduce',
      serviceWorkers: 'block',
      ignoreHTTPSErrors: true,
    })
    const page = await context.newPage()
    await page.clock.install({ time: FROZEN_TIME })
    const requestLog = requests ? recordRequests(page) : null
    const consoleLog = recordConsole(page)

    await sandbox.startDaemon()
    const observed = await Promise.race([
      run({ page, sandbox, side, viewport: name, selectors, masks }),
      new Promise((_, fail) => {
        watchdog = setTimeout(
          () => fail(new Error(`${label}/${side}: scenario body timed out after ${timeoutMs}ms`)),
          timeoutMs,
        )
      }),
    ])
    if (requestLog)
      observed.requests = `${requestLog.filter(line => !line.includes('/favicon.ico')).join('\n')}\n`
    observed.console = `${consoleLog.join('\n')}\n`
    return observed
  }
  finally {
    clearTimeout(watchdog)
    // Unconditional teardown: stop the daemon, wait for its ports, kill whatever
    // is left. A leaked daemon would poison the next scenario's rendering.
    await sandbox.stopDaemon().catch(() => {})
    sandbox.killDaemon()
    await browser.close().catch(() => {})
  }
}

/**
 * Run `run` against both implementations and assert the renderings match.
 *
 * `fixture(sandbox)` writes the files each side needs; it runs after the ports
 * are reserved, so `sandbox.dashboardPort` is already final.
 */
export async function scenario(config) {
  const {
    name,
    fixture,
    run,
    viewports = ['desktop'],
    selectors = [],
    masks = [],
    pixel = {},
    requests = false,
    timeoutMs = 120_000,
  } = config

  for (const viewportName of viewports) {
    const label = `${name}-${viewportName}`
    const viewport = VIEWPORTS[viewportName]
    if (!viewport)
      throw new Error(`unknown viewport \`${viewportName}\``)

    const common = { label, name, viewport, fixture, run, selectors, masks, requests, timeoutMs }

    // TypeScript first: it is the reference, and in update mode it is the only
    // side allowed to write the golden.
    const tsObserved = await runSide({ ...common, side: 'ts' })
    const golden = readGolden(label)
    if (updateRequested())
      writeGolden(label, 'ts', comparable(tsObserved))
    else if (!golden)
      throw new Error(`${label}: no golden at tests/parity/browser/golden/${label}. Generate it from the TS baseline with \`just parity-browser-update\`, then review the image.`)

    const rustObserved = await runSide({ ...common, side: 'rust' })

    if (updateRequested() || !golden) {
      // Freshly written: the TS side *is* the reference for this run.
      assertSidesMatch(`${label} (rust vs ts)`, tsObserved, rustObserved, { pixel })
    }
    else {
      assertSidesMatch(`${label} (ts vs golden)`, golden, tsObserved, {
        pixel,
        hint: 'the TypeScript baseline no longer matches its committed golden — re-run `just parity-browser-update` and review the new image',
      })
      assertSidesMatch(`${label} (rust vs golden)`, golden, rustObserved, { pixel })
    }
  }
}

/**
 * Observations kept for a failure report but never compared.
 *
 * Console output and the request log are timing-dependent diagnostics: the same
 * page legitimately issues its polls in a different order run to run, so they
 * explain a failure rather than define one.
 */
export const DIAGNOSTIC_KEYS = new Set(['console', 'requests'])

/** Drop diagnostics before a render is persisted as a golden. */
export function comparable(observed) {
  const result = {}
  for (const [key, value] of Object.entries(observed)) {
    if (DIAGNOSTIC_KEYS.has(key))
      continue
    result[key] = value
  }
  return result
}

/** Compare one side's observations against the reference and throw located failures. */
export function assertSidesMatch(label, baseline, candidate, { pixel = {}, hint } = {}) {
  const failures = []
  const keys = new Set([...Object.keys(baseline ?? {}), ...Object.keys(candidate ?? {})])
  for (const key of [...keys].sort()) {
    if (DIAGNOSTIC_KEYS.has(key))
      continue
    const left = baseline?.[key]
    const right = candidate?.[key]
    if (left === undefined || right === undefined) {
      failures.push(`[${key}] present on ${left === undefined ? 'candidate only' : 'baseline only'}`)
      continue
    }
    const kind = describe(left)
    if (kind === 'pixels') {
      const diff = diffPixels(left, right, { label: key, name: `${label}-${key}`, ...pixel })
      if (diff.failed) {
        const detail = diff.size
          ? `size ${diff.size.baseline} vs ${diff.size.candidate}`
          : `${diff.differing}/${diff.total} pixels differ (${(diff.ratio * 100).toFixed(3)}% > ${(diff.maxRatio * 100).toFixed(3)}%), diff: ${diff.diffPath}`
        failures.push(`[${key}] ${detail}`)
      }
      continue
    }
    if (kind === 'text') {
      const diff = diffText(left, right, { label: key })
      if (diff)
        failures.push(formatHunks(key, diff.hunks))
      continue
    }
    if (key === 'styles') {
      const diff = diffStyles(left, right, { label: key })
      if (diff) {
        const lines = diff.differences.slice(0, 40).map(entry =>
          `  ${entry.selector} { ${entry.property} }: ${JSON.stringify(entry.baseline)} vs ${JSON.stringify(entry.candidate)}`)
        const more = diff.differences.length > 40 ? `\n  … ${diff.differences.length - 40} more` : ''
        failures.push(`[${key}] ${diff.differences.length} differences\n${lines.join('\n')}${more}`)
      }
      continue
    }
    const leftJson = `${JSON.stringify(left, null, 2)}\n`
    const rightJson = `${JSON.stringify(right, null, 2)}\n`
    const diff = diffText(leftJson, rightJson, { label: key })
    if (diff)
      failures.push(formatHunks(key, diff.hunks))
  }

  if (failures.length > 0) {
    saveComparisonInputs(label, 'reference', baseline ?? {})
    saveComparisonInputs(label, 'candidate', candidate ?? {})
    throw new Error([
      `${label}: the two renderings differ (${failures.length} comparison${failures.length === 1 ? '' : 's'})`,
      ...failures,
      ...(hint ? ['', `hint: ${hint}`] : []),
      '',
      `artifacts: ${artifactRoot}/${label}/{reference,candidate}`,
    ].join('\n'))
  }
}

function formatHunks(key, hunks) {
  const lines = [`[${key}] text differs`]
  for (const hunk of hunks) {
    lines.push(`  at line ${hunk.line}:`)
    lines.push(`    baseline: ${hunk.baseline.map(line => JSON.stringify(line)).join('\n              ')}`)
    lines.push(`    candidate: ${hunk.candidate.map(line => JSON.stringify(line)).join('\n               ')}`)
  }
  return lines.join('\n')
}

export { SIDES }