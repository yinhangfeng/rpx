//! Local CA and leaf certificate generation using legacy on-disk paths.

use std::io::IsTerminal as _;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex as StdMutex, PoisonError};
use std::time::{Duration, Instant, SystemTime};

use anyhow::{Context, Result, bail};
use base64::Engine as _;
use rcgen::{Certificate, CertificateParams, KeyPair};
use rpx_core::state::{canonical_ca_dir, root_ca_cert_path, root_ca_key_path};
use rustls::ServerConfig;
use rustls::pki_types::pem::PemObject;
use rustls::pki_types::{CertificateDer, PrivateKeyDer};
use rustls::server::ResolvesServerCert;
use rustls::sign::CertifiedKey;
use sha2::{Digest, Sha256};

/// Maximum number of SNI leaf certificates held in the resolver cache.
const LEAF_CACHE_CAPACITY: usize = 1024;
/// Reissue a leaf this long before its expiry to ride out rotation windows.
pub(crate) const LEAF_RENEW_BEFORE_DAYS: i64 = 30;
/// Baseline `DEFAULT_LOCAL_CA_VALIDITY_DAYS`.
pub(crate) const LEAF_LIFETIME_DAYS: i64 = 825;
const LEAF_REFRESH_MARGIN: Duration = Duration::from_secs(30 * 24 * 60 * 60);
/// Leaf certificate lifetime matches the issue params (365 days).
const LEAF_LIFETIME: Duration = Duration::from_secs(825 * 24 * 60 * 60);

/// Cache deadline for a freshly issued leaf (lifetime minus refresh margin).
#[must_use]
pub(crate) fn leaf_cache_deadline() -> SystemTime {
    SystemTime::now() + LEAF_LIFETIME - LEAF_REFRESH_MARGIN
}

fn poison_inner<T>(error: PoisonError<T>) -> T {
    error.into_inner()
}

/// Shared ring crypto provider.
#[must_use]
#[allow(deprecated)]
pub(crate) fn crypto_provider() -> Arc<rustls::crypto::CryptoProvider> {
    Arc::new(rustls::crypto::ring::default_provider())
}

/// Canonical uppercase SHA-256 fingerprint of a PEM certificate's DER body.
#[must_use]
pub(crate) fn cert_sha256_fingerprint(path: &Path) -> Option<String> {
    let der = cert_der(path)?;
    Some(hex_upper(&Sha256::digest(der)))
}

fn cert_der(path: &Path) -> Option<Vec<u8>> {
    let text = std::fs::read_to_string(path).ok()?;
    let begin = "-----BEGIN CERTIFICATE-----";
    let end = "-----END CERTIFICATE-----";
    let start = text.find(begin)? + begin.len();
    let stop = text[start..].find(end)? + start;
    let body = text[start..stop].chars().filter(|ch| !ch.is_whitespace()).collect::<String>();
    base64::engine::general_purpose::STANDARD.decode(body).ok()
}

fn hex_upper(bytes: &[u8]) -> String {
    use std::fmt::Write as _;
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        let _ = write!(out, "{byte:02X}");
    }
    out
}

/// Whether the certificate's SHA-256 fingerprint is present in the platform
/// trust store. Mirrors the baseline's Linux/macOS/Windows checks.
#[must_use]
pub(crate) fn cert_is_trusted(path: &Path) -> bool {
    let Some(target) = cert_sha256_fingerprint(path) else {
        return false;
    };
    #[cfg(target_os = "linux")]
    {
        for store in ["/etc/ssl/certs", "/etc/pki/tls/certs"] {
            let Ok(entries) = std::fs::read_dir(store) else {
                continue;
            };
            for entry in entries.flatten() {
                if cert_sha256_fingerprint(&entry.path()).as_deref() == Some(target.as_str()) {
                    return true;
                }
            }
        }
        false
    }
    #[cfg(target_os = "macos")]
    {
        let output = std::process::Command::new("security")
            .args(["find-certificate", "-a", "-Z", "/Library/Keychains/System.keychain"])
            .output();
        match output {
            Ok(output) => {
                let listing = String::from_utf8_lossy(&output.stdout);
                listing
                    .lines()
                    .filter_map(|line| line.split("SHA-256 hash:").nth(1))
                    .any(|hash| hash.trim().eq_ignore_ascii_case(&target))
            }
            Err(_) => false,
        }
    }
    #[cfg(target_os = "windows")]
    {
        // Baseline reads the CA subject CN and asks the LocalMachine Root store
        // whether any certificate carries it.
        let Some(common_name) = cert_common_name(path) else {
            return false;
        };
        let script = format!(
            "Get-ChildItem -Path Cert:\\LocalMachine\\Root | Where-Object {{ $_.Subject -like '*{common_name}*' }} | Select-Object Subject"
        );
        let output = std::process::Command::new("powershell").args(["-Command", &script]).output();
        match output {
            Ok(output) => String::from_utf8_lossy(&output.stdout).contains(&common_name),
            Err(_) => false,
        }
    }
}

