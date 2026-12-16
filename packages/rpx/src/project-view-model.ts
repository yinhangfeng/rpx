import type { ConfigDefinitionReport, ConfigResolveReport, ConfigSiteDefinition, ResolvedConfigSite } from './config-resolve'
import type { SiteStatusDto } from './dashboard-status'
import type { DependencyRecordView, ParsedDependencySelector } from './dependency-selectors'
import type { ProjectViewAction, ProjectViewActionResult, ProjectViewDescriptor, ProjectViewErrorCode, ProjectViewModel, ProjectViewModelDeps, ProjectViewOperation, ProjectViewRow, ProjectViewState } from './project-view-types'
import { dirname, isAbsolute, normalize, relative, resolve, sep } from 'node:path'
import { resolveConfigDefinitions } from './config-resolve'
import { DEFAULT_DASHBOARD_SITE_PATH } from './dashboard-config'
import { isValidDependencyAlias, matchesSelector, parseDependencyValue, resolveSelector } from './dependency-selectors'
import { PROJECT_VIEW_SCHEMA_VERSION } from './project-view-types'
import { isListenerTarget } from './registry'
import { definitionLocator, isServiceUid, normalizeServiceHostname } from './service-identity'

// Shared by every model in this process, not just by one HTTP request/model.
const projectOperations = new Set<string>()
const unsafeText = /[\u0000-\u001F\u007F-\u009F\\]/
const liveStates = new Set(['sleeping', 'starting', 'running', 'failed', 'active'])
/** Site-panel path the daemon uses when its status omits one. */
const DEFAULT_SITE_PATH = DEFAULT_DASHBOARD_SITE_PATH

class ProjectModelError extends Error {
  constructor(readonly reason: ProjectViewErrorCode) {
    super(reason)
    this.name = 'ProjectModelError'
  }
}

function reasonOf(error: unknown): ProjectViewErrorCode {
  if (error instanceof ProjectModelError)
    return error.reason
  if (error instanceof Error && error.name === 'TimeoutError')
    return 'timeout'
  // 执行器已经把失败归好类（invalid-config / invalid-output / unavailable…），直接沿用，
  // 不再猜。跨模块按名字判断，避免打包后 instanceof 因模块实例不同而失效。
  if (error instanceof Error && error.name === 'ProjectExecutionError') {
    const code = (error as Error & { code?: ProjectViewErrorCode }).code
    if (code !== undefined) return code
  }
  return 'unavailable'
}

function checkAbort(signal?: AbortSignal): void {
  if (signal?.aborted)
    throw new ProjectModelError('unavailable')
}

/** Do not let a dependency that ignores AbortSignal hold its parent request open. */
function cancellable<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal)
    return promise
  if (signal.aborted)
    return Promise.reject(new ProjectModelError('unavailable'))
  return new Promise((accept, reject) => {
    const abort = () => {
      signal.removeEventListener('abort', abort)
      reject(new ProjectModelError('unavailable'))
    }
    signal.addEventListener('abort', abort, { once: true })
    promise.then(value => {
      signal.removeEventListener('abort', abort)
      accept(value)
    }, error => {
      signal.removeEventListener('abort', abort)
      reject(error)
    })
  })
}

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function validPath(value: unknown): value is string {
  return typeof value === 'string' && isAbsolute(value) && !unsafeText.test(value) && normalize(value) === value
}

function inside(root: string, cwd: string): boolean {
  const path = relative(root, cwd)
  return path === '' || (!isAbsolute(path) && path !== '..' && !path.startsWith(`..${sep}`))
}

function safeLabel(value: unknown, fallback: string): string {
  return typeof value === 'string' && /^[\p{L}\p{N}._ -]{1,128}$/u.test(value) ? value : fallback
}

function safeBranch(value: string | null): string | null {
  return value !== null && !value.startsWith('/') && /^[\p{L}\p{N}._/-]{1,256}$/u.test(value) ? value : null
}

function safeUrl(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 4096 || unsafeText.test(value) || /%(?:0[0-9a-f]|1[0-9a-f]|7f|5c)/i.test(value) || value !== value.trim() || !/^https?:\/\//i.test(value))
  return null
  try {
    const url = new URL(value)
    return (url.protocol === 'http:' || url.protocol === 'https:') && url.hostname && !url.username && !url.password ? url.href : null
  }
  catch {
    return null
  }
}

