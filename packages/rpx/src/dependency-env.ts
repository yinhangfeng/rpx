import type { DependencyRecordView } from './dependency-selectors'
import type { ListenerTarget } from './registry'
import type { ServiceUid } from './service-identity'
import type { ResolvedDependency, SelectorDependency } from './types'
import { isLoopbackBindAddress, isWildcardBindAddress, selectLanIPv4 } from './dedicated-listeners'
import { effectiveDependencyUids, resolveRawSelector } from './dependency-selectors'

export type { DependencyRecordView } from './dependency-selectors'

export class UnresolvedDependencyError extends Error {
  readonly envKey: string
  readonly selector: string

  constructor(envKey: string, selector: string, message: string) {
    super(message)
    this.name = 'UnresolvedDependencyError'
    this.envKey = envKey
    this.selector = selector
  }
}

/**
 * A template names an alias this service never declared. That is a *soft*
 * binding: a runtime `--depends-on` may bind it later, so rendering decides
 * per template whether to leave an empty value, drop the key, or fail.
 */
export class UnknownDependencyReferenceError extends Error {
  constructor(name: string) {
    super(`unknown dependency reference ${JSON.stringify(name)}`)
    this.name = 'UnknownDependencyReferenceError'
  }
}

type Helper = 'url' | 'host' | 'port' | 'publicUrl' | 'publicHost'
const HELPERS: Helper[] = ['url', 'host', 'port', 'publicUrl', 'publicHost']
const TEMPLATE_RE = /\$\{([^}]+)\}/g

interface ParsedTemplate {
  name: string
  helper: Helper
  /** Trailing `?` marks the whole environment key optional. */
  optional: boolean
}

export interface DependencyEnvOptions {
  owner: DependencyRecordView
  records: readonly DependencyRecordView[]
  /** Explicit environment values to render (typically the owner's raw env). */
  env?: Record<string, string>
}

export interface RenderedDependencyEnv {
  /** Values to merge over the inherited environment. */
  env: Record<string, string>
  /**
   * Keys whose optional template (`${alias.helper?}`) had no usable binding —
   * the alias is unknown, or it is bound to a record that no longer resolves.
   * They must be deleted from the inherited environment rather than set to an
   * empty string, so the child sees no value at all.
   */
  unset: string[]
  /**
   * Keys rendered as `''` because a non-optional whole-value template had no
   * binding. The child sees an empty value and falls back to its own default,
   * which is what distinguishes these from {@link unset}.
   */
  empty: string[]
  /**
   * Keys whose value contained a dependency template. Reporting surfaces use
   * this to show only what a binding contributed: a literal value may be a
   * secret that must not be echoed back.
   */
  templated: string[]
}

interface NamedTarget {
  uid: ServiceUid
  /** Raw selector text when the edge came from dependsOnSelector. */
  rawSelector?: string
}

/**
 * How a dependent service reaches this listener from the same machine.
 *
 * A listener bound to a concrete LAN address also answers on
 * `127.0.0.1:<port>` in plain HTTP, so the dependency URL is
 * `http://localhost:<port>`: no certificate to trust, no TLS on the loopback,
 * and it survives a LAN address change. Loopback and wildcard binds already
 * answer locally and keep their configured protocol.
 */
function localEndpoint(address: string, protocol: string, port: ListenerTarget['port'], localAddress?: string): { protocol: string, host: string } {
  // Same-number listeners are the child process's own loopback port: rpx binds
  // the configured address only, so there is no alias to point a URL at.
  if (port === 'upstream')
    return { protocol, host: address }
  // The alias is used only when it actually bound, so a dependent service is
  // never pointed at whatever process happens to own the loopback port.
  if (localAddress)
    return { protocol: 'http', host: localAddress === '::1' ? '::1' : 'localhost' }
  if (isLoopbackBindAddress(address) || isWildcardBindAddress(address))
    return { protocol, host: 'localhost' }
  return { protocol, host: address }
}

/** A wildcard bind has no address of its own; publish the LAN address instead. */
function wildcardPublicHost(): string {
  try {
    return selectLanIPv4()
  }
  catch {
    return 'localhost'
  }
}

interface ResolvedTarget {
  uid: ServiceUid
  /** Loopback endpoint: what a local consumer should dial. */
  protocol: string
  host: string
  port: number
  /** The listener's own address, for callers that must reach it as published. */
  publicUrl: string
  publicHost: string
}

