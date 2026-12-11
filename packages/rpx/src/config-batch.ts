import type { NormalizedConfigManagedSite, NormalizedManagedServiceInput } from './managed-site'
import type { PersistentServiceRecord, ServiceClaim, ServiceUid } from './service-identity'
import type { ResolvedDependency, SelectorDependency } from './types'
import { realpath as defaultRealpath } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { selectConfigSites } from './config-select'
import { resolveDependencyRefs } from './dependencies'
import { assertDependencyAcyclic, canonicalizeCwdSelector, isValidDependencyAlias, matchesSelector, parseDependencyValue, resolveSelector, serializeSelector } from './dependency-selectors'
import { loadConfigManagedSites } from './managed-site'
import { findDefinitionRecord } from './service-commands'
import { claimsForService, definitionLocator, generateServiceUid } from './service-identity'

export interface ConfigBatchPlanItem {
  index: number
  ref?: string
  uid?: ServiceUid
  input: NormalizedManagedServiceInput
  persistent: boolean
  existing?: PersistentServiceRecord
}

export interface ConfigBatchPlan {
  items: ConfigBatchPlanItem[]
  persistentRecords: PersistentServiceRecord[]
  /** Records plus their intended atomic write operation, consumed by Task 3. */
  commitItems: Array<{ record: PersistentServiceRecord, operation: 'create' | 'replace', expectedGeneration?: number }>
  selectorAssumptions: ConfigBatchSelectorAssumption[]
  startOrder: number[]
}

export interface ConfigBatchSelectorAssumption {
  ownerUid: ServiceUid
  selector: string
  expectedUid?: ServiceUid
}

export interface PlanConfigBatchOptions {
  verb: 'register' | 'start'
  force: boolean
  configDir: string
  generateUid?: () => ServiceUid
}

function managedRecord(
  uid: ServiceUid,
  input: NormalizedManagedServiceInput,
  current?: PersistentServiceRecord,
): PersistentServiceRecord {
  return {
    ...input,
    uid,
    kind: 'managed',
    persistence: 'persistent',
    generation: current ? current.generation + 1 : 1,
    createdAt: current?.createdAt ?? new Date().toISOString(),
  }
}

function claimKey(claim: ServiceClaim): string {
  return claim.kind === 'listener'
    ? `listener:${claim.protocol}:${claim.address}:${claim.port}`
    : `${claim.kind}:${claim.value}`
}

function assertUniqueClaims(records: readonly PersistentServiceRecord[]): void {
  const owners = new Map<string, ServiceUid>()
  for (const record of records) {
    for (const claim of claimsForService(record)) {
      const key = claimKey(claim)
      const owner = owners.get(key)
      if (owner && owner !== record.uid)
        throw new Error(`config managed site conflict on ${key}`)
      owners.set(key, record.uid)
    }
  }
}

function putRecord(records: PersistentServiceRecord[], record: PersistentServiceRecord): void {
  const index = records.findIndex(item => item.uid === record.uid)
  if (index >= 0)
    records[index] = record
  else
    records.push(record)
}

function setDependencyFields(
  input: NormalizedManagedServiceInput,
  dependsOn: ResolvedDependency[],
  dependsOnSelector: SelectorDependency[],
): NormalizedManagedServiceInput {
  return {
    ...input,
    ...(dependsOn.length ? { dependsOn } : {}),
    ...(dependsOnSelector.length ? { dependsOnSelector } : {}),
  }
}

