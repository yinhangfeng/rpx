import type { ProjectPageBootstrap, ProjectViewRow, ProjectViewState } from '../src/project-view-types'
import { describe, expect, it } from 'bun:test'
import { DEFAULT_PANEL_PATH, createProjectViewSession, projectEntryConfig, projectOpenLink, projectRowIdentity, projectRowLinks, projectViewEndpoint, safeProjectLink } from '../src/project-view-client'
import { projectViewClientResponse, projectViewStyleResponse, renderProjectViewPage } from '../src/project-view-page'
// @ts-expect-error Bun text import for template security assertions.
import template from '../src/project-view.stx' with { type: 'text' }
// @ts-expect-error Bun text import for controller source assertions.
import controllerSource from '../src/project-view-client.ts' with { type: 'text' }

const bootstrap: ProjectPageBootstrap = {
  apiBase: '/config?path=%2Ftmp%2Fexample%2Frpx.config.ts', openPath: '/open', panelPath: '/__rpx__/', managementUrl: 'https://127.0.0.1:7778/',
  name: 'example', branch: 'feature/project', embed: false, theme: 'light', locale: 'zh', expiresAt: Date.now() + 60000,
}
function service(overrides: Partial<ProjectViewRow> = {}): ProjectViewRow {
  return {
    key: 'config:web', ref: 'web', uid: null, name: 'web', directory: 'apps/web', source: 'config',
    kind: 'managed', persistence: 'persistent', registered: false, state: 'unregistered',
    publicUrl: null, dashboardUrl: null, actions: ['start'], ...overrides,
  }
}
function state(services: ProjectViewRow[] = [service()]): ProjectViewState {
  return { schemaVersion: 1, project: { name: 'example', branch: null, config: 'rpx.config.ts', expiresAt: bootstrap.expiresAt }, services, updatedAt: '2026-11-25T10:00:00Z' }
}
function decodeBootstrap(html: string): ProjectPageBootstrap {
  const encoded = html.match(/data-bootstrap="([A-Za-z0-9+/=]+)"/)?.[1]
  expect(encoded).toBeDefined()
  return JSON.parse(Buffer.from(encoded!, 'base64').toString('utf8'))
}
async function flush(): Promise<void> {
  for (let index = 0; index < 15; index++) await Promise.resolve()
}
function harness(request: typeof fetch, overrides: Partial<ProjectPageBootstrap> = {}) {
  let nextId = 1
  let clock = 0
  const timers = new Map<number, { callback: () => void; delay: number }>()
  const emissions: string[] = []
  const session = createProjectViewSession({ ...bootstrap, expiresAt: 60000, ...overrides }, {
    fetch: request, now: () => clock,
    setTimer(callback, delay) { const id = nextId++; timers.set(id, { callback, delay }); return id as unknown as ReturnType<typeof setTimeout> },
    clearTimer(id) { timers.delete(id as unknown as number) },
    onChange(snapshot) { emissions.push(JSON.stringify({ busy: snapshot.busy, confirmation: snapshot.confirmation, state: snapshot.state })) },
  })
  return { session, timers, emissions, advance(milliseconds: number) { clock += milliseconds }, tick(delay: number) {
    const entry = [...timers.entries()].find(([, timer]) => timer.delay === delay)
    expect(entry).toBeDefined()
    clock += delay
    timers.delete(entry![0]); entry![1].callback()
  } }
}
function mockFetch(handler: (url: string, init: RequestInit) => Promise<Response> | Response): typeof fetch {
  return ((url: string | URL | Request, init?: RequestInit) => Promise.resolve(handler(String(url), init ?? {}))) as typeof fetch
}
function isActionUrl(value: string): boolean {
  return new URL(value, 'http://rpx.invalid').pathname.endsWith('/action')
}
function deferredRequest(signal: AbortSignal): { promise: Promise<Response>; resolve: (response: Response) => void } {
  let resolve!: (response: Response) => void
  const promise = new Promise<Response>((accept, reject) => {
    resolve = accept
    signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true })
  })
  return { promise, resolve }
}

