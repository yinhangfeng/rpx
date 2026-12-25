import { describe, expect, it } from 'bun:test'
import * as fsp from 'node:fs/promises'
import * as os from 'node:os'
import { join } from 'node:path'
import { classifyHttpProbe, discoverChildHttpPorts, discoverChildHttpPortsDetailed } from '../src/socket-discovery'

describe('discoverChildHttpPorts', () => {
  it('finds only listening HTTP sockets owned by the process tree', async () => {
    const root = await fsp.mkdtemp(join(os.tmpdir(), 'rpx-proc-'))
    await fsp.mkdir(join(root, '10/task/10'), { recursive: true })
    await fsp.mkdir(join(root, '10/fd'), { recursive: true })
    await fsp.mkdir(join(root, '11/task/11'), { recursive: true })
    await fsp.mkdir(join(root, '11/fd'), { recursive: true })
    await fsp.mkdir(join(root, 'net'), { recursive: true })
    await fsp.writeFile(join(root, '10/task/10/children'), '11')
    await fsp.writeFile(join(root, '11/task/11/children'), '')
    await fsp.symlink('socket:[123]', join(root, '11/fd/5'), 'file')
    // Real /proc/net/tcp rows are positional and carry trailing columns after
    // the inode (index 9); the parser must not assume inode is the last field.
    await fsp.writeFile(join(root, 'net/tcp'), 'h\n   0: 0100007F:1389 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1001        0 123 1 0000000000000000 100 0 0 10 0\n', 'utf8')
    await fsp.writeFile(join(root, 'net/tcp6'), 'h\n', 'utf8')
    expect(await discoverChildHttpPorts(10, { procRoot: root, probe: async port => port === 5001 })).toEqual([5001])
    await fsp.rm(root, { recursive: true, force: true })
  })

  it('finds a listener owned by a child attached to a non-leader thread (pnpm 12 native launcher)', async () => {
    const root = await fsp.mkdtemp(join(os.tmpdir(), 'rpx-proc-'))
    // Multithreaded parent: threads 10 (leader) and 12. The forked child 11 is
    // recorded in the forking thread's children file, while the leader's is empty.
    await fsp.mkdir(join(root, '10/task/10'), { recursive: true })
    await fsp.mkdir(join(root, '10/task/12'), { recursive: true })
    await fsp.mkdir(join(root, '10/fd'), { recursive: true })
    await fsp.mkdir(join(root, '11/task/11'), { recursive: true })
    await fsp.mkdir(join(root, '11/fd'), { recursive: true })
    await fsp.mkdir(join(root, 'net'), { recursive: true })
    await fsp.writeFile(join(root, '10/task/10/children'), '')
    await fsp.writeFile(join(root, '10/task/12/children'), '11')
    await fsp.writeFile(join(root, '11/task/11/children'), '')
    await fsp.symlink('socket:[124]', join(root, '11/fd/5'), 'file')
    await fsp.writeFile(join(root, 'net/tcp'), 'h\n   0: 0100007F:138A 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1001        0 124 1 0000000000000000 100 0 0 10 0\n', 'utf8')
    await fsp.writeFile(join(root, 'net/tcp6'), 'h\n', 'utf8')
    expect(await discoverChildHttpPorts(10, { procRoot: root, probe: async port => port === 5002 })).toEqual([5002])
    await fsp.rm(root, { recursive: true, force: true })
  })

  describe('macOS ps/lsof backend', () => {
    // Injecting `runCommand` selects the macOS path regardless of host platform.
    const run = (psOut: string, lsofOut: string) => async (command: string): Promise<string> => {
      if (command === 'ps') return psOut
      if (command === 'lsof') return lsofOut
      throw new Error(`unexpected command ${command}`)
    }

    it('discovers a listener owned by a descendant process', async () => {
      const ps = '10 1\n11 10\n12 11\n99 1\n'
      // pid 12 (a grandchild of 10) owns the listener; pid 99 is unrelated.
      const lsof = 'p12\nf10\nn127.0.0.1:5173\np99\nf11\nn*:6000\n'
      expect(await discoverChildHttpPorts(10, {
        runCommand: run(ps, lsof), probe: async () => true,
      })).toEqual([5173])
    })

    it('ignores ports owned by processes outside the tree and dedupes', async () => {
      const ps = '10 1\n11 10\n'
      const lsof = 'p11\nf10\nn*:8080\nf11\nn[::1]:8080\np50\nf3\nn127.0.0.1:9999\n'
      expect(await discoverChildHttpPorts(10, {
        runCommand: run(ps, lsof), probe: async () => true,
      })).toEqual([8080])
    })

    it('drops candidates that fail the HTTP probe', async () => {
      const ps = '10 1\n11 10\n'
      const lsof = 'p11\nf10\nn*:5173\nf11\nn*:5999\n'
      expect(await discoverChildHttpPorts(10, {
        runCommand: run(ps, lsof), probe: async port => port === 5173,
      })).toEqual([5173])
    })

    it('probes a bodyless response without requiring a body reader', async () => {
      const empty = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response(null, { status: 204 }) })
      try {
        const ps = '10 1\n11 10\n'
        const found = await discoverChildHttpPortsDetailed(10, {
          runCommand: run(ps, `p11\nf10\nn127.0.0.1:${empty.port}\n`),
          probeRetryDelayMs: 0,
        })
        expect(found).toEqual([{ port: empty.port!, kind: 'other' }])
      }
      finally {
        empty.stop(true)
      }
    })
  })
})

