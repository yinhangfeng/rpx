import type { DaemonRuntimeStatus } from './daemon-control'
import type { NormalizedManagedServiceInput } from './managed-site'
import type { ListenerTarget } from './registry'
import type { DefinitionLocator, PersistentServiceRecord, ServiceClaim, ServiceUid } from './service-identity'
import * as fsp from 'node:fs/promises'
import { join } from 'node:path'
import { daemonStatePath, readDaemonState, readEphemeralClaims, waitForControlResult, writeControlRequest } from './daemon-control'
import { isPidAlive, withRegistryTransaction } from './registry'
import { definitionLocator, generateServiceUid, normalizeCwdKey, normalizeServiceHostname } from './service-identity'

export interface NormalizedStaticServiceInput {
  id?: string
  to?: string
  cwd?: string
  cwdKey?: string | null
  from?: PersistentServiceRecord['from']
  path?: string
  pathRewrites?: PersistentServiceRecord['pathRewrites']
  cleanUrls?: boolean
  changeOrigin?: boolean
  imgx?: PersistentServiceRecord['imgx']
  static?: PersistentServiceRecord['static']
  auth?: PersistentServiceRecord['auth']
  loadBalancer?: PersistentServiceRecord['loadBalancer']
  listen?: false | ListenerTarget
  pid?: number
}

export type DefinitionCommand = 
| { verb: 'register' | 'start', force: boolean, uid?: ServiceUid, input: NormalizedManagedServiceInput }
| { verb: 'register-static', force: boolean, uid?: ServiceUid, input: NormalizedStaticServiceInput }

export interface DefinitionCommandResult {
  ok: boolean
  uid?: ServiceUid
  action?: 'created' | 'unchanged' | 'updated' | 'started'
  restarted?: boolean
  changedFields?: string[]
  code?: string
  message?: string
}

export interface ConfigBatchResult {
  ok: boolean
  results: DefinitionCommandResult[]
  failedIndex?: number
}

export interface ManagedBatchCommitItem {
  record: PersistentServiceRecord
  operation: 'create' | 'replace'
  expectedGeneration?: number
}

export interface ManagedBatchCommitOptions {
  /** Do not contact a daemon while registering a sleeping config batch. */
  offline?: boolean
  /** Validate planner assumptions against the final in-transaction registry view. */
  verifyPlan?: (records: readonly PersistentServiceRecord[]) => void
}

export interface ServiceCommandSnapshot {
  services: Array<Pick<PersistentServiceRecord, 'uid' | 'generation'> & { state?: string }>
  externalClaims: ServiceClaim[]
}

export interface ServiceCommandDeps {
  registryDir: string
  rpxDir?: string
  snapshot?: () => Promise<ServiceCommandSnapshot>
  control?: (request: { action: 'start' | 'restart' | 'reconcile' | 'create-ephemeral', uid?: ServiceUid, generation?: number, definition?: NormalizedManagedServiceInput }) => Promise<{ ok: boolean, code?: string, message?: string }>
  beforeRestart?: (change: { uid: ServiceUid, changedFields: string[] }) => void
  generateUid?: () => ServiceUid
  now?: () => string
}

const CHANGED_FIELDS = [
  'kind', 'serviceType', 'id', 'to', 'from', 'path', 'pathRewrites', 'cleanUrls', 'changeOrigin', 'imgx', 'static', 'auth', 'loadBalancer',
  'cwd', 'cwdKey', 'command', 'env', 'idleTimeoutMs', 'checkCwdOnIdle', 'upstreamPort', 'routes', 'selfRegisters', 'listen',
  'dependsOn', 'dependsOnSelector',
] as const

function equal(left: unknown, right: unknown): boolean { return JSON.stringify(left) === JSON.stringify(right) }

function isIdentityFree(input: NormalizedManagedServiceInput): boolean {
  return definitionLocator(input) === null
}

function hasPersistentIdentity(input: NormalizedStaticServiceInput, uid?: ServiceUid): boolean {
  return uid !== undefined
    || input.id !== undefined
    || input.to !== undefined
    || (input.listen !== undefined && input.listen !== false && (typeof input.listen.port === 'number' || input.listen.resolvedPort !== undefined))
    || (input.cwd !== undefined && input.cwdKey !== undefined)
}

