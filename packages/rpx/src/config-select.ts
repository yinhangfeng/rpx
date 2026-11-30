import type { NormalizedConfigManagedSite } from './managed-site'
import { parseDependencyValue } from './dependency-selectors'

/**
 * Selects config sites by `ref` for `start --config --ref` / `register --config
 * --ref`.
 *
 * A selected site keeps the dependencies its `dependsOn` graph names inside the
 * same config file: dropping them would leave the batch planner unable to
 * resolve the selector and would start a site without its prerequisites.
 *
 * Only `ref:<name>` entries point at another config site. A bare value is a
 * registry selector (`id:`/`port:`/`host:`/`cwd:`), which the planner resolves
 * against the registry, so it is left alone here.
 */
/** The config ref a dependency names, or undefined for a registry selector. */
function configRefOf(dependency: string): string | undefined {
  try {
    const parsed = parseDependencyValue(dependency, { allowConfigRef: true }).parsed
    return parsed.kind === 'ref' ? parsed.value : undefined
  }
  catch {
    // Malformed selectors are the planner's to reject; selection stays a filter.
    return undefined
  }
}

export function selectConfigSites(
  sites: readonly NormalizedConfigManagedSite[],
  refs: readonly string[],
): NormalizedConfigManagedSite[] {
  if (refs.length === 0)
    return [...sites]

  const byRef = new Map<string, NormalizedConfigManagedSite>()
  for (const site of sites) {
    if (site.ref !== undefined && !byRef.has(site.ref))
      byRef.set(site.ref, site)
  }

  const unknown = refs.filter(ref => !byRef.has(ref))
  if (unknown.length > 0) {
    const available = [...byRef.keys()]
    throw new Error(
      `unknown config ref ${unknown.map(ref => JSON.stringify(ref)).join(', ')}; available: ${available.length > 0 ? available.join(', ') : '(none)'}`,
    )
  }

  const selected = new Set<NormalizedConfigManagedSite>()
  const visit = (site: NormalizedConfigManagedSite): void => {
    if (selected.has(site))
      return
    selected.add(site)
    for (const dependency of site.dependsOn) {
      const ref = configRefOf(dependency)
      if (ref === undefined)
        continue
      const target = byRef.get(ref)
      if (target !== undefined)
        visit(target)
    }
  }
  for (const ref of refs)
    visit(byRef.get(ref)!)

  return sites.filter(site => selected.has(site))
}
