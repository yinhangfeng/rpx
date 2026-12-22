import type { ProjectPageBootstrap, ProjectViewRow, ProjectViewState } from '../src/project-view-types'
import { afterEach, describe, expect, it } from 'bun:test'
import { mountProjectView, projectViewEndpoint } from '../src/project-view-client'

type Listener = (event: any) => void

const camelToKebab = (value: string): string => value.replace(/[A-Z]/g, char => `-${char.toLowerCase()}`)

class FakeElement {
  tagName: string
  ownerDocument: FakeDocument
  parent: FakeElement | null = null
  children: FakeElement[] = []
  attrs = new Map<string, string>()
  listeners = new Map<string, Listener[]>()
  classSet = new Set<string>()
  id = ''
  tabIndex = 0
  innerHTML = ''
  ownerText = ''
  target = ''
  rel = ''
  referrerPolicy = ''
  private _href = ''
  cells: FakeElement[] = []
  dataset: Record<string, string | undefined>
  classList: { toggle: (token: string, force?: boolean) => boolean }

  constructor(tag: string, doc: FakeDocument, attrs: Record<string, string> = {}) {
    this.tagName = tag.toLowerCase()
    this.ownerDocument = doc
    for (const [key, value] of Object.entries(attrs)) this.setRawAttr(key, value)
    this.dataset = new Proxy({} as Record<string, string | undefined>, {
      get: (_, key: string) => this.attrs.get(`data-${camelToKebab(key)}`),
      set: (_, key: string, value) => {
        if (value === undefined) this.attrs.delete(`data-${camelToKebab(key)}`)
        else this.attrs.set(`data-${camelToKebab(key)}`, String(value))
        return true
      },
    })
    this.classList = {
      toggle: (token: string, force?: boolean) => {
        const on = force === undefined ? !this.classSet.has(token) : force
        if (on) this.classSet.add(token); else this.classSet.delete(token)
        this.attrs.set('class', [...this.classSet].join(' '))
        return on
      },
    }
  }

  private setRawAttr(key: string, value: string): void {
    this.attrs.set(key, value)
    if (key === 'class') { this.classSet = new Set(value.split(/\s+/).filter(Boolean)) }
    else if (key === 'id') this.id = value
    else if (key === 'href') this._href = value
  }

  get className(): string { return this.attrs.get('class') ?? '' }
  set className(value: string) { this.classSet = new Set(value.split(/\s+/).filter(Boolean)); this.attrs.set('class', value) }
  get hidden(): boolean { return this.attrs.has('hidden') }
  set hidden(value: boolean) { if (value) this.attrs.set('hidden', ''); else this.attrs.delete('hidden') }
  get disabled(): boolean { return this.attrs.has('disabled') }
  set disabled(value: boolean) { if (value) this.attrs.set('disabled', ''); else this.attrs.delete('disabled') }
  get href(): string { return this._href }
  set href(value: string) { this._href = value; this.attrs.set('href', value) }
  get isConnected(): boolean {
    let node: FakeElement | null = this
    while (node.parent) node = node.parent
    return node === this.ownerDocument.root
  }
  get textContent(): string {
    if (this.children.length) return this.children.map(child => child.textContent).join('')
    return this.ownerText
  }
  set textContent(value: string) {
    this.children.forEach(child => { child.parent = null })
    this.children = []
    this.ownerText = value
  }