describe('upstream classification', () => {
  it('treats an HTML root document as the app', () => {
    expect(classifyHttpProbe({ status: 200, contentType: 'text/html; charset=utf-8', html: true })).toBe('web')
    expect(classifyHttpProbe({ status: 302, contentType: '', html: true })).toBe('web')
  })

  it('recognizes JSON roots and auxiliary servers', () => {
    expect(classifyHttpProbe({ status: 200, contentType: 'application/json', html: false })).toBe('json')
    expect(classifyHttpProbe({ status: 400, contentType: 'text/plain', html: false })).toBe('other')
    expect(classifyHttpProbe({ status: 500, contentType: 'text/html', html: true })).toBe('other')
  })

  it('retries a failed probe once before classifying the listener', async () => {
    const root = await fsp.mkdtemp(join(os.tmpdir(), 'rpx-proc-'))
    await fsp.mkdir(join(root, '10/task/10'), { recursive: true })
    await fsp.mkdir(join(root, '10/fd'), { recursive: true })
    await fsp.mkdir(join(root, 'net'), { recursive: true })
    await fsp.writeFile(join(root, '10/task/10/children'), '')
    await fsp.symlink('socket:[123]', join(root, '10/fd/5'), 'file')
    await fsp.writeFile(join(root, 'net/tcp'), 'h\n   0: 0100007F:1389 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1001        0 123 1 0000000000000000 100 0 0 10 0\n', 'utf8')
    await fsp.writeFile(join(root, 'net/tcp6'), 'h\n', 'utf8')
    let calls = 0
    const found = await discoverChildHttpPortsDetailed(10, {
      procRoot: root,
      probeRetryDelayMs: 1,
      probeDetail: async () => (++calls === 1
        ? null
        : { status: 200, contentType: 'application/json', html: false }),
    })
    expect(calls).toBe(2)
    expect(found).toEqual([{ port: 5001, kind: 'json' }])
    await fsp.rm(root, { recursive: true, force: true })
  })

  it('returns every candidate port with its classification, sorted', async () => {
    const root = await fsp.mkdtemp(join(os.tmpdir(), 'rpx-proc-'))
    await fsp.mkdir(join(root, '10/task/10'), { recursive: true })
    await fsp.mkdir(join(root, '10/fd'), { recursive: true })
    await fsp.mkdir(join(root, '11/task/11'), { recursive: true })
    await fsp.mkdir(join(root, '11/fd'), { recursive: true })
    await fsp.mkdir(join(root, 'net'), { recursive: true })
    await fsp.writeFile(join(root, '10/task/10/children'), '11')
    await fsp.writeFile(join(root, '11/task/11/children'), '')
    await fsp.symlink('socket:[123]', join(root, '11/fd/5'), 'file')
    await fsp.symlink('socket:[124]', join(root, '11/fd/6'), 'file')
    await fsp.writeFile(join(root, 'net/tcp'), 'h\n   0: 0100007F:1F40 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1001        0 123 1 0000000000000000 100 0 0 10 0\n   0: 0100007F:162E 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1001        0 124 1 0000000000000000 100 0 0 10 0\n', 'utf8')
    await fsp.writeFile(join(root, 'net/tcp6'), 'h\n', 'utf8')
    const found = await discoverChildHttpPortsDetailed(10, {
      procRoot: root,
      probeDetail: async (port) => {
        if (port === 8000)
          return { status: 200, contentType: 'text/html', html: true }
        if (port === 5678)
          return { status: 400, contentType: 'text/plain', html: false }
        return null
      },
    })
    expect(found).toEqual([{ port: 5678, kind: 'other' }, { port: 8000, kind: 'web' }])
    await fsp.rm(root, { recursive: true, force: true })
  })

  it('never reports unprobed TCP listeners through the public HTTP-port API', async () => {
    const root = await fsp.mkdtemp(join(os.tmpdir(), 'rpx-proc-'))
    await fsp.mkdir(join(root, '10/task/10'), { recursive: true })
    await fsp.mkdir(join(root, '10/fd'), { recursive: true })
    await fsp.mkdir(join(root, 'net'), { recursive: true })
    await fsp.writeFile(join(root, '10/task/10/children'), '')
    await fsp.symlink('socket:[123]', join(root, '10/fd/5'), 'file')
    await fsp.writeFile(join(root, 'net/tcp'), 'h\n   0: 0100007F:1F40 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1001        0 123 1 0000000000000000 100 0 0 10 0\n', 'utf8')
    await fsp.writeFile(join(root, 'net/tcp6'), 'h\n', 'utf8')
    expect(await discoverChildHttpPorts(10, { procRoot: root, probeDetail: async () => null })).toEqual([])
    await fsp.rm(root, { recursive: true, force: true })
  })

  it('keeps listeners as unclassified candidates when every probe fails', async () => {
    const root = await fsp.mkdtemp(join(os.tmpdir(), 'rpx-proc-'))
    await fsp.mkdir(join(root, '10/task/10'), { recursive: true })
    await fsp.mkdir(join(root, '10/fd'), { recursive: true })
    await fsp.mkdir(join(root, 'net'), { recursive: true })
    await fsp.writeFile(join(root, '10/task/10/children'), '')
    await fsp.symlink('socket:[123]', join(root, '10/fd/5'), 'file')
    await fsp.writeFile(join(root, 'net/tcp'), 'h\n   0: 0100007F:1F40 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1001        0 123 1 0000000000000000 100 0 0 10 0\n', 'utf8')
    await fsp.writeFile(join(root, 'net/tcp6'), 'h\n', 'utf8')
    const found = await discoverChildHttpPortsDetailed(10, { procRoot: root, probeDetail: async () => null })
    expect(found).toEqual([{ port: 8000, kind: 'other', probed: false }])
    await fsp.rm(root, { recursive: true, force: true })
  })
})
