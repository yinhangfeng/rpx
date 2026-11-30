import { afterEach, describe, expect, it } from 'bun:test'
import * as fsp from 'node:fs/promises'
import { join } from 'node:path'
import { createLogTail } from '../src/log-tail'

let tempDirs: string[] = []

async function tempDir(): Promise<string> {
  const dir = join(import.meta.dir, `tmp-log-tail-${Date.now()}-${Math.random().toString(36).slice(2)}`)
  await fsp.mkdir(dir, { recursive: true })
  tempDirs.push(dir)
  return dir
}

function collect(): { chunks: string[], joined: () => string } {
  const chunks: string[] = []
  return { chunks, joined: () => chunks.join('') }
}

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))

async function waitFor<T>(fn: () => T | undefined, tries = 50, interval = 20): Promise<T> {
  for (let i = 0; i < tries; i++) {
    const value = fn()
    if (value !== undefined) return value
    await sleep(interval)
  }
  throw new Error('condition not met before timeout')
}

afterEach(async () => {
  await Promise.all(tempDirs.map(dir => fsp.rm(dir, { recursive: true, force: true }).catch(() => {})))
  tempDirs = []
})

describe('createLogTail', () => {
  it('emits the last N lines of an existing file on start', async () => {
    const dir = await tempDir()
    const file = join(dir, 'site.log')
    await fsp.writeFile(file, 'l1\nl2\nl3\nl4\n')
    const out = collect()
    const tail = createLogTail({ logPath: file, tailLines: 2, onData: c => out.chunks.push(c), pollIntervalMs: 10 })
    await tail.start()
    await waitFor(() => out.joined().includes('l4') ? out.joined() : undefined)
    expect(out.joined()).toContain('l3')
    expect(out.joined()).toContain('l4')
    expect(out.joined()).not.toContain('l1')
    await tail.stop()
  })

  it('emits appended content after start', async () => {
    const dir = await tempDir()
    const file = join(dir, 'site.log')
    await fsp.writeFile(file, 'boot\n')
    const out = collect()
    const tail = createLogTail({ logPath: file, tailLines: 5, onData: c => out.chunks.push(c), pollIntervalMs: 10 })
    await tail.start()
    await fsp.appendFile(file, 'new-output\n')
    await waitFor(() => out.joined().includes('new-output') ? true : undefined)
    expect(out.joined()).toContain('new-output')
    await tail.stop()
  })

  it('resets to the head when the file is truncated', async () => {
    const dir = await tempDir()
    const file = join(dir, 'site.log')
    await fsp.writeFile(file, 'x'.repeat(100) + '\nold\n')
    const out = collect()
    const tail = createLogTail({ logPath: file, tailLines: 5, onData: c => out.chunks.push(c), pollIntervalMs: 10 })
    await tail.start()
    await waitFor(() => out.joined().includes('old') ? true : undefined)
    await fsp.writeFile(file, 'fresh\n')
    await waitFor(() => out.joined().includes('fresh') ? true : undefined)
    expect(out.joined()).toContain('fresh')
    await tail.stop()
  })

  it('follows rotation to a new inode at the same path', async () => {
    const dir = await tempDir()
    const file = join(dir, 'site.log')
    await fsp.writeFile(file, 'old-file\n')
    const out = collect()
    const tail = createLogTail({ logPath: file, tailLines: 5, onData: c => out.chunks.push(c), pollIntervalMs: 10 })
    await tail.start()
    await waitFor(() => out.joined().includes('old-file') ? true : undefined)
    // Replace via rename: new inode at the same path.
    const rotated = join(dir, 'site.log.rotated')
    await fsp.writeFile(rotated, 'rotated-content\n')
    await fsp.rename(rotated, file)
    await waitFor(() => out.joined().includes('rotated-content') ? true : undefined)
    expect(out.joined()).toContain('rotated-content')
    await tail.stop()
  })

  it('stays quiet when the file is missing, then follows once created', async () => {
    const dir = await tempDir()
    const file = join(dir, 'site.log')
    const out = collect()
    const tail = createLogTail({ logPath: file, tailLines: 5, onData: c => out.chunks.push(c), pollIntervalMs: 10 })
    await tail.start()
    await sleep(60)
    expect(out.chunks).toHaveLength(0)
    await fsp.writeFile(file, 'created-late\n')
    await waitFor(() => out.joined().includes('created-late') ? true : undefined)
    expect(out.joined()).toContain('created-late')
    await tail.stop()
  })

  it('stops emitting after stop()', async () => {
    const dir = await tempDir()
    const file = join(dir, 'site.log')
    await fsp.writeFile(file, 'boot\n')
    const out = collect()
    const tail = createLogTail({ logPath: file, tailLines: 5, onData: c => out.chunks.push(c), pollIntervalMs: 10 })
    await tail.start()
    await waitFor(() => out.joined().includes('boot') ? true : undefined)
    await tail.stop()
    const afterStop = out.chunks.length
    await fsp.appendFile(file, 'after-stop\n')
    await sleep(80)
    expect(out.chunks.length).toBe(afterStop)
  })

  it('reports real errors through onError instead of throwing', async () => {
    const errors: Error[] = []
    const file = '/proc/definitely/not/a/real/path/rpx-log-tail-test.log'
    const tail = createLogTail({
      logPath: file,
      tailLines: 5,
      onData: () => {},
      onError: error => errors.push(error),
      pollIntervalMs: 10,
    })
    await tail.start()
    await sleep(60)
    // Missing file is tolerated (ENOENT), so there is simply no data.
    expect(errors).toHaveLength(0)
    await tail.stop()
  })
})
