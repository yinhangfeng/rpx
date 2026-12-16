import type { NetworkInterfaceInfo } from 'node:os'
import type { ListenerTarget, RegistryEntry } from './registry'
import * as fsp from 'node:fs/promises'
import { isIP } from 'node:net'
import { networkInterfaces } from 'node:os'
import { canonicalIp } from './cert-inspect'
import { findAvailablePort, isPortInUse } from './port-manager'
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

/**
 * Bind addresses arrive the way an operator types them: `[fd00::5]`,
 * `LOCALHOST.`, `0:0:0:0:0:0:0:0`. Normalize before classifying so none of
 * those spellings turns into a spurious alias bind (and a spurious warning).
 */
function normalizeBindAddress(address: string): string {
  let value = address.trim().toLowerCase()
  if (value.startsWith('[') && value.endsWith(']'))
    value = value.slice(1, -1)
  if (value.endsWith('.'))
    value = value.slice(0, -1)
  return value
}

/** A wildcard bind already answers on every local address, loopback included. */
export function isWildcardBindAddress(address: string): boolean {
  const value = normalizeBindAddress(address)
  if (value === '' || value === '0.0.0.0')
    return true
  return isIP(value) === 6 && canonicalIp(value) === canonicalIp('::')
}

/** A loopback bind already answers on `localhost`; there is nothing to alias. */
export function isLoopbackBindAddress(address: string): boolean {
  const value = normalizeBindAddress(address)
  if (value === 'localhost' || /^127\./.test(value))
    return true
  if (isIP(value) !== 6)
    return false
  const canonical = canonicalIp(value)
  // `::1`, and the IPv4-mapped `::ffff:127.0.0.1` spelling of the same address.
  return canonical === canonicalIp('::1') || canonical.startsWith('0:0:0:0:0:ffff:7f')
}

/**
 * Loopback address a listener has to answer on *in addition to* its own bind
 * address, so `https://localhost:<port>` reaches the same service on the same
 * port as `https://<lan-ip>:<port>`.
 *
 * The shared gateway binds a wildcard and the Dashboard binds `0.0.0.0`, so
 * both already answer on loopback. A dedicated listener binds exactly one
 * address, which used to leave `localhost` — the host a browser tab or an OAuth
 * redirect URI hardcodes far more often than a LAN IP — refusing connections.
 *
 * Returns `[]` for loopback and wildcard binds, and for same-number listeners
 * (`port: 'upstream'`): there the child process owns the loopback port itself,
 * so rpx must not bind it (see {@link assertSameNumberUpstreamIsLoopback}).
 */
export function loopbackAliasesFor(address: string | undefined, port?: ListenerTarget['port']): string[] {
  if (!address || port === 'upstream')
    return []
  if (isWildcardBindAddress(address) || isLoopbackBindAddress(address))
    return []
  return isIP(normalizeBindAddress(address)) === 6 ? ['::1'] : ['127.0.0.1']
}

/** Every local address one listener occupies for its port, bind address first. */
export function listenerBindAddresses(target: Pick<ListenerTarget, 'resolvedAddress' | 'port'>): string[] {
  if (!target.resolvedAddress)
    return []
  return [target.resolvedAddress, ...loopbackAliasesFor(target.resolvedAddress, target.port)]
}

/**
 * Host to put in a published loopback URL: `localhost` for the IPv4 alias,
 * `[::1]` for the IPv6 one (already bracketed, so it can be interpolated into a
 * URL). Undefined when the listener has no loopback alias of its own.
 */
export function loopbackUrlHost(address: string | undefined, port?: ListenerTarget['port']): string | undefined {
  const alias = loopbackAliasesFor(address, port)[0]
  if (!alias)
    return undefined
  return alias === '::1' ? '[::1]' : 'localhost'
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
    : await pickPortFreeOnLoopback(entry.listenPortStart ?? deps.listenPortStart ?? 8443, resolvedAddress, port, deps))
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
  /** Probe used to keep an automatic port free on the loopback alias too. */
  isPortBusy?: (port: number, host: string) => Promise<boolean>
  listenPortStart?: number
}

/**
 * Pick the automatic port so it is free on the loopback alias as well, not just
 * on the LAN address. Otherwise a dev server already squatting on
 * `127.0.0.1:<port>` would make the alias bind fail while the LAN address looks
 * perfectly available.
 *
 * Best-effort by design: an injected picker that cannot advance past a busy
 * port returns the last candidate, and the bind path then warns instead of
 * failing the listener.
 */
async function pickPortFreeOnLoopback(
  startPort: number,
  address: string,
  port: ListenerTarget['port'],
  deps: ListenerTargetDeps,
): Promise<number> {
  const pick = deps.pickPort ?? findAvailablePort
  const alias = loopbackAliasesFor(address, port)[0]
  let chosen = await pick(startPort, address)
  if (!alias)
    return chosen
  const busy = deps.isPortBusy ?? ((candidate: number, host: string) => isPortInUse(candidate, host))
  for (let attempt = 0; attempt < 10 && chosen < 65535; attempt++) {
    if (!(await busy(chosen, alias)))
      return chosen
    const next = await pick(chosen + 1, address)
    if (next <= chosen)
      break
    chosen = next
  }
  return chosen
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
    const uid = entry.uid ?? entry.id
    if (!uid) throw new Error(`dedicated listener ${address}:${port} requires uid or id`)
    // Every address the listener occupies counts, loopback alias included:
    // two listeners on different LAN addresses still collide on 127.0.0.1.
    for (const host of listenerBindAddresses({ resolvedAddress: address, port: entry.listen.port })) {
      const key = `${host}:${port}`
      const owner = claimed.get(key)
      if (owner && owner !== uid)
        throw new Error(`dedicated listener conflict on ${key}: ${owner}, ${uid}`)
      claimed.set(key, uid)
    }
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
    if (unchanged) {
      // Same socket, same alias: the normalized target is rebuilt from the
      // request, so carry the bound-alias fact over instead of dropping it.
      target!.localAddress = old.target.localAddress
      return { target, commit: () => { old.target = target! }, rollback: async () => {} }
    }
    // Reusing the port means the outgoing handle still holds the loopback alias
    // of that port, so the replacement cannot bind until it is closed — an
    // address change keeps the port and would otherwise lose the alias forever.
    const reusesPort = old && target && old.target.resolvedPort === target.resolvedPort
    let candidate: DedicatedListenerHandle | undefined
    if (reusesPort) old.close()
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
        if (reusesPort) {
          try {
            this.listeners.set(uid, await bind(old.target))
          }
          catch {
            // The old socket is gone and the restore failed: leave no handle
            // behind, or the reconciler would treat the dead listener as bound.
            this.listeners.delete(uid)
          }
        }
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
        if (old && !reusesPort) old.close()
      },
      rollback: async () => {
        if (finished) return
        finished = true
        candidate?.close()
        if (reusesPort) this.listeners.set(uid, await bind(old.target))
      },
    }
  }
  set(id: string, handle: DedicatedListenerHandle): void { this.close(id); this.listeners.set(id, handle) }
  close(id: string): void { const handle = this.listeners.get(id); if (handle) handle.close(); this.listeners.delete(id) }
  closeAll(): void { for (const id of [...this.listeners.keys()]) this.close(id) }
}
