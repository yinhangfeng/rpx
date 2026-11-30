import type { SingleProxyConfig } from '../src/types'
import { beforeEach, describe, expect, it, mock } from 'bun:test'
import path from 'node:path'
import {
  buildRegistryTlsProxyOptions,
  generateSSLPaths,
  generateWildcardPatterns,
  httpsConfig,
  localMachineIps,
} from '../src/https'

describe('https', () => {
  beforeEach(() => {
    // Reset mocks and spies
    mock.restore()
  })

  describe('generateWildcardPatterns', () => {
    it('never wildcards a bare two-label domain (would cover a whole TLD)', () => {
      const patterns = generateWildcardPatterns('example.com')
      expect(patterns).toContain('example.com')
      expect(patterns).not.toContain('*.com')
    })

    it('generates patterns for subdomains', () => {
      const patterns = generateWildcardPatterns('api.example.com')
      expect(patterns).toContain('api.example.com')
      expect(patterns).toContain('*.example.com')
    })

    it('never wildcards a second-level public suffix like co.uk', () => {
      const patterns = generateWildcardPatterns('example.co.uk')
      expect(patterns).toContain('example.co.uk')
      expect(patterns).not.toContain('*.co.uk')
    })

    it('still wildcards a registered domain under a second-level suffix', () => {
      const patterns = generateWildcardPatterns('api.example.co.uk')
      expect(patterns).toContain('api.example.co.uk')
      expect(patterns).toContain('*.example.co.uk')
    })

    it('handles single-level domains', () => {
      const patterns = generateWildcardPatterns('localhost')
      expect(patterns).toEqual(['localhost'])
    })
  })

  describe('generateSSLPaths', () => {
    it('generates default SSL paths', () => {
      const paths = generateSSLPaths()
      expect(paths.caCertPath).toContain('stacks.localhost.ca.crt')
      expect(paths.certPath).toContain('stacks.localhost.crt')
      expect(paths.keyPath).toContain('stacks.localhost.key')
    })

    it('generates SSL paths for a specific domain', () => {
      const paths = generateSSLPaths({ to: 'example.com' })
      expect(paths.caCertPath).toContain('example.com.ca.crt')
      expect(paths.certPath).toContain('example.com.crt')
      expect(paths.keyPath).toContain('example.com.key')
    })

    it('uses custom base path if provided', () => {
      const customBasePath = '/tmp/ssl'
      const paths = generateSSLPaths({
        to: 'example.com',
        https: {
          basePath: customBasePath,
        },
      })

      expect(paths.caCertPath).toBe(path.join(customBasePath, 'example.com.ca.crt'))
      expect(paths.certPath).toBe(path.join(customBasePath, 'example.com.crt'))
      expect(paths.keyPath).toBe(path.join(customBasePath, 'example.com.key'))
    })

    it('sanitizes wildcards in domain names', () => {
      const paths = generateSSLPaths({ to: '*.example.com' })
      expect(paths.caCertPath).toContain('wildcard.example.com.ca.crt')
      expect(paths.certPath).toContain('wildcard.example.com.crt')
      expect(paths.keyPath).toContain('wildcard.example.com.key')
    })
  })

  describe('httpsConfig', () => {
    it('generates default SSL configuration', () => {
      const options: SingleProxyConfig = {
        from: 'localhost:3000',
        to: 'example.com',
        cleanUrls: false,
        vitePluginUsage: false,
        verbose: false,
        https: true,
        cleanup: false,
      }

      const config = httpsConfig(options)
      expect(config.commonName).toBe('example.com')
      // Check for subjectAltNames
      expect(Array.isArray(config.subjectAltNames)).toBe(true)

      // Look for the domain in the subjectAltNames
      const hasDomain = config.subjectAltNames!.some(
        (altName: any) => altName.type === 2 && altName.value === 'example.com',
      )
      expect(hasDomain).toBe(true)
    })

    it('includes all required fields', () => {
      const options: SingleProxyConfig = {
        from: 'localhost:3000',
        to: 'example.com',
        cleanUrls: false,
        vitePluginUsage: false,
        verbose: true,
        https: true,
        cleanup: false,
      }

      const config = httpsConfig(options)
      expect(config).toHaveProperty('commonName')
      expect(config).toHaveProperty('countryName')
      expect(config).toHaveProperty('stateName')
      expect(config).toHaveProperty('localityName')
      expect(config).toHaveProperty('organizationName')
      expect(config).toHaveProperty('subjectAltNames')
      expect(config).toHaveProperty('validityDays')
      expect(config).toHaveProperty('keyPath')
      expect(config).toHaveProperty('certPath')
      expect(config).toHaveProperty('caCertPath')
    })

    it('always includes the loopback pair in altNameIPs so https://127.0.0.1:port is trusted', () => {
      const options: SingleProxyConfig = {
        from: 'localhost:3000',
        to: 'example.com',
        cleanUrls: false,
        vitePluginUsage: false,
        verbose: false,
        https: true,
        cleanup: false,
      }
      const config = httpsConfig(options)
      expect(config.altNameIPs).toContain('127.0.0.1')
      expect(config.altNameIPs).toContain('::1')
    })
  })

  describe('localMachineIps', () => {
    it('always includes the loopback pair', () => {
      const ips = localMachineIps({})
      expect(ips).toContain('127.0.0.1')
      expect(ips).toContain('::1')
    })

    it('adds real interface IPs but skips internal, virtual (docker/veth) and IPv6 link-local', () => {
      const ips = localMachineIps({
        lo: [
          { address: '127.0.0.1', family: 'IPv4', internal: true } as any,
          { address: '::1', family: 'IPv6', internal: true } as any,
        ],
        eth0: [
          { address: '192.168.1.20', family: 'IPv4', internal: false } as any,
          { address: 'fdbd::1', family: 'IPv6', internal: false } as any,
          { address: 'fe80::216:3eff:fe7a:a3ef', family: 'IPv6', internal: false } as any,
        ],
        docker0: [{ address: '172.17.0.1', family: 'IPv4', internal: false } as any],
        'br-abc': [{ address: '172.19.0.1', family: 'IPv4', internal: false } as any],
        veth123: [{ address: 'fe80::1', family: 'IPv6', internal: false } as any],
      })
      expect(ips).toContain('192.168.1.20')
      expect(ips).toContain('fdbd::1')
      expect(ips).not.toContain('172.17.0.1') // docker bridge
      expect(ips).not.toContain('172.19.0.1') // user-defined docker bridge (br-*)
      expect(ips).not.toContain('fe80::216:3eff:fe7a:a3ef') // link-local
      // loopback still present
      expect(ips).toContain('127.0.0.1')
      expect(ips).toContain('::1')
    })

    it('drops the whole fe80::/10 link-local range and numeric-family IPv6 too', () => {
      const ips = localMachineIps({
        eth0: [
          // fe80..febf is link-local; test both string and numeric family.
          { address: 'fe80::1', family: 'IPv6', internal: false } as any,
          { address: 'febf::1', family: 6, internal: false } as any,
          // A global-unicast v6 with numeric family must still be kept.
          { address: '2001:db8::1', family: 6, internal: false } as any,
        ],
      })
      expect(ips).not.toContain('fe80::1')
      expect(ips).not.toContain('febf::1')
      expect(ips).toContain('2001:db8::1')
    })

    it('skips WireGuard / tun / K8s CNI (cni/flannel/cali/cilium) interfaces', () => {
      const ips = localMachineIps({
        wg0: [{ address: '10.8.0.2', family: 'IPv4', internal: false } as any],
        tun0: [{ address: '10.9.0.2', family: 'IPv4', internal: false } as any],
        cni0: [{ address: '10.244.0.1', family: 'IPv4', internal: false } as any],
        'flannel.1': [{ address: '10.244.0.0', family: 'IPv4', internal: false } as any],
        cilium_host: [{ address: '10.0.1.1', family: 'IPv4', internal: false } as any],
        eth0: [{ address: '192.168.1.50', family: 'IPv4', internal: false } as any],
      })
      expect(ips).toContain('192.168.1.50')
      for (const virtual of ['10.8.0.2', '10.9.0.2', '10.244.0.1', '10.244.0.0', '10.0.1.1'])
        expect(ips).not.toContain(virtual)
    })

    it('returns just the loopback pair for empty interfaces', () => {
      expect(localMachineIps({})).toEqual(['127.0.0.1', '::1'])
    })
  })

  describe('buildRegistryTlsProxyOptions', () => {
    it('carries local machine IPs into altNameIPs so LAN IP:port is covered', () => {
      const opts = buildRegistryTlsProxyOptions(['app.localhost'], 'app.localhost')
      expect(typeof opts.https).toBe('object')
      const https = opts.https as { altNameIPs?: string[] }
      expect(https.altNameIPs).toContain('127.0.0.1')
      expect(https.altNameIPs).toContain('::1')
    })
  })
})
