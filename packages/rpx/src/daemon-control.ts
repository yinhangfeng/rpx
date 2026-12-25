import type { DedicatedListenerSnapshot } from './dedicated-listeners'
import type { NormalizedManagedServiceInput } from './managed-site'
import type { ProcessTreeResourceDto } from './process-resources'
import type { ServiceUid } from './service-identity'
import type { ServiceView } from './service-selector'
import type { SiteSnapshot } from './site-supervisor'
import * as fsp from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { constants as fsConstants } from 'node:fs'
import { dirname, join } from 'node:path'
import { chownToInvokingUser } from './file-owner'
import { isProcessTreeResourceDto } from './process-resources'

export interface DaemonRuntimeStatus {
  sites: SiteSnapshot[]
  listeners: DedicatedListenerSnapshot[]
  services?: ServiceView[]
  sharedPorts?: number[]
}

type LifecycleAction = 'start' | 'stop' | 'restart' | 'detach' | 'reconcile'

export type ProcessResourceTarget = 
| { kind: 'daemon' }
| { kind: 'service', uid: ServiceUid }

export type DaemonControlRequestV2 = 
| { version: 2, requestId: string, daemonInstanceId: string, action: 'status', createdAt: string }
| { version: 2, requestId: string, daemonInstanceId: string, action: 'process-resources', target: ProcessResourceTarget, createdAt: string }
| { version: 2, requestId: string, daemonInstanceId: string, action: LifecycleAction, uid: ServiceUid, generation: number, createdAt: string }
| { version: 2, requestId: string, daemonInstanceId: string, action: 'create-ephemeral', definition: NormalizedManagedServiceInput, createdAt: string }

export interface DaemonControlResultV2 {
  version: 2
  requestId: string
  daemonInstanceId: string
  action: DaemonControlRequestV2['action']
  requestFingerprint: string
  outcome: 'applied' | 'rejected'
  createdAt: string
  service?: ServiceView
  status?: DaemonRuntimeStatus
  resource?: ProcessTreeResourceDto
  error?: { code: string, message: string }
}

export interface ControlRequestExecution {
  version: 1
  request: DaemonControlRequestV2
  phase: 'claimed'
  createdAt: string
}

/** Listener claims owned by a specific daemon's ephemeral service set. */
export interface EphemeralClaimSnapshot {
  version: 1
  daemonInstanceId: string
  updatedAt: string
  claims: Array<{ uid: ServiceUid, protocol: 'http' | 'https', address: string, port: number }>
}

export interface DaemonState {
  instanceId: string
  pid: number
  version?: string
  buildId?: string
  onDemand: boolean
  sharedPorts?: number[]
  /**
   * Effective shared gateway port actually bound (HTTPS normally; HTTP when
   * the daemon runs with https disabled). `null` means no shared listener is
   * available (disabled in machine config or the bind failed) — hostname
   * (`--to`) registrations must be refused in that mode.
   */
  sharedGatewayPort?: number | null
  startupTimeoutMs?: number
  listenPortStart?: number
  createdAt: string
}

export type DaemonControlRequest = DaemonControlRequestV2
export type DaemonControlResult = DaemonControlResultV2

export type WriteControlRequestOptions = 
| { controlDir: string, daemonInstanceId: string, action: 'status', requestId?: () => string }
| { controlDir: string, daemonInstanceId: string, action: 'process-resources', target: ProcessResourceTarget, requestId?: () => string }
| { controlDir: string, daemonInstanceId: string, action: LifecycleAction, uid: ServiceUid, generation: number, requestId?: () => string }
| { controlDir: string, daemonInstanceId: string, action: 'create-ephemeral', definition: NormalizedManagedServiceInput, requestId?: () => string }

export interface HandleControlRequestOptions {
  controlDir: string
  request: DaemonControlRequestV2
  daemonInstanceId: string
  status?: DaemonRuntimeStatus
  service?: ServiceView
  resource?: ProcessTreeResourceDto
  reject?: { code: string, message: string }
}

function controlPath(controlDir: string, requestId: string, suffix: 'request' | 'result' | 'execution'): string {
  if (!/^[a-zA-Z0-9._-]+$/.test(requestId))
    throw new Error(`invalid control request id: ${JSON.stringify(requestId)}`)
  return join(controlDir, `${requestId}.${suffix}.json`)
}

function requestPath(controlDir: string, requestId: string): string {
  return controlPath(controlDir, requestId, 'request')
}

function resultPath(controlDir: string, requestId: string): string {
  return controlPath(controlDir, requestId, 'result')
}

function executionPath(controlDir: string, requestId: string): string {
  return controlPath(controlDir, requestId, 'execution')
}

function claimsPath(rpxDir: string): string {
  return join(rpxDir, 'ephemeral.claims.json')
}

async function ensureDir(dir: string): Promise<void> {
  await fsp.mkdir(dir, { recursive: true, mode: 0o700 })
  await fsp.chmod(dir, 0o700).catch(() => {})
  await chownToInvokingUser(dir)
}

async function writeJsonFile(target: string, payload: unknown): Promise<void> {
  await ensureDir(dirname(target))
  const temp = `${target}.${process.pid}.${randomUUID()}.tmp`
  try {
    const handle = await fsp.open(temp, 'wx', 0o600)
    try { await handle.writeFile(`${JSON.stringify(payload, null, 2)}\n`, 'utf8') }
    finally { await handle.close() }
    await fsp.rename(temp, target)
    await fsp.chmod(target, 0o600)
    await chownToInvokingUser(target)
  }
  catch (error) {
    await fsp.unlink(temp).catch(() => {})
    throw error
  }
}

