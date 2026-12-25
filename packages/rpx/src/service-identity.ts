import type { ServiceType } from './types'
import { randomBytes } from 'node:crypto'

/**
 * Whether a definition can carry a dashboard upstream pin: exactly one backend
 * and no explicit fixed upstream port. A pin is a runtime overlay, not part of
 * the definition; replacing the definition with a multi-route or fixed-port
 * shape must drop it.
 */
export function isPinableDefinition(input: {
  upstreamPort?: number
  selfRegisters?: boolean
  listen?: false | unknown
  routes?: readonly unknown[]
}): boolean {
  return input.upstreamPort === undefined
    && input.selfRegisters !== true
    && input.listen !== false
    && (input.routes === undefined || input.routes.length === 1)
}

export type ServiceUid = string
export type ServiceKind = 'managed' | 'static'
export type ServicePersistence = 'persistent' | 'ephemeral'
export type ServiceLifecycleState = 'sleeping' | 'starting' | 'running' | 'failed' | 'active'

export interface ServiceIdentity {
  uid: ServiceUid
  id?: string
  to?: string
  cwd?: string
  cwdKey?: string | null
}

export type DefinitionLocator = 
| { kind: 'uid', value: string }
| { kind: 'id', value: string }
| { kind: 'hostname', value: string }
| { kind: 'listener', protocol: 'http' | 'https', address: string, port: number }
| { kind: 'cwd-key', cwd: string, marker: string | null }

export type ServiceClaim = 
| { kind: 'id' | 'hostname' | 'cwd-key', value: string }
| { kind: 'listener', protocol: 'http' | 'https', address: string, port: number }

export interface ManagedServiceDefinition {
  uid: ServiceUid
  kind: 'managed'
  persistence: ServicePersistence
  id?: string
  to?: string
  cwd: string
  cwdKey?: string | null
  command: string[]
  serviceType?: ServiceType
  env?: Record<string, string>
  idleTimeoutMs?: number
  /** `undefined` inherits the daemon machine default (`daemon.checkCwdOnIdle`). */
  checkCwdOnIdle?: boolean
  upstreamPort?: number
  routes?: import('./types').SiteRouteTemplate[]
  selfRegisters?: boolean
  listen?: false | import('./registry').ListenerTarget
  dependsOn?: import('./types').ResolvedDependency[]
  dependsOnSelector?: import('./types').SelectorDependency[]
}

export interface StaticServiceDefinition {
  uid: ServiceUid
  kind: 'static'
  persistence: ServicePersistence
  id?: string
  to?: string
  cwd?: string
  cwdKey?: string | null
  from?: import('./types').ProxyFrom
  path?: string
  pathRewrites?: import('./types').PathRewrite[]
  cleanUrls?: boolean
  changeOrigin?: boolean
  imgx?: boolean | import('./types').ImgxOptions
  redirect?: string | import('./redirect').RedirectRouteConfig
  scan?: boolean | import('./scan').ScanOptions
  static?: string | import('./types').StaticRouteConfig
  auth?: import('./types').BasicAuthConfig
  loadBalancer?: import('./types').LoadBalancerConfig
}

export interface PersistentServiceRecord {
  uid: ServiceUid
  kind: ServiceKind
  persistence: ServicePersistence
  id?: string
  to?: string
  cwd?: string
  cwdKey?: string | null
  from?: import('./types').ProxyFrom
  path?: string
  pathRewrites?: import('./types').PathRewrite[]
  cleanUrls?: boolean
  changeOrigin?: boolean
  imgx?: boolean | import('./types').ImgxOptions
  redirect?: string | import('./redirect').RedirectRouteConfig
  scan?: boolean | import('./scan').ScanOptions
  static?: string | import('./types').StaticRouteConfig
  auth?: import('./types').BasicAuthConfig
  loadBalancer?: import('./types').LoadBalancerConfig
  command?: string[]
  serviceType?: ServiceType
  env?: Record<string, string>
  idleTimeoutMs?: number
  /** `undefined` inherits the daemon machine default (`daemon.checkCwdOnIdle`). */
  checkCwdOnIdle?: boolean
  upstreamPort?: number
  /**
   * Dashboard-picked upstream, a runtime overlay on {@link upstreamPort}. It is
   * stripped on definition replace and excluded from change detection, so
   * re-registering a pinned service does not restart it.
   */
  pinnedUpstreamPort?: number
  routes?: import('./types').SiteRouteTemplate[]
  selfRegisters?: boolean
  listen?: false | import('./registry').ListenerTarget
  /** Starting port for automatic listener allocation; not a claim or selector. */
  listenPortStart?: number
  /** Runtime projection retained with the persistent definition for PID-GC. */
  pid?: number
  /** ISO timestamp recorded when the process becomes sleeping; cleared when it runs or the definition changes. */
  sleepingSinceAt?: string
  generation: number
  createdAt: string
  pendingReplacement?: { previous: PersistentServiceRecord }
  dependsOn?: import('./types').ResolvedDependency[]
  dependsOnSelector?: import('./types').SelectorDependency[]
}

