import type { NormalizedConfigManagedSite, NormalizedManagedServiceInput } from './managed-site'
import type { PersistentServiceRecord } from './service-identity'
import { findDefinitionRecord } from './service-commands'
import { definitionLocator } from './service-identity'

/**
 * Version of the `rpx config:resolve --json` envelope. External tools pin this
 * value; bump it only for an incompatible change to the shape below.
 */
export const CONFIG_RESOLVE_SCHEMA_VERSION = 1 as const

/** Cacheable configuration inputs, without registry or runtime results. */
export interface ConfigSiteDefinition extends Pick<NormalizedManagedServiceInput, 'id' | 'to' | 'cwd' | 'cwdKey' | 'listen'> {
  index: number
  ref?: string
  dependsOn: string[]
}

export interface ConfigDefinitionReport {
  schemaVersion: 1
  configPath: string
  sites: ConfigSiteDefinition[]
}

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

/** Keep complete locator inputs, but do not retain commands or environment values. */
export function describeConfigSites(sites: readonly NormalizedConfigManagedSite[]): ConfigSiteDefinition[] {
  return sites.map(({ index, ref, dependsOn, input }) => ({
    index, ref, dependsOn: [...dependsOn], id: input.id, to: input.to,
    cwd: input.cwd, cwdKey: input.cwdKey, ...(input.listen ? { listen: {
      protocol: input.listen.protocol, address: input.listen.address, port: input.listen.port,
      ...(input.listen.resolvedAddress !== undefined ? { resolvedAddress: input.listen.resolvedAddress } : {}),
      ...(input.listen.resolvedPort !== undefined ? { resolvedPort: input.listen.resolvedPort } : {}),
    } } : {}),
  }))
}

/** Resolve against the caller's current registry snapshot using the CLI identity rules. */
export function resolveConfigDefinitions(
  sites: readonly ConfigSiteDefinition[],
  records: readonly PersistentServiceRecord[],
): ResolvedConfigSite[] {
  return sites.map(site => {
    const persistent = definitionLocator(site) !== null
    const existing = persistent ? findDefinitionRecord(records, site) : undefined
    return {
      index: site.index,
      ref: site.ref ?? null,
      id: site.id ?? null,
      to: site.to ?? null,
      cwd: site.cwd,
      cwdKey: site.cwdKey ?? null,
      persistence: persistent ? 'persistent' : 'ephemeral',
      dependsOn: [...site.dependsOn],
      uid: existing?.uid ?? null,
      registered: existing !== undefined,
    }
  })
}

/** Resolves every site against the registry without mutating anything. */
export function resolveConfigSites(
  sites: readonly NormalizedConfigManagedSite[],
  records: readonly PersistentServiceRecord[],
): ResolvedConfigSite[] {
  return resolveConfigDefinitions(describeConfigSites(sites), records)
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