function stableBatchOrder(items: readonly ConfigBatchPlanItem[]): number[] {
  const byUid = new Map(items.filter(item => item.uid).map(item => [item.uid!, item.index]))
  const indegree = new Map(items.map(item => [item.index, 0]))
  const dependents = new Map(items.map(item => [item.index, [] as number[]]))

  for (const item of items) {
    for (const dependency of item.input.dependsOn ?? []) {
      const source = byUid.get(dependency.uid)
      if (source === undefined)
        continue
      dependents.get(source)!.push(item.index)
      indegree.set(item.index, indegree.get(item.index)! + 1)
    }
  }

  const ready = items.filter(item => indegree.get(item.index) === 0).map(item => item.index).sort((left, right) => left - right)
  const order: number[] = []
  while (ready.length) {
    const next = ready.shift()!
    order.push(next)
    for (const dependent of dependents.get(next)!) {
      const remaining = indegree.get(dependent)! - 1
      indegree.set(dependent, remaining)
      if (remaining === 0) {
        ready.push(dependent)
        ready.sort((left, right) => left - right)
      }
    }
  }
  if (order.length !== items.length)
    throw new Error('dependency cycle detected in config batch')
  return order
}

/** Re-check ordinary selector resolution in the final transaction view. */
export function validateConfigBatchSelectorAssumptions(
  records: readonly PersistentServiceRecord[],
  assumptions: readonly ConfigBatchSelectorAssumption[],
): void {
  for (const assumption of assumptions) {
    const parsed = parseDependencyValue(assumption.selector).parsed
    const resolution = resolveSelector(records, parsed)
    if (resolution.kind === 'ambiguous')
      throw new Error(`config dependency selector ${JSON.stringify(assumption.selector)} matches multiple services before commit`)
    const uid = resolution.kind === 'match' ? resolution.record.uid : undefined
    if (uid !== assumption.expectedUid)
      throw new Error(`config dependency selector ${JSON.stringify(assumption.selector)} changed before commit`)
  }
}

/**
 * Plan one explicit config import before registry mutation. The returned
 * records contain only persistent definitions; ref stays local to this plan.
 */