async function createJsonFile(target: string, payload: unknown): Promise<boolean> {
  await ensureDir(dirname(target))
  const temp = `${target}.${process.pid}.${randomUUID()}.tmp`
  const handle = await fsp.open(temp, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW, 0o600)
  try {
    try { await handle.writeFile(`${JSON.stringify(payload, null, 2)}\n`, 'utf8') }
    finally { await handle.close() }
    await chownToInvokingUser(temp)
    // Publish complete JSON without replacing another writer's request.
    try { await fsp.link(temp, target) }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false
      throw error
    }
    return true
  }
  finally {
    await fsp.unlink(temp)
  }
}

async function readJsonFile(target: string): Promise<unknown | null> {
  try { return JSON.parse(await fsp.readFile(target, 'utf8')) }
  catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw err
  }
}

async function readRegularJsonFile(target: string): Promise<unknown | null> {
  let handle: fsp.FileHandle
  try {
    handle = await fsp.open(target, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW)
  }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
  try {
    if (!(await handle.stat()).isFile()) throw new Error('control request is not a regular file')
    return JSON.parse(await handle.readFile('utf8'))
  }
  finally {
    await handle.close()
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function isUid(value: unknown): value is ServiceUid {
  return typeof value === 'string' && /^[0-9a-f]{32}$/.test(value)
}

function isLifecycleAction(value: unknown): value is LifecycleAction {
  return value === 'start' || value === 'stop' || value === 'restart' || value === 'detach' || value === 'reconcile'
}

function isProcessResourceTarget(value: unknown): value is ProcessResourceTarget {
  return isPlainObject(value) && (
    (hasOnlyKeys(value, ['kind']) && value.kind === 'daemon')
      || (hasOnlyKeys(value, ['kind', 'uid']) && value.kind === 'service' && isUid(value.uid))
  )
}

function isRecordOfStrings(value: unknown): value is Record<string, string> {
  return isPlainObject(value) && Object.values(value).every(item => typeof item === 'string')
}

function hasOnlyKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(value).every(key => keys.includes(key))
}

function isPort(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 && value <= 65535
}

function isNonNegativeFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

function isListenerTarget(value: unknown): boolean {
  if (!isPlainObject(value) || !hasOnlyKeys(value, ['protocol', 'address', 'port', 'resolvedAddress', 'resolvedPort', 'localAddress'])) return false
  return (value.protocol === undefined || value.protocol === 'http' || value.protocol === 'https')
    && (value.address === undefined || value.address === 'auto' || (typeof value.address === 'string' && value.address.length > 0))
    && (value.port === undefined || value.port === 'auto' || value.port === 'upstream' || isPort(value.port))
    && (value.resolvedAddress === undefined || (typeof value.resolvedAddress === 'string' && value.resolvedAddress.length > 0))
    && (value.localAddress === undefined || (typeof value.localAddress === 'string' && value.localAddress.length > 0))
    && (value.resolvedPort === undefined || isPort(value.resolvedPort))
}

// NOTE: this validator is strict about keys. The control status payload is a
// CLI/daemon contract: adding a field here makes an older CLI reject the whole
// result (its commands then time out), so new per-site data belongs in the
// dashboard DTO instead — see SiteSupervisor.upstreamsFor.
function isSiteSnapshot(value: unknown): boolean {
  if (!isPlainObject(value) || !hasOnlyKeys(value, ['uid', 'persistence', 'state', 'id', 'host', 'dir', 'source', 'status', 'pid', 'ports', 'uptimeMs', 'idleMs', 'activeConnections', 'error'])) return false
  return isUid(value.uid)
    && (value.persistence === 'persistent' || value.persistence === 'ephemeral')
    && (value.state === 'sleeping' || value.state === 'starting' || value.state === 'running' || value.state === 'failed' || value.state === 'active')
    && (value.id === undefined || (typeof value.id === 'string' && value.id.length > 0))
    && typeof value.host === 'string' && value.host.length > 0
    && typeof value.dir === 'string' && value.dir.length > 0
    && (value.source === 'config' || value.source === 'discovered' || value.source === 'registry')
    && (value.status === 'sleeping' || value.status === 'starting' || value.status === 'ready' || value.status === 'failed')
    && (value.pid === null || (typeof value.pid === 'number' && Number.isInteger(value.pid) && value.pid > 0))
    && isPlainObject(value.ports) && Object.values(value.ports).every(isPort)
    && isNonNegativeFiniteNumber(value.uptimeMs)
    && isNonNegativeFiniteNumber(value.idleMs)
    && isNonNegativeFiniteNumber(value.activeConnections)
    && (value.error === undefined || typeof value.error === 'string')
}

function isDedicatedListenerSnapshot(value: unknown): boolean {
  return isPlainObject(value) && hasOnlyKeys(value, ['uid', 'target'])
    && isUid(value.uid)
    && isListenerTarget(value.target)
}

function isProxyFrom(value: unknown): boolean {
  return typeof value === 'string' || (Array.isArray(value) && value.every(item => typeof item === 'string'
    || (isPlainObject(item) && hasOnlyKeys(item, ['url', 'weight']) && typeof item.url === 'string'
    && (item.weight === undefined || (typeof item.weight === 'number' && Number.isFinite(item.weight))))))
}

function isPathRewrite(value: unknown): boolean {
  return isPlainObject(value) && hasOnlyKeys(value, ['from', 'to', 'stripPrefix'])
    && typeof value.from === 'string' && typeof value.to === 'string'
    && (value.stripPrefix === undefined || typeof value.stripPrefix === 'boolean')
}

function isStaticRoute(value: unknown): boolean {
  return typeof value === 'string' || (isPlainObject(value) && hasOnlyKeys(value, ['dir', 'spa', 'pathRewriteStyle', 'maxAge'])
    && typeof value.dir === 'string'
    && (value.spa === undefined || typeof value.spa === 'boolean')
    && (value.pathRewriteStyle === undefined || value.pathRewriteStyle === 'directory' || value.pathRewriteStyle === 'flat')
    && (value.maxAge === undefined || (typeof value.maxAge === 'number' && Number.isFinite(value.maxAge))))
}

function isBasicAuth(value: unknown): boolean {
  return isPlainObject(value) && hasOnlyKeys(value, ['realm', 'username', 'password', 'users', 'htpasswdFile'])
    && ['realm', 'username', 'password', 'htpasswdFile'].every(key => value[key] === undefined || typeof value[key] === 'string')
    && (value.users === undefined || (Array.isArray(value.users) && value.users.every(user => isPlainObject(user)
    && hasOnlyKeys(user, ['username', 'password']) && typeof user.username === 'string' && typeof user.password === 'string')))
}

function isImgxOptions(value: unknown): boolean {
  if (typeof value === 'boolean') return true
  const numericKeys = ['quality', 'maxWidth', 'maxHeight', 'maxInputBytes', 'cacheMaxBytes', 'cacheMaxEntries']
  return isPlainObject(value) && hasOnlyKeys(value, [...numericKeys, 'cache'])
    && numericKeys.every(key => value[key] === undefined || (typeof value[key] === 'number' && Number.isFinite(value[key])))
    && (value.cache === undefined || typeof value.cache === 'boolean')
}

function isHealthCheck(value: unknown): boolean {
  const numericKeys = ['interval', 'timeout', 'healthyThreshold', 'unhealthyThreshold']
  return isPlainObject(value) && hasOnlyKeys(value, [...numericKeys, 'enabled', 'path'])
    && numericKeys.every(key => value[key] === undefined || (typeof value[key] === 'number' && Number.isFinite(value[key])))
    && (value.enabled === undefined || typeof value.enabled === 'boolean')
    && (value.path === undefined || typeof value.path === 'string')
}

function isLoadBalancer(value: unknown): boolean {
  return isPlainObject(value) && hasOnlyKeys(value, ['strategy', 'healthCheck'])
    && (value.strategy === undefined || value.strategy === 'round-robin' || value.strategy === 'weighted-round-robin' || value.strategy === 'least-connections')
    && (value.healthCheck === undefined || isHealthCheck(value.healthCheck))
}

const SERVICE_VIEW_KEYS = ['uid', 'kind', 'persistence', 'id', 'to', 'cwd', 'cwdKey', 'from', 'path', 'pathRewrites', 'cleanUrls', 'changeOrigin', 'imgx', 'static', 'auth', 'loadBalancer', 'command', 'serviceType', 'env', 'idleTimeoutMs', 'checkCwdOnIdle', 'upstreamPort', 'pinnedUpstreamPort', 'routes', 'selfRegisters', 'listen', 'listenPortStart', 'dependsOn', 'dependsOnSelector', 'pid', 'sleepingSinceAt', 'generation', 'createdAt', 'state', 'publicUrl'] as const

function isServiceView(value: unknown): value is ServiceView {
  if (!isPlainObject(value) || !hasOnlyKeys(value, SERVICE_VIEW_KEYS))
    return false
  const common = isUid(value.uid)
    && (value.publicUrl === undefined || (typeof value.publicUrl === 'string' && /^https?:\/\/[^\s]+$/.test(value.publicUrl)))
    && (value.kind === 'managed' || value.kind === 'static')
    && (value.persistence === 'persistent' || value.persistence === 'ephemeral')
    && typeof value.generation === 'number' && Number.isInteger(value.generation) && value.generation > 0
    && typeof value.createdAt === 'string'
    && (value.id === undefined || typeof value.id === 'string')
    && (value.to === undefined || typeof value.to === 'string')
    && (value.cwd === undefined || typeof value.cwd === 'string')
    && (value.cwdKey === undefined || value.cwdKey === null || typeof value.cwdKey === 'string')
    && (value.from === undefined || isProxyFrom(value.from))
    && (value.path === undefined || typeof value.path === 'string')
    && (value.pathRewrites === undefined || (Array.isArray(value.pathRewrites) && value.pathRewrites.every(isPathRewrite)))
    && (value.cleanUrls === undefined || typeof value.cleanUrls === 'boolean')
    && (value.changeOrigin === undefined || typeof value.changeOrigin === 'boolean')
    && (value.imgx === undefined || isImgxOptions(value.imgx))
    && (value.static === undefined || isStaticRoute(value.static))
    && (value.auth === undefined || isBasicAuth(value.auth))
    && (value.loadBalancer === undefined || isLoadBalancer(value.loadBalancer))
    && (value.routes === undefined || (Array.isArray(value.routes) && value.routes.every(isRouteTemplate)))
    && (value.command === undefined || (Array.isArray(value.command) && value.command.length > 0
    && typeof value.command[0] === 'string' && value.command[0].length > 0
    && value.command.every(item => typeof item === 'string')))
    && (value.serviceType === undefined || value.serviceType === 'web' || value.serviceType === 'api')
    && (value.env === undefined || isRecordOfStrings(value.env))
    && (value.idleTimeoutMs === undefined || isNonNegativeFiniteNumber(value.idleTimeoutMs))
    && (value.checkCwdOnIdle === undefined || typeof value.checkCwdOnIdle === 'boolean')
    && (value.upstreamPort === undefined || isPort(value.upstreamPort))
    // New daemons strip the runtime pin from control status for older CLIs; a
    // new CLI talking to an older daemon may still see it on the record.
    && (value.pinnedUpstreamPort === undefined || isPort(value.pinnedUpstreamPort))
    && (value.selfRegisters === undefined || typeof value.selfRegisters === 'boolean')
    && (value.listen === undefined || value.listen === false || isListenerTarget(value.listen))
    && (value.listenPortStart === undefined || (typeof value.listenPortStart === 'number' && Number.isInteger(value.listenPortStart) && value.listenPortStart >= 1024 && value.listenPortStart <= 65535))
    && (value.pid === undefined || (typeof value.pid === 'number' && Number.isInteger(value.pid) && value.pid > 0))
    && (value.state === undefined || value.state === 'sleeping' || value.state === 'starting' || value.state === 'running' || value.state === 'failed' || value.state === 'active')
  return common
}

function isRouteTemplate(value: unknown): boolean {
  if (!isPlainObject(value) || !hasOnlyKeys(value, ['path', 'portEnv', 'defaultPort', 'stripPrefix', 'readyGate'])) return false
  return (value.path === undefined || typeof value.path === 'string')
    && typeof value.portEnv === 'string' && value.portEnv.length > 0
    && (value.defaultPort === undefined || isPort(value.defaultPort))
    && (value.stripPrefix === undefined || typeof value.stripPrefix === 'boolean')
    && (value.readyGate === undefined || typeof value.readyGate === 'boolean')
}

function isAutoDedicatedListener(value: unknown): boolean {
  return isPlainObject(value) && hasOnlyKeys(value, ['protocol', 'address', 'port'])
    && (value.protocol === 'http' || value.protocol === 'https')
    && typeof value.address === 'string' && value.address.length > 0 && value.address !== 'auto'
    && value.port === 'auto'
    && value.resolvedAddress === undefined
    && value.resolvedPort === undefined
}

function isNormalizedDefinition(value: unknown): value is NormalizedManagedServiceInput {
  if (!isPlainObject(value) || !hasOnlyKeys(value, ['id', 'to', 'cwdKey', 'upstreamPort', 'listenPortStart', 'cwd', 'command', 'serviceType', 'env', 'idleTimeoutMs', 'checkCwdOnIdle', 'routes', 'selfRegisters', 'listen']) || typeof value.cwd !== 'string' || value.cwd.length === 0 || !Array.isArray(value.command) || value.command.length === 0 || typeof value.command[0] !== 'string' || value.command[0].length === 0 || !value.command.every(item => typeof item === 'string'))
    return false
  if (value.id !== undefined || value.to !== undefined || value.cwdKey !== undefined || value.listen === false)
    return false
  if (value.dependsOn !== undefined || value.dependsOnSelector !== undefined)
    return false
  if (!isAutoDedicatedListener(value.listen))
    return false
  return typeof value.idleTimeoutMs === 'number' && Number.isFinite(value.idleTimeoutMs) && value.idleTimeoutMs >= 0
    && (value.serviceType === undefined || value.serviceType === 'web' || value.serviceType === 'api')
    && (value.checkCwdOnIdle === undefined || typeof value.checkCwdOnIdle === 'boolean')
    && (value.upstreamPort === undefined || isPort(value.upstreamPort))
    && (value.listenPortStart === undefined || (typeof value.listenPortStart === 'number' && Number.isInteger(value.listenPortStart) && value.listenPortStart >= 1024 && value.listenPortStart <= 65535))
    && (value.env === undefined || isRecordOfStrings(value.env))
    && (value.routes === undefined || (Array.isArray(value.routes) && value.routes.every(isRouteTemplate)))
    && (value.selfRegisters === undefined || typeof value.selfRegisters === 'boolean')
}

function isControlRequest(value: unknown): value is DaemonControlRequestV2 {
  if (!isPlainObject(value) || value.version !== 2 || typeof value.requestId !== 'string' || !/^[a-zA-Z0-9._-]+$/.test(value.requestId) || typeof value.daemonInstanceId !== 'string' || typeof value.createdAt !== 'string')
    return false
  if (value.action === 'status')
    return hasOnlyKeys(value, ['version', 'requestId', 'daemonInstanceId', 'action', 'createdAt'])
  if (value.action === 'process-resources')
    return hasOnlyKeys(value, ['version', 'requestId', 'daemonInstanceId', 'action', 'target', 'createdAt']) && isProcessResourceTarget(value.target)
  // Client-side: only the strict identity-free IP:port definition is written.
  // A hostname (`to`) definition is allowed through writeControlRequest
  // separately and validated by the daemon via isControlRequestForDaemon.
  if (value.action === 'create-ephemeral') return isNormalizedDefinition(value.definition)
  return isLifecycleAction(value.action) && isUid(value.uid) && typeof value.generation === 'number' && Number.isInteger(value.generation) && value.generation > 0
}

function isControlResult(value: unknown): value is DaemonControlResultV2 {
  if (!isPlainObject(value)
    || value.version !== 2
    || typeof value.requestId !== 'string'
    || typeof value.daemonInstanceId !== 'string'
    || (value.action !== 'status' && value.action !== 'process-resources' && value.action !== 'start' && value.action !== 'stop' && value.action !== 'restart' && value.action !== 'detach' && value.action !== 'reconcile' && value.action !== 'create-ephemeral')
    || typeof value.requestFingerprint !== 'string' || value.requestFingerprint.length === 0
    || (value.outcome !== 'applied' && value.outcome !== 'rejected')
    || typeof value.createdAt !== 'string') return false
  if (value.outcome === 'rejected')
    return hasOnlyKeys(value, ['version', 'requestId', 'daemonInstanceId', 'action', 'requestFingerprint', 'outcome', 'createdAt', 'error'])
    && isPlainObject(value.error) && hasOnlyKeys(value.error, ['code', 'message'])
    && typeof value.error.code === 'string' && value.error.code.length > 0 && typeof value.error.message === 'string' && value.error.message.length > 0
  if (value.error !== undefined) return false
  if (value.action === 'status')
    return hasOnlyKeys(value, ['version', 'requestId', 'daemonInstanceId', 'action', 'requestFingerprint', 'outcome', 'createdAt', 'status'])
    && isPlainObject(value.status) && hasOnlyKeys(value.status, ['sites', 'listeners', 'services', 'sharedPorts'])
    && Array.isArray(value.status.sites) && value.status.sites.every(isSiteSnapshot)
    && Array.isArray(value.status.listeners) && value.status.listeners.every(isDedicatedListenerSnapshot)
    && (value.status.services === undefined || (Array.isArray(value.status.services) && value.status.services.every(isServiceView)))
    && (value.status.sharedPorts === undefined || (Array.isArray(value.status.sharedPorts) && value.status.sharedPorts.every(isPort)))
  if (value.action === 'create-ephemeral')
    return hasOnlyKeys(value, ['version', 'requestId', 'daemonInstanceId', 'action', 'requestFingerprint', 'outcome', 'createdAt', 'service'])
    && isServiceView(value.service)
  if (value.action === 'process-resources')
    return hasOnlyKeys(value, ['version', 'requestId', 'daemonInstanceId', 'action', 'requestFingerprint', 'outcome', 'createdAt', 'resource'])
    && isProcessTreeResourceDto(value.resource)
  return hasOnlyKeys(value, ['version', 'requestId', 'daemonInstanceId', 'action', 'requestFingerprint', 'outcome', 'createdAt'])
}

function requestMatches(left: DaemonControlRequestV2, right: DaemonControlRequestV2): boolean {
  return requestFingerprint(left) === requestFingerprint(right)
}

function resultMatchesRequest(result: DaemonControlResultV2, request: DaemonControlRequestV2): boolean {
  return result.requestId === request.requestId
    && result.daemonInstanceId === request.daemonInstanceId
    && result.action === request.action
    && result.requestFingerprint === requestFingerprint(request)
}

function requestFingerprint(request: DaemonControlRequestV2): string {
  const { createdAt: _createdAt, ...identity } = request
  return JSON.stringify(identity)
}

function isExecution(value: unknown): value is ControlRequestExecution {
  return isPlainObject(value) && value.version === 1 && value.phase === 'claimed'
    && typeof value.createdAt === 'string' && isControlRequest(value.request)
}

function isClaimSnapshot(value: unknown): value is EphemeralClaimSnapshot {
  return isPlainObject(value)
    && value.version === 1
    && typeof value.daemonInstanceId === 'string'
    && typeof value.updatedAt === 'string'
    && Array.isArray(value.claims)
    && value.claims.every(claim => isPlainObject(claim)
    && isUid(claim.uid)
    && (claim.protocol === 'http' || claim.protocol === 'https')
    && typeof claim.address === 'string' && claim.address.length > 0
    && typeof claim.port === 'number' && Number.isInteger(claim.port) && claim.port > 0 && claim.port <= 65535)
}

async function quarantineMalformedRequest(controlDir: string, name: string): Promise<void> {
  const source = join(controlDir, name)
  const target = join(controlDir, name.replace(/\.request\.json$/, '.request.malformed.json'))
  await fsp.rename(source, target).catch(() => {})
}

async function isRegularControlFile(target: string): Promise<boolean> {
  const stat = await fsp.lstat(target).catch((error) => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  })
  return stat?.isFile() ?? false
}

