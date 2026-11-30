import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * The site supervisor's `onSiteActivating` hook runs `ensureHostInDevCert`,
 * which reads `devSslConfig` and `onDemand`. A site can begin starting while
 * `runDaemon` is still awaiting its TLS bootstrap, so those bindings must be
 * declared by the time the supervisor is wired. When they are declared further
 * down, the hook throws `ReferenceError: Cannot access '…' before
 * initialization` and the booting host silently loses its dev-certificate
 * pre-warm (seen on a daemon restart with a registered site).
 */
describe('daemon init order', () => {
  const source = readFileSync(join(import.meta.dir, '..', 'src', 'daemon.ts'), 'utf8')
  const wiring = source.indexOf('onSiteActivating:')

  test('declares the hook state before wiring onSiteActivating', () => {
    expect(wiring).toBeGreaterThan(-1)

    for (const name of ['devSslConfig', 'onDemand']) {
      const declared = source.search(new RegExp(`\\b(?:let|const)\\s+${name}\\b`))
      expect(declared, `${name} is not declared in daemon.ts`).toBeGreaterThan(-1)
      expect(declared, `${name} is declared after onSiteActivating is wired`).toBeLessThan(wiring)
    }
  })
})