describe('project view STX page and embedded assets', () => {
  it('renders a real four-column semantic table and same-origin standalone assets', async () => {
    const response = renderProjectViewPage(bootstrap)
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(response.headers.get('referrer-policy')).toBe('no-referrer')
    expect(response.headers.get('content-security-policy')).toContain("script-src 'self'")
    const html = await response.text()
    expect(html).toContain('<h1>RPX 服务</h1>')
    expect(html).toContain('<table id="services-table"')
    expect((html.match(/scope="col"/g) ?? []).length).toBe(4)
    expect(html).toContain('<thead>')
    expect(html).toContain('<tbody id="services-body">')
    expect(html).toContain('相对目录')
    expect(html).toContain(`src="/config/client.js"`)
    expect(html).toContain(`href="/config/style.css"`)
    expect(html).toContain('rel="noopener noreferrer" referrerpolicy="no-referrer"')
    expect(html).not.toContain('@if')
    expect(html).not.toContain('{!!')
    expect(decodeBootstrap(html)).toEqual(bootstrap)
  })

  it('base64-encodes bootstrap and prevents HTML/JS injection and STX repeated evaluation', async () => {
    const attack = '</script><img src=x onerror=alert(1)>{{ 6 * 7 }} @if (true)owned@endif " & 🌍'
    const html = await renderProjectViewPage({ ...bootstrap, name: attack, branch: attack,
      managementUrl: 'javascript:alert(1)', env: { SECRET: 'private-marker' }, command: ['secret-command'], cwd: '/private/absolute' } as ProjectPageBootstrap).text()
    expect(html).not.toContain('<img src=x')
    expect(html).not.toContain('onerror=alert(1)>')
    expect(html).not.toContain('>42<')
    expect(html).not.toContain('@if (true)owned')
    expect(html).not.toContain('javascript:')
    expect(html).not.toContain('private-marker')
    expect(html).not.toContain('secret-command')
    expect(html).not.toContain('/private/absolute')
    expect(html).toContain('&lt;/script&gt;&lt;img')
    expect(html).toContain('&#123;&#123; 6 * 7 &#125;&#125;')
    const decoded = decodeBootstrap(html)
    expect(decoded.name).toBe(attack)
    expect(decoded.branch).toBe(attack)
    expect(Object.keys(decoded).sort()).toEqual(['apiBase', 'branch', 'embed', 'expiresAt', 'locale', 'managementUrl', 'name', 'openPath', 'panelPath', 'theme'])
    // No inline script payload has raw or evaluated project data.
    expect(html.match(/<script[^>]*>[\s\S]*?<\/script>/g)).toEqual([`<script type="module" src="/config/client.js"></script>`])
  })

  it('escapes malicious path attributes and refuses cross-origin API sources', async () => {
    const malicious = '/project/"onload="alert(1)<svg>{{8*8}}'
    const html = await renderProjectViewPage({ ...bootstrap, apiBase: malicious }).text()
    expect(html).not.toContain('src="/project/"onload=')
    expect(html).not.toContain('<svg>{{8*8}}')
    expect(html).not.toContain('>64<')
    expect(decodeURIComponent(new URL(decodeBootstrap(html).apiBase, 'http://rpx.invalid').pathname)).toBe(malicious)
    for (const apiBase of ['https://evil.test/api', '//evil.test/api', '/api\\evil', '/api#evil', '/api?path=/private#evil', '/api?path=raw space', '/api?path=raw\nnewline'])
      expect(() => renderProjectViewPage({ ...bootstrap, apiBase })).toThrow('same-origin path')
  })

  it('preserves encoded direct-URL configuration/root values and uses static same-origin assets', async () => {
    const root = '/tmp/根 root+branch/amp&hash#'
    const configs = [
      '/tmp/project space/rpx.config.ts',
      '/tmp/中文+literal-plus/amp&hash#/rpx.config.ts',
      '/tmp/</script>{{6*7}} @if(true)owned@endif/rpx.config.ts',
    ]
    for (const config of configs) {
      const apiBase = `/config?path=${encodeURIComponent(config)}&root=${encodeURIComponent(root)}`
      const html = await renderProjectViewPage({ ...bootstrap, apiBase, expiresAt: null, embed: true }).text()
      const decoded = decodeBootstrap(html)
      const context = new URL(decoded.apiBase, 'http://rpx.invalid')
      expect(context.pathname).toBe('/config')
      expect(context.searchParams.get('path')).toBe(config)
      expect(context.searchParams.get('root')).toBe(root)
      expect(decoded.expiresAt).toBeNull()
      expect(html).toContain(`src="/config/client.js"`)
      expect(html).toContain(`href="/config/style.css"`)
      expect(html).not.toContain('<script>{{6*7}}')
      expect(html).not.toContain('>42<')
      for (const [endpoint, refresh] of [['state', false], ['state', true], ['action', false]] as const) {
        const request = new URL(projectViewEndpoint(decoded.apiBase, endpoint, refresh), 'http://rpx.invalid')
        expect(request.pathname).toBe(`/config/${endpoint}`)
        expect(request.searchParams.get('path')).toBe(config)
        expect(request.searchParams.get('root')).toBe(root)
        expect(request.searchParams.getAll('refresh')).toEqual(refresh ? ['1'] : [])
      }
    }
    // A trailing slash in the query value must not be trimmed as a pathname slash.
    const rawQuery = '/config?path=/tmp/project/'
    expect(decodeBootstrap(await renderProjectViewPage({ ...bootstrap, apiBase: rawQuery, expiresAt: null }).text()).apiBase).toBe(rawQuery)
  })

  it('merges refresh exactly once and never carries it into cheap polling or action URLs', () => {
    const config = '/tmp/space +中文&branch#/rpx.config.ts'
    const apiBase = `/config?path=${encodeURIComponent(config)}&root=%2Ftmp&refresh=old&refresh=older`
    for (const [endpoint, refresh] of [['state', false], ['state', true], ['action', false]] as const) {
      const request = new URL(projectViewEndpoint(apiBase, endpoint, refresh), 'http://rpx.invalid')
      expect(request.pathname).toBe(`/config/${endpoint}`)
      expect(request.searchParams.get('path')).toBe(config)
      expect(request.searchParams.get('root')).toBe('/tmp')
      expect(request.searchParams.getAll('refresh')).toEqual(refresh ? ['1'] : [])
    }
  })

  it('keeps project context/table/refresh in embed mode without navigation or modal close', async () => {
    const html = await renderProjectViewPage({ ...bootstrap, embed: true, theme: 'dark', locale: 'en' }).text()
    expect(html).toContain('lang="en" data-theme="dark"')
    expect(html).toContain('data-embed="1"')
    expect(html).not.toContain('<h1>')
    expect(html).not.toContain('management-link')
    expect(html).not.toContain('data-close')
    expect(html).toContain('id="project-name"')
    expect(html).toContain('id="project-branch"')
    expect(html).toContain('id="refresh-config"')
    expect(html).toContain('Relative directory')
    expect(decodeBootstrap(html).embed).toBe(true)
    const system = await renderProjectViewPage({ ...bootstrap, theme: 'system' }).text()
    expect(system).toContain('data-theme="system"')
    const defaults = await renderProjectViewPage({ ...bootstrap, theme: undefined, locale: undefined } as unknown as ProjectPageBootstrap).text()
    expect(defaults).toContain('lang="zh" data-theme="light"')
  })

  it('transforms the standalone TypeScript module into browser JavaScript, with no runtime imports', async () => {
    const response = projectViewClientResponse()
    const js = await response.text()
    expect(response.headers.get('content-type')).toContain('text/javascript')
    expect(js).not.toMatch(/^import\s/m)
    expect(js).not.toContain('interface ProjectViewSnapshot')
    expect(js).not.toContain('as ProjectPageBootstrap')
    expect(js).toContain('new AbortController')
    expect(js).toContain('x-rpx-action')
    expect(js).toContain('no-referrer')
    expect(js).not.toContain('window.confirm')
    expect(js).not.toContain('postMessage')
    // Parser accepts the response as JS, not typed TS.
    expect(() => new Bun.Transpiler({ loader: 'js', target: 'browser' }).scan(js)).not.toThrow()
    expect(await projectViewClientResponse().text()).toBe(js)
    expect(template).not.toMatch(/(?:document|window)\./)
    expect(controllerSource).toContain('setText(query(\'.service-name\'), row.name)')
    expect(controllerSource).toContain("setText(query('.directory-text'), directory)")
    expect(controllerSource).not.toMatch(/innerHTML\s*=\s*(?:row|bootstrap|result|state)\b/)
  })

  it('includes generated Crosswind utilities, bounded list scrolling and mobile/dark/focus rules', async () => {
    const response = projectViewStyleResponse()
    const css = await response.text()
    expect(response.headers.get('content-type')).toContain('text/css')
    expect(css).toContain('@cwcss/crosswind 0.2.6')
    expect(css).toContain('.flex { display: flex; }')
    expect(css).toContain('height: 100dvh')
    expect(css).toContain('overflow-y: auto')
    expect(css).toContain('position: sticky; top: 0')
    expect(css).toContain('.directory-column, .directory-cell { display: none; }')
    expect(css).toContain('.mobile-directory { display: block; }')
    expect(css).toContain('prefers-color-scheme: dark')
    expect(css).toContain(':focus-visible')
    expect(css).toContain('prefers-reduced-motion')
    expect(css).not.toContain('@import')
  })

  it('bundles STX public lightweight entries and text assets without full framework/native modules', async () => {
    const build = await Bun.build({ entrypoints: [new URL('../src/project-view-page.ts', import.meta.url).pathname], target: 'bun' })
    expect(build.success).toBe(true)
    const js = await build.outputs[0].text()
    expect(js).toContain('data-bootstrap')
    expect(js).toContain('Request timed out')
    expect(js).not.toContain('@stacksjs/desktop')
    expect(js).not.toContain('node_modules/@stacksjs/stx/dist/index')
    // STX's expression module includes dormant image-filter definitions; test our
    // page boundary, not unrelated library functions that are never invoked here.
    expect(js.slice(js.lastIndexOf('// packages/rpx/src/project-view-page.ts'))).not.toContain('Bun.file(')
    expect(js.slice(js.lastIndexOf('// packages/rpx/src/project-view-page.ts'))).not.toContain('Bun.build(')
  })
})

