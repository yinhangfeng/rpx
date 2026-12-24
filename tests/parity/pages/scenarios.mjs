//! The page fixtures and the exact requests compared for each one.
//!
//! Every scenario renders one page in one state, through both implementations,
//! from the same fixture — same ports, same project directory, same registry — so
//! the only variable left is the code that produced the response body.
//!
//! Requests are plain HTTP: the pages are server-rendered templates, so the body
//! *is* the artifact. Nothing here needs a browser, and nothing here looks at
//! pixels.

import { dashboardConfig } from '../browser/lib/sandbox.mjs'

/** Management-console config used by the console scenarios. */
function writeConfig(sandbox, { maxAutoStartServices = 3, startupTimeoutMs = 8000 } = {}) {
  const base = dashboardConfig({ dashboardPort: sandbox.dashboardPort })
  sandbox.writeJson('state/config.json', {
    ...base,
    daemon: { ...base.daemon, maxAutoStartServices, startupTimeoutMs },
  })
}

/**
 * A dev server that answers HTTP and prints nothing.
 *
 * The running/starting fixtures must not put *probe* traffic in their own log:
 * the two daemons probe for readiness differently (DIV-003), so an access log
 * would make the panel depend on how many probe rounds readiness took.
 */
function quietServer(sandbox, rel = 'project/serve.py') {
  sandbox.write(rel, [
    'import http.server, sys',
    'class Quiet(http.server.SimpleHTTPRequestHandler):',
    '    def log_message(self, *args):',
    '        pass',
    "http.server.ThreadingHTTPServer(('127.0.0.1', int(sys.argv[1])), Quiet).serve_forever()",
    '',
  ].join('\n'))
  return ['python3', rel.replace('project/', ''), String(sandbox.listenPortStart + 10)]
}

/**
 * Register the fixture service on its own listener port, without spawning it.
 *
 * The listener is what serves the per-site panel, and it is bound before any
 * child process exists — that is why the panel is reachable in every lifecycle
 * state.
 */
async function register(sandbox, command) {
  sandbox.writeJson('project/package.json', { name: 'app', private: true })
  const result = await sandbox.cli([
    'register',
    '--cwd', sandbox.project,
    '--id', 'app',
    '--listen-port', String(sandbox.listenPortStart),
    '--listen-address', '127.0.0.1',
    '--listen-protocol', 'http',
    '--skip-spawn',
    '--json',
    '--',
    ...command,
  ])
  if (result.code !== 0)
    throw new Error(`register failed: ${result.stderr || result.stdout}`)
}

