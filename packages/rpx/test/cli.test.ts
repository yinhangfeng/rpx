import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { spawnSync } from 'node:child_process'
import * as fsp from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import * as process from 'node:process'
import type { PersistentServiceRecord } from '../src/service-identity'
import { createPersistentService } from '../src/registry'

const CLI = path.join(import.meta.dir, '..', 'bin', 'cli.ts')
const SKILL = path.resolve(import.meta.dir, '..', '..', '..', 'skills', 'rpx', 'SKILL.md')
let rpxDir: string
let registryDir: string

beforeEach(async () => {
  rpxDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'rpx-cli-test-'))
  registryDir = path.join(rpxDir, 'registry.d')
})
afterEach(async () => { await fsp.rm(rpxDir, { recursive: true, force: true }) })

function run(args: string[], cwd = rpxDir) {
  const separator = args.indexOf('--')
  const flags = ['--rpx-dir', rpxDir, '--registry-dir', registryDir]
  const argv = separator < 0 ? [...args, ...flags] : [...args.slice(0, separator), ...flags, ...args.slice(separator)]
  const result = spawnSync(process.execPath, [CLI, ...argv], { encoding: 'utf8', cwd, timeout: 10_000 })
  return { exitCode: result.status ?? -1, stdout: result.stdout, stderr: result.stderr }
}
function runStandalone(args: string[], cwd = rpxDir, timeout = 10_000) {
  const result = spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', cwd, timeout })
  return { exitCode: result.status ?? -1, stdout: result.stdout, stderr: result.stderr }
}
async function records(): Promise<PersistentServiceRecord[]> {
  const files = await fsp.readdir(registryDir).catch(() => [])
  return Promise.all(files.filter(file => /^[a-f0-9]{32}\.json$/.test(file)).map(async file => JSON.parse(await fsp.readFile(path.join(registryDir, file), 'utf8'))))
}
async function seed(uid: string, fields: Partial<PersistentServiceRecord> = {}) {
  return createPersistentService({ uid, kind: 'managed', persistence: 'persistent', generation: 1, createdAt: '2026-09-13T00:00:00Z', cwd: rpxDir, command: ['bun', 'dev'], listen: false, ...fields }, { dir: registryDir })
}
const command = ['--', 'bun', 'dev']

 describe('uid definition grammar', () => {
  it('rejects removed direct-proxy options before mutation', async () => {
    for (const flags of [['--unique-by'], ['--replace'], ['--on-demand'], ['--no-listen'], ['--typo']]) {
      for (const verb of ['start', 'register']) {
        const result = run([verb, ...flags, '--id', 'web', ...command])
        expect(result.exitCode).not.toBe(0)
        expect(result.stderr).toContain('Unknown option')
      }
    }
    expect(run(['start', '--from', 'localhost:5173', '--id', 'web', ...command]).exitCode).not.toBe(0)
    for (const flags of [
      ['--single-port-mode'], ['--via-daemon'],
      ['--start-command', 'bun dev'], ['--start-cwd', rpxDir], ['--start-env', '{}'],
      ['--key-path', 'key.pem'], ['--cert-path', 'cert.pem'], ['--ca-cert-path', 'ca.pem'],
      ['--hosts-cleanup'], ['--certs-cleanup'], ['--imgx'],
    ]) {
      const result = run(['start', ...flags, '--id', 'web', ...command])
      expect(result.exitCode).not.toBe(0)
      expect(result.stderr).toContain('Unknown option')
    }
    expect(await records()).toEqual([])
  })

  it('registers argv verbatim with uid filenames, explicit identity and environment', async () => {
    const result = run(['register', '--id', 'web', '--to', 'WEB.localhost', '--skip-spawn', '--env', 'A=one', '--env=B=two', '--', 'bun', 'dev', '--replace', '--cwd-key'])
    expect(result.exitCode).toBe(0)
    const [record] = await records()
    expect(record).toMatchObject({ id: 'web', to: 'web.localhost', kind: 'managed', persistence: 'persistent', generation: 1, cwd: rpxDir, command: ['bun', 'dev', '--replace', '--cwd-key'], env: { A: 'one', B: 'two' } })
    expect(record!.uid).toMatch(/^[a-f0-9]{32}$/)
    expect(result.stdout).toContain(record!.uid.slice(0, 8))
    expect(record).not.toHaveProperty('source')
  })

  it('supports bare and marked cwd keys and canonical cwd', async () => {
    await fsp.symlink(rpxDir, path.join(rpxDir, 'link'))
    for (const key of [[], ['worker']]) {
      expect(run(['register', '--cwd', path.join(rpxDir, 'link'), '--cwd-key', ...key, '--skip-spawn', ...command]).exitCode).toBe(0)
    }
    expect((await records()).map(record => record.cwdKey).sort()).toEqual([null, 'worker'])
    expect((await records()).every(record => record.cwd === rpxDir)).toBe(true)
  })

  it('persists a service-specific automatic listener start port', async () => {
    const result = run(['register', '--id', 'web', '--listen-port-start', '9000', '--skip-spawn', ...command])
    expect(result.exitCode).toBe(0)
    expect((await records())[0]).toMatchObject({ id: 'web', listenPortStart: 9000 })
  })

  it('persists an API service type and rejects an invalid value before mutation', async () => {
    const api = run(['register', '--id', 'api', '--service-type', 'api', '--skip-spawn', ...command])
    expect(api.exitCode).toBe(0)
    expect((await records()).find(record => record.id === 'api')).toMatchObject({ serviceType: 'api' })

    const invalid = run(['register', '--id', 'invalid', '--service-type', 'worker', '--skip-spawn', ...command])
    expect(invalid.exitCode).not.toBe(0)
    expect((await records()).find(record => record.id === 'invalid')).toBeUndefined()
  })

  it('rejects combining a fixed listener port with an automatic start port', async () => {
    const result = run(['register', '--id', 'web', '--listen-port', '8443', '--listen-port-start', '9000', '--skip-spawn', ...command])
    expect(result.exitCode).not.toBe(0)
    expect(result.stderr).toMatch(/listen/i)
    expect(await records()).toEqual([])
  })

  it('rejects repeated cwd keys, invalid markers, invalid ports and incompatible modes', async () => {
    for (const flags of [
      ['--cwd-key', '--cwd-key=worker'], ['--cwd-key=a', '--cwd-key=b'], ['--cwd-key='],
      ['--cwd-key', '../bad'], ['--listen-port', '70000'], ['--listen-port', '0'], ['--listen-port-start', '1023'], ['--listen-port-start', '65536'],
      ['--listen-protocol', 'ftp'], ['--to', 'web.localhost', '--listen-port', '8443'],
      ['--to', 'web.localhost', '--no-listen'], ['--upstream-port', 'bad'], ['--id', ''],
    ]) {
      const result = run(['register', '--skip-spawn', ...flags, ...command])
      expect(result.exitCode).not.toBe(0)
    }
    expect(await records()).toEqual([])
  })

  it('requires persistent identity for register and never accepts user-created uid', async () => {
    expect(run(['register', '--skip-spawn', ...command]).stderr).toContain('persistent_identity_required')
    const uid = 'a'.repeat(32)
    expect(run(['register', '--uid', uid, '--id', 'web', '--skip-spawn', ...command]).stderr).toContain('--force')
    expect(run(['register', '--force', '--uid', uid, '--id', 'web', '--skip-spawn', ...command]).stderr).toContain('uid_not_found')
    expect(await records()).toEqual([])
  })

  it('is create-only and force never falls back to a lower-priority claim', async () => {
    const initial = ['register', '--id', 'web', '--to', 'web.localhost', '--skip-spawn', ...command]
    expect(run(initial).exitCode).toBe(0)
    const [before] = await records()
    expect(run(initial).stderr).toContain('claim_conflict')
    expect(run(['register', '--force', '--id', 'new', '--to', 'web.localhost', '--skip-spawn', ...command]).stderr).toContain('claim_conflict')
    expect(await records()).toEqual([before!])
    expect(run(['register', '--force', '--uid', before!.uid.slice(0, 8), '--id', 'renamed', '--to', 'new.localhost', '--skip-spawn', ...command]).exitCode).toBe(0)
    expect(await records()).toEqual([expect.objectContaining({ uid: before!.uid, id: 'renamed', to: 'new.localhost', generation: 2 })])
  })

  it('checks positional uid agreement and supports an explicit uid rename', async () => {
    const entry = await seed('a'.repeat(32), { id: 'web' })
    expect(run(['register', entry.uid, '--uid', 'b'.repeat(32), '--force', '--id', 'new', '--skip-spawn', ...command]).exitCode).not.toBe(0)
    expect(run(['register', entry.uid, '--uid', entry.uid, '--force', '--id', 'new', '--skip-spawn', ...command]).exitCode).toBe(0)
    expect((await records())[0]).toMatchObject({ uid: entry.uid, id: 'new' })
  })

  it('updates an existing uid through force register without creating ephemeral state', async () => {
    const entry = await seed('c'.repeat(32), { id: 'old' })
    const result = run(['register', '--force', '--uid', entry.uid, '--skip-spawn', ...command])
    expect(result.exitCode).toBe(0)
    expect(result.stdout).toContain(entry.uid.slice(0, 8))
    expect(await records()).toEqual([expect.objectContaining({ uid: entry.uid, generation: 2 })])
    expect((await records())[0]!.id).toBeUndefined()
  })

  it('rejects extra positional arguments and unused definition options', () => {
    for (const args of [
      ['register', '--id', 'web', '--clean-urls', '--skip-spawn', ...command],
      ['logs', 'web', 'extra'], ['register', '--from', 'localhost:3000', '--to', 'web.localhost', '--env', 'A=B', '--skip-spawn'],
      ['register', '--uid=', '--id', 'web', '--skip-spawn', ...command],
      ['start', '--config', 'missing.ts', '--clean-urls'],
    ]) expect(run(args).exitCode).not.toBe(0)
  })

  it('supports default, fixed and same-number listeners without implicit ids', async () => {
    for (const flags of [ ['--cwd-key', 'auto'], ['--listen-port', '8443'], ['--id', 'same', '--upstream-port', '8444', '--listen-port', 'upstream'] ]) {
      expect(run(['register', '--skip-spawn', ...flags, ...command]).exitCode).toBe(0)
    }
    const entries = await records()
    expect(entries.find(entry => entry.cwdKey === 'auto')!.listen).toEqual({ protocol: 'https', address: '127.0.0.1', port: 'auto' })
    expect(entries.find(entry => entry.id === 'same')!.listen).toEqual({ protocol: 'https', address: 'auto', port: 'upstream' })
    expect(entries.filter(entry => entry.id === undefined)).toHaveLength(2)
  })

  it('creates static routes without id and converts only through force preserving uid', async () => {
    expect(run(['register', '--from', 'localhost:5173', '--to', 'legacy.localhost', '--clean-urls', '--change-origin', '--skip-spawn']).exitCode).toBe(0)
    const [entry] = await records()
    expect(entry).toMatchObject({ kind: 'static', to: 'legacy.localhost', from: 'localhost:5173', cleanUrls: true, changeOrigin: true })
    expect(entry!.id).toBeUndefined()
    expect(run(['register', '--to', 'legacy.localhost', '--skip-spawn', ...command]).exitCode).not.toBe(0)
    expect(run(['register', '--force', '--to', 'legacy.localhost', '--skip-spawn', ...command]).exitCode).toBe(0)
    expect((await records())[0]).toMatchObject({ uid: entry!.uid, kind: 'managed', generation: 2 })
  })

  it('declares dependencies resolved to uid edges and stores permitted dangling selectors', async () => {
    const api = await seed('a'.repeat(32), { id: 'api', listen: { protocol: 'http', address: '127.0.0.1', port: 8201, resolvedAddress: '127.0.0.1', resolvedPort: 8201 } })

    const result = run(['register', '--id', 'web', '--listen-port', '8200', '--skip-spawn',
      '--depends-on', `apiName=${api.uid}`,
      '--depends-on', 'future=id:future-service',
      '--depends-on', 'h=host:future.localhost',
      ...command])
    expect(result.exitCode).toBe(0)

    const [web] = (await records()).filter(entry => entry.id === 'web')
    expect(web).toMatchObject({
      dependsOn: [{ uid: api.uid, alias: 'apiName' }],
      dependsOnSelector: [
        { selector: 'id:future-service', alias: 'future' },
        { selector: 'host:future.localhost', alias: 'h' },
      ],
    })
  })

  it('hard-fails unresolved uid and port dependency selectors before mutation', async () => {
    expect(run(['register', '--id', 'web', '--listen-port', '8200', '--skip-spawn',
      '--depends-on', 'f'.repeat(32), ...command]).exitCode).not.toBe(0)
    expect(run(['register', '--id', 'web', '--listen-port', '8200', '--skip-spawn',
      '--depends-on', 'p=port:9999', ...command]).exitCode).not.toBe(0)
    expect(await records()).toEqual([])
  })
})

