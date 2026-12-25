import { beforeEach, describe, expect, it } from 'bun:test'
import * as fsp from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import {
  applyControlRequest,
  claimControlRequestExecution,
  completeControlRequestExecution,
  daemonStatePath,
  listControlRequests,
  readControlRequest,
  readDaemonState,
  readControlResult,
  readEphemeralClaims,
  removeEphemeralClaims,
  recoverControlRequestsForOtherDaemonInstances,
  throwIfControlRequestRejected,
  waitForControlResult,
  writeControlRequest,
  writeDaemonState,
  writeEphemeralClaims,
} from '../src/daemon-control'
import { normalizeManagedServiceInput, type NormalizedManagedServiceInput } from '../src/managed-site'
import type { ServiceView } from '../src/service-selector'

let tmpDir: string

const ephemeralDefinition: NormalizedManagedServiceInput = {
  cwd: '/work/preview',
  command: ['bun', 'dev'],
  idleTimeoutMs: 30_000,
  listen: { protocol: 'https', address: '127.0.0.1', port: 'auto' },
}

beforeEach(async () => {
  tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'rpx-control-test-'))
})

describe('daemon state', () => {
  it('round-trips daemon version and local build ID while accepting legacy state without either', async () => {
    const current = await writeDaemonState({
      rpxDir: tmpDir,
      instanceId: 'current',
      pid: process.pid,
      onDemand: true,
      version: '0.11.54',
      buildId: '846995832fce',
    })
    expect(current.version).toBe('0.11.54')
    expect(current.buildId).toBe('846995832fce')
    expect((await readDaemonState(tmpDir))?.version).toBe('0.11.54')
    expect((await readDaemonState(tmpDir))?.buildId).toBe('846995832fce')

    await fsp.writeFile(daemonStatePath(tmpDir), JSON.stringify({
      instanceId: 'legacy',
      pid: process.pid,
      onDemand: true,
      createdAt: '2026-09-21T00:00:00.000Z',
    }))
    const legacy = await readDaemonState(tmpDir)
    expect(legacy).toMatchObject({ instanceId: 'legacy' })
    expect(legacy?.version).toBeUndefined()
    expect(legacy?.buildId).toBeUndefined()

    await fsp.writeFile(daemonStatePath(tmpDir), JSON.stringify({
      instanceId: 'invalid-version',
      pid: process.pid,
      version: 23,
      onDemand: true,
      createdAt: '2026-09-21T00:00:00.000Z',
    }))
    const invalidVersion = await readDaemonState(tmpDir)
    expect(invalidVersion).toMatchObject({ instanceId: 'invalid-version' })
    expect(invalidVersion?.version).toBeUndefined()

    await fsp.writeFile(daemonStatePath(tmpDir), JSON.stringify({
      instanceId: 'invalid-build',
      pid: process.pid,
      version: '0.11.54',
      buildId: 'not-a-build-id',
      onDemand: true,
      createdAt: '2026-09-21T00:00:00.000Z',
    }))
    expect((await readDaemonState(tmpDir))?.buildId).toBeUndefined()
  })
})