describe('serial project view state/action controller', () => {
  it('polls only cheap state, refreshes configuration explicitly, and cancels all timers on close', async () => {
    const paths: string[] = []
    const h = harness(mockFetch(url => { paths.push(url); return Response.json(state()) }))
    h.session.start()
    await flush()
    expect(paths).toEqual(['/config/state?path=%2Ftmp%2Fexample%2Frpx.config.ts'])
    expect(h.session.snapshot.loading).toBe(false)
    h.tick(2000)
    await flush()
    expect(paths[1]).toBe('/config/state?path=%2Ftmp%2Fexample%2Frpx.config.ts')
    await h.session.refresh()
    expect(paths[2]).toBe('/config/state?path=%2Ftmp%2Fexample%2Frpx.config.ts&refresh=1')
    expect(h.session.snapshot.refreshing).toBe(false)
    h.session.stop()
    expect(h.timers.size).toBe(0)
  })

  it('cancels a poll before an action and applies returned uid/links while preserving config ref/name', async () => {
    const registered = service({ uid: 'a'.repeat(32), registered: true, state: 'running', publicUrl: 'https://web.localhost/', dashboardUrl: 'https://web.localhost/__rpx__/', actions: ['stop', 'restart'] })
    let pending: ReturnType<typeof deferredRequest> | undefined
    let pollSignal: AbortSignal | undefined
    const actions: { url: string; init: RequestInit }[] = []
    let polls = 0
    const h = harness(mockFetch((url, init) => {
      if (isActionUrl(url)) { actions.push({ url, init }); return Response.json({ ok: true, uid: registered.uid, state: state([registered]) }) }
      if (polls++ === 0) return Response.json(state())
      pollSignal = init.signal as AbortSignal
      pending = deferredRequest(pollSignal)
      return pending.promise
    }))
    h.session.start(); await flush()
    h.tick(2000); await flush()
    expect(pending).toBeDefined()
    await h.session.act(service(), 'start')
    expect(pollSignal!.aborted).toBe(true)
    expect(actions).toHaveLength(1)
    expect(actions[0].init.headers).toEqual({ 'content-type': 'application/json', 'x-rpx-action': '1' })
    expect(JSON.parse(actions[0].init.body as string)).toEqual({ action: 'start', ref: 'web' })
    expect(h.emissions.some(value => value.includes('"action":"start"'))).toBe(true)
    expect(h.session.snapshot.state?.services[0]).toEqual(registered)
    expect(projectRowIdentity(registered)).toBe(projectRowIdentity(service()))
    expect(h.session.snapshot.busy).toBeNull()
    h.session.confirm(registered, 'restart')
    await h.session.act(service({ actions: ['restart'] }), 'restart')
    expect(JSON.parse(actions[1].init.body as string)).toEqual({ action: 'restart', uid: registered.uid })
    h.session.stop()
  })

  it('requires inline confirmation for stop/restart and preserves it across polling', async () => {
    const row = service({ state: 'running', uid: 'uid', actions: ['stop', 'restart'] })
    const paths: string[] = []
    const h = harness(mockFetch(url => { paths.push(url); return Response.json(isActionUrl(url) ? { ok: true, state: state([row]) } : state([row])) }))
    h.session.start(); await flush()
    await h.session.act(row, 'stop')
    expect(paths).toHaveLength(1)
    h.session.confirm(row, 'stop')
    h.tick(2000); await flush()
    expect(h.session.snapshot.confirmation).toEqual({ key: 'ref:web', action: 'stop' })
    h.session.cancelConfirmation()
    await h.session.act(row, 'stop')
    expect(paths.filter(path => isActionUrl(path))).toHaveLength(0)
    h.session.confirm(row, 'restart')
    await h.session.act(row, 'restart')
    expect(paths.filter(path => isActionUrl(path))).toHaveLength(1)
    h.session.stop()
  })

  it('retains row-local failed/timeout errors across polls without pretending the service stopped', async () => {
    const row = service({ state: 'unknown', uid: 'uid', actions: ['stop'] })
    let actionSignal: AbortSignal | undefined
    const h = harness(mockFetch((url, init) => {
      if (!isActionUrl(url)) return Response.json(state([row]))
      actionSignal = init.signal as AbortSignal
      return deferredRequest(actionSignal).promise
    }))
    h.session.start(); await flush()
    h.session.confirm(row, 'stop')
    const action = h.session.act(row, 'stop')
    expect(h.session.snapshot.busy).toEqual({ key: 'ref:web', action: 'stop' })
    h.tick(35000)
    await action
    expect(actionSignal!.aborted).toBe(true)
    expect(h.session.snapshot.errors.get('ref:web')).toBe('timeout')
    expect(h.session.snapshot.state?.services[0].state).toBe('unknown')
    h.tick(2000); await flush()
    expect(h.session.snapshot.errors.get('ref:web')).toBe('timeout')
    h.session.stop()
  })

  it('uses updated state even on a failed action, and never overlaps a second action', async () => {
    const row = service({ uid: 'uid', state: 'running', actions: ['stop', 'restart'] })
    let pending: ReturnType<typeof deferredRequest> | undefined
    let actionCount = 0
    const h = harness(mockFetch((url, init) => {
      if (!isActionUrl(url)) return Response.json(state([row]))
      actionCount++
      pending = deferredRequest(init.signal as AbortSignal)
      return pending.promise
    }))
    h.session.start(); await flush()
    h.session.confirm(row, 'stop')
    const action = h.session.act(row, 'stop')
    h.session.confirm(row, 'restart')
    await h.session.act(row, 'restart')
    await h.session.refresh()
    expect(actionCount).toBe(1)
    pending!.resolve(Response.json({ ok: false, reason: 'failed', state: state([service({ ...row, state: 'failed' })]) }, { status: 500 }))
    await action
    expect(h.session.snapshot.state?.services[0].state).toBe('failed')
    expect(h.session.snapshot.errors.get('ref:web')).toBe('failed')
    h.session.stop()
  })

  it('handles empty/config error/invalid output and expiry without leaking requests', async () => {
    let count = 0
    const h = harness(mockFetch(() => {
      count++
      if (count === 1) return Response.json({ ...state([]), configError: 'invalid-config' })
      if (count === 2) return Response.json({ services: 'invalid' })
      return Response.json({ ok: false, reason: 'expired' }, { status: 410 })
    }))
    h.session.start(); await flush()
    expect(h.session.snapshot.state?.services).toEqual([])
    expect(h.session.snapshot.notice).toBe('invalid-config')
    h.tick(2000); await flush()
    expect(h.session.snapshot.notice).toBe('invalid-output')
    expect(h.session.snapshot.state?.services).toEqual([])
    h.tick(2000); await flush()
    expect(h.session.snapshot.expired).toBe(true)
    expect(h.session.snapshot.notice).toBe('expired')
    expect(h.timers.size).toBe(0)
    await h.session.refresh()
    expect(count).toBe(3)
    h.session.stop()
  })

  it('aborts a pending request on close and ignores any subsequent result', async () => {
    let signal: AbortSignal | undefined
    const h = harness(mockFetch((url, init) => { signal = init.signal as AbortSignal; return deferredRequest(signal).promise }))
    h.session.start()
    expect(signal?.aborted).toBe(false)
    h.session.stop(); await flush()
    expect(signal?.aborted).toBe(true)
    expect(h.timers.size).toBe(0)
    expect(h.session.snapshot.state).toBeNull()
  })

  it('keeps a permanent direct URL alive beyond one hour with the same config on state/refresh/action', async () => {
    const config = '/tmp/项目 space+literal/amp&hash#/rpx.config.ts'
    const root = '/tmp/根 root+literal&hash#'
    const apiBase = `/config?path=${encodeURIComponent(config)}&root=${encodeURIComponent(root)}`
    const requests: { url: string; init: RequestInit }[] = []
    const registered = service({ uid: 'new-uid', registered: true, state: 'running', actions: ['stop', 'restart'] })
    const permanentState = (rows: ProjectViewRow[]) => ({ ...state(rows), project: { ...state().project, expiresAt: null } })
    const h = harness(mockFetch((url, init) => {
      requests.push({ url, init })
      return Response.json(isActionUrl(url) ? { ok: true, state: permanentState([registered]) } : permanentState([service()]))
    }), { apiBase, expiresAt: null })
    h.session.start(); await flush()
    expect(h.session.snapshot.expired).toBe(false)
    expect([...h.timers.values()].map(timer => timer.delay)).toEqual([2000])
    h.advance(60 * 60 * 1000 + 1000)
    h.tick(2000); await flush()
    await h.session.refresh()
    await h.session.act(service(), 'start')
    expect(requests).toHaveLength(4)
    for (const [index, request] of requests.entries()) {
      const url = new URL(request.url, 'http://rpx.invalid')
      expect(url.pathname).toBe(index === 3 ? '/config/action' : '/config/state')
      expect(url.searchParams.get('path')).toBe(config)
      expect(url.searchParams.get('root')).toBe(root)
      expect(url.searchParams.getAll('refresh')).toEqual(index === 2 ? ['1'] : [])
    }
    expect(requests[3].init.method).toBe('POST')
    expect(requests[3].init.headers).toEqual({ 'content-type': 'application/json', 'x-rpx-action': '1' })
    expect(JSON.parse(requests[3].init.body as string)).toEqual({ action: 'start', ref: 'web' })
    expect(h.session.snapshot.state?.services[0].uid).toBe('new-uid')
    expect(h.session.snapshot.expired).toBe(false)
    expect(h.session.snapshot.notice).toBeNull()
    expect([...h.timers.values()].map(timer => timer.delay)).toEqual([2000])
    h.session.stop()
    expect(h.timers.size).toBe(0)
  })

  it('never labels a permanent URL expired even if an unavailable endpoint returns an old 410', async () => {
    let calls = 0
    const h = harness(mockFetch(() => {
      calls++
      return calls === 1 ? Response.json({ ok: false, reason: 'expired' }, { status: 410 }) : Response.json(state())
    }), { expiresAt: null })
    h.session.start(); await flush()
    expect(h.session.snapshot.expired).toBe(false)
    expect(h.session.snapshot.notice).toBe('unavailable')
    expect([...h.timers.values()].map(timer => timer.delay)).toEqual([2000])
    h.tick(2000); await flush()
    expect(calls).toBe(2)
    expect(h.session.snapshot.notice).toBeNull()
    expect(h.session.snapshot.expired).toBe(false)
    h.session.stop()
  })

  it('clears a no-longer-available confirmation, handles HTTP state failures, and expires locally', async () => {
    const row = service({ uid: 'uid', state: 'running', actions: ['stop'] })
    let calls = 0
    const h = harness(mockFetch(() => {
      calls++
      if (calls === 1) return Response.json(state([row]))
      if (calls === 2) return Response.json(state([service({ ...row, actions: [] })]))
      return Response.json({ ok: false, reason: 'timeout' }, { status: 504 })
    }))
    h.session.start(); await flush()
    h.session.confirm(row, 'stop')
    h.tick(2000); await flush()
    expect(h.session.snapshot.confirmation).toBeNull()
    h.tick(2000); await flush()
    expect(h.session.snapshot.notice).toBe('timeout')
    // Local expiry checks wall-clock time, not just one long timer firing early.
    h.tick(60000)
    expect(h.session.snapshot.expired).toBe(true)
    expect(h.timers.size).toBe(0)
    await h.session.act(row, 'stop')
    expect(calls).toBe(3)
    h.session.stop()
  })

  it('rejects duplicate identities/malformed rows without erasing the last trustworthy state', async () => {
    let calls = 0
    const h = harness(mockFetch(() => {
      calls++
      if (calls === 1) return Response.json(state())
      if (calls === 2) return Response.json(state([service(), service()]))
      return Response.json({ ...state(), services: [null] })
    }))
    h.session.start(); await flush()
    h.tick(2000); await flush()
    expect(h.session.snapshot.notice).toBe('invalid-output')
    expect(h.session.snapshot.state?.services).toHaveLength(1)
    h.tick(2000); await flush()
    expect(h.session.snapshot.notice).toBe('invalid-output')
    expect(h.session.snapshot.state?.services[0].state).toBe('unregistered')
    h.session.stop()
  })

  it('keeps hostile refs/names/relative paths inert and only accepts real HTTP(S) links', () => {
    const attack = '</td><script>alert(1)</script>{{7*7}}'
    const row = service({ key: attack, ref: attack, name: attack, directory: attack })
    expect(projectRowIdentity(row)).toBe(`ref:${attack}`)
    expect(safeProjectLink('https://demo.localhost/path')).toBe('https://demo.localhost/path')
    for (const value of ['javascript:alert(1)', 'data:text/html,x', '//evil.test/', 'https://user:secret@evil.test/', 'https://evil.test/\n'])
      expect(safeProjectLink(value)).toBeNull()
    expect(safeProjectLink(null)).toBeNull()
  })
})