describe('config parameter collection', () => {
  it('processes the full config and rejects config item filtering', async () => {
    const configPath = path.join(rpxDir, 'rpx.config.ts')
    await fsp.writeFile(configPath, `export default { sites: [{ id: 'web', dir: '.', cwdKey: 'worker', command: ['bun', 'dev'] }, { id: 'other', dir: '.', command: ['bun', 'dev'] }] }`)
    expect(run(['register', '--config', configPath, '--id', 'web', '--skip-spawn']).exitCode).not.toBe(0)
    expect(run(['register', '--config', configPath, '--skip-spawn']).exitCode).toBe(0)
    expect((await records()).map(record => record.id).sort()).toEqual(['other', 'web'])
    expect(run(['register', '--config', configPath, '--skip-spawn', ...command]).stderr).toContain('mutually exclusive')
    expect(run(['start', '--config', configPath, '--skip-spawn']).exitCode).not.toBe(0)
  })

  it('describes config as a complete batch in command help', () => {
    const help = runStandalone(['register', '--help'])
    expect(help.exitCode).toBe(0)
    expect(help.stdout).toContain('Read all managed service parameters from a config batch')
    expect(help.stdout).not.toContain('--id filters items')
  })

  it('rejects every config write before mutation when ref preflight fails', async () => {
    const configPath = path.join(rpxDir, 'batch.config.ts')
    await fsp.writeFile(configPath, `export default { sites: [{ ref: 'api', id: 'first', dir: '.', command: ['bun', 'dev'] }, { ref: 'api', id: 'last', dir: '.', command: ['bun', 'dev'] }] }`)
    const result = run(['register', '--config', configPath, '--skip-spawn'])
    expect(result.exitCode).not.toBe(0)
    expect(await records()).toEqual([])
  })

  it('does not write a daemon control request for register config skip-spawn', async () => {
    await fsp.mkdir(rpxDir, { recursive: true })
    await fsp.writeFile(path.join(rpxDir, 'daemon.state.json'), JSON.stringify({
      instanceId: 'existing-daemon', pid: process.pid, onDemand: true, createdAt: '2026-09-18T00:00:00.000Z',
    }))
    const configPath = path.join(rpxDir, 'offline.config.ts')
    await fsp.writeFile(configPath, `export default { sites: [{ id: 'offline', dir: '.', command: ['bun', 'dev'] }] }`)

    const result = run(['register', '--config', configPath, '--skip-spawn'])
    expect(result.exitCode, result.stderr).toBe(0)
    await expect(fsp.access(path.join(rpxDir, 'control.d'))).rejects.toThrow()
  })

  it('keeps create-only config conflicts atomic and force retains the matched uid', async () => {
    const current = await seed('d'.repeat(32), { id: 'web' })
    const configPath = path.join(rpxDir, 'force.config.ts')
    await fsp.writeFile(configPath, `export default { sites: [{ id: 'web', dir: '.', command: ['bun', 'run', 'dev'] }] }`)

    expect(run(['register', '--config', configPath, '--skip-spawn']).exitCode).not.toBe(0)
    expect((await records()).find(record => record.uid === current.uid)).toMatchObject({ command: ['bun', 'dev'], generation: 1 })
    expect(run(['register', '--force', '--config', configPath, '--skip-spawn']).exitCode).toBe(0)
    expect((await records()).find(record => record.uid === current.uid)).toMatchObject({ command: ['bun', 'run', 'dev'], generation: 2 })
  })

  it('uses a hostname label when a persistent config site has no ref or id', async () => {
    const configPath = path.join(rpxDir, 'hostname-label.config.ts')
    await fsp.writeFile(configPath, `export default { sites: [{ to: 'named.localhost', dir: '.', command: ['bun', 'dev'] }] }`)

    const result = run(['register', '--config', configPath, '--skip-spawn'])
    expect(result.exitCode, result.stderr).toBe(0)
    expect(result.stdout).toContain('(named.localhost)')
    expect(result.stdout).not.toContain('(undefined)')
  })

  it('rejects legacy config before any registry mutation', async () => {
    const configPath = path.join(rpxDir, 'legacy.config.ts')
    await fsp.writeFile(configPath, `export default { onDemand: { sites: [{ id: 'web', dir: '.', command: ['bun', 'dev'] }] } }`)

    const result = run(['register', '--config', configPath, '--skip-spawn'])

    expect(result.exitCode).not.toBe(0)
    expect(result.stderr).toContain('move onDemand.sites to top-level sites')
    expect(await records()).toEqual([])
  })
})