export async function writeControlRequest(options: WriteControlRequestOptions): Promise<DaemonControlRequestV2> {
  const requestId = options.requestId?.() ?? `req-${randomUUID()}`
  const common = { version: 2 as const, requestId, daemonInstanceId: options.daemonInstanceId, createdAt: new Date().toISOString() }
  if (options.action !== 'status' && options.action !== 'process-resources' && options.action !== 'create-ephemeral'
    && (!isUid((options as { uid?: unknown }).uid)
    || !Number.isInteger((options as { generation?: unknown }).generation)
    || (options as { generation: number }).generation <= 0)) {
    throw new Error('lifecycle control requests require a uid and positive generation')
  }
  const request: DaemonControlRequestV2 = options.action === 'status'
    ? { ...common, action: 'status' }
    : options.action === 'process-resources'
    ? { ...common, action: 'process-resources', target: options.target }
    : options.action === 'create-ephemeral'
    ? { ...common, action: 'create-ephemeral', definition: options.definition }
    : { ...common, action: options.action, uid: options.uid, generation: options.generation }
  // Client-side validation only applies to the strict identity-free shape of
  // an IP:port ephemeral service. A `to` hostname deliberately names an
  // identity and needs the daemon — only it knows whether the shared gateway
  // is bound and can reject the request.
  if (!isControlRequest(request) && options.action !== 'create-ephemeral')
    throw new Error('invalid daemon control request')
  if (!isControlRequest(request) && options.action === 'create-ephemeral' && !options.definition?.to)
    throw new Error('create-ephemeral requests require an identity-free definition with a nonempty command and an auto dedicated listener')
  const existingResult = await readRegularJsonFile(resultPath(options.controlDir, requestId))
  if (existingResult !== null) {
    if (!isControlResult(existingResult) || !resultMatchesRequest(existingResult, request))
      throw new Error(`daemon control request id collision for ${requestId}: terminal result belongs to a different request`)
    const existingRequest = await readRegularJsonFile(requestPath(options.controlDir, requestId))
    if (existingRequest !== null && (!isControlRequest(existingRequest) || !requestMatches(existingRequest, request)))
      throw new Error(`daemon control request id collision for ${requestId}: request does not match terminal result`)
    return request
  }
  const target = requestPath(options.controlDir, requestId)
  const existingRequest = await readRegularJsonFile(target)
  if (existingRequest !== null && (!isControlRequest(existingRequest) || !requestMatches(existingRequest, request)))
    throw new Error(`daemon control request id collision for ${requestId}: request belongs to a different request`)
  if (existingRequest !== null) return request
  if (await createJsonFile(target, request)) return request

  // A competing writer won after our read. Re-open the claimed regular file and
  // only treat this as idempotent when the complete request identity matches.
  const claimed = await readRegularJsonFile(target).catch(() => null)
  if (isControlRequest(claimed) && requestMatches(claimed, request)) return request
  throw new Error(`daemon control request id collision for ${requestId}: request belongs to a different request`)
}

