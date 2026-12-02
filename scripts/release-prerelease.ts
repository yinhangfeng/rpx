/**
 * Cut a prerelease without touching `main`.
 *
 * A prerelease version bump is not part of the product's history: `main` should
 * only ever record stable versions, so that `git log v<stable>` reads as a
 * straight line of features and `chore: release` commits mean "this is what
 * users get". This script does the bump on a throwaway branch instead:
 *
 * 1. if a previous run left a prerelease tag that never reached origin, push
 *    that tag and finish, instead of cutting a second one;
 * 2. otherwise refuse to run unless the tree is clean and `main` matches origin;
 * 3. create `prerelease/<preid>-<timestamp>` from `main`;
 * 4. let bumpx bump, changelog and tag on that branch (no push);
 * 5. push the tag (with retries) — the tag keeps the commit alive;
 * 6. return to `main` and delete the throwaway branch.
 *
 * The tag triggers `.github/workflows/release.yml`, which publishes the
 * prerelease under its own dist-tag. `main` never sees the version bump.
 *
 * Usage: `bun scripts/release-prerelease.ts [preid]` (default `alpha`).
 */
import { execFileSync } from 'node:child_process'
import process from 'node:process'

/** This host's SSH to github.com drops often enough to retry rather than abort. */
const PUSH_ATTEMPTS = 4
const PUSH_BACKOFF_MS = 5000

function git(...args: string[]): string {
  return execFileSync('git', args, { encoding: 'utf8' }).trim()
}

function fail(message: string): never {
  console.error(`release-prerelease: ${message}`)
  process.exit(1)
}

function sleep(milliseconds: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds)
}

function run(command: string, args: string[]): void {
  console.log(`$ ${command} ${args.join(' ')}`)
  execFileSync(command, args, { stdio: 'inherit' })
}

function pushTag(tag: string): void {
  for (let attempt = 1; attempt <= PUSH_ATTEMPTS; attempt++) {
    try {
      execFileSync('git', ['push', 'origin', tag], { stdio: 'inherit' })
      return
    }
    catch (error) {
      if (attempt === PUSH_ATTEMPTS)
        throw error
      const wait = attempt * PUSH_BACKOFF_MS
      console.warn(`push of ${tag} failed (attempt ${attempt}/${PUSH_ATTEMPTS}); retrying in ${wait / 1000}s`)
      sleep(wait)
    }
  }
}

function remoteHasTag(tag: string): boolean {
  // A network failure here must not look like "absent": it would make the script
  // re-push an unrelated tag. Let ls-remote's error propagate instead.
  return execFileSync('git', ['ls-remote', '--tags', 'origin', tag], { encoding: 'utf8' }).trim() !== ''
}

/** The newest local `<preid>` tag origin never received, if a run was interrupted. */
function unfinishedPrerelease(preid: string): string | null {
  const tags = git('tag', '--list', `v*-${preid}.*`).split('\n').filter(Boolean)
  return tags.find(tag => !remoteHasTag(tag)) ?? null
}

/** Return to `main` and drop the throwaway branch the tag made redundant. */
function cleanUp(): void {
  const current = git('rev-parse', '--abbrev-ref', 'HEAD')
  if (current !== 'main')
    git('switch', 'main')
  const branches = git('branch', '--list', 'prerelease/*', '--format=%(refname:short)').split('\n').filter(Boolean)
  for (const branch of branches)
    git('branch', '--delete', '--force', branch)
  if (branches.length > 0)
    console.log(`Removed ${branches.join(', ')}; the tag keeps its commit alive.`)
}

const preid = process.argv[2] ?? 'alpha'
if (!/^[a-z][a-z0-9]*$/.test(preid))
  fail(`preid must be a lowercase identifier such as "alpha" or "beta", got "${preid}"`)

const unfinished = unfinishedPrerelease(preid)
if (unfinished) {
  console.log(`${unfinished} exists locally but not on origin; finishing that release instead of cutting a new one.`)
  pushTag(unfinished)
  cleanUp()
  console.log(`\nPublished ${unfinished}. main is at ${git('rev-parse', '--short', 'main')} (${git('log', '-1', '--format=%s', 'main')}).`)
  process.exit(0)
}

const branch = git('rev-parse', '--abbrev-ref', 'HEAD')
if (branch !== 'main')
  fail(`run this from main, not ${branch}`)
if (git('status', '--porcelain') !== '')
  fail('the working tree must be clean')
git('fetch', '--quiet', 'origin', 'main', '--tags')
if (git('rev-parse', 'HEAD') !== git('rev-parse', 'origin/main'))
  fail('main must match origin/main before cutting a prerelease')

/**
 * The version `main` advertises is always the last stable release, so bumpx's
 * own "next prerelease" is the same number every time (`0.12.2-alpha.0`,
 * `0.12.2-alpha.0`, ...). The sequence lives in the tags instead: find the
 * highest `<nextCore>-<preid>.N` already cut and tell bumpx to continue from
 * it. Without this the second alpha of a cycle collides with the first.
 */
function nextPrerelease(): { continueFrom?: string, expected: string } {
  const stable = execFileSync('node', ['-p', 'require("./packages/rpx/package.json").version'], { encoding: 'utf8' }).trim()
  const [major, minor, patch] = stable.split('-')[0]!.split('.').map(Number) as [number, number, number]
  const core = `${major}.${minor}.${patch + 1}`
  const prefix = `v${core}-${preid}.`
  const published = git('tag', '--list', `${prefix}*`)
    .split('\n')
    .filter(Boolean)
    .map(tag => Number.parseInt(tag.slice(prefix.length), 10))
    .filter(Number.isInteger)
  const highest = published.length > 0 ? Math.max(...published) : -1
  return highest < 0
    ? { expected: `${core}-${preid}.0` }
    : { continueFrom: `${core}-${preid}.${highest}`, expected: `${core}-${preid}.${highest + 1}` }
}

const target = nextPrerelease()
console.log(`Next prerelease: ${target.expected}${target.continueFrom ? ` (continuing after ${target.continueFrom})` : ''}`)

const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..+$/, '')
const temporary = `prerelease/${preid}-${stamp}`

console.log(`Cutting ${temporary} from main...`)
git('switch', '--create', temporary)

// `--no-push`: this branch has no upstream, and only the tag needs to reach
// origin. Pushing the branch would just be deleted again moments later.
run('bunx', [
  '--bun', '@stacksjs/bumpx', 'prerelease', '--preid', preid, '--recursive', '--yes', '--no-push',
  ...(target.continueFrom ? ['--current-version', target.continueFrom] : []),
])

const version = execFileSync('node', ['-p', 'require("./packages/rpx/package.json").version'], { encoding: 'utf8' }).trim()
if (version !== target.expected)
  fail(`expected ${target.expected}, but bumpx produced ${version}`)
const tag = `v${version}`

if (git('tag', '--list', tag) !== tag)
  fail(`bumpx did not create ${tag}`)

pushTag(tag)
cleanUp()

console.log(`\nPublished ${tag}. main is still at ${git('rev-parse', '--short', 'HEAD')} (${git('log', '-1', '--format=%s')}).`)
console.log('The tag triggered the Releaser workflow; watch it with `gh run list --workflow release.yml`.')