function locatorMatches(record: PersistentServiceRecord, locator: DefinitionLocator): boolean {
  if (locator.kind === 'uid') return record.uid === locator.value
  if (locator.kind === 'id') return record.id === locator.value
  if (locator.kind === 'hostname') return record.to === locator.value
  if (locator.kind === 'listener') {
    const listen = record.listen
    return listen !== false && listen !== undefined
      && (listen.protocol ?? 'https') === locator.protocol
      && (listen.resolvedAddress ?? listen.address) === locator.address
      && (listen.resolvedPort ?? listen.port) === locator.port
  }
  return record.cwd === locator.cwd && normalizeCwdKey(record.cwd ?? '', record.cwdKey) === normalizeCwdKey(locator.cwd, locator.marker)
}

/** Locate a definition using the same highest-priority identity rules as force. */
export function findDefinitionRecord(
  records: readonly PersistentServiceRecord[],
  input: Pick<NormalizedManagedServiceInput, 'id' | 'to' | 'cwd' | 'cwdKey' | 'listen'>,
  uid?: ServiceUid,
): PersistentServiceRecord | undefined {
  const locator = definitionLocator({ ...input, uid })
  return locator ? records.find(record => locatorMatches(record, locator)) : undefined
}

function managedRecord(uid: ServiceUid, input: NormalizedManagedServiceInput, createdAt: string): PersistentServiceRecord {
  return { ...input, uid, kind: 'managed', persistence: 'persistent', generation: 1, createdAt }
}

function staticRecord(uid: ServiceUid, input: NormalizedStaticServiceInput, createdAt: string): PersistentServiceRecord {
  return { ...input, to: input.to ? normalizeServiceHostname(input.to) : undefined, uid, kind: 'static', persistence: 'persistent', generation: 1, createdAt }
}

function definitionValue(field: typeof CHANGED_FIELDS[number], value: PersistentServiceRecord): unknown {
  if (field === 'from' && value.kind === 'managed') return undefined
  if (field !== 'listen' || value.listen === undefined || value.listen === false) return value[field]
  const { resolvedAddress: _resolvedAddress, resolvedPort: _resolvedPort, localAddress: _localAddress, ...requested } = value.listen
  return requested
}

function comparableFieldValue(field: typeof CHANGED_FIELDS[number], value: PersistentServiceRecord): unknown {
  const raw = definitionValue(field, value)
  // Dependency edges are sets: compare in a canonical order so merely
  // reordering declarations does not trigger a restart.
  if (field === 'dependsOn' && Array.isArray(raw))
    return [...raw].sort((a, b) => a.uid.localeCompare(b.uid) || (a.alias ?? '').localeCompare(b.alias ?? ''))
  if (field === 'dependsOnSelector' && Array.isArray(raw))
    return [...raw].sort((a, b) => a.selector.localeCompare(b.selector) || (a.alias ?? '').localeCompare(b.alias ?? ''))
  return raw
}

function changedFields(current: PersistentServiceRecord, requested: PersistentServiceRecord): string[] {
  return CHANGED_FIELDS.filter(field => !equal(comparableFieldValue(field, current), comparableFieldValue(field, requested)))
}

