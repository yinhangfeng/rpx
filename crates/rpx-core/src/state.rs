//! Disk-compatible state formats under `<rpxDir>` / `~/.stacks/rpx`.
//!
//! These structs mirror the legacy TypeScript on-disk JSON shapes exactly so a
//! newer Rust binary and an older TypeScript binary can share state in both
//! directions. Rust-only metadata must live in separate sidecar files.

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::Value;

/// Default rpx state directory name under the user's home.
pub const RPX_DIR_NAME: &str = ".stacks/rpx";
/// Default shared dev certificate directory.
pub const SSL_DIR_NAME: &str = ".stacks/ssl";
/// Registry directory name.
pub const REGISTRY_DIR_NAME: &str = "registry.d";
/// Registry lock directory name.
pub const REGISTRY_LOCK_DIR_NAME: &str = ".registry.lock";
/// Control request directory name.
pub const CONTROL_DIR_NAME: &str = "control.d";
/// Daemon pid file name.
pub const DAEMON_PID_FILE: &str = "daemon.pid";
/// Daemon runtime state file name.
pub const DAEMON_STATE_FILE: &str = "daemon.state.json";
/// Dashboard publication file name.
pub const DASHBOARD_FILE: &str = "dashboard.json";
/// Cluster SNI publication file name.
pub const CLUSTER_SNI_FILE: &str = "cluster-sni.json";
/// Ephemeral listener claims file name.
pub const EPHEMERAL_CLAIMS_FILE: &str = "ephemeral.claims.json";
/// DNS resolver state file name.
pub const DNS_STATE_FILE: &str = "dns-state.json";
/// Daemon log file name.
pub const DAEMON_LOG_FILE: &str = "daemon.log";
/// Directory for per-site logs.
pub const SITES_LOG_DIR: &str = "sites";

/// State directory errors.
#[derive(Debug, thiserror::Error)]
pub enum StateError {
    /// Filesystem error.
    #[error("state: {0}")]
    Io(String),
    /// JSON parse or schema error.
    #[error("state: {0}")]
    Json(String),
}

fn io_error(error: impl std::fmt::Display) -> StateError {
    StateError::Io(error.to_string())
}

/// Resolve the default rpx state dir (`$HOME/.stacks/rpx`).
#[must_use]
pub fn default_rpx_dir() -> PathBuf {
    let home = std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map_or_else(|| PathBuf::from("."), PathBuf::from);
    home.join(RPX_DIR_NAME)
}

/// Resolve the default shared TLS directory (`$HOME/.stacks/ssl`).
#[must_use]
pub fn default_ssl_dir() -> PathBuf {
    let home = std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map_or_else(|| PathBuf::from("."), PathBuf::from);
    home.join(SSL_DIR_NAME)
}

/// Write a file atomically with a pretty JSON payload and trailing newline.
///
/// # Errors
///
/// Returns an error when the directory or file cannot be written.
pub fn write_json_atomic<T: Serialize>(target: &Path, value: &T) -> Result<(), StateError> {
    let payload =
        serde_json::to_string_pretty(value).map_err(|error| StateError::Json(error.to_string()))?;
    write_bytes_atomic(target, format!("{payload}\n").as_bytes())
}

/// Write bytes atomically via a sibling temp file + rename.
///
/// # Errors
///
/// Returns an error when the directory or temp file cannot be written.
pub fn write_bytes_atomic(target: &Path, bytes: &[u8]) -> Result<(), StateError> {
    let parent = target.parent().unwrap_or_else(|| Path::new("."));
    std::fs::create_dir_all(parent).map_err(io_error)?;
    let name = target.file_name().and_then(|name| name.to_str()).unwrap_or("state");
    let mut suffix = [0u8; 8];
    let _ = getrandom::fill(&mut suffix);
    let suffix = u64::from_le_bytes(suffix);
    let tmp = parent.join(format!(".{name}.{}.{suffix:016x}.tmp", std::process::id()));
    std::fs::write(&tmp, bytes).map_err(io_error)?;
    if let Err(error) = std::fs::rename(&tmp, target) {
        let _ = std::fs::remove_file(&tmp);
        return Err(io_error(error));
    }
    Ok(())
}

