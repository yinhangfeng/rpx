import * as fsp from 'node:fs/promises'
import { execFile } from 'node:child_process'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { descendantPids } from './proc-tree'

const execFileAsync = promisify(execFile)

/** Run an external command and return stdout. Injected by tests. */
export type RunCommand = (command: string, args: string[]) => Promise<string>

const defaultRunCommand: RunCommand = async (command, args) => {
  // `lsof`/`ps` exit non-zero when part of the pid list is gone; the partial
  // stdout is still valid, so treat a populated stdout on error as success.
  try {
    const { stdout } = await execFileAsync(command, args, { maxBuffer: 8 * 1024 * 1024 })
    return stdout
  }
  catch (error) {
    const stdout = (error as { stdout?: string }).stdout
    if (typeof stdout === 'string' && stdout.length > 0)
      return stdout
    throw error
  }
}

/**
 * Coarse guess at what a listening port serves, so the supervisor can pick the
 * right upstream when a dev command opens more than one HTTP port (e.g. Vite
 * plus a plugin's companion server).
 *
 * - `web` — the root document is HTML: this is the app the user wants to open.
 * - `json` — the root answers JSON: an API-only backend.
 * - `other` — anything else (4xx/5xx, plain text, unknown): auxiliary servers.
 */
export type UpstreamKind = 'web' | 'json' | 'other'

/** A listening port plus its {@link UpstreamKind} classification. */
export interface DiscoveredPort {
  port: number
  kind: UpstreamKind
  /**
   * False when the HTTP probe failed and the listener was kept only as a
   * fallback (`kind` is then a guess, not a classification). Absent means the
   * port answered HTTP and `kind` came from {@link classifyHttpProbe}.
   */
  probed?: boolean
}

/** What `GET /` on a candidate port answered. */
export interface HttpProbe {
  status: number
  contentType: string
  /** True when the response body opens like an HTML document. */
  html: boolean
}

const PROBE_BODY_LIMIT = 2048

/** Read at most `limit` bytes of a response body, then cancel the stream. */
async function readBodyPrefix(response: Response, limit: number): Promise<string> {
  const reader = response.body?.getReader()
  if (!reader)
    return ''
  const decoder = new TextDecoder()
  let text = ''
  let read = 0
  try {
    while (read < limit) {
      const chunk = await reader.read()
      if (chunk.done)
        break
      if (chunk.value) {
        const take = chunk.value.subarray(0, limit - read)
        text += decoder.decode(take, { stream: true })
        read += take.length
      }
    }
    // Flush a trailing multibyte sequence if the loop stopped at the limit.
    text += decoder.decode()
  }
  catch {
    // A timeout/abort while reading still leaves the prefix we captured.
  }
  finally {
    await reader.cancel().catch(() => {})
  }
  return text
}

const defaultProbeDetail = async (port: number): Promise<HttpProbe | null> => {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(1_500) })
    const contentType = response.headers.get('content-type') ?? ''
    const body = await readBodyPrefix(response, PROBE_BODY_LIMIT)
    return {
      status: response.status,
      contentType,
      html: /<!doctype\s+html|<html[\s>]/i.test(body),
    }
  }
  catch { return null }
}

/** Classify one probe answer into an {@link UpstreamKind}. */
export function classifyHttpProbe(probe: HttpProbe): UpstreamKind {
  if (probe.status >= 200 && probe.status < 400) {
    const type = probe.contentType.toLowerCase()
    if (type.includes('text/html') || probe.html)
      return 'web'
    if (type.includes('application/json'))
      return 'json'
  }
  return 'other'
}

export interface DiscoverOptions {
  /** Linux `/proc` root override (also the Linux test seam). */
  procRoot?: string
  /** External-command runner (the macOS `ps`/`lsof` test seam). */
  runCommand?: RunCommand
  /** HTTP liveness probe; defaults to a 1500ms GET on loopback. */
  probe?: (port: number) => Promise<boolean>
  /** Classifying HTTP probe; takes precedence over {@link probe}. */
  probeDetail?: (port: number) => Promise<HttpProbe | null>
  /**
   * Delay before retrying a probe that failed (connection refused, timeout).
   * A warming dev server can drop the first request; retrying once keeps the
   * app port from being misclassified as `other`. Default 150ms, `0` disables.
   */
  probeRetryDelayMs?: number
}

function parseListenSockets(text: string): Map<string, number> {
  const sockets = new Map<string, number>()
  for (const line of text.trim().split('\n').slice(1)) {
    const fields = line.trim().split(/\s+/)
    if (fields[3] !== '0A')
      continue
    const portHex = fields[1]?.split(':').pop()
    // /proc/net/tcp columns are positional: sl, local_address, rem_address, st,
    // tx_queue:rx_queue, tr:tm->when, retrnsmt, uid, timeout, inode, ...
    // The final column is not the inode; it lives at index 9.
    const inode = fields[9]
    if (portHex && inode)
      sockets.set(inode, Number.parseInt(portHex, 16))
  }
  return sockets
}

/** HTTP listeners owned by a process or its descendants, via Linux `/proc`. */
async function discoverViaProc(rootPid: number, procRoot: string): Promise<number[]> {
  const owned = new Set<string>()
  for (const pid of await descendantPids(rootPid, procRoot)) {
    const fdDir = join(procRoot, String(pid), 'fd')
    for (const fd of await fsp.readdir(fdDir).catch(() => [])) {
      const target = await fsp.readlink(join(fdDir, fd)).catch(() => '')
      const match = /^socket:\[(\d+)\]$/.exec(target)
      if (match)
        owned.add(match[1]!)
    }
  }
  const sockets = new Map<string, number>()
  for (const name of ['tcp', 'tcp6']) {
    const raw = await fsp.readFile(join(procRoot, 'net', name), 'utf8').catch(() => '')
    for (const [inode, port] of parseListenSockets(raw))
      sockets.set(inode, port)
  }
  return [...new Set([...owned].map(inode => sockets.get(inode)).filter((port): port is number => Boolean(port)))]
}

