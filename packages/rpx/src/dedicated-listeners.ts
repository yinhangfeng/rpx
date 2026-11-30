import type { NetworkInterfaceInfo } from 'node:os'
import type { ListenerTarget, RegistryEntry } from './registry'
import * as fsp from 'node:fs/promises'
import { networkInterfaces } from 'node:os'
import { findAvailablePort } from './port-manager'
import { descendantPids } from './proc-tree'

// `feth` is macOS "fake ethernet" (virtualization/network-extension plumbing);
// like the other entries it must never be picked as the auto LAN address.
const VIRTUAL = /^(?:lo|docker|br-|veth|feth|virbr|vmnet|utun|tailscale)/i

export function selectLanIPv4(interfaces: NodeJS.Dict<NetworkInterfaceInfo[]> = networkInterfaces()): string {
  const candidates: string[] = []
  for (const [name, values] of Object.entries(interfaces)) {
    if (VIRTUAL.test(name))
      continue
    for (const value of values ?? []) {
      if (value.family === 'IPv4' && !value.internal)
        candidates.push(value.address)
    }
  }
  if (candidates.length !== 1)
    throw new Error(`ambiguous LAN address; specify --listen-address (candidates: ${candidates.join(', ') || 'none'})`)
  return candidates[0]!
}

export async function normalizeListenerTarget(
  entry: Pick<RegistryEntry, 'listen' | 'upstreamPort' | 'listenPortStart'>,
  deps: ListenerTargetDeps = {},
): Promise<ListenerTarget> {
  const requested = entry.listen || {}
  const protocol = requested.protocol ?? 'https'
  const address = requested.address ?? (requested.port === 'upstream' ? 'auto' : '127.0.0.1')
  const resolvedAddress = requested.resolvedAddress ?? (address === 'auto' ? (deps.selectAddress ?? selectLanIPv4)() : address)
  const port = requested.port ?? 'auto'
  if (port === 'upstream' && !entry.upstreamPort)
    throw new Error('listen port upstream requires upstreamPort')
  const resolvedPort = requested.resolvedPort ?? (typeof port === 'number'
    ? port
    : port === 'upstream'
    ? entry.upstreamPort!
    : await (deps.pickPort ?? findAvailablePort)(entry.listenPortStart ?? deps.listenPortStart ?? 8443, resolvedAddress))
  return { protocol, address, port, resolvedAddress, resolvedPort }
}

export interface DedicatedListenerHandle {
  target: ListenerTarget
  close: () => void
}

export interface DedicatedListenerSnapshot {
  uid: string
  target: ListenerTarget
}

export interface ListenerTargetDeps {
  selectAddress?: () => string
  pickPort?: (preferred: number, host?: string) => Promise<number>
  listenPortStart?: number
}

export interface PreparedListener {
  target?: ListenerTarget
  commit: () => void
  rollback: () => Promise<void>
}

function isAddressInUse(error: unknown): boolean {
  return (error as NodeJS.ErrnoException)?.code === 'EADDRINUSE'
}

export function assertNoDedicatedListenerConflicts(entries: RegistryEntry[]): void {
  const claimed = new Map<string, string>()
  for (const entry of entries) {
    if (!entry.listen) continue
    const address = entry.listen.resolvedAddress ?? entry.listen.address ?? 'auto'
    const port = entry.listen.resolvedPort ?? entry.listen.port
    if (typeof port !== 'number') continue
    const key = `${address}:${port}`
    const owner = claimed.get(key)
    const uid = entry.uid ?? entry.id
    if (!uid) throw new Error(`dedicated listener ${key} requires uid or id`)
    if (owner && owner !== uid)
      throw new Error(`dedicated listener conflict on ${key}: ${owner}, ${uid}`)
    claimed.set(key, uid)
  }
}

