import type { ListenerTarget } from './registry'
import type { PersistentServiceRecord, ServiceLifecycleState, ServiceUid } from './service-identity'
import { isServiceUid, normalizeServiceHostname } from './service-identity'

/** A persisted definition augmented with the daemon's current runtime projection. */
export interface ServiceView extends PersistentServiceRecord {
  publicUrl?: string
  /** Loopback URL a browser on this machine can open (plain HTTP for LAN listeners). */
  localUrl?: string
  state?: ServiceLifecycleState
}

/**
 * The portion of daemon status that is safe to consume before the daemon status
 * protocol is migrated. Older daemon snapshots simply have no services field.
 */
export interface DaemonServiceRuntime {
  uid: ServiceUid
  state?: ServiceLifecycleState
  pid?: number
  kind?: ServiceView['kind']
  persistence?: ServiceView['persistence']
  id?: string
  to?: string
  cwd?: string
  cwdKey?: string | null
  command?: string[]
  generation?: number
  createdAt?: string
  listen?: ServiceView['listen']
}

export interface DaemonStatusCompatibility {
  services?: DaemonServiceRuntime[]
}

export interface ServiceSelector {
  token?: string
  uid?: string
  id?: string
  to?: string
  listenPort?: number
  cwd?: string
  cwdKey?: string | null
}

export type SelectorResolution = 
| { kind: 'match', service: ServiceView }
| { kind: 'not-found' }
| { kind: 'ambiguous', tier: string, services: ServiceView[] }
| { kind: 'conflict', matches: Array<{ selector: string, services: ServiceView[] }> }

function byUid(left: ServiceView, right: ServiceView): number {
  return left.uid.localeCompare(right.uid)
}

function sorted(services: Iterable<ServiceView>): ServiceView[] {
  return [...services].sort(byUid)
}

function isDaemonStatusCompatibility(value: unknown): value is DaemonStatusCompatibility {
  return !!value && typeof value === 'object' && Array.isArray((value as DaemonStatusCompatibility).services)
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0
}

function isNonEmptyStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.length > 0
    && isNonEmptyString(value[0])
    && value.every(item => typeof item === 'string')
}

function isListenerTarget(value: unknown): value is ListenerTarget {
  if (!isPlainObject(value))
    return false

  const protocolOk = value.protocol === undefined || value.protocol === 'http' || value.protocol === 'https'
  const addressOk = value.address === undefined
    || value.address === 'auto'
    || isNonEmptyString(value.address)
  const portOk = value.port === undefined
    || value.port === 'auto'
    || value.port === 'upstream'
    || (typeof value.port === 'number' && Number.isInteger(value.port) && value.port > 0 && value.port <= 65535)
  const resolvedAddressOk = value.resolvedAddress === undefined || isNonEmptyString(value.resolvedAddress)
  const resolvedPortOk = value.resolvedPort === undefined
    || (typeof value.resolvedPort === 'number' && Number.isInteger(value.resolvedPort) && value.resolvedPort > 0 && value.resolvedPort <= 65535)

  return protocolOk && addressOk && portOk && resolvedAddressOk && resolvedPortOk
}

function hasValidManagedPublicMode(value: DaemonServiceRuntime): boolean {
  const hostnameOk = value.to === undefined || (() => {
    try {
      normalizeServiceHostname(value.to)
      return true
    }
    catch {
      return false
    }
  })()
  const listenOk = value.listen === undefined || value.listen === false || isListenerTarget(value.listen)
  return hostnameOk && listenOk && !(value.to && value.listen !== undefined && value.listen !== false)
}

function isManagedEphemeralDefinition(value: DaemonServiceRuntime): value is DaemonServiceRuntime & PersistentServiceRecord {
  const generation = value.generation
  return isServiceUid(value.uid)
    && value.kind === 'managed'
    && value.persistence === 'ephemeral'
    && typeof generation === 'number'
    && Number.isInteger(generation)
    && generation > 0
    && typeof value.createdAt === 'string'
    && isNonEmptyString(value.cwd)
    && isNonEmptyStringArray(value.command)
    && (value.cwdKey === undefined || value.cwdKey === null || typeof value.cwdKey === 'string')
    && hasValidManagedPublicMode(value)
}

/**
 * Combines durable registry records with an optional uid-keyed daemon projection.
 * It intentionally accepts unknown status so callers can pass the pre-migration
 * daemon status shape; snapshots without services contribute no overlay.
 */
export function mergeServiceViews(
  records: readonly PersistentServiceRecord[],
  daemonStatus?: unknown,
): ServiceView[] {
  const views = new Map<ServiceUid, ServiceView>(records.map(record => [record.uid, { ...record }]))
  if (!isDaemonStatusCompatibility(daemonStatus))
    return sorted(views.values())

  for (const runtime of daemonStatus.services ?? []) {
    const persistent = views.get(runtime.uid)
    if (persistent) {
      views.set(runtime.uid, { ...persistent, ...runtime })
      continue
    }
    if (isManagedEphemeralDefinition(runtime))
      views.set(runtime.uid, { ...runtime })
  }
  return sorted(views.values())
}

