import { createRootCA, generateCertificate } from '@stacksjs/tlsx'
import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { X509Certificate } from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import {
  canonicalIp,
  certIncludesSanIps,
  normalizeSha256Fingerprint,
  parseSanNames,
  parseSha256HashesFromSecurityListing,
  readCertCommonName,
  readCertSha256Fingerprint,
} from '../src/cert-inspect'

describe('cert-inspect', () => {
  describe('normalizeSha256Fingerprint', () => {
    it('strips openssl prefix and colons', () => {
      expect(normalizeSha256Fingerprint('sha256 Fingerprint=AB:CD:EF')).toBe('ABCDEF')
    })

    it('normalizes security listing lines', () => {
      expect(normalizeSha256Fingerprint('SHA-256 hash: ab12cd34')).toBe('AB12CD34')
    })
  })

  describe('reads a real cert via tlsx (no openssl)', () => {
    let certPath: string
    let dir: string
    let pem: string

    beforeAll(async () => {
      const ca = await createRootCA()
      pem = ca.certificate
      dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rpx-certinspect-'))
      certPath = path.join(dir, 'ca.crt')
      fs.writeFileSync(certPath, pem)
    })
    afterAll(() => { if (dir) fs.rmSync(dir, { recursive: true, force: true }) })

    it('reads the SHA-256 fingerprint matching crypto.X509Certificate', () => {
      const expected = normalizeSha256Fingerprint(new X509Certificate(pem).fingerprint256)
      expect(readCertSha256Fingerprint(certPath)).toBe(expected)
      expect(readCertSha256Fingerprint(certPath)).toMatch(/^[A-F0-9]{64}$/)
    })

    it('reads the common name', () => {
      expect(readCertCommonName(certPath)).toBe('Local Development Root CA')
    })

    it('returns null for a missing/garbage cert instead of throwing', () => {
      expect(readCertSha256Fingerprint(path.join(dir, 'nope.crt'))).toBeNull()
      expect(readCertCommonName(path.join(dir, 'nope.crt'))).toBeNull()
    })
  })

  describe('parseSha256HashesFromSecurityListing', () => {
    it('collects hashes from security -Z output', () => {
      const listing = `
SHA-256 hash: AABBCCDD00112233
label: rpx.localhost
SHA-256 hash: 44556677
`
      expect(parseSha256HashesFromSecurityListing(listing)).toEqual([
        'AABBCCDD00112233',
        '44556677',
      ])
    })
  })

  describe('canonicalIp', () => {
    it('leaves IPv4 untouched and lowercases/expands IPv6', () => {
      expect(canonicalIp('192.168.1.20')).toBe('192.168.1.20')
      // `::1` and the fully-expanded form must compare equal.
      expect(canonicalIp('::1')).toBe(canonicalIp('0:0:0:0:0:0:0:1'))
      expect(canonicalIp('FE80::1')).toBe(canonicalIp('fe80:0:0:0:0:0:0:1'))
    })
  })

  describe('parseSanNames', () => {
    it('splits a subjectAltName string into dns and canonical ip sets', () => {
      const san = parseSanNames('DNS:rpx.localhost, DNS:*.localhost, IP Address:127.0.0.1, IP Address:0:0:0:0:0:0:0:1')
      expect(san.dns.has('rpx.localhost')).toBe(true)
      expect(san.dns.has('*.localhost')).toBe(true)
      expect(san.ips.has('127.0.0.1')).toBe(true)
      expect(san.ips.has(canonicalIp('::1'))).toBe(true)
    })
  })

  describe('certIncludesSanIps', () => {
    let ipCertPath: string
    let ipDir: string

    beforeAll(async () => {
      const ca = await createRootCA()
      const leaf = await generateCertificate({
        domain: 'rpx.localhost',
        domains: ['rpx.localhost', 'localhost'],
        altNameIPs: ['127.0.0.1', '::1', '192.168.1.20'],
        commonName: 'rpx.localhost',
        rootCA: { certificate: ca.certificate, privateKey: ca.privateKey },
      })
      ipDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rpx-ipsan-'))
      ipCertPath = path.join(ipDir, 'leaf.crt')
      fs.writeFileSync(ipCertPath, leaf.certificate)
    })
    afterAll(() => { if (ipDir) fs.rmSync(ipDir, { recursive: true, force: true }) })

    it('is true when every requested IP has an iPAddress SAN (::1 in any notation)', () => {
      expect(certIncludesSanIps(ipCertPath, ['127.0.0.1', '192.168.1.20'])).toBe(true)
      expect(certIncludesSanIps(ipCertPath, ['0:0:0:0:0:0:0:1'])).toBe(true)
      // An empty list is vacuously covered.
      expect(certIncludesSanIps(ipCertPath, [])).toBe(true)
    })

    it('is false for an IP the cert does not name, and false (not a throw) for a missing file', () => {
      expect(certIncludesSanIps(ipCertPath, ['10.0.0.99'])).toBe(false)
      expect(certIncludesSanIps(path.join(ipDir, 'nope.crt'), ['127.0.0.1'])).toBe(false)
    })
  })
})
