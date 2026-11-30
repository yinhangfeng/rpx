import type { ListenerTarget } from './registry'
import type { ConfigManagedSiteInput, ProjectSitesConfig, ServiceType, SiteConfig, SiteRouteTemplate } from './types'
import { realpath as defaultRealpath } from 'node:fs/promises'
import { dirname, isAbsolute, resolve } from 'node:path'
import { tryLoadConfig as defaultTryLoadConfig } from 'bunfig'
import { normalizeCwdKey, normalizeServiceHostname } from './service-identity'

const DEFAULT_IDLE_TIMEOUT_MS = 30 * 60_000
const ID_PATTERN = /^[a-zA-Z0-9._-]+$/

export interface ManagedServiceInput {
  id?: string
  to?: string
  cwd: string
  cwdBase?: string
  cwdKey?: string | null
  rawCwdKeys?: Array<string | null>
  command: string | string[]
  serviceType?: ServiceType
  env?: Record<string, string>
  idleTimeoutMs?: number
  checkCwdOnIdle?: boolean
  upstreamPort?: number
  routes?: SiteRouteTemplate[]
  selfRegisters?: boolean
  listen?: ListenerTarget
  listenPortStart?: number
  dependsOn?: import('./types').ResolvedDependency[]
  dependsOnSelector?: import('./types').SelectorDependency[]
}

export interface NormalizedManagedServiceInput {
  id?: string
  to?: string
  cwd: string
  cwdKey?: string | null
  command: string[]
  /** Normalizer supplies `web`; optional for existing programmatic normalized inputs. */
  serviceType?: ServiceType
  env?: Record<string, string>
  idleTimeoutMs: number
  /** `undefined` inherits the daemon machine default (`daemon.checkCwdOnIdle`). */
  checkCwdOnIdle?: boolean
  upstreamPort?: number
  routes?: SiteRouteTemplate[]
  selfRegisters?: boolean
  listen?: ListenerTarget
  listenPortStart?: number
  dependsOn?: import('./types').ResolvedDependency[]
  dependsOnSelector?: import('./types').SelectorDependency[]
}

export interface ManagedServiceInputDeps {
  realpath?: (path: string) => Promise<string>
}

export interface ExpandConfigServiceInputsDeps extends ManagedServiceInputDeps {
  config?: ProjectSitesConfig
  tryLoadConfig?: (path: string, defaults: ProjectSitesConfig) => Promise<ProjectSitesConfig | null | undefined>
}

export interface NormalizedConfigManagedSite {
  index: number
  ref?: string
  dependsOn: string[]
  input: NormalizedManagedServiceInput
}

function isValidId(value: string): boolean {
  return value.length > 0 && value.length <= 128 && ID_PATTERN.test(value)
}

function normalizeManagedCommand(command: string | string[]): string[] {
  const normalized = Array.isArray(command) ? [...command] : ['sh', '-c', command]
  if (normalized.length === 0 || normalized[0] === '')
    throw new Error('managed service command requires a non-empty executable')
  if (normalized.some(item => typeof item !== 'string'))
    throw new Error('managed service command arguments must be strings')
  return normalized
}

function normalizeServiceType(value: ServiceType | undefined): ServiceType {
  if (value === undefined || value === 'web')
    return 'web'
  if (value === 'api')
    return 'api'
  throw new Error(`invalid managed service type: ${String(value)}`)
}

function resolveManagedCwd(cwd: string, cwdBase?: string): string {
  if (isAbsolute(cwd) || !cwdBase)
    return cwd
  return resolve(cwdBase, cwd)
}

function normalizeManagedListener(
  listen: false | ListenerTarget | undefined,
  identityFree: boolean,
): ListenerTarget | undefined {
  if (listen === false)
    throw new Error('managed services require a hostname or dedicated listener; listen:false is not supported')
  if (!listen) {
    if (!identityFree)
      return undefined
    return { protocol: 'https', address: '127.0.0.1', port: 'auto' }
  }
  const normalized: ListenerTarget = {
    ...listen,
    protocol: listen.protocol ?? 'https',
    address: listen.address ?? (listen.port === 'upstream' ? 'auto' : '127.0.0.1'),
  }
  if (typeof normalized.port === 'number' && normalized.address !== 'auto') {
    normalized.resolvedAddress = normalized.address
    normalized.resolvedPort = normalized.port
  }
  return normalized
}

