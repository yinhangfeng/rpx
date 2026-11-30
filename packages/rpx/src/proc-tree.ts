import * as fsp from 'node:fs/promises'
import { join } from 'node:path'

/**
 * PIDs of a process and all its descendants (Linux `/proc`).
 *
 * A forked/cloned child is not necessarily reported by the parent's
 * thread-group leader: the kernel records it in the `children` file of
 * whichever thread performed the fork (e.g. Bun-compiled, multithreaded
 * binaries such as pnpm 12's native launcher). Reading only the leader's
 * `children` file therefore hides the whole subtree; scan the `children`
 * file of every thread in `task` instead.
 */
export async function descendantPids(rootPid: number, procRoot = '/proc'): Promise<number[]> {
  const seen = new Set<number>()
  const queue = [rootPid]
  while (queue.length) {
    const pid = queue.shift()!
    if (seen.has(pid))
      continue
    seen.add(pid)
    const taskDir = join(procRoot, String(pid), 'task')
    const tids = await fsp.readdir(taskDir).catch(() => [String(pid)])
    for (const tid of tids) {
      const raw = await fsp.readFile(join(taskDir, tid, 'children'), 'utf8').catch(() => '')
      for (const child of raw.trim().split(/\s+/).filter(Boolean).map(Number)) {
        if (!seen.has(child))
          queue.push(child)
      }
    }
  }
  return [...seen]
}
