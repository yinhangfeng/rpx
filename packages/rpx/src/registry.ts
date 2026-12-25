import type { RedirectRouteConfig } from './redirect'
import type { ScanOptions } from './scan'
import type { PersistentServiceRecord, ServiceClaim, ServiceUid } from './service-identity'
import type { BasicAuthConfig, ImgxOptions, LoadBalancerConfig, PathRewrite, ProxyFrom, ResolvedDependency, SelectorDependency, ServiceType, SiteRouteTemplate, StaticRouteConfig } from './types'
import * as fs from 'node:fs'
import * as fsp from 'node:fs/promises'
import * as path from 'node:path'
import * as process from 'node:process'
import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { listenerBindAddresses } from './dedicated-listeners'
import { DANGLING_SELECTOR_KINDS, hasDependentReferences, parseDependencySelector, resolveSelector } from './dependency-selectors'
import { chownToInvokingUser } from './file-owner'
import { claimsForService, generateServiceUid, isPinableDefinition, isServiceUid } from './service-identity'
import { debugLog } from './utils'

export interface RegistryEntry {
  uid?: ServiceUid
  kind?: 'managed' | 'static'
  persistence?: 'persistent' | 'ephemeral'
  id?: string
  from?: ProxyFrom
  to?: string
  path?: string
  pid?: number
  createdAt: string
  pathRewrites?: PathRewrite[]
  cleanUrls?: boolean
  changeOrigin?: boolean
  imgx?: boolean | ImgxOptions
  redirect?: string | RedirectRouteConfig
  scan?: boolean | ScanOptions
  static?: string | StaticRouteConfig
  auth?: BasicAuthConfig
  loadBalancer?: LoadBalancerConfig
  command?: string[]
  serviceType?: ServiceType
  cwd?: string
  /** Canonical-cwd identity marker, persisted with the record. */
  cwdKey?: string | null
  env?: Record<string, string>
  routes?: SiteRouteTemplate[]
  selfRegisters?: boolean
  idleTimeoutMs?: number
  /** `undefined` inherits the daemon machine default; `true`/`false` are explicit per-service choices. */
  checkCwdOnIdle?: boolean
  upstreamPort?: number
  /** Dashboard-picked upstream overlay; runtime only, never part of a definition. */
  pinnedUpstreamPort?: number
  generation?: number
  pendingReplacement?: PersistentServiceRecord['pendingReplacement']
  /** ISO timestamp recorded when the process becomes sleeping; cleared when it runs or the definition changes. */
  sleepingSinceAt?: string
  listen?: false | ListenerTarget
  /** Starting port for automatic listener allocation; not a claim or selector. */
  listenPortStart?: number
  /** Resolved service dependencies used for startup order and environment rendering. */
  dependsOn?: ResolvedDependency[]
  /** Dependency selectors that may resolve after registration. */
  dependsOnSelector?: SelectorDependency[]
  /** @deprecated Compatibility-only marker. Persistent records never store source. */
  source?: 'registry' | 'config'
}

/**
 * A definition the daemon supervises and persists: only these can carry
 * dependencies, and only these are offered as a dependency target.
 */
export function isPersistentManagedEntry(entry: Pick<RegistryEntry, 'kind' | 'persistence'>): boolean {
  return entry.kind === 'managed' && entry.persistence === 'persistent'
}

export interface ManagedRegistryEntry extends RegistryEntry {
  command: string[]
  cwd: string
  generation: number
}

export interface ListenerTarget {
  protocol?: 'http' | 'https'
  address?: string | 'auto'
  port?: number | 'auto' | 'upstream'
  resolvedAddress?: string
  resolvedPort?: number
  /**
   * Loopback address this listener actually bound next to its own address, so
   * consumers publish a localhost URL only when one exists. Runtime state, like
   * the two `resolved*` fields.
   */
  localAddress?: string
}

export interface ServiceRuntimeFields {
  from?: RegistryEntry['from']
  pid?: RegistryEntry['pid']
  to?: RegistryEntry['to']
  listen?: RegistryEntry['listen']
  /** Manual upstream choice; present-with-undefined clears a previous pin. */
  pinnedUpstreamPort?: RegistryEntry['pinnedUpstreamPort']
  sleepingSinceAt?: string
}

export interface RegistryTransactionOptions {
  dir?: string
  verbose?: boolean
  lockTimeoutMs?: number
  /** Providers run under the registry lock and must not wait for daemon control results. */
  externalClaims?: ServiceClaim[] | (() => Promise<ServiceClaim[]>)
  recordIO?: {
    chmod?: typeof fsp.chmod
    chown?: typeof chownToInvokingUser
    unlink?: typeof fsp.unlink
  }
}

export interface RegistryTransaction {
  readonly records: readonly PersistentServiceRecord[]
  create(record: PersistentServiceRecord): Promise<PersistentServiceRecord>
  createMany(records: PersistentServiceRecord[]): Promise<PersistentServiceRecord[]>
  applyManagedBatch(items: Array<{
    record: PersistentServiceRecord
    operation: 'create' | 'replace'
    expectedGeneration?: number
  }>, verifyPlan?: (records: readonly PersistentServiceRecord[]) => void): Promise<PersistentServiceRecord[]>
  replace(uid: ServiceUid, expectedGeneration: number, definition: PersistentServiceRecord, reservePrevious?: boolean): Promise<PersistentServiceRecord>
  commitReplacement(uid: ServiceUid, expectedGeneration: number): Promise<void>
  remove(uid: ServiceUid, expectedGeneration: number): Promise<void>
  restore(uid: ServiceUid, expectedGeneration: number, snapshot: PersistentServiceRecord): Promise<boolean>
  updateRuntime(uid: ServiceUid, expectedGeneration: number, runtime: ServiceRuntimeFields): Promise<PersistentServiceRecord>
  /**
   * Move dangling selector edges to resolved uid edges WITHOUT bumping
   * generation: promotion changes future spawn ordering/env, but must not
   * restart an already-running dependent.
   */
  promoteDependencies?(uid: ServiceUid, fields: { dependsOn?: import('./types').ResolvedDependency[], dependsOnSelector?: import('./types').SelectorDependency[] }): Promise<PersistentServiceRecord>
}

export interface WatchHandle {
  close: () => void
}

const DEPENDENCY_ALIAS_RE = /^[a-zA-Z0-9._-]{1,128}$/

function assertDependencyAlias(value: string | undefined): void {
  if (value === undefined)
    return
  if (!DEPENDENCY_ALIAS_RE.test(value))
    throw new Error(`invalid dependency alias: ${JSON.stringify(value)}`)
  if (value === 'dep')
    throw new Error('invalid dependency alias: "dep" is reserved')
}

/**
 * Validate dependency edges across all records:
 * uid existence, per-record alias uniqueness, dangling-selector storage
 * policy, and acyclicity of the effective graph.
 *
 * A dangling selector that currently resolves to MULTIPLE services is not a
 * storage error: the reference stays dangling (ambiguous) so later registry
 * changes cannot poison every write. Only uid edges and structural validity
 * are hard errors here. Ambiguity warnings are a presentation concern.
 */