export async function readControlRequest(requestId: string, controlDir: string): Promise<DaemonControlRequestV2 | null> {
  const raw = await readRegularJsonFile(requestPath(controlDir, requestId)).catch(() => null)
  return isControlRequest(raw) ? raw : null
}

export function isControlRequestForDaemon(value: unknown): value is DaemonControlRequestV2 {
  if (!isPlainObject(value) || value.version !== 2 || typeof value.requestId !== 'string' || !/^[a-zA-Z0-9._-]+$/.test(value.requestId) || typeof value.daemonInstanceId !== 'string' || typeof value.createdAt !== 'string')
    return false
  if (value.action === 'status')
    return hasOnlyKeys(value, ['version', 'requestId', 'daemonInstanceId', 'action', 'createdAt'])
  if (value.action === 'process-resources')
    return hasOnlyKeys(value, ['version', 'requestId', 'daemonInstanceId', 'action', 'target', 'createdAt']) && isProcessResourceTarget(value.target)
  // create-ephemeral accepts the strict identity-free IP:port shape (checked
  // client-side) or a hostname definition with `to` (gateway-checked by the
  // daemon, since only it knows whether the shared listener is bound).
  if (value.action === 'create-ephemeral')
    return isNormalizedDefinition(value.definition) || isHostnameEphemeralDefinition(value.definition)
  return isLifecycleAction(value.action) && isUid(value.uid) && typeof value.generation === 'number' && Number.isInteger(value.generation) && value.generation > 0
}

