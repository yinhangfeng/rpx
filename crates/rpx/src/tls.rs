//! Local CA and leaf certificate generation using legacy on-disk paths.

use std::path::{Path, PathBuf};
use std::sync::Arc;

use anyhow::{Context, Result, bail};
use rpx_core::state::{canonical_ca_dir, root_ca_cert_path, root_ca_key_path};
use rustls::ServerConfig;
use rustls::pki_types::pem::PemObject;
use rustls::pki_types::{CertificateDer, PrivateKeyDer};
use rustls::server::ResolvesServerCert;
use rustls::sign::CertifiedKey;

/// Shared ring crypto provider.
#[must_use]
#[allow(deprecated)]
pub(crate) fn crypto_provider() -> Arc<rustls::crypto::CryptoProvider> {
    Arc::new(rustls::crypto::ring::default_provider())
}

/// CA material loaded from disk.
#[derive(Clone)]
#[allow(dead_code)]
pub(crate) struct LocalCa {
    cert_pem: String,
    key_pem: String,
}

/// Generated PEM certificate/key pair.
#[derive(Debug, Clone)]
pub(crate) struct PemPair {
    /// Leaf certificate chain PEM.
    pub cert: String,
    /// Private key PEM.
    pub key: String,
}

/// Load an existing CA or generate one at the legacy shared-CA location.
pub(crate) fn load_or_create_shared_ca(ssl_dir: &Path, rpx_dir: &Path) -> Result<LocalCa> {
    let cert_path = root_ca_cert_path(ssl_dir);
    let key_path = root_ca_key_path(ssl_dir);
    if cert_path.is_file() && key_path.is_file() {
        let cert_pem = std::fs::read_to_string(&cert_path)
            .with_context(|| format!("failed to read {}", cert_path.display()))?;
        let key_pem = std::fs::read_to_string(&key_path)
            .with_context(|| format!("failed to read {}", key_path.display()))?;
        return Ok(LocalCa { cert_pem, key_pem });
    }
    // Older layouts placed a CA under `<rpxDir>/ca`; prefer it if present and valid.
    let canonical = canonical_ca_dir(rpx_dir);
    if let Some((cert, key)) = read_ca_dir(&canonical)? {
        return Ok(LocalCa { cert_pem: cert, key_pem: key });
    }
    std::fs::create_dir_all(ssl_dir)
        .with_context(|| format!("failed to create {}", ssl_dir.display()))?;
    let (cert_pem, key_pem) = generate_ca()?;
    write_private(&cert_path, cert_pem.as_bytes())?;
    write_private(&key_path, key_pem.as_bytes())?;
    Ok(LocalCa { cert_pem, key_pem })
}

fn read_ca_dir(dir: &Path) -> Result<Option<(String, String)>> {
    for cert_name in ["ca.crt", "rpx.crt", "root-ca.crt"] {
        let cert = dir.join(cert_name);
        if cert.is_file() {
            let key = dir.join("ca.key");
            let fallback = dir.join("rpx.key");
            let key_path = if key.is_file() { key } else { fallback };
            if key_path.is_file() {
                return Ok(Some((
                    std::fs::read_to_string(cert)?,
                    std::fs::read_to_string(key_path)?,
                )));
            }
        }
    }
    Ok(None)
}

fn write_private(path: &Path, bytes: &[u8]) -> Result<()> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    std::fs::write(path, bytes).with_context(|| format!("failed to write {}", path.display()))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        let _ = std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600));
    }
    Ok(())
}

/// Generate a self-signed root CA certificate and key PEM pair.
pub(crate) fn generate_ca() -> Result<(String, String)> {
    use rcgen::{BasicConstraints, DistinguishedName, DnType, IsCa, KeyPair, KeyUsagePurpose};

    let key = KeyPair::generate().context("generate CA key")?;
    let mut params = rcgen::CertificateParams::default();
    let mut dn = DistinguishedName::new();
    dn.push(DnType::CommonName, "rpx local development CA");
    dn.push(DnType::OrganizationName, "rpx");
    params.distinguished_name = dn;
    params.is_ca = IsCa::Ca(BasicConstraints::Unconstrained);
    params.key_usages = vec![
        KeyUsagePurpose::KeyCertSign,
        KeyUsagePurpose::CrlSign,
        KeyUsagePurpose::DigitalSignature,
    ];
    let not_before = time::OffsetDateTime::now_utc() - time::Duration::days(1);
    let not_after = time::OffsetDateTime::now_utc() + time::Duration::days(3650);
    params.not_before = not_before;
    params.not_after = not_after;
    let cert = params.self_signed(&key).context("self-sign CA")?;
    Ok((cert.pem(), key.serialize_pem()))
}