export function validateDependencyEdges(records: readonly PersistentServiceRecord[]): void {
  const byUid = new Map(records.map(record => [record.uid, record]))
  const effective = new Map<ServiceUid, Set<ServiceUid>>()

  for (const record of records) {
    const edges = new Set<ServiceUid>()
    const aliases = new Set<string>()
    const resolved = record.dependsOn ?? []
    const dangling = record.dependsOnSelector ?? []

    const seenResolvedUids = new Set<ServiceUid>()
    for (const edge of resolved) {
      assertDependencyAlias(edge.alias)
      if (edge.alias) {
        if (aliases.has(edge.alias))
          throw new Error(`duplicate dependency alias ${JSON.stringify(edge.alias)} on ${record.uid}`)
        aliases.add(edge.alias)
      }
      if (!isServiceUid(edge.uid))
        throw new Error(`invalid dependsOn uid: ${JSON.stringify(edge.uid)} on ${record.uid}`)
      if (edge.uid === record.uid)
        throw new Error(`invalid self dependency on ${record.uid}`)
      if (!byUid.has(edge.uid))
        throw new Error(`dependsOn target ${edge.uid} is missing (from ${record.uid})`)
      if (seenResolvedUids.has(edge.uid))
        throw new Error(`duplicate dependsOn uid ${edge.uid} on ${record.uid}`)
      seenResolvedUids.add(edge.uid)
      edges.add(edge.uid)
    }

    const seenSelectors = new Set<string>()
    for (const entry of dangling) {
      assertDependencyAlias(entry.alias)
      if (entry.alias) {
        if (aliases.has(entry.alias))
          throw new Error(`duplicate dependency alias ${JSON.stringify(entry.alias)} on ${record.uid}`)
        aliases.add(entry.alias)
      }
      const parsed = parseDependencySelector(entry.selector)
      if (!DANGLING_SELECTOR_KINDS.has(parsed.kind))
        throw new Error(`dangling dependency selector not permitted for kind ${parsed.kind}: ${entry.selector} (on ${record.uid})`)
      const dedupeKey = `${parsed.kind}:${parsed.value}#${parsed.cwdKey ?? ''}`
      if (seenSelectors.has(dedupeKey))
        throw new Error(`duplicate dependsOnSelector ${entry.selector} on ${record.uid}`)
      seenSelectors.add(dedupeKey)

      // Only a UNIQUE current match participates in the effective graph.
      // Zero matches stays pending; multiple matches remain visibly dangling.
      const resolution = resolveSelector(records, parsed)
      if (resolution.kind === 'match' && resolution.record.uid) {
        if (resolution.record.uid === record.uid)
          throw new Error(`invalid self dependency on ${record.uid}`)
        edges.add(resolution.record.uid)
      }
    }

    effective.set(record.uid, edges)
  }

  const marks = new Map<ServiceUid, 0 | 1>()
  const visit = (uid: ServiceUid, trail: ServiceUid[]): void => {
    const mark = marks.get(uid)
    if (mark === 1)
      throw new Error(`dependency cycle detected: ${[...trail, uid].join(' -> ')}`)
    if (mark === 0)
      return
    marks.set(uid, 1)
    for (const target of effective.get(uid) ?? [])
      visit(target, [...trail, uid])
    marks.set(uid, 0)
  }
  for (const uid of effective.keys())
    visit(uid, [])
}

export interface WatchOptions {
  debounceMs?: number
  pollMs?: number
  verbose?: boolean
}

const ID_PATTERN = /^[a-zA-Z0-9._-]+$/
const UID_FILENAME_RE = /^[0-9a-f]{32}\.json$/
const LOCK_NAME = '.registry.lock'
const LOCK_OWNER_FILE = 'owner.pid'
const LOCK_TAKEOVER_DIR = '.takeover'
const activeRegistryTransactions = new AsyncLocalStorage<Set<string>>()

export function getRegistryDir(): string {
  return path.join(homedir(), '.stacks', 'rpx', 'registry.d')
}

export function isValidId(id: string): boolean {
  return typeof id === 'string' && id.length > 0 && id.length <= 128 && ID_PATTERN.test(id)
}

export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0)
    return false
  try {
    process.kill(pid, 0)
    return true
  }
  catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM'
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function isNonEmptyStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.length > 0
    && typeof value[0] === 'string' && value[0].length > 0
    && value.every(item => typeof item === 'string')
}

export function isListenerTarget(value: unknown): value is ListenerTarget {
  if (!isPlainObject(value))
    return false

  const protocolOk = value.protocol === undefined || value.protocol === 'http' || value.protocol === 'https'
  const addressOk = value.address === undefined
    || value.address === 'auto'
    || (typeof value.address === 'string' && value.address.length > 0)
  const portOk = value.port === undefined
    || value.port === 'auto'
    || value.port === 'upstream'
    || (typeof value.port === 'number' && Number.isInteger(value.port) && value.port > 0 && value.port <= 65535)
  const resolvedAddressOk = value.resolvedAddress === undefined
    || (typeof value.resolvedAddress === 'string' && value.resolvedAddress.length > 0)
  const resolvedPortOk = value.resolvedPort === undefined
    || (typeof value.resolvedPort === 'number' && Number.isInteger(value.resolvedPort) && value.resolvedPort > 0 && value.resolvedPort <= 65535)
  const localAddressOk = value.localAddress === undefined
    || (typeof value.localAddress === 'string' && value.localAddress.length > 0)

  return protocolOk && addressOk && portOk && resolvedAddressOk && resolvedPortOk && localAddressOk
}

function hasActiveListenerRoute(listen: RegistryEntry['listen'] | PersistentServiceRecord['listen']): boolean {
  return listen !== undefined && listen !== false
}

export function isManagedEntry(value: unknown): value is ManagedRegistryEntry {
  if (!value || typeof value !== 'object')
    return false
  const entry = value as Partial<RegistryEntry>
  return isNonEmptyStringArray(entry.command) && typeof entry.cwd === 'string' && entry.cwd.length > 0
}

function hasUpstream(value: { from?: ProxyFrom, static?: string | StaticRouteConfig }): boolean {
  return (typeof value.from === 'string' && value.from.length > 0)
    || (Array.isArray(value.from) && value.from.length > 0)
    || typeof value.static === 'string'
    || (!!value.static && typeof value.static === 'object' && typeof value.static.dir === 'string')
}

function hasRouteTarget(value: { to?: string, listen?: RegistryEntry['listen'] | PersistentServiceRecord['listen'] }): boolean {
  const hasDomainRoute = typeof value.to === 'string' && value.to.length > 0
  const hasListenerRoute = hasActiveListenerRoute(value.listen)
  return (hasDomainRoute || hasListenerRoute) && !(hasDomainRoute && hasListenerRoute)
}

