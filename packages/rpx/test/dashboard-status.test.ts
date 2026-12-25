import { describe, expect, it } from 'bun:test'
import type { RegistryEntry } from '../src/registry'
import type { DedicatedListenerSnapshot } from '../src/dedicated-listeners'
import {
  buildGlobalStatus,
  buildSiteStatus,
  isGlobalStatusDto,
  isSiteStatusDto,
  localUrlForEntry,
  publicUrlForEntry,
} from '../src/dashboard-status'

function entry(overrides: Partial<RegistryEntry> = {}): RegistryEntry {
  return {
    uid: 'a'.repeat(32),
    kind: 'managed',
    persistence: 'persistent',
    createdAt: '2026-09-15T00:00:00.000Z',
    to: 'demo.localhost',
    cwd: '/home/dev/demo',
    command: ['pnpm', 'dev'],
    env: { API_TOKEN: 'secret-value', NODE_ENV: 'development' },
    idleTimeoutMs: 1800000,
    generation: 2,
    upstreamPort: 5173,
    from: '127.0.0.1:5173',
    ...overrides,
  }
}

const caps = { start: true, restart: true, stop: true, logs: true }

describe('localUrlForEntry', () => {
  it('uses the plain-HTTP loopback alias of a LAN listener', () => {
    expect(localUrlForEntry({
      listen: { protocol: 'https', address: 'auto', port: 'auto', resolvedAddress: '10.0.0.2', resolvedPort: 8443, localAddress: '127.0.0.1' },
    })).toBe('http://localhost:8443')
  })

  it('publishes the IPv6 loopback alias for an IPv6 bind', () => {
    expect(localUrlForEntry({
      listen: { protocol: 'https', address: 'auto', port: 'auto', resolvedAddress: 'fd00::2', resolvedPort: 8443, localAddress: '::1' },
    })).toBe('http://[::1]:8443')
  })

  it('publishes nothing when the alias never bound', () => {
    // Another process owns 127.0.0.1:8443, so there is no local URL to promise.
    expect(localUrlForEntry({
      listen: { protocol: 'https', address: 'auto', port: 'auto', resolvedAddress: '10.0.0.2', resolvedPort: 8443 },
    })).toBeUndefined()
  })

  it('has nothing to add for a listener that already binds loopback', () => {
    expect(localUrlForEntry({
      listen: { protocol: 'https', address: '127.0.0.1', port: 'auto', resolvedAddress: '127.0.0.1', resolvedPort: 8443 },
    })).toBeUndefined()
  })

  it('keeps the configured protocol for a wildcard bind', () => {
    expect(localUrlForEntry({
      listen: { protocol: 'https', address: '0.0.0.0', port: 8443, resolvedAddress: '0.0.0.0', resolvedPort: 8443 },
    })).toBe('https://localhost:8443')
  })

  it('has no local URL for hostname routes or same-number listeners', () => {
    expect(localUrlForEntry({ to: 'demo.localhost' })).toBeUndefined()
    expect(localUrlForEntry({
      listen: { protocol: 'https', address: 'auto', port: 'upstream', resolvedAddress: '10.0.0.2', resolvedPort: 8443 },
    })).toBeUndefined()
  })
})

