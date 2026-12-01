import type { ConfigResolveReport } from '../src/config-resolve'
import type { GlobalStatusDto } from '../src/dashboard-status'
import type { ProjectViewState } from '../src/project-view-types'
import { afterEach, describe, expect, it } from 'bun:test'
import { lstat, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { createProjectViewHandler } from '../src/project-view-server'

const fixtures: string[] = []
afterEach(async () => {
  for (const path of fixtures.splice(0)) {
    if (dirname(path) !== await realpath(tmpdir()) || !basename(path).startsWith('rpx-project-http-test-') || (await lstat(path)).isSymbolicLink()) throw new Error('unsafe test cleanup')
    await rm(path, { recursive: true, force: false })
  }
})
async function harness(file = 'rpx.config.ts', options: { openPath?: string; panelPath?: string } = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'rpx-project-http-test-'))); fixtures.push(root)
  const rpxDir = join(root, 'state'); await mkdir(rpxDir)
  const configPath = join(root, file); await writeFile(configPath, 'throw new Error("HTML metadata must not import this")')
  let time = Date.now(), loads = 0, runs = 0
  const config: ConfigResolveReport = { schemaVersion: 1, configPath, sites: [{ index: 0, ref: 'web', id: null, to: null, cwd: root, cwdKey: 'web', persistence: 'persistent', dependsOn: [], uid: null, registered: false }] }
  const live = { daemon: { pid: 1 }, services: [] } as unknown as GlobalStatusDto
  const handle = createProjectViewHandler({ rpxDir, now: () => time, ...options, modelDeps: {
    loadConfig: async path => { expect(path).toBe(configPath); loads++; return config }, live: async () => live,
    run: async () => { runs++; return { ok: false, reason: 'failed' } }, canonicalDirectory: async path => path,
  } })
  const endpoint = (suffix = '', extra: Record<string, string> = {}) => {
    const url = new URL('https://localhost/config'+(suffix ? '/'+suffix : ''))
    url.searchParams.set('path', configPath)
    for (const [key, value] of Object.entries(extra)) url.searchParams.set(key, value)
    return url.href
  }
  return { handle, endpoint, configPath, rpxDir, counts: () => ({ loads, runs }), advance: () => { time += 2*60*60*1000 } }
}

describe('direct config URL HTTP surface', () => {
  it('accepts config path directly without CLI/ticket/whitelist and preserves proxy routes', async () => {
    const h = await harness()
    expect(await h.handle(new Request('https://localhost/ordinary-app'))).toBeNull()
    const page = await h.handle(new Request(h.endpoint()))
    expect(page?.status).toBe(200)
    expect(await page!.text()).toContain('<table')
    expect(await lstat(join(h.rpxDir, 'project-views')).catch(() => null)).toBeNull()
    expect((await h.handle(new Request('https://localhost/config/'+'0'.repeat(64))))?.status).toBe(404)
    expect(h.counts()).toEqual({ loads: 0, runs: 0 })
  })
  it('does not require frame authorization, cookies or extra URL secrets', async () => {
    const h = await harness()
    const page = await h.handle(new Request(h.endpoint('', { embed: '1', theme: 'dark' })))
    expect(page?.headers.get('content-security-policy')).not.toContain('frame-ancestors')
    expect(page?.headers.get('referrer-policy')).toBe('no-referrer')
    expect((await h.handle(new Request('https://localhost/config/client.js')))?.headers.get('content-type')).toContain('javascript')
    expect((await h.handle(new Request('https://localhost/config/style.css')))?.headers.get('content-type')).toContain('css')
    expect(h.counts()).toEqual({ loads: 0, runs: 0 })
  })
  it('decodes config exactly once, including spaces, plus, ampersand and Chinese', async () => {
    const h = await harness('项目 + & %23.config.ts')
    const response = await h.handle(new Request(h.endpoint('state')))
    expect(response?.status).toBe(200)
    expect(h.counts().loads).toBe(1)
  })
  it('polls cached config, explicitly refreshes, uses relative paths and has no URL expiry', async () => {
    const h = await harness()
    const first = await h.handle(new Request(h.endpoint('state')))
    const body = await first!.json() as ProjectViewState
    expect(body.services[0]).toMatchObject({ ref: 'web', directory: '.', state: 'unregistered' })
    expect(body.project.expiresAt).toBeNull()
    expect(JSON.stringify(body)).not.toContain('cwd')
    await h.handle(new Request(h.endpoint('state')))
    expect(h.counts().loads).toBe(1)
    await h.handle(new Request(h.endpoint('state', { refresh: '1' })))
    expect(h.counts().loads).toBe(2)
    h.advance()
    expect((await h.handle(new Request(h.endpoint())))?.status).toBe(200)
    expect((await h.handle(new Request(h.endpoint('state'))))?.status).toBe(200)
  })
  it('validates missing/relative/duplicate configuration parameters', async () => {
    const h = await harness()
    for (const url of ['https://localhost/config', 'https://localhost/config?path=relative.ts', h.endpoint()+'&path=other.ts', h.endpoint()+'&token=abc']) expect((await h.handle(new Request(url)))?.status).toBe(400)
    expect(h.counts()).toEqual({ loads: 0, runs: 0 })
  })
  it('requires POST/header/same-origin/strict JSON and rejects unknown refs without a CLI operation', async () => {
    const h = await harness()
    const call = (body: unknown, headers: Record<string, string> = {}) => h.handle(new Request(h.endpoint('action'), { method: 'POST', headers: { 'content-type': 'application/json', 'x-rpx-action': '1', ...headers }, body: JSON.stringify(body) }))
    expect((await h.handle(new Request(h.endpoint('action'))))?.status).toBe(405)
    expect((await call({ action: 'start', ref: 'web' }, { 'x-rpx-action': '0' }))?.status).toBe(403)
    expect((await call({ action: 'start', ref: 'web' }, { origin: 'https://other.test' }))?.status).toBe(403)
    expect((await call({ action: 'start', ref: 'web', configPath: '/other.ts' }))?.status).toBe(400)
    expect((await call({ action: ['start'], ref: 'web' }))?.status).toBe(400)
    expect((await call({ action: 'start', ref: 'missing' }))?.status).toBe(404)
    expect(h.counts().runs).toBe(0)
    const result = await call({ action: 'start', ref: 'web' })
    expect(result?.status).toBe(502)
    expect(await result!.json()).toMatchObject({ ok: false, reason: 'failed', state: { schemaVersion: 1 } })
    expect(h.counts().runs).toBe(1)
  })
  it('rejects oversized bodies before any service action', async () => {
    const h = await harness()
    expect((await h.handle(new Request(h.endpoint('action'), { method: 'POST', headers: { 'content-type': 'application/json', 'x-rpx-action': '1' }, body: ' '.repeat(4097) })))?.status).toBe(413)
    expect(h.counts().runs).toBe(0)
  })
  it('bootstraps the daemon site panel path so unstarted rows keep a preview and panel entry', async () => {
    const h = await harness('rpx.config.ts', { openPath: '/open', panelPath: '/__rpx__/' })
    const html = await (await h.handle(new Request(h.endpoint())))!.text()
    const encoded = html.match(/data-bootstrap="([A-Za-z0-9+/=]+)"/)?.[1]
    expect(encoded).toBeDefined()
    const bootstrap = JSON.parse(Buffer.from(encoded!, 'base64').toString('utf8'))
    expect(bootstrap).toMatchObject({ openPath: '/open', panelPath: '/__rpx__/' })
    expect(h.counts()).toEqual({ loads: 0, runs: 0 })
  })
})
