//! The parity scenario runner: drive the same fixture through both implementations.
//!
//! One scenario boots an isolated TypeScript baseline install and an isolated
//! Rust install, each in its own browser, and runs the same steps against both.
//! The comparison is on interaction semantics
//! only: the XHR/fetch/SSE request sequence and the DOM state snapshots. No
//! screenshots, no computed styles, no golden files — those are handled by the
//! byte-level HTTP harness in `tests/parity/pages/`.

import { chromium } from '@playwright/test'

import { normalizeRequest, normalizeValue } from './dynamic.mjs'
import { freePort, portRange } from './ports.mjs'
import { SIDES, Sandbox } from './sandbox.mjs'

/** Chromium maps the fixture hostname onto loopback for both sides. */
const HOST_RULES = '--host-resolver-rules=MAP *.test 127.0.0.1, MAP *.test. 127.0.0.1'

/**
 * XHR/fetch/SSE the console issues.
 *
 * Global listener: `/status.json`, `/resources.json`, `/api/sites/<uid>/...`.
 * Site listener: `/__rpx__/status.json`, `/__rpx__/resources.json`,
 * `/__rpx__/action/<verb>`, `/__rpx__/deps`, `/__rpx__/log`. Document
 * navigations, stylesheets, icons and fonts are excluded by the resource-type
 * check in `isTrackedRequest`.
 */
const ENDPOINT_RE = new RegExp(
  '^(/status\\.json|/resources\\.json'
  + '|/__rpx__/(status\\.json|resources\\.json|log|action/[a-z]+|deps)'
  + '|/api/sites/[^/]+/(status\\.json|resources\\.json|log|action/[a-z]+|deps))',
)

function isTrackedRequest(request) {
  if (!['xhr', 'fetch', 'eventsource'].includes(request.resourceType()))
    return false
  return ENDPOINT_RE.test(new URL(request.url()).pathname)
}

/** Collect the tracked requests one page issues, in firing order. */
function attachRecorder(page) {
  const requests = []
  page.on('request', (req) => {
    if (!isTrackedRequest(req))
      return
    const url = new URL(req.url())
    requests.push({
      method: req.method(),
      path: url.pathname,
      query: url.search,
      body: req.postData(),
      actionHeader: req.headers()['x-rpx-action'] ?? null,
    })
  })
  return { snapshot: () => requests.map(normalizeRequest) }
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

/** Run one side end to end and return its observed state and request sequence. */
async function runSide(config, side) {
  const { name, fixture, run, ports, timeoutMs } = config
  const debug = process.env.RPX_PARITY_DEBUG === '1'
  const mark = stage => { if (debug) console.warn(`[${name}/${side}] ${stage} @${Math.round(performance.now())}`) }
  const sandbox = Sandbox.create(side, name, ports)
  mark('launch')
  const browser = await chromium.launch({ args: [HOST_RULES] })
  let watchdog
  try {
    mark('fixture')
    await fixture?.(sandbox, { side })
    mark('start-daemon')
    await sandbox.startDaemon()
    const context = await browser.newContext({
      locale: 'en-US',
      timezoneId: 'UTC',
      serviceWorkers: 'block',
      ignoreHTTPSErrors: true,
    })
    const page = await context.newPage()
    const recorder = attachRecorder(page)
    mark('run')

    const observed = await Promise.race([
      run({ page, sandbox, side, recorder }),
      new Promise((_, fail) => {
        watchdog = setTimeout(
          () => fail(new Error(`${name}/${side}: scenario timed out after ${timeoutMs}ms`)),
          timeoutMs,
        )
      }),
    ])
    mark('done')
    return { observed: observed ?? {}, requests: recorder.snapshot() }
  }
  finally {
    clearTimeout(watchdog)
    mark('teardown')
    // Unconditional teardown: stop the daemon, wait for its ports, kill what is
    // left. A leaked daemon would poison the next scenario.
    await sandbox.stopDaemon().catch(() => {})
    sandbox.killDaemon()
    await browser.close().catch(() => {})
    mark('teardown-done')
  }
}

/** Background housekeeping polls the console repeats on its intervals. */
const POLL_RE = /\/(status\.json|resources\.json)$/

/**
 * Split one side's recorded requests into the operations that carry the
 * interaction contract (actions, deps, the log stream) and the repeating
 * status/resource polls.
 */
function splitRequests(requests) {
  const ops = []
  const polls = []
  for (const request of requests)
    (POLL_RE.test(request.path) ? polls : ops).push(request)
  return { ops, polls }
}

/** Distinct poll paths a side issued, so poll cadence cannot matter. */
function pollKinds(requests) {
  return [...new Set(requests.map(request => `${request.method} ${request.path}`))].sort()
}

/**
 * Assert both sides issued the same interaction requests.
 *
 * Operations are compared in firing order (method/path/body/header). Repeated
 * status/resource polls are housekeeping: their cadence depends on when the
 * daemon answers, so only the set of poll kinds issued on both sides is
 * compared, never their count or interleaving.
 */
function compareRequests(label, tsRequests, rustRequests) {
  const problems = []
  const ts = splitRequests(tsRequests)
  const rust = splitRequests(rustRequests)

  if (ts.ops.length !== rust.ops.length) {
    problems.push(`operation count: ${ts.ops.length} vs ${rust.ops.length}`)
  }
  const opLength = Math.min(ts.ops.length, rust.ops.length)
  for (let i = 0; i < opLength; i += 1) {
    const left = JSON.stringify(ts.ops[i])
    const right = JSON.stringify(rust.ops[i])
    if (left !== right)
      problems.push(`operation #${i + 1}:\n    ts:   ${left}\n    rust: ${right}`)
  }

  const tsPolls = pollKinds(ts.polls)
  const rustPolls = pollKinds(rust.polls)
  if (JSON.stringify(tsPolls) !== JSON.stringify(rustPolls))
    problems.push(`poll kinds differ\n    ts:   ${JSON.stringify(tsPolls)}\n    rust: ${JSON.stringify(rustPolls)}`)

  if (problems.length > 0)
    throw new Error(`${label}: request sequence differs\n${problems.join('\n')}\n  ts all:   ${JSON.stringify(tsRequests)}\n  rust all: ${JSON.stringify(rustRequests)}`)
}

/** Assert both sides ended in the same DOM state, after dynamic-value normalization. */
function compareObserved(label, tsObserved, rustObserved) {
  const left = normalizeValue(tsObserved)
  const right = normalizeValue(rustObserved)
  if (JSON.stringify(left) !== JSON.stringify(right)) {
    throw new Error(`${label}: DOM state differs\n  ts:   ${JSON.stringify(left, null, 2)}\n  rust: ${JSON.stringify(right, null, 2)}`)
  }
}

/**
 * Run `run` against both implementations and compare the interaction.
 *
 * `fixture(sandbox, { side })` writes the files each side needs (config,
 * registry, project) before the daemon starts. `run({ page, sandbox, side,
 * recorder })` navigates and drives the page, returning plain DOM snapshots.
 */
export async function scenario(config) {
  const { name, timeoutMs = 150_000 } = config
  const ports = await scenarioPorts(name)
  if (process.env.RPX_PARITY_DEBUG === '1')
    console.warn(`[debug] ${name} ports=${JSON.stringify(ports)}`)

  const ts = await runSide({ ...config, ports, timeoutMs }, 'ts')
  const rust = await runSide({ ...config, ports, timeoutMs }, 'rust')

  compareRequests(`${name} · requests`, ts.requests, rust.requests)
  compareObserved(`${name} · state`, ts.observed, rust.observed)
}

export { SIDES }
