//! On-demand ACME (http-01) issuance for the shared gateway.
//!
//! The baseline issues a publicly trusted certificate the first time an
//! approved host reaches the plaintext `:80` listener, keeping the challenge
//! token in memory and hot-reloading the TLS resolver afterwards. This module
//! mirrors that contract with `instant-acme`; the gateway owns the listener and
//! the resolver, so issuance is triggered through [`OnDemandAcme::ensure`].

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, RwLock};
use std::time::{Duration, Instant};

use anyhow::{Context, Result, anyhow};
use instant_acme::{
    Account, AccountCredentials, ChallengeType, Identifier, LetsEncrypt, NewAccount, NewOrder,
    RetryPolicy,
};

/// Negative-cache window after a failed order, matching the baseline default.
const FAILURE_COOLDOWN: Duration = Duration::from_secs(60);
/// Account credentials file inside the certificate directory.
const ACCOUNT_FILE: &str = "acme-account.json";

/// Callback used to hot-install a freshly written certificate pair.
pub(crate) type InstallCallback = Arc<dyn Fn(&str, &Path) + Send + Sync>;

/// Resolved `onDemandTls` fragment contract.
#[derive(Debug, Clone, Default)]
pub(crate) struct OnDemandPolicy {
    /// Master switch.
    pub(crate) enabled: bool,
    /// Suffixes approved without an application callback.
    pub(crate) allowed_suffixes: Vec<String>,
    /// ACME contact email.
    pub(crate) email: Option<String>,
    /// Use Let's Encrypt staging.
    pub(crate) staging: bool,
}

impl OnDemandPolicy {
    /// Whether `host` may be issued without asking an application callback.
    #[must_use]
    pub(crate) fn allows(&self, host: &str) -> bool {
        if !self.enabled {
            return false;
        }
        let host = host.trim().trim_end_matches('.').to_ascii_lowercase();
        if !is_likely_hostname(&host) {
            return false;
        }
        self.allowed_suffixes.iter().any(|suffix| {
            let suffix = suffix.trim().trim_start_matches('.').to_ascii_lowercase();
            !suffix.is_empty() && (host == suffix || host.ends_with(&format!(".{suffix}")))
        })
    }
}

/// Shared in-memory challenge store plus issuance bookkeeping.
#[derive(Debug, Default)]
pub(crate) struct OnDemandAcme {
    challenges: RwLock<HashMap<String, String>>,
    inflight: Mutex<HashSet<String>>,
    failed: Mutex<HashMap<String, Instant>>,
}

impl OnDemandAcme {
    /// Return the key authorization for an in-flight http-01 token.
    pub(crate) fn challenge(&self, token: &str) -> Option<String> {
        self.challenges.read().ok()?.get(token).cloned()
    }

    /// Start issuance for `host` unless it is already covered, running, or in
    /// the negative-cache window. Returns immediately; failures are logged.
    pub(crate) fn ensure(
        self: &Arc<Self>,
        host: &str,
        policy: &OnDemandPolicy,
        on_ready: Option<InstallCallback>,
        certs_dir: &Path,
    ) {
        let host = host.trim().trim_end_matches('.').to_ascii_lowercase();
        if !policy.allows(&host) {
            return;
        }
        if certs_dir.join(format!("{host}.crt")).is_file()
            && certs_dir.join(format!("{host}.key")).is_file()
        {
            if let Some(on_ready) = on_ready {
                on_ready(&host, certs_dir);
            }
            return;
        }
        if self
            .failed
            .lock()
            .is_ok_and(|failed| failed.get(&host).is_some_and(|at| at.elapsed() < FAILURE_COOLDOWN))
        {
            return;
        }
        {
            let Ok(mut inflight) = self.inflight.lock() else {
                return;
            };
            if !inflight.insert(host.clone()) {
                return;
            }
        }
        let manager = Arc::clone(self);
        let policy = policy.clone();
        let certs_dir = certs_dir.to_path_buf();
        let on_ready = on_ready.clone();
        tokio::spawn(async move {
            let result = issue_certificate(&host, &policy, &certs_dir, &manager).await;
            match result {
                Ok(()) => {
                    if let Some(on_ready) = on_ready {
                        on_ready(&host, &certs_dir);
                    }
                    crate::daemon_error!("[rpx acme] issued certificate for {host}");
                }
                Err(error) => {
                    crate::daemon_error!("[rpx acme] issuance failed for {host}: {error:#}");
                    if let Ok(mut failed) = manager.failed.lock() {
                        // Baseline keeps at most 4096 failed hosts.
                        if failed.len() >= 4096
                            && let Some(oldest) = failed.keys().next().cloned()
                        {
                            failed.remove(&oldest);
                        }
                        failed.insert(host.clone(), Instant::now());
                    }
                }
            }
            if let Ok(mut inflight) = manager.inflight.lock() {
                inflight.remove(&host);
            }
        });
    }
}

