import type { ServiceUid } from './service-identity'
import type { ResolvedDependency, SelectorDependency } from './types'
import { realpath as defaultRealpath } from 'node:fs/promises'
import { isAbsolute, resolve } from 'node:path'
import { isServiceUid, normalizeServiceHostname } from './service-identity'

export type DependencySelectorKind = 'uid' | 'id' | 'port' | 'host' | 'cwd' | 'ref' | 'config'

export interface ParseDependencySelectorOptions {
  allowConfigRef?: boolean
}

export interface ParsedDependencySelector {
  kind: DependencySelectorKind
  value: string
  cwdKey?: string
  /** `config:` selectors carry the ref of the site to import from `value`. */
  ref?: string
}

const ALIAS_RE = /^[a-zA-Z0-9._-]{1,128}$/
const ID_RE = /^[a-zA-Z0-9._-]{1,128}$/
/** `${env:NAME}` placeholders let a CLI selector name a checkout at start time. */
const ENV_PLACEHOLDER_RE = /\$\{env:([A-Za-z_][A-Za-z0-9_]*)\}/g

function expandEnvPlaceholders(value: string): string {
  return value.replace(ENV_PLACEHOLDER_RE, (_match, name: string) => {
    const resolved = process.env[name]
    if (!resolved)
      throw new Error(`config dependency selector references unset environment variable ${name}`)
    return resolved
  })
}
/** Selector kinds that may be stored while they resolve to zero services. */
export const DANGLING_SELECTOR_KINDS: ReadonlySet<DependencySelectorKind> = new Set(['id', 'host', 'cwd'])

export function isValidDependencyAlias(alias: string | undefined): alias is string {
  return alias !== undefined && ALIAS_RE.test(alias)
}

/**
 * Parse dependency selector text.
 *
 * - bare value (no scheme): uid (full 32 hex chars or a >=4 char unique prefix)
 * - `id:<name>`, `port:<n>`, `host:<host>`
 * - `cwd:[path][#<cwd-key>]`; `cwd:` alone is the current directory
 */
export function parseDependencySelector(
  selector: string,
  options: ParseDependencySelectorOptions = {},
): ParsedDependencySelector {
  if (typeof selector !== 'string' || selector.length === 0)
    throw new Error(`invalid dependency selector: ${JSON.stringify(selector)}`)
  const colon = selector.indexOf(':')
  if (colon < 0) {
    if (!isServiceUid(selector) && !(/^[0-9a-f]{4,31}$/i.test(selector)))
      throw new Error(`invalid dependency uid selector: ${JSON.stringify(selector)} (use id:/port:/host:/cwd: schemes)`)
    return { kind: 'uid', value: selector.toLowerCase() }
  }
  const scheme = selector.slice(0, colon)
  const rest = selector.slice(colon + 1)
  if (scheme === 'id') {
    if (!ID_RE.test(rest))
      throw new Error(`invalid dependency id selector: ${JSON.stringify(selector)}`)
    return { kind: 'id', value: rest }
  }
  if (scheme === 'port') {
    if (!/^\d+$/.test(rest))
      throw new Error(`invalid dependency port selector: ${JSON.stringify(selector)}`)
    const port = Number(rest)
    if (port < 1 || port > 65535)
      throw new Error(`dependency port selector out of range: ${JSON.stringify(selector)}`)
    return { kind: 'port', value: rest }
  }
  if (scheme === 'host') {
    try {
      return { kind: 'host', value: normalizeServiceHostname(rest) }
    }
    catch (error) {
      throw new Error(`invalid dependency host selector: ${JSON.stringify(selector)} (${(error as Error).message})`)
    }
  }
  if (scheme === 'cwd') {
    const hashIndex = rest.indexOf('#')
    const pathValue = hashIndex < 0 ? rest : rest.slice(0, hashIndex)
    const cwdKey = hashIndex < 0 ? undefined : rest.slice(hashIndex + 1)
    if (cwdKey !== undefined && !ID_RE.test(cwdKey))
      throw new Error(`invalid dependency cwd-key in selector: ${JSON.stringify(selector)}`)
    return { kind: 'cwd', value: pathValue, cwdKey }
  }
  if (scheme === 'config') {
    const expanded = expandEnvPlaceholders(rest)
    const hash = expanded.lastIndexOf('#')
    if (hash <= 0 || hash === expanded.length - 1)
      throw new Error(`invalid config dependency selector: ${JSON.stringify(selector)} (expected config:<path>#<ref>)`)
    const path = expanded.slice(0, hash)
    const ref = expanded.slice(hash + 1)
    if (!ALIAS_RE.test(ref))
      throw new Error(`invalid config ref in dependency selector: ${JSON.stringify(selector)}`)
    return { kind: 'config', value: path, ref }
  }
  if (scheme === 'ref' && options.allowConfigRef) {
    if (!ALIAS_RE.test(rest))
      throw new Error(`invalid dependency ref selector: ${JSON.stringify(selector)}`)
    return { kind: 'ref', value: rest }
  }
  throw new Error(`unknown dependency selector scheme: ${JSON.stringify(scheme)}`)
}

