import type { ConfigResolveReport } from './config-resolve'
import type { ProjectCommandOutcome, ProjectViewErrorCode, ProjectViewOperation } from './project-view-types'
import { spawn } from 'node:child_process'
import { lstat } from 'node:fs/promises'
import { dirname, isAbsolute } from 'node:path'
import { invokingUser } from './file-owner'
import { isServiceUid } from './service-identity'

export interface ProjectExecutor {
  loadConfig: (configPath: string, signal?: AbortSignal) => Promise<ConfigResolveReport>
  run: (operation: ProjectViewOperation, signal?: AbortSignal) => Promise<ProjectCommandOutcome>
}

interface Execution {
  code: number | null
  stdout: string
  reason?: ProjectViewErrorCode
}

export class ProjectExecutionError extends Error {
  constructor(readonly code: ProjectViewErrorCode) {
    super(code)
    this.name = code === 'timeout' ? 'TimeoutError' : 'ProjectExecutionError'
  }
}

/** 子进程组有界：项目代码不会运行在 daemon 事件循环里，也不会把输出原文带给页面。 */
export function createProjectExecutor(options: {
  command: readonly string[]
  rpxDir: string
  registryDir: string
  configTimeoutMs?: number
  actionTimeoutMs?: number
  outputBytes?: number
}): ProjectExecutor {
  const maximum = options.outputBytes ?? 256 * 1024
  const flags = ['--rpx-dir', options.rpxDir, '--registry-dir', options.registryDir]
  const execute = (argv: readonly string[], cwd: string, budget: number, signal?: AbortSignal): Promise<Execution> => {
    if (signal?.aborted) return Promise.resolve({ code: null, stdout: '', reason: 'unavailable' })
    return new Promise((resolve) => {
      const output: Buffer[] = []
      let bytes = 0
      let reason: ProjectViewErrorCode | undefined
      let finished = false
      let timeout: ReturnType<typeof setTimeout> | undefined
      let escalation: ReturnType<typeof setTimeout> | undefined
      let fallback: ReturnType<typeof setTimeout> | undefined
      const child = spawn(options.command[0]!, [...options.command.slice(1), ...argv], {
        cwd,
        shell: false,
        detached: true,
        // sudo 提权仅用于 daemon 监听；项目 TS/命令仍使用原调用者 uid/gid。
        ...(invokingUser() ?? {}),
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      const kill = (signalName: NodeJS.Signals) => {
        if (!child.pid) return
        try { process.kill(-child.pid, signalName) } catch { try { child.kill(signalName) } catch { /* already gone */ } }
      }
      const finish = (code: number | null) => {
        if (finished) return
        finished = true
        clearTimeout(timeout)
        if (escalation) clearTimeout(escalation)
        if (fallback) clearTimeout(fallback)
        signal?.removeEventListener('abort', abort)
        child.stdout?.destroy()
        child.stderr?.destroy()
        resolve({ code, stdout: Buffer.concat(output).toString('utf8'), ...(reason ? { reason } : {}) })
      }
      const terminate = (failure: ProjectViewErrorCode) => {
        if (reason || finished) return
        reason = failure
        kill('SIGTERM')
        escalation = setTimeout(() => kill('SIGKILL'), 300)
        fallback = setTimeout(() => { kill('SIGKILL'); finish(null) }, 1000)
      }
      const abort = () => terminate('unavailable')
      timeout = setTimeout(() => terminate('timeout'), budget)
      signal?.addEventListener('abort', abort, { once: true })
      child.stdout?.on('data', (chunk: Buffer) => {
        bytes += chunk.length
        if (bytes > maximum) { terminate('invalid-output'); return }
        output.push(chunk)
      })
      // stderr 也计入输出预算，但绝不回显其中的项目路径、命令或环境值。
      child.stderr?.on('data', (chunk: Buffer) => {
        bytes += chunk.length
        if (bytes > maximum) terminate('invalid-output')
      })
      child.once('error', () => { reason = 'unavailable'; finish(null) })
      child.once('close', code => finish(code))
    })
  }

  const parse = (result: Execution): unknown => {
    if (result.reason) throw new ProjectExecutionError(result.reason)
    let value: unknown
    try { value = JSON.parse(result.stdout) } catch { throw new ProjectExecutionError('invalid-output') }
    if (result.code !== 0) {
      const row = typeof value === 'object' && value !== null ? value as Record<string, unknown> : undefined
      const reason = row?.message === 'outside-project' || (typeof row?.message === 'string' && row.message.includes('outside-project'))
        ? 'outside-project' : 'failed'
      throw new ProjectExecutionError(reason)
    }
    return value
  }

  return {
    async loadConfig(configPath: string, signal?: AbortSignal): Promise<ConfigResolveReport> {
      const file = await lstat(configPath).catch(() => undefined)
      if (!isAbsolute(configPath) || !file?.isFile() || file.isSymbolicLink()) throw new ProjectExecutionError('invalid-config')
      const result = await execute(['config:resolve', configPath, ...flags, '--json'], dirname(configPath), options.configTimeoutMs ?? 5000, signal)
      const value = parse(result) as ConfigResolveReport | null
      if (!value || value.schemaVersion !== 1 || !Array.isArray(value.sites) || value.configPath !== configPath || value.sites.length > 256) throw new ProjectExecutionError('invalid-output')
      return value
    },

    async run(operation: ProjectViewOperation, signal?: AbortSignal): Promise<ProjectCommandOutcome> {
      try {
        if (!['start', 'stop', 'restart'].includes(operation.action) || !isAbsolute(operation.scopeRoot)) throw new ProjectExecutionError('invalid-request')
        const argv = operation.ref !== undefined
          ? [operation.action, '--config', operation.configPath!, '--ref', operation.ref, '--force']
          : [operation.action, operation.uid!]
        if (operation.ref !== undefined && (operation.action !== 'start' || !operation.configPath || !isAbsolute(operation.configPath))) throw new ProjectExecutionError('invalid-request')
        if (operation.ref === undefined && !isServiceUid(operation.uid)) throw new ProjectExecutionError('invalid-request')
        const result = await execute([...argv, '--scope-root', operation.scopeRoot, ...flags, '--json'], operation.scopeRoot, options.actionTimeoutMs ?? 30000, signal)
        const value = parse(result)
        const rows = Array.isArray(value) ? value : [value]
        const row = rows.find(item => {
          if (typeof item !== 'object' || item === null) return false
          const r = item as Record<string, unknown>
          return operation.ref === undefined ? r.uid === operation.uid : r.ref === operation.ref || r.id === operation.ref
        }) as Record<string, unknown> | undefined
        if (row?.ok !== true || !isServiceUid(row.uid)) throw new ProjectExecutionError('invalid-output')
        return { ok: true, uid: row.uid, ...(typeof row.publicUrl === 'string' ? { publicUrl: row.publicUrl } : {}) }
      }
      catch (error) {
        return { ok: false, reason: error instanceof ProjectExecutionError ? error.code : 'unavailable' }
      }
    },
  }
}
