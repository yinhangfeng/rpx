import type { ListenerTarget, RegistryEntry } from '../src/registry'
import { afterEach, describe, expect, it } from 'bun:test'
import * as fsp from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { assertNoDedicatedListenerConflicts, assertSameNumberUpstreamIsLoopback, DedicatedListenerRegistry, listenerBindAddresses, loopbackAliasesFor, normalizeListenerTarget, selectLanIPv4 } from '../src/dedicated-listeners'

const roots: string[] = []
afterEach(async () => { await Promise.all(roots.splice(0).map(root => fsp.rm(root, { recursive: true, force: true }))) })

async function procFixture(addressHex: string): Promise<string> {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'rpx-proc-'))
  roots.push(root)
  await fsp.mkdir(path.join(root, '100', 'fd'), { recursive: true })
  await fsp.mkdir(path.join(root, '100', 'task', '100'), { recursive: true })
  await fsp.mkdir(path.join(root, '101', 'fd'), { recursive: true })
  await fsp.mkdir(path.join(root, '101', 'task', '101'), { recursive: true })
  await fsp.mkdir(path.join(root, 'net'), { recursive: true })
  await fsp.writeFile(path.join(root, '100', 'task', '100', 'children'), '101\n')
  await fsp.writeFile(path.join(root, '101', 'task', '101', 'children'), '')
  await fsp.symlink('socket:[9001]', path.join(root, '101', 'fd', '3'))
  const line = `  0: ${addressHex}:20FB 00000000:0000 0A 00000000:00000000 00:00000000 00000000 0 0 9001 1`
  await fsp.writeFile(path.join(root, 'net', 'tcp'), `sl local_address rem_address st tx_queue rx_queue tr tm->when retrnsmt uid timeout inode\n${line}\n`)
  await fsp.writeFile(path.join(root, 'net', 'tcp6'), 'sl local_address rem_address st tx_queue rx_queue tr tm->when retrnsmt uid timeout inode\n')
  return root
}

const entry = (overrides: Partial<RegistryEntry> = {}): RegistryEntry => ({
  id: 'demo', command: ['pnpm', 'dev'], cwd: '/work/demo', generation: 1, createdAt: new Date().toISOString(),
  ...overrides,
})