function managedSiteToInput(site: ConfigManagedSiteInput | SiteConfig, cwdBase?: string): ManagedServiceInput {
  const cwd = site.cwd ?? site.dir
  if (!cwd)
    throw new Error('managed config item requires cwd')
  return {
    id: site.id,
    to: site.to,
    cwd,
    cwdBase,
    cwdKey: site.cwdKey,
    command: site.command,
    serviceType: site.serviceType,
    env: site.env,
    idleTimeoutMs: site.idleTimeoutMs,
    checkCwdOnIdle: site.checkCwdOnIdle,
    upstreamPort: site.upstreamPort,
    routes: site.routes,
    selfRegisters: site.selfRegisters,
    listen: site.listen,
    listenPortStart: site.listenPortStart,
  }
}

function normalizedInputToSiteConfig(input: NormalizedManagedServiceInput): SiteConfig {
  return {
    id: input.id,
    to: input.to,
    cwd: input.cwd,
    cwdKey: input.cwdKey,
    command: input.command,
    serviceType: input.serviceType,
    env: input.env,
    idleTimeoutMs: input.idleTimeoutMs,
    checkCwdOnIdle: input.checkCwdOnIdle,
    upstreamPort: input.upstreamPort,
    routes: input.routes,
    selfRegisters: input.selfRegisters,
    listen: input.listen,
    dependsOn: input.dependsOn,
    dependsOnSelector: input.dependsOnSelector,
  }
}

function listenerClaim(listen: false | ListenerTarget | undefined): string | undefined {
  if (!listen)
    return undefined
  const port = listen.resolvedPort ?? listen.port
  if (typeof port !== 'number')
    return undefined
  const protocol = listen.protocol ?? 'https'
  const address = listen.resolvedAddress ?? listen.address ?? 'auto'
  return `listener:${protocol}:${address}:${port}`
}

function cwdClaim(input: { cwd?: string, cwdKey?: string | null }): string | undefined {
  if (!input.cwd || input.cwdKey === undefined)
    return undefined
  return normalizeCwdKey(input.cwd, input.cwdKey) ?? undefined
}

function claimKeySet(input: {
  id?: string
  to?: string
  cwd?: string
  cwdKey?: string | null
  listen?: false | ListenerTarget
}): string[] {
  const claims: string[] = []
  if (input.id)
    claims.push(`id:${input.id}`)
  if (input.to)
    claims.push(`domain:${normalizeServiceHostname(input.to)}`)
  const cwd = cwdClaim(input)
  if (cwd)
    claims.push(`cwd:${cwd}`)
  const listener = listenerClaim(input.listen)
  if (listener)
    claims.push(listener)
  return claims
}

export async function normalizeManagedServiceInput(
  input: ManagedServiceInput,
  deps: ManagedServiceInputDeps = {},
): Promise<NormalizedManagedServiceInput> {
  if (input.id && !isValidId(input.id))
    throw new Error(`invalid managed site id: ${input.id}`)

  if (input.rawCwdKeys && input.rawCwdKeys.length > 1)
    throw new Error('repeated cwdKey markers are not allowed')

  if (typeof input.cwdKey === 'string' && !isValidId(input.cwdKey))
    throw new Error(`invalid cwdKey: ${input.cwdKey}`)

  const identityFree = !input.to
  const resolvedCwd = resolveManagedCwd(input.cwd, input.cwdBase)
  const finalCwd = input.cwdKey === undefined
    ? resolvedCwd
    : await (deps.realpath ?? defaultRealpath)(resolvedCwd)

  const listen = normalizeManagedListener(input.listen, identityFree)
  if (input.to && listen !== undefined)
    throw new Error('managed site definition cannot set both `to` and `listen`')
  if (listen && listen.port === 'upstream' && !input.upstreamPort)
    throw new Error('managed site listen port `upstream` requires `upstreamPort`')
  if (input.listenPortStart !== undefined) {
    if (!Number.isInteger(input.listenPortStart) || input.listenPortStart < 1024 || input.listenPortStart > 65535)
      throw new Error('invalid listen port start: expected an integer from 1024 through 65535')
    const listenPort = input.listen?.port
    if (listenPort !== undefined && listenPort !== 'auto')
      throw new Error('cannot set both a fixed listener port and listen port start')
    if (input.to)
      throw new Error('listen port start requires a dedicated auto listener, not a hostname route')
  }

  const idleTimeoutMs = input.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS

  return {
    id: input.id,
    to: input.to ? normalizeServiceHostname(input.to) : undefined,
    cwd: finalCwd,
    cwdKey: input.cwdKey,
    command: normalizeManagedCommand(input.command),
    serviceType: normalizeServiceType(input.serviceType),
    env: input.env,
    idleTimeoutMs,
    checkCwdOnIdle: input.checkCwdOnIdle,
    upstreamPort: input.upstreamPort,
    routes: input.routes,
    selfRegisters: input.selfRegisters,
    listen,
    listenPortStart: input.listenPortStart,
    ...(input.dependsOn ? { dependsOn: input.dependsOn } : {}),
    ...(input.dependsOnSelector ? { dependsOnSelector: input.dependsOnSelector } : {}),
  }
}