/// Subject common name of a PEM certificate (Windows trust check).
#[cfg(target_os = "windows")]
fn cert_common_name(path: &Path) -> Option<String> {
    let der = cert_der(path)?;
    let (_, cert) = x509_parser::parse_x509_certificate(&der).ok()?;
    cert.subject()
        .iter_common_name()
        .next()
        .and_then(|name| name.as_str().ok())
        .map(ToOwned::to_owned)
}

/// Put the Root CA into the platform trust store (best effort, never prompts).
///
/// # Errors
///
/// Returns an error when the store cannot be updated.
pub(crate) fn install_root_ca(path: &Path) -> Result<()> {
    #[cfg(target_os = "linux")]
    {
        let target = Path::new("/usr/local/share/ca-certificates/rpx-root-ca.crt");
        let copied = std::fs::copy(path, target).is_ok();
        if !copied {
            let status = std::process::Command::new("sudo")
                .args(["-n", "install", "-m", "0644"])
                .arg(path)
                .arg(target)
                .status()
                .context("copy root CA into the system trust store")?;
            if !status.success() {
                bail!("copying the root CA requires root privileges");
            }
        }
        let status = std::process::Command::new("update-ca-certificates")
            .status()
            .or_else(|_| {
                std::process::Command::new("sudo").args(["-n", "update-ca-certificates"]).status()
            })
            .context("update-ca-certificates")?;
        if !status.success() {
            bail!("update-ca-certificates failed with {status}");
        }
        return Ok(());
    }
    #[cfg(target_os = "macos")]
    {
        let status = std::process::Command::new("sudo")
            .args([
                "-n",
                "security",
                "add-trusted-cert",
                "-d",
                "-r",
                "trustRoot",
                "-k",
                "/Library/Keychains/System.keychain",
            ])
            .arg(path)
            .status()
            .context("security add-trusted-cert")?;
        if !status.success() {
            bail!("security add-trusted-cert failed with {status}");
        }
        return Ok(());
    }
    #[cfg(target_os = "windows")]
    {
        let status = std::process::Command::new("certutil")
            .args(["-addstore", "-f", "Root"])
            .arg(path)
            .status()
            .context("certutil -addstore")?;
        if !status.success() {
            bail!("certutil failed with {status}");
        }
        return Ok(());
    }
    #[allow(unreachable_code)]
    Ok(())
}

/// Ensure the Root CA is trusted, installing it when the process owns a
/// terminal (the baseline prompts once for sudo). Returns the final trust
/// state; failures are reported by the caller.
pub(crate) fn ensure_root_ca_trusted(path: &Path) -> bool {
    if cert_is_trusted(path) {
        return true;
    }
    if !std::io::stderr().is_terminal() {
        return false;
    }
    if install_root_ca(path).is_err() {
        return false;
    }
    cert_is_trusted(path)
}

/// Parsed CA material shared behind an `Arc`; the key and certificate are
/// parsed once at construction and reused for every leaf issuance.
#[derive(Clone)]
pub(crate) struct LocalCa {
    inner: Arc<CaInner>,
}

impl std::fmt::Debug for LocalCa {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.debug_struct("LocalCa").finish_non_exhaustive()
    }
}

struct CaInner {
    cert_pem: String,
    ca_key: KeyPair,
    ca_cert: Certificate,
}

/// Generated PEM certificate/key pair.
#[derive(Debug, Clone)]
pub(crate) struct PemPair {
    /// Leaf certificate chain PEM.
    pub cert: String,
    /// Private key PEM.
    pub key: String,
}

/// In-process guard serializing first-run CA generation to avoid a TOCTOU
/// between the existence check and the atomic write.
static CA_INIT_LOCK: StdMutex<()> = StdMutex::new(());