describe('normalizeListenerTarget', () => {
  it('honors an explicit auto-address HTTPS listener with a stable free port', async () => {
    expect(await normalizeListenerTarget(entry({ listen: { address: 'auto' } }), {
      selectAddress: () => '10.0.0.2', pickPort: async () => 8443, isPortBusy: async () => false,
    })).toEqual({ protocol: 'https', address: 'auto', port: 'auto', resolvedAddress: '10.0.0.2', resolvedPort: 8443 })
  })

  it('skips an automatic port the loopback alias already holds', async () => {
    const probed: string[] = []
    expect(await normalizeListenerTarget(entry({ listen: { address: 'auto' } }), {
      selectAddress: () => '10.0.0.2',
      pickPort: async preferred => preferred,
      isPortBusy: async (port, host) => {
        probed.push(`${host}:${port}`)
        return host === '127.0.0.1' && port === 8443
      },
    })).toMatchObject({ resolvedAddress: '10.0.0.2', resolvedPort: 8444 })
    expect(probed).toEqual(['127.0.0.1:8443', '127.0.0.1:8444'])
  })

  it('never probes loopback for a listener that already binds it', async () => {
    let probed = 0
    await normalizeListenerTarget(entry({ listen: { address: '127.0.0.1' } }), {
      pickPort: async () => 8443,
      isPortBusy: async () => { probed++; return true },
    })
    expect(probed).toBe(0)
  })

  it('uses the service listener start port before the daemon default', async () => {
    const preferred: number[] = []
    expect(await normalizeListenerTarget(entry({
      listen: { address: '127.0.0.1', port: 'auto' },
      listenPortStart: 9000,
    }), {
      listenPortStart: 8000,
      pickPort: async startPort => {
        preferred.push(startPort)
        return startPort
      },
    })).toMatchObject({ resolvedPort: 9000 })
    expect(preferred).toEqual([9000])
  })

  it('falls back to the daemon listener start port when the service has no preference', async () => {
    const preferred: number[] = []
    await normalizeListenerTarget(entry({ listen: { port: 'auto' } }), {
      listenPortStart: 8000,
      pickPort: async startPort => {
        preferred.push(startPort)
        return startPort
      },
    })
    expect(preferred).toEqual([8000])
  })

  it('defaults ordinary listeners to loopback without selecting a LAN address', async () => {
    let selected = false
    expect(await normalizeListenerTarget(entry({ listen: {} }), {
      selectAddress: () => { selected = true; return '10.0.0.2' },
      pickPort: async () => 8443,
    })).toEqual({ protocol: 'https', address: '127.0.0.1', port: 'auto', resolvedAddress: '127.0.0.1', resolvedPort: 8443 })
    expect(selected).toBe(false)
  })

  it('uses automatic LAN selection only for same-number mode unless address is explicit', async () => {
    expect(await normalizeListenerTarget(entry({ upstreamPort: 8443, listen: { port: 'upstream' } }), {
      selectAddress: () => '10.0.0.2',
    })).toEqual({ protocol: 'https', address: 'auto', port: 'upstream', resolvedAddress: '10.0.0.2', resolvedPort: 8443 })

    expect(await normalizeListenerTarget(entry({ upstreamPort: 8443, listen: { address: '127.0.0.2', port: 'upstream' } }), {
      selectAddress: () => '10.0.0.2',
    })).toEqual({ protocol: 'https', address: '127.0.0.2', port: 'upstream', resolvedAddress: '127.0.0.2', resolvedPort: 8443 })
  })

  it('requires upstreamPort for same-number mode', async () => {
    await expect(normalizeListenerTarget(entry({ listen: { port: 'upstream' } }), {
      selectAddress: () => '10.0.0.2', pickPort: async () => 8443,
    })).rejects.toThrow(/upstreamPort/)
  })
})

describe('selectLanIPv4', () => {
  const candidate = (address: string) => ({ address, family: 'IPv4' as const, internal: false, netmask: '255.255.255.0', mac: '00:00:00:00:00:00', cidr: `${address}/24` })

  it('rejects ambiguous non-virtual candidates', () => {
    expect(() => selectLanIPv4({ eth0: [candidate('10.0.0.2')], wlan0: [candidate('192.168.1.2')] })).toThrow(/ambiguous/)
  })

  it('ignores macOS feth (fake ethernet) virtual interfaces', () => {
    // A single physical NIC plus a `feth` virtual interface must resolve to the
    // physical one, not throw "ambiguous LAN address".
    expect(selectLanIPv4({ en0: [candidate('100.82.115.89')], feth4999: [candidate('172.22.48.83')] })).toBe('100.82.115.89')
  })
})

describe('loopbackAliasesFor', () => {
  it('aliases loopback for a concrete LAN address', () => {
    expect(loopbackAliasesFor('10.0.0.2')).toEqual(['127.0.0.1'])
    expect(loopbackAliasesFor('fd00::2')).toEqual(['::1'])
  })

  it('leaves binds that already answer on loopback alone', () => {
    expect(loopbackAliasesFor('127.0.0.1')).toEqual([])
    expect(loopbackAliasesFor('127.0.0.2')).toEqual([])
    expect(loopbackAliasesFor('::1')).toEqual([])
    expect(loopbackAliasesFor('localhost')).toEqual([])
    expect(loopbackAliasesFor('0.0.0.0')).toEqual([])
    expect(loopbackAliasesFor('::')).toEqual([])
    expect(loopbackAliasesFor(undefined)).toEqual([])
  })

  it('leaves same-number listeners alone; the child owns the loopback port', () => {
    expect(loopbackAliasesFor('10.0.0.2', 'upstream')).toEqual([])
  })

  it('lists the bind addresses with the configured address first', () => {
    expect(listenerBindAddresses({ resolvedAddress: '10.0.0.2', port: 'auto' })).toEqual(['10.0.0.2', '127.0.0.1'])
    expect(listenerBindAddresses({ resolvedAddress: '10.0.0.2', port: 'upstream' })).toEqual(['10.0.0.2'])
    expect(listenerBindAddresses({ resolvedAddress: '127.0.0.1', port: 8443 })).toEqual(['127.0.0.1'])
  })
})

