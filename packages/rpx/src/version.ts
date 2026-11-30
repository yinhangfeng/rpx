import packageJson from '../package.json'

export const version: string = packageJson.version

const LOCAL_BUILD_ID = /\+local\.([0-9a-f]{12})$/

export function localBuildIdFromVersion(candidate: string): string | undefined {
  return LOCAL_BUILD_ID.exec(candidate)?.[1]
}

export const localBuildId: string | undefined = localBuildIdFromVersion(version)
