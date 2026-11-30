import { describe, expect, it } from 'bun:test'
import { invokingUser } from '../src/file-owner'

describe('invokingUser', () => {
  it('selects the original sudo uid and gid only for a root process', () => {
    expect(invokingUser({ platform: 'linux', getuid: () => 0, env: { SUDO_UID: '501', SUDO_GID: '20' } })).toEqual({ uid: 501, gid: 20 })
    expect(invokingUser({ platform: 'linux', getuid: () => 501, env: { SUDO_UID: '501', SUDO_GID: '20' } })).toBeNull()
  })

  it('rejects missing, root and malformed sudo identities', () => {
    expect(invokingUser({ platform: 'linux', getuid: () => 0, env: {} })).toBeNull()
    expect(invokingUser({ platform: 'linux', getuid: () => 0, env: { SUDO_UID: '0', SUDO_GID: '0' } })).toBeNull()
    expect(invokingUser({ platform: 'linux', getuid: () => 0, env: { SUDO_UID: 'nope', SUDO_GID: '20' } })).toBeNull()
    expect(invokingUser({ platform: 'win32', getuid: () => 0, env: { SUDO_UID: '501', SUDO_GID: '20' } })).toBeNull()
  })
})
