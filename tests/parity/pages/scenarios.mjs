//! The page fixtures and the exact requests compared for each one.
//!
//! Every scenario renders one page in one state, through both implementations,
//! from the same fixture — same ports, same project directory, same registry — so
//! the only variable left is the code that produced the response body.
//!
//! Requests are plain HTTP: the pages are server-rendered templates, so the body
//! *is* the artifact. Nothing here needs a browser, and nothing here looks at
//! pixels.

import { appendFileSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { dashboardConfig } from '../browser/lib/sandbox.mjs'

/** Management-console config used by the console scenarios. */
/** A config with one persistent site per ref. */
function projectConfig(refs) {
  const sites = refs.map(ref => `    { ref: '${ref}', id: '${ref}', to: '${ref}.test', cwd: '.', command: ['python3', '-c', 'pass'] },`)
  return ['export default {', '  sites: [', ...sites, '  ],', '}', ''].join('\n')
}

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
 * The running/starting fixtures keep probe traffic out of their own log so the
 * panel does not depend on how many readiness rounds either side needed.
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


/** Flip `imgx` on a registry entry: the CLI has no flag, config batches do. */
function enableImgx(sandbox, id) {
  const dir = join(sandbox.state, 'registry.d')
  for (const file of readdirSync(dir)) {
    const path = join(dir, file)
    const record = JSON.parse(readFileSync(path, 'utf8'))
    if (record.id === id) {
      record.imgx = true
      writeFileSync(path, JSON.stringify(record))
      return
    }
  }
  throw new Error(`no record with id ${id}`)
}

/** A tiny upstream that serves one solid PNG and a text file. */
function imageServer(sandbox) {
  sandbox.write('project/serve-image.py', [
    'import base64, gzip, http.server, sys',
    "PNG = base64.b64decode('iVBORw0KGgoAAAANSUhEUgAAAAQAAAACCAYAAAB/qH1jAAAAEklEQVR4nGP4z8DwHxkzoAsAAA8hD/EEN8afAAAAAElFTkSuQmCC')",
    'class Handler(http.server.BaseHTTPRequestHandler):',
    '    def do_GET(self):',
    "        body, ctype = (PNG, 'image/png') if self.path.startswith('/logo.png') else (b'plain', 'text/plain')",
    "        encoding = None",
    "        if self.path.startswith('/gz.png'):",
    "            body, ctype, encoding = gzip.compress(PNG), 'image/png', 'gzip'",
    '        self.send_response(200)',
    "        self.send_header('content-type', ctype)",
    "        if encoding: self.send_header('content-encoding', encoding)",
    "        self.send_header('content-length', str(len(body)))",
    '        self.end_headers()',
    '        self.wfile.write(body)',
    '    def log_message(self, *args):',
    '        pass',
    "http.server.ThreadingHTTPServer(('127.0.0.1', int(sys.argv[1])), Handler).serve_forever()",
    '',
  ].join('\n'))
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

/** The uid of the record registered under `id`, read from the registry. */
function uidOf(sandbox, id) {
  const dir = join(sandbox.state, 'registry.d')
  for (const file of readdirSync(dir)) {
    const record = JSON.parse(readFileSync(join(dir, file), 'utf8'))
    if (record.id === id)
      return record.uid
  }
  throw new Error(`no record with id ${id}`)
}

/** A second managed record, so a dependency selector has a target. */
async function registerApi(sandbox) {
  sandbox.writeJson('project/api/package.json', { name: 'api', private: true })
  const result = await sandbox.cli([
    'register',
    '--cwd', `${sandbox.project}/api`,
    '--id', 'api',
    '--listen-port', String(sandbox.listenPortStart + 40),
    '--listen-address', '127.0.0.1',
    '--listen-protocol', 'http',
    '--skip-spawn',
    '--json',
    '--',
    'python3', '-c', 'pass',
  ])
  if (result.code !== 0)
    throw new Error(`register api failed: ${result.stderr || result.stdout}`)
}

/** Request headers a JSON API call carries. */
const JSON_HEADERS = { accept: 'application/json' }

/** A mutating panel request: the header the dashboard sends. */
const ACTION_HEADERS = { ...JSON_HEADERS, 'x-rpx-action': '1' }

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
  {
    name: 'site-api-sleeping',
    title: 'site panel JSON API, sleeping service',
    async fixture(sandbox) {
      writeConfig(sandbox)
      await register(sandbox, quietServer(sandbox))
      await registerApi(sandbox)
      // A log the panel can tail before the service ever started.
      sandbox.write('state/sites/' + uidOf(sandbox, 'app') + '.log', 'alpha\nbeta\n')
    },
    requests: [
      { name: 'status', headers: JSON_HEADERS, url: sandbox => `${panelURL(sandbox)}status.json` },
      { name: 'resources', headers: JSON_HEADERS, url: sandbox => `${panelURL(sandbox)}resources.json` },
      { name: 'deps-get', headers: JSON_HEADERS, url: sandbox => `${panelURL(sandbox)}deps` },
      { name: 'deps-no-header', method: 'POST', headers: JSON_HEADERS, body: () => JSON.stringify({ alias: 'db', selector: 'id:api' }), url: sandbox => `${panelURL(sandbox)}deps` },
      { name: 'deps-bad-alias', method: 'POST', headers: ACTION_HEADERS, body: () => JSON.stringify({ alias: 'bad alias', selector: 'id:api' }), url: sandbox => `${panelURL(sandbox)}deps` },
      { name: 'deps-config', method: 'POST', headers: ACTION_HEADERS, body: () => JSON.stringify({ alias: 'db', selector: 'config:../other.json' }), url: sandbox => `${panelURL(sandbox)}deps` },
      { name: 'deps-bind', method: 'POST', headers: ACTION_HEADERS, body: () => JSON.stringify({ alias: 'db', selector: 'id:api' }), url: sandbox => `${panelURL(sandbox)}deps` },
      { name: 'deps-same', method: 'POST', headers: ACTION_HEADERS, body: () => JSON.stringify({ alias: 'db', selector: 'id:api' }), url: sandbox => `${panelURL(sandbox)}deps` },
      { name: 'deps-unbind', method: 'POST', headers: ACTION_HEADERS, body: () => JSON.stringify({ alias: 'db', selector: '' }), url: sandbox => `${panelURL(sandbox)}deps` },
      { name: 'action-get', headers: JSON_HEADERS, url: sandbox => `${panelURL(sandbox)}action/start` },
      { name: 'action-no-header', method: 'POST', headers: JSON_HEADERS, url: sandbox => `${panelURL(sandbox)}action/start` },
      { name: 'action-unknown', method: 'POST', headers: ACTION_HEADERS, url: sandbox => `${panelURL(sandbox)}action/bogus` },
      { name: 'log-stream', stream: true, headers: { accept: 'text/event-stream' }, url: sandbox => `${panelURL(sandbox)}log` },
      {
        name: 'log-append',
        stream: true,
        headers: { accept: 'text/event-stream' },
        url: sandbox => `${panelURL(sandbox)}log`,
        // Appended after the stream connected: both tails poll at 250ms, so the
        // frame has to arrive inside the idle window the capture waits out.
        onConnect: (sandbox) => {
          const path = `${sandbox.state}/sites/${uidOf(sandbox, 'app')}.log`
          setTimeout(() => appendFileSync(path, 'gamma\n'), 100)
        },
      },
    ],
  },
  {
    name: 'global-multi',
    title: 'global console with two sleeping services',
    async fixture(sandbox) {
      writeConfig(sandbox)
      await register(sandbox, quietServer(sandbox))
      await registerApi(sandbox)
    },
    requests: [{ name: 'status', headers: JSON_HEADERS, url: sandbox => `${sandbox.dashboardURL}/status.json` }],
  },
  {
    name: 'project-open',
    title: 'project open redirect entry',
    async fixture(sandbox) {
      writeConfig(sandbox)
      await register(sandbox, quietServer(sandbox))
      await registerApi(sandbox)
      sandbox.write('project/rpx.config.ts', [
        'export default {',
        '  sites: [',
        "    { ref: 'app', id: 'app', to: 'app.test', cwd: '.', command: ['python3', '-c', 'pass'] },",
        "    { ref: 'api', id: 'api', to: 'api.test', cwd: '.', command: ['python3', '-c', 'pass'] },",
        '  ],',
        '}',
        '',
      ].join('\n'))
    },
    requests: (() => {
      const config = sandbox => encodeURIComponent(`${sandbox.project}/rpx.config.ts`)
      const open = (sandbox, suffix) => `${sandbox.dashboardURL}/open?path=${config(sandbox)}&${suffix}`
      return [
        { name: 'site-root', headers: JSON_HEADERS, url: sandbox => open(sandbox, 'ref=app') },
        { name: 'target', headers: JSON_HEADERS, url: sandbox => open(sandbox, `ref=app&target=${encodeURIComponent('/orders?status=open')}`) },
        { name: 'unknown-ref', headers: JSON_HEADERS, url: sandbox => open(sandbox, 'ref=missing') },
        { name: 'missing-ref', headers: JSON_HEADERS, url: sandbox => `${sandbox.dashboardURL}/open?path=${config(sandbox)}` },
        { name: 'bad-target', headers: JSON_HEADERS, url: sandbox => open(sandbox, 'ref=app&target=%2F%2Fevil.test%2Fx') },
        { name: 'unknown-query', headers: JSON_HEADERS, url: sandbox => open(sandbox, 'ref=app&embed=1') },
        { name: 'post', method: 'POST', headers: JSON_HEADERS, url: sandbox => open(sandbox, 'ref=app') },
        { name: 'bad-local', headers: JSON_HEADERS, url: sandbox => open(sandbox, 'ref=app&local=2') },
        { name: 'local-zero', headers: JSON_HEADERS, url: sandbox => open(sandbox, 'ref=app&local=0') },
        { name: 'root-outside', headers: JSON_HEADERS, url: sandbox => open(sandbox, 'ref=app&root=%2F') },
      ]
    })(),
  },
  {
    name: 'project-view-page',
    title: 'project service page, its assets and state',
    async fixture(sandbox) {
      writeConfig(sandbox)
      sandbox.write('project/rpx.config.ts', [
        'export default {',
        '  sites: [',
        "    { ref: 'app', id: 'app', to: 'app.test', cwd: '.', command: ['python3', '-c', 'pass'] },",
        "    { ref: 'api', id: 'api', to: 'api.test', cwd: '.', command: ['python3', '-c', 'pass'] },",
        '  ],',
        '}',
        '',
      ].join('\n'))
    },
    requests: (() => {
      const config = sandbox => encodeURIComponent(`${sandbox.project}/rpx.config.ts`)
      const view = (sandbox, suffix = '') => `${sandbox.dashboardURL}/config${suffix}?path=${config(sandbox)}`
      return [
        { name: 'page', headers: JSON_HEADERS, url: sandbox => view(sandbox) },
        { name: 'page-en-dark', headers: JSON_HEADERS, url: sandbox => `${view(sandbox)}&theme=dark&lang=en` },
        { name: 'page-embed', headers: JSON_HEADERS, url: sandbox => `${view(sandbox)}&embed=1` },
        { name: 'style', headers: JSON_HEADERS, url: sandbox => view(sandbox, '/style.css') },
        { name: 'client', headers: JSON_HEADERS, url: sandbox => view(sandbox, '/client.js') },
        { name: 'state', headers: JSON_HEADERS, url: sandbox => view(sandbox, '/state') },
      ]
    })(),
  },
  {
    name: 'project-view-refresh',
    title: 'project service page keeps cached definitions until refresh=1',
    async fixture(sandbox) {
      writeConfig(sandbox)
      sandbox.write('project/rpx.config.ts', projectConfig(['app']))
    },
    requests: (() => {
      const config = sandbox => encodeURIComponent(`${sandbox.project}/rpx.config.ts`)
      const view = (sandbox, suffix = '') => `${sandbox.dashboardURL}/config${suffix}?path=${config(sandbox)}`
      return [
        { name: 'state', headers: JSON_HEADERS, url: sandbox => view(sandbox, '/state') },
        {
          name: 'state-after-change',
          headers: JSON_HEADERS,
          before: sandbox => sandbox.write('project/rpx.config.ts', projectConfig(['app', 'api'])),
          url: sandbox => view(sandbox, '/state'),
        },
        { name: 'state-refresh', headers: JSON_HEADERS, url: sandbox => `${view(sandbox, '/state')}&refresh=1` },
      ]
    })(),
  },
  {
    name: 'project-view-state',
    title: 'project service page state with registered services',
    async fixture(sandbox) {
      writeConfig(sandbox)
      await register(sandbox, quietServer(sandbox))
      await registerApi(sandbox)
      sandbox.write('project/rpx.config.ts', [
        'export default {',
        '  sites: [',
        "    { ref: 'app', id: 'app', to: 'app.test', cwd: '.', command: ['python3', '-c', 'pass'] },",
        "    { ref: 'api', id: 'api', cwd: 'api', command: ['python3', '-c', 'pass'] },",
        '  ],',
        '}',
        '',
      ].join('\n'))
    },
    requests: (() => {
      const config = sandbox => encodeURIComponent(`${sandbox.project}/rpx.config.ts`)
      const view = (sandbox, suffix = '') => `${sandbox.dashboardURL}/config${suffix}?path=${config(sandbox)}`
      const action = (name, body, headers = { ...ACTION_HEADERS, 'content-type': 'application/json' }) => ({
        name,
        method: 'POST',
        headers,
        body: () => JSON.stringify(body),
        url: sandbox => view(sandbox, '/action'),
      })
      return [
        { name: 'state', headers: JSON_HEADERS, url: sandbox => view(sandbox, '/state') },
        action('action-no-header', { action: 'stop', ref: 'app' }, JSON_HEADERS),
        { name: 'action-get', headers: JSON_HEADERS, url: sandbox => view(sandbox, '/action') },
        action('action-unknown-ref', { action: 'start', ref: 'missing' }),
        action('action-unknown-uid', { action: 'start', uid: 'f'.repeat(32) }),
        action('action-bogus-verb', { action: 'bogus', ref: 'app' }),
        action('action-extra-key', { action: 'start', ref: 'app', extra: 1 }),
        action('action-both-targets', { action: 'start', ref: 'app', uid: 'a'.repeat(32) }),
        action('action-bad-type', { action: 'stop', ref: 'app' }, { ...ACTION_HEADERS, 'content-type': 'text/plain' }),
      ]
    })(),
  },
  {
    name: 'site-deps-panel',
    title: 'site panel with a bound dependency',
    async fixture(sandbox) {
      writeConfig(sandbox)
      await registerApi(sandbox)
      sandbox.writeJson('project/package.json', { name: 'app', private: true })
      const result = await sandbox.cli([
        'register',
        '--cwd', sandbox.project,
        '--id', 'app',
        '--listen-port', String(sandbox.listenPortStart),
        '--listen-address', '127.0.0.1',
        '--listen-protocol', 'http',
        '--skip-spawn',
        '--depends-on', 'db=id:api',
        '--json',
        '--',
        ...quietServer(sandbox),
      ])
      if (result.code !== 0)
        throw new Error(`register app failed: ${result.stderr || result.stdout}`)
    },
    requests: [
      { name: 'panel', url: sandbox => panelURL(sandbox) },
      { name: 'status', headers: JSON_HEADERS, url: sandbox => `${panelURL(sandbox)}status.json` },
    ],
  },
  {
    name: 'management-static',
    title: 'management site API for a static route',
    async fixture(sandbox) {
      writeConfig(sandbox)
      const result = await sandbox.cli([
        'register',
        '--id', 'static',
        '--to', 'static.localhost',
        '--from', `http://127.0.0.1:${sandbox.listenPortStart + 50}`,
        '--skip-spawn',
        '--json',
      ])
      if (result.code !== 0)
        throw new Error(`register static failed: ${result.stderr || result.stdout}`)
    },
    requests: [
      { name: 'status', headers: JSON_HEADERS, url: sandbox => `${sandbox.dashboardURL}/api/sites/${uidOf(sandbox, 'static')}/status.json` },
      { name: 'log', headers: JSON_HEADERS, url: sandbox => `${sandbox.dashboardURL}/api/sites/${uidOf(sandbox, 'static')}/log` },
      { name: 'action', method: 'POST', headers: ACTION_HEADERS, url: sandbox => `${sandbox.dashboardURL}/api/sites/${uidOf(sandbox, 'static')}/action/start` },
      { name: 'deps', method: 'POST', headers: ACTION_HEADERS, body: () => JSON.stringify({ alias: 'db', selector: 'id:static' }), url: sandbox => `${sandbox.dashboardURL}/api/sites/${uidOf(sandbox, 'static')}/deps` },
      { name: 'unknown-status', headers: JSON_HEADERS, url: sandbox => `${sandbox.dashboardURL}/api/sites/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/status.json` },
    ],
  },

  {
    name: 'imgx',
    title: 'imgx transforms on a proxy route',
    async fixture(sandbox) {
      writeConfig(sandbox)
      imageServer(sandbox)
      sandbox.writeJson('project/package.json', { name: 'imgx', private: true })
      const upstreamPort = sandbox.listenPortStart + 70
      const result = await sandbox.cli([
        'register',
        '--cwd', sandbox.project,
        '--id', 'imgx',
        '--listen-port', String(sandbox.listenPortStart),
        '--listen-address', '127.0.0.1',
        '--listen-protocol', 'http',
        '--upstream-port', String(upstreamPort),
        '--skip-spawn',
        '--json',
        '--',
        'python3', 'serve-image.py', String(upstreamPort),
      ])
      if (result.code !== 0)
        throw new Error(`register imgx failed: ${result.stderr || result.stdout}`)
      enableImgx(sandbox, 'imgx')
    },
    async prepare(sandbox) {
      await sandbox.cliOk(['start', 'imgx'])
      await waitForState(sandbox, 'running', { id: 'imgx' })
      // Let the daemon's post-start reconcile settle: a route table rebuilt
      // between the two identical image requests would reset the baseline's
      // in-memory transform cache and turn the hit into a miss.
      await new Promise(resolve => setTimeout(resolve, 300))
    },
    requests: [
      { name: 'plain', url: sandbox => serviceURL(sandbox, '/logo.png') },
      { name: 'w2', image: true, url: sandbox => serviceURL(sandbox, '/logo.png?w=2&fm=png') },
      { name: 'w2-hit', image: true, url: sandbox => serviceURL(sandbox, '/logo.png?w=2&fm=png') },
      { name: 'auto-webp', image: true, headers: { accept: 'image/webp,*/*' }, url: sandbox => serviceURL(sandbox, '/logo.png?w=2&auto=format') },
      { name: 'auto-html', image: true, headers: { accept: 'text/html' }, url: sandbox => serviceURL(sandbox, '/logo.png?w=2&auto=format') },
      { name: 'fit-only', url: sandbox => serviceURL(sandbox, '/logo.png?fit=crop') },
      { name: 'fill', image: true, url: sandbox => serviceURL(sandbox, '/logo.png?w=8&h=8&fit=fill&fm=png') },
      { name: 'jpeg', image: true, url: sandbox => serviceURL(sandbox, '/logo.png?w=2&fm=jpeg') },
      { name: 'avif', image: true, url: sandbox => serviceURL(sandbox, '/logo.png?w=2&fm=avif') },
      { name: 'crop', image: true, url: sandbox => serviceURL(sandbox, '/logo.png?w=2&h=1&fit=crop&crop=top,left&fm=png') },
      { name: 'gzip', image: true, url: sandbox => serviceURL(sandbox, '/gz.png?w=2&fm=png') },
      { name: 'no-extension', url: sandbox => serviceURL(sandbox, '/plain?w=2') },
    ],
  },
]