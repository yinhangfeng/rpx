//! Comparison primitives: text, style maps and pixels.
//!
//! Every failure names the exact line, selector/property or pixel region, and
//! leaves its inputs on disk under `target/parity/browser/artifacts/<name>/` so
//! a reviewer can look at the two renderings instead of re-running the suite.

import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import pixelmatch from 'pixelmatch'
import { PNG } from 'pngjs'

import { artifactRoot } from './paths.mjs'

/** Line-by-line diff, resynchronising after short runs of inserted lines. */
export function diffText(baseline, candidate, { label = 'text', context = 2, maxHunks = 8 } = {}) {
  if (baseline === candidate)
    return null
  const left = baseline.split('\n')
  const right = candidate.split('\n')
  const hunks = []
  let i = 0
  let j = 0
  let identical = 0
  while (i < left.length || j < right.length) {
    if (left[i] === right[j]) {
      i++
      j++
      identical = 0
      continue
    }
    // Look ahead: a missing or extra line on one side keeps the rest aligned.
    const window = 24
    let resync = null
    for (let ahead = 1; ahead <= window && !resync; ahead++) {
      if (left[i + ahead] === right[j]) resync = { skipLeft: ahead, skipRight: 0 }
      else if (left[i] === right[j + ahead]) resync = { skipLeft: 0, skipRight: ahead }
    }
    const startLeft = Math.max(0, i - context)
    const startRight = Math.max(0, j - context)
    const hunk = {
      line: i + 1,
      baseline: left.slice(startLeft, i + (resync?.skipLeft ?? 0) + 1),
      candidate: right.slice(startRight, j + (resync?.skipRight ?? 0) + 1),
    }
    hunks.push(hunk)
    if (!resync) {
      // Nothing lines up within the window: report the rest of both sides once.
      if (i + 1 < left.length || j + 1 < right.length) {
        hunks.push({ line: i + 1, baseline: left.slice(i + 1, i + 1 + context * 3), candidate: right.slice(j + 1, j + 1 + context * 3) })
      }
      break
    }
    i += resync.skipLeft || 1
    j += resync.skipRight || 1
    if (identical++ > 2) { /* keep going */ }
    if (hunks.length >= maxHunks) {
      hunks.push({ line: i + 1, baseline: ['…'], candidate: ['… (more differences omitted)'] })
      break
    }
  }
  return { label, hunks }
}

/** Compare two `styleSnapshot` results property by property. */
export function diffStyles(baseline, candidate, { label = 'styles' } = {}) {
  if (!baseline && !candidate)
    return null
  const differences = []
  const selectors = new Set([...Object.keys(baseline ?? {}), ...Object.keys(candidate ?? {})])
  for (const selector of [...selectors].sort()) {
    const left = baseline?.[selector]
    const right = candidate?.[selector]
    // Absent on both sides is agreement, not a difference: a selector that
    // only exists in one lifecycle state (the boot banner) is legitimately
    // missing everywhere else.
    if (!left && !right)
      continue
    if (!left || !right) {
      differences.push({ selector, property: '<missing>', baseline: left ? 'present' : 'missing', candidate: right ? 'present' : 'missing' })
      continue
    }
    for (const property of new Set([...Object.keys(left.style ?? {}), ...Object.keys(right.style ?? {})])) {
      if (left.style?.[property] !== right.style?.[property])
        differences.push({ selector, property, baseline: left.style?.[property], candidate: right.style?.[property] })
    }
    for (const edge of ['x', 'y', 'width', 'height']) {
      const delta = Math.abs((left.box?.[edge] ?? 0) - (right.box?.[edge] ?? 0))
      if (delta > 0)
        differences.push({ selector, property: `box.${edge}`, baseline: left.box?.[edge], candidate: right.box?.[edge] })
    }
    if (left.text !== right.text)
      differences.push({ selector, property: 'text', baseline: left.text, candidate: right.text })
  }
  return differences.length > 0 ? { label, differences } : null
}

/**
 * Pixel comparison with a tolerance budget.
 *
 * `threshold` is pixelmatch's per-pixel colour tolerance (0.1 ignores
 * anti-aliasing noise); `maxRatio` is how much of the page may still differ —
 * zero by default, because the two sides render the same HTML in the same
 * browser and any difference is a real one.
 */
export function diffPixels(baseline, candidate, { label = 'screenshot', threshold = 0.1, maxRatio = 0, name } = {}) {
  const left = PNG.sync.read(baseline)
  const right = PNG.sync.read(candidate)
  if (left.width !== right.width || left.height !== right.height) {
    return {
      label,
      size: { baseline: `${left.width}x${left.height}`, candidate: `${right.width}x${right.height}` },
      ratio: 1,
      failed: true,
    }
  }
  const output = new PNG({ width: left.width, height: left.height })
  const differing = pixelmatch(left.data, right.data, output.data, left.width, left.height, { threshold, includeAA: false })
  const total = left.width * left.height
  const ratio = total === 0 ? 0 : differing / total
  const failed = ratio > maxRatio
  let diffPath
  if (failed && name) {
    const dir = join(artifactRoot, name)
    mkdirSync(dir, { recursive: true })
    diffPath = join(dir, 'diff.png')
    writeFileSync(diffPath, PNG.sync.write(output))
  }
  return { label, differing, total, ratio, maxRatio, failed, diffPath }
}

/** Write a comparison input so a reviewer can open it. */
export function saveComparisonInputs(name, side, { dom, styles, shot }) {
  const dir = join(artifactRoot, name, side)
  mkdirSync(dir, { recursive: true })
  if (dom)
    writeFileSync(join(dir, 'dom.txt'), dom)
  if (styles)
    writeFileSync(join(dir, 'styles.json'), `${JSON.stringify(styles, null, 2)}\n`)
  if (shot)
    writeFileSync(join(dir, 'page.png'), shot)
  return dir
}