/// Read an optional JSON file. Missing file returns `Ok(None)`; malformed JSON
/// returns an error so callers can choose compatibility behavior.
///
/// # Errors
///
/// Returns an error on I/O failure or invalid JSON.
pub fn read_json_optional<T: for<'de> Deserialize<'de>>(
    target: &Path,
) -> Result<Option<T>, StateError> {
    let raw = match std::fs::read_to_string(target) {
        Ok(raw) => raw,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(io_error(error)),
    };
    serde_json::from_str(&raw)
        .map(Some)
        .map_err(|error| StateError::Json(format!("{}: {error}", target.display())))
}

#[allow(clippy::option_option)]
fn deserialize_present_option<'de, D, T>(deserializer: D) -> Result<Option<Option<T>>, D::Error>
where
    D: serde::Deserializer<'de>,
    T: Deserialize<'de>,
{
    Option::<T>::deserialize(deserializer).map(Some)
}

/// Daemon runtime state published in `daemon.state.json`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DaemonState {
    /// Random daemon instance id.
    pub instance_id: String,
    /// Process id.
    pub pid: u32,
    /// Binary version.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    /// Build id.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub build_id: Option<String>,
    /// Whether on-demand mode is enabled.
    pub on_demand: bool,
    /// Effective shared ports.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub shared_ports: Option<Vec<u16>>,
    /// Effective shared gateway port, or `null` when unavailable.
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_present_option"
    )]
    pub shared_gateway_port: Option<Option<u16>>,
    /// Startup timeout in milliseconds.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub startup_timeout_ms: Option<u64>,
    /// Default listen port start.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub listen_port_start: Option<u16>,
    /// ISO creation timestamp.
    pub created_at: String,
}

/// `dashboard.json` publication shape.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DashboardPublication {
    /// Schema version (1).
    pub version: u32,
    /// ISO timestamp.
    pub updated_at: String,
    /// Daemon instance id.
    pub daemon_instance_id: String,
    /// Reserved path prefix.
    pub site_path: String,
    /// Optional project view metadata.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_views: Option<Value>,
    /// Optional project open metadata.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_open: Option<Value>,
    /// Management listener publication.
    pub management: PublishedManagement,
    /// CA download metadata.
    pub ca: PublishedCa,
}

/// Management listener details published in `dashboard.json`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct PublishedManagement {
    /// `http` or `https`.
    pub protocol: String,
    /// Host name or address.
    pub host: String,
    /// Bound port.
    pub port: u16,
    /// Reachable URLs.
    pub urls: Vec<String>,
}

/// CA endpoint metadata published in `dashboard.json`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct PublishedCa {
    /// CA download path.
    pub url: String,
}

/// DNS resolver state persisted in `dns-state.json`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DnsState {
    /// Schema version (1).
    pub version: u32,
    /// Basenames under `/etc/resolver/`.
    pub resolvers: Vec<String>,
    /// Managed development domains.
    pub domains: Vec<String>,
    /// Owning daemon pid.
    pub owner_pid: Option<u32>,
    /// ISO update timestamp.
    pub updated_at: String,
}

/// One SNI certificate entry in `cluster-sni.json`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SniEntry {
    /// SNI server name.
    pub server_name: String,
    /// PEM certificate chain.
    pub cert: String,
    /// PEM private key.
    pub key: String,
}

/// Shared dev/default TLS context.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct DevTls {
    /// PEM private key.
    pub key: String,
    /// PEM certificate chain.
    pub cert: String,
    /// Optional PEM CA.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ca: Option<String>,
}