export async function planConfigBatch(
  sites: readonly NormalizedConfigManagedSite[],
  existing: readonly PersistentServiceRecord[],
  options: PlanConfigBatchOptions,
): Promise<ConfigBatchPlan> {
  if (sites.length === 0)
    throw new Error('config contains no service items')

  const refs = new Map<string, NormalizedConfigManagedSite>()
  for (const site of sites) {
    if (site.ref === undefined)
      continue
    if (!isValidDependencyAlias(site.ref) || site.ref === 'dep')
      throw new Error(`invalid config managed site ref ${JSON.stringify(site.ref)}`)
    if (refs.has(site.ref))
      throw new Error(`duplicate config managed site ref ${JSON.stringify(site.ref)}`)
    refs.set(site.ref, site)
  }

  const generateUid = options.generateUid ?? generateServiceUid
  const usedUids = new Set(existing.map(record => record.uid))
  const items: ConfigBatchPlanItem[] = []
  const virtual = [...existing]

  for (const site of sites) {
    const persistent = definitionLocator(site.input) !== null
    if (!persistent) {
      if (options.verb === 'register')
        throw new Error('persistent identity required for config register')
      if (site.dependsOn.length)
        throw new Error('identity-free config sites cannot declare dependencies')
      items.push({ index: site.index, ref: site.ref, input: site.input, persistent: false })
      continue
    }

    const current = findDefinitionRecord(existing, site.input)
    if (current && !options.force)
      throw new Error('config managed site conflict on existing definition')
    const uid = current?.uid ?? generateUid()
    if (!current && usedUids.has(uid))
      throw new Error(`config batch generated duplicate uid ${uid}`)
    if (!current)
      usedUids.add(uid)
    if (items.some(item => item.uid === uid))
      throw new Error(`config batch resolves multiple sites to uid ${uid}`)

    const record = managedRecord(uid, site.input, current)
    putRecord(virtual, record)
    items.push({ index: site.index, ref: site.ref, uid, input: site.input, persistent: true, existing: current })
  }
  assertUniqueClaims(virtual)

  const byIndex = new Map(items.map(item => [item.index, item]))
  const ephemeralInputs = items.filter(item => !item.persistent).map(item => item.input)
  const selectorAssumptions: ConfigBatchSelectorAssumption[] = []
  for (const source of sites) {
    const item = byIndex.get(source.index)!
    if (!item.persistent)
      continue

    const aliases = new Set<string>()
    const edgeUids = new Set<ServiceUid>()
    const dependsOn: ResolvedDependency[] = []
    const dependsOnSelector: SelectorDependency[] = []
    const addAlias = (alias: string | undefined) => {
      if (!alias)
        return
      if (aliases.has(alias))
        throw new Error(`duplicate dependency alias ${JSON.stringify(alias)}`)
      aliases.add(alias)
    }
    const addEdge = (edge: ResolvedDependency) => {
      addAlias(edge.alias)
      if (edge.uid === item.uid)
        throw new Error(`invalid self dependency on ${item.uid}`)
      if (edgeUids.has(edge.uid))
        return
      edgeUids.add(edge.uid)
      dependsOn.push(edge)
    }

    for (const raw of source.dependsOn) {
      const value = parseDependencyValue(raw, { allowConfigRef: true })
      if (value.parsed.kind === 'ref') {
        const targetSource = refs.get(value.parsed.value)
        const target = targetSource ? byIndex.get(targetSource.index) : undefined
        if (!target || !target.persistent || !target.uid)
          throw new Error(`config ref dependency must target a persistent config site: ${JSON.stringify(value.raw)}`)
        // An explicit alias lets a runtime --depends-on name the imported site
        // (`ibn=config:<path>#dev`); otherwise the ref itself is the alias.
        addEdge({ uid: target.uid, alias: value.alias ?? value.parsed.value })
        continue
      }

      const canonical = await canonicalizeCwdSelector(value.parsed, options.configDir)
      if (ephemeralInputs.some(candidate => matchesSelector(candidate, canonical)))
        throw new Error('config dependency selector must target a persistent config site')

      addAlias(value.alias)
      const resolved = await resolveDependencyRefs([value], virtual, { baseCwd: options.configDir })
      selectorAssumptions.push({
        ownerUid: item.uid!,
        selector: canonical.kind === 'uid' ? canonical.value : serializeSelector(canonical),
        expectedUid: resolved.dependsOn[0]?.uid,
      })
      for (const edge of resolved.dependsOn) {
        if (edge.alias)
          aliases.delete(edge.alias)
        addEdge(edge)
      }
      for (const dangling of resolved.dependsOnSelector) {
        if (dangling.alias)
          aliases.delete(dangling.alias)
        addAlias(dangling.alias)
        dependsOnSelector.push(dangling)
      }
    }

    item.input = setDependencyFields(item.input, dependsOn, dependsOnSelector)
    const record = managedRecord(item.uid!, item.input, item.existing)
    putRecord(virtual, record)
  }

  assertUniqueClaims(virtual)
  assertDependencyAcyclic(virtual)
  const persistentRecords = items
    .filter((item): item is ConfigBatchPlanItem & { uid: ServiceUid } => item.persistent && !!item.uid)
    .map(item => virtual.find(record => record.uid === item.uid)!)
  const commitItems = items
    .filter((item): item is ConfigBatchPlanItem & { uid: ServiceUid } => item.persistent && !!item.uid)
    .map(item => ({
    record: virtual.find(record => record.uid === item.uid)!,
    operation: item.existing ? 'replace' as const : 'create' as const,
    ...(item.existing ? { expectedGeneration: item.existing.generation } : {}),
  }))
  return { items, persistentRecords, commitItems, selectorAssumptions, startOrder: stableBatchOrder(items) }
}

/** How many config files one import may chain through. */
const MAX_CONFIG_IMPORT_DEPTH = 5

export interface ExpandConfigRefsOptions {
  /** Absolute path of the config file being imported. */
  configPath: string
  /** Override the config loader (tests inject fixtures). */
  loadFile?: (path: string) => Promise<NormalizedConfigManagedSite[]>
  realpath?: (path: string) => Promise<string>
  maxDepth?: number
}