/** Persist an approved config plan without lifecycle control requests. */
export async function commitManagedConfigBatch(
  items: readonly ManagedBatchCommitItem[],
  deps: ServiceCommandDeps,
  options: ManagedBatchCommitOptions = {},
): Promise<DefinitionCommandResult[]> {
  let snapshot: ServiceCommandSnapshot
  try {
    snapshot = options.offline
      ? { services: [], externalClaims: [] }
      : await (deps.snapshot ?? (() => defaultSnapshot(deps)))()
  }
  catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    throw new Error(`dependency_failed: service command dependency failed: ${message}`)
  }
  const requiresListenerClaims = items.some(item => !!item.record.listen && typeof (item.record.listen.resolvedPort ?? item.record.listen.port) === 'number')
  const previous = new Map(items
    .filter(item => item.operation === 'replace')
    .map(item => [item.record.uid, undefined as PersistentServiceRecord | undefined]))
  try {
    const committed = await withRegistryTransaction({
      dir: deps.registryDir,
      externalClaims: options.offline
        ? snapshot.externalClaims
        : () => currentExternalClaims(deps, snapshot, requiresListenerClaims),
    }, async (transaction) => {
      for (const item of items) {
        if (item.operation === 'replace')
          previous.set(item.record.uid, transaction.records.find(record => record.uid === item.record.uid))
      }
      const mutations = items.filter(item => {
        if (item.operation === 'create')
          return true
        const current = previous.get(item.record.uid)
        return !current || changedFields(current, item.record).length > 0
      })
      if (mutations.length === 0)
        options.verifyPlan?.(transaction.records)
      const written = mutations.length ? await transaction.applyManagedBatch(mutations, options.verifyPlan) : []
      const byUid = new Map(written.map(record => [record.uid, record]))
      return items.map(item => byUid.get(item.record.uid) ?? previous.get(item.record.uid)!)
    })
    return committed.map(record => {
      const before = previous.get(record.uid)
      if (!before)
        return { ok: true, uid: record.uid, action: 'created' as const }
      const changed = changedFields(before, record)
      return { ok: true, uid: record.uid, action: changed.length ? 'updated' as const : 'unchanged' as const, ...(changed.length ? { changedFields: changed } : {}) }
    })
  }
  catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (/claim conflict|conflict/.test(message))
      throw new Error(`claim_conflict: ${message}`)
    throw new Error(`mutation_failed: ${message}`)
  }
}

async function daemonStateIsAbsent(rpxDir: string): Promise<boolean> {
  try {
    await fsp.access(daemonStatePath(rpxDir))
    return false
  }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true
    throw error
  }
}

async function defaultSnapshot(deps: ServiceCommandDeps): Promise<ServiceCommandSnapshot> {
  if (!deps.rpxDir) return { services: [], externalClaims: [] }
  const state = await readDaemonState(deps.rpxDir)
  if (!state) {
    if (await daemonStateIsAbsent(deps.rpxDir)) return { services: [], externalClaims: [] }
    throw new Error('daemon state is invalid')
  }
  if (!state.onDemand || !isPidAlive(state.pid)) return { services: [], externalClaims: [] }
  const controlDir = join(deps.rpxDir, 'control.d')
  const request = await writeControlRequest({ controlDir, daemonInstanceId: state.instanceId, action: 'status' })
  const result = await waitForControlResult(request, controlDir, { timeoutMs: 1000 })
  if (result.outcome !== 'applied' || !result.status)
    throw new Error(result.error?.message ?? 'daemon rejected status snapshot')
  const status: DaemonRuntimeStatus = result.status
  return {
    services: (status?.services ?? []).map(service => ({ uid: service.uid, generation: service.generation, state: service.state })),
    externalClaims: [],
  }
}

async function currentExternalClaims(deps: ServiceCommandDeps, snapshot: ServiceCommandSnapshot, requiresListenerClaims: boolean): Promise<ServiceClaim[]> {
  if (!deps.rpxDir) return snapshot.externalClaims
  const state = await readDaemonState(deps.rpxDir)
  if (!state) {
    if (await daemonStateIsAbsent(deps.rpxDir)) return snapshot.externalClaims
    throw new Error('daemon state is invalid')
  }
  if (!state.onDemand || !isPidAlive(state.pid)) return snapshot.externalClaims
  const claims = await readEphemeralClaims(deps.rpxDir, state.instanceId).catch(error => {
    if (requiresListenerClaims) throw error
    return null
  })
  if (!claims && requiresListenerClaims) throw new Error('live daemon ephemeral listener claims are unavailable')
  return [...snapshot.externalClaims, ...(claims?.claims ?? []).map(claim => ({ kind: 'listener' as const, protocol: claim.protocol, address: claim.address, port: claim.port }))]
}