export async function expandConfigServiceInputs(
  path: string,
  deps: ExpandConfigServiceInputsDeps = {},
): Promise<NormalizedManagedServiceInput[]> {
  const normalized = (await loadConfigManagedSites(path, deps)).map(site => site.input)
  validateManagedSiteConflicts(normalized)
  return normalized
}

export async function loadConfigManagedSites(
  path: string,
  deps: ExpandConfigServiceInputsDeps = {},
): Promise<NormalizedConfigManagedSite[]> {
  const loaded: ProjectSitesConfig = deps.config
  ?? await (deps.tryLoadConfig ?? defaultTryLoadConfig)(path, {} as ProjectSitesConfig)
  ?? {}
  assertProjectSitesConfig(loaded)
  const sites = loaded.sites ?? []

  return Promise.all(sites.map(async (site, index) => {
    if ('dependsOnSelector' in site && site.dependsOnSelector !== undefined)
      throw new Error('config managed site does not accept dependsOnSelector')
    if (site.dependsOn && (!Array.isArray(site.dependsOn) || site.dependsOn.some(dep => typeof dep !== 'string')))
      throw new Error('config managed site dependsOn must be an array of dependency strings')

    return {
      index,
      ref: site.ref,
      dependsOn: site.dependsOn ?? [],
      input: await normalizeManagedServiceInput(managedSiteToInput(site, dirname(path)), deps),
    }
  }))
}

function assertProjectSitesConfig(value: ProjectSitesConfig): void {
  if ('onDemand' in value)
    throw new Error('rpx project config uses removed onDemand; move onDemand.sites to top-level sites')

  const unsupported = Object.keys(value).find(key => key !== 'sites')
  if (unsupported)
    throw new Error(`rpx project config only supports top-level sites; unsupported key: ${unsupported}`)

  if (value.sites !== undefined && !Array.isArray(value.sites))
    throw new Error('rpx project config sites must be an array')
}

export function validateManagedSiteConflicts(sites: NormalizedManagedServiceInput[]): void {
  const claims = new Map<string, string>()
  for (const site of sites) {
    const owner = site.id ?? site.to ?? site.cwd
    for (const claim of claimKeySet(site)) {
      const previous = claims.get(claim)
      if (previous)
        throw new Error(`duplicate managed site claim ${claim}: ${previous}, ${owner}`)
      claims.set(claim, owner)
    }
  }
}

export function validateAgainstRegistry(
  sites: NormalizedManagedServiceInput[],
  existing: Array<{ id: string, to?: string, path?: string, cwd?: string, cwdKey?: string | null, listen?: false | ListenerTarget }>,
  options: { allowSameIdReplacement?: boolean } = {},
): void {
  validateManagedSiteConflicts(sites)

  const replacing = options.allowSameIdReplacement === false
    ? new Set<string>()
    : new Set(sites.map(site => site.id).filter((value): value is string => Boolean(value)))

  if (options.allowSameIdReplacement === false) {
    const existingIds = new Set(existing.map(entry => entry.id))
    const duplicate = sites.find(site => site.id && existingIds.has(site.id))
    if (duplicate?.id)
      throw new Error(`managed site conflict on id:${duplicate.id}`)
  }

  const claims = new Map<string, string>()
  const claim = (key: string, owner: string) => {
    const previous = claims.get(key)
    if (previous && previous !== owner)
      throw new Error(`managed site conflict on ${key}: ${previous}, ${owner}`)
    claims.set(key, owner)
  }

  for (const entry of existing) {
    if (replacing.has(entry.id))
      continue
    for (const key of claimKeySet(entry))
      claim(key, entry.id)
  }

  for (const site of sites) {
    const owner = site.id ?? site.to ?? site.cwd
    for (const key of claimKeySet(site))
      claim(key, owner)
  }
}

export function materializeManagedSiteConfigs(inputs: NormalizedManagedServiceInput[]): SiteConfig[] {
  return inputs.map(normalizedInputToSiteConfig)
}