function isHostnameEphemeralDefinition(value: unknown): value is NormalizedManagedServiceInput & { to: string } {
  if (!isPlainObject(value) || typeof value.to !== 'string' || value.to.length === 0)
    return false
  // Hostname services route through the shared gateway; they carry no
  // dedicated listener claim. Accept either no listen or any valid target.
  if (value.listen !== undefined && !isListenerTargetShape(value.listen))
    return false
  return typeof value.cwd === 'string' && value.cwd.length > 0
    && Array.isArray(value.command) && value.command.length > 0 && typeof value.command[0] === 'string'
    && typeof value.idleTimeoutMs === 'number' && Number.isFinite(value.idleTimeoutMs) && value.idleTimeoutMs >= 0
    && (value.serviceType === undefined || value.serviceType === 'web' || value.serviceType === 'api')
    && (value.checkCwdOnIdle === undefined || typeof value.checkCwdOnIdle === 'boolean')
    && (value.env === undefined || isRecordOfStrings(value.env))
}

function isListenerTargetShape(value: unknown): boolean {
  if (!isPlainObject(value)) return false
  return (value.protocol === undefined || value.protocol === 'http' || value.protocol === 'https')
    && (value.address === undefined || typeof value.address === 'string')
    && (value.port === undefined || typeof value.port === 'number' || value.port === 'auto' || value.port === 'upstream')
}