/** The site panel on the loopback origin, mirroring how `dashboardUrl` is built. */
function sitePanelUrl(localUrl: unknown, sitePath: string): string | null {
  const safe = safeUrl(localUrl)
  if (!safe)
    return null
  try {
    const url = new URL(safe)
    url.pathname = `${sitePath.replace(/\/$/, '')}/`
    url.search = ''
    url.hash = ''
    return url.toString()
  }
  catch {
    return null
  }
}

interface ConfigDefinitionSnapshot {
  sites: ConfigSiteDefinition[]
  error?: ProjectViewErrorCode
}

interface ConfigSnapshot {
  sites: ResolvedConfigSite[]
  error?: ProjectViewErrorCode
}

/** The CLI envelope is untrusted, even though the loader has a TS return type. */
function validateConfig(value: ConfigResolveReport, configPath: string): ResolvedConfigSite[] {
  const invalid = () => { throw new ProjectModelError('invalid-config') }
  if (!object(value) || value.schemaVersion !== 1 || value.configPath !== configPath || !Array.isArray(value.sites) || value.sites.length > 4096)
    return invalid()
  const refs = new Map<string, ResolvedConfigSite>()
  const indices = new Set<number>()
  const uids = new Set<string>()
  const sites: ResolvedConfigSite[] = []
  for (const item of value.sites) {
    if (!object(item) || !Number.isSafeInteger(item.index) || item.index < 0 || indices.has(item.index)
      || !(item.ref === null || (typeof item.ref === 'string' && isValidDependencyAlias(item.ref) && item.ref !== 'dep'))
      || !(item.id === null || (typeof item.id === 'string' && isValidDependencyAlias(item.id)))
      || !(item.to === null || typeof item.to === 'string') || !validPath(item.cwd)
      || !(item.cwdKey === null || (typeof item.cwdKey === 'string' && isValidDependencyAlias(item.cwdKey)))
      || (item.persistence !== 'persistent' && item.persistence !== 'ephemeral')
      || !(item.uid === null || isServiceUid(item.uid)) || typeof item.registered !== 'boolean'
      || item.registered !== (item.uid !== null) || (item.uid !== null && uids.has(item.uid))
      || !Array.isArray(item.dependsOn) || item.dependsOn.length > 4096
      || item.dependsOn.some(dep => typeof dep !== 'string' || dep.length > 4096 || unsafeText.test(dep)))
    return invalid()
    if (item.to !== null) {
      try { normalizeServiceHostname(item.to) }
      catch { return invalid() }
    }
    if (item.ref !== null && refs.has(item.ref))
      return invalid()
    // Explicit projection prevents future/raw CLI fields becoming page fields.
    const site: ResolvedConfigSite = {
      index: item.index, ref: item.ref, id: item.id, to: item.to, cwd: item.cwd, cwdKey: item.cwdKey,
      persistence: item.persistence, uid: item.uid, registered: item.registered, dependsOn: [...item.dependsOn],
    }
    sites.push(site)
    indices.add(site.index)
    if (site.ref !== null)
      refs.set(site.ref, site)
    if (site.uid !== null)
      uids.add(site.uid)
  }
  const marks = new Map<ResolvedConfigSite, boolean>()
  const visit = (site: ResolvedConfigSite): void => {
    if (marks.get(site) === true)
      return invalid()
    if (marks.get(site) === false)
      return
    marks.set(site, true)
    if (site.persistence === 'ephemeral' && site.dependsOn.length)
      return invalid()
    const aliases = new Set<string>()
    for (const raw of site.dependsOn) {
      let dependency
      try { dependency = parseDependencyValue(raw, { allowConfigRef: true }) }
      catch { return invalid() }
      const alias = dependency.parsed.kind === 'ref' ? dependency.parsed.value : dependency.alias
      if (alias && aliases.has(alias))
        return invalid()
      if (alias)
        aliases.add(alias)
      if (dependency.parsed.kind === 'ref') {
        const target = refs.get(dependency.parsed.value)
        if (dependency.alias || !target || target.persistence !== 'persistent')
          return invalid()
        visit(target)
      }
    }
    marks.set(site, false)
  }
  for (const site of sites)
    visit(site)
  return sites
}