function resolveTarget(
  target: NamedTarget,
  records: readonly DependencyRecordView[],
): ResolvedTarget | undefined {
  const record = records.find(item => item.uid === target.uid)
  const listen = record?.listen
  if (!record || !record.uid || listen === undefined || listen === false)
    return undefined
  const resolvedAddress = listen.resolvedAddress
  ?? (typeof listen.address === 'string' && listen.address !== 'auto' ? listen.address : undefined)
  const resolvedPort = listen.resolvedPort
  ?? (typeof listen.port === 'number' ? listen.port : undefined)
  if (!resolvedAddress || resolvedPort === undefined)
    return undefined
  const endpoint = localEndpoint(resolvedAddress, listen.protocol ?? 'https', listen.port, listen.localAddress)
  const publicProtocol = listen.protocol ?? 'https'
  const publicHost = isWildcardBindAddress(resolvedAddress) ? wildcardPublicHost() : resolvedAddress
  const urlHost = publicHost.includes(':') ? `[${publicHost}]` : publicHost
  return {
    uid: record.uid,
    protocol: endpoint.protocol,
    host: endpoint.host,
    port: resolvedPort,
    publicUrl: `${publicProtocol}://${urlHost}:${resolvedPort}`,
    publicHost,
  }
}

/**
 * Resolve a template name against the owner's DECLARED dependencies only:
 * - `dep` selects the sole declared dependency
 * - an alias resolves through either field
 * - a uid/uid-prefix must identify one of the declared dependency uids
 *
 * Names that match an unrelated service in the registry are rejected, so
 * templates cannot imply undeclared ordering or bypass the dependency model.
 */
function findNamedTarget(
  name: string,
  owner: DependencyRecordView,
  records: readonly DependencyRecordView[],
): NamedTarget {
  const declaredUids = new Set(effectiveDependencyUids(owner, records))
  const aliased = new Map<string, NamedTarget>()
  for (const edge of owner.dependsOn ?? [])
    aliased.set(edge.alias ?? edge.uid, { uid: edge.uid })
  // Dangling selectors are addressable by alias (or selector text) even while
  // they resolve to nothing, so rendering can raise the typed unresolved error.
  for (const entry of owner.dependsOnSelector ?? []) {
    const uid = resolveRawSelector(records, entry.selector)
    aliased.set(entry.alias ?? entry.selector, uid ? { uid, rawSelector: entry.selector } : { uid: '' as ServiceUid, rawSelector: entry.selector })
  }

  if (name === 'dep') {
    if (declaredUids.size === 0)
      throw new Error(`"dep" reference requires exactly one dependency, but the service has none`)
    if (declaredUids.size > 1)
      throw new Error(`"dep" reference is ambiguous: the service has ${declaredUids.size} dependencies; use an alias or uid`)
    return { uid: [...declaredUids][0]! }
  }

  const byAlias = aliased.get(name)
  if (byAlias)
    return byAlias

  const uidMatches = records.filter(record => record.uid && (record.uid === name.toLowerCase() || (/^[0-9a-f]{4,}$/i.test(name) && record.uid.startsWith(name.toLowerCase()))))
  if (uidMatches.length === 1 && uidMatches[0]!.uid) {
    const targetUid = uidMatches[0]!.uid
    if (!declaredUids.has(targetUid))
      throw new Error(`dependency reference ${JSON.stringify(name)} is not declared by this service`)
    return { uid: targetUid }
  }
  if (uidMatches.length > 1)
    throw new Error(`dependency uid prefix ${JSON.stringify(name)} is ambiguous (${uidMatches.length} matches)`)
  if (/^[0-9a-f]{1,3}$/i.test(name))
    throw new Error(`dependency uid prefix ${JSON.stringify(name)} is too short; use at least 4 hex characters`)

  throw new UnknownDependencyReferenceError(name)
}

function parseTemplate(expression: string): ParsedTemplate {
  const dot = expression.lastIndexOf('.')
  if (dot <= 0)
    throw new Error(`invalid dependency template \${${expression}}; expected <name>.<helper>`)
  const name = expression.slice(0, dot)
  let helper = expression.slice(dot + 1)
  const optional = helper.endsWith('?')
  if (optional)
    helper = helper.slice(0, -1)
  if (!HELPERS.includes(helper as Helper))
    throw new Error(`unknown dependency helper ${JSON.stringify(helper)}; expected one of ${HELPERS.join(', ')}`)
  return { name, helper: helper as Helper, optional }
}