describe('definition command json output', () => {
  it('emits a single JSON record for register --json', () => {
    const result = run(['register', '--id', 'web', '--to', 'web.localhost', '--skip-spawn', '--json', ...command])
    expect(result.exitCode, result.stderr).toBe(0)
    const row = JSON.parse(result.stdout)
    expect(row).toMatchObject({ ok: true, verb: 'register', action: 'registered', id: 'web', publicUrl: null, skipSpawn: true })
    expect(row.uid).toMatch(/^[a-f0-9]{32}$/)
    expect(row).not.toHaveProperty('url')
  })

  it('emits a JSON array for register --config --json', async () => {
    const configPath = path.join(rpxDir, 'json.config.ts')
    await fsp.writeFile(configPath, `export default { sites: [{ id: 'web', dir: '.', command: ['bun', 'dev'] }, { id: 'other', dir: '.', command: ['bun', 'dev'] }] }`)
    const result = run(['register', '--config', configPath, '--skip-spawn', '--json'])
    expect(result.exitCode, result.stderr).toBe(0)
    const rows = JSON.parse(result.stdout)
    expect(rows).toBeArrayOfSize(2)
    expect(rows.map((row: { id: string }) => row.id).sort()).toEqual(['other', 'web'])
    expect(rows.every((row: { ok: boolean, verb: string }) => row.ok && row.verb === 'register')).toBe(true)
    expect(rows.every((row: { publicUrl: string | null }) => row.publicUrl === null)).toBe(true)
    expect(rows.every((row: Record<string, unknown>) => !Object.hasOwn(row, 'url'))).toBe(true)
  })

  it('emits an error JSON record with nonzero exit on failure', () => {
    const result = run(['register', '--skip-spawn', '--json', ...command])
    expect(result.exitCode).toBe(1)
    const row = JSON.parse(result.stdout)
    expect(row).toMatchObject({ ok: false, verb: 'register', publicUrl: null, code: 'persistent_identity_required' })
    expect(row).not.toHaveProperty('url')
  })

  it('emits publicUrl on lifecycle selector errors', () => {
    const result = run(['restart', 'missing', '--json'])
    expect(result.exitCode).toBe(1)
    const row = JSON.parse(result.stdout)
    expect(row).toMatchObject({ ok: false, verb: 'restart', publicUrl: null })
    expect(row).not.toHaveProperty('url')
  })
})

