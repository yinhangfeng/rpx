import type { ProjectPageBootstrap, ProjectViewAction, ProjectViewActionResult, ProjectViewErrorCode, ProjectViewRow, ProjectViewState } from './project-view-types'

// This browser-only text asset is checked with RPX's backend tsconfig. Keep its DOM
// surface structural and module-local; a lib.dom reference would globally narrow
// Bun's BodyInit/ArrayBuffer types in unrelated backend code.
interface ProjectKeyEvent { key: string; preventDefault: () => void }
interface ProjectElement {
  ownerDocument: ProjectDocument
  textContent: string | null
  id: string
  hidden: boolean
  innerHTML: string
  className: string
  tabIndex: number
  dataset: Record<string, string | undefined>
  classList: { toggle: (token: string, force?: boolean) => boolean }
  children: Iterable<ProjectElement>
  isConnected: boolean
  setAttribute: (name: string, value: string) => void
  getAttribute: (name: string) => string | null
  contains: (element: ProjectElement | null) => boolean
  querySelector: <T extends ProjectElement = ProjectElement>(selector: string) => T | null
  querySelectorAll: <T extends ProjectElement = ProjectElement>(selector: string) => Iterable<T>
  closest: (selector: string) => ProjectElement | null
  matches: (selector: string) => boolean
  focus: (options?: { preventScroll?: boolean }) => void
  addEventListener: (type: string, listener: (event: ProjectKeyEvent) => void) => void
  removeEventListener: (type: string, listener: (event: ProjectKeyEvent) => void) => void
  append: (element: ProjectElement) => void
  insertBefore: (element: ProjectElement, before: ProjectElement | null) => ProjectElement
  remove: () => void
}
interface ProjectButtonElement extends ProjectElement { disabled: boolean }
interface ProjectTableRowElement extends ProjectElement { cells: readonly ProjectElement[] }
interface ProjectAnchorElement extends ProjectElement {
  href: string
  target: string
  rel: string
  referrerPolicy: string
}
interface ProjectTagMap { tr: ProjectTableRowElement; a: ProjectAnchorElement; span: ProjectElement }
interface ProjectDocument {
  activeElement: ProjectElement | null
  documentElement: { lang: string }
  defaultView: {
    addEventListener: (type: string, listener: () => void) => void
    removeEventListener: (type: string, listener: () => void) => void
  } | null
  getElementById: (id: string) => ProjectElement | null
  createElement: <K extends keyof ProjectTagMap>(tag: K) => ProjectTagMap[K]
}
declare const document: ProjectDocument
/** Only the page origin is read, so the structural surface stays minimal. */
declare const location: { hostname: string }
// Browser numeric ids, Bun Timer, and Node's merged setTimeout declaration differ.
type ProjectTimer = number | Timer | ReturnType<typeof setTimeout>

const messages = {
  zh: {
    start: '启动', stop: '停止', restart: '重启', starting: '启动中', stopping: '停止中', restarting: '重启中',
    unregistered: '未登记', unknown: '未知', sleeping: '休眠', running: '运行中', failed: '失败', active: '可访问', stopped: '已停止',
    refresh: '刷新', refreshing: '刷新中', loading: '正在加载服务…', empty: '此项目还没有服务，请检查项目配置后刷新。',
    synced: '实时更新', connecting: '连接中', count: '个服务', preview: '预览服务', panel: '服务面板', open: '固定链接',
    confirmStop: '停止此服务？', confirmRestart: '重启此服务？', cancel: '取消',
    expired: '项目链接已过期，请从项目重新打开。', unavailable: '暂时无法获取状态，将自动重试。',
    config: '项目配置读取失败，当前显示已有状态。请检查配置后刷新。',
    timeout: '请求超时，请查看当前状态。', failure: '操作未完成，请查看当前状态。',
    busy: '另一项操作正在进行，请稍后重试。', invalid: '服务状态响应无效，将自动重试。',
    outside: '此服务不在项目范围内', missing: '服务已变化，请刷新后重试。',
  },
  en: {
    start: 'Start', stop: 'Stop', restart: 'Restart', starting: 'Starting', stopping: 'Stopping', restarting: 'Restarting',
    unregistered: 'Unregistered', unknown: 'Unknown', sleeping: 'Sleeping', running: 'Running', failed: 'Failed', active: 'Available', stopped: 'Stopped',
    refresh: 'Refresh', refreshing: 'Refreshing', loading: 'Loading services…', empty: 'No project services. Check project configuration, then refresh.',
    synced: 'Live updates', connecting: 'Connecting', count: 'services', preview: 'Preview service', panel: 'Service panel', open: 'Stable link',
    confirmStop: 'Stop this service?', confirmRestart: 'Restart this service?', cancel: 'Cancel',
    expired: 'This project link has expired. Open it again from the project.', unavailable: 'State is unavailable. Retrying automatically.',
    config: 'Project configuration could not be loaded. Showing known state. Check configuration, then refresh.',
    timeout: 'Request timed out. Check the current state.', failure: 'Action did not complete. Check the current state.',
    busy: 'Another action is in progress. Try again shortly.', invalid: 'Invalid state response. Retrying automatically.',
    outside: 'This service is outside the project', missing: 'The service has changed. Refresh and try again.',
  },
} as const

