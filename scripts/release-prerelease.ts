/**
 * Cut a prerelease without touching `main`.
 *
 * A prerelease version bump is not part of the product's history: `main` should
 * only ever record stable versions, so that `git log v<stable>` reads as a
 * straight line of features and `chore: release` commits mean "this is what
 * users get". Publishing `-alpha.N` used to require bumping on whatever branch
 * happened to be checked out, which dragged the bump into the next pull
 * request and left `main` advertising a prerelease.
 *
 * This script does the bump on a throwaway branch instead:
 *
 * 1. refuse to run unless the working tree is clean and `main` matches origin;
 * 2. create `prerelease/<preid>-<timestamp>` from `main`;
 * 3. let bumpx bump, changelog and tag on that branch (no push);
 * 4. push the branch and the tag, so the tag keeps the commit alive;
 * 5. return to `main` and delete the throwaway branch locally and on origin.
 *
 * The tag triggers `.github/workflows/release.yml`, which publishes the
 * prerelease under its own dist-tag. `main` never sees the version bump.
 *
 * Usage: `bun scripts/release-prerelease.ts [preid]` (default `alpha`).
 */
import { execFileSync } from 'node:child_process'
import process from 'node:process'

function git(...args: string[]): string {
  return execFileSync('git', args, { encoding: 'utf8' }).trim()
}

function fail(message: string): never {
  console.error(`release-prerelease: ${message}`)
  process.exit(1)
}

function run(command: string, args: string[]): void {
  console.log(`$ ${command} ${args.join(' ')}`)
  execFileSync(command, args, { stdio: 'inherit' })
}

const preid = process.argv[2] ?? 'alpha'
if (!/^[a-z][a-z0-9]*$/.test(preid))
  fail(`preid must be a lowercase identifier such as "alpha" or "beta", got "${preid}"`)

const branch = git('rev-parse', '--abbrev-ref', 'HEAD')
if (branch !== 'main')
  fail(`run this from main, not ${branch}`)
if (git('status', '--porcelain') !== '')
  fail('the working tree must be clean')
git('fetch', '--quiet', 'origin', 'main', '--tags')
if (git('rev-parse', 'HEAD') !== git('rev-parse', 'origin/main'))
  fail('main must match origin/main before cutting a prerelease')

const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..+$/, '')
const temporary = `prerelease/${preid}-${stamp}`

console.log(`Cutting ${temporary} from main...`)
git('switch', '--create', temporary)

// `--no-push`: the branch has no upstream yet, and the push below is what makes
// the branch and its tag appear on origin in one deliberate step.
run('bunx', ['--bun', '@stacksjs/bumpx', 'prerelease', '--preid', preid, '--recursive', '--yes', '--no-push'])

const version = execFileSync('node', ['-p', 'require("./packages/rpx/package.json").version'], { encoding: 'utf8' }).trim()
if (!version.includes('-'))
  fail(`expected a prerelease version, got ${version}`)
const tag = `v${version}`

if (git('tag', '--list', tag) !== tag)
  fail(`bumpx did not create ${tag}`)

run('git', ['push', '--set-upstream', 'origin', temporary])
run('git', ['push', 'origin', tag])

// The tag now pins the commit, so the branch only has to survive until the
// push lands. Deleting it keeps `git branch -a` readable and stops the next
// `gh pr create` from offering a dead prerelease branch.
run('git', ['switch', 'main'])
run('git', ['branch', '--delete', '--force', temporary])
run('git', ['push', 'origin', '--delete', temporary])

console.log(`\nPublished ${tag}. main is still at ${git('rev-parse', '--short', 'HEAD')} (${git('log', '-1', '--format=%s')}).`)
console.log('The tag triggered the Releaser workflow; watch it with `gh run list --workflow release.yml`.')
