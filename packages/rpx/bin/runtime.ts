import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

export function resolveCliPackageDirectory(moduleUrl: string): string | null {
  const modulePath = fileURLToPath(moduleUrl)
  if (modulePath.startsWith('/$bunfs/'))
    return null
  return join(dirname(modulePath), '..')
}