/** Parent → children map from `ps -axo pid=,ppid=` output. */
function parseProcessTree(text: string): Map<number, number[]> {
  const children = new Map<number, number[]>()
  for (const line of text.trim().split('\n')) {
    const [pid, ppid] = line.trim().split(/\s+/).map(Number)
    if (!Number.isInteger(pid) || !Number.isInteger(ppid))
      continue
    const siblings = children.get(ppid!) ?? []
    siblings.push(pid!)
    children.set(ppid!, siblings)
  }
  return children
}

function descendantPidsFromTree(rootPid: number, children: Map<number, number[]>): Set<number> {
  const seen = new Set<number>()
  const queue = [rootPid]
  while (queue.length) {
    const pid = queue.shift()!
    if (seen.has(pid))
      continue
    seen.add(pid)
    for (const child of children.get(pid) ?? [])
      if (!seen.has(child))
        queue.push(child)
  }
  return seen
}

/** Listening TCP ports from `lsof -F pn` output, restricted to `owned` pids. */
function parseLsofListeners(text: string, owned: Set<number>): number[] {
  const ports = new Set<number>()
  let current: number | null = null
  for (const line of text.split('\n')) {
    const tag = line[0]
    const value = line.slice(1)
    if (tag === 'p')
      current = Number.parseInt(value, 10)
    else if (tag === 'n' && current !== null && owned.has(current)) {
      // `n` names look like `*:51286`, `127.0.0.1:9277`, or `[::1]:8080`.
      const port = Number.parseInt(value.slice(value.lastIndexOf(':') + 1), 10)
      if (Number.isInteger(port))
        ports.add(port)
    }
  }
  return [...ports]
}

/** HTTP listeners owned by a process or its descendants, via macOS `ps`/`lsof`. */
async function discoverViaLsof(rootPid: number, run: RunCommand): Promise<number[]> {
  const tree = parseProcessTree(await run('ps', ['-axo', 'pid=,ppid=']))
  const owned = descendantPidsFromTree(rootPid, tree)
  if (owned.size === 0)
    return []
  const stdout = await run('lsof', ['-nP', '-iTCP', '-sTCP:LISTEN', '-a', '-p', [...owned].join(','), '-F', 'pn'])
    .catch(() => '')
  return parseLsofListeners(stdout, owned)
}

/**
 * Every TCP listen port owned by a process or its descendants, without the HTTP
 * probe. Used to check that a pinned upstream really belongs to the child
 * (a port can be taken by another service after a restart).
 */
export async function discoverChildListenPorts(rootPid: number, options: DiscoverOptions = {}): Promise<number[]> {
  const useProc = options.procRoot !== undefined || (options.runCommand === undefined && process.platform === 'linux')
  const useLsof = !useProc && (options.runCommand !== undefined || process.platform === 'darwin')
  if (!useProc && !useLsof)
    throw new Error('automatic upstream discovery is supported on Linux and macOS only; provide --upstream-port')
  return useProc
    ? discoverViaProc(rootPid, options.procRoot ?? '/proc')
    : discoverViaLsof(rootPid, options.runCommand ?? defaultRunCommand)
}

/**
 * HTTP listeners owned by a process or its descendants, with a classification.
 *
 * Linux reads `/proc`; macOS shells out to `ps` + `lsof`. Both paths probe each
 * candidate port with an HTTP GET. A listener whose probe fails is kept as an
 * unprobed `other` candidate when no probe succeeded, so a busy dev server that
 * times out is not mistaken for "no listener at all".
 */
export async function discoverChildHttpPortsDetailed(rootPid: number, options: DiscoverOptions = {}): Promise<DiscoveredPort[]> {
  const ports = await discoverChildListenPorts(rootPid, options)

  const probe = options.probeDetail ?? (options.probe
    ? async (port: number): Promise<HttpProbe | null> => (await options.probe!(port) ? { status: 200, contentType: '', html: false } : null)
    : defaultProbeDetail)
  const retryDelay = options.probeRetryDelayMs ?? 150
  const probed = await Promise.all(ports.map(async (port) => {
    let detail = await probe(port)
    if (!detail && retryDelay > 0) {
      await new Promise(resolve => setTimeout(resolve, retryDelay))
      detail = await probe(port)
    }
    return detail ? { port, kind: classifyHttpProbe(detail) } : null
  }))
  const found = probed.filter((item): item is DiscoveredPort => item !== null)
  if (found.length === 0 && ports.length > 0) {
    // Every probe failed (a busy dev server can exceed the timeout). Keep the
    // listeners as unclassified candidates rather than reporting "no port",
    // which would leave a service stuck without an upstream.
    return ports.map(port => ({ port, kind: 'other' as const, probed: false })).sort((a, b) => a.port - b.port)
  }
  return found.sort((a, b) => a.port - b.port)
}

/**
 * HTTP listeners owned by a process or its descendants (probed only).
 * {@link discoverChildHttpPortsDetailed} without the classification fallback.
 */
export async function discoverChildHttpPorts(rootPid: number, options: DiscoverOptions = {}): Promise<number[]> {
  return (await discoverChildHttpPortsDetailed(rootPid, options))
    .filter(item => item.probed !== false)
    .map(item => item.port)
}