describe('buildSiteStatus', () => {
  it('publishes the loopback URL next to the public one', () => {
    const dto = buildSiteStatus({
      entry: entry({ to: undefined, listen: { protocol: 'https', address: 'auto', port: 'auto', resolvedAddress: '10.0.0.2', resolvedPort: 8443 } }),
      capabilities: caps,
      publicUrl: 'https://10.0.0.2:8443',
      localUrl: 'http://localhost:8443',
    })
    expect(dto.localUrl).toBe('http://localhost:8443')
    expect(isSiteStatusDto(dto)).toBe(true)
  })

  it('surfaces discovered upstream candidates and validates their shape', () => {
    const dto = buildSiteStatus({
      entry: entry(),
      site: {
        state: 'running', pid: 4242, ports: { PORT: 8000 },
        upstreams: [
          { port: 5678, kind: 'other', selected: false, pinned: false },
          { port: 8000, kind: 'web', selected: true, pinned: true },
        ],
      },
      capabilities: caps,
    })
    expect(dto.upstreams).toEqual([
      { port: 5678, kind: 'other', selected: false, pinned: false },
      { port: 8000, kind: 'web', selected: true, pinned: true },
    ])
    expect(isSiteStatusDto(dto)).toBe(true)
    expect(isSiteStatusDto({ ...dto, upstreams: [{ port: 0, kind: 'web', selected: true, pinned: false }] })).toBe(false)
    expect(isSiteStatusDto({ ...dto, upstreams: [{ port: 8000, kind: 'huh', selected: true, pinned: false }] })).toBe(false)
    expect(isSiteStatusDto({ ...dto, upstreams: {} })).toBe(false)
    expect(isSiteStatusDto({ ...dto, upstreams: ['bad'] })).toBe(false)
    expect(isSiteStatusDto({ ...dto, upstreams: [{ port: 8000, kind: 'web', selected: true, pinned: false, extra: true }] })).toBe(false)
  })

  it('maps a running managed service with process fields and clear-text env', () => {
    const dto = buildSiteStatus({
      entry: entry(),
      site: { state: 'running', pid: 4242, uptimeMs: 90000, idleMs: 3000, ports: { PORT: 5173 } },
      activity: { lastAccess: 1700000000000, activeHttp: 2, activeWebSockets: 1 },
      capabilities: caps,
      publicUrl: 'https://demo.localhost',
      dashboardUrl: 'https://demo.localhost/__rpx__/',
    })
    expect(dto.state).toBe('running')
    expect(dto.pid).toBe(4242)
    expect(dto.host).toBe('demo.localhost')
    expect(dto.command).toEqual(['pnpm', 'dev'])
    expect(dto.env).toEqual({ API_TOKEN: 'secret-value', NODE_ENV: 'development' })
    expect(dto.upstream).toBe('127.0.0.1:5173')
    expect(dto.activity).toEqual({ activeHttp: 2, activeWebSockets: 1, lastAccess: 1700000000000 })
    expect(dto.capabilities).toEqual({ canStart: true, canRestart: true, canStop: true, canTailLogs: true })
    expect(dto.publicUrl).toBe('https://demo.localhost')
    expect(dto.dashboardUrl).toBe('https://demo.localhost/__rpx__/')
    expect(isSiteStatusDto(dto)).toBe(true)
  })

  it('accepts a projection from a daemon that predates unboundAliases', () => {
    const dto = buildSiteStatus({
      entry: entry({ cwdKey: 'dev-single' }),
      capabilities: caps,
      // No unboundAliases: an older daemon still produces a valid DTO.
      envResolved: { injected: {}, empty: [], unset: ['VITE_OTN_BASE_API'] },
    })
    expect(dto.envResolved?.unboundAliases).toBeUndefined()
    expect(isSiteStatusDto(dto)).toBe(true)
  })

  it('validates the dependency projection fields it now builds', () => {
    const dto = buildSiteStatus({
      entry: entry({ cwdKey: 'dev-single' }),
      capabilities: caps,
      envResolved: { injected: { VITE_IBN_BASE_API: 'http://127.0.0.1:8301' }, empty: [], unset: ['VITE_OTN_BASE_API'], unboundAliases: ['otn'] },
      dependencyCandidates: [{ uid: 'c'.repeat(32), label: 'api', selector: 'cwd:/work/api#api', cwd: '/work/api', state: 'sleeping' }],
      relationships: {
        dependencies: [{ uid: 'c'.repeat(32), host: 'api.localhost', state: 'sleeping', alias: 'ibn', cwd: '/work/api', cwdKey: 'api' }],
        usedBy: [],
        unresolvedDependencies: [],
      },
    })
    expect(dto.cwdKey).toBe('dev-single')
    expect(dto.envResolved?.unset).toEqual(['VITE_OTN_BASE_API'])
    expect(isSiteStatusDto(dto)).toBe(true)

    // The allowlists must keep rejecting genuinely unknown fields.
    expect(isSiteStatusDto({ ...dto, surprise: true })).toBe(false)
    expect(isSiteStatusDto({ ...dto, envResolved: { injected: {}, empty: 'no', unset: [] } })).toBe(false)
    expect(isSiteStatusDto({ ...dto, dependencyCandidates: [{ uid: 'c'.repeat(32) }] })).toBe(false)
  })

  it('carries the auto-start gate reason for a sleeping service', () => {
    const dto = buildSiteStatus({
      entry: entry(),
      site: { state: 'sleeping' },
      capabilities: caps,
      wakeBlocked: { reason: 'auto-start-limit', limit: 6, running: 6 },
    })
    expect(dto.state).toBe('sleeping')
    expect(dto.wakeBlocked).toEqual({ reason: 'auto-start-limit', limit: 6, running: 6 })
    expect(isSiteStatusDto(dto)).toBe(true)
    // Malformed gate payloads are rejected by the DTO validator.
    expect(isSiteStatusDto({ ...dto, wakeBlocked: { reason: 'auto-start-limit', limit: '6', running: 6 } })).toBe(false)
  })

  it('projects the exact persistent registration JSON without the compatibility source field', () => {
    const persistent = entry({
      source: 'registry',
      pid: 4242,
      sleepingSinceAt: '2026-09-20T00:00:00.000Z',
    })
    const { source: _source, ...registration } = persistent

    const dto = buildSiteStatus({ entry: persistent, capabilities: caps })

    expect(dto.registration).toEqual(registration)
    expect(dto.registration).not.toHaveProperty('source')
    expect(isSiteStatusDto(dto)).toBe(true)
  })

  it('omits registration JSON for an ephemeral service', () => {
    const dto = buildSiteStatus({ entry: entry({ persistence: 'ephemeral' }), capabilities: caps })

    expect(dto.registration).toBeUndefined()
    expect(isSiteStatusDto(dto)).toBe(true)
  })

  it('rejects a registration payload with the non-persisted source field', () => {
    const dto = buildSiteStatus({ entry: entry({ source: 'registry' }), capabilities: caps })

    expect(isSiteStatusDto({
      ...dto,
      registration: { ...dto.registration, source: 'registry' },
    })).toBe(false)
  })

  it('carries direct and unresolved relationship summaries through the stable DTO', () => {
    const relationships = {
      dependencies: [{
        uid: 'b'.repeat(32),
        id: 'api',
        host: 'api.localhost',
        state: 'running' as const,
        siteUrl: 'https://api.localhost',
        dashboardUrl: 'https://api.localhost/__rpx__/',
        alias: 'api',
      }],
      usedBy: [{ uid: 'c'.repeat(32), host: 'web.localhost', state: 'sleeping' as const }],
      unresolvedDependencies: [
        { selector: 'host:cache.localhost', alias: 'cache', state: 'missing' as const },
        { selector: 'id:api', state: 'ambiguous' as const },
      ],
    }
    const dto = buildSiteStatus({ entry: entry(), capabilities: caps, relationships })
    expect(dto.relationships).toEqual(relationships)
    expect(isSiteStatusDto(dto)).toBe(true)
  })

  it('normalizes internal ready state to running', () => {
    const dto = buildSiteStatus({
      entry: entry(),
      site: { state: 'ready', pid: 1, uptimeMs: 1, idleMs: 1, ports: {} },
      capabilities: caps,
    })
    expect(dto.state).toBe('running')
  })

  it('maps a sleeping managed service: no pid, only start capability', () => {
    const dto = buildSiteStatus({
      entry: entry({ from: undefined, pid: undefined }),
      site: { state: 'sleeping', pid: null, uptimeMs: 0, idleMs: 0, ports: {} },
      activity: { lastAccess: 0, activeHttp: 0, activeWebSockets: 0 },
      capabilities: { start: true, restart: false, stop: false, logs: true },
    })
    expect(dto.state).toBe('sleeping')
    expect(dto.pid).toBeNull()
    expect(dto.upstream).toBeUndefined()
    expect(dto.capabilities).toMatchObject({ canStart: true, canRestart: false, canStop: false })
    expect(isSiteStatusDto(dto)).toBe(true)
  })

  it('maps a static route as active with no process fields or capabilities', () => {
    const dto = buildSiteStatus({
      entry: entry({ kind: 'static', from: '127.0.0.1:8080', command: undefined, cwd: undefined, env: undefined, generation: 1 }),
      site: { state: 'active' },
      capabilities: { start: false, restart: false, stop: false, logs: false },
    })
    expect(dto.kind).toBe('static')
    expect(dto.state).toBe('active')
    expect(dto.command).toBeUndefined()
    expect(dto.env).toBeUndefined()
    expect(dto.capabilities).toEqual({ canStart: false, canRestart: false, canStop: false, canTailLogs: false })
    expect(isSiteStatusDto(dto)).toBe(true)
  })

  it('carries the failure error through', () => {
    const dto = buildSiteStatus({
      entry: entry(),
      site: { state: 'failed', pid: null, uptimeMs: 0, idleMs: 0, ports: {}, error: 'port 5173 already in use' },
      capabilities: { start: true, restart: false, stop: false, logs: true },
    })
    expect(dto.state).toBe('failed')
    expect(dto.error).toBe('port 5173 already in use')
  })

  it('includes the dedicated listener target', () => {
    const dto = buildSiteStatus({
      entry: entry({ to: undefined, listen: { protocol: 'https', address: '127.0.0.1', port: 'auto', resolvedAddress: '127.0.0.1', resolvedPort: 8443 } }),
      capabilities: caps,
    })
    expect(dto.listener).toMatchObject({ resolvedPort: 8443 })
  })

  it('derives publicUrl for hostname-based and listener-only services', () => {
    expect(publicUrlForEntry({ to: 'demo.localhost' })).toBe('https://demo.localhost')
    expect(publicUrlForEntry({
      to: undefined,
      listen: { protocol: 'https', address: '127.0.0.1', port: 'auto', resolvedAddress: '127.0.0.1', resolvedPort: 8443 },
    })).toBe('https://127.0.0.1:8443')
    expect(publicUrlForEntry({
      to: undefined,
      listen: { protocol: 'http', address: '::1', port: 'auto', resolvedAddress: '::1', resolvedPort: 8444 },
    })).toBe('http://[::1]:8444')
    expect(publicUrlForEntry({ to: undefined, listen: undefined })).toBeUndefined()
  })

  it('defaults host to a real URL via publicUrl when entry.to is absent', () => {
    const dto = buildSiteStatus({
      entry: entry({ to: undefined, listen: { protocol: 'https', address: '127.0.0.1', port: 'auto', resolvedAddress: '127.0.0.1', resolvedPort: 8443 } }),
      capabilities: caps,
      publicUrl: 'https://127.0.0.1:8443',
    })
    expect(dto.host).toBe('127.0.0.1:8443')
    expect(dto.publicUrl).toBe('https://127.0.0.1:8443')
    expect(isSiteStatusDto(dto)).toBe(true)
  })
})