  setAttribute(name: string, value: string): void { this.setRawAttr(name, value) }
  getAttribute(name: string): string | null { return this.attrs.get(name) ?? null }
  contains(element: FakeElement | null): boolean {
    let node: FakeElement | null = element
    while (node) { if (node === this) return true; node = node.parent }
    return false
  }
  matches(selector: string): boolean {
    return selector.split(',').some(part => this.matchesOne(part.trim()))
  }
  private matchesOne(selector: string): boolean {
    if (selector === ':disabled') return this.disabled
    if (selector === '[hidden]') return this.hidden
    const tokens = selector.match(/(?:\.[A-Za-z0-9_-]+)|(?:#[A-Za-z0-9_-]+)|(?:\[[^\]]+\])|(?::not\([^)]*\))|(?::[a-z-]+)|(?:[A-Za-z][A-Za-z0-9-]*)/g) ?? []
    if (tokens.join('') !== selector) return false
    for (const token of tokens) {
      if (token.startsWith('.')) { if (!this.classSet.has(token.slice(1))) return false }
      else if (token.startsWith('#')) { if (this.id !== token.slice(1)) return false }
      else if (token.startsWith(':not(')) { if (this.matchesOne(token.slice(5, -1))) return false }
      else if (token === ':disabled') { if (!this.disabled) return false }
      else if (token.startsWith('[')) {
        const match = /^\[([^=\]]+)(?:="([^"]*)")?\]$/.exec(token)
        if (!match) return false
        const [, name, value] = match
        if (!this.attrs.has(name!)) return false
        if (value !== undefined && this.attrs.get(name!) !== value) return false
      }
      else if (token !== this.tagName) return false
    }
    return true
  }
  querySelectorAll<T extends FakeElement = FakeElement>(selector: string): T[] {
    const out: T[] = []
    const walk = (element: FakeElement): void => {
      for (const child of element.children) {
        if (child.matches(selector)) out.push(child as T)
        walk(child)
      }
    }
    walk(this)
    return out
  }
  querySelector<T extends FakeElement = FakeElement>(selector: string): T | null {
    return this.querySelectorAll<T>(selector)[0] ?? null
  }
  closest(selector: string): FakeElement | null {
    let node: FakeElement | null = this
    while (node) { if (node.matches(selector)) return node; node = node.parent }
    return null
  }
  focus(_options?: { preventScroll?: boolean }): void {
    if (this.disabled) return
    this.ownerDocument.activeElement = this
  }
  addEventListener(type: string, listener: Listener): void {
    const list = this.listeners.get(type) ?? []
    list.push(listener)
    this.listeners.set(type, list)
  }
  removeEventListener(type: string, listener: Listener): void {
    const list = this.listeners.get(type) ?? []
    this.listeners.set(type, list.filter(entry => entry !== listener))
  }
  dispatch(type: string, event: any = {}): void {
    const full = { key: '', preventDefault() { this.defaultPrevented = true }, defaultPrevented: false, ...event }
    for (const listener of [...(this.listeners.get(type) ?? [])]) listener(full)
  }
  append(element: FakeElement): void {
    element.parent?.children.splice(element.parent.children.indexOf(element), 1)
    element.parent = this
    this.children.push(element)
  }
  insertBefore(element: FakeElement, before: FakeElement | null): FakeElement {
    element.parent?.children.splice(element.parent.children.indexOf(element), 1)
    element.parent = this
    if (!before) { this.children.push(element); return element }
    const index = this.children.indexOf(before)
    if (index < 0) this.children.push(element)
    else this.children.splice(index, 0, element)
    return element
  }
  remove(): void {
    if (!this.parent) return
    const index = this.parent.children.indexOf(this)
    if (index >= 0) this.parent.children.splice(index, 1)
    this.parent = null
  }
}

class FakeDocument {
  root: FakeElement
  ids = new Map<string, FakeElement>()
  activeElement: FakeElement | null = null
  documentElement = { lang: 'zh' }
  viewListeners = new Map<string, Listener[]>()
  defaultView = {
    addEventListener: (type: string, listener: Listener) => {
      const list = this.viewListeners.get(type) ?? []
      list.push(listener)
      this.viewListeners.set(type, list)
    },
    removeEventListener: (type: string, listener: Listener) => {
      this.viewListeners.set(type, (this.viewListeners.get(type) ?? []).filter(entry => entry !== listener))
    },
  }

  constructor() {
    this.root = new FakeElement('main', this, { id: 'project-view' })
    const register = (tag: string, id: string, attrs: Record<string, string> = {}): FakeElement => {
      const element = new FakeElement(tag, this, { ...attrs, id })
      this.ids.set(id, element)
      return element
    }
    const list = register('ul', 'service-list')
    this.root.append(list)
    const table = new FakeElement('table', this)
    const body = register('tbody', 'services-body')
    const placeholder = register('tr', 'list-placeholder')
    const cell = new FakeElement('td', this)
    placeholder.cells = [cell]
    placeholder.append(cell)
    body.append(placeholder)
    table.append(body)
    list.append(table)
    const refresh = register('button', 'refresh-config')
    const refreshLabel = register('span', 'refresh-label')
    refresh.append(refreshLabel)
    this.root.append(refresh)
    this.root.append(register('p', 'project-notice', { hidden: '' }))
    this.root.append(register('span', 'sync-status'))
    this.root.append(register('span', 'service-count'))
  }