describe('project open link', () => {
  it('builds a same-origin link from the config path and the site ref', () => {
    expect(projectOpenLink('/open', '/tmp/rpx.config.ts', 'web')).toBe('/open?path=%2Ftmp%2Frpx.config.ts&ref=web')
    expect(projectOpenLink('/go', '/tmp/rpx.config.ts', 'web')).toBe('/go?path=%2Ftmp%2Frpx.config.ts&ref=web')
  })

  it('refuses an entry path that is not same-origin and refs that would rewrite the query', () => {
    for (const openPath of ['//evil.test/open', 'https://evil.test/open', 'open', '/open?x=1', '/open#x', '/op en'])
      expect(projectOpenLink(openPath, '/tmp/rpx.config.ts', 'web')).toBeNull()
    for (const ref of ['', 'web#x', 'web?x', 'we b', 'web\\x'])
      expect(projectOpenLink('/open', '/tmp/rpx.config.ts', ref)).toBeNull()
    // 其余字符由 URLSearchParams 编码，不会改写入口自己的查询。
    expect(projectOpenLink('/open', '/tmp/rpx.config.ts', 'web&ref=other')).toBe('/open?path=%2Ftmp%2Frpx.config.ts&ref=web%26ref%3Dother')
    expect(projectOpenLink('/open', 'relative/rpx.config.ts', 'web')).toBeNull()
    expect(projectOpenLink('/open', '//tmp/rpx.config.ts', 'web')).toBeNull()
  })

  it('bootstraps the entry path for every row, defaulting to /open and ignoring hostile values', async () => {
    expect(decodeBootstrap(await renderProjectViewPage(bootstrap).text()).openPath).toBe('/open')
    expect(decodeBootstrap(await renderProjectViewPage({ ...bootstrap, openPath: '/go' }).text()).openPath).toBe('/go')
    for (const openPath of ['//evil.test/open', 'https://evil.test/open', 'open', '/op en'])
      expect(decodeBootstrap(await renderProjectViewPage({ ...bootstrap, openPath }).text()).openPath).toBe('/open')
  })
})

