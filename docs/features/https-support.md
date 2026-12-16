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

## One CA for every rpx daemon service

A daemon-owned rpx installation persists one canonical **Root CA** at
`~/.stacks/rpx/ca/rpx-root-ca.crt` (the adjacent private key is mode `0600`).
The daemon signs separate leaf certificates for the shared gateway, dedicated
listeners, and the Dashboard from that one Root CA. A remote client therefore
installs one public file and can trust every daemon HTTPS endpoint whose leaf
contains the opened hostname or IP as a SAN.

The daemon creates the canonical CA on its first HTTPS start and reuses it on
every subsequent start. Leaf certificate files may remain under their own
service directories; they are not trust anchors. Library callers that supply a
custom TLS base directory continue to control their own CA unless they opt into
the daemon canonical CA explicitly.

Trust the daemon CA once per client machine:

```bash
# Linux (Debian/Ubuntu)
sudo cp ~/.stacks/rpx/ca/rpx-root-ca.crt /usr/local/share/ca-certificates/rpx-root-ca.crt
sudo update-ca-certificates

# Linux (Fedora/RHEL)
sudo cp ~/.stacks/rpx/ca/rpx-root-ca.crt /etc/pki/ca-trust/source/anchors/rpx-root-ca.crt
sudo update-ca-trust extract

# macOS
sudo security add-trusted-cert -d -r trustRoot -k /Library/Keychains/System.keychain ~/.stacks/rpx/ca/rpx-root-ca.crt

# Windows (Administrator)
certutil -addstore -f "ROOT" %USERPROFILE%\.stacks\rpx\ca\rpx-root-ca.crt
```

> Firefox keeps its own trust store (NSS). Either import the CA in Firefox, or set `security.enterprise_roots.enabled` to `true` so it reads the system store.

## Accessing services by IP address

When you reach a service by an IP literal (`https://127.0.0.1:8443`, `https://192.168.1.20:8443`) instead of a hostname, two extra things have to line up. rpx handles both automatically:

1. **The IP must be in the certificate's SAN list.** A hostname SAN never matches an IP, so the leaf has to carry the address as an `iPAddress` SAN. rpx's shared dev certificate now includes the loopback pair **and every real (non-internal, non-virtual) address of this machine** — the addresses a browser on the same LAN would type. Docker/veth/link-local interfaces are skipped. If the machine grows a new network interface, the shared cert is re-minted from the same Root CA to add it, so nothing extra needs configuring.

2. **An IP-literal request sends no SNI.** With no server name, the TLS listener falls back to its default context; rpx serves a certificate that covers the IP, so the handshake still validates.

The Dashboard console follows the same rule. Its default `management.host` is `auto`: the console binds this machine's LAN address over TLS for remote clients, plus `http://localhost:<port>` in plain HTTP for a browser on the machine itself — no dev CA to trust there. An explicit loopback address binds plain HTTP only; an explicit wildcard (`0.0.0.0`) keeps TLS on every interface and gets no loopback alias, because one wildcard socket already owns the loopback address.

Because a plain-HTTP console has no certificate to stop the handshake, both the console and the per-site panel check the `Host` header instead: only loopback names, this machine's own addresses, the bound address and any `management.allowHosts` entry are accepted, and everything else gets `403`. Without that check a page on an attacker-controlled domain whose DNS resolves to `127.0.0.1` could read `/status.json` (env and registration JSON included) or fire lifecycle actions.

A dedicated listener answers on **two** local addresses: the one it is configured with, and the loopback address of the same family (`127.0.0.1`, or `::1` for an IPv6 bind) on the same port. The loopback alias speaks **plain HTTP** — `localhost` needs no certificate and no TLS, and OAuth redirect URIs insist on `http` there — so a site bound to `192.168.1.20:8443` is reachable at both `https://192.168.1.20:8443` and `http://localhost:8443`. The loopback bind is best-effort: when another process already owns that loopback port, rpx logs a warning, keeps serving the configured address, and publishes no localhost URL rather than one that points elsewhere. Same-number listeners (`port: 'upstream'`) are the exception — the child process owns the loopback port itself, so rpx binds the configured address only. A listener that already binds loopback or a wildcard keeps its configured protocol, and its leaf names `localhost`.

For a dedicated, long-lived deployment (a Raspberry Pi, a LAN box that answers a fixed private IP and/or a `.local` name), use [`localCa`](/advanced/lan-gateway) to pin exactly the hosts and IPs you want on the leaf and optionally install trust automatically with `--install-trust`.

## Remote clients: trust one daemon CA

A daemon-owned RPX installation has one client-installable Root CA at
`~/.stacks/rpx/ca/rpx-root-ca.crt`. Dedicated IP listeners, the Dashboard, and
the shared development gateway use separate leaf certificates, but every leaf is
signed by this same Root CA. The private sibling
`~/.stacks/rpx/ca/rpx-root-ca.key` never leaves the development machine.

After upgrading to unified CA support, restart the daemon so it reissues any
existing leaves. Older CA files under `~/.stacks/ssl`, `dedicated-ca`, and
`dashboard-ca` may remain on disk for rollback diagnosis, but they are not a
remote-client trust source.

On a Mac that opens a remote development machine, copy and install only the
public canonical CA:

```bash
scp <user>@<dev-host>:~/.stacks/rpx/ca/rpx-root-ca.crt ~/Downloads/rpx-root-ca.crt
sudo security add-trusted-cert -d -r trustRoot \
  -k /Library/Keychains/System.keychain \
  ~/Downloads/rpx-root-ca.crt
```

Restart the browser after import. A trusted CA makes a connection trusted only
when the endpoint leaf is signed by that CA and its SAN contains the opened
domain or IP. Certificate matching does **not** include a port, so an IP URL
requires that IP as an `iPAddress` SAN regardless of the port number.