describe('versioned control requests', () => {
  it('round-trips a create-ephemeral request without a caller uid', async () => {
    const request = await writeControlRequest({
      controlDir: tmpDir, daemonInstanceId: 'daemon-1', action: 'create-ephemeral', definition: ephemeralDefinition, requestId: () => 'req-1',
    })

    expect(await readControlRequest('req-1', tmpDir)).toEqual({
      version: 2, requestId: 'req-1', daemonInstanceId: 'daemon-1', action: 'create-ephemeral', definition: ephemeralDefinition, createdAt: request.createdAt,
    })
  })

  it('accepts an identity-free normalizer result directly without a JSON round trip', async () => {
    const definition = await normalizeManagedServiceInput({ cwd: '/work/preview', command: ['bun', 'dev'], idleTimeoutMs: 30_000 })
    const request = await writeControlRequest({
      controlDir: tmpDir, daemonInstanceId: 'daemon-1', action: 'create-ephemeral', definition, requestId: () => 'req-normalized',
    })

    expect(await readControlRequest(request.requestId, tmpDir)).toMatchObject({
      action: 'create-ephemeral', definition: ephemeralDefinition,
    })
  })

  it('round-trips an API service type on an ephemeral control definition', async () => {
    const definition = await normalizeManagedServiceInput({
      cwd: '/work/api',
      command: ['bun', 'dev'],
      serviceType: 'api',
    })
    const request = await writeControlRequest({
      controlDir: tmpDir,
      daemonInstanceId: 'daemon-1',
      action: 'create-ephemeral',
      definition,
      requestId: () => 'req-api-service-type',
    })

    const stored = await readControlRequest(request.requestId, tmpDir)
    expect(stored && stored.action === 'create-ephemeral' ? stored.definition : undefined).toMatchObject({
      serviceType: 'api',
    })
  })

  it.each([
    ['id', 'persistent-site'], ['cwdKey', null], ['cwdKey', 'dev'],
  ])('rejects defined %s in an otherwise identity-free normalizer result', async (key, value) => {
    const definition = await normalizeManagedServiceInput({ cwd: '/work/preview', command: ['bun', 'dev'] })
    await expect(writeControlRequest({
      controlDir: tmpDir, daemonInstanceId: 'daemon-1', action: 'create-ephemeral', definition: { ...definition, [key as string]: value }, requestId: () => 'req-normalized-identity',
    })).rejects.toThrow(/identity-free/i)
  })

  it('allows a to hostname through client validation so the daemon can gate it', async () => {
    const definition = await normalizeManagedServiceInput({ cwd: '/work/preview', command: ['bun', 'dev'] })
    const request = await writeControlRequest({
      controlDir: tmpDir, daemonInstanceId: 'daemon-1', action: 'create-ephemeral',
      definition: { ...definition, to: 'site.localhost' }, requestId: () => 'req-with-to',
    })
    expect(request).toMatchObject({ action: 'create-ephemeral', definition: { to: 'site.localhost' } })
  })

  it('allows upstreamPort and empty argv entries for an identity-free ephemeral request', async () => {
    const definition = await normalizeManagedServiceInput({
      cwd: '/work/preview', command: ['sh', '-c', 'printf %s', ''], upstreamPort: 3000,
    })
    const request = await writeControlRequest({
      controlDir: tmpDir, daemonInstanceId: 'daemon-1', action: 'create-ephemeral', definition, requestId: () => 'req-upstream-port',
    })

    expect(request).toMatchObject({
      action: 'create-ephemeral',
      definition: { upstreamPort: 3000, command: ['sh', '-c', 'printf %s', ''] },
    })
  })

  it.each(['3000', 0, 65536, Number.NaN, {}])('rejects invalid ephemeral upstreamPort %p', async (upstreamPort) => {
    await expect(writeControlRequest({
      controlDir: tmpDir, daemonInstanceId: 'daemon-1', action: 'create-ephemeral',
      definition: { ...ephemeralDefinition, upstreamPort } as never, requestId: () => 'req-invalid-upstream',
    })).rejects.toThrow(/create-ephemeral/i)
  })

  it('round-trips a strict process resource request and result', async () => {
    const resource = { rootPid: 4321, cpuPercent: 38.4, rssBytes: 4096, processCount: 3, sampledAt: 1000, sampleWindowMs: 500 }
    const request = await writeControlRequest({
      controlDir: tmpDir,
      daemonInstanceId: 'daemon-1',
      action: 'process-resources',
      target: { kind: 'service', uid: 'a'.repeat(32) },
      requestId: () => 'req-resources',
    })

    expect(await readControlRequest(request.requestId, tmpDir)).toMatchObject({
      action: 'process-resources', target: { kind: 'service', uid: 'a'.repeat(32) },
    })
    const result = await applyControlRequest({ controlDir: tmpDir, request, daemonInstanceId: 'daemon-1', resource })
    expect(result.resource).toEqual(resource)
  })

  it('rejects missing and malformed process resource results', async () => {
    const missing = await writeControlRequest({
      controlDir: tmpDir, daemonInstanceId: 'daemon-1', action: 'process-resources', target: { kind: 'daemon' }, requestId: () => 'req-resources-missing',
    })
    await expect(applyControlRequest({ controlDir: tmpDir, request: missing, daemonInstanceId: 'daemon-1' })).rejects.toThrow('invalid daemon control result')

    const malformed = await writeControlRequest({
      controlDir: tmpDir, daemonInstanceId: 'daemon-1', action: 'process-resources', target: { kind: 'daemon' }, requestId: () => 'req-resources-malformed',
    })
    await expect(applyControlRequest({
      controlDir: tmpDir,
      request: malformed,
      daemonInstanceId: 'daemon-1',
      resource: { rootPid: 1, cpuPercent: -1, rssBytes: 0, processCount: 1, sampledAt: 1, sampleWindowMs: 500 },
    })).rejects.toThrow('invalid daemon control result')
  })

  it('rejects extra top-level fields in process resource requests', async () => {
    const createdAt = new Date().toISOString()
    await fsp.writeFile(path.join(tmpDir, 'req-resources-extra.request.json'), JSON.stringify({
      version: 2,
      requestId: 'req-resources-extra',
      daemonInstanceId: 'daemon-1',
      action: 'process-resources',
      target: { kind: 'daemon' },
      pid: 42,
      createdAt,
    }))
    expect(await readControlRequest('req-resources-extra', tmpDir)).toBeNull()
  })

  it('rejects arbitrary pids in process resource targets', async () => {
    await expect(writeControlRequest({
      controlDir: tmpDir,
      daemonInstanceId: 'daemon-1',
      action: 'process-resources',
      target: { kind: 'daemon', pid: 42 },
      requestId: () => 'req-resources-pid',
    } as never)).rejects.toThrow(/invalid daemon control request/i)
  })

  it('requires uid and generation for lifecycle requests', async () => {
    await expect(writeControlRequest({
      controlDir: tmpDir, daemonInstanceId: 'daemon-1', action: 'start', requestId: () => 'req-invalid',
    } as never)).rejects.toThrow(/uid.*generation|generation.*uid/i)

    const request = await writeControlRequest({
      controlDir: tmpDir, daemonInstanceId: 'daemon-1', action: 'restart', uid: 'a'.repeat(32), generation: 3, requestId: () => 'req-restart',
    })
    expect(request).toMatchObject({ version: 2, action: 'restart', uid: 'a'.repeat(32), generation: 3 })
  })

  it('rejects persistent identity fields and an empty command from create-ephemeral requests', async () => {
    await expect(writeControlRequest({
      controlDir: tmpDir, daemonInstanceId: 'daemon-1', action: 'create-ephemeral', requestId: () => 'req-persistent',
      definition: { ...ephemeralDefinition, id: 'persistent-site' },
    })).rejects.toThrow(/identity-free/i)
    await expect(writeControlRequest({
      controlDir: tmpDir, daemonInstanceId: 'daemon-1', action: 'create-ephemeral', requestId: () => 'req-empty-command',
      definition: { ...ephemeralDefinition, command: [] },
    })).rejects.toThrow(/command/i)
    await expect(writeControlRequest({
      controlDir: tmpDir, daemonInstanceId: 'daemon-1', action: 'create-ephemeral', requestId: () => 'req-port',
      definition: { ...ephemeralDefinition, listen: { protocol: 'https', address: '127.0.0.1', port: 8443 } },
    })).rejects.toThrow(/auto dedicated listener/i)
  })

  it('returns structured rejection for a stale daemon instance', async () => {
    const request = await writeControlRequest({
      controlDir: tmpDir, daemonInstanceId: 'daemon-1', action: 'stop', uid: 'a'.repeat(32), generation: 2, requestId: () => 'req-stale',
    })

    await expect(applyControlRequest({ controlDir: tmpDir, request, daemonInstanceId: 'daemon-2' })).resolves.toMatchObject({
      version: 2, outcome: 'rejected', error: { code: 'stale-daemon-instance' },
    })
    expect(await readControlRequest(request.requestId, tmpDir)).toBeNull()
  })

  it('prioritizes daemon instance isolation over action-specific rejection', async () => {
    const request = await writeControlRequest({
      controlDir: tmpDir, daemonInstanceId: 'daemon-1', action: 'create-ephemeral', definition: ephemeralDefinition, requestId: () => 'req-stale-ephemeral',
    })

    await expect(applyControlRequest({
      controlDir: tmpDir, request, daemonInstanceId: 'daemon-2',
      reject: { code: 'ephemeral-not-implemented', message: 'not implemented' },
    })).resolves.toMatchObject({ outcome: 'rejected', error: { code: 'stale-daemon-instance' } })
  })

  it('returns structured rejection for a stale lifecycle generation', async () => {
    const request = await writeControlRequest({
      controlDir: tmpDir, daemonInstanceId: 'daemon-1', action: 'stop', uid: 'a'.repeat(32), generation: 2, requestId: () => 'req-generation',
    })

    await expect(applyControlRequest({
      controlDir: tmpDir, request, daemonInstanceId: 'daemon-1',
      reject: { code: 'stale-service-generation', message: 'control request does not match a current managed service' },
    })).resolves.toMatchObject({ outcome: 'rejected', error: { code: 'stale-service-generation' } })
  })

  it('reuses an existing result for the same request id', async () => {
    const request = await writeControlRequest({
      controlDir: tmpDir, daemonInstanceId: 'daemon-1', action: 'start', uid: 'a'.repeat(32), generation: 2, requestId: () => 'req-reuse',
    })
    const first = await applyControlRequest({ controlDir: tmpDir, request, daemonInstanceId: 'daemon-1' })
    const retry = await writeControlRequest({
      controlDir: tmpDir, daemonInstanceId: 'daemon-1', action: 'start', uid: 'a'.repeat(32), generation: 2, requestId: () => 'req-reuse',
    })
    const second = await applyControlRequest({ controlDir: tmpDir, request: retry, daemonInstanceId: 'daemon-1' })

    expect(second).toEqual(first)
    expect(await readControlRequest(request.requestId, tmpDir)).toBeNull()
    expect(await readControlResult(request, tmpDir)).toEqual(first)
    expect(await waitForControlResult(request, tmpDir, { timeoutMs: 50 })).toEqual(first)
    expect(await readControlResult(request, tmpDir)).toEqual(first)
  })

  it('rejects malformed terminal results and exposes rejected results as command errors', async () => {
    const request = await writeControlRequest({
      controlDir: tmpDir, daemonInstanceId: 'daemon-1', action: 'status', requestId: () => 'req-bad-result',
    })
    await fsp.writeFile(path.join(tmpDir, 'req-bad-result.result.json'), JSON.stringify({
      version: 2, requestId: 'req-bad-result', daemonInstanceId: 'daemon-1', action: 'status', requestFingerprint: JSON.stringify({ version: 2, requestId: request.requestId, daemonInstanceId: request.daemonInstanceId, action: request.action }), outcome: 'rejected', createdAt: new Date().toISOString(), error: { code: '', message: '' },
    }))
    expect(await readControlResult(request, tmpDir)).toBeNull()

    expect(() => throwIfControlRequestRejected({
      version: 2, requestId: 'req-command-error', daemonInstanceId: 'daemon-1', action: 'status', requestFingerprint: 'test', outcome: 'rejected', createdAt: new Date().toISOString(),
      error: { code: 'stale-service-generation', message: 'control request does not match a current managed service' },
    })).toThrow(/stale-service-generation.*current managed service/i)
  })

  it('does not dispatch a request again after restart finds its durable execution marker', async () => {
    const request = await writeControlRequest({
      controlDir: tmpDir, daemonInstanceId: 'daemon-1', action: 'start', uid: 'a'.repeat(32), generation: 2, requestId: () => 'req-crash',
    })
    expect((await claimControlRequestExecution(tmpDir, request)).kind).toBe('claimed')
    const restarted = await claimControlRequestExecution(tmpDir, request)
    expect(restarted).toMatchObject({ kind: 'existing', execution: { request, phase: 'claimed' } })

    const result = await completeControlRequestExecution({
      controlDir: tmpDir, request, daemonInstanceId: 'daemon-1',
      reject: { code: 'control-request-recovery-required', message: 'request was claimed before the previous daemon stopped' },
    })
    expect(result).toMatchObject({ outcome: 'rejected', error: { code: 'control-request-recovery-required' } })
    expect(await claimControlRequestExecution(tmpDir, request)).toMatchObject({ kind: 'completed' })
  })

  it('quarantines malformed requests instead of surfacing them to the polling loop', async () => {
    await fsp.writeFile(path.join(tmpDir, 'req-malformed.request.json'), '{not json', { mode: 0o600 })
    await fsp.writeFile(path.join(tmpDir, 'req-filename.request.json'), JSON.stringify({
      version: 2, requestId: 'different-id', daemonInstanceId: 'daemon-1', action: 'status', createdAt: new Date().toISOString(),
    }), { mode: 0o600 })

    expect(await listControlRequests(tmpDir)).toEqual([])
    expect(await fsp.stat(path.join(tmpDir, 'req-malformed.request.malformed.json'))).toMatchObject({ isFile: expect.any(Function) })
    expect(await fsp.stat(path.join(tmpDir, 'req-filename.request.malformed.json'))).toMatchObject({ isFile: expect.any(Function) })
  })

  it('quarantines control symlinks and non-regular entries without following them', async () => {
    const outside = path.join(tmpDir, 'outside.json')
    await fsp.writeFile(outside, JSON.stringify({ version: 2, requestId: 'outside', daemonInstanceId: 'daemon-1', action: 'status', createdAt: new Date().toISOString() }))
    await fsp.symlink(outside, path.join(tmpDir, 'req-link.request.json'))
    await fsp.mkdir(path.join(tmpDir, 'req-directory.request.json'))

    expect(await listControlRequests(tmpDir)).toEqual([])
    expect(await fsp.readFile(outside, 'utf8')).toContain('outside')
    expect(await fsp.lstat(path.join(tmpDir, 'req-link.request.malformed.json'))).toMatchObject({ isSymbolicLink: expect.any(Function) })
    expect((await fsp.lstat(path.join(tmpDir, 'req-directory.request.malformed.json'))).isDirectory()).toBe(true)
  })

  it('terminates old-instance requests and orphaned execution markers during startup recovery', async () => {
    await writeControlRequest({ controlDir: tmpDir, daemonInstanceId: 'old', action: 'status', requestId: () => 'req-old' })
    await writeControlRequest({ controlDir: tmpDir, daemonInstanceId: 'current', action: 'status', requestId: () => 'req-current' })
    const orphaned = await writeControlRequest({
      controlDir: tmpDir, daemonInstanceId: 'old', action: 'start', uid: 'a'.repeat(32), generation: 2, requestId: () => 'req-orphaned',
    })
    expect((await claimControlRequestExecution(tmpDir, orphaned)).kind).toBe('claimed')
    await fsp.unlink(path.join(tmpDir, 'req-orphaned.request.json'))

    await recoverControlRequestsForOtherDaemonInstances(tmpDir, 'current')

    expect((await listControlRequests(tmpDir)).map(request => request.requestId)).toEqual(['req-current'])
    expect(await readControlResult(orphaned, tmpDir)).toMatchObject({
      outcome: 'rejected', error: { code: 'control-request-recovery-required' },
    })
    expect(await fsp.stat(path.join(tmpDir, 'req-orphaned.execution.json')).catch(() => null)).toBeNull()
  })

  it('rejects a reused request id when its terminal result belongs to a different request', async () => {
    const first = await writeControlRequest({
      controlDir: tmpDir, daemonInstanceId: 'daemon-1', action: 'start', uid: 'a'.repeat(32), generation: 2, requestId: () => 'req-collision',
    })
    await applyControlRequest({ controlDir: tmpDir, request: first, daemonInstanceId: 'daemon-1' })

    await expect(writeControlRequest({
      controlDir: tmpDir, daemonInstanceId: 'daemon-1', action: 'start', uid: 'a'.repeat(32), generation: 3, requestId: () => 'req-collision',
    })).rejects.toThrow(/collision|different request/i)
  })

  it('does not read a terminal result through a symlink or accept malformed applied payloads', async () => {
    const request = await writeControlRequest({
      controlDir: tmpDir, daemonInstanceId: 'daemon-1', action: 'status', requestId: () => 'req-result-link',
    })
    const outside = path.join(tmpDir, 'outside-result.json')
    await fsp.writeFile(outside, JSON.stringify({ version: 2, requestId: request.requestId, daemonInstanceId: 'daemon-1', action: 'status', requestFingerprint: JSON.stringify({ version: 2, requestId: request.requestId, daemonInstanceId: request.daemonInstanceId, action: request.action }), outcome: 'applied', createdAt: new Date().toISOString() }))
    await fsp.symlink(outside, path.join(tmpDir, 'req-result-link.result.json'))
    expect(await readControlResult(request, tmpDir)).toBeNull()

    await expect(completeControlRequestExecution({
      controlDir: tmpDir, request, daemonInstanceId: 'daemon-1',
      result: { version: 2, requestId: request.requestId, daemonInstanceId: 'daemon-1', action: 'status', requestFingerprint: JSON.stringify({ version: 2, requestId: request.requestId, daemonInstanceId: request.daemonInstanceId, action: request.action }), outcome: 'applied', createdAt: new Date().toISOString(), status: { sites: [] } } as never,
    })).rejects.toThrow(/invalid daemon control result/i)
  })

  it('rejects incomplete status snapshots and action-incompatible result payloads', async () => {
    const statusRequest = await writeControlRequest({
      controlDir: tmpDir, daemonInstanceId: 'daemon-1', action: 'status', requestId: () => 'req-status-result',
    })
    const lifecycleRequest = await writeControlRequest({
      controlDir: tmpDir, daemonInstanceId: 'daemon-1', action: 'start', uid: 'a'.repeat(32), generation: 1, requestId: () => 'req-lifecycle-result',
    })
    const ephemeralRequest = await writeControlRequest({
      controlDir: tmpDir, daemonInstanceId: 'daemon-1', action: 'create-ephemeral', definition: ephemeralDefinition, requestId: () => 'req-ephemeral-result',
    })

    const resultFor = (request: typeof statusRequest, fields: Record<string, unknown>) => ({
      version: 2 as const, requestId: request.requestId, daemonInstanceId: request.daemonInstanceId, action: request.action,
      requestFingerprint: JSON.stringify({ version: 2, requestId: request.requestId, daemonInstanceId: request.daemonInstanceId, action: request.action }),
      outcome: 'applied' as const, createdAt: new Date().toISOString(), ...fields,
    })
    const validStatus = {
      sites: [{ id: 'site', host: 'site.localhost', dir: '/work/site', source: 'config', status: 'ready', pid: 42, ports: { PORT: 3000 }, uptimeMs: 1, idleMs: 0, activeConnections: 0 }],
      listeners: [{ id: 'listener', target: { protocol: 'https', address: '127.0.0.1', port: 'auto', resolvedAddress: '127.0.0.1', resolvedPort: 8443 } }],
      services: [{ uid: 'b'.repeat(32), kind: 'managed', persistence: 'ephemeral', cwd: '/work/site', command: ['bun', 'dev'], generation: 1, createdAt: '2026-01-01T00:00:00.000Z', state: 'running', listen: { protocol: 'https', address: '127.0.0.1', port: 'auto' } }],
      sharedPorts: [80, 443],
    }

    await expect(completeControlRequestExecution({
      controlDir: tmpDir, request: statusRequest, daemonInstanceId: 'daemon-1',
      result: resultFor(statusRequest, { status: { ...validStatus, sites: [{ ...validStatus.sites[0], ports: { PORT: '3000' } }] } }) as never,
    })).rejects.toThrow(/invalid daemon control result/i)
    await expect(completeControlRequestExecution({
      controlDir: tmpDir, request: statusRequest, daemonInstanceId: 'daemon-1',
      result: resultFor(statusRequest, { service: validStatus.services[0] }) as never,
    })).rejects.toThrow(/invalid daemon control result/i)
    await expect(completeControlRequestExecution({
      controlDir: tmpDir, request: lifecycleRequest, daemonInstanceId: 'daemon-1',
      result: resultFor(lifecycleRequest, { status: validStatus }) as never,
    })).rejects.toThrow(/invalid daemon control result/i)
    await expect(completeControlRequestExecution({
      controlDir: tmpDir, request: ephemeralRequest, daemonInstanceId: 'daemon-1',
      result: resultFor(ephemeralRequest, {}) as never,
    })).rejects.toThrow(/invalid daemon control result/i)
    await expect(completeControlRequestExecution({
      controlDir: tmpDir, request: statusRequest, daemonInstanceId: 'daemon-1',
      result: { ...resultFor(statusRequest, { status: validStatus }), outcome: 'rejected', error: { code: 'nope', message: 'nope' } } as never,
    })).rejects.toThrow(/invalid daemon control result/i)
  })

  const serviceView: ServiceView = {
    uid: 'b'.repeat(32), kind: 'managed', persistence: 'ephemeral', generation: 1,
    createdAt: '2026-01-01T00:00:00.000Z', ...ephemeralDefinition,
  }
  const invalidServiceFields: Array<[string, Record<string, unknown>]> = [
    ['from scalar', { from: 42 }],
    ['from item', { from: [false] }],
    ['from url', { from: [{ url: 42 }] }],
    ['from weight', { from: [{ url: 'localhost:3000', weight: '2' }] }],
    ['from unknown field', { from: [{ url: 'localhost:3000', unknown: true }] }],
    ['path', { path: 42 }],
    ['cleanUrls', { cleanUrls: 'yes' }],
    ['changeOrigin', { changeOrigin: 'yes' }],
    ['pathRewrites array', { pathRewrites: {} }],
    ['pathRewrites item', { pathRewrites: [null] }],
    ['pathRewrites from', { pathRewrites: [{ from: 42, to: 'localhost:3000' }] }],
    ['pathRewrites to', { pathRewrites: [{ from: '/api', to: false }] }],
    ['pathRewrites stripPrefix', { pathRewrites: [{ from: '/api', to: 'localhost:3000', stripPrefix: 'yes' }] }],
    ['pathRewrites unknown field', { pathRewrites: [{ from: '/api', to: 'localhost:3000', unknown: true }] }],
    ['routes array', { routes: {} }],
    ['routes item', { routes: [null] }],
    ['routes path', { routes: [{ path: 42, portEnv: 'PORT' }] }],
    ['routes portEnv', { routes: [{ portEnv: 42 }] }],
    ['routes defaultPort', { routes: [{ portEnv: 'PORT', defaultPort: '3000' }] }],
    ['routes stripPrefix', { routes: [{ portEnv: 'PORT', stripPrefix: 'yes' }] }],
    ['routes readyGate', { routes: [{ portEnv: 'PORT', readyGate: 'yes' }] }],
    ['routes unknown field', { routes: [{ portEnv: 'PORT', unknown: true }] }],
    ['static scalar', { static: true }],
    ['static dir', { static: { dir: 42 } }],
    ['static spa', { static: { dir: '/work/public', spa: 'yes' } }],
    ['static pathRewriteStyle', { static: { dir: '/work/public', pathRewriteStyle: 'other' } }],
    ['static maxAge', { static: { dir: '/work/public', maxAge: '60' } }],
    ['static unknown field', { static: { dir: '/work/public', unknown: true } }],
    ['auth scalar', { auth: true }],
    ...['realm', 'username', 'password', 'htpasswdFile'].map(key => [`auth ${key}`, { auth: { [key]: 42 } }] as [string, Record<string, unknown>]),
    ['auth users array', { auth: { users: {} } }],
    ['auth users item', { auth: { users: [null] } }],
    ['auth users username', { auth: { users: [{ username: 42, password: 'secret' }] } }],
    ['auth users password', { auth: { users: [{ username: 'user', password: 42 }] } }],
    ['auth users unknown field', { auth: { users: [{ username: 'user', password: 'secret', unknown: true }] } }],
    ['auth unknown field', { auth: { unknown: true } }],
    ['imgx scalar', { imgx: 42 }],
    ...['quality', 'maxWidth', 'maxHeight', 'maxInputBytes', 'cacheMaxBytes', 'cacheMaxEntries'].map(key => [`imgx ${key}`, { imgx: { [key]: '1' } }] as [string, Record<string, unknown>]),
    ['imgx cache', { imgx: { cache: 'yes' } }],
    ['imgx unknown field', { imgx: { unknown: true } }],
    ['loadBalancer scalar', { loadBalancer: true }],
    ['loadBalancer strategy', { loadBalancer: { strategy: 'random' } }],
    ['loadBalancer unknown field', { loadBalancer: { unknown: true } }],
    ['healthCheck scalar', { loadBalancer: { healthCheck: false } }],
    ['healthCheck enabled', { loadBalancer: { healthCheck: { enabled: 'yes' } } }],
    ['healthCheck path', { loadBalancer: { healthCheck: { path: 42 } } }],
    ...['interval', 'timeout', 'healthyThreshold', 'unhealthyThreshold'].map(key => [`healthCheck ${key}`, { loadBalancer: { healthCheck: { [key]: '1' } } }] as [string, Record<string, unknown>]),
    ['healthCheck unknown field', { loadBalancer: { healthCheck: { unknown: true } } }],
    ['listen scalar', { listen: true }],
    ['listen protocol', { listen: { protocol: 'ftp' } }],
    ['listen address', { listen: { address: 42 } }],
    ['listen port', { listen: { port: '8443' } }],
    ['listen resolvedAddress', { listen: { resolvedAddress: false } }],
    ['listen resolvedPort', { listen: { resolvedPort: '8443' } }],
    ['listen unknown field', { listen: { unknown: true } }],
    ['listenPortStart scalar', { listenPortStart: '8200' }],
    ['listenPortStart range low', { listenPortStart: 1023 }],
    ['listenPortStart range high', { listenPortStart: 65_536 }],
  ]

  it.each(invalidServiceFields)('rejects invalid service %s in status and creation results', async (_name, fields) => {
    const service = { ...serviceView, ...fields } as ServiceView
    const statusRequest = await writeControlRequest({ controlDir: tmpDir, daemonInstanceId: 'daemon-1', action: 'status', requestId: () => 'req-service-status' })
    const createRequest = await writeControlRequest({ controlDir: tmpDir, daemonInstanceId: 'daemon-1', action: 'create-ephemeral', definition: ephemeralDefinition, requestId: () => 'req-service-create' })
    await expect(completeControlRequestExecution({
      controlDir: tmpDir, request: statusRequest, daemonInstanceId: 'daemon-1', status: { sites: [], listeners: [], services: [service] },
    })).rejects.toThrow(/invalid daemon control result/i)
    await expect(completeControlRequestExecution({
      controlDir: tmpDir, request: createRequest, daemonInstanceId: 'daemon-1', service,
    })).rejects.toThrow(/invalid daemon control result/i)
  })

  it('round-trips valid service option variants in status and creation results', async () => {
    const variants: Array<Partial<ServiceView>> = [
      { from: 'localhost:3000', static: '/work/public', imgx: true, auth: {}, loadBalancer: {}, listen: false },
      { from: [], pathRewrites: [], routes: [], imgx: false, static: { dir: '/work/public', pathRewriteStyle: 'directory' }, auth: { users: [] }, loadBalancer: { strategy: 'round-robin', healthCheck: {} }, listen: {} },
      { imgx: {}, loadBalancer: { strategy: 'least-connections' }, listen: { protocol: 'http', address: 'auto', port: 'upstream' } },
      { listenPortStart: 8200 },
      // An older daemon may leak the runtime pin in status; new CLIs must accept it.
      { pinnedUpstreamPort: 8000 },
      {
        from: ['localhost:3000', { url: 'localhost:3001', weight: 2 }], path: '/api', cleanUrls: false, changeOrigin: true,
        pathRewrites: [{ from: '/api', to: 'localhost:3000', stripPrefix: false }],
        routes: [{ path: '/api', portEnv: 'PORT', defaultPort: 3000, stripPrefix: true, readyGate: false }],
        static: { dir: '/work/public', spa: true, pathRewriteStyle: 'flat', maxAge: 0 },
        auth: { realm: '', username: 'user', password: '', users: [{ username: 'other', password: '' }], htpasswdFile: '/work/.htpasswd' },
        imgx: { quality: 80, maxWidth: 8192, maxHeight: 8192, maxInputBytes: 1024, cache: false, cacheMaxBytes: 0, cacheMaxEntries: 0 },
        loadBalancer: { strategy: 'weighted-round-robin', healthCheck: { enabled: false, path: '/', interval: 1000, timeout: 100, healthyThreshold: 2, unhealthyThreshold: 3 } },
        listen: { protocol: 'https', address: '127.0.0.1', port: 8443, resolvedAddress: '127.0.0.1', resolvedPort: 8443 },
      },
    ]
    for (const [index, fields] of variants.entries()) {
      const service: ServiceView = { ...serviceView, ...fields }
      const statusRequest = await writeControlRequest({ controlDir: tmpDir, daemonInstanceId: 'daemon-1', action: 'status', requestId: () => `req-valid-status-${index}` })
      const createRequest = await writeControlRequest({ controlDir: tmpDir, daemonInstanceId: 'daemon-1', action: 'create-ephemeral', definition: ephemeralDefinition, requestId: () => `req-valid-create-${index}` })
      await completeControlRequestExecution({ controlDir: tmpDir, request: statusRequest, daemonInstanceId: 'daemon-1', status: { sites: [], listeners: [], services: [service] } })
      await completeControlRequestExecution({ controlDir: tmpDir, request: createRequest, daemonInstanceId: 'daemon-1', service })
      expect(await readControlResult(statusRequest, tmpDir)).toMatchObject({ outcome: 'applied', status: { services: [service] } })
      expect(await readControlResult(createRequest, tmpDir)).toMatchObject({ outcome: 'applied', service })
    }
  })

  it('rejects unknown and malformed create-ephemeral definition fields', async () => {
    const invalidDefinitions = [
      { ...ephemeralDefinition, futureField: true },
      { ...ephemeralDefinition, routes: [{ portEnv: 'PORT', extra: true }] },
      { ...ephemeralDefinition, routes: [{ portEnv: '', defaultPort: 3000 }] },
      { ...ephemeralDefinition, routes: [{ portEnv: 'PORT', defaultPort: 65_536 }] },
      { ...ephemeralDefinition, routes: [{ portEnv: 'PORT', stripPrefix: 'yes' }] },
      { ...ephemeralDefinition, listen: { protocol: 'https', address: '127.0.0.1', port: 'auto', resolvedPort: 8443 } },
    ]
    for (const [index, definition] of invalidDefinitions.entries()) {
      await expect(writeControlRequest({
        controlDir: tmpDir, daemonInstanceId: 'daemon-1', action: 'create-ephemeral', definition: definition as never, requestId: () => `req-strict-definition-${index}`,
      })).rejects.toThrow(/create-ephemeral/i)
    }
  })

  it('accepts concurrent identical request ids and payloads without publishing partial JSON', async () => {
    const options = {
      controlDir: tmpDir, daemonInstanceId: 'daemon-1', action: 'create-ephemeral' as const, requestId: () => 'req-concurrent-same',
      definition: { ...ephemeralDefinition, env: { PAYLOAD: 'x'.repeat(4 * 1024 * 1024) } },
    }
    const requests = await Promise.all([writeControlRequest(options), writeControlRequest(options)])
    expect(requests).toHaveLength(2)
    expect(await readControlRequest('req-concurrent-same', tmpDir)).toMatchObject({ action: 'create-ephemeral', definition: options.definition })
    expect(await fsp.readdir(tmpDir)).toEqual(['req-concurrent-same.request.json'])
    expect((await fsp.stat(path.join(tmpDir, 'req-concurrent-same.request.json'))).mode & 0o777).toBe(0o600)
  })

  it('reuses a pending request with identical payload despite a different creation timestamp', async () => {
    const options = { controlDir: tmpDir, daemonInstanceId: 'daemon-1', action: 'status' as const, requestId: () => 'req-pending-retry' }
    const request = await writeControlRequest(options)
    await fsp.writeFile(path.join(tmpDir, 'req-pending-retry.request.json'), JSON.stringify({ ...request, createdAt: '2020-01-01T00:00:00.000Z' }))
    await expect(writeControlRequest(options)).resolves.toMatchObject({ action: 'status', requestId: 'req-pending-retry' })
    expect(await readControlRequest('req-pending-retry', tmpDir)).toMatchObject({ createdAt: '2020-01-01T00:00:00.000Z' })
  })

  it('atomically claims a request id so concurrent different payloads cannot overwrite each other', async () => {
    const shared = { controlDir: tmpDir, daemonInstanceId: 'daemon-1', requestId: () => 'req-atomic-collision' }
    const attempts = await Promise.allSettled([
      writeControlRequest({ ...shared, action: 'status' }),
      writeControlRequest({ ...shared, action: 'start', uid: 'a'.repeat(32), generation: 1 }),
    ])

    expect(attempts.filter(attempt => attempt.status === 'fulfilled')).toHaveLength(1)
    expect(attempts.filter(attempt => attempt.status === 'rejected')).toHaveLength(1)
    expect(await readControlRequest('req-atomic-collision', tmpDir)).toMatchObject({ requestId: 'req-atomic-collision' })
  })

  it('requires a complete ephemeral definition with an auto dedicated listener', async () => {
    const invalidDefinitions = [
      { ...ephemeralDefinition, cwd: '' },
      { ...ephemeralDefinition, command: ['', 'arg'] },
      { ...ephemeralDefinition, cwdKey: null },
      { ...ephemeralDefinition, listen: false },
      { ...ephemeralDefinition, listen: { protocol: 'ftp', address: '127.0.0.1', port: 'auto' } },
      { ...ephemeralDefinition, listen: { protocol: 'https', address: '', port: 'auto' } },
      { ...ephemeralDefinition, listen: { protocol: 'https', address: '127.0.0.1', port: 'upstream' } },
      { ...ephemeralDefinition, env: { KEY: 1 } },
      { ...ephemeralDefinition, idleTimeoutMs: Number.NaN },
    ]
    for (const [index, definition] of invalidDefinitions.entries()) {
      await expect(writeControlRequest({
        controlDir: tmpDir, daemonInstanceId: 'daemon-1', action: 'create-ephemeral', definition: definition as never, requestId: () => `req-definition-${index}`,
      })).rejects.toThrow(/create-ephemeral/i)
    }
  })
})