function commonFieldValidation(value: Partial<PersistentServiceRecord> & Pick<Partial<RegistryEntry>, 'source'>): boolean {
  const pidOk = value.pid === undefined
    || (typeof value.pid === 'number' && Number.isInteger(value.pid) && value.pid > 0)
  const pathOk = value.path === undefined || typeof value.path === 'string'
  const envOk = value.env === undefined
    || (isPlainObject(value.env) && Object.values(value.env).every(item => typeof item === 'string'))
  const idleOk = value.idleTimeoutMs === undefined
    || (typeof value.idleTimeoutMs === 'number' && Number.isFinite(value.idleTimeoutMs) && value.idleTimeoutMs >= 0)
  const checkCwdOk = value.checkCwdOnIdle === undefined || typeof value.checkCwdOnIdle === 'boolean'
  const sleepingSinceOk = value.sleepingSinceAt === undefined || typeof value.sleepingSinceAt === 'string'
  const routesOk = value.routes === undefined || (Array.isArray(value.routes) && value.routes.every(route => route && typeof route.portEnv === 'string'))
  const selfRegistersOk = value.selfRegisters === undefined || typeof value.selfRegisters === 'boolean'
  const serviceTypeOk = value.serviceType === undefined || value.serviceType === 'web' || value.serviceType === 'api'
  const upstreamPortOk = value.upstreamPort === undefined
    || (typeof value.upstreamPort === 'number' && Number.isInteger(value.upstreamPort) && value.upstreamPort > 0 && value.upstreamPort <= 65535)
  const pinnedUpstreamPortOk = value.pinnedUpstreamPort === undefined
    || (typeof value.pinnedUpstreamPort === 'number' && Number.isInteger(value.pinnedUpstreamPort) && value.pinnedUpstreamPort > 0 && value.pinnedUpstreamPort <= 65535)
  const listenPortStartOk = value.listenPortStart === undefined
    || (typeof value.listenPortStart === 'number' && Number.isInteger(value.listenPortStart) && value.listenPortStart >= 1024 && value.listenPortStart <= 65535)
  const listenOk = value.listen === undefined || value.listen === false || isListenerTarget(value.listen)
  const dependsOnOk = value.dependsOn === undefined
    || (Array.isArray(value.dependsOn) && value.dependsOn.every(item => item && typeof item.uid === 'string'))
  const dependsOnSelectorOk = value.dependsOnSelector === undefined
    || (Array.isArray(value.dependsOnSelector) && value.dependsOnSelector.every(item => item && typeof item.selector === 'string'))

  return pidOk && pathOk && envOk && idleOk && checkCwdOk && sleepingSinceOk && routesOk && selfRegistersOk && serviceTypeOk && upstreamPortOk && pinnedUpstreamPortOk && listenPortStartOk && listenOk && dependsOnOk && dependsOnSelectorOk
}

function isValidEntry(value: unknown): value is RegistryEntry {
  if (!isPlainObject(value))
    return false
  const entry = value as Partial<RegistryEntry>
  if (typeof entry.id !== 'string' || !isValidId(entry.id))
    return false
  if (typeof entry.createdAt !== 'string')
    return false
  if (!commonFieldValidation(entry))
    return false
  if (entry.source !== undefined && entry.source !== 'registry' && entry.source !== 'config')
    return false
  if (isManagedEntry(entry))
    return isValidManagedEntry(entry)

  if (!hasUpstream(entry))
    return false
  return hasRouteTarget(entry)
}

function isValidManagedEntry(value: Partial<RegistryEntry>): value is ManagedRegistryEntry {
  const generationOk = typeof value.generation === 'number'
    && Number.isInteger(value.generation)
    && value.generation > 0
  return (
    typeof value.id === 'string'
      && isValidId(value.id)
      && typeof value.createdAt === 'string'
      && isNonEmptyStringArray(value.command)
      && typeof value.cwd === 'string'
      && value.cwd.length > 0
      && commonFieldValidation(value)
      && generationOk
      && !(value.to && hasActiveListenerRoute(value.listen))
  )
}

function isValidPersistentRecord(value: unknown): value is PersistentServiceRecord {
  if (!isPlainObject(value))
    return false

  const record = value as Partial<PersistentServiceRecord>
  if ('source' in record)
    return false
  if (!isServiceUid(record.uid))
    return false
  if (record.id !== undefined && !isValidId(record.id))
    return false
  if (record.kind !== 'managed' && record.kind !== 'static')
    return false
  if (record.persistence !== 'persistent' && record.persistence !== 'ephemeral')
    return false
  if (typeof record.createdAt !== 'string')
    return false
  if (typeof record.generation !== 'number' || !Number.isInteger(record.generation) || record.generation <= 0)
    return false
  if (!commonFieldValidation(record))
    return false
  if (record.pendingReplacement !== undefined) {
    const pending = record.pendingReplacement
    if (!isPlainObject(pending) || !isPlainObject(pending.previous) || pending.previous.pendingReplacement !== undefined
      || !isValidPersistentRecord(pending.previous) || pending.previous.uid !== record.uid || pending.previous.generation !== record.generation - 1) return false
  }

  if (record.kind === 'managed') {
    return (
      isNonEmptyStringArray(record.command)
        && typeof record.cwd === 'string'
        && record.cwd.length > 0
        && !(record.to && hasActiveListenerRoute(record.listen))
    )
  }

  return record.serviceType === undefined && hasUpstream(record) && hasRouteTarget(record)
}

export function isRoutableEntry(entry: RegistryEntry): boolean {
  if (!hasUpstream(entry))
    return false
  return hasRouteTarget(entry)
}

function recordPath(dir: string, uid: ServiceUid): string {
  if (!isServiceUid(uid))
    throw new Error(`invalid registry uid: ${JSON.stringify(uid)}`)
  return path.join(dir, `${uid}.json`)
}

function lockPath(dir: string): string {
  return path.join(dir, LOCK_NAME)
}

function lockOwnerPath(dir: string): string {
  return path.join(lockPath(dir), LOCK_OWNER_FILE)
}

async function sleep(ms: number): Promise<void> {
  await new Promise(resolve => setTimeout(resolve, ms))
}

async function assertNoSymlink(target: string, label: string): Promise<void> {
  const stats = await fsp.lstat(target).catch((err) => {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT')
      return null
    throw err
  })
  if (stats?.isSymbolicLink())
    throw new Error(`${label} cannot be a symlink: ${target}`)
}

async function ensureRegistryDir(dir: string): Promise<void> {
  await assertNoSymlink(dir, 'registry dir')
  await fsp.mkdir(dir, { recursive: true, mode: 0o700 })
  await fsp.chmod(dir, 0o700)
  await chownToInvokingUser(dir)
}

async function canonicalizeRegistryDir(dir: string): Promise<string> {
  const absoluteDir = path.resolve(dir)
  await ensureRegistryDir(absoluteDir)
  try {
    return await fsp.realpath(absoluteDir)
  }
  catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT')
      return absoluteDir
    throw err
  }
}