function applyHelper(helper: Helper, resolved: ResolvedTarget): string {
  if (helper === 'host')
    return resolved.host
  if (helper === 'port')
    return String(resolved.port)
  if (helper === 'publicUrl')
    return resolved.publicUrl
  if (helper === 'publicHost')
    return resolved.publicHost
  // `host` stays bare so callers can compose with it; only the URL brackets.
  const host = resolved.host.includes(':') && !resolved.host.startsWith('[') ? `[${resolved.host}]` : resolved.host
  return `${resolved.protocol}://${host}:${resolved.port}`
}

/**
 * Render environment values, replacing `${name.helper}` references with the
 * dependency's listener address. `url`/`host`/`port` describe the loopback
 * endpoint a local consumer should dial; `publicUrl`/`publicHost` describe the
 * address the listener publishes for remote clients.
 *
 * Two binding kinds are distinguished:
 *
 * - **Soft**: the alias is not declared at all, so a runtime `--depends-on` may
 *   bind it. When it is unbound, a whole-value template renders `''` so the
 *   child falls back to its own default.
 * - **Optional** (`${a.b?}`): the key is dropped instead, which the caller
 *   applies by deleting it from the inherited environment (see
 *   {@link RenderedDependencyEnv.unset}). This holds for an unknown alias *and*
 *   for a declared alias whose record no longer resolves — pruning the backend
 *   checkout must not stop the dependent from starting.
 * - **Hard**: a non-optional template whose alias is declared but cannot be
 *   resolved is an {@link UnresolvedDependencyError} — a spawn blocker.
 *
 * An unbound alias inside a larger value (`https://${a.host}:${a.port}`) is an
 * error: neither an empty value nor a dropped key would produce a usable URL.
 */
export function renderDependencyEnv(options: DependencyEnvOptions): RenderedDependencyEnv {
  const env = options.env ?? {}
  const rendered: Record<string, string> = {}
  const unset: string[] = []
  const empty: string[] = []
  const templated: string[] = []

  for (const [key, rawValue] of Object.entries(env)) {
    const expressions = [...rawValue.matchAll(TEMPLATE_RE)].map(match => match[1] as string)
    if (expressions.length === 0) {
      rendered[key] = rawValue
      continue
    }

    templated.push(key)
    const templates = expressions.map(parseTemplate)
    const wholeValueIsOneTemplate = templates.length === 1 && rawValue.trim() === `\${${expressions[0]}}`
    if (!wholeValueIsOneTemplate && templates.some(template => template.optional))
      throw new Error(`env ${key}: an optional "\${...?}" template must be the whole value, not part of ${JSON.stringify(rawValue)}`)

    let index = 0
    let dropped = false
    const value = rawValue.replace(TEMPLATE_RE, (match: string) => {
      const template = templates[index++]!
      let target: NamedTarget
      try {
        target = findNamedTarget(template.name, options.owner, options.records)
      }
      catch (error) {
        if (!(error instanceof UnknownDependencyReferenceError))
          throw error
        // Soft binding: unbound until a runtime --depends-on names this alias.
        if (wholeValueIsOneTemplate) {
          dropped = template.optional
          return ''
        }
        throw new Error(`env ${key}: cannot leave ${match} unbound inside a larger value; use the template as the whole value`)
      }

      const resolved = resolveTarget(target, options.records)
      if (!resolved) {
        // The alias is declared but its record has no public address (it was
        // unregistered, or the checkout it pointed at is gone). An optional
        // template tolerates that; anything else is a spawn blocker.
        if (wholeValueIsOneTemplate && template.optional) {
          dropped = true
          return ''
        }
        const selector = target.rawSelector ?? target.uid
        throw new UnresolvedDependencyError(
          key,
          selector,
          `cannot resolve env ${key}: dependency selector ${JSON.stringify(selector)} is unresolved`,
        )
      }
      return applyHelper(template.helper, resolved)
    })

    if (dropped) {
      unset.push(key)
      continue
    }
    if (value === '' && wholeValueIsOneTemplate)
      empty.push(key)
    rendered[key] = value
  }

  return { env: rendered, unset, empty, templated }
}

