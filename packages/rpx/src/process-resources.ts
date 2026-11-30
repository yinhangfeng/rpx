import * as fsp from 'node:fs/promises'
import * as process from 'node:process'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { descendantPids } from './proc-tree'

export interface ProcessTreeResourceDto {
  rootPid: number
  cpuPercent: number
  rssBytes: number
  processCount: number
  sampledAt: number
  sampleWindowMs: number
}

export type ProcessResourceErrorCode = 'unsupported-platform' | 'target-unavailable' | 'sample-failed'

export class ProcessResourceError extends Error {
  constructor(public readonly code: ProcessResourceErrorCode, message: string) {
    super(message)
    this.name = 'ProcessResourceError'
  }
}

export interface ProcessResourceSampleOptions {
  procRoot?: string
  platform?: NodeJS.Platform
  now?: () => number
  monotonicNow?: () => number
  delay?: (ms: number) => Promise<void>
  clockTicksPerSecond?: number
  pageSizeBytes?: number
  sampleWindowMs?: number
}

interface ProcessCounters {
  pid: number
  cpuTicks: number
  startTicks: number
  rssBytes: number
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function hasOnlyKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(value).every(key => keys.includes(key))
}

function isNonNegativeFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

export function isProcessTreeResourceDto(value: unknown): value is ProcessTreeResourceDto {
  if (!isPlainObject(value) || !hasOnlyKeys(value, ['rootPid', 'cpuPercent', 'rssBytes', 'processCount', 'sampledAt', 'sampleWindowMs']))
    return false
  return Number.isInteger(value.rootPid) && (value.rootPid as number) > 0
    && isNonNegativeFiniteNumber(value.cpuPercent)
    && Number.isInteger(value.rssBytes) && (value.rssBytes as number) >= 0
    && Number.isInteger(value.processCount) && (value.processCount as number) > 0
    && isNonNegativeFiniteNumber(value.sampledAt)
    && isNonNegativeFiniteNumber(value.sampleWindowMs) && (value.sampleWindowMs as number) > 0
}

function parseProcStat(raw: string): { cpuTicks: number, startTicks: number } {
  const close = raw.lastIndexOf(')')
  if (close < 0)
    throw new ProcessResourceError('sample-failed', 'invalid /proc stat record')
  const fields = raw.slice(close + 1).trim().split(/\s+/)
  // fields[0] is field 3 (`state`), so utime/stime (fields 14/15) are indexes 11/12.
  const userTicks = Number(fields[11])
  const systemTicks = Number(fields[12])
  const startTicks = Number(fields[19])
  if (![userTicks, systemTicks, startTicks].every(value => Number.isSafeInteger(value) && value >= 0))
    throw new ProcessResourceError('sample-failed', 'invalid /proc cpu counters')
  return { cpuTicks: userTicks + systemTicks, startTicks }
}

function parseStatmRss(raw: string, pageSizeBytes: number): number {
  const residentPages = Number(raw.trim().split(/\s+/)[1])
  if (!Number.isInteger(residentPages) || residentPages < 0)
    throw new ProcessResourceError('sample-failed', 'invalid /proc statm resident pages')
  return residentPages * pageSizeBytes
}

function isTransientReadError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException)?.code
  return code === 'ENOENT' || code === 'EACCES' || code === 'EPERM' || code === 'ESRCH'
}

async function readProcessCounters(pid: number, procRoot: string, pageSizeBytes: number): Promise<ProcessCounters | null> {
  try {
    const [stat, statm] = await Promise.all([
      fsp.readFile(join(procRoot, String(pid), 'stat'), 'utf8'),
      fsp.readFile(join(procRoot, String(pid), 'statm'), 'utf8'),
    ])
    const parsed = parseProcStat(stat)
    return {
      pid,
      cpuTicks: parsed.cpuTicks,
      startTicks: parsed.startTicks,
      rssBytes: parseStatmRss(statm, pageSizeBytes),
    }
  }
  catch (error) {
    if (isTransientReadError(error))
      return null
    throw error
  }
}

async function readProcessTree(rootPid: number, procRoot: string, pageSizeBytes: number): Promise<Map<number, ProcessCounters>> {
  const counters = await Promise.all(
    (await descendantPids(rootPid, procRoot)).map(pid => readProcessCounters(pid, procRoot, pageSizeBytes)),
  )
  const result = new Map(counters.filter((item): item is ProcessCounters => item !== null).map(item => [item.pid, item]))
  if (!result.has(rootPid))
    throw new ProcessResourceError('target-unavailable', `process ${rootPid} is not available`)
  return result
}

