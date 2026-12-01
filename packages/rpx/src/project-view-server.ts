import type { ProjectViewDescriptor, ProjectViewModel, ProjectViewModelDeps } from './project-view-types'
import { describeProjectConfig, ProjectConfigError, resolveProjectConfigPath } from './project-view-config'
import { createProjectViewModel } from './project-view-model'
import { projectViewClientResponse, projectViewStyleResponse, renderProjectViewPage } from './project-view-page'

export const PROJECT_VIEW_PATH = '/config'
const COMMON_HEADERS = { 'cache-control': 'no-store', 'referrer-policy': 'no-referrer', 'x-content-type-options': 'nosniff' }
const MODEL_IDLE_MS = 10 * 60 * 1000

function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), { status, headers: { ...COMMON_HEADERS, 'content-type': 'application/json; charset=utf-8' } })
}
function pageHeaders(response: Response, head: boolean): Response {
  const headers = new Headers(response.headers)
  for (const [key, value] of Object.entries(COMMON_HEADERS)) headers.set(key, value)
  // 与当前控制台相同的网络信任范围：不要求票据、登录或 frame origin 授权。
  headers.set('content-security-policy', `default-src 'none'; script-src 'self'; style-src 'self'; img-src data:; connect-src 'self'; base-uri 'none'; form-action 'none'; object-src 'none'`)
  return new Response(head ? null : response.body, { status: response.status, headers })
}