describe('offline selectors and normalized output', () => {
  const a = 'abcd1234a00000000000000000000001'
  const b = 'abcd1234b00000000000000000000001'
  it('uses uid logs and resolves hostname, hex id, cwd and cwd marker', async () => {
    await seed(a, { id: 'beef', to: 'web.localhost', listen: undefined, cwdKey: 'worker' })
    await fsp.mkdir(path.join(rpxDir, 'sites'))
    await fsp.writeFile(path.join(rpxDir, 'sites', `${a}.log`), 'first\nsecond\n')
    await fsp.writeFile(path.join(rpxDir, 'sites', 'beef.log'), 'WRONG')
    for (const flags of [[a], [a.slice(0, 8)], ['--id', 'beef'], ['WEB.localhost'], ['--cwd', '.'], ['--cwd-key', 'worker'], ['worker'], ['--to', 'web.localhost']]) {
      const result = run(['logs', ...flags])
      expect(result.exitCode).toBe(0)
      expect(result.stdout).toBe('first\nsecond\n')
    }
    expect(run(['logs', 'beef']).exitCode).toBe(0)
    expect(run(['logs', '--cwd-key', 'missing']).exitCode).not.toBe(0)
    expect(run(['logs', a, '--lines', '1']).stdout).toBe('second\n')
  })

  it('follows existing log lines and later appends', async () => {
    const logPath = path.join(rpxDir, 'sites', `${a}.log`)
    await seed(a, { id: 'web' })
    await fsp.mkdir(path.dirname(logPath), { recursive: true })
    await fsp.writeFile(logPath, Array.from({ length: 20 }, (_, index) => `line-${index + 1}`).join('\n') + '\n')
    const child = Bun.spawn([process.execPath, CLI, 'logs', 'web', '-f', '--rpx-dir', rpxDir, '--registry-dir', registryDir], {
      stdout: 'pipe',
      stderr: 'ignore',
    })
    await new Promise(resolve => setTimeout(resolve, 300))
    await fsp.appendFile(logPath, 'appended\n')
    let output = ''
    const reader = child.stdout!.getReader()
    const decoder = new TextDecoder()
    const deadline = Date.now() + 1000
    while (Date.now() < deadline) {
      const chunk = await Promise.race([
        reader.read(),
        new Promise<{ done: false; value: Uint8Array } | { done: true; value?: undefined }>((_, reject) => setTimeout(() => reject(new Error('timeout')), 200)),
      ]).catch(() => null)
      if (!chunk || chunk.done) break
      output += decoder.decode(chunk.value, { stream: true })
      if (output.includes('appended')) break
    }
    child.kill('SIGTERM')
    await child.exited.catch(() => {})
    expect(output).toContain('line-6')
    expect(output).toContain('line-20\nappended\n')
    expect(output).not.toContain('line-5')
  }, 5000)

  it('follows a recreated log file', async () => {
    const logPath = path.join(rpxDir, 'sites', `${a}.log`)
    await seed(a, { id: 'web' })
    await fsp.mkdir(path.dirname(logPath), { recursive: true })
    await fsp.writeFile(logPath, 'old\n')
    const child = Bun.spawn([process.execPath, CLI, 'logs', 'web', '--follow', '--lines', '1', '--rpx-dir', rpxDir, '--registry-dir', registryDir], {
      stdout: 'pipe',
      stderr: 'ignore',
    })
    await new Promise(resolve => setTimeout(resolve, 100))
    await fsp.rm(logPath, { force: true })
    await fsp.writeFile(logPath, 'new\n')
    let output = ''
    const reader = child.stdout!.getReader()
    const decoder = new TextDecoder()
    const deadline = Date.now() + 1000
    while (Date.now() < deadline) {
      const chunk = await Promise.race([
        reader.read(),
        new Promise<{ done: false; value: Uint8Array } | { done: true; value?: undefined }>((_, reject) => setTimeout(() => reject(new Error('timeout')), 200)),
      ]).catch(() => null)
      if (!chunk || chunk.done) break
      output += decoder.decode(chunk.value, { stream: true })
      if (output.includes('new')) break
    }
    child.kill('SIGTERM')
    await child.exited.catch(() => {})
    expect(output).toContain('new\n')
  }, 5000)

  it('reports deterministic candidates for prefix, cwd and shared listener ambiguity', async () => {
    await seed(b, { id: 'beta', listen: { protocol: 'http', address: '127.0.0.2', port: 8443, resolvedAddress: '127.0.0.2', resolvedPort: 8443 } })
    await seed(a, { id: 'alpha', listen: { protocol: 'http', address: '127.0.0.1', port: 8443, resolvedAddress: '127.0.0.1', resolvedPort: 8443 } })
    for (const flags of [['abcd'], ['--cwd', '.'], ['--listen-port', '8443'], ['8443']]) {
      const result = run(['logs', ...flags])
      expect(result.exitCode).not.toBe(0)
      expect(result.stderr).toContain('multiple services match')
      expect(result.stderr).toContain('abcd1234a')
      expect(result.stderr.indexOf('abcd1234a')).toBeLessThan(result.stderr.indexOf('abcd1234b'))
    }
    const conflict = run(['logs', '--uid', b, '--id', 'alpha'])
    expect(conflict.stderr).toContain('conflict')
    expect(conflict.stderr.indexOf('abcd1234a')).toBeLessThan(conflict.stderr.indexOf('abcd1234b'))
  })

  it('renders full JSON schema without secrets or fabricated offline runtime', async () => {
    await seed(a, { id: 'web', to: 'web.localhost', listen: undefined, pid: process.pid, from: '127.0.0.1:8001', env: { TOKEN: 'secret' } })
    const result = run(['sites', '--json'])
    expect(result.exitCode).toBe(0)
    expect(result.stderr).toContain('runtime unavailable')
    expect(JSON.parse(result.stdout)).toEqual([{
      uid: a, id: 'web', cwdKey: null, kind: 'managed', persistence: 'persistent', state: null,
      cwd: rpxDir, to: 'web.localhost', listen: null, upstream: null, publicUrl: null, localUrl: null, pid: null,
      idleTimeoutMs: null, activeConnections: null, dependsOn: null, dependsOnSelector: null,
      // Reported only for templated keys; a literal value is never echoed.
      envResolved: null,
    }])
    expect(result.stdout).not.toContain('secret')
    expect(JSON.parse(run(['sites', '--running', '--json']).stdout)).toEqual([])
    expect(run(['sites']).stdout).toContain(a.slice(0, 8))
    expect(run(['sites']).stdout).not.toContain(a)
    expect(run(['sites', '--long']).stdout).toContain(a)
  })

  it('projects dependency targets and unbound env keys, including a pending edge', async () => {
    const missingUid = 'e'.repeat(32)
    // A target removed out of band leaves the uid edge behind: the registry's
    // deletion guard and create-time validation both prevent reaching this state
    // through the CLI, so the record is written directly.
    await fsp.mkdir(registryDir, { recursive: true })
    await fsp.writeFile(path.join(registryDir, `${a}.json`), JSON.stringify({
      uid: a,
      id: 'web',
      kind: 'managed',
      persistence: 'persistent',
      generation: 1,
      createdAt: '2026-09-13T00:00:00Z',
      cwd: rpxDir,
      command: ['bun', 'dev'],
      listen: false,
      dependsOn: [{ uid: missingUid, alias: 'ibn' }],
      env: { VITE_IBN_BASE_API: '${ibn.url?}', VITE_OTN_BASE_API: '${otn.url}' },
    }))

    const [row] = JSON.parse(run(['sites', '--json']).stdout)
    expect(row.dependsOn).toEqual([{ alias: 'ibn', uid: missingUid, state: 'pending', cwd: null, cwdKey: null }])
    // `otn` has no edge at all, so it is the alias a caller still has to bind.
    expect(row.envResolved).toEqual({ injected: {}, empty: ['VITE_OTN_BASE_API'], unset: ['VITE_IBN_BASE_API'], unboundAliases: ['otn'] })

    const text = run(['sites']).stdout
    expect(text).toContain(`deps=ibn\u2192${missingUid.slice(0, 8)}(pending)`)
    expect(text).toContain('unbound=VITE_IBN_BASE_API,VITE_OTN_BASE_API')
  })

  it('shows a single service selected by uid, id, hostname, port or cwd', async () => {
    await seed(a, { id: 'alpha', to: 'alpha.localhost', listen: undefined })
    await seed(b, { id: 'beta', listen: { protocol: 'https', address: '127.0.0.1', port: 8443, resolvedAddress: '127.0.0.1', resolvedPort: 8443 } })
    for (const flags of [[a], [a.slice(0, 9)], ['--id', 'alpha'], ['alpha.localhost'], ['--to', 'alpha.localhost'], ['--uid', a]]) {
      const single = JSON.parse(run(['sites', ...flags, '--json']).stdout)
      expect(Array.isArray(single)).toBe(false)
      expect(single.uid).toBe(a)
    }
    expect(JSON.parse(run(['sites', 'beta', '--json']).stdout).uid).toBe(b)
    expect(JSON.parse(run(['sites', '8443', '--json']).stdout).uid).toBe(b)
    const text = run(['sites', '--id', 'alpha'])
    expect(text.exitCode).toBe(0)
    expect(text.stdout).toContain('id=alpha')
    expect(text.stdout).not.toContain('id=beta')
    expect(run(['sites', '--long', '--id', 'alpha']).stdout).toContain(a)
  })

  it('lists every service when no selector is given and rejects unknown, ambiguous or --running selectors', async () => {
    await seed(a, { id: 'alpha' })
    await seed(b, { id: 'beta' })
    const listed = JSON.parse(run(['sites', '--json'], os.tmpdir()).stdout)
    expect(listed.map((row: { uid: string }) => row.uid).sort()).toEqual([a, b])
    expect(run(['sites', 'missing']).exitCode).not.toBe(0)
    const ambiguous = run(['sites', 'abcd1234'])
    expect(ambiguous.exitCode).not.toBe(0)
    expect(ambiguous.stderr).toContain('multiple services match')
    expect(run(['sites', '--id', 'alpha', '--running']).exitCode).not.toBe(0)
  })

  it('does not advertise stale listener allocation in offline JSON', async () => {
    await seed(a, { listen: { protocol: 'http', address: '127.0.0.1', port: 'auto', resolvedAddress: '127.0.0.1', resolvedPort: 8443 } })
    const [row] = JSON.parse(run(['sites', '--json']).stdout)
    expect(row.listen).toEqual({ protocol: 'http', address: '127.0.0.1', port: 'auto' })
    expect(row.publicUrl).toBeNull()
  })

  it('unregisters by uid offline and returns nonzero on missing targets', async () => {
    await seed(a, { id: 'web' })
    expect(run(['unregister', '--id', 'web']).exitCode).toBe(0)
    expect(await records()).toEqual([])
    for (const verb of ['start', 'stop', 'restart', 'logs', 'unregister']) {
      expect(run([verb, 'missing']).exitCode).not.toBe(0)
    }
  })

  it('does not claim offline stop or restart success and rejects definition flags on restart', async () => {
    await seed(a, { id: 'web' })
    expect(run(['stop', 'web']).exitCode).not.toBe(0)
    expect(run(['restart', 'web']).exitCode).not.toBe(0)
    expect(run(['restart', 'web', '--force']).stderr).toContain('Unknown option')
    expect(run(['restart', 'web', ...command]).exitCode).not.toBe(0)
    expect(run(['logs', 'web', '--lines', 'bad']).exitCode).not.toBe(0)
  })
})

