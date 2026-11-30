import type { ConfigBatchPlan } from './config-batch'
import type { NormalizedManagedServiceInput } from './managed-site'
import type { PersistentServiceRecord } from './service-identity'
import { realpath } from 'node:fs/promises'
import { isAbsolute, relative } from 'node:path'
import { findDefinitionRecord } from './service-commands'

/** 命令自身在提交/控制前复核范围，不能仅信任网页动作之前的一次检查。 */
export function inProjectRoot(root: string, cwd: unknown): cwd is string {
  if (typeof cwd !== 'string' || !isAbsolute(cwd)) return false
  const rel = relative(root, cwd)
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('../') && !rel.startsWith('..\\'))
}

export async function canonicalProjectRoot(root: string): Promise<string> {
  if (!isAbsolute(root) || await realpath(root) !== root) throw new Error('outside-project')
  return root
}

export async function assertProjectCwd(root: string, cwd: unknown): Promise<void> {
  if (!inProjectRoot(root, cwd) || await realpath(cwd) !== cwd) throw new Error('outside-project')
}

/** --force 也不能把另一个项目的同名身份挪进本项目。 */
export async function assertScopedDefinitions(
  root: string,
  inputs: readonly NormalizedManagedServiceInput[],
  records: readonly PersistentServiceRecord[],
): Promise<void> {
  for (const input of inputs) {
    await assertProjectCwd(root, input.cwd)
    const existing = findDefinitionRecord(records, input)
    if (existing) await assertProjectCwd(root, existing.cwd)
  }
}

/** 解析后的所有依赖必须属于此项目；不接受未来可能指向外部的悬空选择器。 */
export function assertScopedPlan(
  root: string,
  plan: ConfigBatchPlan,
  current: readonly PersistentServiceRecord[],
): void {
  const records = new Map([...plan.persistentRecords, ...current].map(record => [record.uid, record]))
  for (const item of plan.items) {
    if (!inProjectRoot(root, item.input.cwd)) throw new Error('outside-project')
    const existing = findDefinitionRecord(current, item.input)
    if (existing && !inProjectRoot(root, existing.cwd)) throw new Error('outside-project')
    if (item.input.dependsOnSelector?.length) throw new Error('outside-project')
    for (const dependency of item.input.dependsOn ?? []) {
      const target = records.get(dependency.uid)
      if (!target || !inProjectRoot(root, target.cwd)) throw new Error('outside-project')
    }
  }
}
