import { describe, expect, it } from 'bun:test'
import { applyRenderedEnv, UnresolvedDependencyError, renderDependencyEnv } from '../src/dependency-env'
import type { PersistentServiceRecord } from '../src/service-identity'

const apiUid = 'a'.repeat(32)
const authUid = 'c'.repeat(32)
const webUid = 'b'.repeat(32)

function record(partial: Partial<PersistentServiceRecord>): PersistentServiceRecord {
  return {
    uid: 'x'.repeat(32),
    kind: 'managed',
    persistence: 'persistent',
    cwd: '/tmp',
    command: ['echo'],
    generation: 1,
    createdAt: new Date().toISOString(),
    ...partial,
  } as PersistentServiceRecord
}

const api = record({
  uid: apiUid,
  id: 'api',
  listen: { protocol: 'http', address: '127.0.0.1', port: 8201, resolvedAddress: '127.0.0.1', resolvedPort: 8201 },
})
const web = record({
  uid: webUid,
  id: 'web',
  listen: { protocol: 'http', address: '127.0.0.1', port: 8200, resolvedAddress: '127.0.0.1', resolvedPort: 8200 },
  dependsOn: [{ uid: apiUid, alias: 'api' }],
})

describe('dependency environment rendering', () => {
  it('renders alias url, host, and port from the public listener', () => {
    const { env, unset } = renderDependencyEnv({
      owner: web,
      records: [api, web],
      env: {
        API_BASE: '${api.url}',
        API_HOST: '${api.host}',
        API_PORT: '${api.port}',
      },
    })
    expect(env).toEqual({
      API_BASE: 'http://localhost:8201',
      API_HOST: 'localhost',
      API_PORT: '8201',
    })
    expect(unset).toEqual([])
  })

  it('renders the plain-HTTP loopback alias of a LAN listener', () => {
    const secure = record({
      uid: apiUid,
      listen: { protocol: 'https', resolvedAddress: '192.168.1.10', resolvedPort: 443, localAddress: '127.0.0.1' },
    })
    const owner = record({ uid: webUid, dependsOn: [{ uid: apiUid }] })
    expect(renderDependencyEnv({ owner, records: [secure, owner], env: { X: '${dep.url}' } }).env.X)
      .toBe('http://localhost:443')
  })

  it('falls back to the configured address when the alias never bound', () => {
    const squatted = record({
      uid: apiUid,
      listen: { protocol: 'https', resolvedAddress: '192.168.1.10', resolvedPort: 443 },
    })
    const owner = record({ uid: webUid, dependsOn: [{ uid: apiUid }] })
    expect(renderDependencyEnv({ owner, records: [squatted, owner], env: { X: '${dep.url}' } }).env.X)
      .toBe('https://192.168.1.10:443')
  })

  it('keeps the configured protocol for a listener that already binds loopback', () => {
    const secure = record({
      uid: apiUid,
      listen: { protocol: 'https', resolvedAddress: '127.0.0.1', resolvedPort: 8443 },
    })
    const owner = record({ uid: webUid, dependsOn: [{ uid: apiUid }] })
    expect(renderDependencyEnv({ owner, records: [secure, owner], env: { X: '${dep.url}' } }).env.X)
      .toBe('https://localhost:8443')
  })

  it('keeps the configured address for same-number listeners', () => {
    const sameNumber = record({
      uid: apiUid,
      upstreamPort: 8443,
      listen: { protocol: 'https', address: 'auto', port: 'upstream', resolvedAddress: '10.0.0.2', resolvedPort: 8443 },
    })
    const owner = record({ uid: webUid, dependsOn: [{ uid: apiUid }] })
    expect(renderDependencyEnv({ owner, records: [sameNumber, owner], env: { X: '${dep.url}' } }).env.X)
      .toBe('https://10.0.0.2:8443')
  })

  it('publishes the LAN address instead of a wildcard bind', () => {
    const wildcard = record({
      uid: apiUid,
      listen: { protocol: 'https', resolvedAddress: '0.0.0.0', resolvedPort: 8443 },
    })
    const owner = record({ uid: webUid, dependsOn: [{ uid: apiUid }] })
    const { env } = renderDependencyEnv({
      owner,
      records: [wildcard, owner],
      env: { API_PUBLIC: '${dep.publicUrl}', API_PUBLIC_HOST: '${dep.publicHost}' },
    })
    // Ambiguous machines fall back to localhost; never the unbindable wildcard.
    expect(env.API_PUBLIC).not.toContain('0.0.0.0')
    expect(env.API_PUBLIC_HOST).not.toBe('0.0.0.0')
    expect(env.API_PUBLIC).toBe(`https://${env.API_PUBLIC_HOST}:8443`)
  })

  it('renders the listener public URL and host through publicUrl/publicHost', () => {
    const secure = record({
      uid: apiUid,
      listen: { protocol: 'https', resolvedAddress: '192.168.1.10', resolvedPort: 443 },
    })
    const owner = record({ uid: webUid, dependsOn: [{ uid: apiUid }] })
    const { env } = renderDependencyEnv({
      owner,
      records: [secure, owner],
      env: { API_PUBLIC: '${dep.publicUrl}', API_PUBLIC_HOST: '${dep.publicHost}' },
    })
    expect(env).toEqual({ API_PUBLIC: 'https://192.168.1.10:443', API_PUBLIC_HOST: '192.168.1.10' })
  })

  it('brackets an IPv6 public host in the public URL but not in the host helper', () => {
    const v6 = record({
      uid: apiUid,
      listen: { protocol: 'https', resolvedAddress: 'fd00::2', resolvedPort: 8443 },
    })
    const owner = record({ uid: webUid, dependsOn: [{ uid: apiUid }] })
    const { env } = renderDependencyEnv({
      owner,
      records: [v6, owner],
      env: { API_PUBLIC: '${dep.publicUrl}', API_PUBLIC_HOST: '${dep.publicHost}' },
    })
    expect(env).toEqual({ API_PUBLIC: 'https://[fd00::2]:8443', API_PUBLIC_HOST: 'fd00::2' })
  })

  it('renders the sole dependency through dep, with or without alias', () => {
    const noAlias = record({ uid: webUid, dependsOn: [{ uid: apiUid }] })
    expect(renderDependencyEnv({ owner: noAlias, records: [api, noAlias], env: { X: '${dep.url}' } }).env.X)
      .toBe('http://localhost:8201')
    expect(renderDependencyEnv({ owner: web, records: [api, web], env: { X: '${dep.url}' } }).env.X)
      .toBe('http://localhost:8201')
  })

  it('fails dep sugar with zero or multiple dependencies', () => {
    const none = record({ uid: webUid })
    const many = record({
      uid: webUid,
      dependsOn: [{ uid: apiUid }, { uid: authUid }],
    })
    const auth = record({ uid: authUid, listen: { resolvedAddress: '127.0.0.1', resolvedPort: 8202 } })
    expect(() => renderDependencyEnv({ owner: none, records: [none], env: { X: '${dep.url}' } }))
      .toThrow(/no dependency|dep/)
    expect(() => renderDependencyEnv({ owner: many, records: [api, auth, many], env: { X: '${dep.url}' } }))
      .toThrow(/multiple|ambigu|dep/)
  })

  it('renders uid and uid-prefix references', () => {
    const { env } = renderDependencyEnv({
      owner: web,
      records: [api, web],
      env: { A: `\${${apiUid}.url}`, B: `\${${apiUid.slice(0, 8)}.port}` },
    })
    expect(env).toEqual({ A: 'http://localhost:8201', B: '8201' })
  })

  it('supports several references inside one value', () => {
    const { env } = renderDependencyEnv({
      owner: web,
      records: [api, web],
      env: { X: '${api.host}:${api.port}' },
    })
    expect(env.X).toBe('localhost:8201')
  })

  it('passes literal values through unchanged', () => {
    const { env, unset } = renderDependencyEnv({
      owner: web,
      records: [api, web],
      env: { LITERAL: 'http://example.com', NO_TEMPLATE: 'plain text' },
    })
    expect(env).toEqual({ LITERAL: 'http://example.com', NO_TEMPLATE: 'plain text' })
    expect(unset).toEqual([])
  })

  it('never uses the internal upstream port', () => {
    const target = record({
      uid: apiUid,
      upstreamPort: 9999,
      listen: { protocol: 'http', resolvedAddress: '127.0.0.1', resolvedPort: 8201 },
    })
    const owner = record({ uid: webUid, dependsOn: [{ uid: apiUid, alias: 'api' }] })
    expect(renderDependencyEnv({ owner, records: [target, owner], env: { X: '${api.url}' } }).env.X)
      .toBe('http://localhost:8201')
  })

  it('renders a dangling selector that currently resolves', () => {
    const owner = record({
      uid: webUid,
      dependsOnSelector: [{ selector: 'id:api', alias: 'api' }],
    })
    expect(renderDependencyEnv({ owner, records: [api, owner], env: { X: '${api.url}' } }).env.X)
      .toBe('http://localhost:8201')
  })

  it('throws a typed error for unresolved hard bindings', () => {
    const owner = record({
      uid: webUid,
      dependsOnSelector: [{ selector: 'id:future', alias: 'future' }],
    })
    try {
      renderDependencyEnv({ owner, records: [owner], env: { API_BASE: '${future.url}' } })
      throw new Error('expected throw')
    }
    catch (error) {
      expect(error).toBeInstanceOf(UnresolvedDependencyError)
      expect((error as UnresolvedDependencyError).envKey).toBe('API_BASE')
      expect((error as UnresolvedDependencyError).selector).toBe('id:future')
    }
  })

  it('renders an unbound soft binding as an empty value', () => {
    const { env, unset } = renderDependencyEnv({
      owner: web,
      records: [api, web],
      env: { VITE_IBN_BASE_API: '${ibn.url}' },
    })
    expect(env).toEqual({ VITE_IBN_BASE_API: '' })
    expect(unset).toEqual([])
  })

  it('drops an unbound optional key instead of emptying it', () => {
    const { env, unset } = renderDependencyEnv({
      owner: web,
      records: [api, web],
      env: { VITE_IBN_BASE_API: '${ibn.url?}' },
    })
    expect(env).toEqual({})
    expect(unset).toEqual(['VITE_IBN_BASE_API'])
  })

  it('renders an optional template normally once the alias is bound', () => {
    const owner = record({
      uid: webUid,
      dependsOn: [{ uid: apiUid, alias: 'ibn' }],
    })
    const { env, unset } = renderDependencyEnv({ owner, records: [api, owner], env: { X: '${ibn.url?}' } })
    expect(env).toEqual({ X: 'http://localhost:8201' })
    expect(unset).toEqual([])
  })

  it('drops an optional key whose declared target no longer resolves', () => {
    // Pruning the backend checkout must not stop the dependent from starting.
    const owner = record({ uid: webUid, dependsOn: [{ uid: apiUid, alias: 'ibn' }] })
    const orphan = record({ uid: apiUid, cwd: '/gone' })
    const { env, unset } = renderDependencyEnv({ owner, records: [orphan, owner], env: { X: '${ibn.url?}' } })
    expect(env).toEqual({})
    expect(unset).toEqual(['X'])
  })

  it('still blocks a non-optional template whose declared target vanished', () => {
    const owner = record({ uid: webUid, dependsOn: [{ uid: apiUid, alias: 'ibn' }] })
    const orphan = record({ uid: apiUid, cwd: '/gone' })
    expect(() => renderDependencyEnv({ owner, records: [orphan, owner], env: { X: '${ibn.url}' } }))
      .toThrow(UnresolvedDependencyError)
  })

  it('reports soft-unbound keys as empty rather than injected', () => {
    const { env, empty, unset } = renderDependencyEnv({ owner: web, records: [api, web], env: { X: '${ibn.url}', Y: '${ibn.url?}' } })
    expect(env).toEqual({ X: '' })
    expect(empty).toEqual(['X'])
    expect(unset).toEqual(['Y'])
  })

  it('applyRenderedEnv deletes an unset key from the inherited environment', () => {
    // The daemon's own process.env may carry the variable; writing '' would
    // shadow a .env file the child reads, so the key must be absent.
    const rendered = renderDependencyEnv({ owner: web, records: [api, web], env: { VITE_IBN_BASE_API: '${ibn.url?}' } })
    const merged = applyRenderedEnv({ PATH: '/bin', VITE_IBN_BASE_API: 'http://stale' }, rendered)
    expect(merged).toEqual({ PATH: '/bin' })
    expect('VITE_IBN_BASE_API' in merged).toBe(false)
  })

  it('rejects an optional template that is part of a larger value', () => {
    expect(() => renderDependencyEnv({
      owner: web,
      records: [api, web],
      env: { X: 'https://${ibn.host?}:${ibn.port?}' },
    })).toThrow(/optional|whole value/)
  })

  it('rejects an unbound alias inside a larger value', () => {
    expect(() => renderDependencyEnv({
      owner: web,
      records: [api, web],
      env: { X: 'https://${ibn.host}:${ibn.port}' },
    })).toThrow(/unbound|larger value/)
  })

  it('rejects unknown helpers and ambiguous uid prefixes', () => {
    expect(() => renderDependencyEnv({ owner: web, records: [api, web], env: { X: '${api.bogus}' } }))
      .toThrow(/helper|bogus/)
    expect(() => renderDependencyEnv({ owner: web, records: [api, web], env: { X: '${aaa.url}' } }))
      .toThrow(/ambigu|multiple|prefix/)
  })
})