export function generateServiceUid(
  randomBytesFn: (size: number) => Buffer = size => randomBytes(size),
): ServiceUid {
  return randomBytesFn(16).toString('hex')
}

export function isServiceUid(value: unknown): value is ServiceUid {
  return typeof value === 'string' && /^[0-9a-f]{32}$/.test(value)
}

const HOSTNAME_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i

export function normalizeServiceHostname(value: string): string {
  const trimmed = value.replace(/\.$/, '')
  const lower = trimmed.toLowerCase()
  if (lower.length === 0 || lower.length > 253)
    throw new Error(`invalid hostname: ${JSON.stringify(value)}`)
  for (const label of lower.split('.')) {
    if (!HOSTNAME_LABEL_RE.test(label))
      throw new Error(`invalid hostname label: ${JSON.stringify(label)} (from ${JSON.stringify(value)})`)
  }
  return lower
}

export function normalizeCwdKey(cwd: string, marker?: string | null): string | null {
  if (marker === undefined)
    return null
  if (marker === null)
    return cwd
  return JSON.stringify([cwd.length, cwd, marker])
}

interface ServiceForClaims {
  uid: string
  kind: string
  persistence?: string
  id?: string
  to?: string
  cwd?: string
  cwdKey?: string | null
  from?: unknown
  listen?:
  | false
  | {
    protocol?: string
    address?: string | 'auto'
    port?: number | 'auto' | 'upstream'
    resolvedAddress?: string
    resolvedPort?: number
  }
  | undefined
}

export function claimsForService(service: ServiceForClaims): ServiceClaim[] {
  const claims: ServiceClaim[] = []
  if (service.to) {
    claims.push({ kind: 'hostname', value: normalizeServiceHostname(service.to) })
  }
  if (service.id) {
    claims.push({ kind: 'id', value: service.id })
  }
  if (service.cwd && service.cwdKey !== undefined) {
    claims.push({ kind: 'cwd-key', value: normalizeCwdKey(service.cwd, service.cwdKey)! })
  }
  if (
    service.listen
      && service.listen.resolvedAddress
      && service.listen.resolvedPort !== undefined
  ) {
    claims.push({
      kind: 'listener',
      protocol: (service.listen.protocol as 'http' | 'https') ?? 'https',
      address: service.listen.resolvedAddress,
      port: service.listen.resolvedPort,
    })
  }
  return claims
}

interface DefinitionLike {
  uid?: string
  id?: string
  to?: string
  listen?:
  | false
  | {
    protocol?: string
    address?: string | 'auto'
    port?: number | 'auto' | 'upstream'
    resolvedAddress?: string
    resolvedPort?: number
  }
  | undefined
  cwd?: string
  cwdKey?: string | null
}

export function definitionLocator(input: DefinitionLike): DefinitionLocator | null {
  if (input.uid)
    return { kind: 'uid', value: input.uid }
  if (input.id)
    return { kind: 'id', value: input.id }
  if (input.to)
    return { kind: 'hostname', value: normalizeServiceHostname(input.to) }
  if (
    input.listen
      && input.listen.resolvedAddress
      && input.listen.resolvedPort !== undefined
  ) {
    return {
      kind: 'listener',
      protocol: (input.listen.protocol as 'http' | 'https') ?? 'https',
      address: input.listen.resolvedAddress,
      port: input.listen.resolvedPort,
    }
  }
  if (input.cwd && input.cwdKey !== undefined) {
    const marker = input.cwdKey === null ? null : input.cwdKey
    return { kind: 'cwd-key', cwd: input.cwd, marker }
  }
  return null
}
