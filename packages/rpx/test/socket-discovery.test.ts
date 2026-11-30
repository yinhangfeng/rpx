import { describe, expect, it } from 'bun:test'
import * as fsp from 'node:fs/promises'
import * as os from 'node:os'
import { join } from 'node:path'
import { discoverChildHttpPorts } from '../src/socket-discovery'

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
})
