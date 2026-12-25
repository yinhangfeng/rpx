#!/usr/bin/env node
//! Byte-level page comparison: the TypeScript baseline vs the Rust build.
//!
//! The console and splash pages are server-rendered fixed templates, so the
//! acceptance test is the response body itself. For one fixture this runner boots
//! both implementations in isolated `HOME`s with the same ports, fetches the same
//! URLs, normalizes only the values that cannot match by construction (see
//! `normalize.mjs`) and compares the two bodies byte for byte.
//!
//! There is no golden here and no browser: the TS side is generated live, so a
//! stale artifact can never become the new truth, and a difference can only be a
//! difference in the code under test.
//!
//! ```text
//! node tests/parity/pages/run.mjs                  # everything
//! node tests/parity/pages/run.mjs --filter site-   # a subset
//! node tests/parity/pages/run.mjs --list
//! node tests/parity/pages/run.mjs --only left,diff # what a failure printed
//! ```

import { request as httpRequest } from 'node:http'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

import { artifactRoot } from '../browser/lib/paths.mjs'
import { freePort, portRange } from '../browser/lib/ports.mjs'
import { Sandbox, killProcessesMentioning } from '../browser/lib/sandbox.mjs'
import { compareJson, normalize, splitBootstrap } from './normalize.mjs'
import { SCENARIOS } from './scenarios.mjs'

/** Response headers that are part of the contract, not incidental. */
const COMPARED_HEADERS = ['content-type', 'cache-control', 'retry-after', 'location']

/** Headers every request carries unless a scenario overrides them. */
const BASE_HEADERS = { accept: 'text/html,application/xhtml+xml', connection: 'close' }

const argv = process.argv.slice(2)
const flag = name => argv.includes(`--${name}`)
const value = (name) => {
  const index = argv.indexOf(`--${name}`)
  return index >= 0 ? argv[index + 1] : undefined
}
const filters = argv.flatMap((argument, index) => (argument === '--filter' ? [argv[index + 1]] : [])).filter(Boolean)
const reportPath = value('report') ?? `${artifactRoot}/pages/report.json`
const verbose = flag('verbose') || process.env.RPX_PARITY_DEBUG === '1'

if (flag('list')) {
  for (const scenario of SCENARIOS)
    console.log(`${scenario.name}\t${scenario.title}`)
  process.exit(0)
}

/**
 * One HTTP request that keeps the body as bytes.
 *
 * `stream: true` is for SSE: the response never ends, so the capture stops once
 * the stream has been idle for `idleMs` and the bytes received up to that point
 * are compared. That keeps a log tail deterministic — both sides emit the same
 * frames in the same order, and neither waits for a heartbeat.
 */
function send(url, options = {}) {
  const { method = 'GET', headers = {}, body, stream = false, idleMs = 600, onConnect } = options
  const payload = body === undefined ? undefined : Buffer.from(body)
  return new Promise((resolvePromise, reject) => {
    let settled = false
    const finish = (value) => {
      if (settled)
        return
      settled = true
      resolvePromise(value)
    }
    const request = httpRequest(url, {
      method,
      headers: {
        ...BASE_HEADERS,
        ...(payload ? { 'content-length': String(payload.length) } : {}),
        ...headers,
      },
    }, (response) => {
      // A streaming scenario may need to mutate the fixture after the response
      // started (append to a log and watch the tail deliver it).
      onConnect?.()
      const chunks = []
      let idle
      const collected = () => ({
        status: response.statusCode,
        headers: Object.fromEntries(
          Object.entries(response.headers)
            .filter(([, value]) => value !== undefined)
            .map(([name, value]) => [name, String(value)]),
        ),
        body: Buffer.concat(chunks),
      })
      if (stream) {
        const arm = () => {
          clearTimeout(idle)
          idle = setTimeout(() => {
            finish(collected())
            request.destroy()
          }, idleMs)
        }
        arm()
        response.on('data', (chunk) => {
          chunks.push(chunk)
          arm()
        })
      }
      else {
        response.on('data', chunk => chunks.push(chunk))
        response.on('end', () => finish(collected()))
      }
      response.on('error', error => finish(collected()))
    })
    request.setTimeout(30_000, () => {
      request.destroy(new Error(`timeout fetching ${url}`))
    })
    request.on('error', (error) => {
      if (!settled)
        reject(error)
    })
    if (payload)
      request.write(payload)
    request.end()
  })
}

