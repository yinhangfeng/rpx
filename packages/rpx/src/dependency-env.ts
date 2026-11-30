import type { DependencyRecordView } from './dependency-selectors'
import type { ServiceUid } from './service-identity'
import type { ResolvedDependency, SelectorDependency } from './types'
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

type Helper = 'url' | 'host' | 'port'
const HELPERS: Helper[] = ['url', 'host', 'port']
const TEMPLATE_RE = /\$\{([^}]+)\}/g

export interface DependencyEnvOptions {
  owner: DependencyRecordView
  records: readonly DependencyRecordView[]
  /** Explicit environment values to render (typically the owner's raw env). */
  env?: Record<string, string>
}

interface NamedTarget {
  uid: ServiceUid
  /** Raw selector text when the edge came from dependsOnSelector. */
  rawSelector?: string
}

function loopbackHost(address: string): string {
  if (address === '127.0.0.1' || address === '::1')
    return 'localhost'
  return address
}

interface ResolvedTarget {
  uid: ServiceUid
  protocol: string
  host: string
  port: number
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
  return {
    uid: record.uid,
    protocol: listen.protocol ?? 'https',
    host: loopbackHost(resolvedAddress),
    port: resolvedPort,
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

  throw new Error(`unknown dependency reference ${JSON.stringify(name)}`)
}

function applyHelper(helper: string, resolved: ResolvedTarget | undefined, target: NamedTarget): string {
  if (!HELPERS.includes(helper as Helper))
    throw new Error(`unknown dependency helper ${JSON.stringify(helper)}; expected one of ${HELPERS.join(', ')}`)
  if (!resolved) {
    const selector = target.rawSelector ?? target.uid
    throw new Error(`dependency ${JSON.stringify(selector)} is not resolved to a public address`)
  }
  if (helper === 'host')
    return resolved.host
  if (helper === 'port')
    return String(resolved.port)
  return `${resolved.protocol}://${resolved.host}:${resolved.port}`
}

/**
 * Render environment values, replacing `${name.helper}` references with the
 * dependency's public listener address. Only declared dependencies are
 * reachable. Throws {@link UnresolvedDependencyError} when an environment
 * value references a selector that currently cannot resolve.
 */
export function renderDependencyEnv(options: DependencyEnvOptions): Record<string, string> {
  const env = options.env ?? {}
  const rendered: Record<string, string> = {}

  for (const [key, rawValue] of Object.entries(env)) {
    rendered[key] = rawValue.replace(TEMPLATE_RE, (match, expression: string) => {
      const dot = expression.lastIndexOf('.')
      if (dot <= 0)
        throw new Error(`invalid dependency template ${match}; expected <name>.<helper>`)
      const name = expression.slice(0, dot)
      const helper = expression.slice(dot + 1)

      const target = findNamedTarget(name, options.owner, options.records)
      try {
        return applyHelper(helper, resolveTarget(target, options.records), target)
      }
      catch (error) {
        if (target.rawSelector) {
          throw new UnresolvedDependencyError(
            key,
            target.rawSelector,
            `cannot resolve env ${key}: dependency selector ${JSON.stringify(target.rawSelector)} is unresolved (${(error as Error).message})`,
          )
        }
        throw error
      }
    })
  }

  return rendered
}

// Kept for type consumers that previously imported ResolvedDependency here.
export type { ResolvedDependency, SelectorDependency }