/** Poll the console's status document until the fixture service reaches `state`. */
async function waitForState(sandbox, state, { timeoutMs = 30_000, id = 'app' } = {}) {
  const deadline = Date.now() + timeoutMs
  let last = 'no answer'
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${sandbox.dashboardURL}/status.json`)
      const body = await response.json()
      const service = (body.services ?? []).find(candidate => candidate.id === id)
      last = service?.state ?? 'no service'
      if (last === state)
        return
    }
    catch (error) {
      last = error.message
    }
    await new Promise(done => setTimeout(done, 100))
  }
  throw new Error(`service never reached state ${state} (last ${last})`)
}

/**
 * Fill the auto-start budget: register and start one service, so a second
 * sleeping site hits the cap.
 *
 * `daemon.maxAutoStartServices: 0` disables the cap rather than blocking
 * everything, so the paused state needs a limit that is actually reached.
 */
async function registerBusy(sandbox) {
  sandbox.writeJson('project/busy/package.json', { name: 'busy', private: true })
  sandbox.write( 'project/busy/serve.py', [
    'import http.server, sys',
    'class Quiet(http.server.SimpleHTTPRequestHandler):',
    '    def log_message(self, *args):',
    '        pass',
    "http.server.ThreadingHTTPServer(('127.0.0.1', int(sys.argv[1])), Quiet).serve_forever()",
    '',
  ].join('\n'))
  const result = await sandbox.cli([
    'register',
    '--cwd', `${sandbox.project}/busy`,
    '--id', 'busy',
    '--listen-port', String(sandbox.listenPortStart + 20),
    '--listen-address', '127.0.0.1',
    '--listen-protocol', 'http',
    '--skip-spawn',
    '--json',
    '--',
    'python3', 'serve.py', String(sandbox.listenPortStart + 30),
  ])
  if (result.code !== 0)
    throw new Error(`register failed: ${result.stderr || result.stdout}`)
}

/** Use up the auto-start budget so the target site reports the pause page. */
async function fillAutoStartBudget(sandbox) {
  await sandbox.cliOk(['start', 'busy'])
  await waitForState(sandbox, 'running', { id: 'busy' })
}

/** Panel URL: the service's own listener, not the shared gateway. */
const panelURL = sandbox => `http://127.0.0.1:${sandbox.listenPortStart}/__rpx__/`

/**
 * A plain (non-dashboard) path on the service's own listener.
 *
 * The dedicated listener answers `/__rpx__` with the panel and everything else
 * with the lifecycle response for this one service: a boot-mode panel for an HTML
 * navigation, and the plain 503/502 splash for XHR/fetch callers. Reaching the
 * splashes here keeps the comparison off the shared :80/:443 gateway, which this
 * sandbox cannot bind.
 */
const serviceURL = (sandbox, path) => `http://127.0.0.1:${sandbox.listenPortStart}${path}`

/**
 * One scenario: a fixture, then the requests whose responses are compared.
 *
 * `fixture` runs before the daemon starts (config, registry, project files);
 * `prepare` runs after it is up (start a service, wait for a lifecycle state) so
 * a request lands in a stable state instead of racing the boot.
 */
export const SCENARIOS = [
  {
    name: 'global-empty',
    title: 'global console, no services',
    async fixture(sandbox) {
      writeConfig(sandbox)
    },
    requests: [{ name: 'dashboard', url: sandbox => `${sandbox.dashboardURL}/` }],
  },
  {
    name: 'global-sleeping',
    title: 'global console with a sleeping service',
    async fixture(sandbox) {
      writeConfig(sandbox)
      await register(sandbox, quietServer(sandbox))
    },
    requests: [{ name: 'dashboard', url: sandbox => `${sandbox.dashboardURL}/` }],
  },
  {
    name: 'global-running',
    title: 'global console with a running service',
    async fixture(sandbox) {
      writeConfig(sandbox)
      await register(sandbox, quietServer(sandbox))
    },
    async prepare(sandbox) {
      await sandbox.cliOk(['start', 'app'])
      await waitForState(sandbox, 'running')
    },
    requests: [{ name: 'dashboard', url: sandbox => `${sandbox.dashboardURL}/` }],
  },
  {
    name: 'site-sleeping',
    title: 'site panel, sleeping',
    async fixture(sandbox) {
      writeConfig(sandbox)
      await register(sandbox, quietServer(sandbox))
    },
    requests: [{ name: 'panel', url: sandbox => panelURL(sandbox) }],
  },
  {
    name: 'site-running',
    title: 'site panel, running',
    async fixture(sandbox) {
      writeConfig(sandbox)
      await register(sandbox, quietServer(sandbox))
    },
    async prepare(sandbox) {
      await sandbox.cliOk(['start', 'app'])
      await waitForState(sandbox, 'running')
    },
    requests: [{ name: 'panel', url: sandbox => panelURL(sandbox) }],
  },
  {
    name: 'site-failed',
    title: 'site panel, failed',
    async fixture(sandbox) {
      writeConfig(sandbox)
      await register(sandbox, ['sh', '-c', 'echo boom >&2; exit 7'])
    },
    async prepare(sandbox) {
      // The start fails by design; the panel has to report why.
      await sandbox.cli(['start', 'app'])
      await waitForState(sandbox, 'failed')
    },
    requests: [{ name: 'panel', url: sandbox => panelURL(sandbox) }],
  },
  {
    name: 'site-starting',
    title: 'site panel, starting',
    async fixture(sandbox) {
      writeConfig(sandbox, { startupTimeoutMs: 20_000 })
      const server = quietServer(sandbox)
      // Long enough that both sides are still inside the boot window when the
      // request lands, whatever their readiness-probe cadence.
      await register(sandbox, ['sh', '-c', `echo booting >&2; sleep 12; exec ${server.join(' ')}`])
    },
    async prepare(sandbox) {
      // Do not await the start: the panel is captured inside the boot window.
      void sandbox.cli(['start', 'app']).catch(() => {})
      await waitForState(sandbox, 'starting')
    },
    requests: [{ name: 'panel', url: sandbox => panelURL(sandbox) }],
  },
  {
    name: 'boot-panel-starting',
    title: 'boot-mode panel served by the gateway, starting',
    async fixture(sandbox) {
      writeConfig(sandbox, { startupTimeoutMs: 20_000 })
      const server = quietServer(sandbox)
      await register(sandbox, ['sh', '-c', `echo booting >&2; sleep 12; exec ${server.join(' ')}`])
    },
    async prepare(sandbox) {
      void sandbox.cli(['start', 'app']).catch(() => {})
      await waitForState(sandbox, 'starting')
    },
    requests: [{
      name: 'boot-panel',
      // A browser navigation: `Accept: text/html` is what selects the panel over
      // the plain splash.
      headers: { accept: 'text/html' },
      url: sandbox => serviceURL(sandbox, '/'),
    }],
  },
  {
    name: 'boot-panel-failed',
    title: 'boot-mode panel served by the gateway, failed',
    async fixture(sandbox) {
      writeConfig(sandbox)
      await register(sandbox, ['sh', '-c', 'echo boom >&2; exit 7'])
    },
    async prepare(sandbox) {
      await sandbox.cli(['start', 'app'])
      await waitForState(sandbox, 'failed')
    },
    requests: [{
      name: 'boot-panel',
      headers: { accept: 'text/html' },
      url: sandbox => serviceURL(sandbox, '/'),
    }],
  },
  {
    name: 'splash-starting',
    title: 'plain starting splash (non-HTML request)',
    async fixture(sandbox) {
      writeConfig(sandbox, { startupTimeoutMs: 20_000 })
      const server = quietServer(sandbox)
      await register(sandbox, ['sh', '-c', `echo booting >&2; sleep 12; exec ${server.join(' ')}`])
    },
    async prepare(sandbox) {
      void sandbox.cli(['start', 'app']).catch(() => {})
      await waitForState(sandbox, 'starting')
    },
    requests: [{
      name: 'splash',
      // Not an HTML navigation: fetch/XHR callers get the splash, never the panel.
      headers: { accept: '*/*' },
      url: sandbox => serviceURL(sandbox, '/api/thing'),
    }],
  },
  {
    name: 'splash-failed',
    title: 'plain failure splash (non-HTML request)',
    async fixture(sandbox) {
      writeConfig(sandbox)
      await register(sandbox, ['sh', '-c', 'echo boom >&2; exit 7'])
    },
    async prepare(sandbox) {
      await sandbox.cli(['start', 'app'])
      await waitForState(sandbox, 'failed')
    },
    requests: [{
      name: 'splash',
      headers: { accept: '*/*' },
      url: sandbox => serviceURL(sandbox, '/api/thing'),
    }],
  },
  {
    name: 'splash-paused',
    title: 'auto-start paused splash (non-HTML request)',
    async fixture(sandbox) {
      // A cap of one, already used by `busy`, so `app` reports the pause page
      // instead of booting.
      writeConfig(sandbox, { maxAutoStartServices: 1 })
      await register(sandbox, quietServer(sandbox))
      await registerBusy(sandbox)
    },
    async prepare(sandbox) {
      await fillAutoStartBudget(sandbox)
    },
    requests: [{
      name: 'splash',
      headers: { accept: '*/*' },
      url: sandbox => serviceURL(sandbox, '/api/thing'),
    }],
  },
  {
    name: 'boot-panel-paused',
    title: 'boot-mode panel served by the gateway, auto-start paused',
    async fixture(sandbox) {
      writeConfig(sandbox, { maxAutoStartServices: 1 })
      await register(sandbox, quietServer(sandbox))
      await registerBusy(sandbox)
    },
    async prepare(sandbox) {
      await fillAutoStartBudget(sandbox)
    },
    requests: [{
      name: 'boot-panel',
      headers: { accept: 'text/html' },
      url: sandbox => serviceURL(sandbox, '/'),
    }],
  },
  {
    name: 'trust-page',
    title: 'trust instructions page',
    async fixture(sandbox) {
      writeConfig(sandbox)
    },
    requests: [{ name: 'trust', url: sandbox => `${sandbox.dashboardURL}/trust` }],
  },
  {
    name: 'ca-cert',
    title: 'CA certificate download',
    async fixture(sandbox) {
      writeConfig(sandbox)
    },
    requests: [{ name: 'ca', url: sandbox => `${sandbox.dashboardURL}/ca.crt` }],
  },
]