function validateDefinitions(value: ConfigDefinitionReport, configPath: string): ConfigSiteDefinition[] {
  const invalid = () => { throw new ProjectModelError('invalid-config') }
  if (!object(value) || value.schemaVersion !== 1 || value.configPath !== configPath || !Array.isArray(value.sites) || value.sites.length > 4096)
    return invalid()
  const identities = new Set<string>()
  const sites = value.sites.map(item => {
    if (!object(item) || !(item.ref === undefined || typeof item.ref === 'string')
      || !(item.id === undefined || typeof item.id === 'string') || !(item.to === undefined || typeof item.to === 'string')
      || !(item.cwdKey === undefined || item.cwdKey === null || typeof item.cwdKey === 'string')
      || (item.listen !== undefined && !isListenerTarget(item.listen)) || !Array.isArray(item.dependsOn) || item.dependsOn.length > 4096)
      return invalid()
    const listen = item.listen
    const site: ConfigSiteDefinition = {
      index: item.index, ref: item.ref, id: item.id, to: item.to, cwd: item.cwd, cwdKey: item.cwdKey,
      dependsOn: [...item.dependsOn], ...(listen ? { listen: {
        protocol: listen.protocol, address: listen.address, port: listen.port,
        resolvedAddress: listen.resolvedAddress, resolvedPort: listen.resolvedPort,
      } } : {}),
    }
    const locator = definitionLocator(site)
    if (locator) {
      const key = JSON.stringify(locator)
      if (identities.has(key)) return invalid()
      identities.add(key)
    }
    return site
  })
  // Validate display fields and dependency closure without looking up any registry result.
  validateConfig({ schemaVersion: 1, configPath, sites: resolveConfigDefinitions(sites, []) }, configPath)
  return sites
}

function fingerprint(site: ConfigSiteDefinition): string {
  return JSON.stringify([site.ref, site.cwd, site.cwdKey, site.id, site.to, site.listen, site.dependsOn])
}

interface Binding { uid: string; identity: string }
interface ConfigRequest { controller: AbortController; promise: Promise<ConfigDefinitionSnapshot>; consumers: number }
interface ViewContext { definitions: ConfigDefinitionSnapshot; snapshot: ConfigSnapshot; live: SiteStatusDto[]; byUid: Map<string, SiteStatusDto>; state: ProjectViewState }