describe('ephemeral listener claims', () => {
  it('persists only listener claims for the current daemon instance', async () => {
    const now = new Date().toISOString()
    await writeEphemeralClaims(tmpDir, {
      version: 1, daemonInstanceId: 'daemon-1', updatedAt: now,
      claims: [{ uid: 'a'.repeat(32), protocol: 'https', address: '127.0.0.1', port: 8443 }],
    })

    expect(await readEphemeralClaims(tmpDir, 'daemon-2')).toBeNull()
    expect(await readEphemeralClaims(tmpDir, 'daemon-1')).toEqual({
      version: 1, daemonInstanceId: 'daemon-1', updatedAt: now,
      claims: [{ uid: 'a'.repeat(32), protocol: 'https', address: '127.0.0.1', port: 8443 }],
    })
  })

  it('writes claim snapshots atomically with owner-only permissions', async () => {
    await writeEphemeralClaims(tmpDir, {
      version: 1, daemonInstanceId: 'daemon-1', updatedAt: new Date().toISOString(),
      claims: [{ uid: 'b'.repeat(32), protocol: 'http', address: '127.0.0.1', port: 8080 }],
    })

    const stat = await fsp.stat(path.join(tmpDir, 'ephemeral.claims.json'))
    expect(stat.mode & 0o777).toBe(0o600)
    expect((await fsp.readdir(tmpDir)).some(name => name.endsWith('.tmp'))).toBe(false)
  })

  it('only removes claims owned by the current daemon instance', async () => {
    const snapshot = {
      version: 1 as const, daemonInstanceId: 'daemon-1', updatedAt: new Date().toISOString(),
      claims: [{ uid: 'c'.repeat(32), protocol: 'https' as const, address: '127.0.0.1', port: 9443 }],
    }
    await writeEphemeralClaims(tmpDir, snapshot)

    await removeEphemeralClaims(tmpDir, 'daemon-2')
    expect(await readEphemeralClaims(tmpDir, 'daemon-1')).toEqual(snapshot)

    await removeEphemeralClaims(tmpDir, 'daemon-1')
    expect(await readEphemeralClaims(tmpDir, 'daemon-1')).toBeNull()
  })

  it('does not delete a newer claim snapshot while cleaning up an older instance', async () => {
    await writeEphemeralClaims(tmpDir, {
      version: 1, daemonInstanceId: 'daemon-old', updatedAt: new Date().toISOString(),
      claims: [{ uid: 'd'.repeat(32), protocol: 'https', address: '127.0.0.1', port: 9555 }],
    })
    const cleanup = removeEphemeralClaims(tmpDir, 'daemon-old')
    const tombstone = await new Promise<string>((resolve, reject) => {
      const deadline = Date.now() + 200
      const poll = async () => {
        const name = (await fsp.readdir(tmpDir)).find(item => item.includes('.ephemeral.claims.tombstone.'))
        if (name) return resolve(name)
        if (Date.now() >= deadline) return reject(new Error('claim cleanup did not claim snapshot'))
        setTimeout(() => { void poll() }, 1)
      }
      void poll()
    })
    expect(tombstone).toContain('daemon-old')
    const newer = {
      version: 1 as const, daemonInstanceId: 'daemon-new', updatedAt: new Date().toISOString(),
      claims: [{ uid: 'e'.repeat(32), protocol: 'https' as const, address: '127.0.0.1', port: 9666 }],
    }
    await writeEphemeralClaims(tmpDir, newer)
    await cleanup
    expect(await readEphemeralClaims(tmpDir, 'daemon-new')).toEqual(newer)
  })
})