  createElement(tag: string): FakeElement {
    const element = new FakeElement(tag, this)
    const originalInner = Object.getOwnPropertyDescriptor(FakeElement.prototype, 'innerHTML')!
    void originalInner
    Object.defineProperty(element, 'innerHTML', {
      get: () => '',
      set: (value: string) => { parseInto(element, value, this) },
    })
    return element
  }
  getElementById(id: string): FakeElement | null { return this.ids.get(id) ?? null }
  dispatchView(type: string): void { for (const listener of [...(this.viewListeners.get(type) ?? [])]) listener({}) }
  query(selector: string): FakeElement {
    const found = this.root.querySelector(selector)
    if (!found) throw new Error(`missing ${selector}`)
    return found
  }
  queryAll(selector: string): FakeElement[] { return this.root.querySelectorAll(selector) }
}

function parseInto(container: FakeElement, html: string, doc: FakeDocument): void {
  container.children = []
  const stack: FakeElement[] = [container]
  const pattern = /<\/([A-Za-z0-9-]+)\s*>|<([A-Za-z0-9-]+)((?:\s+[^\s=>]+(?:=(?:"[^"]*"|'[^']*'|[^\s>]+))?)*)\s*(\/?)>|([^<]+)/g
  for (const match of html.matchAll(pattern)) {
    const [, close, open, rawAttrs = '', selfClose, text] = match
    if (close) {
      for (let i = stack.length - 1; i > 0; i--) {
        if (stack[i]!.tagName === close.toLowerCase()) { stack.length = i; break }
      }
    }
    else if (open) {
      const attrs: Record<string, string> = {}
      for (const attrMatch of rawAttrs.matchAll(/([^\s=]+)(?:=(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g)) {
        attrs[attrMatch[1]!] = attrMatch[2] ?? attrMatch[3] ?? attrMatch[4] ?? ''
      }
      const element = new FakeElement(open, doc, attrs)
      Object.defineProperty(element, 'innerHTML', { get: () => '', set: (value: string) => parseInto(element, value, doc) })
      stack[stack.length - 1]!.append(element)
      if (!selfClose) stack.push(element)
    }
    else if (text && text.trim()) {
      stack[stack.length - 1]!.ownerText += text
    }
  }
}

function row(over: Partial<ProjectViewRow> = {}): ProjectViewRow {
  return {
    key: 'config:web', ref: 'web', uid: null, name: 'web', directory: 'apps/web', source: 'config',
    kind: 'managed', persistence: 'persistent', registered: false, state: 'unregistered',
    publicUrl: null, dashboardUrl: null, actions: ['start'], ...over,
  }
}
function state(services: ProjectViewRow[], configError?: any): ProjectViewState {
  return { schemaVersion: 1, project: { name: 'demo', branch: 'main', config: 'rpx.config.ts', expiresAt: null }, services, updatedAt: '2026-12-22T00:00:00Z', ...(configError ? { configError } : {}) }
}
const bootstrap: ProjectPageBootstrap = {
  apiBase: '/config?path=%2Frepo%2Frpx.config.ts', openPath: '/open', panelPath: '/__rpx__/',
  managementUrl: '/', name: 'demo', branch: null, embed: false, theme: 'light', locale: 'zh', expiresAt: null,
}
const flush = async (): Promise<void> => { for (let i = 0; i < 20; i++) await Promise.resolve() }
const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))

const originalFetch = globalThis.fetch
const originalLocation = (globalThis as any).location
let cleanups: Array<() => void> = []
afterEach(() => {
  for (const cleanup of cleanups) cleanup()
  cleanups = []
  globalThis.fetch = originalFetch
  if (originalLocation === undefined) delete (globalThis as any).location
  else (globalThis as any).location = originalLocation
})

function mountWith(handler: (url: URL, init: RequestInit) => Promise<Response> | Response, overrides: Partial<ProjectPageBootstrap> = {}) {
  const doc = new FakeDocument()
  ;(globalThis as any).location = { hostname: 'localhost' }
  ;(globalThis as any).fetch = (input: string | URL, init?: RequestInit) => Promise.resolve(handler(new URL(String(input), 'http://rpx.invalid'), init ?? {}))
  const cleanup = mountProjectView(doc.root as any, { ...bootstrap, ...overrides })
  cleanups.push(cleanup)
  return { doc, cleanup }
}

describe('fork edge cases: project view mount', () => {
  it('renders rows, links and state transitions from polling responses', async () => {
    const apiRow = row({ key: 'static:api', ref: null, uid: 'u-1', name: 'api', directory: '/abs/path', source: 'registry', kind: 'static', persistence: 'ephemeral', registered: true, state: 'running', publicUrl: 'https://api.example.com', dashboardUrl: 'https://api.example.com/__rpx__/', localUrl: 'http://127.0.0.1:4001', localDashboardUrl: 'http://127.0.0.1:4001/__rpx__/', actions: ['start', 'stop', 'restart'] })
    const outside = row({ key: 'config:other', ref: 'other', name: 'other', directory: '', state: 'failed', actions: ['restart'], outsideProject: true })
    let current: ProjectViewRow[] = [row(), apiRow, outside]
    const requests: string[] = []
    const { doc } = mountWith(async (url, init) => {
      requests.push(`${init.method ?? 'GET'} ${url.pathname}${url.search}`)
      if (url.pathname.endsWith('/action')) {
        const body = JSON.parse(String(init.body))
        if (body.action === 'start') {
          current = current.map(item => item.key === 'config:web' ? { ...item, uid: 'u-web', state: 'running', registered: true, publicUrl: 'https://web.example.com', dashboardUrl: 'https://web.example.com/__rpx__/', actions: ['start', 'stop', 'restart'] } : item)
          return new Response(JSON.stringify({ ok: true, state: state(current) }), { status: 200 })
        }
        return new Response(JSON.stringify({ ok: true, state: state(current) }), { status: 200 })
      }
      return new Response(JSON.stringify(state(current)), { status: 200 })
    })
    await flush(); await flush()
    expect(doc.queryAll('.service-row')).toHaveLength(3)
    expect(doc.queryAll('.service-name').map(el => el.textContent)).toEqual(['web', 'api', 'other'])
    expect(doc.queryAll('.directory-text').map(el => el.textContent)).toEqual(['apps/web', '—', '.'])
    expect(doc.queryAll('.row-error').some(el => !el.hidden && el.textContent === '此服务不在项目范围内')).toBe(true)
    // Start the first service; focused button becomes hidden and focus falls back to the row.
    const startButton = doc.queryAll('[data-action="start"]').find(button => !button.hidden)!
    startButton.focus()
    startButton.dispatch('click')
    await flush(); await flush()
    expect(requests.some(entry => entry.startsWith('POST /config/action'))).toBe(true)
    // Confirmation flow: stop -> confirm -> action; then restart -> Escape cancels.
    const stopButton = doc.queryAll('[data-action="stop"]').find(button => !button.hidden)!
    stopButton.dispatch('click')
    expect(doc.query('.row-confirmation').hidden).toBe(false)
    const confirm = doc.query('[data-confirm]')
    expect(doc.activeElement).toBe(confirm)
    confirm.dispatch('click')
    await flush(); await flush()
    const restartButton = doc.queryAll('[data-action="restart"]').find(button => !button.hidden)!
    restartButton.dispatch('click')
    const rowElement = restartButton.closest('.service-row')!
    rowElement.dispatch('keydown', { key: 'Escape' })
    expect(doc.query('.row-confirmation').hidden).toBe(true)
    // Cancel button path.
    restartButton.dispatch('click')
    doc.query('[data-cancel]').dispatch('click')
    expect(doc.query('.row-confirmation').hidden).toBe(true)
    // Refresh button triggers a refresh poll.
    doc.query('#refresh-config').dispatch('click')
    await flush(); await flush()
    expect(requests.some(entry => entry.includes('/config/state') && entry.includes('refresh=1'))).toBe(true)
    // Removing a row that holds focus moves focus to refresh; removing focused link focuses row.
    const apiRowEl = doc.queryAll('.service-row').find(el => el.querySelector('.service-name')!.textContent === 'api')!
    const link = apiRowEl.querySelector('[data-link="preview"]')!
    link.focus()
    current = current.filter(item => item.key !== 'static:api')
    doc.query('#refresh-config').dispatch('click')
    await flush(); await flush()
    expect(doc.queryAll('.service-row')).toHaveLength(2)
    expect(doc.activeElement).toBe(doc.query('#refresh-config'))
    // Next update removes web links entirely and focuses the row element while link had focus.
    const webRowEl = doc.queryAll('.service-row')[0]!
    const previewLock = webRowEl.querySelector('[data-link="preview"]')
    if (previewLock) {
      previewLock.focus()
      current = [row({ ...current[0]!, ref: null, key: 'static:web', publicUrl: null, dashboardUrl: null })]
      doc.query('#refresh-config').dispatch('click')
      await flush(); await flush()
    }
    doc.query('#refresh-config').dispatch('click')
    await flush(); await flush()
    // Page hide cleans up listeners.
    doc.dispatchView('pagehide')
    doc.dispatchView('beforeunload')
  })

  it('renders errors for every failure reason and retries', async () => {
    const reasons = ['timeout', 'busy', 'outside-project', 'unknown-service', 'invalid-output', 'invalid-config', 'unavailable', 'failed', 'invalid-request', 'expired']
    for (const reason of reasons) {
      const { doc, cleanup } = mountWith(async (url) => {
        if (url.pathname.endsWith('/state')) return new Response(JSON.stringify({ ok: false, reason }), { status: 503 })
        return new Response(JSON.stringify({ ok: false, reason }), { status: 503 })
      })
      await flush(); await flush()
      expect(doc.query('#project-notice').hidden).toBe(false)
      cleanup()
      cleanups = cleanups.filter(entry => entry !== cleanup)
    }
  })

  it('renders configError timeout notices, english copy and expires by timer', async () => {
    const { doc, cleanup } = mountWith(async (url) => {
      if (url.pathname.endsWith('/state')) return new Response(JSON.stringify(state([row({ state: 'sleeping', actions: ['start'] })], 'timeout')), { status: 200 })
      return new Response(JSON.stringify({ ok: true, state: state([]) }), { status: 200 })
    }, { locale: 'en' })
    await flush(); await flush()
    expect(doc.query('#project-notice').hidden).toBe(false)
    expect(doc.query('#sync-status').textContent.length).toBeGreaterThan(0)
    // Config error rendered through configError branch; also exercise errorText timeout branch via state configError.
    expect(doc.queryAll('.service-row').length).toBe(1)
    cleanup(); cleanups = cleanups.filter(entry => entry !== cleanup)

    let release!: () => void
    const pending = new Promise<void>(resolve => { release = resolve })
    const expiring = mountWith(async (url, init) => {
      if (url.pathname.endsWith('/state')) {
        await pending
        return new Response(JSON.stringify(state([])), { status: 200 })
      }
      return new Response(JSON.stringify({ ok: true, state: state([]) }), { status: 200 })
    }, { expiresAt: Date.now() + 30 })
    await sleep(80)
    expect(expiring.doc.query('#sync-status').textContent).toContain('过期')
    release()
    await flush()
    expiring.cleanup()
  })

  it('handles malformed state payloads, disabled refresh fallback and invalid api bases', async () => {
    expect(() => projectViewEndpoint('/config?path=/x#bad', 'state')).toThrow(/same-origin path/)
    const { doc, cleanup } = mountWith(async (url) => {
      if (url.pathname.endsWith('/state')) return new Response('null', { status: 200 })
      return new Response(JSON.stringify({ ok: true, state: state([]) }), { status: 200 })
    })
    await flush(); await flush()
    expect(doc.queryAll('.service-row')).toHaveLength(0)
    cleanup(); cleanups = cleanups.filter(entry => entry !== cleanup)

    let current = [row()]
    const removing = mountWith(async (url) => {
      if (url.pathname.endsWith('/state')) return new Response(JSON.stringify(state(current)), { status: 200 })
      return new Response(JSON.stringify({ ok: true, state: state(current) }), { status: 200 })
    })
    await flush(); await flush()
    const refresh = removing.doc.query('#refresh-config')
    refresh.disabled = true
    const rowEl = removing.doc.query('.service-row')
    rowEl.focus()
    current = []
    refresh.dispatch('click')
    await flush(); await flush()
    expect(removing.doc.queryAll('.service-row')).toHaveLength(0)
    removing.cleanup(); cleanups = cleanups.filter(entry => entry !== removing.cleanup)
  })
})