describe('assertSameNumberUpstreamIsLoopback', () => {
  it('accepts a descendant listener bound to loopback', async () => {
    const procRoot = await procFixture('0100007F')
    await expect(assertSameNumberUpstreamIsLoopback(100, 8443, '10.0.0.2', procRoot)).resolves.toBeUndefined()
  })

  it('rejects descendant wildcard and selected-LAN binds', async () => {
    const wildcard = await procFixture('00000000')
    await expect(assertSameNumberUpstreamIsLoopback(100, 8443, '10.0.0.2', wildcard)).rejects.toThrow(/loopback/i)

    const lan = await procFixture('0200000A')
    await expect(assertSameNumberUpstreamIsLoopback(100, 8443, '10.0.0.2', lan)).rejects.toThrow(/loopback/i)
  })

  it('sees descendants attached to a non-leader thread (pnpm 12 native launcher)', async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'rpx-proc-'))
    roots.push(root)
    await fsp.mkdir(path.join(root, '100', 'fd'), { recursive: true })
    await fsp.mkdir(path.join(root, '100', 'task', '100'), { recursive: true })
    await fsp.mkdir(path.join(root, '100', 'task', '102'), { recursive: true })
    await fsp.mkdir(path.join(root, '101', 'fd'), { recursive: true })
    await fsp.mkdir(path.join(root, '101', 'task', '101'), { recursive: true })
    await fsp.mkdir(path.join(root, 'net'), { recursive: true })
    // Leader reports no children; the forking thread 102 reports child 101.
    await fsp.writeFile(path.join(root, '100', 'task', '100', 'children'), '')
    await fsp.writeFile(path.join(root, '100', 'task', '102', 'children'), '101\n')
    await fsp.writeFile(path.join(root, '101', 'task', '101', 'children'), '')
    await fsp.symlink('socket:[9002]', path.join(root, '101', 'fd', '3'))
    const line = '  0: 00000000:20FB 00000000:0000 0A 00000000:00000000 00:00000000 00000000 0 0 9002 1'
    await fsp.writeFile(path.join(root, 'net', 'tcp'), `sl local_address rem_address st tx_queue rx_queue tr tm->when retrnsmt uid timeout inode\n${line}\n`)
    await fsp.writeFile(path.join(root, 'net', 'tcp6'), 'sl local_address rem_address st tx_queue rx_queue tr tm->when retrnsmt uid timeout inode\n')
    // Wildcard bind must still be detected even though the child hides behind a
    // non-leader thread; pre-fix this resolved (wrongly) to undefined.
    await expect(assertSameNumberUpstreamIsLoopback(100, 8443, '10.0.0.2', root)).rejects.toThrow(/loopback/i)
  })
})

describe('assertNoDedicatedListenerConflicts', () => {
  it('detects collisions for anonymous uid records across protocols', () => {
    expect(() => assertNoDedicatedListenerConflicts([
      entry({ id: undefined, uid: 'a'.repeat(32), listen: { protocol: 'http', address: '127.0.0.1', port: 8443 } }),
      entry({ id: undefined, uid: 'b'.repeat(32), listen: { protocol: 'https', address: '127.0.0.1', port: 8443 } }),
    ])).toThrow(/conflict/)
  })

  it('rejects resolved listener collisions across config and registry sites', () => {
    expect(() => assertNoDedicatedListenerConflicts([
      entry({ id: 'config', source: 'config', listen: { address: 'auto', port: 'auto', resolvedAddress: '10.0.0.2', resolvedPort: 8443 } }),
      entry({ id: 'registry', source: 'registry', listen: { address: '10.0.0.2', port: 8443 } }),
    ])).toThrow(/conflict/i)
  })
})