async function withRegistryLock<T>(dir: string, fn: () => Promise<T>, timeoutMs = 5000): Promise<T> {
  await ensureRegistryDir(dir)
  const target = lockPath(dir)
  const owner = lockOwnerPath(dir)
  const deadline = Date.now() + timeoutMs
  let ownerPid = 0

  while (true) {
    if (Date.now() >= deadline)
      throw new Error(`registry lock timed out after ${timeoutMs}ms: ${target}; owner ${ownerPid > 0 ? ownerPid : 'unknown'}`)
    let acquired = false
    try {
      await fsp.mkdir(target, { mode: 0o700 })
      acquired = true
      try {
        await fsp.chmod(target, 0o700)
        await chownToInvokingUser(target)
        await fsp.writeFile(owner, `${process.pid}\n`, { encoding: 'utf8', mode: 0o600, flag: 'w' })
        await chownToInvokingUser(owner)
        return await fn()
      }
      finally {
        await fsp.rm(target, { recursive: true, force: true }).catch(() => {})
      }
    }
    catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      if (acquired || code !== 'EEXIST')
        throw err
      await assertNoSymlink(target, 'registry lock')
      const rawOwner = (await fsp.readFile(owner, 'utf8').catch(() => '')).trim()
      ownerPid = /^\d+$/.test(rawOwner) && Number.isSafeInteger(Number(rawOwner)) ? Number(rawOwner) : 0
      if (ownerPid > 0 && !isPidAlive(ownerPid)) {
        // A contender may only remove a stale lock after atomically claiming the
        // existing lock directory. This prevents a second contender from deleting
        // the first contender's newly-created lock after it wins the recovery race.
        const takeover = path.join(target, LOCK_TAKEOVER_DIR)
        try {
          await fsp.mkdir(takeover, { mode: 0o700 })
        }
        catch (takeoverErr) {
          const takeoverCode = (takeoverErr as NodeJS.ErrnoException).code
          if (takeoverCode === 'ENOENT')
            continue
          if (takeoverCode !== 'EEXIST')
            throw takeoverErr
          await sleep(10)
          continue
        }

        const confirmedOwnerPid = Number.parseInt(await fsp.readFile(owner, 'utf8').catch(() => ''), 10)
        if (confirmedOwnerPid > 0 && !isPidAlive(confirmedOwnerPid))
          await fsp.rm(target, { recursive: true, force: true }).catch(() => {})
        else
          await fsp.rm(takeover, { recursive: true, force: true }).catch(() => {})
        continue
      }
      await sleep(10)
    }
  }
}

function warnIgnoredRegistryFile(dir: string, name: string, reason: string, verbose?: boolean): void {
  const message = `ignoring registry file ${path.join(dir, name)}: ${reason}`
  debugLog('registry', message, verbose)
  console.warn(`[rpx registry] ${message}`)
}

function sortRecords(records: PersistentServiceRecord[]): PersistentServiceRecord[] {
  return [...records].sort((left, right) => {
    const leftKey = left.id ?? left.uid
    const rightKey = right.id ?? right.uid
    return leftKey.localeCompare(rightKey)
  })
}

function registryEntryFromRecord(record: PersistentServiceRecord): RegistryEntry {
  return {
    ...record,
    ...(record.kind === 'managed' ? { serviceType: record.serviceType ?? 'web' } : {}),
    // This is a legacy presentation field only. The uid record deliberately
    // has no source semantics.
    source: record.kind === 'managed' ? 'registry' : undefined,
  }
}

function compatToPersistentRecord(entry: RegistryEntry, uid: ServiceUid): PersistentServiceRecord {
  const kind = isManagedEntry(entry) ? 'managed' : 'static'
  return {
    uid,
    kind,
    persistence: 'persistent',
    id: entry.id,
    from: entry.from,
    to: entry.to,
    path: entry.path,
    pid: entry.pid,
    createdAt: entry.createdAt,
    pathRewrites: entry.pathRewrites,
    cleanUrls: entry.cleanUrls,
    changeOrigin: entry.changeOrigin,
    imgx: entry.imgx,
    redirect: entry.redirect,
    scan: entry.scan,
    static: entry.static,
    auth: entry.auth,
    loadBalancer: entry.loadBalancer,
    command: entry.command,
    ...(kind === 'managed' ? { serviceType: entry.serviceType ?? 'web' } : {}),
    cwd: entry.cwd,
    env: entry.env,
    routes: entry.routes,
    selfRegisters: entry.selfRegisters,
    idleTimeoutMs: entry.idleTimeoutMs,
    checkCwdOnIdle: entry.checkCwdOnIdle,
    upstreamPort: entry.upstreamPort,
    listenPortStart: entry.listenPortStart,
    dependsOn: entry.dependsOn,
    dependsOnSelector: entry.dependsOnSelector,
    generation: entry.generation ?? 1,
    listen: entry.listen,
    sleepingSinceAt: entry.sleepingSinceAt,
  }
}

function clearResolvedListener(listen: PersistentServiceRecord['listen']): PersistentServiceRecord['listen'] {
  if (listen === undefined || listen === false)
    return listen
  return {
    ...listen,
    resolvedAddress: undefined,
    resolvedPort: undefined,
    localAddress: undefined,
  }
}

function stripRuntimeFields(record: PersistentServiceRecord): PersistentServiceRecord {
  if (record.kind !== 'managed')
    return record
  return {
    ...record,
    from: undefined,
    pid: undefined,
    sleepingSinceAt: undefined,
    pinnedUpstreamPort: undefined,
  }
}

function managedDefinitionFingerprint(record: PersistentServiceRecord): string {
  const { source: _source, ...definition } = stripRuntimeFields(record) as PersistentServiceRecord & Pick<RegistryEntry, 'source'>
  return JSON.stringify({
    ...definition,
    uid: '',
    generation: 0,
    createdAt: '',
    listen: clearResolvedListener(definition.listen),
  })
}

function sameListenerContract(left: PersistentServiceRecord['listen'], right: PersistentServiceRecord['listen']): boolean {
  if (left === undefined || left === false || right === undefined || right === false)
    return left === right
  return (left.protocol ?? 'https') === (right.protocol ?? 'https')
    && (left.address ?? 'auto') === (right.address ?? 'auto')
    && (left.port ?? 'auto') === (right.port ?? 'auto')
}

function normalizeDefinitionListener(
  current: PersistentServiceRecord['listen'],
  requested: PersistentServiceRecord['listen'],
): PersistentServiceRecord['listen'] {
  if (requested === undefined || requested === false)
    return requested
  if (current !== undefined && current !== false && sameListenerContract(current, requested)) {
    return {
      ...requested,
      resolvedAddress: current.resolvedAddress,
      resolvedPort: current.resolvedPort,
    }
  }
  if (current === undefined || current === false)
    return clearResolvedListener(requested)
  return clearResolvedListener(requested)
}

function claimsForRecord(record: PersistentServiceRecord): ServiceClaim[] {
  const claims = claimsForService(record)
  if (record.listen !== undefined && record.listen !== false) {
    const protocol = record.listen.protocol ?? 'https'
    const address = record.listen.resolvedAddress
    ?? (typeof record.listen.address === 'string' && record.listen.address !== 'auto' ? record.listen.address : undefined)
    const port = record.listen.resolvedPort
    ?? (typeof record.listen.port === 'number' ? record.listen.port : undefined)
    // The listener also occupies its loopback alias, so claim every address it
    // binds: two LAN listeners on different addresses still collide on
    // 127.0.0.1:<port>.
    if (address && port !== undefined) {
      for (const host of listenerBindAddresses({ resolvedAddress: address, port: record.listen.port })) {
        if (!claims.some(claim => claim.kind === 'listener' && claim.protocol === protocol && claim.address === host && claim.port === port))
          claims.push({ kind: 'listener', protocol, address: host, port })
      }
    }
  }
  return claims
}

function claimKey(claim: ServiceClaim): string {
  if (claim.kind === 'listener')
    return `listener:${claim.protocol}:${claim.address}:${claim.port}`
  return `${claim.kind}:${claim.value}`
}

function assertUniqueClaims(
  candidate: PersistentServiceRecord,
  records: readonly PersistentServiceRecord[],
  externalClaims: readonly ServiceClaim[] = [],
  excludeUid?: ServiceUid,
): void {
  const seen = new Map<string, string>()

  for (const record of records) {
    if (excludeUid && record.uid === excludeUid)
      continue
    for (const claim of [...claimsForRecord(record), ...(record.pendingReplacement ? claimsForRecord(record.pendingReplacement.previous) : [])])
      seen.set(claimKey(claim), record.uid)
  }

  for (const claim of externalClaims)
    seen.set(claimKey(claim), 'external')

  for (const claim of claimsForRecord(candidate)) {
    const key = claimKey(claim)
    const owner = seen.get(key)
    if (owner)
      throw new Error(`registry claim conflict on ${key} with ${owner}`)
  }
}

