import type { DependencyRecordView, ParsedDependencySelector, ParsedDependencyValue, ParseDependencySelectorOptions } from './dependency-selectors'
import type { PersistentServiceRecord, ServiceUid } from './service-identity'
import type { ResolvedDependency, SelectorDependency } from './types'
import { realpath as defaultRealpath } from 'node:fs/promises'
import { canonicalizeCwdSelector, parseDependencySelector, parseDependencyValue, resolveRawSelector, resolveSelector, serializeSelector } from './dependency-selectors'

export type {
  DependencyRecordView,
  ParsedDependencySelector,
  ParsedDependencyValue,
  ParseDependencySelectorOptions,
} from './dependency-selectors'
export {
  assertDependencyAcyclic,
  dependencyStartupOrder,
  effectiveDependencyUids,
  matchesSelector,
  parseDependencySelector,
  parseDependencyValue,
  resolveRawSelector,
  resolveSelector,
} from './dependency-selectors'

export interface ResolveDepsOptions {
  baseCwd: string
  realpath?: (path: string) => Promise<string>
}

export interface ResolvedDependencyRefs {
  dependsOn: ResolvedDependency[]
  dependsOnSelector: SelectorDependency[]
}

export interface Promotion {
  uid: ServiceUid
  dependsOn: ResolvedDependency[]
  dependsOnSelector: SelectorDependency[]
}

/**
 * Resolve dependency values against the current registry snapshot:
 * unique matches become uid edges; zero matches for id/host/cwd selectors are
 * stored (with cwd paths canonicalized); uid/port zero matches and any
 * multiple match fail hard.
 */
export async function resolveDependencyRefs(
  values: ParsedDependencyValue[],
  records: readonly PersistentServiceRecord[],
  options: ResolveDepsOptions,
): Promise<ResolvedDependencyRefs> {
  const dependsOn: ResolvedDependency[] = []
  const dependsOnSelector: SelectorDependency[] = []
  const aliases = new Set<string>()
  const seenEdgeUids = new Set<ServiceUid>()
  const seenSelectorKeys = new Set<string>()
  const realpath = options.realpath ?? defaultRealpath

  const assertAlias = (alias?: string) => {
    if (!alias)
      return
    if (aliases.has(alias))
      throw new Error(`duplicate dependency alias ${JSON.stringify(alias)}`)
    aliases.add(alias)
  }

  for (const value of values) {
    if (value.parsed.kind === 'ref' || value.parsed.kind === 'config')
      throw new Error('config dependency must be resolved by the config batch planner')
    assertAlias(value.alias)
    const parsed = await canonicalizeCwdSelector(value.parsed, options.baseCwd, realpath)
    const selectorText = serializeSelector(parsed)
    const resolution = resolveSelector(records, parsed)

    if (resolution.kind === 'ambiguous')
      throw new Error(`dependency selector ${JSON.stringify(selectorText)} matches multiple services`)

    const aliasPart = value.alias ? { alias: value.alias } : {}

    if (resolution.kind === 'match') {
      const targetUid = resolution.record.uid!
      if (seenEdgeUids.has(targetUid))
        continue
      seenEdgeUids.add(targetUid)
      dependsOn.push({ uid: targetUid, ...aliasPart })
      continue
    }

    if (parsed.kind === 'uid' || parsed.kind === 'port')
      throw new Error(`dependency selector ${JSON.stringify(selectorText)} could not be resolved (${parsed.kind} selectors must reference an existing service)`)

    const key = `${parsed.kind}:${parsed.value}#${parsed.cwdKey ?? ''}:${value.alias ?? ''}`
    if (seenSelectorKeys.has(key))
      continue
    seenSelectorKeys.add(key)
    dependsOnSelector.push({ selector: selectorText, ...aliasPart })
  }

  return { dependsOn, dependsOnSelector }
}

/**
 * Re-resolve every record's `dependsOnSelector` entries against the current
 * registry. A unique match is promoted to a uid edge; zero matches stay
 * dangling; multiple matches are left dangling (ambiguous). Entries whose
 * target uid is already present in `dependsOn` are dropped rather than
 * producing a duplicate edge.
 */
export function promoteDependencySelectors(records: readonly DependencyRecordView[]): Promotion[] {
  const promotions: Promotion[] = []

  for (const record of records) {
    if (!record.uid)
      continue
    const dangling = record.dependsOnSelector ?? []
    if (dangling.length === 0)
      continue

    const remaining: SelectorDependency[] = []
    const promoted: ResolvedDependency[] = [...(record.dependsOn ?? [])]
    const promotedUids = new Set(promoted.map(edge => edge.uid))
    const promotedAliases = new Set(promoted.map(edge => edge.alias).filter((alias): alias is string => !!alias))
    let changed = false

    for (const entry of dangling) {
      let parsed: ParsedDependencySelector
      try {
        parsed = parseDependencySelector(entry.selector)
      }
      catch {
        remaining.push(entry)
        continue
      }
      const resolution = resolveSelector(records, parsed)
      if (resolution.kind === 'match' && resolution.record.uid) {
        const targetUid = resolution.record.uid
        if (promotedUids.has(targetUid)) {
          // Already an edge; the dangling duplicate disappears.
          changed = true
          continue
        }
        if (entry.alias && promotedAliases.has(entry.alias)) {
          // Alias collision: leave the entry dangling rather than dropping it.
          remaining.push(entry)
          continue
        }
        if (entry.alias)
          promotedAliases.add(entry.alias)
        promoted.push({ uid: targetUid, ...(entry.alias ? { alias: entry.alias } : {}) })
        promotedUids.add(targetUid)
        changed = true
      }
      else {
        remaining.push(entry)
      }
    }

    if (changed) {
      promotions.push({
        uid: record.uid,
        dependsOn: promoted,
        dependsOnSelector: remaining,
      })
    }
  }

  return promotions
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
 * True when two dependency field sets describe the same edges.
 *
 * Edges are sets, not sequences: reordering `dependsOn` must not look like a
 * change, or a re-save would bump the generation and restart a running service
 * for nothing. Selector edges are compared by their serialized text plus alias.
 */
export function sameDependencyEdges(
  left: { dependsOn?: readonly ResolvedDependency[], dependsOnSelector?: readonly SelectorDependency[] },
  right: { dependsOn?: readonly ResolvedDependency[], dependsOnSelector?: readonly SelectorDependency[] },
): boolean {
  const edgeKey = (edge: ResolvedDependency) => `${edge.uid}\u0000${edge.alias ?? ''}`
  const selectorKey = (edge: SelectorDependency) => `${edge.selector}\u0000${edge.alias ?? ''}`
  const normalize = (values: readonly string[]) => [...new Set(values)].sort().join('\u0001')
  return normalize((left.dependsOn ?? []).map(edgeKey)) === normalize((right.dependsOn ?? []).map(edgeKey))
    && normalize((left.dependsOnSelector ?? []).map(selectorKey)) === normalize((right.dependsOnSelector ?? []).map(selectorKey))
}
