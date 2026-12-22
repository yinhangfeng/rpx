/**
 * Bridges the public proxy entrypoints to the long-running rpx daemon.
 * Daemon-owned proxy definitions use fresh service uids; an optional `id` is
 * only an alias supplied by the caller and is never inferred from the target.
 */
import type { ServiceUid } from './service-identity'
import type { ImgxOptions, LoadBalancerConfig, PathRewrite, ProxyFrom, StaticRouteConfig } from './types'
import * as process from 'node:process'
import { ensureDaemonRunning } from './daemon'
import { log } from './logger'
import { getRegistryDir, removePersistentService } from './registry'
import { executeConfigBatch } from './service-commands'
import { generateServiceUid } from './service-identity'
import { debugLog } from './utils'

export interface DaemonRunnerProxy {
  /** Optional caller-owned alias; daemon identity is always a generated uid. */
  id?: string
  from?: ProxyFrom
  to: string
  /** The whole hostname is one daemon claim, regardless of this route prefix. */
  path?: string
  cleanUrls?: boolean
  changeOrigin?: boolean
  imgx?: boolean | ImgxOptions
  scan?: boolean | import('./scan').ScanOptions
  pathRewrites?: PathRewrite[]
  static?: string | StaticRouteConfig
  loadBalancer?: LoadBalancerConfig
}

export interface DaemonRunnerOptions {
  proxies: DaemonRunnerProxy[]
  verbose?: boolean
  registryDir?: string
  rpxDir?: string
  detached?: boolean
  spawnCommand?: string[]
  startupTimeoutMs?: number
  spawnEnv?: Record<string, string>
  persistent?: boolean
}

export interface DaemonRunnerService {
  uid: ServiceUid
  id?: string
  to: string
}

/**
 * Register all proxies atomically, then ensure the daemon is available.
 * A daemon-control/spawn failure preserves explicitly persistent definitions;
 * process-owned records are rolled back before the error is rethrown.
 */
export async function runViaDaemon(opts: DaemonRunnerOptions): Promise<DaemonRunnerService[]> {
  if (opts.proxies.length === 0)
    throw new Error('runViaDaemon: no proxies provided')

  const verbose = opts.verbose ?? false
  const createdAt = new Date().toISOString()
  const resolved = opts.proxies.map(proxy => ({ ...proxy, uid: generateServiceUid() }))
  const registration = await executeConfigBatch(resolved.map(proxy => ({
    verb: 'register-static' as const,
    force: false,
    uid: proxy.uid,
    input: {
      id: proxy.id, from: proxy.from, to: proxy.to, path: proxy.path,
      pid: opts.persistent ? undefined : process.pid,
      cleanUrls: proxy.cleanUrls, changeOrigin: proxy.changeOrigin, imgx: proxy.imgx,
      pathRewrites: proxy.pathRewrites, static: proxy.static, loadBalancer: proxy.loadBalancer,
    },
  })), { registryDir: opts.registryDir ?? getRegistryDir(), rpxDir: opts.rpxDir, now: () => createdAt }, { atomic: true })
  if (!registration.ok)
    throw new Error(registration.results[registration.failedIndex ?? 0]?.message ?? 'failed to register daemon proxy services')

  const services: DaemonRunnerService[] = resolved.map(proxy => ({ uid: proxy.uid, id: proxy.id, to: proxy.to }))
  let result
  try {
    result = await ensureDaemonRunning({
      rpxDir: opts.rpxDir, verbose, spawnCommand: opts.spawnCommand,
      startupTimeoutMs: opts.startupTimeoutMs, spawnEnv: opts.spawnEnv,
    })
  }
  catch (error) {
    if (!opts.persistent) {
      const cleanupErrors: Error[] = []
      for (const service of services) {
        try {
          await removePersistentService(service.uid, 1, { dir: opts.registryDir, verbose })
        }
        catch (cleanupError) {
          cleanupErrors.push(cleanupError instanceof Error ? cleanupError : new Error(String(cleanupError)))
        }
      }
      if (cleanupErrors.length > 0)
        throw new AggregateError([error, ...cleanupErrors], 'daemon startup failed and temporary registry cleanup was incomplete')
    }
    throw error
  }

  for (const proxy of resolved) {
    const target = proxy.static
      ? `static ${typeof proxy.static === 'string' ? proxy.static : proxy.static.dir}`
      : proxy.from
    log.success(`https://${proxy.to}  →  ${target}`)
  }
  log.info(`(via rpx daemon pid=${result.pid}; \`rpx daemon:status\` to inspect)`)

  if (opts.detached)
    return services

  let cleaned = false
  const cleanup = async (): Promise<void> => {
    if (cleaned) return
    cleaned = true
    for (const service of services) {
      await removePersistentService(service.uid, 1, { dir: opts.registryDir, verbose }).catch((error) => {
        debugLog('runner', `removePersistentService(${service.uid}) failed: ${error}`, verbose)
      })
    }
  }
  let signalHandled = false
  const onSignal = (signal: NodeJS.Signals): void => {
    if (signalHandled) return
    signalHandled = true
    debugLog('runner', `received ${signal}, unregistering ${services.length} entries`, verbose)
    cleanup().finally(() => process.exit(0))
  }
  process.once('SIGINT', onSignal)
  process.once('SIGTERM', onSignal)
  await new Promise<void>(() => {})
  return services
}