/**
 * Merge a rendered dependency env over an inherited one.
 *
 * The delete pass is what makes `${alias.helper?}` mean "not defined": the
 * inherited environment (the daemon's own `process.env`) may still carry the
 * key, and writing an empty string would shadow a `.env` file the child reads.
 */
export function applyRenderedEnv(
  inherited: Record<string, string>,
  rendered: RenderedDependencyEnv,
): Record<string, string> {
  const env = { ...inherited, ...rendered.env }
  for (const key of rendered.unset) delete env[key]
  return env
}

// Kept for type consumers that previously imported ResolvedDependency here.
export type { ResolvedDependency, SelectorDependency }

/** How a record's env templates resolve right now. */
export interface DependencyEnvProjection {
  /** Template keys that produced a value. */
  injected: Record<string, string>
  /** Template keys left empty because no alias is bound. */
  empty: string[]
  /** Template keys dropped because an optional alias has no usable binding. */
  unset: string[]
  /**
   * Template aliases with no dependency edge yet — exactly the names a caller
   * still has to supply through `--depends-on` or the Dashboard. Reported even
   * when rendering failed, so the panel can still offer a starting point.
   */
  unboundAliases?: string[]
  /** Set when rendering itself failed, e.g. a declared dependency has no address. */
  error?: string
}

/**
 * Names a template references that resolve to nothing yet — exactly what a
 * caller still has to bind. Both the success and the failure path of the
 * projection read the same raw env, so there is one scan, not two.
 *
 * Resolution goes through {@link findNamedTarget} rather than a local edge map:
 * rendering accepts an alias, a dangling selector's text, a uid and a uid
 * prefix, and a second implementation would drift — a uid reference renders
 * fine yet would be reported as unbound, and the panel would keep offering a
 * name that is already satisfied. `dep` is excluded: it is a helper for "the
 * only dependency", not a bindable name. Names only, never values.
 */
function unboundAliasesOfEnv(
  env: Record<string, string>,
  owner: DependencyRecordView,
  records: readonly DependencyRecordView[],
): string[] {
  const names: string[] = []
  for (const value of Object.values(env)) {
    for (const match of value.matchAll(TEMPLATE_RE)) {
      let name: string
      try {
        name = parseTemplate(match[1] as string).name
      }
      catch {
        // A malformed template is what made rendering fail; nothing to offer.
        continue
      }
      if (name !== 'dep' && !names.includes(name))
        names.push(name)
    }
  }
  return names.filter((name) => {
    try {
      findNamedTarget(name, owner, records)
      return false
    }
    catch {
      return true
    }
  })
}

/**
 * Project a record's env templates for reporting surfaces (`sites --json`, the
 * Dashboard panel).
 *
 * Only templated keys are reported: a literal value may be a secret and has
 * never been echoed back. Returns `undefined` when the record has no template at
 * all, so callers do not have to re-derive that.
 */
export function projectDependencyEnv(
  owner: DependencyRecordView,
  records: readonly DependencyRecordView[],
  env: Record<string, string> | undefined,
): DependencyEnvProjection | undefined {
  if (!env || Object.keys(env).length === 0)
    return undefined
  try {
    const rendered = renderDependencyEnv({ owner, records, env })
    if (rendered.templated.length === 0)
      return undefined
    const skipped = new Set([...rendered.empty, ...rendered.unset])
    const injected = Object.fromEntries(
      Object.entries(rendered.env)
        .filter(([key]) => rendered.templated.includes(key) && !skipped.has(key)),
    )
    const unboundAliases = unboundAliasesOfEnv(env, owner, records)
    return Object.keys(injected).length || rendered.empty.length || rendered.unset.length
      ? { injected, empty: rendered.empty, unset: rendered.unset, unboundAliases }
      : undefined
  }
  catch (error) {
    // Rendering failed, but the alias a caller could bind is still known: report
    // it so the panel can prefill instead of leaving an empty input.
    return {
      injected: {},
      empty: [],
      unset: [],
      unboundAliases: unboundAliasesOfEnv(env, owner, records),
      error: error instanceof Error ? error.message : String(error),
    }
  }
}
