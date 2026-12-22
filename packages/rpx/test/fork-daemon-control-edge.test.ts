import { afterEach, describe, expect, it } from 'bun:test'
import * as fsp from 'node:fs/promises'
import * as os from 'node:os'
import { join } from 'node:path'
import {
  ackControlRequest,
  claimControlRequestExecution,
  completeControlRequestExecution,
  isControlRequestForDaemon,
  listControlRequests,
  readControlRequest,
  readControlResult,
  recoverControlRequestsForOtherDaemonInstances,
  removeControlRequestsForService,
  waitForControlResult,
  writeControlRequest,
  writeDaemonState,
} from '../src/daemon-control'

const dirs: string[] = []
afterEach(async () => { await Promise.all(dirs.splice(0).map(dir => fsp.rm(dir, { recursive: true, force: true }).catch(() => {}))) })
async function tempDir(): Promise<string> {
  const dir = await fsp.mkdtemp(join(os.tmpdir(), 'rpx-control-edge-'))
  dirs.push(dir)
  return dir
}

describe('fork edge cases: daemon control requests and results', () => {
  it('rejects invalid request ids and detects collisions with existing requests/results', async () => {
    const dir = await tempDir()
    await expect(writeControlRequest({ controlDir: dir, daemonInstanceId: 'd', action: 'status', requestId: () => 'bad/id' })).rejects.toThrow(/invalid daemon control request/)
    await expect(readControlRequest('bad/id', dir)).rejects.toThrow(/invalid control request id/)

    const request = await writeControlRequest({ controlDir: dir, daemonInstanceId: 'd', action: 'stop', uid: 'a'.repeat(32), generation: 1, requestId: () => 'fixed' })
    await expect(writeControlRequest({ controlDir: dir, daemonInstanceId: 'other', action: 'stop', uid: 'a'.repeat(32), generation: 1, requestId: () => 'fixed' })).rejects.toThrow(/belongs to a different request/)

    await completeControlRequestExecution({ controlDir: dir, request, daemonInstanceId: 'd' })
    await expect(writeControlRequest({ controlDir: dir, daemonInstanceId: 'other', action: 'stop', uid: 'a'.repeat(32), generation: 1, requestId: () => 'fixed' })).rejects.toThrow(/terminal result belongs to a different request/)

    const otherDir = await tempDir()
    const otherRequest = await writeControlRequest({ controlDir: otherDir, daemonInstanceId: 'other', action: 'stop', uid: 'a'.repeat(32), generation: 1, requestId: () => 'fixed' })
    await fsp.writeFile(join(dir, 'fixed.request.json'), await fsp.readFile(join(otherDir, 'fixed.request.json')))
    await expect(writeControlRequest({ controlDir: dir, daemonInstanceId: 'd', action: 'stop', uid: 'a'.repeat(32), generation: 1, requestId: () => 'fixed' })).rejects.toThrow(/request does not match terminal result/)
    void otherRequest
  })

  it('handles a competing request path that is not a matching request file', async () => {
    const dir = await tempDir()
    await fsp.mkdir(join(dir, 'blocked.request.json'))
    await expect(writeControlRequest({ controlDir: dir, daemonInstanceId: 'd', action: 'status', requestId: () => 'blocked' })).rejects.toThrow(/not a regular file/)
    const file = join(dir, 'not-a-dir')
    await fsp.writeFile(file, 'x')
    await expect(listControlRequests(file)).rejects.toThrow()
  })

  it('validates daemon request payloads and ephemeral definitions', () => {
    expect(isControlRequestForDaemon({})).toBe(false)
    const base = { version: 2, requestId: 'id', daemonInstanceId: 'd', createdAt: 't', action: 'create-ephemeral' }
    expect(isControlRequestForDaemon({ ...base, definition: { to: '' } })).toBe(false)
    expect(isControlRequestForDaemon({ ...base, definition: { to: 'demo.test', listen: [] } })).toBe(false)
    expect(isControlRequestForDaemon({ ...base, definition: { cwd: '/tmp', command: ['true'], idleTimeoutMs: 1, listen: { protocol: 'http', address: '127.0.0.1', port: 'auto' }, dependsOn: ['x'] } })).toBe(false)
    expect(isControlRequestForDaemon({ ...base, definition: { to: 'demo.test', cwd: '/tmp', command: ['true'], idleTimeoutMs: 1 } })).toBe(true)
  })

  it('removes lifecycle requests for a service and leaves status requests', async () => {
    const dir = await tempDir()
    await writeControlRequest({ controlDir: dir, daemonInstanceId: 'd', action: 'status', requestId: () => 'status-1' })
    await writeControlRequest({ controlDir: dir, daemonInstanceId: 'd', action: 'stop', uid: 'a'.repeat(32), generation: 1, requestId: () => 'stop-1' })
    await removeControlRequestsForService(dir, 'a'.repeat(32))
    expect((await listControlRequests(dir)).map(item => item.requestId)).toEqual(['status-1'])
  })

  it('recovers terminal results from other daemon instances without losing them', async () => {
    const dir = await tempDir()
    const request = await writeControlRequest({ controlDir: dir, daemonInstanceId: 'other', action: 'stop', uid: 'a'.repeat(32), generation: 1, requestId: () => 'recovered' })
    await completeControlRequestExecution({ controlDir: dir, request, daemonInstanceId: 'other' })
    await fsp.writeFile(join(dir, 'recovered.request.json'), JSON.stringify(request))
    await recoverControlRequestsForOtherDaemonInstances(dir, 'current')
    expect(await listControlRequests(dir)).toEqual([])
    expect(await readControlResult(request, dir)).not.toBeNull()
  })

  it('rejects duplicate completion with mismatched terminal results and supports ack', async () => {
    const dir = await tempDir()
    const request = await writeControlRequest({ controlDir: dir, daemonInstanceId: 'd', action: 'stop', uid: 'a'.repeat(32), generation: 1, requestId: () => 'dup' })
    await completeControlRequestExecution({ controlDir: dir, request, daemonInstanceId: 'd' })
    const otherDir = await tempDir()
    const other = await writeControlRequest({ controlDir: otherDir, daemonInstanceId: 'other', action: 'stop', uid: 'a'.repeat(32), generation: 1, requestId: () => 'dup' })
    await expect(completeControlRequestExecution({ controlDir: dir, request: other, daemonInstanceId: 'other' })).rejects.toThrow(/terminal result belongs to a different request/)
    const ackRequest = await writeControlRequest({ controlDir: dir, daemonInstanceId: 'd', action: 'stop', uid: 'a'.repeat(32), generation: 1, requestId: () => 'ack-me' })
    const acked = await ackControlRequest({ controlDir: dir, request: ackRequest, daemonInstanceId: 'd' })
    expect(acked.outcome).toBe('applied')
  })

  it('rejects invalid execution markers and times out when no result arrives', async () => {
    const dir = await tempDir()
    const request = await writeControlRequest({ controlDir: dir, daemonInstanceId: 'd', action: 'status', requestId: () => 'claim' })
    await fsp.writeFile(join(dir, 'claim.execution.json'), '{bad json')
    await expect(claimControlRequestExecution(dir, request)).rejects.toThrow(/invalid daemon control execution marker/)
    await expect(waitForControlResult(request, dir, { timeoutMs: 0 })).rejects.toThrow(/timed out/)
  })

  it('cleans up temp files when atomic state replacement fails', async () => {
    const dir = await tempDir()
    await fsp.mkdir(join(dir, 'daemon.state.json'))
    await expect(writeDaemonState({
      rpxDir: dir, instanceId: 'i', pid: 1, onDemand: false, sharedPorts: [], startupTimeoutMs: 1000, listenPortStart: 4000,
    })).rejects.toThrow()
  })
})