async fn issue_certificate(
    host: &str,
    policy: &OnDemandPolicy,
    certs_dir: &Path,
    manager: &OnDemandAcme,
) -> Result<()> {
    tokio::fs::create_dir_all(certs_dir).await.context("create ACME certs dir")?;
    let directory =
        if policy.staging { LetsEncrypt::Staging.url() } else { LetsEncrypt::Production.url() };
    let account = load_or_create_account(certs_dir, directory, policy.email.as_deref()).await?;
    let identifiers = [Identifier::Dns(host.to_owned())];
    let mut order =
        account.new_order(&NewOrder::new(&identifiers)).await.context("create ACME order")?;
    let mut tokens = Vec::new();
    {
        let mut authorizations = order.authorizations();
        while let Some(result) = authorizations.next().await {
            let mut authorization = result.context("read ACME authorization")?;
            if !matches!(authorization.status, instant_acme::AuthorizationStatus::Pending) {
                continue;
            }
            let Some(mut challenge) = authorization.challenge(ChallengeType::Http01) else {
                return Err(anyhow!("ACME server offered no http-01 challenge"));
            };
            let token = challenge.token.clone();
            let key_authorization = challenge.key_authorization().as_str().to_owned();
            if let Ok(mut store) = manager.challenges.write() {
                store.insert(token.clone(), key_authorization);
            }
            tokens.push(token);
            challenge.set_ready().await.context("mark ACME challenge ready")?;
        }
    }
    let ready = order.poll_ready(&RetryPolicy::default()).await;
    if let Ok(mut store) = manager.challenges.write() {
        for token in &tokens {
            store.remove(token);
        }
    }
    ready.context("wait for ACME order readiness")?;
    let key_pem = order.finalize().await.context("finalize ACME order")?;
    let cert_pem = order
        .poll_certificate(&RetryPolicy::default())
        .await
        .context("download ACME certificate")?;
    write_public(certs_dir.join(format!("{host}.crt")), cert_pem.as_bytes()).await?;
    write_private(certs_dir.join(format!("{host}.key")), key_pem.as_bytes()).await?;
    Ok(())
}

async fn load_or_create_account(
    certs_dir: &Path,
    directory: &str,
    email: Option<&str>,
) -> Result<Account> {
    let path = certs_dir.join(ACCOUNT_FILE);
    let builder = Account::builder().context("create ACME client")?;
    if let Ok(raw) = tokio::fs::read(&path).await {
        let credentials: AccountCredentials =
            serde_json::from_slice(&raw).context("parse ACME account credentials")?;
        let key_der = credentials.private_key().secret_pkcs8_der().to_vec();
        let account =
            builder.from_credentials(credentials).await.context("restore ACME account")?;
        let compat = certs_dir.join("acme-account.key");
        if !compat.is_file() {
            write_account_key(certs_dir, &key_der).await?;
        }
        return Ok(account);
    }
    let contact = email.map(|email| format!("mailto:{email}"));
    let contacts: Vec<&str> = contact.iter().map(String::as_str).collect();
    let (account, credentials) = builder
        .create(
            &NewAccount {
                contact: &contacts,
                terms_of_service_agreed: true,
                only_return_existing: false,
            },
            directory.to_owned(),
            None,
        )
        .await
        .context("create ACME account")?;
    let raw = serde_json::to_vec_pretty(&credentials).context("serialize ACME credentials")?;
    write_private(path, &raw).await?;
    // Keep the baseline's shared `acme-account.key` beside the credentials so
    // `tlsx acme:issue` and the TS gateway can still find the account key.
    write_account_key(certs_dir, credentials.private_key().secret_pkcs8_der()).await?;
    Ok(account)
}

