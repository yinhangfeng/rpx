import { describe, expect, test } from 'bun:test'
import type { DaemonRuntimeStatus, DaemonState } from '../src/daemon-control'
import { compareDaemonVersion, hasRunningManagedServices, maybeUpgradeIdleDaemon } from '../src/daemon-upgrade'

function status(states: Array<'sleeping' | 'starting' | 'running' | 'failed'>): DaemonRuntimeStatus {
  return {
    sites: states.map((state, index) => ({
      uid: index.toString(16).padStart(32, 'a'),
      persistence: 'persistent' as const,
      state,
      id: `site-${index}`,
      host: `site-${index}.localhost`,
      dir: '/work',
      source: 'registry' as const,
      status: state === 'running' ? 'ready' as const : state,
      pid: state === 'running' || state === 'starting' ? 100 + index : null,
      ports: {},
      uptimeMs: 0,
      idleMs: 0,
      activeConnections: 0,
    })),
    listeners: [],
  }
}

describe('compareDaemonVersion', () => {
  test.each([
    ['0.12.0-vuact.0', '0.12.0-vuact.0', 'current'],
    ['0.12.0-vuact.0', '0.12.0-vuact.0', 'newer'],
    ['0.12.0-vuact.0', '0.12.0-vuact.0', 'outdated'],
    [undefined, '0.12.0-vuact.0', 'legacy'],
    ['not-semver', '0.12.0-vuact.0', 'legacy'],
    ['0.12.0-vuact.0', 'not-semver', 'invalid-cli'],
  ] as const)('%s against %s is %s', (daemonVersion, cliVersion, expected) => {
    expect(compareDaemonVersion(daemonVersion, cliVersion)).toBe(expected)
  })
})

describe('hasRunningManagedServices', () => {
  test('treats sleeping and failed managed sites as idle', () => {
    expect(hasRunningManagedServices(status(['sleeping', 'failed']))).toBe(false)
  })

  test('treats starting and running managed sites as busy', () => {
    expect(hasRunningManagedServices(status(['starting']))).toBe(true)
    expect(hasRunningManagedServices(status(['running']))).toBe(true)
  })
})

function daemonState(version?: string): DaemonState {
  return {
    instanceId: 'old-instance',
    pid: 101,
    version,
    onDemand: true,
    createdAt: '2026-09-21T00:00:00.000Z',
  }
}

function replacementState(version = '0.12.0-vuact.0'): DaemonState {
  return {
    ...daemonState(version),
    instanceId: 'new-instance',
    pid: 202,
  }
}

