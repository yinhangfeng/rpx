import type { ConfigResolveReport, ResolvedConfigSite } from './config-resolve'
import type { ProjectExecutor } from './project-view-exec'
import type { ProjectViewErrorCode } from './project-view-types'
import { localUrlForEntry, publicUrlForEntry } from './dashboard-status'
import { isLoopbackBindAddress } from './dedicated-listeners'
import { describeProjectConfig, ProjectConfigError, resolveProjectConfigPath } from './project-view-config'
import { ProjectExecutionError } from './project-view-exec'
import { readEntry } from './registry'

/**
 * 管理监听器上给外部引用的跳转入口：`/open?path=<配置>&ref=<站点>&target=<路径>`。
 *
 * 只做两件事——把配置里的那个站点登记成持久定义，然后 302 到它的公开地址。
 * 启动不在这一层：落到服务地址后由既有的隐式唤醒接管（睡眠则拉起、启动中给 boot
 * 面板、就绪后自动落到 target），所以这个入口不需要等端口、不需要判就绪，也不参与
 * `maxAutoStartServices` 的判定。
 */
export const PROJECT_OPEN_PATH = '/open'

const COMMON_HEADERS = {
  'cache-control': 'no-store',
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff',
}

const FAILURE_STATUS: Record<ProjectViewErrorCode, number> = {
  'invalid-request': 400,
  expired: 410,
  unavailable: 503,
  'invalid-config': 400,
  'unknown-service': 404,
  'outside-project': 403,
  busy: 409,
  timeout: 504,
  failed: 502,
  'invalid-output': 502,
}

function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), { status, headers: { ...COMMON_HEADERS, 'content-type': 'application/json; charset=utf-8' } })
}

/**
 * 跳转目标必须留在被打开的那个站点上：单个前导 `/`，不接受协议相对形式和
 * 绝对 URL（否则这个入口就是个开放重定向），也不接受控制字符（CR/LF 会切开
 * Location 头）。返回 `null` 表示非法，`undefined` 表示没有目标（落到站点根）。
 */
export function normalizeOpenTarget(value: string | null): string | undefined | null {
  if (value === null || value === '')
    return undefined
  // eslint-disable-next-line no-control-regex -- control bytes never belong in a redirect target.
  if (/[\u0000-\u001f\u007f]/.test(value))
    return null
  if (!value.startsWith('/') || value.startsWith('//') || value.startsWith('/\\'))
    return null
  return value
}

function findSite(report: ConfigResolveReport, ref: string): ResolvedConfigSite | undefined {
  return report.sites.find(site => site.ref === ref)
}

function availableRefs(report: ConfigResolveReport): string[] {
  return report.sites.map(site => site.ref).filter((ref): ref is string => typeof ref === 'string')
}