impl LocalCa {
    /// CA certificate PEM.
    #[must_use]
    pub(crate) fn cert_pem(&self) -> &str {
        &self.cert_pem
    }

    /// Generate a leaf certificate for the provided DNS names and IPs.
    ///
    /// # Errors
    ///
    /// Returns an error when the CA key cannot be parsed or signing fails.
    pub(crate) fn issue_leaf(&self, hosts: &[String]) -> Result<PemPair> {
        use rcgen::{
            CertificateParams, DistinguishedName, DnType, ExtendedKeyUsagePurpose, IsCa, KeyPair,
            KeyUsagePurpose,
        };

        let ca_key = KeyPair::from_pem(&self.key_pem).context("parse CA key")?;
        let ca_params =
            CertificateParams::from_ca_cert_pem(&self.cert_pem).context("parse CA certificate")?;
        let ca_cert = ca_params.self_signed(&ca_key).context("rebuild CA cert")?;

        let (mut dns, ips) = rpx_core::certs::classify_sans(hosts);
        if dns.is_empty() && ips.is_empty() {
            dns.push("localhost".to_owned());
        }
        let mut sans: Vec<rcgen::SanType> = Vec::new();
        for name in &dns {
            sans.push(rcgen::SanType::DnsName(name.clone().try_into().context("invalid DNS SAN")?));
        }
        for ip in &ips {
            sans.push(rcgen::SanType::IpAddress(*ip));
        }
        let leaf_key = KeyPair::generate().context("generate leaf key")?;
        let mut params = CertificateParams::default();
        let mut dn = DistinguishedName::new();
        dn.push(
            DnType::CommonName,
            dns.first().cloned().unwrap_or_else(|| "rpx.localhost".to_owned()),
        );
        params.distinguished_name = dn;
        params.is_ca = IsCa::NoCa;
        params.key_usages =
            vec![KeyUsagePurpose::DigitalSignature, KeyUsagePurpose::KeyEncipherment];
        params.extended_key_usages = vec![ExtendedKeyUsagePurpose::ServerAuth];
        params.subject_alt_names = sans;
        params.not_before = time::OffsetDateTime::now_utc() - time::Duration::days(1);
        params.not_after = time::OffsetDateTime::now_utc() + time::Duration::days(365);
        let cert =
            params.signed_by(&leaf_key, &ca_cert, &ca_key).context("sign leaf certificate")?;
        Ok(PemPair {
            cert: format!("{}{}", cert.pem(), self.cert_pem),
            key: leaf_key.serialize_pem(),
        })
    }
}

/// Parse PEM certificates.
pub(crate) fn parse_certs(pem: &str) -> Result<Vec<CertificateDer<'static>>> {
    let certs: Vec<_> = CertificateDer::pem_slice_iter(pem.as_bytes())
        .collect::<Result<Vec<_>, _>>()
        .context("parse PEM certificates")?;
    if certs.is_empty() {
        bail!("certificate PEM contained no certificates");
    }
    Ok(certs)
}

/// Parse a PEM private key.
pub(crate) fn parse_key(pem: &str) -> Result<PrivateKeyDer<'static>> {
    PrivateKeyDer::from_pem_slice(pem.as_bytes()).context("parse PEM private key")
}

/// Basic resolver that always returns one certified key (dev listeners).
pub(crate) struct SingleCertResolver {
    key: Arc<CertifiedKey>,
}

impl std::fmt::Debug for SingleCertResolver {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.debug_struct("SingleCertResolver").finish()
    }
}

impl SingleCertResolver {
    /// Build a resolver from a PEM pair.
    ///
    /// # Errors
    ///
    /// Returns an error when parsing or key loading fails.
    pub(crate) fn new(cert_pem: &str, key_pem: &str) -> Result<Self> {
        let certs = parse_certs(cert_pem)?;
        let key = parse_key(key_pem)?;
        let provider = crypto_provider();
        let signing_key = provider
            .key_provider
            .load_private_key(key)
            .map_err(|error| anyhow::anyhow!("load private key: {error}"))?;
        Ok(Self { key: Arc::new(CertifiedKey::new(certs, signing_key)) })
    }
}