/** Fetch one scenario's requests on one side. */
async function capture(scenario, side) {
  const ports = scenario.__ports
  const sandbox = Sandbox.create(side, scenario.name, ports)
  try {
    await sandbox.reserve()
    await scenario.fixture?.(sandbox)
    await sandbox.startDaemon()
    await scenario.prepare?.(sandbox)
    // A scenario that registered a second service through a separate CLI call
    // waits here until the daemon's own registry view has caught up, so the
    // comparison looks at the settled page and not at a watcher race.
    await scenario.settle?.(sandbox)
    const responses = {}
    for (const entry of scenario.requests) {
      entry.before?.(sandbox)
      const response = await send(entry.url(sandbox), {
        method: entry.method,
        headers: entry.headers,
        body: entry.body?.(sandbox),
        stream: entry.stream,
        onConnect: entry.onConnect ? () => entry.onConnect(sandbox) : undefined,
      })
      responses[entry.name] = {
        status: response.status,
        headers: response.headers,
        // `latin1` round-trips every byte, so the comparison below is on bytes and
        // not on a decoded string that could have replaced invalid sequences.
        body: response.body.toString('latin1'),
      }
    }
    return responses
  }
  finally {
    await sandbox.stopDaemon().catch(() => {})
    killProcessesMentioning(sandbox.root)
    killProcessesMentioning(sandbox.project)
  }
}

/** The byte offset where two strings first differ, with context for the report. */
function firstDifference(left, right) {
  const limit = Math.max(left.length, right.length)
  for (let index = 0; index < limit; index += 1) {
    if (left[index] !== right[index]) {
      const from = Math.max(0, index - 80)
      return {
        offset: index,
        left: JSON.stringify(left.slice(from, index + 80)),
        right: JSON.stringify(right.slice(from, index + 80)),
        leftLength: left.length,
        rightLength: right.length,
      }
    }
  }
  return null
}

/**
 * Compare one request's response.
 *
 * Status and contract headers must match exactly. The body is compared after the
 * dynamic-value rules; if that still differs but the only difference sits inside
 * the embedded bootstrap JSON, the JSON is compared structurally (the field set
 * must be identical) and the result is reported as `structural`, because a data
 * object's key order is not markup.
 */
function compareResponse(name, left, right) {
  const problems = []
  if (left.status !== right.status)
    problems.push(`status ${left.status} vs ${right.status}`)
  for (const header of COMPARED_HEADERS) {
    if (left.headers[header] !== right.headers[header])
      problems.push(`header ${header}: ${JSON.stringify(left.headers[header])} vs ${JSON.stringify(right.headers[header])}`)
  }

  const normalizedLeft = normalize(left.body)
  const normalizedRight = normalize(right.body)
  const diff = firstDifference(normalizedLeft.text, normalizedRight.text)

  const ruleNames = [...new Set([...Object.keys(normalizedLeft.hits), ...Object.keys(normalizedRight.hits)])].sort()
  const rules = Object.fromEntries(ruleNames.map((rule) => {
    const a = normalizedLeft.hits[rule] ?? 0
    const b = normalizedRight.hits[rule] ?? 0
    return [rule, a === b ? a : `${a} vs ${b}`]
  }))
  for (const rule of ruleNames) {
    if ((normalizedLeft.hits[rule] ?? 0) !== (normalizedRight.hits[rule] ?? 0))
      problems.push(`rule "${rule}" fired ${normalizedLeft.hits[rule] ?? 0} vs ${normalizedRight.hits[rule] ?? 0} times`)
  }

  let kind = 'byte'
  if (!diff && problems.length === 0) {
    if (normalizedLeft.text !== left.body || normalizedRight.text !== right.body)
      kind = 'normalized'
  }
  else if (diff) {
    // Try the bootstrap JSON path before declaring a markup difference.
    const leftParts = splitBootstrap(normalizedLeft.text)
    const rightParts = splitBootstrap(normalizedRight.text)
    if (leftParts && rightParts
      && leftParts.before === rightParts.before
      && leftParts.after === rightParts.after) {
      const structural = compareJson(leftParts.json, rightParts.json)
      if (structural.ok) {
        kind = structural.ordered === false ? 'structural-unordered' : 'structural'
        if (structural.ordered === false)
          problems.push('bootstrap JSON key order differs from the baseline (field set is identical)')
      }
      else {
        problems.push(`bootstrap JSON: ${structural.reason}`)
      }
    }
    else {
      problems.push(`body differs at byte ${diff.offset} (lengths ${diff.leftLength} vs ${diff.rightLength})`)
      problems.push(`  ts  : ${diff.left}`)
      problems.push(`  rust: ${diff.right}`)
    }
  }

  if (problems.length > 0)
    kind = 'diff'
  // A structural result still differs in bytes; keep both bodies so the reason
  // (whitespace, escaping, key order inside the data) can be read back.
  return { name, kind, problems, rules, diff, left, right }
}

