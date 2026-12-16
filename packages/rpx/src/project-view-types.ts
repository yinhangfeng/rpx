import type { ConfigDefinitionReport, ConfigResolveReport } from './config-resolve'
import type { GlobalStatusDto } from './dashboard-status'

/** 项目页面契约独立于 DevKit；只传安全展示字段和已解析的服务身份。 */
export const PROJECT_VIEW_SCHEMA_VERSION = 1 as const
export type ProjectViewAction = 'start' | 'stop' | 'restart'
export type ProjectViewStateName = 'unregistered' | 'unknown' | 'sleeping' | 'starting' | 'running' | 'failed' | 'active' | 'stopped'
export type ProjectViewErrorCode = 'invalid-request' | 'expired' | 'unavailable' | 'invalid-config' | 'unknown-service' | 'outside-project' | 'busy' | 'timeout' | 'failed' | 'invalid-output'

/** 当前配置的展示/操作上下文；直接 URL 没有票据或过期时间。 */
export interface ProjectViewDescriptor {
  version: 1
  configPath: string
  root: string
  name: string
  branch: string | null
  expiresAt: number | null
  frameOrigin: string | null
}

export interface ProjectViewRow {
  key: string
  ref: string | null
  uid: string | null
  name: string
  /** 相对当前 checkout 根的路径；不把绝对 cwd 带给页面。 */
  directory: string
  source: 'config' | 'registry'
  kind: 'managed' | 'static'
  persistence: 'persistent' | 'ephemeral'
  registered: boolean
  state: ProjectViewStateName
  publicUrl: string | null
  dashboardUrl: string | null
  /** Loopback URL a browser on this machine should open; absent when the listener has none. */
  localUrl?: string | null
  /** Same loopback origin, at the site panel path. */
  localDashboardUrl?: string | null
  actions: ProjectViewAction[]
  /** 配置外目录/身份冲突不能借项目页面去操作。 */
  outsideProject?: true
}

export interface ProjectViewState {
  schemaVersion: 1
  project: { name: string; branch: string | null; config: string; expiresAt: number | null }
  services: ProjectViewRow[]
  updatedAt: string
  configError?: ProjectViewErrorCode
}

export interface ProjectCommandOutcome {
  ok: boolean
  uid?: string
  publicUrl?: string
  reason?: ProjectViewErrorCode
}

/** 子进程执行器必须把 scopeRoot 传给 CLI 的范围复核。 */
export interface ProjectViewOperation {
  action: ProjectViewAction
  scopeRoot: string
  configPath?: string
  ref?: string
  uid?: string
}

export interface ProjectViewModelDeps {
  /** Load cacheable configuration inputs, without registry bindings. */
  loadConfig: (configPath: string, signal?: AbortSignal) => Promise<ConfigDefinitionReport>
  /** Resolve the definition against the current registry on every state request. */
  resolveConfig: (config: ConfigDefinitionReport, signal?: AbortSignal) => Promise<ConfigResolveReport>
  live: () => Promise<GlobalStatusDto>
  run: (operation: ProjectViewOperation, signal?: AbortSignal) => Promise<ProjectCommandOutcome>
  canonicalDirectory: (path: string) => Promise<string>
  now?: () => number
}

export type ProjectViewActionResult = 
| { ok: true; uid?: string; state: ProjectViewState }
| { ok: false; reason: ProjectViewErrorCode; state?: ProjectViewState }

export interface ProjectViewModel {
  state: (refresh?: boolean, signal?: AbortSignal) => Promise<ProjectViewState>
  action: (target: { ref?: string; uid?: string }, action: ProjectViewAction, signal?: AbortSignal) => Promise<ProjectViewActionResult>
}

export interface ProjectPageBootstrap {
  apiBase: string
  /** 管理监听器上的跳转入口路径（同源），页面用它生成每个服务的固定链接。 */
  openPath?: string
  /** 站点面板路径（同源，daemon 的 dashboard sitePath），未启动行用它拼 /open 的 target。 */
  panelPath?: string
  managementUrl: string
  name: string
  branch: string | null
  embed: boolean
  theme: 'light' | 'dark' | 'system'
  locale: 'zh' | 'en'
  expiresAt: number | null
}