async function writePersistentRecord(record: PersistentServiceRecord, dir: string, verbose?: boolean, io: RegistryTransactionOptions['recordIO'] = {}): Promise<void> {
  if (!isValidPersistentRecord(record))
    throw new Error(`invalid persistent registry record: ${JSON.stringify(record)}`)

  await ensureRegistryDir(dir)
  const finalPath = recordPath(dir, record.uid)
  await assertNoSymlink(finalPath, 'registry entry')
  const tmpPath = path.join(dir, `.${record.uid}.tmp.${process.pid}.${randomUUID()}`)

  try {
    const handle = await fsp.open(tmpPath, 'wx', 0o600)
    try {
      await handle.writeFile(JSON.stringify(record, null, 2), 'utf8')
    }
    finally {
      await handle.close()
    }
    await (io.chmod ?? fsp.chmod)(tmpPath, 0o600)
    await (io.chown ?? chownToInvokingUser)(tmpPath)
    debugLog('registry', `publishing entry ${record.uid} → ${finalPath}`, verbose)
    await fsp.rename(tmpPath, finalPath)
  }
  catch (err) {
    await fsp.unlink(tmpPath).catch(() => {})
    throw err
  }
}

async function removePersistentRecord(uid: ServiceUid, dir: string, verbose?: boolean, io: RegistryTransactionOptions['recordIO'] = {}): Promise<void> {
  const target = recordPath(dir, uid)
  try {
    await (io.unlink ?? fsp.unlink)(target)
    debugLog('registry', `removed entry ${uid}`, verbose)
  }
  catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT')
      throw err
  }
}

async function readPersistentRecordByUid(uid: ServiceUid, dir: string, verbose?: boolean): Promise<PersistentServiceRecord | null> {
  const target = recordPath(dir, uid)
  try {
    await assertNoSymlink(target, 'registry entry')
    const raw = await fsp.readFile(target, 'utf8')
    const parsed = JSON.parse(raw)
    if (!isValidPersistentRecord(parsed)) {
      warnIgnoredRegistryFile(dir, `${uid}.json`, 'record failed validation', verbose)
      return null
    }
    if (parsed.uid !== uid) {
      warnIgnoredRegistryFile(dir, `${uid}.json`, `filename uid ${uid} does not match payload uid ${parsed.uid}`, verbose)
      return null
    }
    return parsed
  }
  catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code === 'ENOENT')
      return null
    if (err instanceof SyntaxError) {
      warnIgnoredRegistryFile(dir, `${uid}.json`, 'invalid JSON', verbose)
      return null
    }
    throw err
  }
}

async function readPersistentRecords(dir: string = getRegistryDir(), verbose?: boolean): Promise<PersistentServiceRecord[]> {
  await assertNoSymlink(dir, 'registry dir')
  let names: string[]
  try {
    names = await fsp.readdir(dir)
  }
  catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT')
      return []
    throw err
  }

  const out: PersistentServiceRecord[] = []
  for (const name of names) {
    if (!name.endsWith('.json'))
      continue
    if (!UID_FILENAME_RE.test(name)) {
      warnIgnoredRegistryFile(dir, name, 'filename is not a service uid', verbose)
      continue
    }
    const uid = name.slice(0, -'.json'.length) as ServiceUid
    const record = await readPersistentRecordByUid(uid, dir, verbose)
    if (record)
      out.push(record)
  }
  return sortRecords(out)
}

function findRecordById(records: readonly PersistentServiceRecord[], id: string): PersistentServiceRecord | undefined {
  return records.find(record => record.id === id)
}

/**
 * Run `fn` in a fresh registry-transaction context.
 *
 * `Bun.serve` handlers can inherit the async context that existed when the
 * server was created, and a dedicated listener is created while a registry
 * transaction is open — so every request it later serves would look like it is
 * already inside a transaction and any write would be rejected as nested. A
 * request boundary is not a transaction, so it starts clean here.
 */
export function runOutsideRegistryTransaction<T>(fn: () => Promise<T>): Promise<T> {
  return activeRegistryTransactions.run(new Set(), fn)
}