/// Load an existing CA or generate one at the legacy shared-CA location.
pub(crate) fn load_or_create_shared_ca(ssl_dir: &Path, rpx_dir: &Path) -> Result<LocalCa> {
    if let Some(ca) = read_existing_ca(ssl_dir, rpx_dir)? {
        return Ok(ca);
    }
    let _guard = CA_INIT_LOCK.lock().unwrap_or_else(poison_inner);
    std::fs::create_dir_all(ssl_dir)
        .with_context(|| format!("failed to create {}", ssl_dir.display()))?;
    let _file_lock = acquire_ca_file_lock(ssl_dir)?;
    // Re-check after acquiring both locks; another starter may have written it.
    if let Some(ca) = read_existing_ca(ssl_dir, rpx_dir)? {
        return Ok(ca);
    }
    let cert_path = root_ca_cert_path(ssl_dir);
    let key_path = root_ca_key_path(ssl_dir);
    let (cert_pem, key_pem) = generate_ca()?;
    write_private_atomic(&cert_path, cert_pem.as_bytes())?;
    write_private_atomic(&key_path, key_pem.as_bytes())?;
    LocalCa::from_pem(cert_pem, &key_pem)
}

/// Cross-process first-start lock for shared CA creation.
struct CaFileLock {
    dir: PathBuf,
}

impl Drop for CaFileLock {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

fn acquire_ca_file_lock(ssl_dir: &Path) -> Result<CaFileLock> {
    let dir = ssl_dir.join(".ca-init.lock");
    let owner = dir.join("owner.pid");
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        match std::fs::create_dir(&dir) {
            Ok(()) => {
                let _ = std::fs::write(&owner, std::process::id().to_string());
                return Ok(CaFileLock { dir });
            }
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
                let stale = std::fs::read_to_string(&owner)
                    .ok()
                    .and_then(|raw| raw.trim().parse::<u32>().ok())
                    .is_some_and(|pid| !crate::registry_store::is_pid_alive(pid));
                if stale {
                    let _ = std::fs::remove_dir_all(&dir);
                    continue;
                }
                if Instant::now() >= deadline {
                    bail!("timed out waiting for CA init lock {}", dir.display());
                }
                std::thread::sleep(Duration::from_millis(25));
            }
            Err(error) => return Err(error).context("create CA init lock"),
        }
    }
}

fn read_existing_ca(ssl_dir: &Path, rpx_dir: &Path) -> Result<Option<LocalCa>> {
    let cert_path = root_ca_cert_path(ssl_dir);
    let key_path = root_ca_key_path(ssl_dir);
    if cert_path.is_file() && key_path.is_file() {
        let cert_pem = std::fs::read_to_string(&cert_path)
            .with_context(|| format!("failed to read {}", cert_path.display()))?;
        let key_pem = std::fs::read_to_string(&key_path)
            .with_context(|| format!("failed to read {}", key_path.display()))?;
        return Ok(Some(LocalCa::from_pem(cert_pem, &key_pem)?));
    }
    // Older layouts placed a CA under `<rpxDir>/ca`; prefer it if present and valid.
    let canonical = canonical_ca_dir(rpx_dir);
    if let Some((cert, key)) = read_ca_dir(&canonical)? {
        return Ok(Some(LocalCa::from_pem(cert, &key)?));
    }
    Ok(None)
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

/// Write private material via a sibling temp file + rename, locking the
/// permissions to `0600` before the atomic swap.
fn write_private_atomic(path: &Path, bytes: &[u8]) -> Result<()> {
    let parent = path.parent().unwrap_or_else(|| Path::new("."));
    std::fs::create_dir_all(parent)
        .with_context(|| format!("failed to create {}", parent.display()))?;
    let name = path.file_name().and_then(|name| name.to_str()).unwrap_or("ca");
    let tmp = parent.join(format!(".{name}.tmp.{}", std::process::id()));
    std::fs::write(&tmp, bytes).with_context(|| format!("failed to write {}", tmp.display()))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        let _ = std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o600));
    }
    if let Err(error) = std::fs::rename(&tmp, path) {
        let _ = std::fs::remove_file(&tmp);
        return Err(error).with_context(|| format!("failed to rename {}", path.display()));
    }
    Ok(())
}

