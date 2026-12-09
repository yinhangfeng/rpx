import type { ConfigDefinitionReport, ConfigResolveReport } from './config-resolve'
import type { PersistentServiceRecord } from './service-identity'
import type { ProjectCommandOutcome, ProjectViewErrorCode, ProjectViewOperation } from './project-view-types'
import { spawn } from 'node:child_process'
import { existsSync, statSync } from 'node:fs'
import { lstat, readFile } from 'node:fs/promises'
import { delimiter, isAbsolute, join } from 'node:path'
import { describeConfigSites, resolveConfigDefinitions } from './config-resolve'
import { invokingUser } from './file-owner'
import { loadConfigManagedSites } from './managed-site'
import { readAll } from './registry'
import { isServiceUid } from './service-identity'

/** 只登记、不启动：跳转入口需要在端口存在之前就写好持久定义。 */
export interface ProjectRegisterOperation {
  configPath: string
  ref: string
  scopeRoot: string
}

export interface ProjectExecutor {
  loadConfig: (configPath: string, signal?: AbortSignal) => Promise<ConfigDefinitionReport>
  resolveConfig: (config: ConfigDefinitionReport, signal?: AbortSignal) => Promise<ConfigResolveReport>
  run: (operation: ProjectViewOperation, signal?: AbortSignal) => Promise<ProjectCommandOutcome>
  /** 写入一个配置站点的持久定义，但不启动它。 */
  register: (operation: ProjectRegisterOperation, signal?: AbortSignal) => Promise<ProjectCommandOutcome>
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

/**
 * 找到当前可执行的 rpx CLI。
 *
 * daemon 用「再 spawn 一个自己」的方式解析项目 TS：配置是不可信代码，不能进入 daemon
 * 事件循环。但 `process.execPath` 指向的文件可能已被升级替换——npm/bun 先解到临时目录
 * 再改名，旧文件随即消失，此时 daemon 仍在跑那个已删除的 inode，自 spawn 会 ENOENT。
 * 所以每次都校验首选路径，失效就退回 PATH 上的 `rpx`（launcher 会解析到当前二进制）。
 */
function resolveCliCommand(preferred: readonly string[]): string[] | undefined {
  const isExecutableFile = (value: string): boolean => {
    try { return existsSync(value) && statSync(value).isFile() } catch { return false }
  }
  if (preferred.length > 0 && preferred.every((part, index) => index > 0 || isExecutableFile(part)))
    return [...preferred]
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    if (dir === '') continue
    const candidate = join(dir, 'rpx')
    if (isExecutableFile(candidate)) return [candidate]
  }
  return undefined
}

/**
 * 读取项目配置——和上游 CLI 完全一样的方式：进程内 `import()`，Bun 原生吃 TS。
 *
 * 上游 `config:resolve` 走 bunfig 的 `tryLoadConfig`，实现就是 `await import(path)`；
 * daemon 没有理由另造一条「再 spawn 自己」的路。原先那样做有两个问题：命令写死
 * `process.execPath`，升级替换文件后指向已删除的 inode；而且面板读不到改动，因为
 * 同进程模块缓存不会失效。
 *
 * 这里补两件上游没有的事：
 * - 用 mtime 查询串绕开模块缓存，刷新按钮才读得到最新配置；
 * - 临时把 `process.exit` 换成抛错，配置里一句 `process.exit()` 不会带走 daemon。
 */
/**
 * 读取项目配置——和上游 CLI 一样：进程内加载，Bun 原生吃 TS。
 *
 * 上游 `config:resolve` 走 bunfig 的 `tryLoadConfig`，实现就是 `await import(path)`；
 * daemon 没有理由另造一条「再 spawn 自己」的路。原先那样写死 `process.execPath`，
 * 升级替换文件后就会指向已删除的 inode，而且面板刷新读不到改动。
 *
 * 这里补两件上游不需要的事：
 * - 用转译后的 data URL 导入，内容寻址天然绕开模块缓存，刷新能读到最新配置；
 * - 临时把 `process.exit` 换成抛错，配置里一句 `process.exit()` 不会带走 daemon。
 *
 * 配置若带相对 import，data URL 没有基准路径会失败，此时退回普通 import——功能优先，
 * 代价是那种配置在同进程内可能读到缓存。
 */
