//! One isolated rpx installation per (scenario, side).
//!
//! Same layout the differential harness uses: an isolated `HOME` so
//! `~/.stacks/rpx` is private, a `project` working directory for CLI steps and
//! no inherited environment beyond `PATH` — otherwise a developer's real
//! daemon, config or registry would leak into the comparison.

import { spawn } from 'node:child_process'
import { createServer } from 'node:net'
import { mkdirSync, readdirSync, readFileSync, readlinkSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { baselineCli, rustBinary, workRoot } from './paths.mjs'
import { freePort, portRange } from './ports.mjs'

/** The two implementations, addressed the way artifacts and logs name them. */
export const SIDES = ['ts', 'rust']

/** Site hostname every fixture registers and the browser is told to resolve. */
export const SITE_HOST = 'web.test'

/**
 * Base environment for a CLI child.
 *
 * Mirrors `runner::run_process`: the child sees a fresh environment so nothing
 * from the developer's shell (an `RPX_*` variable, a `NO_COLOR`, a proxy) can
 * change behaviour between the two sides.
 */
function childEnv(home) {
  return {
    // bun blocks for ~10s (sometimes 40s) populating a cold install cache in a
    // fresh `HOME`, which is longer than any sane startup budget and unrelated
    // to what the suite tests. One shared cache directory is warmed once by the
    // global setup; `HOME` stays isolated so rpx state is still private.
    BUN_INSTALL_CACHE_DIR: join(workRoot, 'bun-cache'),
    PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
    HOME: home,
    TMPDIR: join(home, 'tmp'),
    LANG: 'C.UTF-8',
    LC_ALL: 'C.UTF-8',
    NO_COLOR: '1',
    CLICOLOR: '0',
    TERM: 'dumb',
    CI: '1',
  }
}

/** Run one CLI invocation and collect its output. */
function runCli(side, home, cwd, args, { timeoutMs = 60_000 } = {}) {
  const program = side === 'ts' ? 'bun' : rustBinary
  const prefix = side === 'ts' ? [baselineCli] : []
  return new Promise((resolvePromise, reject) => {
    const child = spawn(program, [...prefix, ...args], {
      cwd,
      env: childEnv(home),
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      reject(new Error(`${side} \`${args.join(' ')}\` timed out after ${timeoutMs}ms\n${stdout}\n${stderr}`))
    }, timeoutMs)
    child.stdout.on('data', chunk => { stdout += chunk })
    child.stderr.on('data', chunk => { stderr += chunk })
    child.once('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
    // Resolve on `exit`, not `close`: anything the CLI detaches (the rpx daemon
    // itself) inherits the write end of these pipes, so waiting for EOF would
    // wait for the daemon to die. Output the child wrote before exiting is kept;
    // a short grace lets the last chunk arrive.
    let settled = false
    const settle = (code) => {
      if (settled)
        return
      settled = true
      clearTimeout(timer)
      setTimeout(() => {
        child.stdout?.destroy()
        child.stderr?.destroy()
        resolvePromise({ code, stdout, stderr })
      }, 50)
    }
    child.once('exit', settle)
  })
}

/**
 * SIGKILL every process whose command line mentions `marker`.
 *
 * A daemon outlives the test that started it if its pid file is deleted with
 * the sandbox (or if `daemon:stop` fails), and then it keeps listening: the next
 * scenario's daemon walks to a neighbouring port while the browser still talks
 * to the old one, and the two sides render different numbers. Matching on the
 * sandbox path finds those orphans even after their state directory is gone.
 */
export function killProcessesMentioning(marker) {
  if (!marker)
    return 0
  let killed = 0
  for (const entry of readdirSync('/proc')) {
    if (!/^\d+$/.test(entry))
      continue
    const pid = Number.parseInt(entry, 10)
    if (pid === process.pid)
      continue
    let command = ''
    try {
      command = readFileSync(`/proc/${entry}/cmdline`, 'utf8').replaceAll('\0', ' ')
    }
    catch {
      continue
    }
    let cwd = ''
    try {
      cwd = readlinkSync(`/proc/${entry}/cwd`)
    }
    catch {
      continue
    }
    const underRoot = cwd === marker || cwd.startsWith(`${marker}/`)
    let env = ''
    try {
      env = readFileSync(`/proc/${entry}/environ`, 'utf8')
    }
    catch {
      continue
    }
    const inheritedHome = env.includes(`HOME=${marker}/home\0`)
    if (!command.includes(marker) && !underRoot && !inheritedHome)
      continue
    if (!underRoot && !inheritedHome && !/rpx|daemon|cli\.ts/.test(command))
      continue
    try {
      process.kill(pid, 'SIGKILL')
      killed++
    }
    catch {
      // Already gone.
    }
  }
  return killed
}

/** One side's throw-away installation. */
export class Sandbox {
  constructor(side, root) {
    this.side = side
    this.root = root
    this.home = join(root, 'home')
    this.project = join(root, 'project')
    this.state = join(this.home, '.stacks', 'rpx')
    this.dashboardPort = null
    this.httpPort = null
    this.daemonStarted = false
  }

  /**
   * Create the directory layout, replacing anything a previous run left.
   *
   * `ports` is shared between the two sides on purpose: they run in sequence, so
   * the same numbers can be handed to both, and then a rendered URL
   * (`http://127.0.0.1:41234`) is identical on both sides instead of differing
   * by a digit count in the middle of a paragraph.
   */
  static create(side, label, ports = {}) {
    const root = join(workRoot, 'work', label, side)
    // Kill before wiping: a daemon from an earlier run still holds this path's
    // ports and registry, and its pid file is about to be deleted with the tree.
    killProcessesMentioning(root)
    rmSync(root, { recursive: true, force: true })
    const sandbox = new Sandbox(side, root)
    // The project directory is shared across sides on purpose: it is the value
    // the console prints (`cwd`), and a per-side path would make every row a
    // difference for a reason that has nothing to do with the two daemons.
    sandbox.project = join(workRoot, 'project', label)
    // The TS side always runs first, so it owns the wipe: a stale file from an
    // earlier run must not be served by this run's upstream.
    if (side === 'ts')
      rmSync(sandbox.project, { recursive: true, force: true })
    sandbox.dashboardPort = ports.dashboardPort ?? null
    sandbox.httpPort = ports.httpPort ?? null
    sandbox.listenPortStart = ports.listenPortStart ?? null
    for (const dir of [sandbox.home, sandbox.project, sandbox.state, join(sandbox.home, 'tmp')])
      mkdirSync(dir, { recursive: true })
    return sandbox
  }

  /** Write a sandbox-relative fixture file (`state/config.json`, ...). */
  write(relative, content) {
    const base = relative.startsWith('state/')
      ? this.state
      : relative.startsWith('project/')
        ? this.project
        : relative.startsWith('home/')
          ? this.home
          : null
    if (!base)
      throw new Error(`fixture path \`${relative}\` needs a state/, project/ or home/ prefix`)
    const target = join(base, relative.slice(relative.indexOf('/') + 1))
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, content)
    return target
  }

  /** Write a JSON fixture with two-space indentation. */
  writeJson(relative, value) {
    return this.write(relative, `${JSON.stringify(value, null, 2)}\n`)
  }

  /** Register one persistent record, exactly as `rpx register` would. */
  writeRecord(uid, record) {
    this.writeJson(`state/registry.d/${uid}.json`, { uid, ...record })
  }

  /** Run a CLI subcommand against this installation. */
  cli(args, options) {
    return runCli(this.side, this.home, this.project, args, options)
  }

  /** Run a CLI subcommand that must succeed, keeping its output for messages. */
  async cliOk(args, options) {
    const result = await this.cli(args, options)
    if (result.code !== 0)
      throw new Error(`${this.side} \`${args.join(' ')}\` exited ${result.code}\n${result.stdout}\n${result.stderr}`)
    return result
  }

  /**
   * Reserve the ports this side will use.
   *
   * Called before fixtures are written, because the config has to name the
   * management port the daemon will bind.
   */
  async reserve() {
    this.dashboardPort = this.dashboardPort ?? await freePort()
    this.httpPort = this.httpPort ?? await freePort()
    this.listenPortStart = this.listenPortStart ?? await portRange()
    return { dashboardPort: this.dashboardPort, httpPort: this.httpPort, listenPortStart: this.listenPortStart }
  }

  /**
   * Start the daemon with a management console on a reserved port.
   *
   * `httpPort` is explicit rather than `0`: the browser has to reach the
   * gateway directly and both sides must be told the same number, otherwise the
   * status document would only tell the test what the implementation chose.
   */
  async startDaemon({ dashboardURL, statusPath = '/status.json' } = {}) {
    await this.reserve()
    const listenPortStart = this.listenPortStart
    await this.cliOk([
      'daemon:start',
      '--http-port', String(this.httpPort),
      '--https-port', '0',
      '--hostname', '127.0.0.1',
      '--listen-port-start', String(listenPortStart),
    ])
    this.daemonStarted = true
    // The daemon may walk to the next port when the configured one is still in
    // TIME_WAIT from the other side, so trust the document it wrote over the
    // number we asked for.
    this.dashboardPort = boundManagementPort(this.state) ?? this.dashboardPort
    const url = dashboardURL ?? `http://127.0.0.1:${this.dashboardPort}`
    await waitForHttp(`${url}${statusPath}`, { timeoutMs: 30_000 })
    return { dashboardPort: this.dashboardPort, httpPort: this.httpPort }
  }

  /** Stop the daemon; safe to call when it never started. */
  async stopDaemon() {
    if (!this.daemonStarted)
      return
    this.daemonStarted = false
    try {
      await this.cli(['daemon:stop'], { timeoutMs: 30_000 })
    }
    catch {
      // A daemon that already exited is not a comparison failure.
    }
    // Do not hand the next side a port that is still bound: it would walk to
    // the next one and the two sides would then render different numbers.
    if (this.dashboardPort)
      await waitForPortFree(this.dashboardPort)
    if (this.httpPort)
      await waitForPortFree(this.httpPort)
    // Belt and braces: a daemon that survived `daemon:stop` would keep holding
    // the registry and the ports of the next scenario.
    this.killDaemon()
  }

  /** SIGKILL whatever pid the daemon recorded, if it is still alive. */
  killDaemon() {
    try {
      const pid = Number.parseInt(readFileSync(join(this.state, 'daemon.pid'), 'utf8').trim(), 10)
      if (Number.isFinite(pid) && pid > 0)
        process.kill(pid, 'SIGKILL')
    }
    catch {
      // No pid file, or the process is already gone.
    }
  }

  /** Origin of the management console for this side. */
  get dashboardURL() {
    return `http://127.0.0.1:${this.dashboardPort}`
  }

  /** Origin of the gateway, addressed by the fixture site's hostname. */
  get siteURL() {
    return `http://${SITE_HOST}:${this.httpPort}`
  }
}

/** Management port actually bound, as recorded in `dashboard.json`. */
function boundManagementPort(stateDir) {
  try {
    const document = JSON.parse(readFileSync(join(stateDir, 'dashboard.json'), 'utf8'))
    return document?.management?.port ?? null
  }
  catch {
    return null
  }
}

/** Wait until nothing listens on `port` any more. */
export async function waitForPortFree(port, { timeoutMs = 15_000 } = {}) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const free = await new Promise((done) => {
      const server = createServer()
      server.once('error', () => done(false))
      server.listen(port, '127.0.0.1', () => server.close(() => done(true)))
    })
    if (free)
      return true
    await new Promise(done => setTimeout(done, 50))
  }
  return false
}

/** Poll a URL until it answers, sleeping between attempts. */
export async function waitForHttp(url, { timeoutMs = 20_000, intervalMs = 100 } = {}) {
  const deadline = Date.now() + timeoutMs
  let lastError
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url, { redirect: 'manual' })
      await response.arrayBuffer()
      return response
    }
    catch (error) {
      lastError = error
      await new Promise(done => setTimeout(done, intervalMs))
    }
  }
  throw new Error(`${url} never answered within ${timeoutMs}ms: ${lastError?.message ?? 'no error'}`)
}

/** The management-console config every dashboard scenario starts from. */
export function dashboardConfig({ dashboardPort, tailLines = 20, extra = {} }) {
  return {
    dashboard: {
      sitePath: '/__rpx__',
      management: { enabled: true, host: '127.0.0.1', port: dashboardPort },
      tailLines,
    },
    daemon: {
      httpPort: 0,
      httpsPort: 0,
      startupTimeoutMs: 8000,
      checkCwdOnIdle: false,
      reapIdleDefinitions: false,
      maxAutoStartServices: 3,
    },
    ...extra,
  }
}