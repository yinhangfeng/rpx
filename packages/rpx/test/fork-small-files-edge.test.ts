import { describe, expect, it, spyOn } from 'bun:test'
import { createImageData, decode, encode } from 'ts-images'
import { getConfig } from '../src/config'
import { renderAutoStartPausedPage, renderFailedPage, renderStartingPage } from '../src/site-splash'
import { ProcessManager } from '../src/process-manager'
import { createProxyFetchHandler } from '../src/proxy-handler'
import { resolveImgx } from '../src/imgx'
import { canonicalIp, parseSanNames } from '../src/cert-inspect'

describe('fork edge cases: splash pages, config loading, process manager and imgx fits', () => {
  it('renders starting, failed and auto-start paused pages', async () => {
    const starting = renderStartingPage({ host: '<demo>', sinceMs: 500, logTail: 'boot & ready' })
    expect(starting.status).toBe(503)
    expect(starting.headers.get('retry-after')).toBe('2')
    const startingHtml = await starting.text()
    expect(startingHtml).toContain('&lt;demo&gt;')
    expect(startingHtml).toContain('boot &amp; ready')
    expect(startingHtml).toContain('http-equiv="refresh"')
    const noLog = await renderFailedPage({ host: 'demo', error: 'boom', logTail: '' }).text()
    expect(noLog).toContain('No output was captured.')
    expect(noLog).toContain('<title>demo failed</title>')
    const withLog = renderFailedPage({ host: 'demo', error: '<bad>', logTail: 'line' })
    expect(withLog.status).toBe(502)
    expect(await withLog.text()).toContain('&lt;bad&gt;')
    const paused = renderAutoStartPausedPage({ host: 'demo', limit: 3, running: 3 })
    expect(paused.status).toBe(503)
    const pausedHtml = await paused.text()
    expect(pausedHtml).not.toContain('http-equiv="refresh"')
    expect(pausedHtml).toContain('3 of 3 allowed')
  })

  it('loads and caches the default configuration', async () => {
    const first = await getConfig()
    const second = await getConfig()
    expect(first).toEqual(second)
    expect(first.from).toBeTruthy()
  })

  it('handles process shutdown failures and reports liveness', async () => {
    const manager = new ProcessManager()
    expect(manager.isRunning('missing')).toBe(false)
    ;(manager as any).processes.set('alive', { command: 'x', cwd: '/', process: { killed: false, exitCode: null, signalCode: null } })
    expect(manager.isRunning('alive')).toBe(true)
    ;(manager as any).processes.set('dead', { command: 'x', cwd: '/', process: { killed: true, exitCode: null, signalCode: null } })
    expect(manager.isRunning('dead')).toBe(false)
    spyOn(manager, 'stopProcess').mockRejectedValue(new Error('stop failed'))
    await manager.stopAll()
    expect((manager as any).processes.size).toBe(0)
  })

  it('canonicalizes non-IP and IPv4-mapped IPv6 values', () => {
    expect(canonicalIp('Not-An-IP')).toBe('not-an-ip')
    expect(canonicalIp('::ffff:192.168.0.1')).toBe('0:0:0:0:0:ffff:c0a8:1')
    expect(parseSanNames('DNS:Example.COM, IP Address:::ffff:192.168.0.1').ips.has('0:0:0:0:0:ffff:c0a8:1')).toBe(true)
  })

  it('covers imgx fill fit and rejects unsupported encodings', async () => {
    const img = createImageData(40, 30)
    const png = new Uint8Array(await encode(img, 'png', {}))
    const origin = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch(request) {
        if (new URL(request.url).pathname === '/bad.png')
          return new Response(new Uint8Array([1, 2, 3]), { headers: { 'content-type': 'image/png', 'content-encoding': 'zstd' } })
        return new Response(png, { headers: { 'content-type': 'image/png' } })
      },
    })
    try {
      const handler = createProxyFetchHandler(() => ({ sourceHost: `127.0.0.1:${origin.port}`, imgx: resolveImgx(true) }))
      const filled = await handler(new Request(`http://app.localhost/img.png?w=20&h=20&fit=fill`, { headers: { host: 'app.localhost' } }))
      expect(filled!.headers.get('x-rpx-imgx')).toBe('miss')
      const out = await decode(new Uint8Array(await filled!.arrayBuffer()))
      expect(out.width).toBe(20)
      expect(out.height).toBe(15)
      const bad = await handler(new Request(`http://app.localhost/bad.png?w=20`, { headers: { host: 'app.localhost' } }))
      expect(bad!.status).toBe(200)
      expect(bad!.headers.get('content-encoding')).toBe('zstd')
      expect(new Uint8Array(await bad!.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3]))
    }
    finally {
      origin.stop(true)
    }
  })
})
