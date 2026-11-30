import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { readDaemonState } from './daemon-control'
import { describeProjectConfig, ProjectConfigError, resolveProjectConfigPath } from './project-view-config'
import { isPidAlive } from './registry'

export interface PreparedProjectDashboard {
  management: { urls: string[] }
  project: { url: string; expiresAt: null; name: string; branch: string | null }
}

/** 可选便利命令：拼接固定 config URL，不登记项目、签票据、加载 TS 或升级 daemon。 */
export async function prepareProjectDashboard(options: {
  rpxDir: string
  configPath: string
  root?: string
  embed?: boolean
}): Promise<PreparedProjectDashboard> {
  const publication: unknown = await readFile(resolve(options.rpxDir, 'dashboard.json'), 'utf8').then(JSON.parse).catch(() => null)
  if (typeof publication !== 'object' || publication === null) throw new ProjectConfigError('unavailable')
  const p = publication as { daemonInstanceId?: unknown; management?: { urls?: unknown }; projectViews?: { schemaVersion?: unknown; path?: unknown } }
  const state = await readDaemonState(options.rpxDir)
  if (!state?.onDemand || !isPidAlive(state.pid) || state.instanceId !== p.daemonInstanceId || p.projectViews?.schemaVersion !== 2) throw new ProjectConfigError('unavailable')
  const path = p.projectViews.path
  if (typeof path !== 'string' || path !== '/config') throw new ProjectConfigError('unavailable')
  const urls = Array.isArray(p.management?.urls) ? p.management.urls.filter((candidate): candidate is string => {
    if (typeof candidate !== 'string') return false
    try {
      const url = new URL(candidate)
      return /^https?:$/.test(url.protocol) && !url.username && !url.password
    }
    catch { return false }
  }) : []
  if (!urls.length) throw new ProjectConfigError('unavailable')
  const resolved = await resolveProjectConfigPath(options.configPath, options.root)
  const descriptor = await describeProjectConfig(resolved.configPath, resolved.root)
  const url = new URL(path, urls[0])
  url.searchParams.set('path', resolved.configPath)
  if (resolved.root) url.searchParams.set('root', resolved.root)
  if (options.embed) url.searchParams.set('embed', '1')
  return { management: { urls }, project: { url: url.href, expiresAt: null, name: descriptor.name, branch: descriptor.branch } }
}
