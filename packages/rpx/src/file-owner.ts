import * as fsp from 'node:fs/promises'

export interface InvokingUserContext {
  platform: NodeJS.Platform
  getuid?: () => number
  env: Record<string, string | undefined>
}

/** Original non-root user when rpx was re-executed through sudo. */
export function invokingUser(context: InvokingUserContext = process): { uid: number, gid: number } | null {
  if (context.platform === 'win32' || typeof context.getuid !== 'function' || context.getuid() !== 0)
    return null
  const uid = Number.parseInt(context.env.SUDO_UID ?? '', 10)
  const gid = Number.parseInt(context.env.SUDO_GID ?? '', 10)
  return Number.isInteger(uid) && uid > 0 && Number.isInteger(gid) && gid > 0 ? { uid, gid } : null
}

/** Keep daemon-created control/state/registry files writable by the invoking user. */
export async function chownToInvokingUser(path: string): Promise<void> {
  const owner = invokingUser()
  if (owner)
    await fsp.chown(path, owner.uid, owner.gid)
}
