/**
 * HTTP plumbing for the dashboard: a reserved-prefix middleware that sits in
 * front of the proxy fetch handler, an SSE log stream, and the independent
 * HTTPS management listener.
 *
 * Every daemon dependency is injected — this module owns no registry or
 * supervisor state and is directly unit-testable with synthetic requests.
 */
import type { DashboardOptions } from './dashboard-config'
import type { GlobalStatusDto, SiteStatusDto } from './dashboard-status'
import type { ProcessTreeResourceDto } from './process-resources'
import type { ServiceUid } from './service-identity'
import * as os from 'node:os'
import { renderDashboardHtml, renderTrustPage } from './dashboard-page'
import { isGlobalStatusDto, isSiteStatusDto } from './dashboard-status'
import { localMachineIps } from './https'
import { isLoopbackBindAddress, isWildcardBindAddress, selectLanIPv4 } from './dedicated-listeners'
import { createLogTail } from './log-tail'
import { isProcessTreeResourceDto, ProcessResourceError } from './process-resources'

/**
 * Hosts the console answers on without a name from its own configuration:
 * loopback in every spelling, plus this machine's own addresses. Anything else
 * is a DNS-rebinding attempt — a page on `evil.example` whose name resolves to
 * 127.0.0.1 would otherwise read `/status.json` (env and registration JSON
 * included) or fire actions, because plain HTTP on loopback has no certificate
 * to stop the handshake.
 */
export function isConsoleHostname(hostname: string): boolean {
  const host = hostname.trim().toLowerCase().replace(/\.$/, '')
  if (host === 'localhost' || host.endsWith('.localhost') || host === '::1' || host === '[::1]' || host.startsWith('127.'))
    return true
  // A browser told to open a wildcard address sends it as the Host.
  if (host === '0.0.0.0' || host === '::' || host === '[::]')
    return true
  return localHostSet().has(host)
}

let cachedLocalHosts: { at: number, hosts: Set<string> } | null = null
/** Interface addresses change rarely; a short cache keeps this off the hot path. */
function localHostSet(): Set<string> {
  const now = Date.now()
  if (!cachedLocalHosts || now - cachedLocalHosts.at > 30_000)
    cachedLocalHosts = { at: now, hosts: new Set(localMachineIps().map(ip => ip.toLowerCase())) }
  return cachedLocalHosts.hosts
}

export const ACTION_HEADER = 'x-rpx-action'
export const ACTION_VERBS = ['start', 'restart', 'stop', 'pin-upstream'] as const
export type ActionVerb = (typeof ACTION_VERBS)[number]

export type ActionResult = { ok: true, changed?: boolean } | { status: number; error: string }

/**
 * Parse the `port` query parameter of a `pin-upstream` action: a concrete port
 * pins it, `auto` returns the service to discovery, anything else is invalid.
 */
function parseUpstreamPort(value: string | null): number | null | undefined {
  if (value === 'auto')
    return null
  // A missing value is invalid: an accidental request must not clear a pin.
  if (value === null || !/^\d+$/.test(value))
    return undefined
  const port = Number(value)
  return port >= 1 && port <= 65535 ? port : undefined
}

const NO_STORE_JSON = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: NO_STORE_JSON })
}

function notFound(message = 'not found'): Response {
  return json({ error: message }, 404)
}

function resourceResponse(resource: unknown): Response {
  return isProcessTreeResourceDto(resource)
    ? json(resource)
    : json({ code: 'sample-failed', error: 'invalid process resource sample' }, 500)
}

function resourceError(error: unknown): Response {
  if (error instanceof ProcessResourceError) {
    const status = error.code === 'unsupported-platform' ? 501 : error.code === 'target-unavailable' ? 409 : 500
    return json({ code: error.code, error: error.message }, status)
  }
  return json({ code: 'sample-failed', error: error instanceof Error ? error.message : String(error) }, 500)
}

function hostOf(req: Request): string {
  try {
    return (req.headers.get('host') ?? new URL(req.url).hostname).split(':')[0] ?? ''
  }
  catch {
    return ''
  }
}

/**
 * One dashboard dependency edit. An empty `selector` clears the alias; anything
 * else is stored as a registry selector (`cwd:`/`id:`/`host:`/uid).
 */