impl ResolvesServerCert for SingleCertResolver {
    fn resolve(&self, _client_hello: rustls::server::ClientHello<'_>) -> Option<Arc<CertifiedKey>> {
        Some(Arc::clone(&self.key))
    }
}

/// On-demand SNI certificate resolver backed by the shared local CA.
pub(crate) struct DynamicSniResolver {
    ca: LocalCa,
    cache: std::sync::Mutex<std::collections::HashMap<String, Arc<CertifiedKey>>>,
}

impl std::fmt::Debug for DynamicSniResolver {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.debug_struct("DynamicSniResolver").finish_non_exhaustive()
    }
}

impl DynamicSniResolver {
    /// Create a resolver issuing certificates from `ca`.
    #[must_use]
    pub(crate) fn new(ca: LocalCa) -> Self {
        Self { ca, cache: std::sync::Mutex::new(std::collections::HashMap::new()) }
    }

    fn certified_key_for(&self, name: &str) -> Option<Arc<CertifiedKey>> {
        let key = name.to_ascii_lowercase();
        if let Ok(cache) = self.cache.lock()
            && let Some(found) = cache.get(&key)
        {
            return Some(Arc::clone(found));
        }
        let pair = self.ca.issue_leaf(std::slice::from_ref(&key)).ok()?;
        let certs = parse_certs(&pair.cert).ok()?;
        let private_key = parse_key(&pair.key).ok()?;
        let provider = crypto_provider();
        let signing_key = provider.key_provider.load_private_key(private_key).ok()?;
        let certified = Arc::new(CertifiedKey::new(certs, signing_key));
        if let Ok(mut cache) = self.cache.lock() {
            cache.insert(key, Arc::clone(&certified));
        }
        Some(certified)
    }
}

impl ResolvesServerCert for DynamicSniResolver {
    fn resolve(&self, client_hello: rustls::server::ClientHello<'_>) -> Option<Arc<CertifiedKey>> {
        let name = client_hello.server_name().unwrap_or("rpx.localhost");
        self.certified_key_for(name).or_else(|| self.certified_key_for("rpx.localhost"))
    }
}

/// Build a rustls config with a custom resolver.
///
/// # Errors
///
/// Returns an error when protocol versions cannot be selected.
pub(crate) fn server_config_with_resolver(
    resolver: Arc<dyn ResolvesServerCert>,
) -> Result<Arc<ServerConfig>> {
    let provider = crypto_provider();
    let config = ServerConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .context("rustls protocol versions")?
        .with_no_client_auth()
        .with_cert_resolver(resolver);
    Ok(Arc::new(config))
}

