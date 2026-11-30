import * as fsp from 'node:fs/promises'
import { join } from 'node:path'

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

async function descendants(root: number, procRoot: string): Promise<number[]> {
  const seen = new Set<number>()
  const queue = [root]
  while (queue.length) {
    const pid = queue.shift()!
    if (seen.has(pid))
      continue
    seen.add(pid)
    const raw = await fsp.readFile(join(procRoot, String(pid), 'task', String(pid), 'children'), 'utf8').catch(() => '')
    for (const child of raw.trim().split(/\s+/).filter(Boolean).map(Number))
      queue.push(child)
  }
  return [...seen]
}

/** HTTP listeners owned by a process or its descendants (Linux `/proc`). */
export async function discoverChildHttpPorts(rootPid: number, options: { procRoot?: string, probe?: (port: number) => Promise<boolean> } = {}): Promise<number[]> {
  if (process.platform !== 'linux' && !options.procRoot)
    throw new Error('automatic upstream discovery is supported on Linux only; provide --upstream-port')
  const procRoot = options.procRoot ?? '/proc'
  const owned = new Set<string>()
  for (const pid of await descendants(rootPid, procRoot)) {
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
  const ports = [...new Set([...owned].map(inode => sockets.get(inode)).filter((port): port is number => Boolean(port)))]
  const probe = options.probe ?? (async (port: number) => {
    try { await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(500) }); return true }
    catch { return false }
  })
  const valid: number[] = []
  for (const port of ports) {
    if (await probe(port))
      valid.push(port)
  }
  return valid.sort((a, b) => a - b)
}