describe('unrelated daemon and gateway commands', () => {
  it('rejects removed daemon config and roots flags before startup', () => {
    for (const args of [
      ['daemon:start', '--config', 'rpx.config.ts', '--rpx-dir', rpxDir],
      ['daemon:start', '--roots', '~/work', '--rpx-dir', rpxDir],
    ]) {
      const result = runStandalone(args)
      expect(result.exitCode).not.toBe(0)
      expect(result.stderr).toContain('Unknown option')
      expect(result.stderr).not.toContain('Failed to start rpx daemon')
    }
  })

  it('keeps daemon status stale-pid, pid-file, and registered-host summaries', async () => {
    await seed('d'.repeat(32), { id: 'web', to: 'web.localhost', from: '127.0.0.1:5173' })
    await fsp.writeFile(path.join(rpxDir, 'daemon.pid'), '999999\n')

    const stale = runStandalone(['daemon:status', '--rpx-dir', rpxDir, '--registry-dir', registryDir])
    expect(stale.exitCode).toBe(0)
    expect(stale.stdout).toContain('rpx daemon: not running')
    expect(stale.stdout).toContain('stale pid file at ' + path.join(rpxDir, 'daemon.pid') + ' → pid 999999')
    expect(stale.stdout).toContain('registry: ' + registryDir)
    expect(stale.stdout).toContain('registered hosts (1):')
    expect(stale.stdout).toContain('https://web.localhost  →  127.0.0.1:5173  (id=web)')

    await fsp.writeFile(path.join(rpxDir, 'daemon.pid'), String(process.pid) + '\n')
    const running = runStandalone(['daemon:status', '--rpx-dir', rpxDir, '--registry-dir', registryDir])
    expect(running.exitCode).toBe(0)
    expect(running.stdout).toContain('rpx daemon: running (pid=' + process.pid + ')')
    expect(running.stdout).toContain('pid file: ' + path.join(rpxDir, 'daemon.pid'))
  })

  it('keeps daemon stop stale-pid behavior and numeric parsing errors', async () => {
    await fsp.writeFile(path.join(rpxDir, 'daemon.pid'), '999999\n')
    const stopped = runStandalone(['daemon:stop', '--rpx-dir', rpxDir])
    expect(stopped.exitCode).toBe(0)
    expect(stopped.stdout).toContain('rpx daemon pid=999999 was already gone (cleaned stale lock)')
    await expect(fsp.access(path.join(rpxDir, 'daemon.pid'))).rejects.toThrow()

    const invalid = runStandalone(['daemon:start', '--http-port', 'not-a-port', '--rpx-dir', rpxDir])
    expect(invalid.exitCode).not.toBe(0)
    expect(invalid.stderr).toContain('Failed to start rpx daemon: invalid port: "not-a-port"')
  })

  it('keeps gateway errors prefixed', () => {
    const gateway = runStandalone(['gateway', '--http-port', 'not-a-port'])
    expect(gateway.exitCode).not.toBe(0)
    expect(gateway.stderr).toContain('Failed to start rpx gateway: invalid port: "not-a-port"')
  })

  it('does not register legacy watch commands', () => {
    for (const args of [
      ['watch:start', 'docs'],
      ['watch:stop', 'docs'],
      ['watch:stopall'],
    ]) {
      const result = runStandalone(args)
      expect(result.exitCode).not.toBe(0)
      expect(result.stdout + result.stderr).toMatch(/not found|unknown/i)
    }
  })

  it('rejects malformed and out-of-range gateway port tokens before starting', () => {
    for (const port of ['443junk', '1.5', '', '-1', '65536']) {
      const gateway = runStandalone(['gateway', '--no-https', port === '-1' ? `--http-port=${port}` : '--http-port', ...(port === '-1' ? [] : [port])], rpxDir, 500)
      expect(gateway.exitCode).not.toBe(0)
      expect(gateway.stderr).toContain(`Failed to start rpx gateway: invalid port: ${JSON.stringify(port)}`)
    }
  })

  it('continues to allow gateway port zero for ephemeral binding', () => {
    const gateway = runStandalone(['gateway', '--no-https', '--http-port', '0'], rpxDir, 500)
    expect(gateway.exitCode).toBe(0)
  })

  it('rejects malformed and privileged daemon listener start ports', () => {
    for (const port of ['900junk', '1.5', '', '1023', '0', '65536']) {
      const daemon = runStandalone(['daemon:start', '--listen-port-start', port, '--rpx-dir', rpxDir], rpxDir, 500)
      expect(daemon.exitCode).not.toBe(0)
      expect(daemon.stderr).toContain('invalid listen port start')
    }
  })

  it('rejects malformed daemon port tokens and non-positive worker counts before starting', () => {
    for (const port of ['443junk', '1.5', '', '-1', '65536']) {
      const daemon = runStandalone(['daemon:start', port === '-1' ? `--https-port=${port}` : '--https-port', ...(port === '-1' ? [] : [port]), '--rpx-dir', rpxDir], rpxDir, 500)
      expect(daemon.exitCode).not.toBe(0)
      expect(daemon.stderr).toContain(`Failed to start rpx daemon: invalid port: ${JSON.stringify(port)}`)
    }
    for (const workers of ['443junk', '1.5', '', '0', '-1']) {
      const daemon = runStandalone(['daemon:start', workers === '-1' ? `--workers=${workers}` : '--workers', ...(workers === '-1' ? [] : [workers]), '--rpx-dir', rpxDir], rpxDir, 500)
      expect(daemon.exitCode).not.toBe(0)
      expect(daemon.stderr).toContain(`Failed to start rpx daemon: invalid workers: ${JSON.stringify(workers)}`)
    }
  })
})

