import type { PersistentServiceRecord, ServiceClaim } from '../src/service-identity'
import { afterEach, beforeEach, describe, expect, expectTypeOf, it, spyOn } from 'bun:test'
import * as fsp from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import * as process from 'node:process'
import {
  createPersistentService,
  gcStaleEntries,
  isManagedEntry,
  isPidAlive,
  isRoutableEntry,
  isValidId,
  readAll,
  readEntry,
  removePersistentService,
  removeEntry,
  replaceWithLegacyEntry,
  replaceWithManagedEntry,
  replacePersistentService,
  restoreRegistryEntry,
  removeManagedEntry,
  updatePersistentRuntime,
  updateManagedRuntime,
  upsertManagedEntry,
  withRegistryTransaction,
  watchRegistry,
  writeEntry,
} from '../src/registry'
import type { RegistryEntry } from '../src/registry'

let tmpDir: string
let registryDir: string

function persistentRecord(uid: string, overrides: Partial<PersistentServiceRecord> = {}): PersistentServiceRecord {
  return {
    uid,
    kind: 'managed',
    persistence: 'persistent',
    cwd: tmpDir,
    command: ['bun', 'run', 'dev'],
    generation: 1,
    createdAt: '2026-09-13T00:00:00.000Z',
    ...overrides,
  }
}

function entry(id: string, overrides: Partial<RegistryEntry> = {}): RegistryEntry {
  return {
    id,
    from: 'localhost:5173',
    to: `${id}.localhost`,
    pid: process.pid,
    cwd: process.cwd(),
    createdAt: new Date().toISOString(),
    ...overrides,
  }
}

function managedEntry(id: string, overrides: Partial<RegistryEntry> = {}): RegistryEntry {
  return {
    id,
    command: ['bun', 'run', 'dev'],
    cwd: process.cwd(),
    generation: 1,
    createdAt: new Date().toISOString(),
    ...overrides,
  }
}

function registryFile(uid: string): string {
  return path.join(registryDir, `${uid}.json`)
}

async function modeOf(target: string): Promise<number> {
  return (await fsp.stat(target)).mode & 0o777
}

async function readRegistryFilenames(): Promise<string[]> {
  return (await fsp.readdir(registryDir)).sort()
}

beforeEach(async () => {
  tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'rpx-registry-test-'))
  registryDir = path.join(tmpDir, 'registry.d')
})

afterEach(async () => {
  await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {})
})