type Copy = typeof messages.zh | typeof messages.en
export interface ProjectViewSnapshot {
  state: ProjectViewState | null
  loading: boolean
  refreshing: boolean
  expired: boolean
  notice: ProjectViewErrorCode | null
  busy: { key: string; action: ProjectViewAction } | null
  confirmation: { key: string; action: 'stop' | 'restart' } | null
  errors: Map<string, ProjectViewErrorCode>
}
export interface ProjectViewSessionOptions {
  fetch?: typeof fetch
  now?: () => number
  setTimer?: (callback: () => void, delay: number) => ProjectTimer
  clearTimer?: (timer: ProjectTimer) => void
  onChange: (snapshot: ProjectViewSnapshot) => void
}

/** Keep config refs stable when an action registers a service and returns its new uid. */
export function projectRowIdentity(row: ProjectViewRow): string {
  return row.ref !== null ? `ref:${row.ref}` : `key:${row.key}`
}

/**
 * 同源跳转入口：登记这个配置站点后 302 到它的公开地址，因此链接在服务未启动、
 * 甚至未登记时也成立。只接受同源路径和合法的 ref，避免把页面变成跳板。
 * `target` 是落地后的站点内路径（例如服务面板），校验规则与服务端入口一致。
 */
export function projectOpenLink(openPath: string, configPath: string, ref: string, target?: string, preferLocal = false): string | null {
  if (!openPath.startsWith('/') || openPath.startsWith('//') || /[\u0000-\u0020\\#?]/.test(openPath))
    return null
  if (!configPath.startsWith('/') || configPath.startsWith('//') || !ref || /[\u0000-\u0020\\#?]/.test(ref))
    return null
  if (target !== undefined && (!target.startsWith('/') || target.startsWith('//') || target.startsWith('/\\') || /[\u0000-\u001f\u007f]/.test(target)))
    return null
  const url = new URL(openPath, 'http://rpx.invalid')
  url.searchParams.set('path', configPath)
  url.searchParams.set('ref', ref)
  if (target !== undefined)
    url.searchParams.set('target', target)
  // State the page's own origin: `Host` can be rewritten by a proxy in front of
  // the console, and then the server would pick the wrong address family.
  if (preferLocal)
    url.searchParams.set('local', '1')
  return `${url.pathname}${url.search}`
}

export function safeProjectLink(value: string | null | undefined): string | null {
  if (!value || /[\u0000-\u0020\\]/.test(value))
    return null
  try {
    const url = new URL(value)
    return /^https?:$/.test(url.protocol) && !url.username && !url.password ? url.href : null
  }
  catch {
    return null
  }
}

/**
 * 站点面板的默认路径，与 daemon 的 dashboard `sitePath` 默认值一致。页面会优先使用
 * bootstrap 里的实际值；这个常量只用于旧页面或缺失 bootstrap 字段时的兜底。
 */
export const DEFAULT_PANEL_PATH = '/__rpx__/'

export interface ProjectRowLinks {
  preview: string | null
  panel: string | null
  open: string | null
}

/**
 * 页面 bootstrap 的 apiBase 自带绝对配置路径（服务端已经校验过），/open 也只接受绝对
 * 路径；state 里的 project.config 是给人看的相对路径，不能拿来拼入口。
 */
export function projectEntryConfig(apiBase: string): string | null {
  if (!apiBase.startsWith('/') || apiBase.startsWith('//') || /[\u0000-\u0020\\#]/.test(apiBase))
    return null
  let value: string | null
  try {
    value = new URL(apiBase, 'http://rpx.invalid').searchParams.get('path')
  }
  catch {
    return null
  }
  return value !== null && value.startsWith('/') && !value.startsWith('//') && !/[\u0000-\u0020\\#?]/.test(value) ? value : null
}

/**
 * A page opened on loopback keeps its links on loopback: the LAN address would
 * ask for the dev CA, and from a phone `localhost` would name the phone itself.
 * `preferLocal` is decided by the page's own origin, not by the listener.
 */
export function prefersLocalOrigin(hostname: string): boolean {
  const host = hostname.trim().toLowerCase().replace(/\.$/, '')
  return host === 'localhost' || host.endsWith('.localhost') || host === '::1' || host === '[::1]'
    || host === '0.0.0.0' || host === '::' || host === '[::]'
    || host.startsWith('127.')
}

/**
 * 一行的三个入口。预览和服务面板优先用 daemon 给出的实时地址；服务未登记、未启动时
 * 还没有监听地址（端口在启动时才分配），就回落到同源 /open——它只登记并 302 到真实
 * 地址，启动交给落地后的隐式唤醒，所以链接不需要猜端口，也不会指向不存在的服务。
 */

export function projectRowLinks(
  row: Pick<ProjectViewRow, 'ref' | 'publicUrl' | 'dashboardUrl' | 'localUrl' | 'localDashboardUrl'>,
  project: { config: string } | null,
  openPath: string,
  panelPath: string = DEFAULT_PANEL_PATH,
  preferLocal = false,
): ProjectRowLinks {
  const open = row.ref !== null && project !== null ? projectOpenLink(openPath, project.config, row.ref, undefined, preferLocal) : null
  const panelEntry = row.ref !== null && project !== null ? projectOpenLink(openPath, project.config, row.ref, panelPath, preferLocal) : null
  const site = preferLocal ? safeProjectLink(row.localUrl) ?? safeProjectLink(row.publicUrl) : safeProjectLink(row.publicUrl)
  const panel = preferLocal ? safeProjectLink(row.localDashboardUrl) ?? safeProjectLink(row.dashboardUrl) : safeProjectLink(row.dashboardUrl)
  return { preview: site ?? open, panel: panel ?? panelEntry, open }
}

function validState(value: unknown): value is ProjectViewState {
  if (!value || typeof value !== 'object')
    return false
  const state = value as ProjectViewState
  if (state.schemaVersion !== 1 || !Array.isArray(state.services) || !state.services.every(row =>
  row && typeof row === 'object' && typeof row.key === 'string' && typeof row.name === 'string' && typeof row.directory === 'string'
    && (row.ref === null || typeof row.ref === 'string') && (row.uid === null || typeof row.uid === 'string')
    && ['unregistered', 'unknown', 'sleeping', 'starting', 'running', 'failed', 'active', 'stopped'].includes(row.state)
    && (row.publicUrl === null || typeof row.publicUrl === 'string') && (row.dashboardUrl === null || typeof row.dashboardUrl === 'string')
    // Additive fields: a payload without them is still trustworthy.
    && (row.localUrl === undefined || row.localUrl === null || typeof row.localUrl === 'string')
    && (row.localDashboardUrl === undefined || row.localDashboardUrl === null || typeof row.localDashboardUrl === 'string')
    && Array.isArray(row.actions) && row.actions.every(action => ['start', 'stop', 'restart'].includes(action)))) return false
  return new Set(state.services.map(projectRowIdentity)).size === state.services.length
}

/** Append routes to the pathname, never into the encoded configuration query. */
export function projectViewEndpoint(apiBase: string, endpoint: 'state' | 'action', refresh = false): string {
  if (!apiBase.startsWith('/') || apiBase.startsWith('//') || /[\u0000-\u0020\\#]/.test(apiBase))
    throw new Error('Project API base must be a same-origin path')
  const url = new URL(apiBase, 'http://rpx.invalid')
  url.pathname = `${url.pathname.replace(/\/$/, '')}/${endpoint}`
  if (refresh) url.searchParams.set('refresh', '1')
  else if (url.searchParams.has('refresh')) url.searchParams.delete('refresh')
  return `${url.pathname}${url.search}`
}

/** One serial request lane; polling never reloads configuration or races action responses. */
export function createProjectViewSession(bootstrap: ProjectPageBootstrap, options: ProjectViewSessionOptions): {
  start: () => void
  stop: () => void
  refresh: () => Promise<void>
  confirm: (row: ProjectViewRow, action: 'stop' | 'restart') => void
  cancelConfirmation: () => void
  act: (row: ProjectViewRow, action: ProjectViewAction) => Promise<void>
  snapshot: ProjectViewSnapshot
} {
  const request = options.fetch ?? fetch
  const now = options.now ?? Date.now
  const setTimer = options.setTimer ?? setTimeout
  const clearTimer = options.clearTimer ?? clearTimeout
  const snapshot: ProjectViewSnapshot = { state: null, loading: true, refreshing: false, expired: false, notice: null, busy: null, confirmation: null, errors: new Map() }
  let closed = false
  let started = false
  let epoch = 0
  let pollTimer: ProjectTimer | undefined
  let expiryTimer: ProjectTimer | undefined
  let controller: AbortController | undefined
  const requestTimers = new Set<ProjectTimer>()
  const clearRequestTimers = () => { for (const timer of requestTimers) clearTimer(timer); requestTimers.clear() }
  const emit = () => { if (!closed) options.onChange(snapshot) }
  const cancelPoll = () => {
    if (pollTimer !== undefined) clearTimer(pollTimer)
    pollTimer = undefined
  }
  const expire = () => {
    if (bootstrap.expiresAt === null) return
    snapshot.expired = true
    snapshot.loading = false
    snapshot.refreshing = false
    snapshot.confirmation = null
    snapshot.busy = null
    snapshot.notice = 'expired'
    epoch++
    cancelPoll()
    controller?.abort()
    clearRequestTimers()
    if (expiryTimer !== undefined) clearTimer(expiryTimer)
    emit()
  }
  const usable = () => {
    if (closed || snapshot.expired) return false
    if (bootstrap.expiresAt !== null && now() >= bootstrap.expiresAt) { expire(); return false }
    return true
  }
  const apply = (value: unknown) => {
    if (!validState(value)) throw new Error('invalid-output')
    snapshot.state = value
    snapshot.notice = value.configError ?? null
    const confirmation = snapshot.confirmation
    if (confirmation && !value.services.some(row => projectRowIdentity(row) === confirmation.key && !row.outsideProject && row.actions.includes(confirmation.action)))
      snapshot.confirmation = null
  }
  const schedule = () => {
    cancelPoll()
    if (usable()) pollTimer = setTimer(() => { void poll(false) }, 2000)
  }
  async function send(endpoint: 'state' | 'action', init: RequestInit, timeout: number, refresh = false): Promise<unknown> {
    const active = new AbortController()
    controller = active
    let timedOut = false
    const timeoutTimer = setTimer(() => { timedOut = true; active.abort() }, timeout)
    requestTimers.add(timeoutTimer)
    try {
      const response = await request(projectViewEndpoint(bootstrap.apiBase, endpoint, refresh), { ...init, signal: active.signal, cache: 'no-store', credentials: 'same-origin', referrerPolicy: 'no-referrer' })
      const payload: unknown = await response.json().catch(() => null)
      const failure = payload && typeof payload === 'object' && 'reason' in payload ? payload.reason : null
      if (response.status === 410 || failure === 'expired') {
        // Permanent direct URLs have no expiry; a stale/misrouted 410 is unavailable.
        if (bootstrap.expiresAt === null) throw new Error('unavailable')
        expire()
        throw new Error('expired')
      }
      if (!response.ok && !(init.method === 'POST' && payload && typeof payload === 'object' && 'ok' in payload))
        throw new Error(typeof failure === 'string' ? failure : 'unavailable')
      return payload
    }
    catch (error) {
      if (timedOut) throw new Error('timeout')
      throw error
    }
    finally {
      clearTimer(timeoutTimer)
      requestTimers.delete(timeoutTimer)
      if (controller === active) controller = undefined
    }
  }
  const reason = (error: unknown): ProjectViewErrorCode => {
    const value = error instanceof Error ? error.message : ''
    return ['invalid-request', 'expired', 'unavailable', 'invalid-config', 'unknown-service', 'outside-project', 'busy', 'timeout', 'failed', 'invalid-output'].includes(value) ? value as ProjectViewErrorCode : 'unavailable'
  }
  async function poll(refresh: boolean): Promise<void> {
    if (!usable() || controller || snapshot.busy) return
    cancelPoll()
    const current = ++epoch
    snapshot.refreshing = refresh
    emit()
    try {
      const state = await send('state', {}, refresh ? 35000 : 8000, refresh)
      if (current === epoch && !closed) apply(state)
    }
    catch (error) {
      if (current === epoch && !closed) snapshot.notice = reason(error)
    }
    finally {
      if (current === epoch && !closed) {
        snapshot.loading = false
        snapshot.refreshing = false
        emit()
        schedule()
      }
    }
  }
  async function act(row: ProjectViewRow, action: ProjectViewAction): Promise<void> {
    const key = projectRowIdentity(row)
    if (!usable() || snapshot.busy || row.outsideProject || !row.actions.includes(action)) return
    const latest = snapshot.state?.services.find(service => projectRowIdentity(service) === key) ?? row
    if (latest.outsideProject || !latest.actions.includes(action)) return
    if (action !== 'start' && (snapshot.confirmation?.key !== key || snapshot.confirmation.action !== action)) return
    cancelPoll()
    controller?.abort()
    const current = ++epoch
    snapshot.refreshing = false
    snapshot.confirmation = null
    snapshot.busy = { key, action }
    snapshot.errors.delete(key)
    emit()
    // Prefer the latest uid after registration, but preserve ref/name and row identity.
    const target = latest.uid ? { uid: latest.uid } : latest.ref !== null ? { ref: latest.ref } : null
    try {
      if (!target) throw new Error('invalid-output')
      const result = await send('action', {
        method: 'POST', headers: { 'content-type': 'application/json', 'x-rpx-action': '1' },
        body: JSON.stringify({ action, ...target }),
      }, 35000) as ProjectViewActionResult
      if (current !== epoch || closed) return
      if (!result || typeof result.ok !== 'boolean') throw new Error('invalid-output')
      if (result.state) apply(result.state)
      if (!result.ok) snapshot.errors.set(key, result.reason || 'failed')
      else if (!result.state) throw new Error('invalid-output')
    }
    catch (error) {
      if (current === epoch && !closed) snapshot.errors.set(key, reason(error))
    }
    finally {
      if (current === epoch && !closed) {
        snapshot.busy = null
        snapshot.loading = false
        emit()
        schedule()
      }
    }
  }
  const armExpiry = () => {
    if (bootstrap.expiresAt === null) return
    const remaining = bootstrap.expiresAt - now()
    if (remaining <= 0) expire()
    else expiryTimer = setTimer(armExpiry, Math.min(2147483647, remaining))
  }
  return {
    snapshot,
    start() {
      if (started || closed) return
      started = true
      if (!usable()) return
      if (bootstrap.expiresAt !== null) armExpiry()
      void poll(false)
    },
    stop() {
      closed = true
      epoch++
      cancelPoll()
      if (expiryTimer !== undefined) clearTimer(expiryTimer)
      controller?.abort()
      clearRequestTimers()
    },
    async refresh() {
      if (snapshot.busy) return
      // An explicit refresh replaces a cheap poll, never an in-flight action.
      epoch++
      controller?.abort()
      controller = undefined
      await poll(true)
    },
    confirm(row, action) {
      if (!usable() || snapshot.busy || row.outsideProject || !row.actions.includes(action)) return
      snapshot.confirmation = { key: projectRowIdentity(row), action }
      emit()
    },
    cancelConfirmation() { snapshot.confirmation = null; emit() },
    act,
  }
}

function errorText(reason: ProjectViewErrorCode, text: Copy): string {
  if (reason === 'expired') return text.expired
  if (reason === 'timeout') return text.timeout
  if (reason === 'busy') return text.busy
  if (reason === 'outside-project') return text.outside
  if (reason === 'unknown-service') return text.missing
  if (reason === 'invalid-output') return text.invalid
  if (reason === 'invalid-config') return text.config
  if (reason === 'unavailable') return text.unavailable
  return text.failure
}

const previewIcon = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><path d="M14 4h6v6M20 4l-9 9"/><path d="M10 4H4v16h16v-6"/></svg>'
const panelIcon = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 9h18M9 9v11"/></svg>'
const openIcon = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><path d="M10 13a5 5 0 0 0 7 0l3-3a5 5 0 0 0-7-7l-1 1"/><path d="M14 11a5 5 0 0 0-7 0l-3 3a5 5 0 0 0 7 7l1-1"/></svg>'

/** All project text enters DOM through textContent/attributes, never through HTML templates. */
export function mountProjectView(root: ProjectElement, bootstrap: ProjectPageBootstrap): () => void {
  const doc = root.ownerDocument
  const text = messages[bootstrap.locale === 'en' ? 'en' : 'zh']
  const get = <T extends ProjectElement>(id: string): T => doc.getElementById(id) as T
  const body = get<ProjectElement>('services-body')
  const refresh = get<ProjectButtonElement>('refresh-config')
  const notice = get('project-notice')
  const list = get('service-list')
  const placeholder = get<ProjectTableRowElement>('list-placeholder')
  const entryConfig = projectEntryConfig(bootstrap.apiBase)
  const rows = new Map<string, { element: ProjectTableRowElement; row: ProjectViewRow }>()
  let sequence = 0
  const setText = (element: ProjectElement, value: string) => { if (element.textContent !== value) element.textContent = value }
  const session = createProjectViewSession(bootstrap, { onChange: render })
  function render(snapshot: ProjectViewSnapshot): void {
    const active = root.contains(doc.activeElement) ? doc.activeElement as ProjectElement : null
    // 配置在 daemon 内直接读取：读不出服务就是这份配置没给出可用结果，统一按配置问题提示。
    const configError = snapshot.state?.configError
    const noticeText = configError && snapshot.notice === configError
      ? configError === 'timeout' ? text.timeout : text.config
      : snapshot.notice ? errorText(snapshot.notice, text) : ''
    list.setAttribute('aria-busy', String(snapshot.loading || snapshot.refreshing))
    refresh.disabled = snapshot.expired || snapshot.refreshing || !!snapshot.busy
    setText(get('refresh-label'), snapshot.refreshing ? text.refreshing : text.refresh)
    refresh.classList.toggle('is-loading', snapshot.refreshing)
    notice.hidden = !snapshot.notice
    if (snapshot.notice) setText(notice, noticeText)
    // Steady state stays silent: the footer only speaks up when something is wrong or
    // still loading, so "live updates" is not repeated next to every table.
    setText(
      get('sync-status'),
      snapshot.expired
        ? text.expired
        : snapshot.notice
          ? (bootstrap.locale === 'en' ? 'State unavailable' : '状态暂不可用')
          : snapshot.loading
            ? text.connecting
            : '',
    )
    const services = snapshot.state?.services ?? []
    setText(get('service-count'), snapshot.loading ? text.loading : `${services.length} ${text.count}`)
    placeholder.hidden = services.length > 0
    setText(placeholder.cells[0], snapshot.loading ? text.loading : snapshot.expired ? text.expired : snapshot.notice ? noticeText : text.empty)
    const live = new Set(services.map(projectRowIdentity))
    for (const [key, item] of rows) {
      if (!live.has(key)) {
        if (item.element.contains(doc.activeElement)) {
          if (!refresh.disabled) refresh.focus({ preventScroll: true })
          else list.focus({ preventScroll: true })
        }
        item.element.remove()
        rows.delete(key)
      }
    }
    for (const [index, row] of services.entries()) {
      const key = projectRowIdentity(row)
      let item = rows.get(key)
      if (!item) {
        const element = doc.createElement('tr')
        element.className = 'service-row'
        element.tabIndex = -1
        // Static markup only. User fields below are assigned with textContent.
        element.innerHTML = '<th scope="row"><span class="service-name"></span><span class="mobile-directory"></span></th><td class="directory-cell"><span class="directory-text"></span></td><td><span class="service-state" role="status" aria-live="polite"></span></td><td class="row-actions"><div class="action-controls"><span class="service-links"></span><button type="button" data-action="start"></button><button type="button" data-action="stop"></button><button type="button" data-action="restart"></button></div><div class="row-confirmation" role="group" hidden><span class="confirmation-question"></span><button type="button" data-confirm></button><button type="button" data-cancel></button></div><p class="row-error" role="status" hidden></p></td>'
        item = { element, row }
        rows.set(key, item)
        const id = `rpx-row-${++sequence}`
        element.querySelector('.service-name')!.id = id
        element.querySelector('.row-error')!.id = `${id}-error`
        for (const button of element.querySelectorAll<ProjectButtonElement>('[data-action]')) {
          const action = button.dataset.action as ProjectViewAction
          button.textContent = text[action]
          button.addEventListener('click', () => {
            const current = rows.get(key)!.row
            if (action === 'start') void session.act(current, action)
            else {
              session.confirm(current, action)
              element.querySelector<ProjectButtonElement>('[data-confirm]')!.focus()
            }
          })
        }
        element.querySelector('[data-confirm]')!.addEventListener('click', () => {
          const action = session.snapshot.confirmation?.action
          if (action) void session.act(rows.get(key)!.row, action)
        })
        const cancel = element.querySelector<ProjectButtonElement>('[data-cancel]')!
        cancel.textContent = text.cancel
        const cancelAndFocus = () => {
          const action = session.snapshot.confirmation?.action
          session.cancelConfirmation()
          element.querySelector<ProjectButtonElement>(`[data-action="${action}"]`)?.focus()
        }
        cancel.addEventListener('click', cancelAndFocus)
        element.addEventListener('keydown', event => {
          if (event.key === 'Escape' && session.snapshot.confirmation?.key === key) { event.preventDefault(); cancelAndFocus() }
        })
      }
      item.row = row
      const element = item.element
      // Do not detach/reappend existing rows on every poll: keyboard focus must survive.
      const position = Array.from(body.children).filter(child => child !== placeholder)[index]
      if (position !== element) body.insertBefore(element, position ?? null)
      const query = <T extends ProjectElement>(selector: string): T => element.querySelector(selector) as T
      setText(query('.service-name'), row.name)
      const directory = /^(?:\/|[A-Za-z]:[\\/])/.test(row.directory) ? '—' : row.directory || '.'
      setText(query('.directory-text'), directory)
      setText(query('.mobile-directory'), directory)
      const busy = snapshot.busy?.key === key ? snapshot.busy.action : null
      const stateLabel = busy ? text[busy === 'start' ? 'starting' : busy === 'stop' ? 'stopping' : 'restarting'] : text[row.state] ?? text.unknown
      setText(query('.service-state'), stateLabel)
      query('.service-state').dataset.state = busy ? 'starting' : row.state
      const error = row.outsideProject ? 'outside-project' : snapshot.errors.get(key)
      const errorElement = query('.row-error')
      errorElement.hidden = !error
      if (error) setText(errorElement, errorText(error, text))
      for (const button of element.querySelectorAll<ProjectButtonElement>('[data-action]')) {
        const action = button.dataset.action as ProjectViewAction
        button.hidden = !row.actions.includes(action) || !!row.outsideProject
        button.disabled = snapshot.expired || !!snapshot.busy || row.state === 'starting'
        button.setAttribute('aria-label', `${text[action]} ${row.name}`)
        button.setAttribute('aria-describedby', error ? errorElement.id : query('.service-name').id)
      }
      const confirmation = snapshot.confirmation?.key === key ? snapshot.confirmation.action : null
      const confirmationElement = query('.row-confirmation')
      if (!confirmation && confirmationElement.contains(doc.activeElement)) {
        const fallback = element.querySelector<ProjectButtonElement>('[data-action]:not([hidden]):not(:disabled)')
        if (fallback) fallback.focus({ preventScroll: true })
        else list.focus({ preventScroll: true })
      }
      confirmationElement.hidden = !confirmation
      if (confirmation) {
        setText(query('.confirmation-question'), confirmation === 'stop' ? text.confirmStop : text.confirmRestart)
        confirmationElement.setAttribute('aria-label', `${text[confirmation]} ${row.name}`)
        setText(query('[data-confirm]'), text[confirmation])
      }
      const links = query('.service-links')
      // 预览/面板优先用实时地址；未登记、未启动的行回落到固定链接的同源入口，
      // 由 /open 登记后跳到真实地址，启动交给落地后的隐式唤醒。
      const hrefs = projectRowLinks(row, entryConfig === null ? null : { config: entryConfig }, bootstrap.openPath ?? '/open', bootstrap.panelPath ?? DEFAULT_PANEL_PATH, prefersLocalOrigin(location.hostname))
      for (const [kind, href, label, icon] of [
        ['preview', hrefs.preview, text.preview, previewIcon],
        ['panel', hrefs.panel, text.panel, panelIcon],
        ['open', hrefs.open, text.open, openIcon],
      ] as const) {
        let link = links.querySelector<ProjectAnchorElement>(`[data-link="${kind}"]`)
        if (!href) {
          if (link?.contains(doc.activeElement)) element.focus({ preventScroll: true })
          link?.remove()
          continue
        }
        if (!link) {
          link = doc.createElement('a')
          link.dataset.link = kind
          link.className = 'icon-link'
          link.target = '_blank'
          link.rel = 'noopener noreferrer'
          link.referrerPolicy = 'no-referrer'
          link.innerHTML = icon
          const tooltip = doc.createElement('span')
          tooltip.className = 'link-tooltip'
          tooltip.setAttribute('role', 'tooltip')
          tooltip.id = `rpx-tooltip-${++sequence}`
          tooltip.textContent = label
          link.setAttribute('aria-describedby', tooltip.id)
          link.append(tooltip)
          links.append(link)
        }
        if (link.getAttribute('href') !== href) link.href = href
        link.setAttribute('aria-label', `${label} ${row.name}`)
      }
      // A successful start can replace the focused Start button with new links/actions.
      // Keep keyboard position on its semantic row instead of dropping focus to body.
      if (active && element.contains(active) && (active.closest('[hidden]') || active.matches(':disabled'))
        && (doc.activeElement === active || !root.contains(doc.activeElement)))
      element.focus({ preventScroll: true })
    }
    if (active?.isConnected && doc.activeElement !== active && !active.closest('[hidden]') && !active.matches(':disabled'))
      active.focus({ preventScroll: true })
  }
  const refreshClick = () => { void session.refresh() }
  refresh.addEventListener('click', refreshClick)
  const view = doc.defaultView
  const cleanup = () => {
    session.stop()
    refresh.removeEventListener('click', refreshClick)
    view?.removeEventListener('pagehide', cleanup)
    view?.removeEventListener('beforeunload', cleanup)
  }
  view?.addEventListener('pagehide', cleanup)
  view?.addEventListener('beforeunload', cleanup)
  session.start()
  return cleanup
}

if (typeof document !== 'undefined') {
  const root = document.getElementById('project-view')
  if (root?.dataset.bootstrap) {
    try {
      const bytes = Uint8Array.from(atob(root.dataset.bootstrap), character => character.charCodeAt(0))
      const bootstrap = JSON.parse(new TextDecoder().decode(bytes)) as ProjectPageBootstrap
      mountProjectView(root, bootstrap)
    }
    catch {
      const notice = document.getElementById('project-notice')
      if (notice) {
        notice.hidden = false
        notice.textContent = document.documentElement.lang === 'en' ? 'Could not open the project. Open this link again.' : '无法打开项目，请重新打开此链接。'
      }
    }
  }
}
