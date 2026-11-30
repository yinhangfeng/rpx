import { describe, expect, it } from 'bun:test'
import * as fsp from 'node:fs/promises'
import * as os from 'node:os'
import { join } from 'node:path'
import { descendantPids } from '../src/proc-tree'

async function procRoot(): Promise<string> {
  const root = await fsp.mkdtemp(join(os.tmpdir(), 'rpx-proctree-'))
  await fsp.mkdir(join(root, '10/task/10'), { recursive: true })
  await fsp.mkdir(join(root, '10/task/12'), { recursive: true })
  await fsp.mkdir(join(root, '11/task/11'), { recursive: true })
  await fsp.mkdir(join(root, '13/task/13'), { recursive: true })
  return root
}

describe('descendantPids', () => {
  it('always includes the root pid', async () => {
    const root = await procRoot()
    await fsp.writeFile(join(root, '10/task/10/children'), '')
    await fsp.writeFile(join(root, '10/task/12/children'), '')
    expect(await descendantPids(10, root).then(pids => pids.sort((a, b) => a - b))).toEqual([10])
    await fsp.rm(root, { recursive: true, force: true })
  })

  it('finds children reported by the thread-group leader', async () => {
    const root = await procRoot()
    await fsp.writeFile(join(root, '10/task/10/children'), '11')
    await fsp.writeFile(join(root, '10/task/12/children'), '')
    await fsp.writeFile(join(root, '11/task/11/children'), '')
    expect(await descendantPids(10, root).then(pids => pids.sort((a, b) => a - b))).toEqual([10, 11])
    await fsp.rm(root, { recursive: true, force: true })
  })

  it('finds children attached to a non-leader thread (pnpm 12 native launcher)', async () => {
    const root = await procRoot()
    // The kernel records the fork in the forking thread's children file;
    // the leader's file stays empty.
    await fsp.writeFile(join(root, '10/task/10/children'), '')
    await fsp.writeFile(join(root, '10/task/12/children'), '11')
    await fsp.writeFile(join(root, '11/task/11/children'), '13')
    await fsp.mkdir(join(root, '13/task/13'), { recursive: true })
    await fsp.writeFile(join(root, '13/task/13/children'), '')
    expect(await descendantPids(10, root).then(pids => pids.sort((a, b) => a - b))).toEqual([10, 11, 13])
    await fsp.rm(root, { recursive: true, force: true })
  })

  it('deduplicates children reported by multiple threads', async () => {
    const root = await procRoot()
    await fsp.writeFile(join(root, '10/task/10/children'), '11')
    await fsp.writeFile(join(root, '10/task/12/children'), '11')
    await fsp.writeFile(join(root, '11/task/11/children'), '')
    const pids = await descendantPids(10, root)
    expect(pids.filter(pid => pid === 11)).toHaveLength(1)
    await fsp.rm(root, { recursive: true, force: true })
  })
})
