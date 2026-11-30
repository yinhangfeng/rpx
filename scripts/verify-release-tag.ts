import packageJson from '../packages/rpx/package.json'
import { execFileSync } from 'node:child_process'

const RELEASE_VERSION_PATTERN = /^\d+\.\d+\.\d+(?:-vuact\.\d+)?$/

export interface ReleaseInfo {
  version: string
  distTag: 'latest'
}

export function resolveReleaseTag(
  version: string,
  env: Record<string, string | undefined> = process.env,
  exactTag: (expected: string) => string = expected => execFileSync('git', ['tag', '--points-at', 'HEAD', '--list', expected], { encoding: 'utf8' }).trim(),
): string {
  const fromEnvironment = env.CI_COMMIT_TAG || env.CI_TAG || env.CI_REF_NAME
  if (fromEnvironment) return fromEnvironment
  const expected = `v${version}`
  if (exactTag(expected) === expected) return expected
  throw new Error('release tag is required (CI_COMMIT_TAG, CI_TAG, CI_REF_NAME, or an exact v<package-version> tag at HEAD)')
}

export function validateRelease(tag: string, version: string): ReleaseInfo {
  if (!RELEASE_VERSION_PATTERN.test(version))
    throw new Error(`unsupported release version: ${version}`)

  if (tag !== `v${version}`)
    throw new Error(`release tag ${tag} must match package version ${version}`)

  return { version, distTag: 'latest' }
}

if (import.meta.main) {
  try {
    const tag = resolveReleaseTag(packageJson.version)
    const release = validateRelease(tag, packageJson.version)
    console.log(`RELEASE_VERSION=${release.version}`)
    console.log(`RELEASE_DIST_TAG=${release.distTag}`)
    console.log('RELEASE_PACKAGE=@vuact/rpx')
  }
  catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  }
}