describe('rpx ps command', () => {
  it('appears in help and reports an offline daemon', () => {
    const help = runStandalone(['--help'])
    expect(`${help.stdout}\n${help.stderr}`).toContain('ps [selector]')

    const result = run(['ps'])
    expect(result.exitCode).not.toBe(0)
    expect(result.stderr).toContain('daemon is not running')
  })
})

describe('rpx skill command', () => {
  it('prints the canonical skill exactly and appears in help', async () => {
    const expected = await fsp.readFile(SKILL, 'utf8')
    const result = runStandalone(['skill'], rpxDir)

    expect(result.exitCode).toBe(0)
    expect(result.stderr).toBe('')
    expect(result.stdout).toBe(expected)
    expect(expected).toContain('顶层 `sites`')
    expect(expected).not.toContain('watch:start')

    const help = runStandalone(['--help'], rpxDir)
    expect(help.exitCode).toBe(0)
    expect(`${help.stdout}\n${help.stderr}`).toContain('Print instructions for AI coding agents to use rpx')
  })

  it('rejects positional arguments', () => {
    const result = runStandalone(['skill', 'extra'], rpxDir)

    expect(result.exitCode).not.toBe(0)
    expect(result.stdout).toBe('')
    expect(result.stderr).toContain('skill does not accept arguments')
  })

  it('embeds the skill in bundled and standalone CLIs', async () => {
    const expected = await fsp.readFile(SKILL, 'utf8')
    const outdir = path.join(rpxDir, 'bundle')
    const build = await Bun.build({
      entrypoints: [CLI],
      outdir,
      format: 'esm',
      target: 'node',
      minify: true,
      external: ['@zig-utils/anti-virus'],
      define: {
        'process.env.NODE_ENV': '"production"',
      },
      banner: '#!/usr/bin/env bun',
    })

    expect(build.success).toBe(true)
    const bundled = spawnSync(process.execPath, [path.join(outdir, 'cli.js'), 'skill'], {
      encoding: 'utf8',
      cwd: rpxDir,
      timeout: 10_000,
    })
    expect(bundled.status).toBe(0)
    expect(bundled.stderr).toBe('')
    expect(bundled.stdout).toBe(expected)

    const binary = path.join(rpxDir, 'rpx')
    const compile = spawnSync(process.execPath, ['build', '--production', CLI, '--compile', '--external', '@zig-utils/anti-virus', '--outfile', binary], {
      encoding: 'utf8',
      timeout: 30_000,
    })
    expect(compile.status).toBe(0)
    const standalone = spawnSync(binary, ['skill'], { encoding: 'utf8', cwd: rpxDir, timeout: 10_000 })
    expect(standalone.status).toBe(0)
    expect(standalone.stderr).toBe('')
    expect(standalone.stdout).toBe(expected)
  })
})

