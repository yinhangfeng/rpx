/**
 * Stage the compiled binaries into their platform packages and keep the main
 * package's `optionalDependencies` pointing at their exact versions.
 *
 * `@vuact/rpx` ships no binary itself: it declares one optional dependency per
 * platform, so an install downloads only the platform it runs on. The binaries
 * are still compiled to `packages/rpx/bin/` (the GitHub release zips and the
 * `compile:*` scripts share that output), so this step copies them across and
 * rewrites the version pins that must match exactly — a stale pin would make
 * npm skip the optional dependency and leave the launcher with nothing to run.
 *
 * Usage: `bun scripts/sync-platform-packages.ts [--only <platform-id>] [--root <dir>]`
 */
import path from 'node:path'
import process from 'node:process'
import { chmodSync, copyFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'

const PLATFORMS = ['linux-x64', 'linux-arm64', 'darwin-x64', 'darwin-arm64'] as const
type Platform = typeof PLATFORMS[number]

const argv = process.argv.slice(2)
const rootIndex = argv.indexOf('--root')
const repoRoot = rootIndex >= 0 ? path.resolve(argv[rootIndex + 1]!) : path.resolve(import.meta.dir, '..')
const mainDir = path.join(repoRoot, 'packages', 'rpx')

const onlyIndex = argv.indexOf('--only')
const only = onlyIndex >= 0 ? argv[onlyIndex + 1] : undefined
if (only !== undefined && !PLATFORMS.includes(only as Platform)) {
  console.error(`unknown platform: ${only} (expected: ${PLATFORMS.join(', ')})`)
  process.exit(2)
}
const targets: readonly Platform[] = only ? [only as Platform] : PLATFORMS

let staged = 0
const missing: string[] = []
for (const platform of targets) {
  const source = path.join(mainDir, 'bin', `rpx-${platform}`)
  const destinationDir = path.join(repoRoot, 'packages', `rpx-${platform}`, 'bin')
  const destination = path.join(destinationDir, 'rpx')
  if (!existsSync(source)) {
    missing.push(`packages/rpx/bin/rpx-${platform}`)
    continue
  }
  copyFileSync(source, destination)
  chmodSync(destination, 0o755)
  staged++
}

if (missing.length > 0) {
  console.error(`missing compiled binaries: ${missing.join(', ')}`)
  console.error('run `bun run build:npm` (or the matching compile:* script) first')
  process.exit(1)
}

// The pins must be exact: npm resolves an optional dependency that does not
// exist by silently skipping it, which would break the launcher at runtime.
const mainManifestPath = path.join(mainDir, 'package.json')
const mainManifest = JSON.parse(readFileSync(mainManifestPath, 'utf8')) as {
  optionalDependencies?: Record<string, string>
}
const pins: Record<string, string> = {}
for (const platform of PLATFORMS) {
  const manifest = JSON.parse(readFileSync(path.join(repoRoot, 'packages', `rpx-${platform}`, 'package.json'), 'utf8')) as { name: string, version: string }
  pins[manifest.name] = manifest.version
}

const before = JSON.stringify(mainManifest.optionalDependencies ?? {})
const after = JSON.stringify(pins)
if (before !== after) {
  mainManifest.optionalDependencies = pins
  writeFileSync(mainManifestPath, `${JSON.stringify(mainManifest, null, 2)}\n`)
  console.log('updated optionalDependencies:')
  for (const [name, version] of Object.entries(pins))
    console.log(`  ${name}@${version}`)
}

console.log(`staged ${staged} binary/binaries into their platform packages`)