export interface DependencyBindingInput {
  alias?: string
  selector?: string
}

async function readDependencyInput(req: Request): Promise<DependencyBindingInput> {
  try {
    const body: unknown = await req.json()
    if (!body || typeof body !== 'object')
      return {}
    const { alias, selector } = body as Record<string, unknown>
    return {
      ...(typeof alias === 'string' ? { alias } : {}),
      ...(typeof selector === 'string' ? { selector } : {}),
    }
  }
  catch {
    return {}
  }
}

/**
 * Handle `POST …/deps` for either listener: the console addresses one service
 * under `/api/sites/<uid>`, a site panel is already scoped to its own service.
 */
async function handleDependencyPost(
  req: Request,
  uid: ServiceUid,
  setDependency: DashboardSiteDeps['setDependency'],
): Promise<Response> {
  if (!setDependency)
    return json({ error: 'dependency editing unavailable in this mode' }, 405)
  if (req.method !== 'POST')
    return json({ error: 'POST required' }, 405)
  if (req.headers.get(ACTION_HEADER) !== '1')
    return json({ error: `missing ${ACTION_HEADER} header` }, 403)
  const result = await setDependency(uid, await readDependencyInput(req))
  if (!('ok' in result))
    return json({ error: result.error }, result.status)
  return json({ ok: true, ...(result.changed === undefined ? {} : { changed: result.changed }) })
}

function isActionVerb(value: string): value is ActionVerb {
  return (ACTION_VERBS as readonly string[]).includes(value)
}

// ---------------------------------------------------------------------------
// SSE
// ---------------------------------------------------------------------------

const SSE_HEARTBEAT_MS = 15000

/**
 * Stream one site's log as SSE: the initial tail carrying the last
 * `tailLines` lines (best-effort delimited), then appends — all as default
 * (`message`) events so the dashboard's `EventSource.onmessage` receives
 * them. Named events (e.g. `event: data`) would only fire a matching
 * `addEventListener('data', ...)` and are silently dropped by `onmessage`.
 * Heartbeat comments keep proxies from idling out. Request abort closes the
 * watcher and releases the fd.
 */
export function createLogStreamResponse(options: {
  logPath: string
  tailLines: number
  signal: AbortSignal | null
}): Response {
  const encoder = new TextEncoder()
  let tail: ReturnType<typeof createLogTail> | undefined
  let heartbeat: ReturnType<typeof setInterval> | undefined

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const send = (chunk: string): void => {
        try {
          const payload = chunk.replace(/\r/g, '')
          for (const line of payload.split('\n'))
            controller.enqueue(encoder.encode(`data: ${line}\n\n`))
        }
        catch {
          // controller closed by cancel()
        }
      }
      tail = createLogTail({
        logPath: options.logPath,
        tailLines: options.tailLines,
        pollIntervalMs: 250,
        unrefTimer: true,
        onData: send,
      })
      // The tail core emits the initial tail and later appends uniformly as
      // default message events; the first frame establishes the view.
      controller.enqueue(encoder.encode(': connected\n\n'))
      heartbeat = setInterval(() => {
        try {
          controller.enqueue(encoder.encode(': ping\n\n'))
        }
        catch {
          // closed
        }
      }, SSE_HEARTBEAT_MS)
      heartbeat.unref?.()
      void tail.start()
      options.signal?.addEventListener('abort', () => {
        try { controller.close() } catch { /* noop */ }
      })
    },
    cancel() {
      clearInterval(heartbeat)
      void tail?.stop()
    },
  })

  return new Response(stream, {
    headers: {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-store',
      connection: 'keep-alive',
    },
  })
}

// ---------------------------------------------------------------------------
// Site prefix middleware
// ---------------------------------------------------------------------------

