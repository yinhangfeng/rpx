import type { NormalizedConfigManagedSite } from '../src/managed-site'
import { describe, expect, it } from 'bun:test'
import { spawnSync } from 'node:child_process'
import * as fsp from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as process from 'node:process'
import { expandConfigRefs } from '../src/config-batch'
import { parseDependencyValue } from '../src/dependency-selectors'

let nextIndex = 0

function site(ref: string, dependsOn: string[] = [], cwd = `/tmp/${ref}`): NormalizedConfigManagedSite {
  return {
    index: nextIndex++,
    ref,
    dependsOn,
    input: { cwd, cwdKey: ref, command: ['true'] },
  } as unknown as NormalizedConfigManagedSite
}

const identityRealpath = async (path: string) => path

describe('config: dependency selector', () => {
  it('parses path and ref, expanding ${env:VAR}', () => {
    process.env.RPX_TEST_PEER = '/work/ibn-be'
    try {
      const parsed = parseDependencyValue('ibn=config:${env:RPX_TEST_PEER}/rpx.config.ts#dev').parsed
      expect(parsed.kind).toBe('config')
      expect(parsed.value).toBe('/work/ibn-be/rpx.config.ts')
      expect(parsed.ref).toBe('dev')
    }
    finally {
      delete process.env.RPX_TEST_PEER
    }
  })

  it('rejects a missing ref separator and an unset variable', () => {
    expect(() => parseDependencyValue('config:../peer/rpx.config.ts')).toThrow(/expected config:<path>#<ref>/)
    expect(() => parseDependencyValue('config:${env:RPX_UNSET_VAR}/rpx.config.ts#dev')).toThrow(/unset environment variable/)
  })
})

describe('config ref expansion', () => {
  it('imports the peer file and rewrites the dependency to a same-batch ref', async () => {
    const loaded: string[] = []
    const expanded = await expandConfigRefs(
      [site('web', ['ibn=config:../peer/rpx.config.ts#dev'])],
      {
        configPath: '/ws/web/rpx.config.ts',
        realpath: identityRealpath,
        loadFile: async (path) => {
          loaded.push(path)
          return [site('dev', [], '/ws/peer')]
        },
      },
    )

    expect(loaded).toEqual(['/ws/peer/rpx.config.ts'])
    expect(expanded.map(item => item.ref)).toEqual(['dev', 'web'])
    expect(expanded.map(item => item.index)).toEqual([0, 1])
    expect(expanded[1]!.dependsOn).toEqual(['ibn=ref:dev'])
    expect(expanded[0]!.input.cwd).toBe('/ws/peer')
  })

  it('keeps the ref as the alias when the dependency declares none', async () => {
    const expanded = await expandConfigRefs(
      [site('web', ['config:../peer/rpx.config.ts#dev'])],
      {
        configPath: '/ws/web/rpx.config.ts',
        realpath: identityRealpath,
        loadFile: async () => [site('dev')],
      },
    )
    expect(expanded[1]!.dependsOn).toEqual(['ref:dev'])
  })

  it('leaves ordinary selectors untouched', async () => {
    const expanded = await expandConfigRefs(
      [site('web', ['api=id:shared', 'cwd:/elsewhere#worker'])],
      { configPath: '/ws/web/rpx.config.ts', realpath: identityRealpath, loadFile: async () => [] },
    )
    expect(expanded[0]!.dependsOn).toEqual(['api=id:shared', 'cwd:/elsewhere#worker'])
  })

  it('imports each file once even when two refs name it', async () => {
    let loads = 0
    const expanded = await expandConfigRefs(
      [site('web', ['a=config:../peer/rpx.config.ts#dev', 'b=config:../peer/rpx.config.ts#worker'])],
      {
        configPath: '/ws/web/rpx.config.ts',
        realpath: identityRealpath,
        loadFile: async () => {
          loads++
          return [site('dev'), site('worker')]
        },
      },
    )
    expect(loads).toBe(2)
    expect(expanded.map(item => item.ref)).toEqual(['dev', 'worker', 'web'])
  })

  it('freezes a relative cwd selector against the file that declared it', async () => {
    const expanded = await expandConfigRefs(
      [site('web', ['ibn=config:../peer/rpx.config.ts#dev'])],
      {
        configPath: '/ws/web/rpx.config.ts',
        realpath: identityRealpath,
        loadFile: async () => [site('dev', ['api=cwd:./backend#api'], '/ws/peer')],
      },
    )
    // The planner only ever sees the root file's directory, so the peer's
    // relative selector must already be absolute by the time it arrives.
    expect(expanded[0]!.dependsOn).toEqual(['api=cwd:/ws/peer/backend#api'])
    expect(expanded[1]!.dependsOn).toEqual(['ibn=ref:dev'])
  })

  it('keeps an absolute cwd selector unchanged', async () => {
    const expanded = await expandConfigRefs(
      [site('web', ['api=cwd:/elsewhere#api'])],
      { configPath: '/ws/web/rpx.config.ts', realpath: identityRealpath, loadFile: async () => [] },
    )
    expect(expanded[0]!.dependsOn).toEqual(['api=cwd:/elsewhere#api'])
  })

  it('rejects a missing ref', async () => {
    await expect(expandConfigRefs(
      [site('web', ['ibn=config:../peer/rpx.config.ts#nope'])],
      { configPath: '/ws/web/rpx.config.ts', realpath: identityRealpath, loadFile: async () => [site('dev')] },
    )).rejects.toThrow(/config ref not found/)
  })

  it('rejects an import cycle', async () => {
    await expect(expandConfigRefs(
      [site('web', ['ibn=config:../peer/rpx.config.ts#dev'])],
      {
        configPath: '/ws/web/rpx.config.ts',
        realpath: identityRealpath,
        loadFile: async path => path === '/ws/peer/rpx.config.ts'
          ? [site('dev', ['back=config:../web/rpx.config.ts#web'])]
          : [site('web', ['ibn=config:../peer/rpx.config.ts#dev'])],
      },
    )).rejects.toThrow(/config import cycle/)
  })

  it('rejects a ref declared by two files', async () => {
    await expect(expandConfigRefs(
      [site('dev'), site('web', ['ibn=config:../peer/rpx.config.ts#dev'])],
      { configPath: '/ws/web/rpx.config.ts', realpath: identityRealpath, loadFile: async () => [site('dev')] },
    )).rejects.toThrow(/declared by both/)
  })

  it('rejects nesting past the depth limit', async () => {
    await expect(expandConfigRefs(
      [site('web', ['ibn=config:../peer1/rpx.config.ts#dev'])],
      {
        configPath: '/ws/web/rpx.config.ts',
        realpath: identityRealpath,
        maxDepth: 1,
        loadFile: async path => [site('dev', [`deeper=config:../${path.includes('peer1') ? 'peer2' : 'peer3'}/rpx.config.ts#dev`])],
      },
    )).rejects.toThrow(/nested deeper than/)
  })
})

describe('register --config with a runtime --depends-on', () => {
  it('registers the imported peer and stores the dependency edge', async () => {
    const base = await fsp.mkdtemp(join(tmpdir(), 'rpx-config-import-'))
    try {
      const state = join(base, 'state')
      await fsp.mkdir(state)
      await fsp.mkdir(join(base, 'peer'))
      await fsp.mkdir(join(base, 'web'))
      await fsp.writeFile(join(base, 'peer', 'rpx.config.ts'), `export default ${JSON.stringify({
        sites: [{ ref: 'dev', cwd: '.', cwdKey: 'dev', command: ['true'] }],
      })};`)
      await fsp.writeFile(join(base, 'web', 'rpx.config.ts'), `export default ${JSON.stringify({
        sites: [{
          ref: 'web',
          cwd: '.',
          cwdKey: 'web',
          env: { VITE_IBN_BASE_API: '${ibn.url?}' },
          command: ['true'],
        }],
      })};`)

      const cli = join(import.meta.dir, '..', 'bin', 'cli.ts')
      const result = spawnSync(process.execPath, [
        cli,
        'register',
        '--config',
        join(base, 'web', 'rpx.config.ts'),
        '--ref',
        'web',
        '--depends-on',
        'ibn=config:../peer/rpx.config.ts#dev',
        '--skip-spawn',
        '--rpx-dir',
        state,
        '--registry-dir',
        join(state, 'registry.d'),
        '--json',
      ], { encoding: 'utf8', cwd: base, timeout: 20000, shell: false })

      expect(result.status).toBe(0)
      const records = await Promise.all(
        (await fsp.readdir(join(state, 'registry.d'))).map(async file =>
          JSON.parse(await fsp.readFile(join(state, 'registry.d', file), 'utf8'))),
      )
      const web = records.find(record => record.cwdKey === 'web')
      const dev = records.find(record => record.cwdKey === 'dev')
      expect(dev).toBeDefined()
      expect(web.dependsOn).toEqual([{ uid: dev.uid, alias: 'ibn' }])
      expect(web.env).toEqual({ VITE_IBN_BASE_API: '${ibn.url?}' })
    }
    finally {
      await fsp.rm(base, { recursive: true, force: true })
    }
  }, 30000)

  it('drops the edge when --force runs without --depends-on, and keeps it otherwise', async () => {
    const base = await fsp.mkdtemp(join(tmpdir(), 'rpx-config-import-'))
    try {
      const state = join(base, 'state')
      await fsp.mkdir(state)
      await fsp.mkdir(join(base, 'peer'))
      await fsp.mkdir(join(base, 'web'))
      await fsp.writeFile(join(base, 'peer', 'rpx.config.ts'), `export default ${JSON.stringify({
        sites: [{ ref: 'dev', cwd: '.', cwdKey: 'dev', command: ['true'] }],
      })};`)
      await fsp.writeFile(join(base, 'web', 'rpx.config.ts'), `export default ${JSON.stringify({
        sites: [{ ref: 'web', cwd: '.', cwdKey: 'web', env: { X: '${ibn.url?}' }, command: ['true'] }],
      })};`)
      const cli = join(import.meta.dir, '..', 'bin', 'cli.ts')
      const flags = ['--rpx-dir', state, '--registry-dir', join(state, 'registry.d'), '--json', '--skip-spawn']
      const run = (extra: string[]) => spawnSync(process.execPath, [cli, 'register', '--config', join(base, 'web', 'rpx.config.ts'), '--ref', 'web', ...extra, ...flags], { encoding: 'utf8', cwd: base, timeout: 20000, shell: false })
      const webRecord = async () => {
        const records = await Promise.all((await fsp.readdir(join(state, 'registry.d'))).map(async file =>
          JSON.parse(await fsp.readFile(join(state, 'registry.d', file), 'utf8'))))
        return records.find(record => record.cwdKey === 'web')
      }

      expect(run(['--force', '--depends-on', 'ibn=config:../peer/rpx.config.ts#dev']).status).toBe(0)
      expect((await webRecord()).dependsOn).toHaveLength(1)

      // The stored definition always equals the last explicit declaration: a
      // launcher that forgets --depends-on clears the binding.
      expect(run(['--force']).status).toBe(0)
      // An empty edge set is written as an absent field, not `[]`.
      expect((await webRecord()).dependsOn ?? []).toEqual([])
    }
    finally {
      await fsp.rm(base, { recursive: true, force: true })
    }
  }, 60000)

  it('writes nothing when the imported ref is missing', async () => {
    const base = await fsp.mkdtemp(join(tmpdir(), 'rpx-config-import-'))
    try {
      const state = join(base, 'state')
      await fsp.mkdir(state)
      await fsp.mkdir(join(base, 'peer'))
      await fsp.mkdir(join(base, 'web'))
      await fsp.writeFile(join(base, 'peer', 'rpx.config.ts'), `export default ${JSON.stringify({
        sites: [{ ref: 'dev', cwd: '.', cwdKey: 'dev', command: ['true'] }],
      })};`)
      await fsp.writeFile(join(base, 'web', 'rpx.config.ts'), `export default ${JSON.stringify({
        sites: [{ ref: 'web', cwd: '.', cwdKey: 'web', command: ['true'] }],
      })};`)
      const cli = join(import.meta.dir, '..', 'bin', 'cli.ts')
      const result = spawnSync(process.execPath, [
        cli, 'register', '--config', join(base, 'web', 'rpx.config.ts'), '--ref', 'web',
        '--depends-on', 'ibn=config:../peer/rpx.config.ts#nope', '--skip-spawn',
        '--rpx-dir', state, '--registry-dir', join(state, 'registry.d'), '--json',
      ], { encoding: 'utf8', cwd: base, timeout: 20000, shell: false })

      expect(result.status).not.toBe(0)
      expect(`${result.stdout}${result.stderr}`).toContain('config ref not found')
      // A failed preflight must not leave half a batch behind.
      expect(await fsp.readdir(join(state, 'registry.d')).catch(() => [])).toEqual([])
    }
    finally {
      await fsp.rm(base, { recursive: true, force: true })
    }
  }, 60000)

  it('requires an explicit --ref for a runtime --depends-on', async () => {
    const base = await fsp.mkdtemp(join(tmpdir(), 'rpx-config-import-'))
    try {
      const state = join(base, 'state')
      await fsp.mkdir(state)
      await fsp.writeFile(join(base, 'rpx.config.ts'), `export default ${JSON.stringify({
        sites: [{ ref: 'web', cwd: '.', cwdKey: 'web', command: ['true'] }],
      })};`)
      const cli = join(import.meta.dir, '..', 'bin', 'cli.ts')
      const result = spawnSync(process.execPath, [
        cli,
        'register',
        '--config',
        join(base, 'rpx.config.ts'),
        '--depends-on',
        'ibn=id:somewhere',
        '--skip-spawn',
        '--rpx-dir',
        state,
        '--registry-dir',
        join(state, 'registry.d'),
        '--json',
      ], { encoding: 'utf8', cwd: base, timeout: 20000, shell: false })
      expect(result.status).not.toBe(0)
      expect(`${result.stdout}${result.stderr}`).toContain('requires an explicit --ref')
    }
    finally {
      await fsp.rm(base, { recursive: true, force: true })
    }
  }, 30000)
})
