import path from 'node:path'

/** The sole client-installable Root CA for a daemon-owned rpx installation. */
export function canonicalRpxRootCaPath(home: string): string {
  return path.join(home, '.stacks', 'rpx', 'ca', 'rpx-root-ca.crt')
}

/** Never fall back to legacy per-flow CA files after the unified-CA migration. */
export function resolveRpxTrustAnchor(home: string, exists: (candidate: string) => boolean): string | null {
  const canonical = canonicalRpxRootCaPath(home)
  return exists(canonical) ? canonical : null
}