/// Cluster SNI publication shape.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub struct ClusterSni {
    /// SNI entries.
    pub sni: Vec<SniEntry>,
    /// Dev fallback context.
    pub dev: Option<DevTls>,
    /// Default context.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_tls: Option<DevTls>,
    /// Named TLS context ceiling.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_tls_contexts: Option<u32>,
}

/// Listener claim owned by a daemon's ephemeral service set.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct EphemeralClaim {
    /// Service uid.
    pub uid: String,
    /// Protocol.
    pub protocol: String,
    /// Bind address.
    pub address: String,
    /// Bind port.
    pub port: u16,
}

/// `ephemeral.claims.json` shape.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct EphemeralClaims {
    /// Schema version (1).
    pub version: u32,
    /// Daemon instance id.
    pub daemon_instance_id: String,
    /// ISO timestamp.
    pub updated_at: String,
    /// Claims.
    pub claims: Vec<EphemeralClaim>,
}

/// Control request phase marker.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ControlExecution {
    /// Schema version (1).
    pub version: u32,
    /// Request body.
    pub request: ControlRequest,
    /// Phase name (`claimed`).
    pub phase: String,
    /// ISO timestamp.
    pub created_at: String,
}

/// Daemon control request (`control.d/<id>.request.json`).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ControlRequest {
    /// Schema version (2).
    pub version: u32,
    /// Request id.
    pub request_id: String,
    /// Target daemon instance id.
    pub daemon_instance_id: String,
    /// Action name.
    pub action: String,
    /// Process resource target, if any.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target: Option<Value>,
    /// Target service uid, if any.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub uid: Option<String>,
    /// Expected service generation, if any.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub generation: Option<u64>,
    /// Ephemeral service definition, if any.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub definition: Option<Value>,
    /// ISO timestamp.
    pub created_at: String,
}

/// Error payload inside a control result.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ControlError {
    /// Machine-readable error code.
    pub code: String,
    /// Human-readable message.
    pub message: String,
}

/// Daemon control result (`control.d/<id>.result.json`).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ControlResult {
    /// Schema version (2).
    pub version: u32,
    /// Request id.
    pub request_id: String,
    /// Daemon instance id.
    pub daemon_instance_id: String,
    /// Action name.
    pub action: String,
    /// Request fingerprint.
    pub request_fingerprint: String,
    /// `applied` or `rejected`.
    pub outcome: String,
    /// ISO timestamp.
    pub created_at: String,
    /// Optional service view.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub service: Option<Value>,
    /// Optional runtime status.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<Value>,
    /// Optional process resource DTO.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resource: Option<Value>,
    /// Optional rejection error.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<ControlError>,
}

/// Path of `daemon.state.json`.
#[must_use]
pub fn daemon_state_path(rpx_dir: &Path) -> PathBuf {
    rpx_dir.join(DAEMON_STATE_FILE)
}

/// Path of `dashboard.json`.
#[must_use]
pub fn dashboard_path(rpx_dir: &Path) -> PathBuf {
    rpx_dir.join(DASHBOARD_FILE)
}

/// Path of `cluster-sni.json`.
#[must_use]
pub fn cluster_sni_path(rpx_dir: &Path) -> PathBuf {
    rpx_dir.join(CLUSTER_SNI_FILE)
}

/// Path of `ephemeral.claims.json`.
#[must_use]
pub fn ephemeral_claims_path(rpx_dir: &Path) -> PathBuf {
    rpx_dir.join(EPHEMERAL_CLAIMS_FILE)
}

/// Path of `dns-state.json`.
#[must_use]
pub fn dns_state_path(rpx_dir: &Path) -> PathBuf {
    rpx_dir.join(DNS_STATE_FILE)
}

/// Path of `control.d`.
#[must_use]
pub fn control_dir(rpx_dir: &Path) -> PathBuf {
    rpx_dir.join(CONTROL_DIR_NAME)
}

