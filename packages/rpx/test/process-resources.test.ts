import { afterEach, describe, expect, it } from 'bun:test'
import * as fsp from 'node:fs/promises'
import * as os from 'node:os'
import { join } from 'node:path'
import {
  createProcessResourceCoordinator,
  isProcessTreeResourceDto,
  ProcessResourceError,
  sampleProcessTreeResources,
} from '../src/process-resources'

interface FakeProcess {
  command?: string
  userTicks?: number
  systemTicks?: number
  startTicks?: number
  residentPages?: number
  children?: number[]
  threadChildren?: Record<number, number[]>
}

let roots: string[] = []

afterEach(async () => {
  await Promise.all(roots.map(root => fsp.rm(root, { recursive: true, force: true })))
  roots = []
})

function statLine(pid: number, command: string, userTicks: number, systemTicks: number, startTicks = 100): string {
  return `${pid} (${command}) S 0 0 0 0 0 0 0 0 0 0 ${userTicks} ${systemTicks} 0 0 0 0 0 0 ${startTicks} 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0\n`
}

async function writeProcess(root: string, pid: number, process: FakeProcess): Promise<void> {
  const threads = { [pid]: process.children ?? [], ...(process.threadChildren ?? {}) }
  await fsp.mkdir(join(root, String(pid), 'task'), { recursive: true })
  for (const [tid, children] of Object.entries(threads)) {
    const task = join(root, String(pid), 'task', tid)
    await fsp.mkdir(task, { recursive: true })
    await fsp.writeFile(join(task, 'children'), children.join(' '))
  }
  await fsp.writeFile(join(root, String(pid), 'stat'), statLine(
    pid,
    process.command ?? `process-${pid}`,
    process.userTicks ?? 0,
    process.systemTicks ?? 0,
    process.startTicks ?? 100,
  ))
  await fsp.writeFile(join(root, String(pid), 'statm'), `1000 ${process.residentPages ?? 1} 0 0 0 0 0\n`)
}

async function fakeProc(processes: Record<number, FakeProcess>): Promise<string> {
  const root = await fsp.mkdtemp(join(os.tmpdir(), 'rpx-process-resources-'))
  roots.push(root)
  await Promise.all(Object.entries(processes).map(([pid, process]) => writeProcess(root, Number(pid), process)))
  return root
}

function options(root: string, mutate: () => Promise<void> | void = () => {}) {
  const times = [1000, 1500]
  return {
    procRoot: root,
    platform: 'linux' as const,
    clockTicksPerSecond: 100,
    pageSizeBytes: 4096,
    sampleWindowMs: 500,
    now: () => 1500,
    monotonicNow: () => times.shift() ?? 1500,
    delay: async () => { await mutate() },
  }
}

describe('sampleProcessTreeResources', () => {
  it('parses cpu ticks after a command containing spaces and parentheses', async () => {
    const root = await fakeProc({
      10: { command: 'worker (dev) server', userTicks: 40, systemTicks: 20, residentPages: 384 },
    })

    const result = await sampleProcessTreeResources(10, options(root, async () => {
      await writeProcess(root, 10, { command: 'worker (dev) server', userTicks: 90, systemTicks: 20, residentPages: 384 })
    }))

    expect(result).toEqual({
      rootPid: 10,
      cpuPercent: 100,
      rssBytes: 384 * 4096,
      processCount: 1,
      sampledAt: 1500,
      sampleWindowMs: 500,
    })
    expect(isProcessTreeResourceDto(result)).toBe(true)
  })

  it('aggregates descendants discovered through non-leader threads', async () => {
    const root = await fakeProc({
      10: { userTicks: 10, residentPages: 2, threadChildren: { 12: [11] } },
      11: { userTicks: 10, residentPages: 3 },
    })

    const result = await sampleProcessTreeResources(10, options(root, async () => {
      await writeProcess(root, 10, { userTicks: 60, residentPages: 4, threadChildren: { 12: [11] } })
      await writeProcess(root, 11, { userTicks: 110, residentPages: 6 })
    }))

    expect(result.cpuPercent).toBe(300)
    expect(result.rssBytes).toBe(10 * 4096)
    expect(result.processCount).toBe(2)
  })

  it('counts a child created during the sample window from zero cpu ticks', async () => {
    const root = await fakeProc({ 10: { userTicks: 10, children: [] } })

    const result = await sampleProcessTreeResources(10, options(root, async () => {
      await writeProcess(root, 10, { userTicks: 10, children: [11] })
      await writeProcess(root, 11, { userTicks: 25, residentPages: 2 })
    }))

    expect(result.cpuPercent).toBe(50)
    expect(result.processCount).toBe(2)
  })

  it('omits descendants that exit or become unreadable during sampling', async () => {
    const root = await fakeProc({
      10: { userTicks: 10, children: [11, 12] },
      11: { userTicks: 20 },
      12: { userTicks: 30 },
    })

    const result = await sampleProcessTreeResources(10, options(root, async () => {
      await fsp.rm(join(root, '11'), { recursive: true, force: true })
      await fsp.rm(join(root, '12', 'statm'), { force: true })
      await writeProcess(root, 10, { userTicks: 60, children: [11, 12], residentPages: 5 })
      await fsp.rm(join(root, '12', 'statm'), { force: true })
    }))

    expect(result).toMatchObject({ cpuPercent: 100, rssBytes: 5 * 4096, processCount: 1 })
  })

  it('fails when the root pid is reused by another process during sampling', async () => {
    const root = await fakeProc({ 10: { userTicks: 10, startTicks: 100 } })

    await expect(sampleProcessTreeResources(10, options(root, async () => {
      await writeProcess(root, 10, { userTicks: 2, startTicks: 200 })
    }))).rejects.toMatchObject({ code: 'target-unavailable' })
  })

  it('uses monotonic time for cpu and wall time only for sampledAt', async () => {
    const root = await fakeProc({ 10: { userTicks: 10 } })
    const monotonic = [100, 600]
    const wall = [10_000, 5_000]
    const result = await sampleProcessTreeResources(10, {
      ...options(root, async () => { await writeProcess(root, 10, { userTicks: 60 }) }),
      monotonicNow: () => monotonic.shift() ?? 600,
      now: () => wall.shift() ?? 5_000,
    })

    expect(result).toMatchObject({ cpuPercent: 100, sampleWindowMs: 500, sampledAt: 10_000 })
  })

  it('fails when the root process disappears during sampling', async () => {
    const root = await fakeProc({ 10: { userTicks: 10 } })

    await expect(sampleProcessTreeResources(10, options(root, async () => {
      await fsp.rm(join(root, '10'), { recursive: true, force: true })
    }))).rejects.toMatchObject({ code: 'target-unavailable' })
  })

  it('rejects unsupported platforms without reading proc', async () => {
    await expect(sampleProcessTreeResources(10, { platform: 'darwin' })).rejects.toEqual(
      new ProcessResourceError('unsupported-platform', 'process resource sampling is supported on Linux only'),
    )
  })
})