async function canonicalConfigPath(
  path: string,
  realpath: (path: string) => Promise<string>,
): Promise<string> {
  return realpath(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT')
      throw new Error(`config dependency file not found: ${path}`)
    throw error
  })
}

/**
 * Flatten `config:<path>#<ref>` dependencies into same-batch `ref:` ones.
 *
 * Each imported file is loaded on its own (so its `cwd` resolves against its
 * own directory), selected by ref together with that file's `ref:` closure,
 * and appended to the batch. The planner then sees a single ref namespace,
 * which keeps the import inside one registry transaction.
 *
 * Refs stay un-namespaced: a ref declared by two different files is an error
 * rather than a silent rename, so `${alias.url}` templates in either file keep
 * working.
 */
export async function expandConfigRefs(
  sites: readonly NormalizedConfigManagedSite[],
  options: ExpandConfigRefsOptions,
): Promise<NormalizedConfigManagedSite[]> {
  const loadFile = options.loadFile ?? (async (path: string) => loadConfigManagedSites(path))
  const realpath = options.realpath ?? defaultRealpath
  const maxDepth = options.maxDepth ?? MAX_CONFIG_IMPORT_DEPTH
  const rootPath = await canonicalConfigPath(options.configPath, realpath)

  const expanded: NormalizedConfigManagedSite[] = []
  const refOwners = new Map<string, string>()
  const addedSites = new Set<string>()

  async function addFile(fileSites: readonly NormalizedConfigManagedSite[], filePath: string, chain: readonly string[]): Promise<void> {
    // `chain` holds every file already visited on this branch, so its length is
    // the nesting depth — no separate counter that could disagree with it.
    if (chain.length > maxDepth)
      throw new Error(`config import nested deeper than ${maxDepth} files: ${[...chain, filePath].join(' -> ')}`)

    for (const site of fileSites) {
      // The loader numbers sites per file, so (file, index) identifies one site
      // across repeated imports while duplicate refs in one file still reach the
      // planner and fail there.
      const siteKey = `${filePath}#${site.index}`
      if (addedSites.has(siteKey))
        continue
      addedSites.add(siteKey)

      if (site.ref !== undefined) {
        const owner = refOwners.get(site.ref)
        if (owner !== undefined && owner !== filePath)
          throw new Error(`config ref ${JSON.stringify(site.ref)} is declared by both ${owner} and ${filePath}; rename one of them`)
        refOwners.set(site.ref, filePath)
      }

      const dependsOn: string[] = []
      for (const raw of site.dependsOn) {
        const value = parseDependencyValue(raw, { allowConfigRef: true })
        if (value.parsed.kind !== 'config') {
          // A relative cwd selector belongs to the file that wrote it: the
          // planner only ever sees the importing file's directory, so freeze it
          // against this file now.
          const canonical = await canonicalizeCwdSelector(value.parsed, dirname(filePath), realpath)
          dependsOn.push(value.alias
            ? `${value.alias}=${serializeSelector(canonical)}`
            : serializeSelector(canonical))
          continue
        }

        const ref = value.parsed.ref!
        const targetPath = await canonicalConfigPath(resolve(dirname(filePath), value.parsed.value), realpath)
        if (chain.includes(targetPath))
          throw new Error(`config import cycle: ${[...chain, targetPath].join(' -> ')}`)

        const targetSites = await loadFile(targetPath)
        let selected: NormalizedConfigManagedSite[]
        try {
          selected = selectConfigSites(targetSites, [ref])
        }
        catch (error) {
          throw new Error(`config ref not found: ${targetPath}#${ref} (${(error as Error).message})`)
        }
        await addFile(selected, targetPath, [...chain, targetPath])
        dependsOn.push(value.alias ? `${value.alias}=ref:${ref}` : `ref:${ref}`)
      }

      expanded.push({ ...site, index: expanded.length, dependsOn })
    }
  }

  await addFile(sites, rootPath, [rootPath])
  return expanded
}