export async function listControlRequests(controlDir: string): Promise<DaemonControlRequestV2[]> {
  let names: string[]
  try { names = await fsp.readdir(controlDir) }
  catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw err
  }
  const requests: DaemonControlRequestV2[] = []
  for (const name of names.filter(name => name.endsWith('.request.json'))) {
    try {
      const target = join(controlDir, name)
      if (!(await isRegularControlFile(target))) {
        await quarantineMalformedRequest(controlDir, name)
        continue
      }
      const raw = await readRegularJsonFile(target)
      const requestId = name.slice(0, -'.request.json'.length)
      if (isControlRequestForDaemon(raw) && raw.requestId === requestId) requests.push(raw)
      else await quarantineMalformedRequest(controlDir, name)
    }
    catch {
      await quarantineMalformedRequest(controlDir, name)
    }
  }
  return requests.sort((a, b) => a.createdAt.localeCompare(b.createdAt))
}

export async function readControlResult(request: DaemonControlRequestV2, controlDir: string): Promise<DaemonControlResultV2 | null> {
  const raw = await readRegularJsonFile(resultPath(controlDir, request.requestId)).catch(() => null)
  return isControlResult(raw) && resultMatchesRequest(raw, request) ? raw : null
}

export function throwIfControlRequestRejected(result: DaemonControlResultV2): void {
  if (result.outcome === 'rejected')
    throw new Error(`daemon control request rejected (${result.error!.code}): ${result.error!.message}`)
}