describe('project row links', () => {
  const project = { config: '/tmp/example/rpx.config.ts' }

  it('gives unregistered rows the same-origin entry so preview and panel exist before start', () => {
    const links = projectRowLinks(service(), project, '/open', DEFAULT_PANEL_PATH)
    const entry = '/open?path=%2Ftmp%2Fexample%2Frpx.config.ts&ref=web'
    expect(links.preview).toBe(entry)
    expect(links.panel).toBe(`${entry}&target=%2F__rpx__%2F`)
    expect(links.open).toBe(entry)
  })

  it('prefers the live daemon addresses once the service is running', () => {
    const row = service({ state: 'running', actions: ['stop'], publicUrl: 'https://10.0.0.1:8214/', dashboardUrl: 'https://10.0.0.1:8214/__rpx__/' })
    const links = projectRowLinks(row, project, '/open', '/panel/')
    expect(links.preview).toBe('https://10.0.0.1:8214/')
    expect(links.panel).toBe('https://10.0.0.1:8214/__rpx__/')
    expect(links.open).toBe('/open?path=%2Ftmp%2Fexample%2Frpx.config.ts&ref=web')
  })

  it('invents nothing without a config ref, project state or a same-origin entry', () => {
    const empty = { preview: null, panel: null, open: null }
    expect(projectRowLinks(service({ ref: null }), project, '/open')).toEqual(empty)
    expect(projectRowLinks(service(), null, '/open')).toEqual(empty)
    expect(projectRowLinks(service({ publicUrl: 'javascript:alert(1)', dashboardUrl: 'data:text/html,x' }), project, '//evil.test/open')).toEqual(empty)
  })

  it('rejects a panel target that could leave the site', () => {
    for (const panelPath of ['//evil.test/', 'https://evil.test/', 'panel', '/panel\n'])
      expect(projectRowLinks(service(), project, '/open', panelPath).panel).toBeNull()
    // 空格这类普通字符不构成跳转风险，交给 URL 编码。
    expect(projectRowLinks(service(), project, '/open', '/pa nel').panel).toBe('/open?path=%2Ftmp%2Fexample%2Frpx.config.ts&ref=web&target=%2Fpa+nel')
    expect(projectRowLinks(service(), project, '/open').panel).toBe('/open?path=%2Ftmp%2Fexample%2Frpx.config.ts&ref=web&target=%2F__rpx__%2F')
  })

  it('only appends the target parameter when one is given', () => {
    expect(projectOpenLink('/open', '/tmp/rpx.config.ts', 'web')).toBe('/open?path=%2Ftmp%2Frpx.config.ts&ref=web')
    expect(projectOpenLink('/open', '/tmp/rpx.config.ts', 'web', '/__rpx__/')).toBe('/open?path=%2Ftmp%2Frpx.config.ts&ref=web&target=%2F__rpx__%2F')
    expect(projectOpenLink('/open', '/tmp/rpx.config.ts', 'web', '//evil.test/')).toBeNull()
  })

  it('bootstraps the site panel path, defaulting to the dashboard site path', async () => {
    expect(decodeBootstrap(await renderProjectViewPage(bootstrap).text()).panelPath).toBe('/__rpx__/')
    expect(decodeBootstrap(await renderProjectViewPage({ ...bootstrap, panelPath: '/panel/' }).text()).panelPath).toBe('/panel/')
    for (const panelPath of ['//evil.test/', 'https://evil.test/', 'panel', '/pa nel'])
      expect(decodeBootstrap(await renderProjectViewPage({ ...bootstrap, panelPath }).text()).panelPath).toBe('/__rpx__/')
  })

  it('reads the absolute config path from apiBase, not the relative one in state', () => {
    // state.project.config 是相对路径（'rpx.config.ts'），拼不出 /open 需要的绝对路径。
    expect(projectEntryConfig('/config?path=%2Ftmp%2Fexample%2Frpx.config.ts')).toBe('/tmp/example/rpx.config.ts')
    expect(projectEntryConfig('/config?path=%2Ftmp%2Fex%C3%A9cute%2Frpx.config.ts&root=%2Ftmp')).toBe('/tmp/exécute/rpx.config.ts')
    for (const apiBase of ['/config', '/config?path=rpx.config.ts', '/config?path=%2F%2Fevil.test', '//evil.test/config?path=%2Ftmp%2Fx.ts', '/config?path=%2Ftmp%2Fa%5Cb.ts'])
      expect(projectEntryConfig(apiBase)).toBeNull()
  })
})