/// Path of `control.d/<id>.<suffix>.json`, validating the request id.
///
/// # Errors
///
/// Returns an error for request ids containing unsafe path characters.
pub fn control_path(rpx_dir: &Path, request_id: &str, suffix: &str) -> Result<PathBuf, StateError> {
    let valid = !request_id.is_empty()
        && request_id.bytes().all(|c| c.is_ascii_alphanumeric() || matches!(c, b'.' | b'_' | b'-'));
    if !valid {
        return Err(StateError::Json(format!("invalid control request id: {request_id:?}")));
    }
    Ok(control_dir(rpx_dir).join(format!("{request_id}.{suffix}.json")))
}

/// Path of per-site log `<rpxDir>/sites/<uid>.log`.
#[must_use]
pub fn site_log_path(rpx_dir: &Path, uid: &str) -> PathBuf {
    rpx_dir.join(SITES_LOG_DIR).join(format!("{uid}.log"))
}

/// Path of `<rpxDir>/registry.d`.
#[must_use]
pub fn registry_dir(rpx_dir: &Path) -> PathBuf {
    rpx_dir.join(REGISTRY_DIR_NAME)
}

/// Path of `registry.d/.registry.lock/owner.pid`.
#[must_use]
pub fn registry_lock_owner_path(registry_dir: &Path) -> PathBuf {
    registry_dir.join(REGISTRY_LOCK_DIR_NAME).join("owner.pid")
}

/// Root CA certificate path under an SSL directory.
#[must_use]
pub fn root_ca_cert_path(ssl_dir: &Path) -> PathBuf {
    ssl_dir.join("rpx-root-ca.crt")
}

/// Root CA key path under an SSL directory.
#[must_use]
pub fn root_ca_key_path(ssl_dir: &Path) -> PathBuf {
    ssl_dir.join("rpx-root-ca.key")
}

/// Shared dev leaf certificate path.
#[must_use]
pub fn dev_cert_path(ssl_dir: &Path) -> PathBuf {
    ssl_dir.join("rpx.localhost.crt")
}

/// Shared dev leaf key path.
#[must_use]
pub fn dev_key_path(ssl_dir: &Path) -> PathBuf {
    ssl_dir.join("rpx.localhost.key")
}

/// Shared dev CA certificate path.
#[must_use]
pub fn dev_ca_cert_path(ssl_dir: &Path) -> PathBuf {
    ssl_dir.join("rpx.localhost.ca.crt")
}

/// Canonical root CA dir inside the rpx state dir.
#[must_use]
pub fn canonical_ca_dir(rpx_dir: &Path) -> PathBuf {
    rpx_dir.join("ca")
}

/// Dedicated listener CA directory.
#[must_use]
pub fn dedicated_ca_dir(rpx_dir: &Path) -> PathBuf {
    rpx_dir.join("dedicated-ca")
}

/// Dashboard management CA directory.
#[must_use]
pub fn dashboard_ca_dir(rpx_dir: &Path) -> PathBuf {
    rpx_dir.join("dashboard-ca")
}

/// On-demand certificates directory.
#[must_use]
pub fn on_demand_certs_dir(rpx_dir: &Path) -> PathBuf {
    rpx_dir.join("on-demand-certs")
}

/// ACME account key path.
#[must_use]
pub fn acme_account_key_path(rpx_dir: &Path) -> PathBuf {
    rpx_dir.join("acme-account.key")
}

/// Local-host leaf cert filename.
pub const LOCAL_CA_LEAF_CERT: &str = "rpx-local-host.crt";
/// Local-host leaf key filename.
pub const LOCAL_CA_LEAF_KEY: &str = "rpx-local-host.key";