function resolutionFor(tier: string, candidates: ServiceView[]): SelectorResolution {
  if (candidates.length === 0)
    return { kind: 'not-found' }
  if (candidates.length === 1)
    return { kind: 'match', service: candidates[0]! }
  return { kind: 'ambiguous', tier, services: candidates }
}

function uidPrefixCandidates(services: readonly ServiceView[], value: string): ServiceView[] {
  if (!/^[0-9a-f]{4,}$/i.test(value))
    return []
  const prefix = value.toLowerCase()
  return sorted(services.filter(service => service.uid.startsWith(prefix)))
}

function hostnameCandidates(services: readonly ServiceView[], value: string): ServiceView[] {
  try {
    const hostname = normalizeServiceHostname(value)
    return sorted(services.filter(service => service.to === hostname))
  }
  catch {
    return []
  }
}

function bareTokenCandidates(
  services: readonly ServiceView[],
  token: string,
  cwd?: string,
): { selector: string, services: ServiceView[] } | undefined {
  const port = Number(token)
  const tiers: Array<{ selector: string, services: ServiceView[] }> = [
    { selector: 'uid', services: uidPrefixCandidates(services, token) },
    { selector: 'id', services: sorted(services.filter(service => service.id === token)) },
    { selector: 'hostname', services: hostnameCandidates(services, token) },
    { selector: 'listen-port', services: Number.isInteger(port) && port > 0 && port <= 65535
      ? sorted(services.filter(service => service.listen !== false && service.listen?.resolvedPort === port))
      : [] },
    { selector: 'cwd-key', services: cwd === undefined
      ? []
      : sorted(services.filter(service => service.cwd === cwd && service.cwdKey === token)) },
  ]
  for (const tier of tiers) {
    if (tier.services.length > 0)
      return tier
  }
}

function bareTokenResolution(services: readonly ServiceView[], token: string, cwd?: string): SelectorResolution {
  const match = bareTokenCandidates(services, token, cwd)
  return match === undefined ? { kind: 'not-found' } : resolutionFor(match.selector, match.services)
}

function explicitMatches(services: readonly ServiceView[], selector: ServiceSelector): Array<{ selector: string, services: ServiceView[] }> {
  const matches: Array<{ selector: string, services: ServiceView[] }> = []
  if (selector.uid !== undefined)
    matches.push({ selector: 'uid', services: uidPrefixCandidates(services, selector.uid) })
  if (selector.id !== undefined)
    matches.push({ selector: 'id', services: sorted(services.filter(service => service.id === selector.id)) })
  if (selector.to !== undefined)
    matches.push({ selector: 'to', services: hostnameCandidates(services, selector.to) })
  if (selector.listenPort !== undefined) {
    matches.push({
      selector: 'listen-port',
      services: sorted(services.filter(service => service.listen !== false && service.listen?.resolvedPort === selector.listenPort)),
    })
  }
  if (selector.cwd !== undefined) {
    matches.push({
      selector: 'cwd',
      services: sorted(services.filter((service) => {
        if (service.cwd !== selector.cwd)
          return false
        return selector.cwdKey === undefined || service.cwdKey === selector.cwdKey
      })),
    })
  }
  return matches
}

/** Resolves a management target without prompts or array-order fallbacks. */
export function resolveServiceSelector(
  services: readonly ServiceView[],
  selector: ServiceSelector,
): SelectorResolution {
  const evidence = explicitMatches(services, selector)
  if (selector.token !== undefined)
    evidence.unshift(bareTokenCandidates(services, selector.token, selector.cwd) ?? { selector: 'token', services: [] })

  if (evidence.length === 0)
    return { kind: 'not-found' }
  if (evidence.length === 1 && selector.token !== undefined && evidence[0]!.selector !== 'token')
    return resolutionFor(evidence[0]!.selector, evidence[0]!.services)
  if (evidence.some(match => match.services.length === 0))
    return { kind: 'not-found' }

  const commonUids = new Set(evidence[0]!.services.map(service => service.uid))
  for (const match of evidence.slice(1)) {
    for (const uid of commonUids) {
      if (!match.services.some(service => service.uid === uid))
        commonUids.delete(uid)
    }
  }
  if (commonUids.size === 0)
    return { kind: 'conflict', matches: evidence }

  const candidates = sorted(services.filter(service => commonUids.has(service.uid)))
  return resolutionFor(evidence.length === 1 ? evidence[0]!.selector : 'intersection', candidates)
}