describe('DedicatedListenerRegistry cold start', () => {
  it('binds a persisted auto port without reallocating', async () => {
    const registry = new DedicatedListenerRegistry()
    const bound: ListenerTarget[] = []
    const prepared = await registry.prepare('service-a', {
      listen: {
        protocol: 'https', address: 'auto', port: 'auto',
        resolvedAddress: '127.0.0.1', resolvedPort: 8206,
      },
      listenPortStart: 8200,
    }, async (target) => {
      bound.push(target)
      return { target, close() {} }
    }, {
      selectAddress: () => '127.0.0.1',
      pickPort: async () => { throw new Error('pickPort must not run') },
    })

    expect(bound).toEqual([expect.objectContaining({ resolvedPort: 8206 })])
    expect(prepared.target?.resolvedPort).toBe(8206)
  })

  it('binds the persisted auto address without selecting a new interface', async () => {
    const bound: ListenerTarget[] = []
    await new DedicatedListenerRegistry().prepare('service-a', {
      listen: { protocol: 'https', address: 'auto', port: 'auto', resolvedAddress: '10.0.0.2', resolvedPort: 8206 },
    }, async (target) => {
      bound.push(target)
      return { target, close() {} }
    }, {
      selectAddress: () => { throw new Error('selectAddress must not run') },
      pickPort: async () => { throw new Error('pickPort must not run') },
    })
    expect(bound).toEqual([expect.objectContaining({ resolvedAddress: '10.0.0.2', resolvedPort: 8206 })])
  })

  it('reallocates a persisted auto port only after EADDRINUSE', async () => {
    const registry = new DedicatedListenerRegistry()
    const attempts: number[] = []
    let picks = 0
    const prepared = await registry.prepare('service-a', {
      listen: {
        protocol: 'https', address: 'auto', port: 'auto',
        resolvedAddress: '127.0.0.1', resolvedPort: 8203,
      },
      listenPortStart: 8200,
    }, async (target) => {
      attempts.push(target.resolvedPort!)
      if (target.resolvedPort === 8203)
        throw Object.assign(new Error('occupied'), { code: 'EADDRINUSE' })
      return { target, close() {} }
    }, {
      selectAddress: () => '127.0.0.1',
      pickPort: async (preferred) => { picks++; expect(preferred).toBe(8200); return 8211 },
    })

    expect(attempts).toEqual([8203, 8211])
    expect(picks).toBe(1)
    expect(prepared.target?.resolvedPort).toBe(8211)
  })

  it('reallocates a persisted listener whose omitted port defaults to auto', async () => {
    const attempts: number[] = []
    const prepared = await new DedicatedListenerRegistry().prepare('service-a', {
      listen: { protocol: 'https', address: '127.0.0.1', resolvedAddress: '127.0.0.1', resolvedPort: 8203 },
      listenPortStart: 8200,
    }, async (target) => {
      attempts.push(target.resolvedPort!)
      if (target.resolvedPort === 8203)
        throw Object.assign(new Error('occupied'), { code: 'EADDRINUSE' })
      return { target, close() {} }
    }, { pickPort: async () => 8211 })

    expect(attempts).toEqual([8203, 8211])
    expect(prepared.target?.resolvedPort).toBe(8211)
  })

  for (const [name, requested] of [
    ['fixed', { listen: { protocol: 'https' as const, address: '127.0.0.1', port: 8203, resolvedAddress: '127.0.0.1', resolvedPort: 8203 } }],
    ['upstream', { upstreamPort: 8203, listen: { protocol: 'https' as const, address: '127.0.0.1', port: 'upstream' as const, resolvedAddress: '127.0.0.1', resolvedPort: 8203 } }],
  ] as const) {
    it(`does not reallocate a persisted ${name} port after EADDRINUSE`, async () => {
      let picks = 0
      await expect(new DedicatedListenerRegistry().prepare('service-a', requested, async () => {
        throw Object.assign(new Error('occupied'), { code: 'EADDRINUSE' })
      }, { pickPort: async () => { picks++; return 8211 } })).rejects.toThrow('occupied')
      expect(picks).toBe(0)
    })
  }

  it('does not reallocate an auto port after a non-address-in-use error', async () => {
    let picks = 0
    await expect(new DedicatedListenerRegistry().prepare('service-a', {
      listen: { protocol: 'https', address: '127.0.0.1', port: 'auto', resolvedAddress: '127.0.0.1', resolvedPort: 8203 },
    }, async () => { throw Object.assign(new Error('permission denied'), { code: 'EACCES' }) }, {
      pickPort: async () => { picks++; return 8211 },
    })).rejects.toThrow('permission denied')
    expect(picks).toBe(0)
  })

  it('preserves persisted ports when cold-start order differs from port order', async () => {
    const registry = new DedicatedListenerRegistry()
    const claimed = new Set<number>()
    let picks = 0
    const ports = [8200, 8201, 8202, 8205, 8206, 8204, 8203]

    for (const [index, port] of ports.entries()) {
      const prepared = await registry.prepare(String(index).padStart(32, '0'), {
        listen: { protocol: 'https', address: 'auto', port: 'auto', resolvedAddress: '127.0.0.1', resolvedPort: port },
        listenPortStart: 8200,
      }, async (target) => {
        if (claimed.has(target.resolvedPort!))
          throw Object.assign(new Error('duplicate socket'), { code: 'EADDRINUSE' })
        claimed.add(target.resolvedPort!)
        return { target, close: () => { claimed.delete(target.resolvedPort!) } }
      }, {
        selectAddress: () => '127.0.0.1',
        pickPort: async () => { picks++; return 8999 },
      })
      prepared.commit()
    }

    expect(registry.list().map(item => item.target.resolvedPort)).toEqual(ports)
    expect(picks).toBe(0)
    registry.closeAll()
  })
})