export interface ParsedDependencyValue {
  alias?: string
  parsed: ParsedDependencySelector
  /** Original selector text as supplied on the CLI. */
  raw: string
}

/** Parse `--depends-on` value: either a bare selector or `alias=selector`. */
export function parseDependencyValue(
  value: string,
  options: ParseDependencySelectorOptions = {},
): ParsedDependencyValue {
  if (typeof value !== 'string' || value.length === 0)
    throw new Error(`invalid dependency value: ${JSON.stringify(value)}`)
  const eq = value.indexOf('=')
  const colon = value.indexOf(':')
  let alias: string | undefined
  let selectorText: string
  if (eq >= 0 && (colon < 0 || eq < colon)) {
    alias = value.slice(0, eq)
    selectorText = value.slice(eq + 1)
    if (!ALIAS_RE.test(alias))
      throw new Error(`invalid dependency alias: ${JSON.stringify(alias)}`)
    if (alias === 'dep')
      throw new Error('invalid dependency alias: "dep" is reserved')
  }
  else {
    selectorText = value
  }
  return { alias, parsed: parseDependencySelector(selectorText, options), raw: selectorText }
}

/** Minimal record shape needed for selector matching; satisfied by PersistentServiceRecord. */
export interface DependencyRecordView {
  uid?: ServiceUid
  id?: string
  to?: string
  cwd?: string
  cwdKey?: string | null
  listen?: false | {
    protocol?: string
    address?: string | 'auto'
    port?: number | 'auto' | 'upstream'
    resolvedAddress?: string
    resolvedPort?: number
    /** Loopback address the listener actually bound, when it bound one. */
    localAddress?: string
  }
  dependsOn?: ResolvedDependency[]
  dependsOnSelector?: SelectorDependency[]
}

function uidCandidates(records: readonly DependencyRecordView[], prefix: string): DependencyRecordView[] {
  const lower = prefix.toLowerCase()
  if (!/^[0-9a-f]+$/.test(lower))
    return []
  if (lower.length === 32)
    return records.filter(record => record.uid === lower)
  if (lower.length < 4)
    return []
  return records.filter(record => record.uid?.startsWith(lower))
}

/** Exact predicate for non-uid selectors; host values are already normalized at parse time. */
export function matchesSelector(record: DependencyRecordView, parsed: ParsedDependencySelector): boolean {
  switch (parsed.kind) {
    case 'id':
    return record.id === parsed.value
    case 'host':
    return record.to === parsed.value
    case 'port':
    return record.listen !== false
      && record.listen !== undefined
      && record.listen.resolvedPort === Number(parsed.value)
    case 'cwd':
    if (record.cwd !== parsed.value)
      return false
    return parsed.cwdKey === undefined || record.cwdKey === parsed.cwdKey
    case 'ref':
    return false
    case 'config':
    // Config refs are imported by the batch planner, never matched here.
    return false
    default:
    return false
  }
}

/**
 * Resolve a parsed selector against records:
 * - unique match → one record
 * - zero matches → `not-found`
 * - multiple matches → `ambiguous` (caller decides: hard fail at registration,
 *   left dangling during promotion/validation)
 */
export function resolveSelector(
  records: readonly DependencyRecordView[],
  parsed: ParsedDependencySelector,
): { kind: 'match', record: DependencyRecordView } | { kind: 'not-found' } | { kind: 'ambiguous', records: DependencyRecordView[] } {
  const matches = parsed.kind === 'uid' ? uidCandidates(records, parsed.value) : records.filter(record => matchesSelector(record, parsed))
  if (matches.length === 1 && matches[0]!.uid)
    return { kind: 'match', record: matches[0]! }
  if (matches.length === 0 || (matches.length === 1 && !matches[0]!.uid))
    return { kind: 'not-found' }
  return { kind: 'ambiguous', records: matches }
}

/**
 * Resolve a raw selector string (as stored in `dependsOnSelector`) against
 * records. Returns the target uid only on a unique match; ambiguous and
 * non-resolving selectors return `undefined`.
 */
export function resolveRawSelector(records: readonly DependencyRecordView[], selector: string): ServiceUid | undefined {
  let parsed: ParsedDependencySelector
  try {
    parsed = parseDependencySelector(selector)
  }
  catch {
    return undefined
  }
  const resolution = resolveSelector(records, parsed)
  return resolution.kind === 'match' ? resolution.record.uid : undefined
}

/**
 * Canonicalize a cwd selector for storage: relative paths resolve against
 * `baseCwd` and symlinks are realpath'd. A not-yet-existing path is still
 * absolutized so later promotion can compare it with the record's canonical
 * cwd. Returns the selector text to persist.
 */