/// Generate a self-signed root CA certificate and key PEM pair.
pub(crate) fn generate_ca() -> Result<(String, String)> {
    use rcgen::{BasicConstraints, DistinguishedName, DnType, IsCa, KeyPair, KeyUsagePurpose};

    let key = KeyPair::generate().context("generate CA key")?;
    let mut params = CertificateParams::default();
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
    /// Parse CA PEM material once; the resulting key/cert are reused for every
    /// leaf issuance instead of being re-parsed per handshake.
    ///
    /// # Errors
    ///
    /// Returns an error when the CA key or certificate cannot be parsed.
    pub(crate) fn from_pem(cert_pem: String, key_pem: &str) -> Result<Self> {
        let ca_key = KeyPair::from_pem(key_pem).context("parse CA key")?;
        let ca_params =
            CertificateParams::from_ca_cert_pem(&cert_pem).context("parse CA certificate")?;
        let ca_cert = ca_params.self_signed(&ca_key).context("rebuild CA cert")?;
        Ok(Self { inner: Arc::new(CaInner { cert_pem, ca_key, ca_cert }) })
    }

    /// CA certificate PEM.
    #[must_use]
    pub(crate) fn cert_pem(&self) -> &str {
        &self.inner.cert_pem
    }

    /// Generate a leaf certificate for the provided DNS names and IPs.
    ///
    /// # Errors
    ///
    /// Returns an error when signing fails.
    pub(crate) fn issue_leaf(&self, hosts: &[String]) -> Result<PemPair> {
        self.issue_leaf_with_validity(hosts, LEAF_LIFETIME_DAYS)
    }

    /// Issue a leaf valid for `validity_days` days.
    pub(crate) fn issue_leaf_with_validity(
        &self,
        hosts: &[String],
        validity_days: i64,
    ) -> Result<PemPair> {
        use rcgen::{
            DistinguishedName, DnType, ExtendedKeyUsagePurpose, IsCa, KeyPair, KeyUsagePurpose,
        };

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
        params.not_after = time::OffsetDateTime::now_utc() + time::Duration::days(validity_days);
        let cert = params
            .signed_by(&leaf_key, &self.inner.ca_cert, &self.inner.ca_key)
            .context("sign leaf certificate")?;
        Ok(PemPair {
            cert: format!("{}{}", cert.pem(), self.inner.cert_pem),
            key: leaf_key.serialize_pem(),
        })
    }
}

/// Mirror of the baseline `leafRenewalReason`: `Some(reason)` when the
/// on-disk leaf must be re-minted, `None` when it can be reused.
pub(crate) fn leaf_renewal_reason(
    cert_pem: &str,
    key_pem: &str,
    ca_cert_pem: &str,
    hosts: &[String],
    ips: &[std::net::IpAddr],
    renew_before_days: i64,
) -> Option<String> {
    let Ok((_, leaf_pem)) = x509_parser::pem::parse_x509_pem(cert_pem.as_bytes()) else {
        return Some("unreadable certificate".to_owned());
    };
    let Ok((_, leaf)) = x509_parser::parse_x509_certificate(&leaf_pem.contents) else {
        return Some("unreadable certificate".to_owned());
    };
    if leaf.tbs_certificate.version != x509_parser::x509::X509Version::V3 {
        return Some("not an X.509 v3 certificate".to_owned());
    }
    let Ok((_, ca_pem)) = x509_parser::pem::parse_x509_pem(ca_cert_pem.as_bytes()) else {
        return Some("unreadable Root CA certificate".to_owned());
    };
    let Ok((_, ca)) = x509_parser::parse_x509_certificate(&ca_pem.contents) else {
        return Some("unreadable Root CA certificate".to_owned());
    };
    let Ok(key) = KeyPair::from_pem(key_pem) else {
        return Some("unreadable private key".to_owned());
    };
    if key.public_key_der() != leaf.tbs_certificate.subject_pki.raw {
        return Some("private key does not match the certificate".to_owned());
    }
    if leaf.verify_signature(Some(ca.public_key())).is_err() {
        return Some("not issued by the current Root CA".to_owned());
    }
    let Some(san) = leaf.subject_alternative_name().ok().flatten() else {
        return Some("certificate has no subjectAltName".to_owned());
    };
    let mut dns = std::collections::HashSet::new();
    let mut cert_ips = std::collections::HashSet::new();
    for name in &san.value.general_names {
        match name {
            x509_parser::extensions::GeneralName::DNSName(name) => {
                dns.insert(name.to_ascii_lowercase());
            }
            x509_parser::extensions::GeneralName::IPAddress(bytes) => {
                let parsed = match bytes.len() {
                    4 => <[u8; 4]>::try_from(*bytes).ok().map(std::net::IpAddr::from),
                    16 => <[u8; 16]>::try_from(*bytes).ok().map(std::net::IpAddr::from),
                    _ => None,
                };
                if let Some(ip) = parsed {
                    cert_ips.insert(ip);
                }
            }
            _ => {}
        }
    }
    let missing_hosts: Vec<&str> = hosts
        .iter()
        .filter(|host| !dns.contains(&host.to_ascii_lowercase()))
        .map(String::as_str)
        .collect();
    if !missing_hosts.is_empty() {
        return Some(format!("missing DNS SAN(s): {}", missing_hosts.join(", ")));
    }
    let missing_ips: Vec<String> =
        ips.iter().filter(|ip| !cert_ips.contains(ip)).map(ToString::to_string).collect();
    if !missing_ips.is_empty() {
        return Some(format!("missing IP SAN(s): {}", missing_ips.join(", ")));
    }
    let now = time::OffsetDateTime::now_utc().unix_timestamp();
    let not_before = leaf.validity().not_before.timestamp();
    let not_after = leaf.validity().not_after.timestamp();
    if not_before > now {
        return Some("not valid yet".to_owned());
    }
    let days_left = (not_after - now) / 86_400;
    if days_left < renew_before_days {
        return Some(if days_left <= 0 {
            "expired".to_owned()
        } else {
            format!("{days_left} day(s) left, under renewBeforeDays={renew_before_days}")
        });
    }
    None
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
        let signing_key =
            provider.key_provider.load_private_key(key).with_context(|| "load private key")?;
        Ok(Self { key: Arc::new(CertifiedKey::new(certs, signing_key)) })
    }
}