describe('maybeUpgradeIdleDaemon', () => {
  test('upgrades an idle same-version daemon when a local build ID changes', async () => {
    const calls: string[] = []
    const state = { ...daemonState('0.12.0-vuact.0'), buildId: 'aaaaaaaaaaaa' }
    const replacement = { ...replacementState('0.12.0-vuact.0'), buildId: 'bbbbbbbbbbbb' }
    const result = await maybeUpgradeIdleDaemon(state, '0.12.0-vuact.0', {
      status: async () => { calls.push('status'); return status([]) },
      replace: async () => { calls.push('replace'); return replacement },
    }, 'bbbbbbbbbbbb')
    expect(result).toEqual({ state: replacement, upgraded: true })
    expect(calls).toEqual(['status', 'replace'])
  })

  test('reuses a same-version daemon when the local build ID matches', async () => {
    const calls: string[] = []
    const state = { ...daemonState('0.12.0-vuact.0'), buildId: 'bbbbbbbbbbbb' }
    const result = await maybeUpgradeIdleDaemon(state, '0.12.0-vuact.0', {
      status: async () => { calls.push('status'); return status([]) },
      replace: async () => { calls.push('replace'); return replacementState() },
    }, 'bbbbbbbbbbbb')
    expect(result).toEqual({ state, upgraded: false })
    expect(calls).toEqual([])
  })

  test('upgrades an idle release daemon for a same-version local build', async () => {
    const calls: string[] = []
    const state = daemonState('0.12.0-vuact.0')
    const replacement = { ...replacementState('0.12.0-vuact.0'), buildId: 'bbbbbbbbbbbb' }
    const result = await maybeUpgradeIdleDaemon(state, '0.12.0-vuact.0', {
      status: async () => { calls.push('status'); return status([]) },
      replace: async () => { calls.push('replace'); return replacement },
    }, 'bbbbbbbbbbbb')
    expect(result).toEqual({ state: replacement, upgraded: true })
    expect(calls).toEqual(['status', 'replace'])
  })

  test('keeps a same-version local build daemon when managed services are busy', async () => {
    const calls: string[] = []
    const state = { ...daemonState('0.12.0-vuact.0'), buildId: 'aaaaaaaaaaaa' }
    const result = await maybeUpgradeIdleDaemon(state, '0.12.0-vuact.0', {
      status: async () => { calls.push('status'); return status(['running']) },
      replace: async () => { calls.push('replace'); return replacementState() },
    }, 'bbbbbbbbbbbb')
    expect(result).toMatchObject({ state, upgraded: false })
    expect(calls).toEqual(['status'])
  })

  test('does not replace an equal-version daemon for a release CLI', async () => {
    const calls: string[] = []
    const state = { ...daemonState('0.12.0-vuact.0'), buildId: 'aaaaaaaaaaaa' }
    const result = await maybeUpgradeIdleDaemon(state, '0.12.0-vuact.0', {
      status: async () => { calls.push('status'); return status([]) },
      replace: async () => { calls.push('replace'); return replacementState() },
    })
    expect(result).toEqual({ state, upgraded: false })
    expect(calls).toEqual([])
  })

  test('rejects an idle local build replacement with an unexpected build ID', async () => {
    await expect(maybeUpgradeIdleDaemon(
      { ...daemonState('0.12.0-vuact.0'), buildId: 'aaaaaaaaaaaa' },
      '0.12.0-vuact.0',
      {
        status: async () => status([]),
        replace: async () => ({ ...replacementState('0.12.0-vuact.0'), buildId: 'cccccccccccc' }),
      },
      'bbbbbbbbbbbb',
    )).rejects.toThrow('build ID')
  })

  test.each([
    ['0.12.0-vuact.0', '0.12.0-vuact.0'],
    ['0.12.0-vuact.0', '0.12.0-vuact.0'],
    ['0.12.0-vuact.0', 'not-semver'],
  ] as const)('uses the fast path for daemon %s and CLI %s', async (daemonVersion, cliVersion) => {
    const calls: string[] = []
    const state = daemonState(daemonVersion)
    const result = await maybeUpgradeIdleDaemon(state, cliVersion, {
      status: async () => { calls.push('status'); return status([]) },
      replace: async () => { calls.push('replace'); return replacementState() },
    })
    expect(result).toEqual({ state, upgraded: false })
    expect(calls).toEqual([])
  })

  test('reuses an outdated busy daemon and returns its status snapshot', async () => {
    const calls: string[] = []
    const state = daemonState('0.12.0-vuact.0')
    const runtime = status(['running'])
    const result = await maybeUpgradeIdleDaemon(state, '0.12.0-vuact.0', {
      status: async () => { calls.push('status'); return runtime },
      replace: async () => { calls.push('replace'); return replacementState() },
    })
    expect(result).toEqual({ state, status: runtime, upgraded: false })
    expect(calls).toEqual(['status'])
  })

  test('upgrades an idle legacy daemon in status-stop-start order', async () => {
    const calls: string[] = []
    const result = await maybeUpgradeIdleDaemon(daemonState(), '0.12.0-vuact.0', {
      status: async () => { calls.push('status'); return status(['sleeping', 'failed']) },
      replace: async () => { calls.push('replace'); return replacementState() },
    })
    expect(result).toEqual({ state: replacementState(), upgraded: true })
    expect(calls).toEqual(['status', 'replace'])
  })

  test('skips upgrade when status is unavailable', async () => {
    const calls: string[] = []
    const state = daemonState('0.12.0-vuact.0')
    const result = await maybeUpgradeIdleDaemon(state, '0.12.0-vuact.0', {
      status: async () => { calls.push('status'); throw new Error('timeout') },
      replace: async () => { calls.push('replace'); return replacementState() },
    })
    expect(result).toEqual({ state, upgraded: false })
    expect(calls).toEqual(['status'])
  })

  test('propagates stop and start failures', async () => {
    await expect(maybeUpgradeIdleDaemon(daemonState('0.0.1'), '0.12.0-vuact.0', {
      status: async () => status([]),
      replace: async () => { throw new Error('replace failed') },
    })).rejects.toThrow('replace failed')

    await expect(maybeUpgradeIdleDaemon(daemonState('0.0.1'), '0.12.0-vuact.0', {
      status: async () => status([]),
      replace: async () => { throw new Error('replace failed') },
    })).rejects.toThrow('replace failed')
  })

  test('rejects a replacement with stale identity or version', async () => {
    const deps = {
      status: async () => status([]),
      replace: async () => daemonState('0.12.0-vuact.0'),
    }
    await expect(maybeUpgradeIdleDaemon(daemonState('0.0.1'), '0.12.0-vuact.0', deps)).rejects.toThrow('identity did not change')

    await expect(maybeUpgradeIdleDaemon(daemonState('0.0.1'), '0.12.0-vuact.0', {
      ...deps,
      replace: async () => replacementState('0.0.2'),
    })).rejects.toThrow('older than CLI')
  })

  test('accepts a replacement newer than the invoking CLI', async () => {
    const replacement = replacementState('0.12.0-vuact.0')
    const result = await maybeUpgradeIdleDaemon(daemonState('0.0.1'), '0.12.0-vuact.0', {
      status: async () => status([]),
      replace: async () => replacement,
    })
    expect(result).toEqual({ state: replacement, upgraded: true })
  })
})
