# HTTPS Support

rpx provides robust HTTPS support for your local development environment. This enables you to develop and test features that require secure connections without the complexity of manually setting up certificates.

## Key Features

- **Automatic HTTPS Configuration**: Enabled by default with zero configuration
- **Automatic Certificate Generation**: Self-signed certificates created and installed automatically
- **Certificate Authority**: Creates and installs a local CA certificate for trusted connections
- **HTTP to HTTPS Redirection**: Automatically redirects HTTP requests to HTTPS
- **Flexible Configuration**: Use the default settings or customize as needed

## Why Use HTTPS Locally

Using HTTPS in your local development environment is beneficial for several reasons:

1. **Testing Secure-Only Features**: Some features like service workers, secure cookies, and certain browser APIs only work in secure contexts
2. **More Accurate Testing**: Your production environment likely uses HTTPS, so testing in a similar environment catches issues earlier
3. **Modern Browser APIs**: Many modern APIs require secure contexts
4. **Security Headers Testing**: Test security headers like HSTS, CSP, etc., in a realistic environment

## Configuration

HTTPS is enabled by default with rpx. You can use it with minimal configuration:

### Simple Configuration

```ts
// Enabled by default
startProxy({
  from: 'localhost:3000',
  to: 'myapp.test',
  https: true // This is the default, so it's optional
})
```

### Advanced Configuration

For more control, you can specify certificate paths and details:

```ts
import os from 'node:os'
import path from 'node:path'

startProxy({
  from: 'localhost:3000',
  to: 'myapp.test',
  https: {
    domain: 'myapp.test',
    caCertPath: path.join(os.homedir(), '.rpx', 'ssl', 'myapp.test.ca.crt'),
    certPath: path.join(os.homedir(), '.rpx', 'ssl', 'myapp.test.crt'),
    keyPath: path.join(os.homedir(), '.rpx', 'ssl', 'myapp.test.key'),
    altNameIPs: ['127.0.0.1'],
    altNameURIs: ['localhost'],
    organizationName: 'My Organization',
    countryName: 'US',
    stateName: 'California',
    localityName: 'San Francisco',
    commonName: 'myapp.test',
    validityDays: 365,
  }
})
```

## CLI Usage

```bash
# HTTPS is enabled by default
rpx --from localhost:3000 --to myapp.test

# Disable HTTPS if needed
rpx --from localhost:3000 --to myapp.test --no-https

# Specify custom certificate paths
rpx --from localhost:3000 --to myapp.test --keyPath ./certs/key.pem --certPath ./certs/cert.pem
```

## Bun Plugin

```ts
import rpxPlugin from 'bun-plugin-rpx'

export default {
  plugins: [
    rpxPlugin({
      domain: 'myapp.test',
      https: true // Default is true, so this is optional
    })
  ]
}
```

## Certificate Trust

When rpx generates certificates, it attempts to add them to your system's trust store. You may need to approve this operation, which typically requires administrative privileges.

If you encounter certificate warnings in your browser, you may need to manually trust the generated CA certificate. See [Advanced SSL Configuration](/advanced/ssl-configuration) for more details.

## One CA for every rpx service

rpx does **not** issue a pile of unrelated self-signed certificates. It creates a single local **Root CA** once (persisted at `~/.stacks/ssl/rpx-root-ca.crt`, private key mode `0600`) and signs every per-service leaf certificate from it. Because the CA is a singleton, you only ever trust **one** file, and every current and future rpx HTTPS service is trusted automatically.

The CA is created on the **first** run that needs HTTPS (`rpx start`, the daemon, or `rpx gateway`) and reused on every subsequent run — it is never regenerated unless you delete it.

Trust it once per machine:

```bash
# Linux (Debian/Ubuntu)
sudo cp ~/.stacks/ssl/rpx-root-ca.crt /usr/local/share/ca-certificates/
sudo update-ca-certificates

# Linux (Fedora/RHEL)
sudo cp ~/.stacks/ssl/rpx-root-ca.crt /etc/pki/ca-trust/source/anchors/
sudo update-ca-trust extract

# macOS
sudo security add-trusted-cert -d -r trustRoot -k /Library/Keychains/System.keychain ~/.stacks/ssl/rpx-root-ca.crt

# Windows (Administrator)
certutil -addstore -f "ROOT" %USERPROFILE%\.stacks\ssl\rpx-root-ca.crt
```

> Firefox keeps its own trust store (NSS). Either import the CA in Firefox, or set `security.enterprise_roots.enabled` to `true` so it reads the system store.

## Accessing services by IP address

When you reach a service by an IP literal (`https://127.0.0.1:8443`, `https://192.168.1.20:8443`) instead of a hostname, two extra things have to line up. rpx handles both automatically:

1. **The IP must be in the certificate's SAN list.** A hostname SAN never matches an IP, so the leaf has to carry the address as an `iPAddress` SAN. rpx's shared dev certificate now includes the loopback pair **and every real (non-internal, non-virtual) address of this machine** — the addresses a browser on the same LAN would type. Docker/veth/link-local interfaces are skipped. If the machine grows a new network interface, the shared cert is re-minted from the same Root CA to add it, so nothing extra needs configuring.

2. **An IP-literal request sends no SNI.** With no server name, the TLS listener falls back to its default context; rpx serves a certificate that covers the IP, so the handshake still validates.

For a dedicated, long-lived deployment (a Raspberry Pi, a LAN box that answers a fixed private IP and/or a `.local` name), use [`localCa`](/advanced/lan-gateway) to pin exactly the hosts and IPs you want on the leaf and optionally install trust automatically with `--install-trust`.