impl ResolvesServerCert for SingleCertResolver {
    fn resolve(&self, _client_hello: rustls::server::ClientHello<'_>) -> Option<Arc<CertifiedKey>> {
        Some(Arc::clone(&self.key))
    }
}

/// Load a certified key from a certificate/key PEM file pair.
pub(crate) fn certified_key_from_files(
    cert_path: &Path,
    key_path: &Path,
) -> Result<Arc<CertifiedKey>> {
    let cert_pem = std::fs::read_to_string(cert_path)
        .with_context(|| format!("read certificate {}", cert_path.display()))?;
    let key_pem = std::fs::read_to_string(key_path)
        .with_context(|| format!("read private key {}", key_path.display()))?;
    let certs = parse_certs(&cert_pem)?;
    let key = parse_key(&key_pem)?;
    let provider = crypto_provider();
    let signing_key =
        provider.key_provider.load_private_key(key).with_context(|| "load private key")?;
    Ok(Arc::new(CertifiedKey::new(certs, signing_key)))
}

/// Cached SNI leaf with its cache expiry (slightly before the cert's
/// `not_after` so near-expiry leaves are reissued).
struct LeafEntry {
    certified: Arc<CertifiedKey>,
    expires_at: SystemTime,
}

/// On-demand SNI certificate resolver backed by the shared local CA.
pub(crate) struct DynamicSniResolver {
    ca: LocalCa,
    cache: StdMutex<std::collections::HashMap<String, LeafEntry>>,
    static_certs: std::collections::HashMap<String, Arc<CertifiedKey>>,
}

impl std::fmt::Debug for DynamicSniResolver {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.debug_struct("DynamicSniResolver").finish_non_exhaustive()
    }
}

impl DynamicSniResolver {
    /// Create a resolver that serves real PEM certificates from `certs_dir`
    /// (when configured) and falls back to on-demand local CA leaves.
    #[must_use]
    pub(crate) fn new_with_certs_dir(ca: LocalCa, certs_dir: Option<&Path>) -> Self {
        let mut static_certs = std::collections::HashMap::new();
        if let Some(dir) = certs_dir
            && let Ok(entries) = std::fs::read_dir(dir)
        {
            for entry in entries.flatten() {
                let path = entry.path();
                let Some(file_name) = path.file_name().and_then(|name| name.to_str()) else {
                    continue;
                };
                let Some(stem) = file_name.strip_suffix(".crt") else {
                    continue;
                };
                let key_path = dir.join(format!("{stem}.key"));
                if !key_path.is_file() {
                    continue;
                }
                let host = stem.strip_prefix("_wildcard.").map_or_else(
                    || stem.to_ascii_lowercase(),
                    |apex| format!("*.{}", apex.to_ascii_lowercase()),
                );
                if let Ok(key) = certified_key_from_files(&path, &key_path) {
                    static_certs.insert(host, key);
                }
            }
        }
        Self { ca, cache: StdMutex::new(std::collections::HashMap::new()), static_certs }
    }