export function createProjectOpenHandler(options: {
  executor: ProjectExecutor
  registryDir: string
  path?: string
  /** 解析已登记服务的公开地址；默认读 registry，测试或宿主可注入。 */
  publicUrlFor?: (uid: string) => Promise<string | undefined>
  /** 解析同一服务的 loopback 地址；为空表示这个 listener 没有别名。 */
  localUrlFor?: (uid: string) => Promise<string | undefined>
}): (request: Request) => Promise<Response | null> {
  const prefix = options.path ?? PROJECT_OPEN_PATH
  const publicUrlFor = options.publicUrlFor ?? (async (uid: string) => {
    const entry = await readEntry(uid, options.registryDir)
    return entry ? publicUrlForEntry(entry) : undefined
  })
  const localUrlFor = options.localUrlFor ?? (async (uid: string) => {
    const entry = await readEntry(uid, options.registryDir)
    return entry ? localUrlForEntry(entry) : undefined
  })

  return async (request) => {
    let url: URL
    try {
      url = new URL(request.url)
    }
    catch {
      return null
    }
    if (url.pathname !== prefix)
      return null
    if (request.method !== 'GET')
      return new Response(null, { status: 405, headers: { ...COMMON_HEADERS, allow: 'GET' } })
    for (const key of url.searchParams.keys()) {
      if (!['path', 'ref', 'root', 'target', 'local'].includes(key) || url.searchParams.getAll(key).length > 1)
        return json({ ok: false, reason: 'invalid-request' }, 400)
    }
    const config = url.searchParams.get('path')
    const ref = url.searchParams.get('ref')
    if (!config || !ref)
      return json({ ok: false, reason: 'invalid-request', message: 'Provide an absolute configuration file path in path and a config ref in ref.' }, 400)
    const target = normalizeOpenTarget(url.searchParams.get('target'))
    if (target === null)
      return json({ ok: false, reason: 'invalid-request', message: 'target must be a site-relative path such as /orders?status=open.' }, 400)
    try {
      const resolved = await resolveProjectConfigPath(config, url.searchParams.get('root') ?? undefined)
      const descriptor = await describeProjectConfig(resolved.configPath, resolved.root)
      const definitions = await options.executor.loadConfig(descriptor.configPath, request.signal)
      let report = await options.executor.resolveConfig(definitions, request.signal)
      let site = findSite(report, ref)
      if (!site)
        return json({ ok: false, reason: 'unknown-service', available: availableRefs(report) }, 404)
      if (!site.registered) {
        // 没有 to/id/cwdKey 的站点是 ephemeral，写不了持久定义也就没有端口可跳。
        // 与其把 CLI 的 "persistent identity required" 变成 502，不如直接说清怎么修。
        if (site.persistence === 'ephemeral')
          return json({ ok: false, reason: 'invalid-request', message: 'this config site has no persistent identity; add `id`, `to` or `cwdKey` so it can be registered' }, 400)
        const outcome = await options.executor.register({ configPath: descriptor.configPath, ref, scopeRoot: descriptor.root }, request.signal)
        if (!outcome.ok) {
          const reason = outcome.reason ?? 'failed'
          return json({ ok: false, reason }, FAILURE_STATUS[reason])
        }
        // 登记后才会有 uid；重新解析一次比从 CLI 行里猜 ref 更可靠。
        const refreshed = await options.executor.loadConfig(descriptor.configPath, request.signal)
        report = await options.executor.resolveConfig(refreshed, request.signal)
        site = findSite(report, ref)
        if (!site)
          return json({ ok: false, reason: 'unknown-service', available: availableRefs(report) }, 404)
      }
      if (!site.uid)
        return json({ ok: false, reason: 'failed', message: 'the config site has no persistent identity to register' }, 502)
      // Follow the origin the console was opened with: a loopback page keeps the
      // browser on loopback (no dev CA), a LAN page keeps the LAN address (from
      // a phone, `localhost` would name the phone). The page knows its own origin
      // and says so with `local`; `Host` is only the fallback, because a reverse
      // proxy in front of the console may have rewritten it.
      const requestedLocal = url.searchParams.get('local')
      if (requestedLocal !== null && requestedLocal !== '0' && requestedLocal !== '1')
        return json({ ok: false, reason: 'invalid-request', message: 'local must be 0 or 1.' }, 400)
      const preferLocal = requestedLocal === null ? isLoopbackBindAddress(url.hostname) : requestedLocal === '1'
      const base = (preferLocal ? await localUrlFor(site.uid) : undefined) ?? await publicUrlFor(site.uid)
      if (!base)
        return json({ ok: false, reason: 'failed', message: 'the registered service has no public URL yet' }, 502)
      const location = target === undefined ? `${base}/` : `${base}${target}`
      return new Response(null, { status: 302, headers: { ...COMMON_HEADERS, location } })
    }
    catch (error) {
      if (error instanceof ProjectConfigError)
        return json({ ok: false, reason: error.code }, FAILURE_STATUS[error.code])
      // 配置在模块求值时抛错等问题属于这份配置本身，不是环境不可用。
      if (error instanceof ProjectExecutionError)
        return json({ ok: false, reason: error.code }, FAILURE_STATUS[error.code])
      return json({ ok: false, reason: 'unavailable' }, 503)
    }
  }
}
