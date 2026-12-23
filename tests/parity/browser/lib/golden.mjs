//! Goldens are authored by the TypeScript baseline only.
//!
//! The reference rendering of a page is whatever `@vuact/rpx` 0.13.0 produces
//! in the pinned checkout. The Rust build is compared *against* that, never
//! against a picture of itself: a golden the candidate could write would make
//! every difference disappear the way the old string assertions did.
//!
//! Regeneration is opt-in and refuses to run for the Rust side.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { repoRoot } from './paths.mjs'

/** Checked-in goldens, one directory per scenario+viewport. */
export const goldenRoot = join(repoRoot, 'tests', 'parity', 'browser', 'golden')

/** Whether this run may (re)write goldens. */
export function updateRequested() {
  return process.env.RPX_PARITY_BROWSER_UPDATE === '1'
}

/** Files that make up one golden. */
const FILES = { dom: 'dom.txt', styles: 'styles.json', shot: 'page.png' }

/**
 * Read the golden for `label`, or `null` when it does not exist yet.
 *
 * A missing golden is a failure, not a silent first run: otherwise a newly
 * added scenario would "pass" without anyone looking at the baseline.
 */
export function readGolden(label) {
  const dir = join(goldenRoot, label)
  if (!existsSync(join(dir, FILES.shot)))
    return null
  return {
    dom: readFileSync(join(dir, FILES.dom), 'utf8'),
    styles: JSON.parse(readFileSync(join(dir, FILES.styles), 'utf8')),
    shot: readFileSync(join(dir, FILES.shot)),
  }
}

/**
 * Write the golden for `label`.
 *
 * `side` is checked rather than trusted: the whole point of the goldens is
 * that only one implementation defines them.
 */
export function writeGolden(label, side, observed) {
  if (side !== 'ts')
    throw new Error(`refusing to write a golden from the \`${side}\` side: goldens come from the TS baseline`)
  if (!updateRequested())
    throw new Error('writeGolden called without RPX_PARITY_BROWSER_UPDATE=1')
  const dir = join(goldenRoot, label)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, FILES.dom), observed.dom ?? '')
  writeFileSync(join(dir, FILES.styles), `${JSON.stringify(observed.styles ?? null, null, 2)}\n`)
  writeFileSync(join(dir, FILES.shot), observed.shot)
  return dir
}

/** Where a reviewer finds the goldens of one scenario. */
export function goldenDir(label) {
  return join(goldenRoot, label)
}

/** Path used in messages, relative to the repo root. */
export function goldenHint(label) {
  return `tests/parity/browser/golden/${label}`.replace(dirname(''), '')
}