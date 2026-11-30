import type { ProjectViewDescriptor } from './project-view-types'
import { execFile } from 'node:child_process'
import { lstat, realpath } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join } from 'node:path'
import { inProjectRoot } from './project-view-scope'
import { invokingUser } from './file-owner'

export class ProjectConfigError extends Error {
  constructor(readonly code: 'invalid-request' | 'invalid-config' | 'outside-project' | 'unavailable') { super(code) }
}

/** URLSearchParams 已解码；路径只按文件路径解释，绝不再 decode/执行字符串。 */
export async function resolveProjectConfigPath(value: string, root?: string): Promise<{ configPath: string; root?: string }> {
  // eslint-disable-next-line no-control-regex -- invalid file path bytes are never accepted.
  if (!isAbsolute(value) || value.length > 4096 || /[\x00-\x1f\x7f-\x9f]/.test(value)) throw new ProjectConfigError('invalid-request')
  let configPath: string
  try {
    configPath = await realpath(value)
    if (!(await lstat(configPath)).isFile()) throw new ProjectConfigError('invalid-config')
  }
  catch (error) {
    if (error instanceof ProjectConfigError) throw error
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new ProjectConfigError('invalid-config')
    // 删除/尚未写入的配置仍允许显示该目录已登记服务；不存在的父目录不猜测。
    try { configPath = join(await realpath(dirname(value)), basename(value)) }
    catch { throw new ProjectConfigError('invalid-config') }
  }
  if (root !== undefined) {
    if (!isAbsolute(root)) throw new ProjectConfigError('invalid-request')
    const canonicalRoot = await realpath(root).catch(() => { throw new ProjectConfigError('outside-project') })
    if (!(await lstat(canonicalRoot)).isDirectory() || !inProjectRoot(canonicalRoot, configPath)) throw new ProjectConfigError('outside-project')
    return { configPath, root: canonicalRoot }
  }
  return { configPath }
}

function git(root: string, args: readonly string[]): Promise<string | undefined> {
  return new Promise((resolve) => {
    execFile('git', ['-C', root, ...args], { encoding: 'utf8', timeout: 2000, maxBuffer: 8192, ...(invokingUser() ?? {}) }, (error, stdout) => resolve(error ? undefined : stdout.trim()))
  })
}

/** 只有元数据 I/O：HTTP 调用不能在主 daemon 中 import TypeScript 或同步运行 Git。 */
export async function describeProjectConfig(configPath: string, explicitRoot?: string): Promise<ProjectViewDescriptor> {
  const configDir = dirname(configPath)
  const discovered = explicitRoot === undefined ? await git(configDir, ['rev-parse', '--show-toplevel']) : undefined
  const root = await realpath(explicitRoot ?? (discovered && isAbsolute(discovered) ? discovered : configDir))
  if (!inProjectRoot(root, configPath)) throw new ProjectConfigError('outside-project')
  const [common, branch] = await Promise.all([
    git(root, ['rev-parse', '--path-format=absolute', '--git-common-dir']),
    git(root, ['symbolic-ref', '--quiet', '--short', 'HEAD']),
  ])
  return {
    version: 1, configPath, root,
    name: common && basename(common) === '.git' ? basename(dirname(common)) : basename(root),
    branch: branch ?? null, expiresAt: null, frameOrigin: null,
  }
}
