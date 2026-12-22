import { afterEach, describe, expect, it } from 'bun:test'
import * as fsp from 'node:fs/promises'
import * as os from 'node:os'
import { join } from 'node:path'
import { createProcessResourceCoordinator, sampleProcessTreeResources } from '../src/process-resources'

const roots: string[] = []
afterEach(async () => { await Promise.all(roots.splice(0).map(root => fsp.rm(root, { recursive: true, force: true }).catch(() => {}))) })

function statLine(pid: number, userTicks: number, systemTicks: number, startTicks = 100): string {
  return `${pid} (proc) S 0 0 0 0 0 0 0 0 0 0 ${userTicks} ${systemTicks} 0 0 0 0 0 0 ${startTicks} 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0\n`
}
async function fakeProc(): Promise<string> {
  const root = await fsp.mkdtemp(join(os.tmpdir(), 'rpx-process-resources-edge-'))
  roots.push(root)
  await fsp.mkdir(join(root, '10', 'task', '10'), { recursive: true })
  await fsp.writeFile(join(root, '10', 'task', '10', 'children'), '')
  await fsp.writeFile(join(root, '10', 'stat'), statLine(10, 0, 0))
  await fsp.writeFile(join(root, '10', 'statm'), '1000 1 0 0 0 0 0\n')
  return root
}
function options(root: string, extra: Record<string, unknown> = {}) {
  const times = [1000, 1500]
  return {
    procRoot: root, platform: 'linux' as const, clockTicksPerSecond: 100, pageSizeBytes: 4096,
    sampleWindowMs: 500, now: () => 1500, monotonicNow: () => times.shift() ?? 1500, delay: async () => {}, ...extra,
  }
}

describe('fork edge cases: process resource parsing and sampling errors', () => {
  it('rejects invalid stat, cpu counter and statm records', async () => {
    const root = await fakeProc()
    await fsp.writeFile(join(root, '10', 'stat'), 'no closing paren\n')
    await expect(sampleProcessTreeResources(10, options(root))).rejects.toThrow(/invalid \/proc stat/)
    await fsp.writeFile(join(root, '10', 'stat'), statLine(10, Number.NaN, 0))
    await expect(sampleProcessTreeResources(10, options(root))).rejects.toThrow(/invalid \/proc cpu/)
    await fsp.writeFile(join(root, '10', 'stat'), statLine(10, 0, 0))
    await fsp.writeFile(join(root, '10', 'statm'), '1000 nope 0 0 0 0 0\n')
    await expect(sampleProcessTreeResources(10, options(root))).rejects.toThrow(/invalid \/proc statm/)
  })

  it('rethrows non-transient read failures from proc', async () => {
    const root = await fakeProc()
    await fsp.rm(join(root, '10', 'stat'))
    await fsp.mkdir(join(root, '10', 'stat'))
    await expect(sampleProcessTreeResources(10, options(root))).rejects.toMatchObject({ code: 'EISDIR' })
  })

  it('rejects invalid root pids and non-advancing sample windows', async () => {
    await expect(sampleProcessTreeResources(0, { platform: 'linux', procRoot: '/proc' })).rejects.toMatchObject({ code: 'target-unavailable' })
    const root = await fakeProc()
    await expect(sampleProcessTreeResources(10, options(root, { monotonicNow: () => 1000 }))).rejects.toThrow(/did not advance/)
  })

  it('uses the default delay and rejects non-finite computed DTOs', async () => {
    const root = await fakeProc()
    const { delay: _delay, ...withoutDelay } = options(root, { sampleWindowMs: 1 })
    const result = await sampleProcessTreeResources(10, { ...withoutDelay, monotonicNow: (() => { const times = [1000, 1100]; return () => times.shift() ?? 1100 })() })
    expect(result.rootPid).toBe(10)
    await expect(sampleProcessTreeResources(10, options(root, { clockTicksPerSecond: 0 }))).rejects.toThrow(/invalid process resource sample/)
  })
})

describe('fork edge cases: resource coordinator cache eviction', () => {
  it('evicts expired entries for other keys before caching a new sample', async () => {
    let now = 1000
    const coordinator = createProcessResourceCoordinator({
      now: () => now,
      ttlMs: 100,
      sample: async rootPid => ({ rootPid, cpuPercent: 1, rssBytes: 4096, processCount: 1, sampledAt: now, sampleWindowMs: 500 }),
    })
    await coordinator.get('a', 1)
    const cachedA = await coordinator.get('a', 1)
    expect(cachedA.sampledAt).toBe(1000)
    now = 1100
    await coordinator.get('b', 2)
    now = 1200
    const resampled = await coordinator.get('a', 1)
    expect(resampled.sampledAt).toBe(1200)
  })
})
