import type { NormalizedConfigManagedSite } from './managed-site'
import type { PersistentServiceRecord } from './service-identity'
import { findDefinitionRecord } from './service-commands'
import { definitionLocator } from './service-identity'

/**
 * Version of the `rpx config:resolve --json` envelope. External tools pin this
 * value; bump it only for an incompatible change to the shape below.
 */
export const CONFIG_RESOLVE_SCHEMA_VERSION = 1 as const

/**
 * One config site resolved to the identity rpx would use for it.
 *
 * `uid` and `registered` come from matching the site's identity against the
 * registry the same way `--force` does, so a tool never has to guess whether a
 * site is already known. Runtime state is deliberately absent: that belongs to
 * `rpx inspect`.
 */
export interface ResolvedConfigSite {
  index: number
  ref: string | null
  id: string | null
  to: string | null
  cwd: string
  cwdKey: string | null
  /** `persistent` when the site has a stable identity, else `ephemeral`. */
  persistence: 'persistent' | 'ephemeral'
  dependsOn: string[]
  /** Registry uid of the matching definition, or `null` when not registered. */
  uid: string | null
  registered: boolean
}

export interface ConfigResolveReport {
  schemaVersion: typeof CONFIG_RESOLVE_SCHEMA_VERSION
  configPath: string
  sites: ResolvedConfigSite[]
}

/** Resolves every site against the registry without mutating anything. */
export function resolveConfigSites(
  sites: readonly NormalizedConfigManagedSite[],
  records: readonly PersistentServiceRecord[],
): ResolvedConfigSite[] {
  return sites.map(site => {
    const persistent = definitionLocator(site.input) !== null
    const existing = persistent ? findDefinitionRecord(records, site.input) : undefined
    return {
      index: site.index,
      ref: site.ref ?? null,
      id: site.input.id ?? null,
      to: site.input.to ?? null,
      cwd: site.input.cwd,
      cwdKey: site.input.cwdKey ?? null,
      persistence: persistent ? 'persistent' : 'ephemeral',
      dependsOn: [...site.dependsOn],
      uid: existing?.uid ?? null,
      registered: existing !== undefined,
    }
  })
}

export function buildConfigResolveReport(
  configPath: string,
  sites: readonly NormalizedConfigManagedSite[],
  records: readonly PersistentServiceRecord[],
): ConfigResolveReport {
  return {
    schemaVersion: CONFIG_RESOLVE_SCHEMA_VERSION,
    configPath,
    sites: resolveConfigSites(sites, records),
  }
}