    /// Resolve a concrete hostname: static PEM certs first (exact then
    /// wildcard), then the on-demand CA cache.
    pub(crate) fn resolve_name(&self, raw_name: &str) -> Option<Arc<CertifiedKey>> {
        let name = raw_name.trim_end_matches('.').to_ascii_lowercase();
        if let Some(found) = self.static_certs.get(&name) {
            return Some(Arc::clone(found));
        }
        for (host, key) in &self.static_certs {
            if let Some(suffix) = host.strip_prefix("*.")
                && name.ends_with(&format!(".{suffix}"))
            {
                return Some(Arc::clone(key));
            }
        }
        self.certified_key_for(&name)
    }

    fn certified_key_for(&self, name: &str) -> Option<Arc<CertifiedKey>> {
        let key = name.to_ascii_lowercase();
        if let Ok(cache) = self.cache.lock()
            && let Some(entry) = cache.get(&key)
            && entry.expires_at > SystemTime::now()
        {
            return Some(Arc::clone(&entry.certified));
        }
        let pair = self.ca.issue_leaf(std::slice::from_ref(&key)).ok()?;
        let certs = parse_certs(&pair.cert).ok()?;
        let private_key = parse_key(&pair.key).ok()?;
        let provider = crypto_provider();
        let signing_key = provider.key_provider.load_private_key(private_key).ok()?;
        let certified = Arc::new(CertifiedKey::new(certs, signing_key));
        let expires_at = leaf_cache_deadline();
        if let Ok(mut cache) = self.cache.lock() {
            if cache.len() >= LEAF_CACHE_CAPACITY {
                cache.clear();
            }
            cache.insert(key, LeafEntry { certified: Arc::clone(&certified), expires_at });
        }
        Some(certified)
    }
}

impl ResolvesServerCert for DynamicSniResolver {
    fn resolve(&self, client_hello: rustls::server::ClientHello<'_>) -> Option<Arc<CertifiedKey>> {
        let name = client_hello.server_name().unwrap_or("rpx.localhost");
        self.resolve_name(name).or_else(|| self.certified_key_for("rpx.localhost"))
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
    rpx_storage::state::default_ssl_dir()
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
        let (second_cert, _) = generate_ca().expect("second");
        assert_ne!(cert, second_cert);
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
        let error = load_or_create_shared_ca(&ssl, &rpx).expect_err("invalid CA");
        assert!(error.to_string().contains("parse CA key"));
    }

    #[test]
    fn leaf_contains_dns_ip_and_ca_chain_with_fallback() {
        let (cert, key) = generate_ca().expect("ca");
        let ca = LocalCa::from_pem(cert, &key).expect("ca");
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
        let ca = LocalCa::from_pem(cert, &key).expect("ca");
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
        let resolver = DynamicSniResolver::new_with_certs_dir(
            LocalCa::from_pem(cert, &key).expect("ca"),
            None,
        );
        let first = resolver.certified_key_for("App.Test").expect("key");
        let second = resolver.certified_key_for("app.test").expect("cached");
        assert!(Arc::ptr_eq(&first, &second));
        let fallback = resolver.certified_key_for("bad host").expect("fallback certificate");
        assert!(!Arc::ptr_eq(&first, &fallback));
    }

