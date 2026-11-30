/**
 * Timer-free core for "tail the last N lines, then follow appends".
 *
 * Extracted from the CLI's inline `followLog` so both `rpx logs -f` (stdout
 * adapter) and the dashboard's SSE endpoint share one proven implementation:
 * position/inode tracking, 64 KiB delta reads, truncation reset and rotation
 * follow. Timers are unref-able so an idle tail never keeps a shutting-down
 * daemon alive.
 */
import type { FileHandle } from 'node:fs/promises'
import { open, stat } from 'node:fs/promises'

const READ_CHUNK = 65536
const DEFAULT_POLL_MS = 100

export interface LogTailHandle {
  /** Open the file (if present), emit its tail, and start following. */
  start: () => Promise<void>
  /** Stop polling and close the file descriptor. Idempotent. */
  stop: () => Promise<void>
}

export interface LogTailOptions {
  /** Path to the log file; it may not exist yet. */
  logPath: string
  /** Number of trailing lines emitted on (re)open. */
  tailLines: number
  /** Called with every tail chunk and every appended byte range. */
  onData: (chunk: string) => void
  /** Called on real I/O errors. A missing file is not an error. */
  onError?: (error: Error) => void
  /** Stat/poll cadence in ms. */
  pollIntervalMs?: number
  /**
   * Unref the poll timer so an idle tail cannot keep the event loop alive
   * (dashboard SSE inside the long-running daemon). CLI followers leave this
   * false so following keeps the process alive.
   */
  unrefTimer?: boolean
}

async function readTail(handle: FileHandle, size: number, count: number): Promise<string> {
  if (size <= 0 || count <= 0)
    return ''
  const buffer = Buffer.alloc(size)
  const { bytesRead } = await handle.read(buffer, 0, size, 0)
  const text = buffer.subarray(0, bytesRead).toString('utf8').trimEnd()
  if (!text)
    return ''
  const lines = text.split('\n')
  return `${lines.slice(Math.max(0, lines.length - count)).join('\n')}\n`
}

export function createLogTail(options: LogTailOptions): LogTailHandle {
  const interval = options.pollIntervalMs ?? DEFAULT_POLL_MS
  let file: FileHandle | undefined
  let inode = 0
  let position = 0
  let stopped = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let pumping = false

  async function closeCurrent(): Promise<void> {
    await file?.close().catch(() => {})
    file = undefined
  }

  /** Open (or reopen) the file and emit its tail. Missing file is a no-op. */
  async function openAndTail(): Promise<void> {
    const handle = await open(options.logPath, 'r').catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT')
        return null
      throw error
    })
    if (!handle || stopped) {
      await handle?.close().catch(() => {})
      return
    }
    const fileStat = await handle.stat()
    file = handle
    inode = fileStat.ino
    const tail = await readTail(handle, fileStat.size, options.tailLines)
    if (tail && !stopped)
      options.onData(tail)
    position = fileStat.size
  }

  async function reopen(): Promise<void> {
    await closeCurrent()
    await openAndTail()
  }

  async function pump(): Promise<void> {
    if (!file) {
      await openAndTail()
      return
    }
    const pathStat = await stat(options.logPath).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT')
        return null
      throw error
    })
    if (!pathStat) {
      // File vanished (deletion): wait for it to reappear.
      await reopen()
      return
    }
    if (pathStat.ino !== inode || pathStat.size < position) {
      // Rotation (new inode) or truncation: re-emit the tail of the new file.
      await reopen()
      return
    }
    while (pathStat.size > position) {
      const chunk = Buffer.alloc(Math.min(READ_CHUNK, pathStat.size - position))
      const { bytesRead } = await file!.read(chunk, 0, chunk.length, position)
      if (bytesRead === 0)
        break
      position += bytesRead
      if (!stopped)
        options.onData(chunk.subarray(0, bytesRead).toString('utf8'))
    }
  }

  function schedule(): void {
    if (stopped || timer !== undefined)
      return
    timer = setTimeout(() => {
      timer = undefined
      void tick()
    }, interval)
    if (options.unrefTimer)
      timer.unref?.()
  }

  async function tick(): Promise<void> {
    if (stopped || pumping)
      return
    pumping = true
    try {
      await pump()
    }
    catch (error) {
      options.onError?.(error instanceof Error ? error : new Error(String(error)))
    }
    finally {
      pumping = false
    }
    schedule()
  }

  return {
    async start() {
      stopped = false
      await tick()
    },
    async stop() {
      stopped = true
      if (timer !== undefined) {
        clearTimeout(timer)
        timer = undefined
      }
      await closeCurrent()
    },
  }
}