function defaultDelay(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

export interface ProcessResourceCoordinatorOptions {
  sample?: (rootPid: number) => Promise<ProcessTreeResourceDto>
  now?: () => number
  ttlMs?: number
}

export interface ProcessResourceCoordinator {
  get: (key: string, rootPid: number) => Promise<ProcessTreeResourceDto>
}

interface ProcessResourceCacheEntry {
  rootPid: number
  inFlight?: Promise<ProcessTreeResourceDto>
  latest?: ProcessTreeResourceDto
  expiresAt?: number
}

export function createProcessResourceCoordinator(options: ProcessResourceCoordinatorOptions = {}): ProcessResourceCoordinator {
  const sample = options.sample ?? (rootPid => sampleProcessTreeResources(rootPid))
  const now = options.now ?? Date.now
  const ttlMs = options.ttlMs ?? 2500
  const entries = new Map<string, ProcessResourceCacheEntry>()

  return {
    get(key, rootPid) {
      const currentTime = now()
      for (const [candidateKey, candidate] of entries) {
        if (candidateKey !== key && !candidate.inFlight && (candidate.expiresAt ?? 0) <= currentTime)
          entries.delete(candidateKey)
      }

      let entry = entries.get(key)
      if (!entry || entry.rootPid !== rootPid) {
        entry = { rootPid }
        entries.set(key, entry)
      }
      if (entry.inFlight)
        return entry.inFlight
      if (entry.latest && currentTime < (entry.expiresAt ?? 0))
        return Promise.resolve(entry.latest)

      const target = entry
      const inFlight = sample(rootPid)
        .then((result) => {
        if (!isProcessTreeResourceDto(result) || result.rootPid !== rootPid)
          throw new ProcessResourceError('sample-failed', 'invalid process resource sample')
        target.latest = result
        target.expiresAt = now() + ttlMs
        return result
      })
        .finally(() => {
        if (target.inFlight === inFlight)
          delete target.inFlight
      })
      target.inFlight = inFlight
      return inFlight
    },
  }
}

export async function sampleProcessTreeResources(rootPid: number, options: ProcessResourceSampleOptions = {}): Promise<ProcessTreeResourceDto> {
  const platform = options.platform ?? process.platform
  if (platform !== 'linux' && options.procRoot === undefined)
    throw new ProcessResourceError('unsupported-platform', 'process resource sampling is supported on Linux only')
  if (!Number.isInteger(rootPid) || rootPid <= 0)
    throw new ProcessResourceError('target-unavailable', `invalid root process: ${rootPid}`)

  const procRoot = options.procRoot ?? '/proc'
  const now = options.now ?? Date.now
  const monotonicNow = options.monotonicNow ?? performance.now.bind(performance)
  const delay = options.delay ?? defaultDelay
  const clockTicksPerSecond = options.clockTicksPerSecond ?? 100
  const pageSizeBytes = options.pageSizeBytes ?? 4096
  const requestedWindowMs = options.sampleWindowMs ?? 500

  const first = await readProcessTree(rootPid, procRoot, pageSizeBytes)
  const firstAt = monotonicNow()
  await delay(requestedWindowMs)
  const second = await readProcessTree(rootPid, procRoot, pageSizeBytes)
  const secondAt = monotonicNow()
  const sampleWindowMs = secondAt - firstAt
  if (!Number.isFinite(sampleWindowMs) || sampleWindowMs <= 0)
    throw new ProcessResourceError('sample-failed', 'process resource sample window did not advance')

  if (first.get(rootPid)!.startTicks !== second.get(rootPid)!.startTicks)
    throw new ProcessResourceError('target-unavailable', `process ${rootPid} changed identity during sampling`)

  let cpuTicks = 0
  let rssBytes = 0
  for (const [pid, current] of second) {
    const previous = first.get(pid)
    const previousTicks = previous?.startTicks === current.startTicks ? previous.cpuTicks : 0
    cpuTicks += Math.max(0, current.cpuTicks - previousTicks)
    rssBytes += current.rssBytes
  }

  const result: ProcessTreeResourceDto = {
    rootPid,
    cpuPercent: cpuTicks / clockTicksPerSecond / (sampleWindowMs / 1000) * 100,
    rssBytes,
    processCount: second.size,
    sampledAt: now(),
    sampleWindowMs,
  }
  if (!isProcessTreeResourceDto(result))
    throw new ProcessResourceError('sample-failed', 'invalid process resource sample')
  return result
}