/** /config + path 查询参数；CLI 只是可选的 URL 拼接工具。 */
export function createProjectViewHandler(options: {
  rpxDir?: string
  modelDeps: ProjectViewModelDeps
  path?: string
  /** 同源跳转入口路径，渲染进页面 bootstrap 供每行生成固定链接。 */
  openPath?: string
  /** 站点面板路径（daemon 的 dashboard sitePath），未启动行用它拼 /open 的落地路径。 */
  panelPath?: string
  now?: () => number
}): (request: Request) => Promise<Response | null> {
  const prefix = options.path ?? PROJECT_VIEW_PATH
  const now = options.now ?? Date.now
  const models = new Map<string, { lastUsed: number; value: Promise<{ descriptor: ProjectViewDescriptor; model: ProjectViewModel }> }>()

  const context = async (configPath: string, root?: string) => {
    const resolved = await resolveProjectConfigPath(configPath, root)
    const key = JSON.stringify([resolved.configPath, resolved.root ?? null])
    for (const [name, entry] of models) if (now() - entry.lastUsed > MODEL_IDLE_MS) models.delete(name)
    let cached = models.get(key)
    if (!cached) {
      if (models.size >= 128) {
        const oldest = [...models.entries()].sort((a, b) => a[1].lastUsed - b[1].lastUsed)[0]!
        models.delete(oldest[0])
      }
      const value = describeProjectConfig(resolved.configPath, resolved.root).then(descriptor => ({ descriptor, model: createProjectViewModel(descriptor, options.modelDeps) }))
      cached = { lastUsed: now(), value }
      models.set(key, cached)
      void value.catch(() => { if (models.get(key)?.value === value) models.delete(key) })
    }
    cached.lastUsed = now()
    return cached.value
  }

  return async (request) => {
    const url = new URL(request.url)
    if (url.pathname !== prefix && !url.pathname.startsWith(`${prefix}/`)) return null
    const suffix = url.pathname.slice(prefix.length).replace(/^\//, '')
    if (!['', 'state', 'action', 'client.js', 'style.css'].includes(suffix)) return json({ ok: false, reason: 'invalid-request' }, 404)
    for (const key of url.searchParams.keys()) {
      if (!['path', 'root', 'embed', 'theme', 'lang', 'refresh'].includes(key) || url.searchParams.getAll(key).length > 1) return json({ ok: false, reason: 'invalid-request' }, 400)
    }
    const expected = suffix === 'action' ? ['POST'] : suffix === 'state' ? ['GET'] : ['GET', 'HEAD']
    if (!expected.includes(request.method)) return new Response(null, { status: 405, headers: { ...COMMON_HEADERS, Allow: expected.join(', ') } })
    try {
      if (suffix === 'client.js') return pageHeaders(projectViewClientResponse(), request.method === 'HEAD')
      if (suffix === 'style.css') return pageHeaders(projectViewStyleResponse(), request.method === 'HEAD')
      const config = url.searchParams.get('path')
      if (!config) return json({ ok: false, reason: 'invalid-request', message: 'Provide an absolute configuration file path in the path URL parameter.' }, 400)
      if (suffix === 'action') {
        if (request.headers.get('x-rpx-action') !== '1') return json({ ok: false, reason: 'invalid-request' }, 403)
        const origin = request.headers.get('origin')
        if (origin && origin !== url.origin) return json({ ok: false, reason: 'invalid-request' }, 403)
        if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') return json({ ok: false, reason: 'invalid-request' }, 415)
      }
      const view = await context(config, url.searchParams.get('root') ?? undefined)
      if (suffix === '') {
        const theme = url.searchParams.get('theme') ?? 'light', locale = url.searchParams.get('lang') ?? 'zh', embed = url.searchParams.get('embed')
        if (!['light', 'dark', 'system'].includes(theme) || !['zh', 'en'].includes(locale) || (embed !== null && embed !== '0' && embed !== '1')) return json({ ok: false, reason: 'invalid-request' }, 400)
        const api = new URL(prefix, 'http://rpx.invalid')
        api.searchParams.set('path', view.descriptor.configPath)
        if (url.searchParams.has('root')) api.searchParams.set('root', view.descriptor.root)
        return pageHeaders(renderProjectViewPage({ apiBase: api.pathname + api.search, ...(options.openPath ? { openPath: options.openPath } : {}), ...(options.panelPath ? { panelPath: options.panelPath } : {}), managementUrl: '/', name: view.descriptor.name, branch: view.descriptor.branch, embed: embed === '1', theme: theme as 'light' | 'dark' | 'system', locale: locale as 'zh' | 'en', expiresAt: null }), request.method === 'HEAD')
      }
      if (suffix === 'state') return json(await view.model.state(url.searchParams.get('refresh') === '1', request.signal))

      const reader = request.body?.getReader()
      if (!reader) return json({ ok: false, reason: 'invalid-request' }, 400)
      const chunks: Uint8Array[] = []
      let size = 0
      try {
        while (true) {
          const read = await reader.read()
          if (read.done) break
          size += read.value.length
          if (size > 4096) { await reader.cancel(); return json({ ok: false, reason: 'invalid-request' }, 413) }
          chunks.push(read.value)
        }
      }
      finally { reader.releaseLock() }
      let body: unknown
      try { body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))) } catch { return json({ ok: false, reason: 'invalid-request' }, 400) }
      if (typeof body !== 'object' || body === null || Array.isArray(body)) return json({ ok: false, reason: 'invalid-request' }, 400)
      const value = body as Record<string, unknown>
      if (Object.keys(value).some(key => !['action', 'ref', 'uid'].includes(key)) || typeof value.action !== 'string' || !['start', 'stop', 'restart'].includes(value.action)) return json({ ok: false, reason: 'invalid-request' }, 400)
      if ((typeof value.ref === 'string') === (typeof value.uid === 'string') || (value.ref !== undefined && typeof value.ref !== 'string') || (value.uid !== undefined && typeof value.uid !== 'string')) return json({ ok: false, reason: 'invalid-request' }, 400)
      const result = await view.model.action({ ...(typeof value.ref === 'string' ? { ref: value.ref } : { uid: value.uid as string }) }, value.action as 'start' | 'stop' | 'restart', request.signal)
      const failures = { 'invalid-request': 400, expired: 410, unavailable: 503, 'invalid-config': 400, 'unknown-service': 404, 'outside-project': 403, busy: 409, timeout: 504, failed: 502, 'invalid-output': 502 }
      return json(result, result.ok ? 200 : failures[result.reason])
    }
    catch (error) {
      if (error instanceof ProjectConfigError) return json({ ok: false, reason: error.code }, error.code === 'invalid-request' ? 400 : error.code === 'outside-project' ? 403 : 404)
      // 配置读取阶段的失败可能从模型外层冒出来（例如配置在模块求值时抛错），
      // 不能一律当成 503 unavailable，否则页面会把配置问题说成环境问题。
      if (error instanceof Error && error.name === 'ProjectExecutionError') {
        const code = (error as Error & { code?: string }).code ?? 'invalid-config'
        return json({ ok: false, reason: code }, code === 'invalid-config' ? 400 : 503)
      }
      return json({ ok: false, reason: 'unavailable' }, 503)
    }
  }
}