describe('Linux user daemon documentation', () => {
  it('documents Linux user-service lifecycle and direct-mode exceptions', async () => {
    const docs = await Promise.all([
      'packages/rpx/README.md',
      'README.md',
      'docs/usage.md',
      'docs/features/on-demand-sites.md',
      'skills/rpx/SKILL.md',
    ].map(file => fsp.readFile(path.resolve(import.meta.dir, '..', '..', '..', file), 'utf8')))

    for (const doc of docs) {
      expect(doc).toContain('rpx-daemon.service')
      expect(doc).toContain('systemctl --user status rpx-daemon.service')
      expect(doc).toContain('--foreground')
    }
  })
})

describe('rpx dashboard command', () => {
  it('fails with guidance when the daemon has not published a console', () => {
    const result = run(['dashboard'])
    expect(result.exitCode).not.toBe(0)
    expect(result.stderr).toContain('not available')
  })

  it('prints console URL, site panel links and a QR block from dashboard.json', async () => {
    await seed('d'.repeat(32), { id: 'dash', to: 'dash.localhost' })
    await fsp.writeFile(path.join(rpxDir, 'dashboard.json'), JSON.stringify({
      sitePath: '/__rpx__',
      management: { urls: ['https://192.168.1.20:7777', 'https://127.0.0.1:7777'] },
    }))
    const result = run(['dashboard'])
    expect(result.exitCode).toBe(0)
    expect(result.stdout).toContain('https://192.168.1.20:7777')
    expect(result.stdout).toContain('https://dash.localhost/__rpx__/')
    expect(result.stdout).toContain('/ca.crt')
  })

  it('emits machine-readable JSON with --json and no QR glyphs', async () => {
    await seed('e'.repeat(32), { id: 'api', to: 'api.localhost' })
    await fsp.writeFile(path.join(rpxDir, 'dashboard.json'), JSON.stringify({
      sitePath: '/__rpx__',
      management: { urls: ['https://127.0.0.1:7777'] },
    }))
    const result = run(['dashboard', '--json'])
    expect(result.exitCode).toBe(0)
    const parsed = JSON.parse(result.stdout)
    expect(parsed.management.urls).toEqual(['https://127.0.0.1:7777'])
    expect(parsed.sites).toEqual([{ uid: 'e'.repeat(32), id: 'api', host: 'api.localhost', url: 'https://api.localhost/__rpx__/' }])
    expect(result.stdout).not.toContain('▄')
  })
})