export async function withRegistryTransaction<T>(
  options: RegistryTransactionOptions,
  operation: (transaction: RegistryTransaction) => Promise<T>,
): Promise<T> {
  const dir = await canonicalizeRegistryDir(options.dir ?? getRegistryDir())
  const verbose = options.verbose
  const parentTransactions = activeRegistryTransactions.getStore()
  if (parentTransactions?.has(dir))
    throw new Error(`nested registry transaction is not allowed for ${dir}`)

  return activeRegistryTransactions.run(new Set([...(parentTransactions ?? []), dir]), () => withRegistryLock(dir, async () => {
    const externalClaims = typeof options.externalClaims === 'function' ? await options.externalClaims() : options.externalClaims ?? []
    const state = new Map<ServiceUid, PersistentServiceRecord>(
      (await readPersistentRecords(dir, verbose)).map(record => [record.uid, record]),
    )

    const currentRecords = () => sortRecords([...state.values()])

    const assertDependencyIntegrity = (prospective?: PersistentServiceRecord, replaceUid?: ServiceUid): void => {
      const records = currentRecords()
      const effective = replaceUid
        ? records.map(item => item.uid === replaceUid ? prospective! : item)
        : prospective
        ? [...records, prospective]
        : records
      try {
        validateDependencyEdges(effective)
      }
      catch (error) {
        throw new Error(`dependency validation failed: ${(error as Error).message}`)
      }
    }

    const transaction: RegistryTransaction = {
      get records() {
        return currentRecords()
      },

      async create(record) {
        if (!isValidPersistentRecord(record))
          throw new Error(`invalid persistent registry record: ${JSON.stringify(record)}`)
        if (state.has(record.uid))
          throw new Error(`registry entry already exists for uid ${record.uid}`)
        assertUniqueClaims(record, currentRecords(), externalClaims)
        assertDependencyIntegrity(record)
        await writePersistentRecord(record, dir, verbose, options.recordIO)
        state.set(record.uid, record)
        return record
      },

      async createMany(records) {
        const next = currentRecords()
        const seen = new Set<ServiceUid>()
        for (const record of records) {
          if (!isValidPersistentRecord(record))
            throw new Error(`invalid persistent registry record: ${JSON.stringify(record)}`)
          if (state.has(record.uid) || seen.has(record.uid))
            throw new Error(`registry entry already exists for uid ${record.uid}`)
          assertUniqueClaims(record, next, externalClaims)
          next.push(record)
          seen.add(record.uid)
        }
        validateDependencyEdges(next)
        const written: PersistentServiceRecord[] = []
        try {
          for (const record of records) {
            await writePersistentRecord(record, dir, verbose, options.recordIO)
            written.push(record)
            state.set(record.uid, record)
          }
        }
        catch (error) {
          const rollbackErrors: Error[] = []
          const survivingUids: ServiceUid[] = []
          for (const record of written) {
            try {
              await removePersistentRecord(record.uid, dir, verbose, options.recordIO)
              state.delete(record.uid)
            }
            catch (cause) {
              survivingUids.push(record.uid)
              rollbackErrors.push(new Error(`rollback failed for uid ${record.uid}`, { cause }))
            }
          }
          if (rollbackErrors.length)
            throw new AggregateError([error, ...rollbackErrors], `registry batch rollback failed; surviving uids: ${survivingUids.join(', ')}`, { cause: error })
          throw error
        }
        return records
      },

      async applyManagedBatch(items, verifyPlan) {
        const before = new Map(state)
        const next = currentRecords()
        const final: PersistentServiceRecord[] = []
        const seen = new Set<ServiceUid>()
        for (const item of items) {
          const requested = item.record
          if (requested.kind !== 'managed' || requested.persistence !== 'persistent' || !isValidPersistentRecord(requested))
            throw new Error('managed config batch requires persistent managed records')
          if (seen.has(requested.uid))
            throw new Error(`registry batch contains duplicate uid ${requested.uid}`)
          seen.add(requested.uid)

          const current = state.get(requested.uid)
          if (item.operation === 'create') {
            if (current)
              throw new Error(`registry entry already exists for uid ${requested.uid}`)
            final.push(requested)
            next.push(requested)
            continue
          }

          if (!current)
            throw new Error(`registry entry ${requested.uid} is missing`)
          if (item.expectedGeneration === undefined || current.generation !== item.expectedGeneration)
            throw new Error(`stale persistent replace for ${requested.uid}: generation mismatch`)
          if (current.pendingReplacement)
            throw new Error('service replacement is already pending')
          const replacement: PersistentServiceRecord = {
            ...stripRuntimeFields(requested),
            uid: current.uid,
            kind: 'managed',
            persistence: 'persistent',
            createdAt: current.createdAt,
            generation: current.generation + 1,
            listen: normalizeDefinitionListener(current.listen, requested.listen),
            // A port picked in the dashboard is a user decision, not part of the
            // config file: re-applying a batch must not silently drop it — unless
            // the new definition can no longer carry a single-backend pin.
            pinnedUpstreamPort: isPinableDefinition(requested) ? current.pinnedUpstreamPort : undefined,
            pendingReplacement: undefined,
          }
          if (!isValidPersistentRecord(replacement))
            throw new Error(`invalid persistent registry record: ${JSON.stringify(replacement)}`)
          const index = next.findIndex(record => record.uid === current.uid)
          next[index] = replacement
          final.push(replacement)
        }

        const finalUids = new Set(final.map(record => record.uid))
        const stableRecords = next.filter(record => !finalUids.has(record.uid))
        const plannedClaims = new Map<string, ServiceUid>()
        for (const record of final) {
          assertUniqueClaims(record, stableRecords, externalClaims)
          for (const claim of claimsForRecord(record)) {
            const key = claimKey(claim)
            const owner = plannedClaims.get(key)
            if (owner && owner !== record.uid)
              throw new Error(`registry claim conflict on ${key} with ${owner}`)
            plannedClaims.set(key, record.uid)
          }
        }
        verifyPlan?.(next)
        validateDependencyEdges(next)

        const written: ServiceUid[] = []
        try {
          for (const record of final) {
            await writePersistentRecord(record, dir, verbose, options.recordIO)
            written.push(record.uid)
            state.set(record.uid, record)
          }
        }
        catch (error) {
          const rollbackErrors: Error[] = []
          for (const uid of written.reverse()) {
            const previous = before.get(uid)
            try {
              if (previous) {
                await writePersistentRecord(previous, dir, verbose, options.recordIO)
                state.set(uid, previous)
              }
              else {
                await removePersistentRecord(uid, dir, verbose, options.recordIO)
                state.delete(uid)
              }
            }
            catch (cause) {
              rollbackErrors.push(new Error(`rollback failed for uid ${uid}`, { cause }))
            }
          }
          if (rollbackErrors.length)
            throw new AggregateError([error, ...rollbackErrors], 'registry managed batch rollback failed', { cause: error })
          throw error
        }
        return final
      },

      async replace(uid, expectedGeneration, definition, reservePrevious = false) {
        const current = state.get(uid)
        if (!current)
          throw new Error(`registry entry ${uid} is missing`)
        if (current.generation !== expectedGeneration)
          throw new Error(`stale persistent replace for ${uid}: generation mismatch`)
        if (current.pendingReplacement) throw new Error('service replacement is already pending')

        const next: PersistentServiceRecord = {
          ...stripRuntimeFields(definition),
          uid,
          kind: definition.kind,
          persistence: definition.persistence,
          createdAt: current.createdAt,
          generation: expectedGeneration + 1,
          listen: normalizeDefinitionListener(current.listen, definition.listen),
          // Keep a dashboard-picked upstream only while the new definition can
          // still carry one (single backend, no explicit fixed port).
          pinnedUpstreamPort: isPinableDefinition(definition) ? current.pinnedUpstreamPort : undefined,
          pendingReplacement: reservePrevious ? { previous: current } : undefined,
        }
        if (!isValidPersistentRecord(next))
          throw new Error(`invalid persistent registry record: ${JSON.stringify(next)}`)
        assertUniqueClaims(next, currentRecords(), externalClaims, uid)
        assertDependencyIntegrity(next, uid)
        await writePersistentRecord(next, dir, verbose, options.recordIO)
        state.set(uid, next)
        return next
      },

      async commitReplacement(uid, expectedGeneration) {
        const current = state.get(uid)
        if (!current || current.generation !== expectedGeneration || !current.pendingReplacement) return
        const { pendingReplacement: _pending, ...next } = current
        await writePersistentRecord(next, dir, verbose, options.recordIO)
        state.set(uid, next)
      },

      async restore(uid, expectedGeneration, snapshot) {
        const current = state.get(uid)
        if (!current || current.generation !== expectedGeneration) return false
        if (snapshot.uid !== uid || !isValidPersistentRecord(snapshot)) throw new Error('invalid registry rollback snapshot')
        const restored = { ...snapshot, generation: expectedGeneration + 1 }
        assertUniqueClaims(restored, currentRecords(), externalClaims, uid)
        assertDependencyIntegrity(restored, uid)
        await writePersistentRecord(restored, dir, verbose, options.recordIO)
        state.set(uid, restored)
        return true
      },

      async remove(uid, expectedGeneration) {
        const current = state.get(uid)
        if (!current)
          return
        if (current.generation !== expectedGeneration)
          throw new Error(`stale persistent remove for ${uid}: generation mismatch`)
        if (current.pendingReplacement) throw new Error('service replacement is already pending')
        // Transaction-level deletion protection: a service referenced by a
        // uid edge or a currently-resolvable selector cannot be removed. The
        // CLI check runs before daemon detach; this closes the TOCTOU window
        // and protects internal removal paths (reaper, GC).
        const dependents = hasDependentReferences(uid, currentRecords())
        if (dependents.length > 0)
          throw new Error(`cannot remove ${uid}: referenced by ${dependents.map(dep => dep.slice(0, 8)).join(', ')}`)
        await removePersistentRecord(uid, dir, verbose)
        state.delete(uid)
      },

      async updateRuntime(uid, expectedGeneration, runtime) {
        const current = state.get(uid)
        if (!current)
          throw new Error(`registry entry ${uid} is missing`)
        if (current.generation !== expectedGeneration)
          throw new Error(`stale persistent runtime update for ${uid}: generation mismatch`)

        const next: PersistentServiceRecord = {
          ...current,
          from: runtime.from,
          pid: runtime.pid,
          to: runtime.to ?? current.to,
          listen: runtime.listen ?? current.listen,
          // `sleepingSinceAt` is a partial field: absent leaves it untouched,
          // an explicit value (including undefined) overwrites/clears it.
          ...('sleepingSinceAt' in runtime ? { sleepingSinceAt: runtime.sleepingSinceAt } : {}),
          // Same partial semantics for the manual upstream pin: `null`-ish
          // absence keeps the current value, an explicit undefined clears it.
          ...('pinnedUpstreamPort' in runtime ? { pinnedUpstreamPort: runtime.pinnedUpstreamPort } : {}),
        }
        if (!isValidPersistentRecord(next))
          throw new Error(`invalid persistent runtime update for ${uid}`)
        assertUniqueClaims(next, currentRecords(), externalClaims, uid)
        assertDependencyIntegrity(next, uid)
        await writePersistentRecord(next, dir, verbose, options.recordIO)
        state.set(uid, next)
        return next
      },

      async promoteDependencies(uid, fields) {
        const current = state.get(uid)
        if (!current)
          throw new Error(`registry entry ${uid} is missing`)
        const next: PersistentServiceRecord = {
          ...current,
          dependsOn: fields.dependsOn ?? current.dependsOn,
          dependsOnSelector: fields.dependsOnSelector ?? current.dependsOnSelector,
        }
        if (!isValidPersistentRecord(next))
          throw new Error(`invalid persistent registry record: ${JSON.stringify(next)}`)
        assertUniqueClaims(next, currentRecords(), externalClaims, uid)
        assertDependencyIntegrity(next, uid)
        await writePersistentRecord(next, dir, verbose, options.recordIO)
        state.set(uid, next)
        return next
      },
    }

    return await operation(transaction)
  }, options.lockTimeoutMs))
}

