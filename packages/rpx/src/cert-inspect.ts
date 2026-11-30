import { isIP } from 'node:net'
import { getCertCommonName, getCertificateFromCertPemOrPath, getCertSha256Fingerprint, isCertValidForDomain, verifyServerChain } from '@stacksjs/tlsx'

// Cert inspection lives in tlsx (Node's crypto.X509Certificate under the hood) —
// rpx just adapts the results to its null-on-failure contract. Never openssl.

/** Canonical form of an IP for SAN comparison (IPv6 zero-groups expanded, lowercase). */
export function canonicalIp(ip: string): string {
  const family = isIP(ip)
  if (family === 4)
    return ip
  if (family !== 6)
    return ip.toLowerCase()
  let head: string[] = []
  let tail: string[] = []
  const [left, right] = ip.split('::')
  head = left ? left.split(':') : []
  tail = right ? right.split(':') : []
  // An embedded IPv4 tail (::ffff:192.168.0.1) becomes two hex groups.
  const expandV4 = (groups: string[]): string[] => groups.flatMap((g) => {
    if (!g.includes('.'))
      return [g]
    const octets = g.split('.').map(o => Number.parseInt(o, 10))
    return [((octets[0] << 8) | octets[1]).toString(16), ((octets[2] << 8) | octets[3]).toString(16)]
  })
  head = expandV4(head)
  tail = expandV4(tail)
  const missing = ip.includes('::') ? 8 - head.length - tail.length : 0
  const groups = [...head, ...Array.from({ length: Math.max(0, missing) }, () => '0'), ...tail]
  return groups.map(g => Number.parseInt(g || '0', 16).toString(16)).join(':')
}

/** Parse Node's `subjectAltName` string into the dNSName and iPAddress sets. */
export function parseSanNames(subjectAltName: string | undefined): { dns: Set<string>, ips: Set<string> } {
  const dns = new Set<string>()
  const ips = new Set<string>()
  for (const raw of (subjectAltName ?? '').split(',')) {
    const part = raw.trim()
    if (part.startsWith('DNS:'))
      dns.add(part.slice('DNS:'.length).toLowerCase())
    else if (part.startsWith('IP Address:'))
      ips.add(canonicalIp(part.slice('IP Address:'.length)))
  }
  return { dns, ips }
}

/**
 * True when the cert at `certPath` carries an iPAddress SAN for every IP in
 * `ips` (canonicalised so `::1` matches `0:0:0:0:0:0:0:1`). An empty `ips`
 * list is vacuously covered. `false` on any read/parse failure so the caller
 * regenerates rather than trusting a cert it couldn't inspect. tlsx's
 * `isCertValidForDomain` deliberately does NOT match IP SANs, so this is the
 * IP-literal counterpart to {@link certIncludesSanHostnames}.
 */
export function certIncludesSanIps(certPath: string, ips: string[]): boolean {
  if (ips.length === 0)
    return true
  try {
    const cert = getCertificateFromCertPemOrPath(certPath)
    const san = parseSanNames(cert.subjectAltName)
    return ips.every(ip => san.ips.has(canonicalIp(ip)))
  }
  catch {
    return false
  }
}

/**
 * Normalize an X509 fingerprint (`AA:BB:..`) or a `security`-listing hash to
 * uppercase hex without separators, so values from different sources compare.
 */
export function normalizeSha256Fingerprint(raw: string): string {
  const value = raw.includes('=') ? raw.split('=').pop()! : raw
  return value.replace(/SHA-256\s+hash:\s*/gi, '').replace(/:/g, '').trim().toUpperCase()
}

export function readCertSha256Fingerprint(certPath: string): string | null {
  try {
    return getCertSha256Fingerprint(certPath)
  }
  catch {
    return null
  }
}

export function readCertCommonName(certPath: string): string | null {
  try {
    return getCertCommonName(certPath) || null
  }
  catch {
    return null
  }
}

export function certIncludesSanHostnames(certPath: string, hostnames: string[]): boolean {
  try {
    return hostnames.every(host => isCertValidForDomain(certPath, host))
  }
  catch {
    return false
  }
}

/**
 * True when the live server at `domain:port` presents a chain trusted by `caPath`
 * — a real TLS handshake pinned to the CA (tlsx `verifyServerChain`; no openssl).
 */
export function verifyHttpsChain(domain: string, caPath: string, port = 443): Promise<boolean> {
  return verifyServerChain(domain, caPath, port)
}

/**
 * Parse `security find-certificate -Z` listing lines into SHA-256 hashes.
 */
export function parseSha256HashesFromSecurityListing(listing: string): string[] {
  const hashes: string[] = []
  for (const line of listing.split('\n')) {
    const match = line.match(/SHA-256 hash:\s*([A-F0-9]+)/i)
    if (match)
      hashes.push(match[1]!.toUpperCase())
  }
  return hashes
}