async fn write_account_key(certs_dir: &Path, der: &[u8]) -> Result<()> {
    use base64::Engine;
    let encoded = base64::engine::general_purpose::STANDARD.encode(der);
    let mut pem = String::from("-----BEGIN PRIVATE KEY-----\n");
    for chunk in encoded.as_bytes().chunks(64) {
        pem.push_str(std::str::from_utf8(chunk).unwrap_or_default());
        pem.push('\n');
    }
    pem.push_str("-----END PRIVATE KEY-----\n");
    write_private(certs_dir.join("acme-account.key"), pem.as_bytes()).await
}

async fn write_public(path: PathBuf, contents: &[u8]) -> Result<()> {
    tokio::fs::write(&path, contents).await.with_context(|| format!("write {}", path.display()))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = tokio::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o644)).await;
    }
    Ok(())
}

async fn write_private(path: PathBuf, contents: &[u8]) -> Result<()> {
    tokio::fs::write(&path, contents).await.with_context(|| format!("write {}", path.display()))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = tokio::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600)).await;
    }
    Ok(())
}

fn is_likely_hostname(host: &str) -> bool {
    if host.is_empty() || host.len() > 253 {
        return false;
    }
    if host.parse::<std::net::IpAddr>().is_ok() {
        return false;
    }
    if host.starts_with('*') || host.contains(['/', ':', ' ']) {
        return false;
    }
    let Some((_, suffix)) = host.rsplit_once('.') else {
        return false;
    };
    // Baseline requires an alphabetic TLD of at least two characters.
    suffix.len() >= 2
        && suffix.bytes().all(|byte| byte.is_ascii_alphabetic())
        && host.split('.').all(|label| {
            !label.is_empty()
                && label.len() <= 63
                && label.bytes().all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
                && !label.starts_with('-')
                && !label.ends_with('-')
        })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn policy(suffixes: &[&str]) -> OnDemandPolicy {
        OnDemandPolicy {
            enabled: true,
            allowed_suffixes: suffixes.iter().map(|value| (*value).to_owned()).collect(),
            ..OnDemandPolicy::default()
        }
    }

    #[test]
    fn allows_exact_and_subdomain_suffixes_only() {
        let policy = policy(&["example.com", ".test"]);
        assert!(policy.allows("example.com"));
        assert!(policy.allows("a.example.com"));
        assert!(policy.allows("app.test"));
        assert!(!policy.allows("badexample.com"));
        assert!(!policy.allows("test"));
        assert!(!policy.allows("127.0.0.1"));
        assert!(!policy.allows("localhost"));
        assert!(!policy.allows("app.123"));
    }

    #[test]
    fn disabled_policy_never_issues() {
        let mut policy = policy(&["example.com"]);
        policy.enabled = false;
        assert!(!policy.allows("example.com"));
    }

    #[test]
    fn challenge_store_round_trips_tokens() {
        let acme = OnDemandAcme::default();
        acme.challenges.write().expect("store").insert("token".to_owned(), "key".to_owned());
        assert_eq!(acme.challenge("token").as_deref(), Some("key"));
        assert_eq!(acme.challenge("missing"), None);
    }

    #[tokio::test]
    async fn account_key_pem_is_written_for_tlsx() {
        use base64::Engine;
        let dir = tempfile::tempdir().expect("tempdir");
        let key = rcgen::KeyPair::generate().expect("key");
        write_account_key(dir.path(), &key.serialize_der()).await.expect("write");
        let pem = std::fs::read_to_string(dir.path().join("acme-account.key")).expect("read");
        assert!(pem.starts_with("-----BEGIN PRIVATE KEY-----\n"));
        assert!(pem.ends_with("-----END PRIVATE KEY-----\n"));
        let body: String = pem.lines().filter(|line| !line.starts_with("-----")).collect();
        let decoded = base64::engine::general_purpose::STANDARD.decode(body).expect("base64");
        assert_eq!(decoded, key.serialize_der());
    }
}
