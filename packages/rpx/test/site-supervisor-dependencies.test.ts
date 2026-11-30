import type { ResolvedSite, SiteResolver } from '../src/site-resolver'
import type { SiteLauncher, SiteProcessHandle } from '../src/site-supervisor'
import type { NormalizedManagedServiceInput } from '../src/managed-site'
import type { ServiceUid } from '../src/service-identity'
import { afterEach, describe, expect, it } from 'bun:test'
import * as fsp from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { SiteSupervisor } from '../src/site-supervisor'

const API_UID = 'a'.repeat(32) as ServiceUid
const WEB_UID = 'b'.repeat(32) as ServiceUid

function fakeProc(pid: number, started: string[]): SiteProcessHandle {
  return { pid, exited: new Promise(() => {}), stop: () => { started.push(`stop:${pid}`) } }
}

function site(uid: ServiceUid, id: string, definition: Partial<NormalizedManagedServiceInput> = {}): ResolvedSite {
  const def: NormalizedManagedServiceInput = {
    id,
    cwd: `/srv/${id}`,
    command: ['bun', 'run', 'dev'],
    idleTimeoutMs: 60_000,
    listen: { protocol: 'http', address: '127.0.0.1', port: 8201, resolvedAddress: '127.0.0.1', resolvedPort: 8201 },
    ...definition,
  }
  return {
    uid,
    persistence: 'persistent',
    definition: def,
    publicEntry: { id, listen: def.listen },
    host: id,
    id,
    dir: def.cwd,
    command: def.command,
    env: { ...(def.env ?? {}) },
    routes: [{ path: '/', portEnv: 'PORT', defaultPort: 3000, readyGate: true }],
    selfRegisters: false,
    idleTimeoutMs: 60_000,
    source: 'registry',
    listen: def.listen,
  }
}

function resolverFor(sites: ResolvedSite[]): SiteResolver {
  return {
    resolve: () => null,
    resolveId: id => sites.find(site => site.id === id) ?? null,
    list: () => sites,
  }
}

describe('SiteSupervisor dependency startup', () => {
  let rpxDir: string
  const supervisors: SiteSupervisor[] = []

  afterEach(async () => {
    await Promise.all(supervisors.map(s => s.stopAll()))
    supervisors.length = 0
    if (rpxDir)
      await fsp.rm(rpxDir, { recursive: true, force: true }).catch(() => {})
  })

  async function mkdir(): Promise<string> {
    rpxDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'rpx-dep-'))
    return rpxDir
  }

  it('spawns the dependency before the dependent and renders env from the public listener', async () => {
    await mkdir()
    const started: string[] = []
    const spawnedEnvs: Record<string, Record<string, string>> = {}
    const launcher: SiteLauncher = ({ command: _command, cwd, env }) => {
      const pid = started.length + 1000
      started.push(cwd)
      spawnedEnvs[cwd] = env
      return fakeProc(pid, started)
    }

    const api = site(API_UID, 'api')
    const web = site(WEB_UID, 'web', {
      listen: { protocol: 'http', address: '127.0.0.1', port: 8200, resolvedAddress: '127.0.0.1', resolvedPort: 8200 },
      env: { API_BASE: '${api.url}' },
      dependsOn: [{ uid: API_UID, alias: 'api' }],
    })

    const sup = new SiteSupervisor({
      resolver: resolverFor([api, web]),
      rpxDir,
      launcher,
      pickPort: async preferred => preferred,
      probePort: async () => true,
      publishRuntime: async () => {},
      clearRuntimeAndRoutes: async () => {},
      bindListener: async () => {},
    })
    supervisors.push(sup)

    await sup.startByUid(WEB_UID)

    expect(started).toEqual(['/srv/api', '/srv/web'])
    expect(spawnedEnvs['/srv/web']!.API_BASE).toBe('http://localhost:8201')
  })

  it('spawns the dependent when a dependency is only ordering-related and still sleeping-failed is irrelevant', async () => {
    await mkdir()
    const started: string[] = []
    const launcher: SiteLauncher = ({ cwd }) => {
      const pid = started.length + 2000
      started.push(cwd)
      return fakeProc(pid, started)
    }
    const api = site(API_UID, 'api')
    const web = site(WEB_UID, 'web', {
      listen: { protocol: 'http', address: '127.0.0.1', port: 8200, resolvedAddress: '127.0.0.1', resolvedPort: 8200 },
      dependsOn: [{ uid: API_UID }],
    })
    const sup = new SiteSupervisor({
      resolver: resolverFor([api, web]),
      rpxDir,
      launcher,
      pickPort: async preferred => preferred,
      probePort: async () => true,
      publishRuntime: async () => {},
      clearRuntimeAndRoutes: async () => {},
      bindListener: async () => {},
    })
    supervisors.push(sup)

    await sup.startByUid(WEB_UID)
    expect(started).toEqual(['/srv/api', '/srv/web'])
  })

  it('blocks spawn when an env template references an unresolved dangling selector', async () => {
    await mkdir()
    const started: string[] = []
    const launcher: SiteLauncher = ({ cwd }) => {
      started.push(cwd)
      return fakeProc(3000, started)
    }
    const web = site(WEB_UID, 'web', {
      listen: { protocol: 'http', address: '127.0.0.1', port: 8200, resolvedAddress: '127.0.0.1', resolvedPort: 8200 },
      env: { FUTURE: '${future.url}' },
      dependsOnSelector: [{ selector: 'id:future', alias: 'future' }],
    })
    const sup = new SiteSupervisor({
      resolver: resolverFor([web]),
      rpxDir,
      launcher,
      pickPort: async preferred => preferred,
      probePort: async () => true,
      publishRuntime: async () => {},
      clearRuntimeAndRoutes: async () => {},
      bindListener: async () => {},
    })
    supervisors.push(sup)

    const snapshot = await sup.startByUid(WEB_UID)
    expect(snapshot.state).toBe('failed')
    expect(started).toEqual([])
  })
})
