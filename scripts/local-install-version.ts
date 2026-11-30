const LOCAL_BUILD_ID = /^[0-9a-f]{12}$/

export function localInstallVersion(baseVersion: string, commitHash: string): string {
  if (baseVersion.includes('+'))
    throw new Error('local install base version must not already include build metadata')
  try {
    Bun.semver.order(baseVersion, baseVersion)
  }
  catch {
    throw new Error('local install base version must be valid semver')
  }
  if (!LOCAL_BUILD_ID.test(commitHash))
    throw new Error('local install commit hash must be twelve lowercase hexadecimal characters')
  return `${baseVersion}+local.${commitHash}`
}