describe('DedicatedListenerRegistry replacement', () => {
  const uid = 'a'.repeat(32)
  const auto: ListenerTarget = { protocol: 'http', address: '127.0.0.1', port: 'auto', resolvedAddress: '127.0.0.1', resolvedPort: 8443 }

  for (const [name, old, requested, port, binds] of [
    ['unchanged auto', auto, { protocol: 'http', address: '127.0.0.1', port: 'auto' }, 8443, 0],
    ['fixed to auto', { ...auto, port: 8443 }, { protocol: 'http', address: '127.0.0.1', port: 'auto' }, 9443, 1],
    ['auto to fixed', auto, { protocol: 'http', address: '127.0.0.1', port: 9444 }, 9444, 1],
    ['protocol change', auto, { protocol: 'https', address: '127.0.0.1', port: 'auto' }, 9443, 1],
    ['address change', auto, { protocol: 'http', address: '127.0.0.2', port: 'auto' }, 9443, 1],
  ] as Array<[string, ListenerTarget, ListenerTarget, number, number]>) {
    it(`applies ${name} without prematurely closing the old handle`, async () => {
      const events: string[] = []
      const registry = new DedicatedListenerRegistry()
      registry.set(uid, { target: old, close: () => { events.push('old-close') } })
      const prepared = await registry.prepare(uid, { listen: requested }, async target => {
        events.push('bind')
        return { target, close: () => { events.push('candidate-close') } }
      }, { pickPort: async () => 9443 })
      expect(prepared.target?.resolvedPort).toBe(port)
      expect(events).toEqual(binds ? ['bind'] : [])
      prepared.commit()
      expect(registry.get(uid)?.target.resolvedPort).toBe(port)
      expect(events).toEqual(binds ? ['bind', 'old-close'] : [])
      registry.closeAll()
    })
  }

  for (const sameSocket of [false, true]) {
    it(`restores the old handle after ${sameSocket ? 'same-socket' : 'coexisting'} bind failure`, async () => {
      const events: string[] = []
      const registry = new DedicatedListenerRegistry()
      registry.set(uid, { target: { ...auto, port: 8443 }, close: () => { events.push('old-close') } })
      await expect(registry.prepare(uid, { listen: { protocol: 'https', address: '127.0.0.1', port: sameSocket ? 8443 : 9443 } }, async target => {
        events.push(`bind:${target.protocol}`)
        if (target.protocol === 'https') throw new Error('injected bind failure')
        return { target, close() {} }
      })).rejects.toThrow('injected bind failure')
      expect(registry.get(uid)?.target.protocol).toBe('http')
      expect(events).toEqual(sameSocket ? ['old-close', 'bind:https', 'bind:http'] : ['bind:https'])
      registry.closeAll()
    })
  }

  it('rolls back a prepared candidate and restores a quiesced same socket', async () => {
    const registry = new DedicatedListenerRegistry()
    const events: string[] = []
    registry.set(uid, { target: { ...auto, port: 8443 }, close: () => { events.push('old-close') } })
    const prepared = await registry.prepare(uid, { listen: { ...auto, protocol: 'https', port: 8443 } }, async target => {
      events.push(`bind:${target.protocol}`)
      return { target, close: () => { events.push(`close:${target.protocol}`) } }
    })
    await prepared.rollback()
    expect(events).toEqual(['old-close', 'bind:https', 'close:https', 'bind:http'])
    expect(registry.get(uid)?.target.protocol).toBe('http')
    registry.closeAll()
  })

  it('defers listener removal until commit', async () => {
    const registry = new DedicatedListenerRegistry()
    let closed = false
    registry.set(uid, { target: auto, close: () => { closed = true } })
    const prepared = await registry.prepare(uid, { listen: false }, async () => { throw new Error('unexpected bind') })
    expect(closed).toBe(false)
    await prepared.rollback()
    expect(registry.get(uid)).toBeDefined()
    const removal = await registry.prepare(uid, { listen: false }, async () => { throw new Error('unexpected bind') })
    removal.commit()
    expect(closed).toBe(true)
    expect(registry.get(uid)).toBeUndefined()
  })
})