export interface DashboardSiteDeps {
  config: DashboardOptions
  /** 'daemon' enables log SSE and actions; 'single' is read/inspect only. */
  mode: 'daemon' | 'single'
  /** Resolve the dashboard DTO for the host the request arrived on. */
  resolveSite: (host: string) => Promise<SiteStatusDto | null> | SiteStatusDto | null
  /** Resolve the active global Dashboard URL at request time. */
  managementUrl?: () => string | undefined
  /** The same console over plain HTTP on loopback, when the daemon bound one. */
  managementLocalUrl?: () => string | undefined
  /** Reject a reserved-prefix request whose Host is not a name this console answers on. */
  allowHost?: (hostname: string) => boolean
  /** Version of the daemon rendering this site Dashboard. */
  daemonVersion?: () => string | undefined
  /** Collect process-tree resources for a live managed service. */
  resources?: (uid: ServiceUid) => Promise<ProcessTreeResourceDto>
  /** Absolute log path for a uid; return undefined when the site has none. */
  logPathFor?: (uid: ServiceUid) => string | undefined
  /** Run a mutating action (daemon mode only). */
  action?: (uid: ServiceUid, verb: ActionVerb, upstreamPort?: number | null) => Promise<ActionResult>
  /** Rebind or clear one dependency alias (daemon mode only). */
  setDependency?: (uid: ServiceUid, input: DependencyBindingInput) => Promise<ActionResult>
}

/**
 * Middleware placed before the proxy fetch handler. Returns a Response when
 * the request targets the reserved prefix (so it is never proxied and never
 * wakes an on-demand service), or `null` to let normal proxy routing proceed.
 */