describe('buildGlobalStatus', () => {
  it('assembles services, listeners, shared ports and daemon/dashboard meta', () => {
    const listeners: DedicatedListenerSnapshot[] = [
      { uid: 'a'.repeat(32), target: { protocol: 'https', address: '127.0.0.1', port: 8443, resolvedAddress: '127.0.0.1', resolvedPort: 8443 } },
    ]
    const dto = buildGlobalStatus({
      services: [
        buildSiteStatus({ entry: entry(), capabilities: caps }),
        buildSiteStatus({
          entry: entry({ uid: 'b'.repeat(32), to: 'api.localhost', generation: 1 }),
          capabilities: caps,
        }),
      ],
      listeners,
      sharedPorts: [443, 80],
      daemon: { instanceId: 'inst-1', version: '0.11.54', pid: 99, hostname: 'devbox', uptimeMs: 5000, rpxDir: '/home/dev/.stacks/rpx' },
      dashboard: {
        sitePath: '/__rpx__',
        management: { urls: ['https://192.168.1.20:7777'] },
        ca: { url: '/ca.crt' },
        tailLines: 200,
      },
    })
    expect(dto.services).toHaveLength(2)
    expect(dto.listeners[0]!.target.resolvedPort).toBe(8443)
    expect(dto.sharedPorts).toEqual([443, 80])
    expect(dto.daemon.instanceId).toBe('inst-1')
    expect(dto.dashboard.management!.urls).toEqual(['https://192.168.1.20:7777'])
    expect(isGlobalStatusDto(dto)).toBe(true)
  })

  it('rejects malformed nested relationship values', () => {
    const valid = buildSiteStatus({
      entry: entry(),
      capabilities: caps,
      relationships: {
        dependencies: [{ uid: 'b'.repeat(32), host: 'api.localhost', state: 'running' }],
        usedBy: [],
        unresolvedDependencies: [],
      },
    })
    expect(isSiteStatusDto({
      ...valid,
      relationships: {
        ...valid.relationships,
        dependencies: [{ ...valid.relationships!.dependencies[0], extra: true }],
      },
    })).toBe(false)
    expect(isSiteStatusDto({
      ...valid,
      relationships: {
        ...valid.relationships,
        dependencies: [{ ...valid.relationships!.dependencies[0], state: 'unknown' }],
      },
    })).toBe(false)
    expect(isSiteStatusDto({
      ...valid,
      relationships: {
        ...valid.relationships,
        unresolvedDependencies: [{ selector: 'id:api', state: 'unknown' }],
      },
    })).toBe(false)
  })

  it('rejects malformed DTOs via validators', () => {
    expect(isSiteStatusDto({ uid: 'not-a-uid', host: 'x' })).toBe(false)
    expect(isSiteStatusDto({ state: 'exploded' })).toBe(false)
    expect(isGlobalStatusDto({ services: 'nope' })).toBe(false)
  })
})