/** Persist the two bodies of a failing request so the diff can be re-read. */
function saveArtifacts(scenario, result) {
  const dir = `${artifactRoot}/pages/${scenario.name}`
  mkdirSync(dir, { recursive: true })
  writeFileSync(`${dir}/${result.name}.ts.html`, Buffer.from(result.left.body, 'latin1'))
  writeFileSync(`${dir}/${result.name}.rust.html`, Buffer.from(result.right.body, 'latin1'))
  writeFileSync(`${dir}/${result.name}.normalized.ts.html`, Buffer.from(normalize(result.left.body).text, 'latin1'))
  writeFileSync(`${dir}/${result.name}.normalized.rust.html`, Buffer.from(normalize(result.right.body).text, 'latin1'))
  return dir
}

async function runScenario(scenario) {
  // The same numbers on both sides: a rendered `http://127.0.0.1:41234` must be
  // identical, and a port difference must never be mistaken for a page difference.
  scenario.__ports = {
    dashboardPort: await freePort(),
    httpPort: await freePort(),
    listenPortStart: await portRange(),
  }
  if (verbose)
    console.log(`  ports ${JSON.stringify(scenario.__ports)}`)

  const results = []
  let ts
  try {
    ts = await capture(scenario, 'ts')
  }
  catch (error) {
    return [{ name: 'fixture', kind: 'error', problems: [`ts side failed: ${error.message}`] }]
  }
  let rust
  try {
    rust = await capture(scenario, 'rust')
  }
  catch (error) {
    return [{ name: 'fixture', kind: 'error', problems: [`rust side failed: ${error.message}`] }]
  }

  for (const entry of scenario.requests) {
    const result = compareResponse(entry.name, ts[entry.name], rust[entry.name])
    if (result.kind !== 'byte' && result.kind !== 'normalized') {
      const dir = saveArtifacts(scenario, result)
      result.problems.push(`  bodies written to ${dir}`)
    }
    results.push(result)
  }
  return results
}

const selected = SCENARIOS.filter(scenario =>
  filters.length === 0 || filters.some(filter => scenario.name.includes(filter)))

if (selected.length === 0) {
  console.error(`no scenario matches ${JSON.stringify(filters)}`)
  process.exit(2)
}

const report = { scenarios: [], startedAt: new Date().toISOString() }
let failures = 0
let comparisons = 0
const structural = []

for (const scenario of selected) {
  console.log(`\n${scenario.name} — ${scenario.title}`)
  const results = await runScenario(scenario)
  const passed = results.every(result => result.kind !== 'diff' && result.kind !== 'error')
  if (!passed)
    failures += 1
  for (const result of results) {
    comparisons += 1
    const label = result.kind === 'byte'
      ? 'byte-identical'
      : result.kind === 'normalized'
        ? 'identical after dynamic-value rules'
        : result.kind
    console.log(`  ${passed ? 'ok  ' : 'FAIL'} ${result.name}: ${label}`)
    if (result.kind === 'structural' || result.kind === 'structural-unordered')
      structural.push(`${scenario.name}/${result.name}`)
    if (result.rules && Object.keys(result.rules).length > 0)
      console.log(`       normalizations: ${JSON.stringify(result.rules)}`)
    for (const problem of result.problems ?? [])
      console.log(`       ${problem}`)
  }
  report.scenarios.push({ name: scenario.name, title: scenario.title, ports: scenario.__ports, results })
}

report.finishedAt = new Date().toISOString()
report.failures = failures
report.comparisons = comparisons
mkdirSync(dirname(reportPath), { recursive: true })
writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`)

console.log(`\n${comparisons - failures >= 0 ? '' : ''}${selected.length} scenarios, ${comparisons} responses, ${failures} failing`)
if (structural.length > 0)
  console.log(`bootstrap JSON compared structurally: ${structural.join(', ')}`)
console.log(`report: ${reportPath}`)
process.exit(failures === 0 ? 0 : 1)