export async function createPersistentService(
  record: PersistentServiceRecord,
  options: RegistryTransactionOptions = {},
): Promise<PersistentServiceRecord> {
  return withRegistryTransaction(options, transaction => transaction.create(record))
}

export async function replacePersistentService(
  uid: ServiceUid,
  expectedGeneration: number,
  definition: PersistentServiceRecord,
  options: RegistryTransactionOptions = {},
): Promise<PersistentServiceRecord> {
  return withRegistryTransaction(options, transaction => transaction.replace(uid, expectedGeneration, definition))
}

export async function removePersistentService(
  uid: ServiceUid,
  expectedGeneration: number,
  options: RegistryTransactionOptions = {},
): Promise<void> {
  return withRegistryTransaction(options, transaction => transaction.remove(uid, expectedGeneration))
}

export async function updatePersistentRuntime(
  uid: ServiceUid,
  expectedGeneration: number,
  runtime: ServiceRuntimeFields,
  options: RegistryTransactionOptions = {},
): Promise<PersistentServiceRecord> {
  return withRegistryTransaction(options, transaction => transaction.updateRuntime(uid, expectedGeneration, runtime))
}

export async function readAll(dir: string = getRegistryDir(), verbose?: boolean): Promise<RegistryEntry[]> {
  return (await readPersistentRecords(dir, verbose)).map(registryEntryFromRecord)
}

export async function readEntry(id: string, dir: string = getRegistryDir(), verbose?: boolean): Promise<RegistryEntry | null> {
  if (isServiceUid(id)) {
    await assertNoSymlink(dir, 'registry dir')
    const byUid = await readPersistentRecordByUid(id, dir, verbose)
    return byUid ? registryEntryFromRecord(byUid) : null
  }
  if (!isValidId(id))
    throw new Error(`invalid registry id: ${JSON.stringify(id)}`)
  const records = await readPersistentRecords(dir, verbose)
  const record = findRecordById(records, id)
  return record ? registryEntryFromRecord(record) : null
}

export async function writeEntry(entry: RegistryEntry, dir: string = getRegistryDir(), verbose?: boolean): Promise<void> {
  const id = entry.id
  if (id === undefined)
    throw new Error('legacy registry entries require id')
  if (!isValidEntry(entry))
    throw new Error(`invalid registry entry: ${JSON.stringify(entry)}`)

  await withRegistryTransaction({ dir, verbose }, async (transaction) => {
    const current = findRecordById(transaction.records, id)
    const uid = current?.uid ?? generateServiceUid()
    const record = compatToPersistentRecord(entry, uid)
    if (current) {
      await transaction.replace(current.uid, current.generation, {
        ...record,
        uid: current.uid,
        createdAt: current.createdAt,
        generation: current.generation,
      })
      return
    }
    await transaction.create(record)
  })
}

export async function removeEntry(id: string, dir: string = getRegistryDir(), verbose?: boolean): Promise<void> {
  if (!isValidId(id))
    throw new Error(`invalid registry id: ${JSON.stringify(id)}`)
  await withRegistryTransaction({ dir, verbose }, async (transaction) => {
    const current = findRecordById(transaction.records, id)
    if (current)
      await transaction.remove(current.uid, current.generation)
  })
}

function validateManagedDefinition(entry: RegistryEntry): asserts entry is ManagedRegistryEntry {
  if (!isManagedEntry(entry) || !isValidManagedEntry({ ...entry, generation: entry.generation ?? 1 }))
    throw new Error(`invalid managed entry: ${JSON.stringify(entry)}`)
}

export async function upsertManagedEntry(entry: RegistryEntry, dir: string = getRegistryDir(), verbose?: boolean): Promise<RegistryEntry> {
  const id = entry.id
  if (id === undefined)
    throw new Error('legacy managed entries require id')
  validateManagedDefinition(entry)

  return withRegistryTransaction({ dir, verbose }, async (transaction) => {
    const current = findRecordById(transaction.records, id)
    if (current && current.kind !== 'managed')
      throw new Error(`managed upsert requires --replace semantics for legacy entry ${entry.id}`)

    const uid = current?.uid ?? generateServiceUid()
    const requested = stripRuntimeFields(compatToPersistentRecord({
      ...entry,
      source: entry.source ?? 'registry',
      generation: current?.generation ?? entry.generation ?? 1,
    }, uid))

    if (current && managedDefinitionFingerprint(current) === managedDefinitionFingerprint(requested))
      return registryEntryFromRecord(current)

    const next = current
      ? await transaction.replace(current.uid, current.generation, {
      ...requested, uid: current.uid, createdAt: current.createdAt, generation: current.generation,
    })
      : await transaction.create(requested)
    return registryEntryFromRecord(next)
  })
}

export async function replaceWithManagedEntry(entry: RegistryEntry, dir: string = getRegistryDir(), verbose?: boolean): Promise<RegistryEntry> {
  const id = entry.id
  if (id === undefined)
    throw new Error('legacy managed entries require id')
  validateManagedDefinition(entry)
  return withRegistryTransaction({ dir, verbose }, async (transaction) => {
    const current = findRecordById(transaction.records, id)
    if (current?.kind === 'managed')
      throw new Error(`managed entry ${entry.id} must be updated instead of replaced`)

    const uid = current?.uid ?? generateServiceUid()
    const definition = stripRuntimeFields(compatToPersistentRecord({
      ...entry, source: entry.source ?? 'registry', generation: 1,
    }, uid))
    const next = current
      ? await transaction.replace(current.uid, current.generation, {
      ...definition, uid: current.uid, createdAt: current.createdAt, generation: current.generation,
    })
      : await transaction.create(definition)
    return registryEntryFromRecord(next)
  })
}