async function importProjectConfig(configPath: string): Promise<unknown> {
  const source = await readFile(configPath, 'utf8')
  const load = async (specifier: string): Promise<unknown> => {
    const realExit = process.exit
    process.exit = ((code?: number) => {
      void code
      throw new ProjectExecutionError('invalid-config')
    }) as typeof process.exit
    try {
      const loaded: unknown = await import(specifier)
      return typeof loaded === 'object' && loaded !== null && 'default' in loaded
        ? (loaded as { default: unknown }).default
        : loaded
    }
    finally {
      process.exit = realExit
    }
  }
  let value: unknown
  try {
    const code = new Bun.Transpiler({ loader: 'ts' }).transformSync(source)
    value = await load(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`)
  }
  catch (error) {
    if (error instanceof ProjectExecutionError) throw error
    try { value = await load(configPath) }
    catch (nested) {
      if (nested instanceof ProjectExecutionError) throw nested
      throw new ProjectExecutionError('invalid-config')
    }
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new ProjectExecutionError('invalid-config')
  return value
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
    // 升级替换掉正在运行的文件后，首选命令可能已经不存在；此时退回 PATH，而不是报成配置错误。
    const command = resolveCliCommand(options.command)
    if (command === undefined) return Promise.resolve({ code: null, stdout: '', reason: 'unavailable' })
    return new Promise((resolve) => {
      const output: Buffer[] = []
      let bytes = 0
      let reason: ProjectViewErrorCode | undefined
      let finished = false
      let timeout: ReturnType<typeof setTimeout> | undefined
      let escalation: ReturnType<typeof setTimeout> | undefined
      let fallback: ReturnType<typeof setTimeout> | undefined
      const child = spawn(command[0]!, [...command.slice(1), ...argv], {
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

  const loadReport = async (configPath: string): Promise<ConfigDefinitionReport> => {
    const config = await importProjectConfig(configPath)
    // 归一化与报告构造复用 CLI 的同一套实现，面板看到的身份与服务启动时一致。
    const sites = await loadConfigManagedSites(configPath, {
      config: config as Parameters<typeof loadConfigManagedSites>[1] extends { config?: infer T } ? NonNullable<T> : never,
    })
    if (sites.length > 256) throw new ProjectExecutionError('invalid-output')
    return { schemaVersion: 1, configPath, sites: describeConfigSites(sites) }
  }

  return {
    async loadConfig(configPath: string, signal?: AbortSignal): Promise<ConfigDefinitionReport> {
      if (signal?.aborted) throw new ProjectExecutionError('unavailable')
      const file = await lstat(configPath).catch(() => undefined)
      if (!isAbsolute(configPath) || !file?.isFile() || file.isSymbolicLink()) throw new ProjectExecutionError('invalid-config')
      try {
        return await loadReport(configPath)
      }
      catch (error) {
        // 走到这一层，任何非取消的失败都是「这份配置没给出可用结果」；具体是语法错、
        // 抛异常还是调了 process.exit 都不改变这个结论，也不该报成环境问题。
        if (signal?.aborted) throw new ProjectExecutionError('unavailable')
        throw error instanceof ProjectExecutionError ? error : new ProjectExecutionError('invalid-config')
      }
    },

    async resolveConfig(config: ConfigDefinitionReport, signal?: AbortSignal): Promise<ConfigResolveReport> {
      if (signal?.aborted) throw new ProjectExecutionError('unavailable')
      // Registry results are never part of the cached configuration definition.
      const entries = await readAll(options.registryDir).catch(() => { throw new ProjectExecutionError('unavailable') })
      if (signal?.aborted) throw new ProjectExecutionError('unavailable')
      const records = entries.map(({ source, ...record }) => {
        void source
        return record as PersistentServiceRecord
      })
      return { schemaVersion: 1, configPath: config.configPath, sites: resolveConfigDefinitions(config.sites, records) }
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

    /**
     * `register --config --ref` 写持久定义并让 daemon 绑定专用监听器，但不启动进程。
     * 不解析 stdout 的批次行：那行只有 id 没有 ref，重新解析配置拿 uid 更可靠。
     */
    async register(operation: ProjectRegisterOperation, signal?: AbortSignal): Promise<ProjectCommandOutcome> {
      try {
        if (!operation.ref || !isAbsolute(operation.configPath) || !isAbsolute(operation.scopeRoot))
          throw new ProjectExecutionError('invalid-request')
        const result = await execute(
          ['register', '--config', operation.configPath, '--ref', operation.ref, '--force', '--scope-root', operation.scopeRoot, ...flags, '--json'],
          operation.scopeRoot,
          options.actionTimeoutMs ?? 30000,
          signal,
        )
        parse(result)
        return { ok: true }
      }
      catch (error) {
        return { ok: false, reason: error instanceof ProjectExecutionError ? error.code : 'unavailable' }
      }
    },
  }
}
