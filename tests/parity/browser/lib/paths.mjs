//! Where the two implementations live, resolved once for every spec.

import { existsSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))

/** Repository root (`/home/<user>/work/rpx`). */
export const repoRoot = resolve(here, '../../../..')

/** TypeScript baseline checkout, overridable with `RPX_TS_BASELINE`. */
export const baselineRoot = process.env.RPX_TS_BASELINE
  ? resolve(process.env.RPX_TS_BASELINE)
  : resolve(repoRoot, '..', 'rpx-main-baseline')

/** Baseline entry point: the bun CLI the rest of the harness drives. */
export const baselineCli = resolve(baselineRoot, 'packages', 'rpx', 'bin', 'cli.ts')

/** Rust binary under test (debug build, same one `just parity-all` uses). */
export const rustBinary = resolve(repoRoot, 'target', 'debug', 'rpx')

/** Scratch space shared with the differential harness (`target/parity`). */
export const workRoot = resolve(repoRoot, 'target', 'parity', 'browser')

/** Per-run artifacts directory (kept for the shared differential harness). */
export const artifactRoot = resolve(workRoot, 'artifacts')

/** Pinned baseline identity, read from the lock the differential harness owns. */
export function baselineIdentity() {
  const lockPath = resolve(repoRoot, 'tests', 'parity', 'baseline.lock.json')
  if (!existsSync(lockPath))
    return { version: 'unknown', tag: 'unknown' }
  const lock = JSON.parse(readFileSync(lockPath, 'utf8'))
  return { version: lock.version, tag: lock.tag ?? 'unknown' }
}

/** Fail early, with an actionable message, when a prerequisite is missing. */
export function assertPrerequisites() {
  const missing = []
  if (!existsSync(baselineCli))
    missing.push(`${baselineCli} (TS baseline checkout; set RPX_TS_BASELINE)`)
  if (!existsSync(rustBinary))
    missing.push(`${rustBinary} (run \`cargo build -p rpx-cli\`)`)
  if (missing.length > 0)
    throw new Error(`parity-browser is missing prerequisites:\n  - ${missing.join('\n  - ')}`)
}