export async function claimControlRequestExecution(
  controlDir: string,
  request: DaemonControlRequestV2,
): Promise<{ kind: 'claimed' } | { kind: 'existing', execution: ControlRequestExecution } | { kind: 'completed', result: DaemonControlResultV2 }> {
  const result = await readControlResult(request, controlDir)
  if (result) return { kind: 'completed', result }
  const target = executionPath(controlDir, request.requestId)
  await ensureDir(controlDir)
  const execution: ControlRequestExecution = { version: 1, request, phase: 'claimed', createdAt: new Date().toISOString() }
  try {
    const handle = await fsp.open(target, 'wx', 0o600)
    try { await handle.writeFile(`${JSON.stringify(execution, null, 2)}\n`, 'utf8') }
    finally { await handle.close() }
    await chownToInvokingUser(target)
    return { kind: 'claimed' }
  }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    const existing = await readRegularJsonFile(target).catch(() => null)
    if (isExecution(existing) && requestMatches(existing.request, request)) return { kind: 'existing', execution: existing }
    throw new Error(`invalid daemon control execution marker for ${request.requestId}`)
  }
}

export async function removeControlRequest(controlDir: string, requestId: string): Promise<void> {
  await fsp.unlink(requestPath(controlDir, requestId)).catch((err) => {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
  })
}

export async function removeControlRequestsForService(controlDir: string, uid: ServiceUid): Promise<void> {
  for (const request of await listControlRequests(controlDir)) {
    if ('uid' in request && request.uid === uid) await removeControlRequest(controlDir, request.requestId)
  }
}

export async function recoverControlRequestsForOtherDaemonInstances(controlDir: string, daemonInstanceId: string): Promise<void> {
  const requests = await listControlRequests(controlDir)
  const known = new Map(requests.map(request => [request.requestId, request]))
  let names: string[] = []
  try { names = await fsp.readdir(controlDir) }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
  for (const name of names.filter(name => name.endsWith('.execution.json'))) {
    const requestId = name.slice(0, -'.execution.json'.length)
    const marker = await readRegularJsonFile(join(controlDir, name)).catch(() => null)
    if (isExecution(marker)) known.set(requestId, marker.request)
  }
  for (const request of known.values()) {
    if (request.daemonInstanceId === daemonInstanceId) continue
    const result = await readControlResult(request, controlDir)
    if (!result) {
      await completeControlRequestExecution({
        controlDir, request, daemonInstanceId: request.daemonInstanceId,
        reject: { code: 'control-request-recovery-required', message: 'request belongs to a previous daemon instance and was not completed' },
      })
    }
    else {
      await fsp.unlink(executionPath(controlDir, request.requestId)).catch(error => { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error })
      await removeControlRequest(controlDir, request.requestId)
    }
  }
}

/** @deprecated Use recoverControlRequestsForOtherDaemonInstances to preserve a terminal result. */
export const removeControlRequestsForOtherDaemonInstances: (controlDir: string, daemonInstanceId: string) => Promise<void> = recoverControlRequestsForOtherDaemonInstances

export async function applyControlRequest(options: HandleControlRequestOptions): Promise<DaemonControlResultV2> {
  const existing = await readControlResult(options.request, options.controlDir)
  if (existing) {
    await removeControlRequest(options.controlDir, options.request.requestId)
    return existing
  }

  const stale = options.request.daemonInstanceId !== options.daemonInstanceId
  const rejection = stale
    ? { code: 'stale-daemon-instance', message: 'control request targets a different daemon instance' }
    : options.reject
  const result: DaemonControlResultV2 = {
    version: 2,
    requestId: options.request.requestId,
    daemonInstanceId: options.request.daemonInstanceId,
    action: options.request.action,
    requestFingerprint: requestFingerprint(options.request),
    outcome: rejection ? 'rejected' : 'applied',
    createdAt: new Date().toISOString(),
    ...(options.status ? { status: options.status } : {}),
    ...(options.service ? { service: options.service } : {}),
    ...(options.resource ? { resource: options.resource } : {}),
    ...(rejection ? { error: rejection } : {}),
  }
  return completeControlRequestExecution({ ...options, result })
}