async function defaultControl(deps: ServiceCommandDeps, request: Parameters<NonNullable<ServiceCommandDeps['control']>>[0]): Promise<{ ok: boolean, code?: string, message?: string }> {
  if (!deps.rpxDir) return { ok: false, code: 'daemon_unavailable', message: 'rpxDir is required for daemon control' }
  const state = await readDaemonState(deps.rpxDir)
  if (!state?.onDemand || !isPidAlive(state.pid)) return { ok: false, code: 'daemon_unavailable', message: 'on-demand daemon is not running' }
  const controlDir = join(deps.rpxDir, 'control.d')
  const controlRequest = request.action === 'create-ephemeral'
    ? await writeControlRequest({ controlDir, daemonInstanceId: state.instanceId, action: request.action, definition: request.definition! })
    : await writeControlRequest({ controlDir, daemonInstanceId: state.instanceId, action: request.action, uid: request.uid!, generation: request.generation! })
  const startupTimeout = state.startupTimeoutMs
  const timeoutMs = request.action !== 'reconcile' && typeof startupTimeout === 'number' && Number.isFinite(startupTimeout) && startupTimeout > 0 ? startupTimeout + 10_000 : 5000
  const result = await waitForControlResult(controlRequest, controlDir, { timeoutMs })
  return result.outcome === 'applied' ? { ok: true } : { ok: false, code: result.error?.code, message: result.error?.message }
}

function failed(code: string, message: string, uid?: ServiceUid): DefinitionCommandResult { return { ok: false, code, message, uid } }

export async function executeDefinitionCommand(command: DefinitionCommand, deps: ServiceCommandDeps): Promise<DefinitionCommandResult> {
  const input = command.input
  if (command.verb === 'register' && !command.uid && isIdentityFree(command.input))
    return failed('persistent_identity_required', 'persistent managed definitions require identity')
  if (command.verb === 'register-static' && !hasPersistentIdentity(input, command.uid))
    return failed('persistent_identity_required', 'persistent static definitions require identity')
  if (command.verb === 'start' && !command.uid && isIdentityFree(command.input)) {
    let control
    try {
      control = await (deps.control ?? (request => defaultControl(deps, request)))({ action: 'create-ephemeral', definition: command.input })
    }
    catch (error) {
      return failed('dependency_failed', `service command dependency failed: ${error instanceof Error ? error.message : String(error)}`)
    }
    return control.ok ? { ok: true, action: 'started' } : failed(control.code ?? 'launch_failed', control.message ?? 'failed to create ephemeral service')
  }

  let snapshot: ServiceCommandSnapshot
  try {
    snapshot = await (deps.snapshot ?? (() => defaultSnapshot(deps)))()
  }
  catch (error) {
    return failed('dependency_failed', `service command dependency failed: ${error instanceof Error ? error.message : String(error)}`)
  }
  const locator = definitionLocator({ ...input, uid: command.uid })
  let persisted: PersistentServiceRecord | undefined
  let previous: PersistentServiceRecord | undefined
  let changed: string[] = []
  let action: DefinitionCommandResult['action']
  let shouldStart = false
  let shouldRestart = false

  try {
    await withRegistryTransaction({ dir: deps.registryDir, externalClaims: () => currentExternalClaims(deps, snapshot, !!input.listen && typeof (input.listen.resolvedPort ?? input.listen.port) === 'number') }, async transaction => {
      const current = locator ? transaction.records.find(record => locatorMatches(record, locator)) : undefined
      if (command.uid && !current) throw new Error('uid_not_found')
      if (current && !command.force) throw new Error('claim_conflict')

      const requested = command.verb === 'register-static'
        ? staticRecord(current?.uid ?? (deps.generateUid ?? generateServiceUid)(), input, deps.now?.() ?? new Date().toISOString())
        : managedRecord(current?.uid ?? (deps.generateUid ?? generateServiceUid)(), command.input, deps.now?.() ?? new Date().toISOString())
      if (current && !command.uid && current.id !== requested.id) throw new Error('uid_required_for_rename')

      if (!current) {
        persisted = await transaction.create(requested)
        changed = CHANGED_FIELDS.filter(field => requested[field] !== undefined)
        action = 'created'
        shouldStart = command.verb === 'start'
        return
      }

      if (command.verb !== 'register-static' && current.kind !== 'managed' && !command.force) throw new Error('claim_conflict')
      changed = changedFields(current, requested)
      if (changed.length === 0) {
        persisted = current
        action = 'unchanged'
      }
      else {
        previous = current
        persisted = await transaction.replace(current.uid, current.generation, requested, snapshot.services.some(service => service.uid === current.uid) || command.verb === 'start')
        action = 'updated'
      }
      const runtime = snapshot.services.find(service => service.uid === current.uid)
      const running = runtime?.state === 'running' || runtime?.state === 'starting'
      shouldRestart = changed.length > 0 && running && persisted.kind === 'managed'
      shouldStart = command.verb === 'start' && persisted.kind === 'managed' && !running
    })
  }
  catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (message === 'uid_not_found') return failed('uid_not_found', 'no persistent definition exists for uid')
    if (message === 'uid_required_for_rename') return failed('uid_required_for_rename', 'renaming a persistent definition requires an explicit uid')
    if (/claim conflict|claim_conflict/.test(message)) return failed('claim_conflict', message)
    return failed('mutation_failed', message)
  }

  const uid = persisted!.uid
  const shouldReconcile = previous && changed.length > 0 && snapshot.services.some(service => service.uid === uid)
  if (shouldStart || shouldRestart || shouldReconcile) {
    let control
    try {
      if (shouldRestart) {
        try {
          deps.beforeRestart?.({ uid, changedFields: changed })
        }
        catch {
          // Presentation callbacks run after persistence and must not alter lifecycle control.
        }
      }
      control = await (deps.control ?? (request => defaultControl(deps, request)))({
        action: shouldRestart ? 'restart' : shouldStart ? 'start' : 'reconcile', uid, generation: persisted!.generation,
      })
    }
    catch (error) {
      return failed('dependency_failed', `service command dependency failed: ${error instanceof Error ? error.message : String(error)}`, uid)
    }
    if (previous && control.ok)
      await withRegistryTransaction({ dir: deps.registryDir }, transaction => transaction.commitReplacement(uid, persisted!.generation))
    if (!control.ok) {
      if (previous) {
        try {
          await withRegistryTransaction({ dir: deps.registryDir }, async transaction => {
            const current = transaction.records.find(record => record.uid === uid)
            if (current?.generation === persisted!.generation && current.pendingReplacement)
              await transaction.restore(uid, current.generation, current.pendingReplacement.previous)
          })
        }
        catch (error) { return failed('rollback_failed', `control rejected; rollback failed: ${error instanceof Error ? error.message : String(error)}`, uid) }
      }
      return failed(control.code ?? 'launch_failed', control.message ?? 'failed to launch service', uid)
    }
    if (shouldRestart) return { ok: true, uid, action, changedFields: changed, restarted: true }
    return { ok: true, uid, action: action === 'unchanged' ? 'started' : action, changedFields: changed }
  }
  return { ok: true, uid, action, changedFields: changed.length ? changed : undefined }
}

