//! Port allocation shared by every scenario.
//!
//! Specs never hard-code a port: the suite runs next to `just parity-all` and
//! the developer's own daemons, so two runs must not collide. Each scenario
//! reserves what it needs up front and hands the same numbers to both sides
//! (the sides use them in turn, never at the same time).

import { createServer } from 'node:net'

/** Bind port 0 on loopback and return the port the kernel picked. */
export async function freePort() {
  const server = createServer()
  await new Promise((done, fail) => {
    server.once('error', fail)
    server.listen(0, '127.0.0.1', done)
  })
  const { port } = server.address()
  await new Promise(done => server.close(done))
  return port
}

/** Ask the kernel whether one port can be bound on loopback right now. */
async function bindable(port) {
  const server = createServer()
  try {
    await new Promise((done, fail) => {
      server.once('error', fail)
      server.listen(port, '127.0.0.1', done)
    })
    return true
  }
  catch {
    return false
  }
  finally {
    await new Promise(done => server.close(done))
  }
}

/**
 * A block of consecutive ports for the runtime's `listenPortStart`.
 *
 * Scans below the ephemeral range (which starts at 32768 on Linux) so the block
 * is not immediately taken by an outgoing connection, and tries several offsets
 * before giving up.
 */
export async function portRange(size = 40) {
  const lowest = 20_000
  const highest = 29_000 - size
  const offset = Math.floor(Math.random() * (highest - lowest))
  for (let attempt = 0; attempt < 200; attempt++) {
    const start = lowest + ((offset + attempt * 37) % (highest - lowest))
    let ok = true
    for (let step = 0; step < size && ok; step++)
      ok = await bindable(start + step)
    if (ok)
      return start
  }
  throw new Error('could not find a free consecutive port range')
}