describe('DedicatedListenerRegistry port reuse', () => {
  it('closes the outgoing listener before rebinding the same port on a new address', async () => {
    const registry = new DedicatedListenerRegistry()
    const bound = new Set<string>()
    const bind = async (target: ListenerTarget) => {
      // A listener owns its own address and the loopback alias of its port, so
      // rebinding the port elsewhere only works once the old handle is closed.
      const keys = [`${target.resolvedAddress}:${target.resolvedPort}`, `127.0.0.1:${target.resolvedPort}`]
      for (const key of keys) {
        if (bound.has(key))
          throw Object.assign(new Error('occupied'), { code: 'EADDRINUSE' })
      }
      for (const key of keys) bound.add(key)
      return { target, close: () => { for (const key of keys) bound.delete(key) } }
    }

    const first = await registry.prepare('svc', { listen: { protocol: 'https', address: '10.0.0.2', port: 8443 } }, bind)
    first.commit()
    const second = await registry.prepare('svc', { listen: { protocol: 'https', address: '10.0.0.3', port: 8443 } }, bind)
    second.commit()

    expect(registry.get('svc')?.target.resolvedAddress).toBe('10.0.0.3')
    expect([...bound].sort()).toEqual(['10.0.0.3:8443', '127.0.0.1:8443'])
    registry.closeAll()
  })
})

describe('DedicatedListenerRegistry', () => {
  it('returns a service-keyed snapshot of listeners that are currently bound', () => {
    const registry = new DedicatedListenerRegistry()
    registry.set('sleeping-web', {
      target: { protocol: 'https', address: '127.0.0.1', port: 'auto', resolvedAddress: '127.0.0.1', resolvedPort: 8443 },
      close() {},
    })

    expect(registry.list()).toEqual([{
      uid: 'sleeping-web',
      target: { protocol: 'https', address: '127.0.0.1', port: 'auto', resolvedAddress: '127.0.0.1', resolvedPort: 8443 },
    }])
  })
})