describe('persistent registry transactions', () => {
  for (const owner of [String(process.pid), '', 'invalid']) {
    it(`bounds acquisition without stealing an unknown or live owner (${owner})`, async () => {
      const lock = path.join(registryDir, '.registry.lock')
      await fsp.mkdir(lock, { recursive: true })
      if (owner) await fsp.writeFile(path.join(lock, 'owner.pid'), owner)
      const operation = withRegistryTransaction({ dir: registryDir, lockTimeoutMs: 30 } as never, async () => 'acquired')
      const outcome = await Promise.race([operation.catch(error => error.message), Bun.sleep(100).then(() => 'hung')])
      await fsp.rm(lock, { recursive: true, force: true })
      await operation.catch(() => {})
      expect(outcome).toContain('timed out')
      expect(outcome).toContain(owner === String(process.pid) ? owner : 'unknown')
      expect(await withRegistryTransaction({ dir: registryDir }, async () => 'recovered')).toBe('recovered')
    })
  }

  it('keeps a dashboard-picked upstream port when a config batch replaces the definition', async () => {
    const uid = 'f'.repeat(32)
    await createPersistentService(persistentRecord(uid), { dir: registryDir })
    await updatePersistentRuntime(uid, 1, { pinnedUpstreamPort: 8000 }, { dir: registryDir })
    // Re-applying a config batch: the definition has no upstreamPort of its own.
    await withRegistryTransaction({ dir: registryDir }, transaction => transaction.applyManagedBatch([{
      record: persistentRecord(uid, { command: ['fixture', 'updated'] }),
      operation: 'replace',
      expectedGeneration: 1,
    }]))
    const after = await readEntry(uid, registryDir)
    expect(after?.pinnedUpstreamPort).toBe(8000)
    // The pin is runtime state: it must not look like a definition change.
    expect(after?.upstreamPort).toBeUndefined()
    expect(after?.generation).toBe(2)
    expect(after?.command).toEqual(['fixture', 'updated'])
  })

  it('drops a dashboard pin when a replacement adds a backend or fixes upstreamPort', async () => {
    const multiUid = 'e'.repeat(32)
    await createPersistentService(persistentRecord(multiUid), { dir: registryDir })
    await updatePersistentRuntime(multiUid, 1, { pinnedUpstreamPort: 8000 }, { dir: registryDir })
    await withRegistryTransaction({ dir: registryDir }, transaction => transaction.applyManagedBatch([{
      record: persistentRecord(multiUid, {
        routes: [{ path: '/', portEnv: 'PORT' }, { path: '/api', portEnv: 'PORT_API' }],
      }),
      operation: 'replace',
      expectedGeneration: 1,
    }]))
    expect((await readEntry(multiUid, registryDir))?.pinnedUpstreamPort).toBeUndefined()

    const fixedUid = 'd'.repeat(32)
    await createPersistentService(persistentRecord(fixedUid), { dir: registryDir })
    await updatePersistentRuntime(fixedUid, 1, { pinnedUpstreamPort: 8000 }, { dir: registryDir })
    await withRegistryTransaction({ dir: registryDir }, transaction =>
      transaction.replace(fixedUid, 1, persistentRecord(fixedUid, { upstreamPort: 3000 }), false))
    expect((await readEntry(fixedUid, registryDir))?.pinnedUpstreamPort).toBeUndefined()
    // A single-backend replacement without a fixed port still keeps the pin.
    const keptUid = 'c'.repeat(32)
    await createPersistentService(persistentRecord(keptUid), { dir: registryDir })
    await updatePersistentRuntime(keptUid, 1, { pinnedUpstreamPort: 8000 }, { dir: registryDir })
    await withRegistryTransaction({ dir: registryDir }, transaction =>
      transaction.replace(keptUid, 1, persistentRecord(keptUid, { command: ['fixture', 'updated'] }), false))
    expect((await readEntry(keptUid, registryDir))?.pinnedUpstreamPort).toBe(8000)
  })

  it('cleans a lock when initialization fails before writing its owner', async () => {
    const chmod = fsp.chmod
    const spy = spyOn(fsp, 'chmod').mockImplementation(async (target, mode) => {
      if (String(target).endsWith('.registry.lock')) throw new Error('lock chmod failed')
      return chmod(target, mode)
    })
    try {
      await expect(withRegistryTransaction({ dir: registryDir }, async () => undefined)).rejects.toThrow('lock chmod failed')
    }
    finally { spy.mockRestore() }
    await expect(fsp.stat(path.join(registryDir, '.registry.lock'))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('cleans a lock when writing its owner fails', async () => {
    const writeFile = fsp.writeFile
    const spy = spyOn(fsp, 'writeFile').mockImplementation(async (target, ...args) => {
      if (String(target).endsWith('owner.pid')) throw new Error('owner write failed')
      return writeFile(target, ...args)
    })
    try {
      await expect(withRegistryTransaction({ dir: registryDir }, async () => undefined)).rejects.toThrow('owner write failed')
    }
    finally { spy.mockRestore() }
    await expect(fsp.stat(path.join(registryDir, '.registry.lock'))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('waits for a missing owner to publish before recovering its dead PID', async () => {
    const lock = path.join(registryDir, '.registry.lock')
    await fsp.mkdir(lock, { recursive: true })
    const operation = withRegistryTransaction({ dir: registryDir, lockTimeoutMs: 500 }, async () => 'recovered')
    await Bun.sleep(20)
    await fsp.writeFile(path.join(lock, 'owner.pid'), '2000000000\n')
    expect(await operation).toBe('recovered')
  })

  it('persists records under uid filenames with locked-down permissions', async () => {
    const uid = 'a'.repeat(32)
    let created: PersistentServiceRecord | undefined
    await withRegistryTransaction({ dir: registryDir }, async (transaction) => {
      created = await transaction.create(persistentRecord(uid, {
        id: 'pet-store',
        to: 'pet-store.localhost',
      }))
      expect(await modeOf(path.join(registryDir, '.registry.lock'))).toBe(0o700)
      expect(await fsp.readFile(path.join(registryDir, '.registry.lock', 'owner.pid'), 'utf8')).toMatch(/^\d+\n$/)
    })

    expect(created).toMatchObject({
      uid,
      id: 'pet-store',
      to: 'pet-store.localhost',
      generation: 1,
    })
    expect(await readRegistryFilenames()).toEqual([`${uid}.json`])
    expect(await modeOf(registryDir)).toBe(0o700)
    expect(await modeOf(registryFile(uid))).toBe(0o600)
    await expect(fsp.stat(path.join(registryDir, '.registry.lock'))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('supports persistent records whose id is omitted', async () => {
    const uid = 'b'.repeat(32)
    await createPersistentService(persistentRecord(uid, {
      id: undefined,
      to: 'anonymous.localhost',
    }), { dir: registryDir })

    const [record] = await readAll(registryDir)
    expect(record).toMatchObject({ uid, to: 'anonymous.localhost' })
    expect(record?.id).toBeUndefined()
  })

  it('exposes anonymous uid records with an optional id type', async () => {
    const uid = '6'.repeat(32)
    await createPersistentService(persistentRecord(uid, {
      id: undefined,
      to: 'uid-only.localhost',
    }), { dir: registryDir })

    const entry: RegistryEntry = (await readAll(registryDir))[0]!
    expect(entry.uid).toBe(uid)
    expect(entry.id).toBeUndefined()
    expectTypeOf(entry.id).toEqualTypeOf<string | undefined>()
  })

  it('rejects source on new persistent records', async () => {
    await expect(createPersistentService({
      ...persistentRecord('0'.repeat(32), { to: 'no-source.localhost' }),
      source: 'registry',
    } as PersistentServiceRecord, { dir: registryDir })).rejects.toThrow(/invalid persistent/i)
  })

  it('projects legacy managed records as web and ignores invalid service types', async () => {
    const apiUid = '1'.repeat(32)
    const legacyUid = '2'.repeat(32)
    const invalidUid = '3'.repeat(32)
    await createPersistentService({
      ...persistentRecord(apiUid),
      serviceType: 'api',
    } as PersistentServiceRecord, { dir: registryDir })
    await fsp.mkdir(registryDir, { recursive: true })
    await fsp.writeFile(registryFile(legacyUid), JSON.stringify(persistentRecord(legacyUid)))
    await fsp.writeFile(registryFile(invalidUid), JSON.stringify({
      ...persistentRecord(invalidUid),
      serviceType: 'worker',
    }))

    const records = await readAll(registryDir)
    expect(records.find(record => record.uid === apiUid)).toMatchObject({ serviceType: 'api' })
    expect(records.find(record => record.uid === legacyUid)).toMatchObject({ serviceType: 'web' })
    expect(records.find(record => record.uid === invalidUid)).toBeUndefined()
  })

  it('rejects service type on static records', async () => {
    await expect(createPersistentService({
      uid: '4'.repeat(32),
      kind: 'static',
      persistence: 'persistent',
      to: 'static.localhost',
      from: '127.0.0.1:3000',
      serviceType: 'api',
      generation: 1,
      createdAt: '2026-09-13T00:00:00.000Z',
    }, { dir: registryDir })).rejects.toThrow(/invalid persistent/i)
  })

  it('ignores legacy id-keyed files without deleting them', async () => {
    const legacyPath = path.join(registryDir, 'legacy-id.json')
    const legacyBody = JSON.stringify({
      id: 'legacy-id',
      from: '127.0.0.1:3000',
      to: 'legacy.localhost',
      createdAt: '2026-09-13T00:00:00.000Z',
    }, null, 2)
    await fsp.mkdir(registryDir, { recursive: true })
    await fsp.writeFile(legacyPath, legacyBody, 'utf8')

    const uid = 'c'.repeat(32)
    await createPersistentService(persistentRecord(uid, { to: 'fresh.localhost' }), { dir: registryDir })

    const records = await readAll(registryDir)
    expect(records.map(record => record.uid)).toEqual([uid])
    expect(await fsp.readFile(legacyPath, 'utf8')).toBe(legacyBody)
  })

  it('preserves resolved auto listeners only when the listener contract is unchanged', async () => {
    const uid = 'd'.repeat(32)
    const created = await createPersistentService(persistentRecord(uid, {
      listen: {
        protocol: 'https',
        address: 'auto',
        port: 'auto',
        resolvedAddress: '127.0.0.1',
        resolvedPort: 4443,
      },
    }), { dir: registryDir })

    const preserved = await replacePersistentService(uid, created.generation, {
      ...created,
      idleTimeoutMs: 30_000,
      generation: created.generation,
    }, { dir: registryDir })
    expect(preserved.listen).toMatchObject({
      protocol: 'https',
      address: 'auto',
      port: 'auto',
      resolvedAddress: '127.0.0.1',
      resolvedPort: 4443,
    })

    const changed = await replacePersistentService(uid, preserved.generation, {
      ...preserved,
      listen: {
        ...preserved.listen,
        protocol: 'http',
      },
      generation: preserved.generation,
    }, { dir: registryDir })
    expect(changed.listen).toEqual({
      protocol: 'http',
      address: 'auto',
      port: 'auto',
    })

    const noListener = await createPersistentService(persistentRecord('9'.repeat(32)), { dir: registryDir })
    const autoListener = await replacePersistentService(noListener.uid, noListener.generation, {
      ...noListener,
      generation: noListener.generation,
      listen: {
        address: 'auto',
        port: 'auto',
        resolvedAddress: '127.0.0.1',
        resolvedPort: 8443,
      },
    }, { dir: registryDir })
    expect(autoListener.listen).toEqual({ address: 'auto', port: 'auto' })
  })

  it('fails fast when a transaction callback nests a convenience mutation for the same registry', async () => {
    const nested = withRegistryTransaction({ dir: registryDir }, async () => {
      await createPersistentService(persistentRecord('7'.repeat(32)), { dir: registryDir })
    })

    await expect(Promise.race([
      nested,
      new Promise((_, reject) => setTimeout(() => reject(new Error('nested transaction timed out')), 100)),
    ])).rejects.toThrow(/nested registry transaction/i)
  })

  it('fails fast when nested transactions use equivalent registry paths', async () => {
    const relativeRegistryDir = path.join('.', path.relative(process.cwd(), registryDir))
    const nested = withRegistryTransaction({ dir: relativeRegistryDir }, async () => {
      await createPersistentService(persistentRecord('8'.repeat(32)), { dir: registryDir })
    })

    await expect(Promise.race([
      nested,
      new Promise((_, reject) => setTimeout(() => reject(new Error('equivalent-path transaction timed out')), 100)),
    ])).rejects.toThrow(/nested registry transaction/i)
  })

  it('rejects stale generation removal and stale runtime updates', async () => {
    const uid = 'e'.repeat(32)
    const created = await createPersistentService(persistentRecord(uid, {
      to: 'stale.localhost',
    }), { dir: registryDir })
    const replaced = await replacePersistentService(uid, created.generation, {
      ...created,
      idleTimeoutMs: 5_000,
      generation: created.generation,
    }, { dir: registryDir })

    await expect(removePersistentService(uid, created.generation, { dir: registryDir })).rejects.toThrow(/generation/i)
    await expect(updatePersistentRuntime(uid, created.generation, {
      from: '127.0.0.1:4300',
      pid: 12345,
      to: 'stale.localhost',
    }, { dir: registryDir })).rejects.toThrow(/generation/i)

    expect(await readAll(registryDir)).toEqual([
      expect.objectContaining({
        uid,
        generation: replaced.generation,
        idleTimeoutMs: 5_000,
      }),
    ])
  })

  it('serializes different uids that race for the same hostname', async () => {
    const definition = (uid: string) =>
      persistentRecord(uid, {
        to: 'same.localhost',
      })

    const results = await Promise.allSettled([
      createPersistentService(definition('f'.repeat(32)), { dir: registryDir }),
      createPersistentService(definition('1'.repeat(32)), { dir: registryDir }),
    ])

    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1)
    expect(results.filter(result => result.status === 'rejected')).toHaveLength(1)
    expect(await readAll(registryDir)).toHaveLength(1)
  })

  it('rejects creates that collide with external claims', async () => {
    const uid = '2'.repeat(32)
    const externalClaims: ServiceClaim[] = [
      { kind: 'listener', protocol: 'https', address: '127.0.0.1', port: 9443 },
    ]

    await expect(withRegistryTransaction(
      { dir: registryDir, externalClaims },
      transaction => transaction.create(persistentRecord(uid, {
        listen: {
          protocol: 'https',
          address: '127.0.0.1',
          port: 9443,
          resolvedAddress: '127.0.0.1',
          resolvedPort: 9443,
        },
      })),
    )).rejects.toThrow(/listener|claim/i)
  })

  it('rolls back successful batch writes when later ownership preparation fails', async () => {
    const existing = persistentRecord('0'.repeat(32), { id: 'existing' })
    await createPersistentService(existing, { dir: registryDir })
    const first = persistentRecord('1'.repeat(32))
    const second = persistentRecord('2'.repeat(32))
    let prepared = 0
    await expect(withRegistryTransaction({
      dir: registryDir,
      recordIO: { chown: async (target) => {
        prepared++
        if (prepared === 2) {
          expect(await fsp.readFile(registryFile(first.uid), 'utf8')).toContain(first.uid)
          await expect(fsp.access(registryFile(second.uid))).rejects.toMatchObject({ code: 'ENOENT' })
          expect(await fsp.readFile(target, 'utf8')).toContain(second.uid)
          throw new Error('ownership failed')
        }
      } },
    }, transaction => transaction.createMany([first, second]))).rejects.toThrow('ownership failed')
    expect(await readRegistryFilenames()).toEqual([`${existing.uid}.json`])
    expect(await readEntry(existing.uid, registryDir)).toMatchObject(existing)
  })

  it('surfaces surviving batch uids and continues rollback after deletion failure', async () => {
    const records = ['1', '2', '3'].map(char => persistentRecord(char.repeat(32)))
    const writeError = new Error('ownership failed')
    const deleteError = new Error('deletion denied')
    let prepared = 0
    const error = await withRegistryTransaction({
      dir: registryDir,
      recordIO: {
        chown: async () => { if (++prepared === 3) throw writeError },
        unlink: async (target) => {
          if (target === registryFile(records[0].uid)) throw deleteError
          await fsp.unlink(target)
        },
      },
    }, transaction => transaction.createMany(records)).then(() => undefined, error => error)
    expect(error).toBeInstanceOf(AggregateError)
    expect(error.message).toContain(records[0].uid)
    expect(error.errors).toContain(writeError)
    expect(error.errors.some((failure: Error) => failure.cause === deleteError)).toBe(true)
    expect(await readRegistryFilenames()).toEqual([`${records[0].uid}.json`])
  })

  it('preserves the existing definition when replacement file preparation fails', async () => {
    const original = persistentRecord('4'.repeat(32), { to: 'original.localhost' })
    await createPersistentService(original, { dir: registryDir })
    await expect(replacePersistentService(original.uid, 1, { ...original, to: 'replacement.localhost' }, {
      dir: registryDir,
      recordIO: { chmod: async () => { throw new Error('mode failed') } },
    })).rejects.toThrow('mode failed')
    expect(await readEntry(original.uid, registryDir)).toMatchObject(original)
    expect(await readRegistryFilenames()).toEqual([`${original.uid}.json`])
  })

  it('resolves asynchronous external claims under the registry lock', async () => {
    await expect(withRegistryTransaction({
      dir: registryDir,
      externalClaims: async () => {
        expect(await fsp.readFile(path.join(registryDir, '.registry.lock', 'owner.pid'), 'utf8')).toBe(`${process.pid}\n`)
        return [{ kind: 'hostname', value: 'claimed.localhost' }]
      },
    }, transaction => transaction.create(persistentRecord('5'.repeat(32), { to: 'claimed.localhost' })))).rejects.toThrow(/claim conflict/)
    expect(await readAll(registryDir)).toEqual([])
  })

  it('rejects symlink registry directories', async () => {
    const realDir = path.join(tmpDir, 'real-registry')
    const linkedDir = path.join(tmpDir, 'linked-registry')
    await fsp.mkdir(realDir, { recursive: true })
    await fsp.symlink(realDir, linkedDir)

    await expect(createPersistentService(persistentRecord('3'.repeat(32)), {
      dir: linkedDir,
    })).rejects.toThrow(/symlink/i)
  })

  it('rejects symlink registry directories on read and watch paths', async () => {
    const realDir = path.join(tmpDir, 'real-registry')
    const linkedDir = path.join(tmpDir, 'linked-registry')
    await fsp.mkdir(realDir, { recursive: true })
    await fsp.symlink(realDir, linkedDir)

    await expect(readAll(linkedDir)).rejects.toThrow(/symlink/i)
    await expect(readEntry('missing', linkedDir)).rejects.toThrow(/symlink/i)
    expect(() => watchRegistry(() => {}, { dir: linkedDir })).toThrow(/symlink/i)
  })
})

describe('legacy registry API compatibility', () => {
  it('keeps id validation and PID liveness checks', () => {
    expect(isValidId('pet-store')).toBe(true)
    expect(isValidId('../escape')).toBe(false)
    expect(isValidId('a/b')).toBe(false)
    expect(isValidId('')).toBe(false)
    expect(isValidId('x'.repeat(129))).toBe(false)
    expect(isPidAlive(process.pid)).toBe(true)
    expect(isPidAlive(0)).toBe(false)
    expect(isPidAlive(-1)).toBe(false)
    expect(isPidAlive(2_000_000_000)).toBe(false)
  })

  it('scans uid records for id reads and writes only uid files', async () => {
    const legacy = entry('pet-store')
    await writeEntry(legacy, registryDir)

    expect(await readEntry('pet-store', registryDir)).toMatchObject(legacy)
    expect(await readRegistryFilenames()).toEqual([expect.stringMatching(/^[0-9a-f]{32}\.json$/)])
    expect(await fsp.readdir(registryDir)).not.toContain('pet-store.json')

    await removeEntry('pet-store', registryDir)
    expect(await readEntry('pet-store', registryDir)).toBeNull()
  })

  it('rejects invalid legacy read ids before touching the registry', async () => {
    await expect(readEntry('../escape', registryDir)).rejects.toThrow(/invalid registry id/i)
  })

  it('validates legacy writes and preserves manual routes', async () => {
    await expect(writeEntry(entry('../bad'), registryDir)).rejects.toThrow(/invalid/i)
    await expect(writeEntry({ id: 'x', from: 'localhost:5173' } as RegistryEntry, registryDir)).rejects.toThrow(/invalid/i)

    const manual = entry('legacy', { pid: undefined })
    await writeEntry(manual, registryDir)
    const current = await readEntry('legacy', registryDir)
    expect(current).toMatchObject({
      id: 'legacy',
      from: 'localhost:5173',
      to: 'legacy.localhost',
      createdAt: manual.createdAt,
    })
    expect(current?.uid).toMatch(/^[0-9a-f]{32}$/)
  })

  it('retains managed validation, definition generation, and runtime rules', async () => {
    const sleeping = managedEntry('sleeping')
    expect(isManagedEntry(sleeping)).toBe(true)
    expect(isRoutableEntry(sleeping)).toBe(false)
    await upsertManagedEntry(sleeping, registryDir)
    expect(await readEntry('sleeping', registryDir)).toMatchObject({ ...sleeping, source: 'registry' })

    await expect(upsertManagedEntry({ ...managedEntry('missing-command'), command: undefined }, registryDir)).rejects.toThrow(/invalid/i)
    await expect(upsertManagedEntry({ ...managedEntry('missing-cwd'), cwd: undefined }, registryDir)).rejects.toThrow(/invalid/i)
    await expect(upsertManagedEntry(managedEntry('conflict', {
      to: 'conflict.localhost',
      listen: { port: 'auto' },
    }), registryDir)).rejects.toThrow(/invalid/i)

    const initial = await upsertManagedEntry(managedEntry('svc', { to: 'svc.localhost' }), registryDir)
    await updateManagedRuntime('svc', {
      generation: initial.generation!,
      from: '127.0.0.1:4100',
      pid: process.pid,
      to: 'svc.localhost',
    }, registryDir)
    const unchanged = await upsertManagedEntry(managedEntry('svc', { to: 'svc.localhost' }), registryDir)
    expect(unchanged).toMatchObject({ generation: 1, from: '127.0.0.1:4100', pid: process.pid })

    const updated = await upsertManagedEntry(managedEntry('svc', {
      to: 'svc.localhost',
      command: ['bun', 'run', 'dev:next'],
    }), registryDir)
    expect(updated).toMatchObject({ generation: 2, command: ['bun', 'run', 'dev:next'] })
    expect(updated.from).toBeUndefined()
    expect(updated.pid).toBeUndefined()
    await expect(updateManagedRuntime('svc', { generation: 1, from: '127.0.0.1:4200' }, registryDir)).rejects.toThrow(/generation/i)
  })

  it('keeps explicit conversion, rollback, and stale removal behavior', async () => {
    await writeEntry(entry('convert'), registryDir)
    await expect(upsertManagedEntry(managedEntry('convert'), registryDir)).rejects.toThrow(/replace/i)
    const converted = await replaceWithManagedEntry(managedEntry('convert'), registryDir)
    expect(converted).toMatchObject({ id: 'convert', generation: 2 })
    expect(isManagedEntry(converted)).toBe(true)
    await expect(replaceWithManagedEntry(managedEntry('convert'), registryDir)).rejects.toThrow(/updated/i)
    await expect(replaceWithLegacyEntry(entry('convert'), false, registryDir)).rejects.toThrow(/replace/i)
    await replaceWithLegacyEntry(entry('convert'), true, registryDir)
    expect(isManagedEntry(await readEntry('convert', registryDir))).toBe(false)

    const original = await upsertManagedEntry(managedEntry('rollback', { to: 'rollback.localhost', idleTimeoutMs: 10 }), registryDir)
    const applied = await upsertManagedEntry(managedEntry('rollback', { to: 'rollback.localhost', idleTimeoutMs: 20 }), registryDir)
    await restoreRegistryEntry('rollback', original, applied.generation!, registryDir)
    expect(await readEntry('rollback', registryDir)).toMatchObject({ generation: 3, idleTimeoutMs: 10 })
    await expect(restoreRegistryEntry('rollback', original, applied.generation!, registryDir)).rejects.toThrow(/generation/i)

    await removeManagedEntry('rollback', 3, registryDir)
    await expect(updateManagedRuntime('rollback', { generation: 3, from: '127.0.0.1:4400' }, registryDir)).rejects.toThrow(/missing/i)
  })

  it('recovers a stale registry lock without deleting a contender lock', async () => {
    await fsp.mkdir(registryDir, { recursive: true })
    const lockDir = path.join(registryDir, '.registry.lock')
    await fsp.mkdir(lockDir, { recursive: true })
    await fsp.writeFile(path.join(lockDir, 'owner.pid'), '2000000000\n')

    let active = 0
    let overlapped = false
    await Promise.all([
      withRegistryTransaction({ dir: registryDir }, async () => {
        active++
        await new Promise(resolve => setTimeout(resolve, 35))
        overlapped ||= active > 1
        active--
      }),
      withRegistryTransaction({ dir: registryDir }, async () => {
        active++
        await new Promise(resolve => setTimeout(resolve, 35))
        overlapped ||= active > 1
        active--
      }),
    ])
    expect(overlapped).toBe(false)

    const realLock = path.join(tmpDir, 'real-lock')
    await fsp.mkdir(realLock)
    await fsp.rm(lockDir, { recursive: true, force: true })
    await fsp.symlink(realLock, lockDir)
    await expect(upsertManagedEntry(managedEntry('lock-symlink'), registryDir)).rejects.toThrow(/symlink/i)
  })

  it('keeps PID GC semantics for manual, legacy, and managed records', async () => {
    await writeEntry(entry('alive', { pid: process.pid }), registryDir)
    await writeEntry(entry('dead', { pid: 2_000_000_000 }), registryDir)
    await writeEntry(entry('manual', { pid: undefined }), registryDir)
    await upsertManagedEntry(managedEntry('managed-dead', { to: 'managed.localhost' }), registryDir)
    await updateManagedRuntime('managed-dead', {
      generation: 1,
      from: '127.0.0.1:4100',
      pid: 2_000_000_000,
      to: 'managed.localhost',
    }, registryDir)

    expect(await gcStaleEntries(registryDir)).toBe(2)
    expect((await readAll(registryDir)).map(record => record.id).sort()).toEqual(['alive', 'managed-dead', 'manual'])
    const managed = await readEntry('managed-dead', registryDir)
    expect(managed?.from).toBeUndefined()
    expect(managed?.pid).toBeUndefined()
  })

  it('clears stale runtime by uid for anonymous managed records', async () => {
    const first = await createPersistentService(persistentRecord('4'.repeat(32), {
      from: '127.0.0.1:4101',
      pid: 2_000_000_000,
      to: 'anonymous-one.localhost',
    }), { dir: registryDir })
    const second = await createPersistentService(persistentRecord('5'.repeat(32), {
      from: '127.0.0.1:4102',
      pid: 2_000_000_000,
      to: 'anonymous-two.localhost',
    }), { dir: registryDir })

    expect(await gcStaleEntries(registryDir)).toBe(2)
    for (const uid of [first.uid, second.uid]) {
      const record = await readEntry(uid, registryDir)
      expect(record?.from).toBeUndefined()
      expect(record?.pid).toBeUndefined()
    }
  })

  it('watches startup, definition-only updates, debounced additions, and deletions', async () => {
    await writeEntry(entry('preexisting'), registryDir)
    const seen: string[][] = []
    const watcher = watchRegistry(entries => {
      seen.push(entries.map(entry => `${entry.id}:${entry.from ?? ''}`).sort())
    }, { dir: registryDir, debounceMs: 15, pollMs: 25 })

    await waitFor(() => seen.some(snapshot => snapshot.join(',') === 'preexisting:localhost:5173'))
    await writeEntry(entry('watched'), registryDir)
    await writeEntry(entry('watched', { from: '127.0.0.1:4999' }), registryDir)
    await waitFor(() => seen.some(snapshot => snapshot.includes('watched:127.0.0.1:4999')))
    const afterAddition = seen.length
    await new Promise(resolve => setTimeout(resolve, 50))
    expect(seen.length).toBeLessThanOrEqual(afterAddition + 1)
    await writeEntry(entry('watched', { from: '127.0.0.1:5999' }), registryDir)
    await waitFor(() => seen.some(snapshot => snapshot.includes('watched:127.0.0.1:5999')))
    expect((await readEntry('watched', registryDir))?.from).toBe('127.0.0.1:5999')
    const snapshotCountBeforeRemoval = seen.length
    await removeEntry('watched', registryDir)
    await waitFor(() => seen.slice(snapshotCountBeforeRemoval).some(
      snapshot => snapshot.join(',') === 'preexisting:localhost:5173',
    ))
    expect(seen.slice(snapshotCountBeforeRemoval)).toContainEqual(['preexisting:localhost:5173'])
    watcher.close()
  })
})

async function waitFor(predicate: () => boolean, timeoutMs = 1500): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate() && Date.now() < deadline)
    await new Promise(resolve => setTimeout(resolve, 10))
  if (!predicate())
    throw new Error('waitFor timed out')
}