export async function canonicalizeCwdSelector(
  parsed: ParsedDependencySelector,
  baseCwd: string,
  realpath: (path: string) => Promise<string> = defaultRealpath,
): Promise<ParsedDependencySelector> {
  if (parsed.kind !== 'cwd')
    return parsed
  const absolute = isAbsolute(parsed.value) ? parsed.value : resolve(baseCwd, parsed.value)
  const canonical = await realpath(absolute).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT')
      return absolute
    throw error
  })
  return { ...parsed, value: canonical }
}

/** Serialize a parsed selector back to its text form. */
export function serializeSelector(parsed: ParsedDependencySelector): string {
  if (parsed.kind === 'cwd')
    return `cwd:${parsed.value}${parsed.cwdKey !== undefined ? `#${parsed.cwdKey}` : ''}`
  if (parsed.kind === 'ref')
    return `ref:${parsed.value}`
  if (parsed.kind === 'config')
    return `config:${parsed.value}#${parsed.ref ?? ''}`
  return `${parsed.kind}:${parsed.value}`
}

/**
 * Return the uids of records that reference `targetUid` either directly through
 * `dependsOn` or through a currently-resolvable `dependsOnSelector`. A
 * non-resolving or ambiguous dangling selector does not block.
 */
export function hasDependentReferences(
  targetUid: ServiceUid,
  records: readonly DependencyRecordView[],
): ServiceUid[] {
  const dependents: ServiceUid[] = []
  for (const record of records) {
    if (!record.uid || record.uid === targetUid)
      continue
    const direct = record.dependsOn?.some(edge => edge.uid === targetUid)
    if (direct) {
      dependents.push(record.uid)
      continue
    }
    const viaSelector = (record.dependsOnSelector ?? []).some((entry) => {
      const uid = resolveRawSelector(records, entry.selector)
      return uid === targetUid
    })
    if (viaSelector)
      dependents.push(record.uid)
  }
  return dependents
}

/**
 * Effective dependency uid set for one record: stored uid edges plus every
 * dangling selector that currently resolves uniquely. Ambiguous selectors are
 * ignored (they remain visibly dangling).
 */
export function effectiveDependencyUids(
  owner: DependencyRecordView,
  records: readonly DependencyRecordView[],
): ServiceUid[] {
  const uids = new Set<ServiceUid>()
  for (const edge of owner.dependsOn ?? [])
    uids.add(edge.uid)
  for (const entry of owner.dependsOnSelector ?? []) {
    const uid = resolveRawSelector(records, entry.selector)
    if (uid && uid !== owner.uid)
      uids.add(uid)
  }
  if (owner.uid)
    uids.delete(owner.uid)
  return [...uids]
}

/** Throw when the effective dependency graph (uid edges + resolvable selectors) contains a cycle. */
export function assertDependencyAcyclic(
  records: readonly DependencyRecordView[],
): void {
  const byUid = new Map<ServiceUid, DependencyRecordView>(
    records.filter((record): record is DependencyRecordView & { uid: ServiceUid } => !!record.uid)
      .map(record => [record.uid, record]),
  )
  const graph = new Map<ServiceUid, ServiceUid[]>()
  for (const record of records) {
    if (!record.uid)
      continue
    graph.set(record.uid, effectiveDependencyUids(record, records).filter(uid => byUid.has(uid)))
  }
  const marks = new Map<ServiceUid, 0 | 1>()
  const visit = (uid: ServiceUid, trail: ServiceUid[]): void => {
    const mark = marks.get(uid)
    if (mark === 1)
      throw new Error(`dependency cycle detected: ${[...trail, uid].join(' -> ')}`)
    if (mark === 0)
      return
    marks.set(uid, 1)
    for (const target of graph.get(uid) ?? [])
      visit(target, [...trail, uid])
    marks.set(uid, 0)
  }
  for (const uid of graph.keys())
    visit(uid, [])
}

/**
 * Topological spawn order for the dependency closure of `rootUid`. Each uid
 * appears once; dependencies precede dependents. Throws on cycles.
 */
export function dependencyStartupOrder(
  rootUid: ServiceUid,
  records: readonly DependencyRecordView[],
): ServiceUid[] {
  assertDependencyAcyclic(records)
  const byUid = new Map<ServiceUid, DependencyRecordView>(
    records.filter((record): record is DependencyRecordView & { uid: ServiceUid } => !!record.uid)
      .map(record => [record.uid, record]),
  )
  const ordered: ServiceUid[] = []
  const seen = new Set<ServiceUid>()
  const visit = (uid: ServiceUid): void => {
    if (seen.has(uid))
      return
    seen.add(uid)
    const record = byUid.get(uid)
    if (record) {
      for (const dep of effectiveDependencyUids(record, records)) {
        if (byUid.has(dep))
          visit(dep)
      }
    }
    ordered.push(uid)
  }
  visit(rootUid)
  return ordered
}