/// Normalize a control result outcome string.
#[must_use]
pub fn outcome_is_applied(result: &ControlResult) -> bool {
    result.outcome == "applied"
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn daemon_state_roundtrips_legacy_shape() {
        let raw = json!({
            "instanceId": "inst-1",
            "pid": 1234,
            "version": "0.13.1",
            "onDemand": true,
            "sharedPorts": [443],
            "sharedGatewayPort": null,
            "startupTimeoutMs": 120_000,
            "listenPortStart": 8200,
            "createdAt": "2026-12-22T09:00:00.000Z"
        });
        let state: DaemonState = serde_json::from_value(raw).expect("parses");
        assert_eq!(state.pid, 1234);
        assert_eq!(state.shared_gateway_port, Some(None));
        let value = serde_json::to_value(&state).expect("serializes");
        assert_eq!(value["instanceId"], "inst-1");
        assert!(value.get("sharedGatewayPort").is_some());
        assert!(value["sharedGatewayPort"].is_null());
    }

    #[test]
    fn control_paths_validate_request_id() {
        let dir = Path::new("/tmp/rpx");
        let path = control_path(dir, "req-1", "request").expect("path");
        assert_eq!(path, PathBuf::from("/tmp/rpx/control.d/req-1.request.json"));
        assert!(control_path(dir, "../bad", "result").is_err());
    }

    #[test]
    fn writes_json_atomically_with_newline() {
        let dir = tempfile::tempdir().expect("tempdir");
        let target = dir.path().join("nested/state.json");
        write_json_atomic(&target, &json!({ "version": 1 })).expect("writes");
        let raw = std::fs::read_to_string(&target).expect("reads");
        assert!(raw.ends_with('\n'));
        assert!(raw.contains("\"version\": 1"));
    }

    #[test]
    fn dashboard_and_cluster_serialize_camel_case() {
        let publication = DashboardPublication {
            version: 1,
            updated_at: "2026-12-22T09:00:00.000Z".to_owned(),
            daemon_instance_id: "inst".to_owned(),
            site_path: "/__rpx__".to_owned(),
            project_views: None,
            project_open: None,
            management: PublishedManagement {
                protocol: "https".to_owned(),
                host: "127.0.0.1".to_owned(),
                port: 7777,
                urls: vec!["https://127.0.0.1:7777".to_owned()],
            },
            ca: PublishedCa { url: "/ca.crt".to_owned() },
        };
        let value = serde_json::to_value(publication).expect("serialize");
        assert_eq!(value["daemonInstanceId"], "inst");
        assert_eq!(value["management"]["port"], 7777);
        let sni: ClusterSni =
            serde_json::from_value(json!({ "sni": [], "dev": null })).expect("parses");
        assert_eq!(sni.sni.len(), 0);
    }

    #[test]
    fn dns_state_defaults_missing_fields() {
        let state: DnsState = serde_json::from_value(json!({
            "version": 1,
            "resolvers": ["apps.test"],
            "domains": ["apps.test"],
            "ownerPid": null,
            "updatedAt": ""
        }))
        .expect("parses");
        assert_eq!(state.version, 1);
    }

    #[test]
    fn daemon_state_accepts_legacy_without_version_or_build_and_distinguishes_absent_gateway() {
        let legacy: DaemonState = serde_json::from_value(json!({
            "instanceId": "inst",
            "pid": 1,
            "onDemand": false,
            "createdAt": "now"
        }))
        .expect("legacy");
        assert_eq!(legacy.version, None);
        assert_eq!(legacy.build_id, None);
        assert_eq!(legacy.shared_gateway_port, None);
        let value = serde_json::to_value(&legacy).expect("serialize");
        assert!(value.get("version").is_none());
        assert!(value.get("sharedGatewayPort").is_none());
        let gate: DaemonState = serde_json::from_value(json!({
            "instanceId": "inst", "pid": 1, "onDemand": true,
            "sharedGatewayPort": 443, "createdAt": "now"
        }))
        .expect("port");
        assert_eq!(gate.shared_gateway_port, Some(Some(443)));
    }

    #[test]
    fn control_paths_reject_unsafe_ids_and_allow_normal_punctuation() {
        let dir = Path::new("/tmp/rpx");
        assert!(control_path(dir, "req_1-a.b", "request").is_ok());
        for bad in ["", "../x", "a/b", "a b", "a\\b"] {
            assert!(control_path(dir, bad, "request").is_err(), "{bad}");
        }
    }

    #[test]
    fn read_json_optional_handles_missing_valid_and_malformed() {
        let dir = tempfile::tempdir().expect("tempdir");
        let missing =
            read_json_optional::<DaemonState>(&dir.path().join("missing.json")).expect("missing");
        assert_eq!(missing, None);
        let path = dir.path().join("state.json");
        write_json_atomic(&path, &json!({"a": 1})).expect("write");
        let present = read_json_optional::<Value>(&path).expect("read").expect("some");
        assert_eq!(present["a"], 1);
        std::fs::write(&path, "{bad").expect("write");
        assert!(read_json_optional::<Value>(&path).is_err());
    }

    #[test]
    fn atomic_writes_fail_for_directory_target_without_leaving_temp_files() {
        let dir = tempfile::tempdir().expect("tempdir");
        let target = dir.path().join("state.json");
        std::fs::create_dir(&target).expect("dir");
        assert!(write_json_atomic(&target, &json!({"a": 1})).is_err());
        let leftovers: Vec<_> = std::fs::read_dir(dir.path())
            .expect("read dir")
            .filter_map(Result::ok)
            .filter(|entry| entry.file_name().to_string_lossy().contains(".tmp"))
            .collect();
        assert!(leftovers.is_empty());
    }

    #[test]
    fn control_result_outcome_and_error_roundtrip() {
        let result = ControlResult {
            version: 2,
            request_id: "req".to_owned(),
            daemon_instance_id: "inst".to_owned(),
            action: "start".to_owned(),
            request_fingerprint: "fp".to_owned(),
            outcome: "applied".to_owned(),
            created_at: "now".to_owned(),
            service: None,
            status: None,
            resource: None,
            error: Some(ControlError { code: "E".to_owned(), message: "bad".to_owned() }),
        };
        assert!(outcome_is_applied(&result));
        let value = serde_json::to_value(&result).expect("json");
        assert_eq!(value["requestId"], "req");
        assert_eq!(value["error"]["code"], "E");
        let mut rejected = result;
        rejected.outcome = "rejected".to_owned();
        assert!(!outcome_is_applied(&rejected));
    }

    #[test]
    fn path_helpers_match_disk_compatibility_layout() {
        let rpx = Path::new("/state");
        assert_eq!(daemon_state_path(rpx), Path::new("/state/daemon.state.json"));
        assert_eq!(dashboard_path(rpx), Path::new("/state/dashboard.json"));
        assert_eq!(cluster_sni_path(rpx), Path::new("/state/cluster-sni.json"));
        assert_eq!(ephemeral_claims_path(rpx), Path::new("/state/ephemeral.claims.json"));
        assert_eq!(dns_state_path(rpx), Path::new("/state/dns-state.json"));
        assert_eq!(control_dir(rpx), Path::new("/state/control.d"));
        assert_eq!(site_log_path(rpx, "abc"), Path::new("/state/sites/abc.log"));
        assert_eq!(registry_dir(rpx), Path::new("/state/registry.d"));
        assert_eq!(canonical_ca_dir(rpx), Path::new("/state/ca"));
        assert_eq!(dedicated_ca_dir(rpx), Path::new("/state/dedicated-ca"));
        assert_eq!(dashboard_ca_dir(rpx), Path::new("/state/dashboard-ca"));
        assert_eq!(on_demand_certs_dir(rpx), Path::new("/state/on-demand-certs"));
        assert_eq!(acme_account_key_path(rpx), Path::new("/state/acme-account.key"));
    }
}