    #[test]
    fn resolver_serves_real_cert_dir_files_before_dynamic_leaves() {
        let dir = TempDir::new().expect("tempdir");
        let certs_dir = dir.path().join("certs");
        std::fs::create_dir_all(&certs_dir).expect("mkdir");
        let (cert, key) = generate_ca().expect("ca");
        let ca = LocalCa::from_pem(cert, &key).expect("ca");
        let exact = ca.issue_leaf(&["app.test".to_owned()]).expect("leaf");
        let wildcard = ca.issue_leaf(&["*.wild.test".to_owned()]).expect("wildcard");
        std::fs::write(certs_dir.join("app.test.crt"), &exact.cert).expect("cert");
        std::fs::write(certs_dir.join("app.test.key"), &exact.key).expect("key");
        std::fs::write(certs_dir.join("_wildcard.wild.test.crt"), &wildcard.cert)
            .expect("wild cert");
        std::fs::write(certs_dir.join("_wildcard.wild.test.key"), &wildcard.key).expect("wild key");

        let resolver = DynamicSniResolver::new_with_certs_dir(ca, Some(&certs_dir));
        let exact_key = resolver.resolve_name("APP.TEST").expect("exact cert");
        assert_eq!(
            exact_key.cert[0].as_ref(),
            parse_certs(&exact.cert).expect("parse exact")[0].as_ref()
        );
        let wild_key = resolver.resolve_name("api.wild.test").expect("wildcard cert");
        assert_eq!(
            wild_key.cert[0].as_ref(),
            parse_certs(&wildcard.cert).expect("parse wild")[0].as_ref()
        );
        assert!(resolver.resolve_name("unknown.test").is_some(), "dynamic fallback");
    }

    #[test]
    fn cert_fingerprint_is_canonical_and_new_ca_is_untrusted() {
        let dir = TempDir::new().expect("tempdir");
        let ca =
            load_or_create_shared_ca(&dir.path().join("ssl"), &dir.path().join("rpx")).expect("ca");
        let cert_path = dir.path().join("ca.crt");
        std::fs::write(&cert_path, ca.cert_pem()).expect("cert");
        let fingerprint = cert_sha256_fingerprint(&cert_path).expect("fingerprint");
        assert_eq!(fingerprint.len(), 64);
        assert!(fingerprint.chars().all(|ch| ch.is_ascii_hexdigit() && !ch.is_lowercase()));
        assert!(!cert_is_trusted(&cert_path), "a freshly generated CA is never pre-trusted");
    }

    #[test]
    fn leaf_reuse_requires_matching_ca_sans_and_expiry_window() {
        let dir = TempDir::new().expect("tempdir");
        let ca =
            load_or_create_shared_ca(&dir.path().join("ssl"), &dir.path().join("rpx")).expect("ca");
        let hosts = vec!["app.test".to_owned()];
        let pair =
            ca.issue_leaf(&["app.test".to_owned(), "192.168.1.20".to_owned()]).expect("leaf");
        let ips = vec!["192.168.1.20".parse().expect("ip")];
        assert_eq!(
            leaf_renewal_reason(&pair.cert, &pair.key, ca.cert_pem(), &hosts, &ips, 30),
            None
        );

        let mut extra = hosts.clone();
        extra.push("other.test".to_owned());
        let reason = leaf_renewal_reason(&pair.cert, &pair.key, ca.cert_pem(), &extra, &ips, 30)
            .expect("missing host");
        assert!(reason.contains("missing DNS SAN"), "{reason}");

        let short = ca
            .issue_leaf_with_validity(&["app.test".to_owned(), "192.168.1.20".to_owned()], 1)
            .expect("short-lived leaf");
        let reason = leaf_renewal_reason(&short.cert, &short.key, ca.cert_pem(), &hosts, &ips, 30)
            .expect("expiring");
        assert!(reason.contains("under renewBeforeDays"), "{reason}");

        let rotated =
            load_or_create_shared_ca(&dir.path().join("other-ssl"), &dir.path().join("other-rpx"))
                .expect("rotated ca");
        let reason =
            leaf_renewal_reason(&pair.cert, &pair.key, rotated.cert_pem(), &hosts, &ips, 30)
                .expect("wrong ca");
        assert_eq!(reason, "not issued by the current Root CA");
    }

    #[test]
    fn ca_file_lock_is_exclusive_and_released_on_drop() {
        let dir = TempDir::new().expect("tempdir");
        let ssl_dir = dir.path().to_path_buf();
        let first = acquire_ca_file_lock(&ssl_dir).expect("first lock");
        let lock_dir = ssl_dir.join(".ca-init.lock");
        assert!(lock_dir.is_dir());
        let waiter_dir = ssl_dir.clone();
        let waiter = std::thread::spawn(move || {
            let _lock = acquire_ca_file_lock(&waiter_dir).expect("second lock");
            std::thread::current().id()
        });
        std::thread::sleep(Duration::from_millis(60));
        assert!(!waiter.is_finished(), "second acquirer must wait for the first");
        drop(first);
        let _ = waiter.join().expect("waiter thread");
        assert!(!lock_dir.exists(), "lock directory removed on drop");
    }
}