export async function replaceWithLegacyEntry(entry: RegistryEntry, replace = false, dir: string = getRegistryDir(), verbose?: boolean): Promise<void> {
  const id = entry.id
  if (id === undefined)
    throw new Error('legacy registry entries require id')
  if (!isValidEntry(entry) || isManagedEntry(entry))
    throw new Error(`invalid legacy registry entry: ${JSON.stringify(entry)}`)

  await withRegistryTransaction({ dir, verbose }, async (transaction) => {
    const current = findRecordById(transaction.records, id)
    if (current?.kind === 'managed' && !replace)
      throw new Error(`legacy write requires --replace semantics for managed entry ${entry.id}`)

    const uid = current?.uid ?? generateServiceUid()
    const record = compatToPersistentRecord(entry, uid)
    if (current) {
      await transaction.replace(current.uid, current.generation, {
        ...record, uid: current.uid, createdAt: current.createdAt, generation: current.generation,
      })
      return
    }
    await transaction.create(record)
  })
}

export async function restoreRegistryEntry(
  id: string,
  snapshot: RegistryEntry | undefined,
  expectedGeneration: number,
  dir: string = getRegistryDir(),
  verbose?: boolean,
): Promise<void> {
  if (!isValidId(id))
    throw new Error(`invalid registry id: ${JSON.stringify(id)}`)
  await withRegistryTransaction({ dir, verbose }, async (transaction) => {
    const current = findRecordById(transaction.records, id)
    if (!current || current.generation !== expectedGeneration)
      throw new Error(`cannot restore ${id}: generation changed during rollback`)

    if (!snapshot) {
      await transaction.remove(current.uid, current.generation)
      return
    }

    const definition = compatToPersistentRecord(snapshot, current.uid)
    await transaction.replace(current.uid, current.generation, {
      ...definition, uid: current.uid, createdAt: current.createdAt, generation: current.generation,
    })
  })
}

export async function updateManagedRuntime(
  id: string,
  runtime: { generation: number } & ServiceRuntimeFields,
  dir: string = getRegistryDir(),
  verbose?: boolean,
): Promise<RegistryEntry> {
  if (!isValidId(id))
    throw new Error(`invalid registry id: ${JSON.stringify(id)}`)
  return withRegistryTransaction({ dir, verbose }, async (transaction) => {
    const current = findRecordById(transaction.records, id)
    if (!current || current.kind !== 'managed')
      throw new Error(`managed entry ${JSON.stringify(id)} is missing`)
    return registryEntryFromRecord(await transaction.updateRuntime(current.uid, runtime.generation, runtime))
  })
}

export async function removeManagedEntry(id: string, generation: number, dir: string = getRegistryDir(), verbose?: boolean): Promise<void> {
  if (!isValidId(id))
    throw new Error(`invalid registry id: ${JSON.stringify(id)}`)
  await withRegistryTransaction({ dir, verbose }, async (transaction) => {
    const current = findRecordById(transaction.records, id)
    if (!current)
      return
    if (current.kind !== 'managed')
      throw new Error(`entry ${JSON.stringify(id)} is not managed`)
    await transaction.remove(current.uid, generation)
  })
}

export async function gcStaleEntries(dir: string = getRegistryDir(), verbose?: boolean): Promise<number> {
  const entries = await readAll(dir, verbose)
  let removed = 0

  for (const entry of entries) {
    if (entry.pid === undefined)
      continue
    if (!isPidAlive(entry.pid)) {
      debugLog('registry', `GC: pid ${entry.pid} for ${entry.id ?? entry.uid} is dead`, verbose)
      if (isManagedEntry(entry) && entry.uid)
        await updatePersistentRuntime(entry.uid, entry.generation ?? 1, {}, { dir, verbose }).catch(() => {})
      else if (entry.uid)
        await removePersistentService(entry.uid, entry.generation ?? 1, { dir, verbose }).catch(() => {})
      removed++
    }
  }

  return removed
}

export function watchRegistry(
  onChange: (entries: RegistryEntry[]) => void | Promise<void>,
  opts: WatchOptions & { dir?: string } = {},
): WatchHandle {
  const dir = opts.dir ?? getRegistryDir()
  const debounceMs = opts.debounceMs ?? 100
  const pollMs = opts.pollMs ?? Math.max(debounceMs * 2, 250)
  const verbose = opts.verbose

  try {
    if (fs.lstatSync(dir).isSymbolicLink())
      throw new Error(`registry dir cannot be a symlink: ${dir}`)
  }
  catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT')
      throw err
  }
  fs.mkdirSync(dir, { recursive: true })

  let pending: ReturnType<typeof setTimeout> | null = null
  let closed = false
  let lastSignature: string | null = null
  let pollInFlight = false

  const signatureFor = (entries: RegistryEntry[]): string =>
  JSON.stringify(
    entries
      .map(entry => ({
      uid: entry.uid,
      id: entry.id,
      from: entry.from,
      to: entry.to,
      path: entry.path,
      pid: entry.pid,
      pathRewrites: entry.pathRewrites,
      cleanUrls: entry.cleanUrls,
      changeOrigin: entry.changeOrigin,
      imgx: entry.imgx,
      redirect: entry.redirect,
      scan: entry.scan,
      static: entry.static,
      loadBalancer: entry.loadBalancer,
      command: entry.command,
      cwd: entry.cwd,
      env: entry.env,
      routes: entry.routes,
      selfRegisters: entry.selfRegisters,
      idleTimeoutMs: entry.idleTimeoutMs,
      checkCwdOnIdle: entry.checkCwdOnIdle,
      upstreamPort: entry.upstreamPort,
      generation: entry.generation,
      listen: entry.listen,
      source: entry.source,
    }))
      .sort((left, right) => (left.id ?? left.uid ?? '').localeCompare(right.id ?? right.uid ?? '')),
  )

  const fire = () => {
    pending = null
    if (closed)
      return
    readAll(dir, verbose)
      .then((entries) => {
      lastSignature = signatureFor(entries)
      return onChange(entries)
    })
      .catch((err) => {
      debugLog('registry', `watcher onChange failed: ${err}`, verbose)
    })
  }

  const schedule = () => {
    if (closed)
      return
    if (pending)
      clearTimeout(pending)
    pending = setTimeout(fire, debounceMs)
  }

  const poll = () => {
    if (closed || pollInFlight)
      return
    pollInFlight = true
    readAll(dir, verbose)
      .then((entries) => {
      const signature = signatureFor(entries)
      if (signature !== lastSignature)
        schedule()
    })
      .catch((err) => {
      debugLog('registry', `watcher poll failed: ${err}`, verbose)
    })
      .finally(() => {
      pollInFlight = false
    })
  }

  const pollInterval = setInterval(poll, pollMs)
  const watcher = fs.watch(dir, { persistent: true }, (_eventType, filename) => {
    if (filename && filename.startsWith('.') && filename.includes('.tmp.'))
      return
    schedule()
  })

  watcher.on('error', (err) => {
    debugLog('registry', `watcher error: ${err}`, verbose)
  })

  schedule()

  return {
    close: () => {
      closed = true
      if (pending)
        clearTimeout(pending)
      clearInterval(pollInterval)
      watcher.close()
    },
  }
}