describe('isProcessTreeResourceDto', () => {
  const valid = { rootPid: 10, cpuPercent: 1.5, rssBytes: 4096, processCount: 1, sampledAt: 1000, sampleWindowMs: 500 }

  it('accepts the exact finite non-negative DTO', () => {
    expect(isProcessTreeResourceDto(valid)).toBe(true)
  })

  it.each([
    { ...valid, cpuPercent: Number.NaN },
    { ...valid, rssBytes: -1 },
    { ...valid, rootPid: 1.5 },
    { ...valid, processCount: 0 },
    { ...valid, sampleWindowMs: 0 },
    { ...valid, extra: true },
  ])('rejects malformed values %#', (value) => {
    expect(isProcessTreeResourceDto(value)).toBe(false)
  })
})

function resource(rootPid: number, sampledAt = 1000) {
  return { rootPid, cpuPercent: 10, rssBytes: 4096, processCount: 1, sampledAt, sampleWindowMs: 500 }
}

describe('createProcessResourceCoordinator', () => {
  it('shares one in-flight sample for the same target and pid', async () => {
    const deferred = Promise.withResolvers<ReturnType<typeof resource>>()
    let calls = 0
    const coordinator = createProcessResourceCoordinator({
      sample: async () => { calls++; return deferred.promise },
      now: () => 1000,
    })

    const first = coordinator.get('daemon:10', 10)
    const second = coordinator.get('daemon:10', 10)
    expect(calls).toBe(1)
    deferred.resolve(resource(10))
    expect(await first).toEqual(await second)
  })

  it('reuses a fresh result and resamples at the ttl boundary', async () => {
    let now = 1000
    let calls = 0
    const coordinator = createProcessResourceCoordinator({
      sample: async pid => resource(pid, ++calls),
      now: () => now,
      ttlMs: 2500,
    })

    expect((await coordinator.get('daemon:10', 10)).sampledAt).toBe(1)
    now = 3499
    expect((await coordinator.get('daemon:10', 10)).sampledAt).toBe(1)
    now = 3500
    expect((await coordinator.get('daemon:10', 10)).sampledAt).toBe(2)
    expect(calls).toBe(2)
  })

  it('keeps daemon, service and changed-pid samples separate', async () => {
    const calls: number[] = []
    const coordinator = createProcessResourceCoordinator({
      sample: async (pid) => { calls.push(pid); return resource(pid) },
      now: () => 1000,
    })

    await coordinator.get('daemon:10', 10)
    await coordinator.get('service:a:11', 11)
    await coordinator.get('service:a:11', 12)
    expect(calls).toEqual([10, 11, 12])
  })

  it('rejects malformed or wrong-root samples before caching', async () => {
    let calls = 0
    const coordinator = createProcessResourceCoordinator({
      sample: async () => calls++ === 0
        ? { ...resource(11), cpuPercent: Number.NaN }
        : resource(11),
    })

    await expect(coordinator.get('daemon:10', 10)).rejects.toMatchObject({ code: 'sample-failed' })
    await expect(coordinator.get('daemon:10', 10)).rejects.toMatchObject({ code: 'sample-failed' })
    expect(calls).toBe(2)
  })

  it('retries after a failed in-flight sample', async () => {
    let calls = 0
    const coordinator = createProcessResourceCoordinator({
      sample: async (pid) => {
        calls++
        if (calls === 1)
          throw new Error('read failed')
        return resource(pid)
      },
    })

    await expect(coordinator.get('daemon:10', 10)).rejects.toThrow('read failed')
    expect(await coordinator.get('daemon:10', 10)).toEqual(resource(10))
    expect(calls).toBe(2)
  })
})