export function createProjectViewModel(descriptor: ProjectViewDescriptor, deps: ProjectViewModelDeps): ProjectViewModel {
  // Capture the private descriptor rather than trusting later caller mutation.
  descriptor = { ...descriptor }
  let cached: ConfigDefinitionSnapshot | undefined
  let pending: ConfigRequest | undefined
  const bindings = new Map<string, Binding>()
  const now = deps.now ?? Date.now
  const lockKey = resolve(descriptor.root)

  function expired(): boolean { return descriptor.expiresAt !== null && now() >= descriptor.expiresAt }

  async function config(refresh: boolean, signal?: AbortSignal): Promise<ConfigDefinitionSnapshot> {
    checkAbort(signal)
    if (!refresh && cached && !pending)
      return cached
    if (!pending) {
      cached = undefined
      const request: ConfigRequest = { controller: new AbortController(), consumers: 0, promise: Promise.resolve({ sites: [] }) }
      pending = request
      request.promise = Promise.resolve().then(async (): Promise<ConfigDefinitionSnapshot> => {
        try {
          const report = await deps.loadConfig(descriptor.configPath, request.controller.signal)
          checkAbort(request.controller.signal)
          const sites = validateDefinitions(report, descriptor.configPath)
          const snapshot: ConfigDefinitionSnapshot = { sites, ...(sites.length === 0 ? { error: 'invalid-config' as const } : {}) }
          if (pending === request && !request.controller.signal.aborted) {
            cached = snapshot
            for (const [ref, binding] of bindings) {
              const site = sites.find(item => item.ref === ref)
              if (!site || definitionLocator(site) !== null || fingerprint(site) !== binding.identity)
                bindings.delete(ref)
            }
          }
          return snapshot
        }
        catch (error) {
          // 配置在进程内读取，除「请求被取消」外没有别的失败来源：要么这份配置没给出
          // 可用结果（invalid-config），要么是超时。不再把读取失败说成环境问题。
          const reason = reasonOf(error)
          const aborted = request.controller.signal.aborted
          return { sites: [], error: reason === 'timeout' ? 'timeout' : aborted ? 'unavailable' : 'invalid-config' }
        }
        finally {
          if (pending === request)
            pending = undefined
        }
      })
    }
    const request = pending
    request.consumers++
    try { return await cancellable(request.promise, signal) }
    finally {
      request.consumers--
      if (request.consumers === 0 && pending === request) {
        request.controller.abort()
        pending = undefined
      }
    }
  }

  function uidOf(site: ResolvedConfigSite, definitions: readonly ConfigSiteDefinition[]): string | null {
    if (site.uid !== null || site.persistence !== 'ephemeral') return site.uid
    const binding = site.ref === null ? undefined : bindings.get(site.ref)
    const definition = definitions.find(item => item.ref === site.ref)
    return binding && definition && fingerprint(definition) === binding.identity ? binding.uid : null
  }

  async function inScope(cwd: string, signal?: AbortSignal): Promise<boolean> {
    checkAbort(signal)
    if (!validPath(descriptor.root) || !validPath(cwd) || !inside(descriptor.root, cwd))
      return false
    try {
      const [root, canonical] = await cancellable(Promise.all([deps.canonicalDirectory(descriptor.root), deps.canonicalDirectory(cwd)]), signal)
      checkAbort(signal)
      return root === descriptor.root && canonical === cwd && inside(root, canonical)
    }
    catch (error) {
      checkAbort(signal)
      if (error instanceof ProjectModelError)
        throw error
      return false
    }
  }

  function page(services: ProjectViewRow[], error?: ProjectViewErrorCode): ProjectViewState {
    return {
      schemaVersion: PROJECT_VIEW_SCHEMA_VERSION,
      project: {
        name: safeLabel(descriptor.name, 'Project'), branch: safeBranch(descriptor.branch),
        config: validPath(descriptor.root) && validPath(descriptor.configPath) ? relative(descriptor.root, descriptor.configPath) || '.' : 'rpx.config.ts',
        expiresAt: descriptor.expiresAt,
      },
      services, updatedAt: new Date(now()).toISOString(), ...(error ? { configError: error } : {}),
    }
  }

  async function context(refresh: boolean, signal?: AbortSignal): Promise<ViewContext> {
    checkAbort(signal)
    if (expired())
      return { definitions: { sites: [] }, snapshot: { sites: [], error: 'expired' }, live: [], byUid: new Map(), state: page([], 'expired') }
    const definitions = await config(refresh, signal)
    let snapshot: ConfigSnapshot = { sites: [], error: definitions.error }
    if (!definitions.error) {
      try {
        const report = await cancellable(deps.resolveConfig({ schemaVersion: 1, configPath: descriptor.configPath, sites: definitions.sites }, signal), signal)
        checkAbort(signal)
        snapshot = { sites: validateConfig(report, descriptor.configPath) }
      }
      catch (error) { checkAbort(signal); snapshot.error = reasonOf(error) }
    }
    let live: SiteStatusDto[] = []
    let liveError: ProjectViewErrorCode | undefined
    let sitePath = DEFAULT_SITE_PATH
    try {
      const status = await cancellable(deps.live(), signal)
      if (object(status) && object(status.dashboard) && typeof status.dashboard.sitePath === 'string' && status.dashboard.sitePath.startsWith('/'))
        sitePath = status.dashboard.sitePath
      if (!object(status) || !Array.isArray(status.services))
        throw new ProjectModelError('unavailable')
      const counts = new Map<string, number>()
      for (const service of status.services) {
        if (object(service) && isServiceUid(service.uid))
          counts.set(service.uid, (counts.get(service.uid) ?? 0) + 1)
      }
      live = status.services.filter(service => object(service) && isServiceUid(service.uid) && counts.get(service.uid) === 1
        && (service.kind === 'managed' || service.kind === 'static') && (service.persistence === 'persistent' || service.persistence === 'ephemeral'))
    }
    catch (error) { checkAbort(signal); liveError = reasonOf(error) }
    const byUid = new Map(live.map(service => [service.uid, service]))
    const used = new Set<string>()
    const rows: ProjectViewRow[] = []
    for (const site of snapshot.sites) {
      const uid = uidOf(site, definitions.sites)
      const service = uid === null ? undefined : byUid.get(uid)
      if (uid !== null)
        used.add(uid)
      const scoped = await inScope(site.cwd, signal) && (!service || (service.cwd === site.cwd && await inScope(service.cwd, signal)))
      const row: ProjectViewRow = {
        key: site.ref ?? `config:${site.index}`, ref: site.ref, uid, name: site.ref ?? site.id ?? site.to ?? `Service ${site.index + 1}`,
        directory: relative(descriptor.root, site.cwd) || '.', source: 'config', kind: service?.kind ?? 'managed', persistence: site.persistence,
        registered: site.registered || uid !== null, state: service && liveStates.has(service.state) ? service.state : uid === null ? 'unregistered' : 'unknown',
        publicUrl: safeUrl(service?.publicUrl), dashboardUrl: safeUrl(service?.dashboardUrl),
        localUrl: safeUrl(service?.localUrl), localDashboardUrl: sitePanelUrl(service?.localUrl, sitePath), actions: [],
        ...(!scoped ? { outsideProject: true as const } : {}),
      }
      if (scoped && row.kind === 'managed') {
        if ((site.ref !== null || service) && (!service || service.capabilities?.canStart === true)
          && (site.ref !== null ? await startScope(site, snapshot.sites, definitions.sites, live, signal) : await registryScope(service!, live, signal)) === undefined)
        row.actions.push('start')
        if (service?.capabilities?.canStop === true)
          row.actions.push('stop')
        if (service?.capabilities?.canRestart === true && await registryScope(service, live, signal) === undefined)
          row.actions.push('restart')
      }
      rows.push(row)
    }
    for (const service of live) {
      if (used.has(service.uid) || !validPath(service.cwd) || !await inScope(service.cwd, signal))
        continue
      const actions: ProjectViewAction[] = []
      if (service.kind === 'managed') {
        if (service.capabilities?.canStart === true && await registryScope(service, live, signal) === undefined)
          actions.push('start')
        if (service.capabilities?.canStop === true)
          actions.push('stop')
        if (service.capabilities?.canRestart === true && await registryScope(service, live, signal) === undefined)
          actions.push('restart')
      }
      rows.push({
        key: `uid:${service.uid}`, ref: null, uid: service.uid, name: safeLabel(service.id, service.uid), directory: relative(descriptor.root, service.cwd) || '.',
        source: 'registry', kind: service.kind, persistence: service.persistence, registered: true,
        state: liveStates.has(service.state) ? service.state : 'unknown', publicUrl: safeUrl(service.publicUrl), dashboardUrl: safeUrl(service.dashboardUrl),
        localUrl: safeUrl(service.localUrl), localDashboardUrl: sitePanelUrl(service.localUrl, sitePath), actions,
      })
    }
    checkAbort(signal)
    return { definitions, snapshot, live, byUid, state: page(rows, snapshot.error ?? liveError) }
  }

  function record(service: SiteStatusDto): DependencyRecordView {
    const registration = object(service.registration) ? service.registration : undefined
    // Persistent records carry cwdKey, while the older dashboard registration
    // type does not declare it. Narrow the runtime field without widening shared DTOs.
    const rawCwdKey = registration && 'cwdKey' in registration ? registration.cwdKey : undefined
    const cwdKey = rawCwdKey === null || (typeof rawCwdKey === 'string' && isValidDependencyAlias(rawCwdKey)) ? rawCwdKey : undefined
    return { uid: service.uid, id: service.id, to: typeof registration?.to === 'string' ? registration.to : service.host,
    cwd: service.cwd, cwdKey, listen: service.listener ?? registration?.listen }
  }

  async function selector(raw: string, allowRef: boolean, signal?: AbortSignal): Promise<ParsedDependencySelector> {
    const parsed = parseDependencyValue(raw, { allowConfigRef: allowRef }).parsed
    if (parsed.kind === 'cwd') {
      const path = resolve(dirname(descriptor.configPath), parsed.value)
      if (!await inScope(path, signal))
        throw new ProjectModelError('outside-project')
      return { ...parsed, value: path }
    }
    return parsed
  }

  /** Registry start/restart can transitively wake dependencies, including selector edges. */
  async function registryScope(service: SiteStatusDto, live: SiteStatusDto[], signal?: AbortSignal, visited = new Set<string>()): Promise<ProjectViewErrorCode | undefined> {
    if (visited.has(service.uid))
      return undefined
    visited.add(service.uid)
    if (!validPath(service.cwd) || !await inScope(service.cwd, signal))
      return 'outside-project'
    try {
      const registration = object(service.registration) ? service.registration : undefined
      const edges = registration?.dependsOn ?? []
      const selectors = registration?.dependsOnSelector ?? []
      if (!Array.isArray(edges) || !Array.isArray(selectors))
        return 'invalid-config'
      const targets = new Set<string>()
      for (const edge of edges) {
        if (!object(edge) || !isServiceUid(edge.uid))
          return 'invalid-config'
        targets.add(edge.uid)
      }
      for (const edge of selectors) {
        if (!object(edge) || typeof edge.selector !== 'string' || unsafeText.test(edge.selector))
          return 'invalid-config'
        const resolution = resolveSelector(live.map(record), await selector(edge.selector, false, signal))
        if (resolution.kind !== 'match' || !resolution.record.uid)
          return 'invalid-config'
        targets.add(resolution.record.uid)
      }
      for (const uid of targets) {
        const target = live.find(item => item.uid === uid)
        if (!target)
          return 'invalid-config'
        const error = await registryScope(target, live, signal, visited)
        if (error)
          return error
      }
      return undefined
    }
    catch (error) { checkAbort(signal); return error instanceof ProjectModelError ? error.reason : 'invalid-config' }
  }

  async function startScope(site: ResolvedConfigSite, sites: ResolvedConfigSite[], definitions: readonly ConfigSiteDefinition[], live: SiteStatusDto[], signal?: AbortSignal): Promise<ProjectViewErrorCode | undefined> {
    const selected = new Set<ResolvedConfigSite>()
    const collect = (item: ResolvedConfigSite): void => {
      if (selected.has(item))
        return
      selected.add(item)
      for (const raw of item.dependsOn) {
        const parsed = parseDependencyValue(raw, { allowConfigRef: true }).parsed
        if (parsed.kind === 'ref')
          collect(sites.find(candidate => candidate.ref === parsed.value)!)
      }
    }
    try {
      collect(site)
      const virtual = live.map(record)
      for (const item of selected) {
        if (!await inScope(item.cwd, signal))
          return 'outside-project'
        const uid = uidOf(item, definitions)
        const existing = uid === null ? undefined : live.find(candidate => candidate.uid === uid)
        // A registry identity without a live DTO has no verifiable current cwd
        // or kind. Show unknown, but do not grant a lifecycle operation yet.
        if (uid !== null && !existing)
          return 'unknown-service'
        if (existing && (existing.kind === 'static' || existing.cwd !== item.cwd || !await inScope(existing.cwd!, signal)))
          return existing.kind === 'static' ? 'invalid-request' : 'outside-project'
        if (uid !== null) {
          const index = virtual.findIndex(candidate => candidate.uid === uid)
          if (index >= 0)
            virtual.splice(index, 1)
        }
        virtual.push({ uid: uid ?? `config:${item.index}`, id: item.id ?? undefined, to: item.to ?? undefined, cwd: item.cwd, cwdKey: item.cwdKey })
      }
      for (const item of selected) {
        for (const raw of item.dependsOn) {
          const parsed = await selector(raw, true, signal)
          if (parsed.kind === 'ref')
            continue
          const candidates = virtual.filter(candidate => parsed.kind === 'uid' ? candidate.uid?.startsWith(parsed.value) : matchesSelector(candidate, parsed))
          if (candidates.length !== 1)
            return 'invalid-config'
          const candidate = candidates[0]!
          if (!candidate.cwd || !await inScope(candidate.cwd, signal))
            return 'outside-project'
          const existing = live.find(service => service.uid === candidate.uid)
          if (existing) {
            const error = await registryScope(existing, live, signal)
            if (error)
              return error
          }
        }
      }
      return undefined
    }
    catch (error) { checkAbort(signal); return error instanceof ProjectModelError ? error.reason : 'invalid-config' }
  }

  async function state(refresh = false, signal?: AbortSignal): Promise<ProjectViewState> {
    return (await context(refresh, signal)).state
  }

  async function action(target: { ref?: string; uid?: string }, verb: ProjectViewAction, signal?: AbortSignal): Promise<ProjectViewActionResult> {
    if (!object(target) || Object.keys(target).some(key => key !== 'ref' && key !== 'uid') || !['start', 'stop', 'restart'].includes(verb)
      || (target.ref !== undefined) === (target.uid !== undefined)
      || (target.ref !== undefined && (!isValidDependencyAlias(target.ref) || target.ref === 'dep'))
      || (target.uid !== undefined && !isServiceUid(target.uid)))
    return { ok: false, reason: 'invalid-request' }
    if (expired())
      return { ok: false, reason: 'expired' }
    if (signal?.aborted)
      return { ok: false, reason: 'unavailable' }
    if (projectOperations.has(lockKey))
      return { ok: false, reason: 'busy' }
    projectOperations.add(lockKey)
    let attempted = false
    let output: ProjectViewActionResult
    try {
      const view = await context(true, signal)
      checkAbort(signal)
      if (expired())
        throw new ProjectModelError('expired')
      const site = target.ref === undefined ? undefined : view.snapshot.sites.find(item => item.ref === target.ref)
      if (target.ref !== undefined && !site)
        throw new ProjectModelError(view.snapshot.error ?? 'unknown-service')
      const uid = site ? uidOf(site, view.definitions.sites) : target.uid!
      const service = uid === null ? undefined : view.byUid.get(uid)
      const row = site ? view.state.services.find(item => item.ref === site.ref) : view.state.services.find(item => item.uid === uid)
      if (!row)
        throw new ProjectModelError(service ? 'outside-project' : 'unknown-service')
      if (row.outsideProject)
        throw new ProjectModelError('outside-project')
      if (row.kind === 'static')
        throw new ProjectModelError('invalid-request')
      let operation: ProjectViewOperation
      if (site && verb === 'start') {
        if (!validPath(descriptor.configPath) || !inside(descriptor.root, descriptor.configPath) || !await inScope(dirname(descriptor.configPath), signal))
          throw new ProjectModelError('outside-project')
        const error = await startScope(site, view.snapshot.sites, view.definitions.sites, view.live, signal)
        if (error)
          throw new ProjectModelError(error)
        operation = { action: 'start', scopeRoot: descriptor.root, configPath: descriptor.configPath, ref: site.ref! }
      }
      else {
        if (!service || !uid)
          throw new ProjectModelError('unknown-service')
        if (!validPath(service.cwd) || !await inScope(service.cwd, signal))
          throw new ProjectModelError('outside-project')
        if (verb !== 'stop') {
          const error = await registryScope(service, view.live, signal)
          if (error)
            throw new ProjectModelError(error)
        }
        operation = { action: verb, scopeRoot: descriptor.root, uid }
      }
      if (!row.actions.includes(verb))
        throw new ProjectModelError('invalid-request')
      checkAbort(signal)
      attempted = true
      // Keep the project lock until the actual executor settles, even when its
      // parent aborts: an executor ignoring cancellation must not overlap writes.
      const outcome = await deps.run(operation, signal)
      checkAbort(signal)
      if (!object(outcome) || typeof outcome.ok !== 'boolean')
        throw new ProjectModelError('invalid-output')
      if (!outcome.ok) {
        const allowed: ProjectViewErrorCode[] = ['invalid-request', 'expired', 'unavailable', 'invalid-config', 'unknown-service', 'outside-project', 'busy', 'timeout', 'failed', 'invalid-output']
        throw new ProjectModelError(allowed.includes(outcome.reason!) ? outcome.reason! : 'failed')
      }
      if (!isServiceUid(outcome.uid) || (operation.uid !== undefined && operation.uid !== outcome.uid) || (site?.uid && site.uid !== outcome.uid))
        throw new ProjectModelError('invalid-output')
      if (site?.ref && site.persistence === 'ephemeral' && verb === 'start') {
        const definition = view.definitions.sites.find(item => item.ref === site.ref)!
        bindings.set(site.ref, { uid: outcome.uid, identity: fingerprint(definition) })
      }
      output = { ok: true, uid: outcome.uid, state: view.state }
    }
    catch (error) { output = { ok: false, reason: reasonOf(error) } }
    try {
      // No aborted parent signal here: daemon-side work may already have landed.
      if (attempted) {
        const refreshed = await state(true)
        output = { ...output, state: refreshed }
      }
    }
    catch { /* The operation result remains stable when best-effort refresh fails. */ }
    finally { projectOperations.delete(lockKey) }
    return output
  }

  return { state, action }
}