export function createDashboardSiteMiddleware(deps: DashboardSiteDeps): (req: Request) => Promise<Response | null> {
  const prefix = deps.config.sitePath

  return async (req: Request): Promise<Response | null> => {
    let url: URL
    try {
      url = new URL(req.url)
    }
    catch {
      return null
    }
    const pathname = url.pathname

    // Dashboard HTML is self-contained, but browsers may still request the
    // origin's conventional favicon after rendering it. That request is not
    // under the reserved prefix, so without this guard it would fall through
    // to the on-demand proxy path and boot a sleeping site. Only absorb the
    // browser image fallback when its same-page referrer is this Dashboard.
    if (pathname === '/favicon.ico' && req.method === 'GET' && req.headers.get('sec-fetch-dest') === 'image') {
      try {
        const refererPath = new URL(req.headers.get('referer') ?? '').pathname
        if (refererPath === prefix || refererPath.startsWith(`${prefix}/`))
          return new Response(null, { status: 204, headers: { 'cache-control': 'no-store' } })
      }
      catch {
        // A missing or malformed Referer is not a Dashboard subresource.
      }
    }
    if (pathname !== prefix && !pathname.startsWith(`${prefix}/`))
      return null
    // The panel carries env, registration JSON, logs and lifecycle actions, and
    // it is reachable over plain HTTP on loopback: a foreign Host is a
    // DNS-rebinding attempt, not a request from this machine.
    if (deps.allowHost && !deps.allowHost(url.hostname.toLowerCase()))
      return new Response('Forbidden host', { status: 403, headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' } })

    const rest = pathname === prefix ? '/' : pathname.slice(prefix.length)

    // GET / or '' -> dashboard HTML
    if ((rest === '/' || rest === '') && req.method === 'GET') {
      const status = (await deps.resolveSite(hostOf(req))) ?? null
      // A panel opened on loopback links Home back to loopback, so the browser
      // stays off the dev CA; a panel opened on the LAN address keeps it.
      const managementUrl = (isLoopbackBindAddress(url.hostname) ? deps.managementLocalUrl?.() : undefined) ?? deps.managementUrl?.()
      const daemonVersion = deps.daemonVersion?.()
      return renderDashboardHtml({
        scope: 'site',
        bootstrap: {
          status,
          ...(managementUrl ? { managementUrl } : {}),
          ...(daemonVersion ? { daemonVersion } : {}),
        },
        sitePath: prefix,
      })
    }

    if (rest === '/status.json' && req.method === 'GET') {
      const status = await deps.resolveSite(hostOf(req))
      if (!status)
        return notFound('no service for this host')
      return json(status)
    }

    if (rest === '/resources.json' && req.method === 'GET') {
      if (deps.mode !== 'daemon' || !deps.resources)
        return notFound('process resources unavailable in this mode')
      const status = await deps.resolveSite(hostOf(req))
      if (!status)
        return notFound('no service for this host')
      try {
        return resourceResponse(await deps.resources(status.uid as ServiceUid))
      }
      catch (error) {
        return resourceError(error)
      }
    }

    if (rest === '/deps') {
      if (deps.mode !== 'daemon')
        return json({ error: 'dependency editing unavailable in this mode' }, 405)
      const status = await deps.resolveSite(hostOf(req))
      if (!status)
        return notFound('no service for this host')
      return handleDependencyPost(req, status.uid as ServiceUid, deps.setDependency)
    }

    const logMatch = /^\/log$/.exec(rest)
    if (logMatch && req.method === 'GET') {
      if (deps.mode !== 'daemon' || !deps.logPathFor)
        return json({ error: 'log streaming unavailable in this mode' }, 404)
      const status = await deps.resolveSite(hostOf(req))
      if (!status)
        return notFound('no service for this host')
      if (!status.capabilities.canTailLogs)
        return notFound('this service has no log')
      const logPath = deps.logPathFor(status.uid as ServiceUid)
      if (!logPath)
        return notFound('no log path')
      return createLogStreamResponse({ logPath, tailLines: deps.config.tailLines, signal: req.signal })
    }

    const actionMatch = /^\/action\/([a-z-]+)$/.exec(rest)
    if (actionMatch) {
      if (deps.mode !== 'daemon' || !deps.action)
        return json({ error: 'actions unavailable in this mode' }, 405)
      const [, verbRaw] = actionMatch
      if (!isActionVerb(verbRaw!))
        return json({ error: 'unknown action' }, 404)
      if (req.method !== 'POST')
        return json({ error: 'POST required' }, 405)
      if (req.headers.get(ACTION_HEADER) !== '1')
        return json({ error: `missing ${ACTION_HEADER} header` }, 403)
      const upstreamPort = verbRaw === 'pin-upstream' ? parseUpstreamPort(url.searchParams.get('port')) : undefined
      if (verbRaw === 'pin-upstream' && upstreamPort === undefined)
        return json({ error: 'invalid port' }, 400)
      const status = await deps.resolveSite(hostOf(req))
      if (!status)
        return notFound('no service for this host')
      const result = await deps.action(status.uid as ServiceUid, verbRaw, upstreamPort)
      if (!('ok' in result))
        return json({ error: result.error }, result.status)
      return json({ ok: true })
    }

    // Anything else under the prefix is a dashboard 404, never forwarded.
    return notFound()
  }
}

// ---------------------------------------------------------------------------
// Management listener
// ---------------------------------------------------------------------------

export interface ManagementListenerDeps {
  config: DashboardOptions
  tls: { cert: string; key: string }
  globalStatus: () => Promise<GlobalStatusDto>
  siteStatus: (uid: ServiceUid) => Promise<SiteStatusDto | null>
  globalResources: () => Promise<ProcessTreeResourceDto>
  siteResources: (uid: ServiceUid) => Promise<ProcessTreeResourceDto>
  logPathFor: (uid: ServiceUid) => string | undefined
  action: (uid: ServiceUid, verb: ActionVerb, upstreamPort?: number | null) => Promise<ActionResult>
  /** Absent on embedders that do not offer dependency editing; the route 405s. */
  setDependency?: (uid: ServiceUid, input: DependencyBindingInput) => Promise<ActionResult>
  caCertPem: string
  /** 可选的受限项目视图，只在独立管理监听器下提供，不进入代理唤醒路径。 */
  projectView?: (request: Request) => Promise<Response | null>
  /** 可选的项目跳转入口：登记配置站点后 302 到它的公开地址。 */
  projectOpen?: (request: Request) => Promise<Response | null>
  /** Bind attempts starting at the configured port. */
  maxPortAttempts?: number
}

export interface ManagementListenerHandle {
  server: ReturnType<typeof Bun.serve>
  actualPort: number
  /** Address the TLS socket bound (the loopback alias is separate). */
  hostname: string
  /** Best-effort LAN + loopback URLs. */
  urls: string[]
  stop: () => void
}

function lanUrls(port: number): string[] {
  const urls: string[] = []
  try {
    const interfaces = os.networkInterfaces()
    const virtual = /^(?:lo|docker|br-|veth|virbr|vmnet|utun|tailscale)/i
    for (const [name, values] of Object.entries(interfaces)) {
      if (virtual.test(name))
        continue
      for (const value of values ?? []) {
        if (value.family === 'IPv4' && !value.internal)
          urls.push(`https://${value.address}:${port}`)
      }
    }
  }
  catch {
    // best effort
  }
  urls.push(`https://127.0.0.1:${port}`)
  return [...new Set(urls)]
}

/** URL host for a bound address: canonical loopback reads `localhost`, IPv6 is bracketed. */
function urlHost(host: string): string {
  const bare = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host
  if (bare === '127.0.0.1' || bare === '::1' || bare.toLowerCase() === 'localhost')
    return 'localhost'
  return bare.includes(':') ? `[${bare}]` : bare
}

/**
 * Where the console binds and whether that socket carries TLS.
 *
 * `auto` publishes on the machine's LAN address — TLS for remote clients — and
 * keeps `localhost` on plain HTTP, which needs no certificate. An explicit
 * loopback address needs none at all; an explicit wildcard keeps the old
 * TLS-everywhere behaviour, because one wildcard socket owns loopback too.
 */
export function resolveManagementBind(host: string): { hostname: string, tls: boolean } {
  if (host === 'auto') {
    try {
      return { hostname: selectLanIPv4(), tls: true }
    }
    catch {
      return { hostname: '0.0.0.0', tls: true }
    }
  }
  return { hostname: host, tls: !isLoopbackBindAddress(host) }
}

export async function startManagementListener(deps: ManagementListenerDeps): Promise<ManagementListenerHandle> {
  const management = deps.config.management
  if (!management || management.enabled === false)
    throw new Error('management listener disabled by config')

  const target = resolveManagementBind(management.host)
  const extraHosts = new Set([target.hostname.toLowerCase(), ...(management.allowHosts ?? []).map(host => host.trim().toLowerCase())])

  async function handle(req: Request): Promise<Response> {
    let url: URL
    try {
      url = new URL(req.url)
    }
    catch {
      return new Response('Bad Request', { status: 400 })
    }
    const { pathname } = url
    // A foreign Host is a DNS-rebinding attempt: the console answers plain HTTP
    // on loopback, so the name — not the certificate — is what has to be checked.
    if (!isConsoleHostname(url.hostname) && !extraHosts.has(url.hostname.toLowerCase()))
      return new Response('Forbidden host', { status: 403, headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' } })
    const project = await deps.projectView?.(req)
    if (project) return project
    const open = await deps.projectOpen?.(req)
    if (open) return open

    if (pathname === '/' && req.method === 'GET') {
      const status = await deps.globalStatus()
      return renderDashboardHtml({ scope: 'global', bootstrap: { status }, sitePath: deps.config.sitePath })
    }
    if (pathname === '/status.json' && req.method === 'GET') {
      const status = await deps.globalStatus()
      return json(status)
    }
    if (pathname === '/resources.json' && req.method === 'GET') {
      try {
        return resourceResponse(await deps.globalResources())
      }
      catch (error) {
        return resourceError(error)
      }
    }

    const siteStatusMatch = /^\/api\/sites\/([^/]+)\/status\.json$/.exec(pathname)
    if (siteStatusMatch && req.method === 'GET') {
      const status = await deps.siteStatus(decodeURIComponent(siteStatusMatch[1]!) as ServiceUid)
      return status ? json(status) : notFound('unknown service')
    }

    const siteResourceMatch = /^\/api\/sites\/([^/]+)\/resources\.json$/.exec(pathname)
    if (siteResourceMatch && req.method === 'GET') {
      const uid = decodeURIComponent(siteResourceMatch[1]!) as ServiceUid
      if (!await deps.siteStatus(uid))
        return notFound('unknown service')
      try {
        return resourceResponse(await deps.siteResources(uid))
      }
      catch (error) {
        return resourceError(error)
      }
    }

    const siteLogMatch = /^\/api\/sites\/([^/]+)\/log$/.exec(pathname)
    if (siteLogMatch && req.method === 'GET') {
      const uid = decodeURIComponent(siteLogMatch[1]!) as ServiceUid
      const status = await deps.siteStatus(uid)
      if (!status)
        return notFound('unknown service')
      if (!status.capabilities.canTailLogs)
        return notFound('this service has no log')
      const logPath = deps.logPathFor(uid)
      if (!logPath)
        return notFound('no log path')
      return createLogStreamResponse({ logPath, tailLines: deps.config.tailLines, signal: req.signal })
    }

    const actionMatch = /^\/api\/sites\/([^/]+)\/action\/([a-z-]+)$/.exec(pathname)
    if (actionMatch) {
      const [, uidRaw, verbRaw] = actionMatch
      if (!isActionVerb(verbRaw!))
        return json({ error: 'unknown action' }, 404)
      if (req.method !== 'POST')
        return json({ error: 'POST required' }, 405)
      if (req.headers.get(ACTION_HEADER) !== '1')
        return json({ error: `missing ${ACTION_HEADER} header` }, 403)
      const upstreamPort = verbRaw === 'pin-upstream' ? parseUpstreamPort(url.searchParams.get('port')) : undefined
      if (verbRaw === 'pin-upstream' && upstreamPort === undefined)
        return json({ error: 'invalid port' }, 400)
      const result = await deps.action(decodeURIComponent(uidRaw!) as ServiceUid, verbRaw, upstreamPort)
      if (!('ok' in result))
        return json({ error: result.error }, result.status)
      return json({ ok: true })
    }

    const depsMatch = /^\/api\/sites\/([^/]+)\/deps$/.exec(pathname)
    if (depsMatch)
      return handleDependencyPost(req, decodeURIComponent(depsMatch[1]!) as ServiceUid, deps.setDependency)

    if (pathname === '/ca.crt' && req.method === 'GET') {
      return new Response(deps.caCertPem, {
        headers: { 'content-type': 'application/x-x509-ca-cert', 'cache-control': 'no-store' },
      })
    }
    if (pathname === '/trust' && req.method === 'GET') {
      const status = await deps.globalStatus().catch(() => null)
      const urls = status?.dashboard.management?.urls ?? []
      return renderTrustPage({ caUrl: '/ca.crt', managementUrls: urls })
    }

    return notFound()
  }

  const maxAttempts = deps.maxPortAttempts ?? 100
  let lastError: unknown
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const port = management.port + attempt
    try {
      const fetch = (req: Request) => handle(req).catch((error: Error) => json({ error: error.message }, 500))
      const server = Bun.serve({ hostname: target.hostname, port, ...(target.tls ? { tls: deps.tls } : {}), fetch })
      const actualPort = server.port
      if (typeof actualPort !== 'number')
        throw new Error('management listener bound without a concrete port')
      // `localhost` is a secure context without TLS and needs no dev CA, so the
      // console answers there in plain HTTP next to the TLS listener. A wildcard
      // bind already owns the loopback address, so it gets no alias. Best-effort:
      // another process may already own that loopback port.
      let loopback: ReturnType<typeof Bun.serve> | undefined
      if (target.tls && !isWildcardBindAddress(target.hostname)) {
        try {
          loopback = Bun.serve({ hostname: '127.0.0.1', port: actualPort, fetch })
        }
        catch (error) {
          const code = (error as NodeJS.ErrnoException)?.code
          if (code !== 'EADDRINUSE' && code !== 'EADDRNOTAVAIL') {
            server.stop(false)
            throw error
          }
        }
      }
      const urls = !target.tls
        ? [`http://${urlHost(target.hostname)}:${actualPort}`]
        : isWildcardBindAddress(target.hostname)
          ? lanUrls(actualPort)
          : [`https://${urlHost(target.hostname)}:${actualPort}`]
      if (target.tls && loopback)
        urls.push(`http://localhost:${actualPort}`)
      return {
        server,
        actualPort,
        hostname: target.hostname,
        urls,
        stop: () => { server.stop(false); loopback?.stop(false) },
      }
    }
    catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code
      lastError = error
      if (code !== 'EADDRINUSE')
        throw error
    }
  }
  throw new Error(`could not bind management listener near port ${management.port}: ${String(lastError)}`)
}

/** Validate a freshly assembled DTO at the response boundary in development. */
export function assertDashboardDto<T>(dto: T, guard: (value: unknown) => boolean): T {
  if (!guard(dto))
    throw new Error('dashboard DTO failed validation')
  return dto
}

export { isGlobalStatusDto, isSiteStatusDto }