/** Reject same-number proxying when the child also owns the public address/wildcard. */
export async function assertSameNumberUpstreamIsLoopback(
  pid: number,
  port: number,
  publicAddress: string,
  procRoot = '/proc',
): Promise<void> {
  if (process.platform !== 'linux' && procRoot === '/proc')
    throw new Error('same-number listener validation is supported on Linux only')
  const owned = new Set<string>()
  for (const current of await descendantPids(pid, procRoot)) {
    for (const fd of await fsp.readdir(`${procRoot}/${current}/fd`).catch(() => [])) {
      const target = await fsp.readlink(`${procRoot}/${current}/fd/${fd}`).catch(() => '')
      const match = /^socket:\[(\d+)\]$/.exec(target)
      if (match) owned.add(match[1]!)
    }
  }
  const forbidden = new Set(['00000000', '00000000000000000000000000000000'])
  const ipv4 = publicAddress.split('.').reverse().map(part => Number(part).toString(16).padStart(2, '0')).join('').toUpperCase()
  forbidden.add(ipv4)
  for (const file of ['tcp', 'tcp6']) {
    const raw = await fsp.readFile(`${procRoot}/net/${file}`, 'utf8').catch(() => '')
    for (const line of raw.split('\n').slice(1)) {
      const fields = line.trim().split(/\s+/)
      if (!owned.has(fields[9] ?? '') || fields[3] !== '0A') continue
      const [address, portHex] = fields[1]?.split(':') ?? []
      if (Number.parseInt(portHex ?? '', 16) === port && forbidden.has(address ?? ''))
        throw new Error(`same-number upstream ${pid} binds wildcard or public address ${publicAddress}:${port}; bind loopback instead`)
    }
  }
}

/** Small service-keyed registry; daemon supplies the actual Bun listener factory. */
export class DedicatedListenerRegistry {
  private readonly listeners = new Map<string, DedicatedListenerHandle>()
  get(id: string): DedicatedListenerHandle | undefined { return this.listeners.get(id) }
  ids(): string[] { return [...this.listeners.keys()] }
  list(): DedicatedListenerSnapshot[] { return [...this.listeners].map(([uid, handle]) => ({ uid, target: { ...handle.target } })) }

  async prepare(
    uid: string,
    requested: Pick<RegistryEntry, 'listen' | 'upstreamPort' | 'listenPortStart'>,
    bind: (target: ListenerTarget) => Promise<DedicatedListenerHandle>,
    deps: ListenerTargetDeps = {},
  ): Promise<PreparedListener> {
    const old = this.listeners.get(uid)
    let target: ListenerTarget | undefined
    if (requested.listen) {
      const protocol = requested.listen.protocol ?? 'https'
      const address = requested.listen.address ?? (requested.listen.port === 'upstream' ? 'auto' : '127.0.0.1')
      const resolvedAddress = requested.listen.resolvedAddress ?? (address === 'auto' ? (deps.selectAddress ?? selectLanIPv4)() : address)
      const preserveAuto = old?.target.port === 'auto' && (requested.listen.port ?? 'auto') === 'auto'
        && old.target.protocol === protocol && old.target.resolvedAddress === resolvedAddress
      target = await normalizeListenerTarget({ ...requested, listen: {
        ...requested.listen, resolvedAddress,
        resolvedPort: preserveAuto ? old.target.resolvedPort : requested.listen.resolvedPort,
      } }, deps)
    }
    const unchanged = old && target && old.target.protocol === target.protocol
      && old.target.resolvedAddress === target.resolvedAddress && old.target.resolvedPort === target.resolvedPort
    if (unchanged) return { target, commit: () => { old.target = target! }, rollback: async () => {} }
    const sameSocket = old && target && old.target.resolvedAddress === target.resolvedAddress && old.target.resolvedPort === target.resolvedPort
    let candidate: DedicatedListenerHandle | undefined
    if (sameSocket) old.close()
    try {
      if (target) candidate = await bind(target)
    }
    catch (error) {
      const canReallocate = !old
        && requested.listen && (requested.listen.port ?? 'auto') === 'auto'
        && requested.listen.resolvedPort !== undefined
        && isAddressInUse(error)
      if (canReallocate) {
        const fallback = await normalizeListenerTarget({ ...requested, listen: {
          ...requested.listen,
          resolvedAddress: target!.resolvedAddress,
          resolvedPort: undefined,
        } }, deps)
        candidate = await bind(fallback)
        target = fallback
      }
      else {
        if (sameSocket) this.listeners.set(uid, await bind(old.target))
        throw error
      }
    }
    let finished = false
    return {
      target,
      commit: () => {
        if (finished) return
        finished = true
        if (candidate) this.listeners.set(uid, candidate)
        else this.listeners.delete(uid)
        if (old && !sameSocket) old.close()
      },
      rollback: async () => {
        if (finished) return
        finished = true
        candidate?.close()
        if (sameSocket) this.listeners.set(uid, await bind(old.target))
      },
    }
  }
  set(id: string, handle: DedicatedListenerHandle): void { this.close(id); this.listeners.set(id, handle) }
  close(id: string): void { const handle = this.listeners.get(id); if (handle) handle.close(); this.listeners.delete(id) }
  closeAll(): void { for (const id of [...this.listeners.keys()]) this.close(id) }
}