export async function completeControlRequestExecution(options: HandleControlRequestOptions & { result?: DaemonControlResultV2 }): Promise<DaemonControlResultV2> {
  const result = options.result ?? (() => {
    const stale = options.request.daemonInstanceId !== options.daemonInstanceId
    const rejection = stale ? { code: 'stale-daemon-instance', message: 'control request targets a different daemon instance' } : options.reject
    return {
      version: 2 as const, requestId: options.request.requestId, daemonInstanceId: options.request.daemonInstanceId,
      action: options.request.action, requestFingerprint: requestFingerprint(options.request),
      outcome: rejection ? 'rejected' as const : 'applied' as const, createdAt: new Date().toISOString(),
      ...(options.status ? { status: options.status } : {}), ...(options.service ? { service: options.service } : {}), ...(options.resource ? { resource: options.resource } : {}), ...(rejection ? { error: rejection } : {}),
    }
  })()
  if (!isControlResult(result)) throw new Error('invalid daemon control result')
  if (!resultMatchesRequest(result, options.request)) throw new Error('daemon control result does not match request')
  const existing = await readRegularJsonFile(resultPath(options.controlDir, options.request.requestId)).catch(() => null)
  if (existing !== null) {
    if (!isControlResult(existing) || !resultMatchesRequest(existing, options.request))
      throw new Error(`daemon control request id collision for ${options.request.requestId}: terminal result belongs to a different request`)
  }
  else await writeJsonFile(resultPath(options.controlDir, options.request.requestId), result)
  await fsp.unlink(executionPath(options.controlDir, options.request.requestId)).catch((error) => { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error })
  await removeControlRequest(options.controlDir, options.request.requestId)
  return result
}

/** @deprecated V2 requests have no accepted state; apply results are terminal. */
export async function ackControlRequest(options: HandleControlRequestOptions): Promise<DaemonControlResultV2> {
  return applyControlRequest(options)
}

export async function waitForControlResult(
  request: DaemonControlRequestV2,
  controlDir: string,
  options: { timeoutMs?: number, pollMs?: number } = {},
): Promise<DaemonControlResultV2> {
  const deadline = Date.now() + (options.timeoutMs ?? 5000)
  while (Date.now() < deadline) {
    const result = await readControlResult(request, controlDir)
    if (result) return result
    await new Promise(resolve => setTimeout(resolve, options.pollMs ?? 25))
  }
  throw new Error(`timed out waiting for daemon control request ${request.requestId}`)
}

export function daemonStatePath(rpxDir: string): string { return join(rpxDir, 'daemon.state.json') }

export async function writeDaemonState(input: Omit<DaemonState, 'createdAt'> & { createdAt?: string, rpxDir: string }): Promise<DaemonState> {
  const state: DaemonState = { instanceId: input.instanceId, pid: input.pid, ...(input.version !== undefined ? { version: input.version } : {}), ...(input.buildId !== undefined ? { buildId: input.buildId } : {}), onDemand: input.onDemand, sharedPorts: input.sharedPorts, ...(input.sharedGatewayPort !== undefined ? { sharedGatewayPort: input.sharedGatewayPort } : {}), startupTimeoutMs: input.startupTimeoutMs, listenPortStart: input.listenPortStart, createdAt: input.createdAt ?? new Date().toISOString() }
  await writeJsonFile(daemonStatePath(input.rpxDir), state)
  return state
}

export async function readDaemonState(rpxDir: string): Promise<DaemonState | null> {
  const raw = await readJsonFile(daemonStatePath(rpxDir))
  if (!(isPlainObject(raw) && typeof raw.instanceId === 'string' && typeof raw.pid === 'number' && typeof raw.onDemand === 'boolean'
    && (raw.sharedPorts === undefined || (Array.isArray(raw.sharedPorts) && raw.sharedPorts.every(isPort)))
    && (raw.sharedHttpsPort === undefined || raw.sharedHttpsPort === null || isPort(raw.sharedHttpsPort))
    && (raw.listenPortStart === undefined || (typeof raw.listenPortStart === 'number' && Number.isInteger(raw.listenPortStart) && raw.listenPortStart >= 1024 && raw.listenPortStart <= 65535))
    && typeof raw.createdAt === 'string')) return null
  const { version, buildId, ...state } = raw
  return { ...state, ...(typeof version === 'string' ? { version } : {}), ...(typeof buildId === 'string' && /^[0-9a-f]{12}$/.test(buildId) ? { buildId } : {}) } as unknown as DaemonState
}

export async function removeDaemonState(rpxDir: string): Promise<void> {
  await fsp.unlink(daemonStatePath(rpxDir)).catch((err) => { if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err })
}

export async function writeEphemeralClaims(rpxDir: string, snapshot: EphemeralClaimSnapshot): Promise<void> {
  if (!isClaimSnapshot(snapshot)) throw new Error('invalid ephemeral claim snapshot')
  await writeJsonFile(claimsPath(rpxDir), snapshot)
}

export async function readEphemeralClaims(rpxDir: string, daemonInstanceId: string): Promise<EphemeralClaimSnapshot | null> {
  const raw = await readJsonFile(claimsPath(rpxDir))
  return isClaimSnapshot(raw) && raw.daemonInstanceId === daemonInstanceId ? raw : null
}

export async function removeEphemeralClaims(rpxDir: string, daemonInstanceId: string): Promise<void> {
  const source = claimsPath(rpxDir)
  const tombstone = join(rpxDir, `.${daemonInstanceId}.ephemeral.claims.tombstone.${randomUUID()}.json`)
  try { await fsp.rename(source, tombstone) }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error }
  const snapshot = await readJsonFile(tombstone)
  if (isClaimSnapshot(snapshot) && snapshot.daemonInstanceId === daemonInstanceId) {
    await fsp.unlink(tombstone).catch((error) => { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error })
    return
  }
  try {
    // link() is create-only: unlike rename(), it cannot overwrite a snapshot
    // a newer daemon wrote after this instance claimed the old file.
    await fsp.link(tombstone, source)
  }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
  }
  await fsp.unlink(tombstone).catch((error) => { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error })
}