export async function executeConfigBatch(commands: DefinitionCommand[], deps: ServiceCommandDeps, options: { atomic?: boolean } = {}): Promise<ConfigBatchResult> {
  if (options.atomic && commands.every(command => command.verb === 'register-static')) {
    let snapshot: ServiceCommandSnapshot
    try {
      snapshot = await (deps.snapshot ?? (() => defaultSnapshot(deps)))()
    }
    catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      return { ok: false, results: [failed('dependency_failed', `service command dependency failed: ${message}`)], failedIndex: 0 }
    }
    const records: PersistentServiceRecord[] = []
    for (const [index, command] of commands.entries()) {
      if (!hasPersistentIdentity(command.input))
        return { ok: false, results: [failed('persistent_identity_required', 'persistent static definitions require identity')], failedIndex: index }
      const uid = command.uid ?? (deps.generateUid ?? generateServiceUid)()
      records.push(staticRecord(uid, command.input, deps.now?.() ?? new Date().toISOString()))
    }
    try {
      await withRegistryTransaction({ dir: deps.registryDir, externalClaims: () => currentExternalClaims(deps, snapshot, records.some(record => !!record.listen && typeof (record.listen.resolvedPort ?? record.listen.port) === 'number')) }, transaction => transaction.createMany(records))
    }
    catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      return { ok: false, results: [failed(/claim conflict/.test(message) ? 'claim_conflict' : 'mutation_failed', message)], failedIndex: 0 }
    }
    return { ok: true, results: records.map(record => ({ ok: true, uid: record.uid, action: 'created' })) }
  }
  const results: DefinitionCommandResult[] = []
  for (const [index, command] of commands.entries()) {
    const result = await executeDefinitionCommand(command, deps)
    results.push(result)
    if (!result.ok) return { ok: false, results, failedIndex: index }
  }
  return { ok: true, results }
}
