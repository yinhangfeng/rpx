import { afterEach, describe, expect, it } from 'bun:test'
import * as fsp from 'node:fs/promises'
import * as os from 'node:os'
import { join } from 'node:path'
import type { ProjectPageBootstrap } from '../src/project-view-types'
import { assertDependencyAcyclic, dependencyStartupOrder, parseDependencyValue, resolveSelector } from '../src/dependency-selectors'
import { renderProjectViewPage } from '../src/project-view-page'
import { createProjectExecutor } from '../src/project-view-exec'
import { discoverChildHttpPorts } from '../src/socket-discovery'

const roots: string[] = []
afterEach(async () => { await Promise.all(roots.splice(0).map(root => fsp.rm(root, { recursive: true, force: true }).catch(() => {}))) })
const uid = (char: string) => char.repeat(32)

describe('fork edge cases: selectors, page links, executor imports and lsof trees', () => {
  it('rejects empty dependency values, malformed uid prefixes and uid-less records', () => {
    expect(() => parseDependencyValue('')).toThrow(/invalid dependency value/)
    expect(resolveSelector([{ uid: uid('a') }], { kind: 'uid', value: 'zzzz' })).toEqual({ kind: 'not-found' })
    expect(resolveSelector([{ uid: uid('a') }], { kind: 'uid', value: 'abc' })).toEqual({ kind: 'not-found' })
    expect(() => assertDependencyAcyclic([{ id: 'no-uid' }])).not.toThrow()
    const diamond = [
      { uid: uid('a'), dependsOn: [{ uid: uid('b') }, { uid: uid('c') }] },
      { uid: uid('b'), dependsOn: [{ uid: uid('d') }] },
      { uid: uid('c'), dependsOn: [{ uid: uid('d') }] },
      { uid: uid('d') },
    ]
    expect(dependencyStartupOrder(uid('a'), diamond)).toEqual([uid('d'), uid('b'), uid('c'), uid('a')])
  })

  it('sanitizes invalid management links in the page bootstrap', async () => {
    const bootstrap: ProjectPageBootstrap = {
      apiBase: '/config?path=%2Ftmp%2Frpx.config.ts', openPath: '/open', panelPath: '/__rpx__/',
      managementUrl: 'bad url', name: 'demo', branch: null, embed: false, theme: 'light', locale: 'zh', expiresAt: null,
    }
    for (const value of ['bad url', 'http://[']) {
      const html = await renderProjectViewPage({ ...bootstrap, managementUrl: value }).text()
      const encoded = html.match(/data-bootstrap="([A-Za-z0-9+/=]+)"/)?.[1]!
      const decoded = JSON.parse(Buffer.from(encoded, 'base64').toString('utf8')) as ProjectPageBootstrap
      expect(decoded.managementUrl).toBe('')
    }
  })

  it('imports config modules that have no default export', async () => {
    const root = await fsp.mkdtemp(join(os.tmpdir(), 'rpx-exec-nodefault-'))
    roots.push(root)
    const config = join(root, 'rpx.config.ts')
    await fsp.writeFile(config, 'export const sites = []\n')
    const exec = createProjectExecutor({ command: [process.execPath], rpxDir: root, registryDir: join(root, 'registry') })
    const report = await exec.loadConfig(config)
    expect(report.sites).toEqual([])
  })

  it('returns no ports when lsof backend finds no descendants', async () => {
    const run = async (command: string) => {
      if (command === 'ps') return '10 1\n99 1\n'
      throw new Error('lsof should not run')
    }
    expect(await discoverChildHttpPorts(10, { runCommand: run, probe: async () => true })).toEqual([])
  })
})