/// Default SSL directory `~/.stacks/ssl` (or `RPX_SSL_DIR`).
#[must_use]
pub(crate) fn ssl_dir() -> PathBuf {
    if let Some(dir) = std::env::var_os("RPX_SSL_DIR").filter(|value| !value.is_empty()) {
        return PathBuf::from(dir);
    }
    rpx_core::state::default_ssl_dir()
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    #[test]
    fn generated_ca_is_valid_self_signed_and_distinct_each_time() {
        let (cert, key) = generate_ca().expect("ca");
        assert!(cert.contains("BEGIN CERTIFICATE"));
        assert!(key.contains("PRIVATE KEY"));
        let certs = parse_certs(&cert).expect("parse certs");
        assert_eq!(certs.len(), 1);
        parse_key(&key).expect("parse key");
        let (cert2, _) = generate_ca().expect("second");
        assert_ne!(cert, cert2);
    }

    #[test]
    fn shared_ca_is_created_once_and_reused_from_ssl_directory() {
        let dir = TempDir::new().expect("tempdir");
        let ssl = dir.path().join("ssl");
        let rpx = dir.path().join("rpx");
        let first = load_or_create_shared_ca(&ssl, &rpx).expect("create");
        let cert_path = root_ca_cert_path(&ssl);
        let key_path = root_ca_key_path(&ssl);
        assert!(cert_path.is_file());
        assert!(key_path.is_file());
        assert_eq!(std::fs::read_to_string(&cert_path).expect("cert"), first.cert_pem());
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt as _;
            let mode = std::fs::metadata(&key_path).expect("meta").permissions().mode() & 0o777;
            assert_eq!(mode, 0o600);
        }
        let second = load_or_create_shared_ca(&ssl, &rpx).expect("load");
        assert_eq!(first.cert_pem(), second.cert_pem());
        assert_eq!(first.key_pem, second.key_pem);
    }

    #[test]
    fn canonical_ca_fallback_supports_legacy_filenames() {
        for (cert_name, key_name) in
            [("ca.crt", "ca.key"), ("rpx.crt", "rpx.key"), ("root-ca.crt", "rpx.key")]
        {
            let dir = TempDir::new().expect("tempdir");
            let ssl = dir.path().join("ssl");
            let rpx = dir.path().join("rpx");
            let ca_dir = canonical_ca_dir(&rpx);
            std::fs::create_dir_all(&ca_dir).expect("mkdir");
            let (cert, key) = generate_ca().expect("generate");
            std::fs::write(ca_dir.join(cert_name), &cert).expect("cert");
            std::fs::write(ca_dir.join(key_name), &key).expect("key");
            let loaded = load_or_create_shared_ca(&ssl, &rpx).expect("load legacy");
            assert_eq!(loaded.cert_pem(), cert);
            assert!(!root_ca_cert_path(&ssl).exists());
        }
    }

    #[test]
    fn broken_existing_ca_file_is_reported() {
        let dir = TempDir::new().expect("tempdir");
        let ssl = dir.path().join("ssl");
        let rpx = dir.path().join("rpx");
        let cert_path = root_ca_cert_path(&ssl);
        let key_path = root_ca_key_path(&ssl);
        std::fs::create_dir_all(cert_path.parent().expect("parent")).expect("mkdir");
        std::fs::create_dir_all(key_path.parent().expect("parent")).expect("mkdir");
        std::fs::write(&cert_path, "not a cert").expect("write");
        std::fs::write(&key_path, "not a key").expect("write");
        let loaded = load_or_create_shared_ca(&ssl, &rpx).expect("loads raw strings");
        assert_eq!(
            loaded.issue_leaf(&["app.test".to_owned()]).expect_err("cannot sign").to_string(),
            "parse CA key"
        );
    }

    #[test]
    fn leaf_contains_dns_ip_and_ca_chain_with_fallback() {
        let (cert, key) = generate_ca().expect("ca");
        let ca = LocalCa { cert_pem: cert.clone(), key_pem: key };
        let pair = ca
            .issue_leaf(&[
                "app.test".to_owned(),
                "APP.TEST".to_owned(),
                "127.0.0.1".to_owned(),
                "bad_host".to_owned(),
            ])
            .expect("leaf");
        assert!(pair.key.contains("PRIVATE KEY"));
        let certs = parse_certs(&pair.cert).expect("chain");
        assert_eq!(certs.len(), 2);
        let empty = ca.issue_leaf(&[]).expect("fallback");
        assert_eq!(parse_certs(&empty.cert).expect("chain").len(), 2);
        assert_ne!(pair.cert, empty.cert);
        for pem in [&pair.key, &empty.key] {
            parse_key(pem).expect("key");
        }
    }

    #[test]
    fn pem_parsing_rejects_empty_and_malformed_inputs() {
        assert!(parse_certs("").is_err());
        assert!(parse_certs("garbage").is_err());
        assert!(parse_key("").is_err());
        assert!(parse_key("garbage").is_err());
    }

    #[test]
    fn single_cert_resolver_loads_key_and_rejects_bad_material() {
        let (cert, key) = generate_ca().expect("ca");
        let ca = LocalCa { cert_pem: cert.clone(), key_pem: key.clone() };
        let pair = ca.issue_leaf(&["app.test".to_owned()]).expect("leaf");
        SingleCertResolver::new(&pair.cert, &pair.key).expect("valid");
        assert!(SingleCertResolver::new(&pair.cert, "bad").is_err());
        assert!(SingleCertResolver::new("bad", &pair.key).is_err());
        let config = server_config_with_resolver(Arc::new(
            SingleCertResolver::new(&pair.cert, &pair.key).expect("resolver"),
        ))
        .expect("config");
        assert!(!config.alpn_protocols.iter().any(|p| p == b"h2"));
    }

    #[test]
    fn dynamic_sni_resolver_lowercases_and_caches_certificates() {
        let (cert, key) = generate_ca().expect("ca");
        let resolver = DynamicSniResolver::new(LocalCa { cert_pem: cert, key_pem: key });
        let first = resolver.certified_key_for("App.Test").expect("key");
        let second = resolver.certified_key_for("app.test").expect("cached");
        assert!(Arc::ptr_eq(&first, &second));
        let fallback = resolver.certified_key_for("bad host").expect("fallback certificate");
        assert!(!Arc::ptr_eq(&first, &fallback));
    }
}
