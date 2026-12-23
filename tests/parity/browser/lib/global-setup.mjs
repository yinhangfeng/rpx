//! Suite-wide setup: warm the shared bun cache, then check prerequisites.
//!
//! Every CLI call runs with an isolated `HOME`, which means bun finds no install
//! cache of its own. Populating one takes ~10s on this machine (and 40s+ under
//! load) and that cost lands *before* the daemon is even spawned: it is the
//! reason `daemon:start` used to look hung. One warm cache directory removes it
//! once for the whole suite instead of once per sandbox.

import { mkdirSync } from 'node:fs'
import { join } from 'node:path'

import { baselineCli, assertPrerequisites, workRoot } from './paths.mjs'
import { Sandbox } from './sandbox.mjs'

export default async function globalSetup() {
  assertPrerequisites()
  const cache = join(workRoot, 'bun-cache')
  mkdirSync(cache, { recursive: true })

  // A throw-away sandbox whose only job is to make bun resolve this checkout
  // once; `--version` touches the same module graph as `daemon:start`.
  const sandbox = Sandbox.create('ts', 'global-setup')
  const started = Date.now()
  const result = await sandbox.cli(['--version'], { timeoutMs: 180_000 })
  if (result.code !== 0)
    throw new Error(`warming the bun cache failed (${baselineCli}):\n${result.stdout}\n${result.stderr}`)
  const elapsed = Date.now() - started
  if (elapsed > 5000)
    console.warn(`parity-browser: bun cold start took ${elapsed}ms even with a shared cache; expecting slow daemon starts`)
}