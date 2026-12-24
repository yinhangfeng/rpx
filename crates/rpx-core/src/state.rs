//! Disk-compatible state formats under `<rpxDir>` / `~/.stacks/rpx`.
//!
//! These structs mirror the legacy TypeScript on-disk JSON shapes exactly so a
//! newer Rust binary and an older TypeScript binary can share state in both
//! directions. Rust-only metadata must live in separate sidecar files.

use std::path::{Path, PathBuf};
use std::str::FromStr;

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

/// State path or schema validation errors.
#[derive(Debug, thiserror::Error)]
pub enum StateError {
    /// Invalid path or schema value.
    #[error("state: {0}")]
    Invalid(String),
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

fn default_site_path() -> String {
    "/__rpx__".to_owned()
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
    /// Reserved path prefix (baseline default `/__rpx__`).
    #[serde(default = "default_site_path")]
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

/// Daemon control action name.
///
/// Unknown legacy actions are preserved in [`ControlAction::Other`] so older
/// clients and the unsupported-action path keep working.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ControlAction {
    /// Snapshot runtime status.
    Status,
    /// Read process resource usage for a target.
    ProcessResources,
    /// Reconcile listeners after a status snapshot.
    StatusReconcile,
    /// Reconcile listeners.
    Reconcile,
    /// Start a service.
    Start,
    /// Stop a service.
    Stop,
    /// Restart a service.
    Restart,
    /// Detach (stop) a service.
    Detach,
    /// Create an ephemeral service.
    CreateEphemeral,
    /// Unrecognized legacy action preserved verbatim.
    Other(String),
}

impl ControlAction {
    /// Stable JSON spelling (kebab-case).
    #[must_use]
    pub fn as_str(&self) -> &str {
        match self {
            Self::Status => "status",
            Self::ProcessResources => "process-resources",
            Self::StatusReconcile => "status-reconcile",
            Self::Reconcile => "reconcile",
            Self::Start => "start",
            Self::Stop => "stop",
            Self::Restart => "restart",
            Self::Detach => "detach",
            Self::CreateEphemeral => "create-ephemeral",
            Self::Other(value) => value,
        }
    }
}

impl FromStr for ControlAction {
    type Err = String;

    /// Parse from a JSON spelling; unknown values wrap in [`Self::Other`].
    fn from_str(value: &str) -> Result<Self, Self::Err> {
        Ok(match value {
            "status" => Self::Status,
            "process-resources" => Self::ProcessResources,
            "status-reconcile" => Self::StatusReconcile,
            "reconcile" => Self::Reconcile,
            "start" => Self::Start,
            "stop" => Self::Stop,
            "restart" => Self::Restart,
            "detach" => Self::Detach,
            "create-ephemeral" => Self::CreateEphemeral,
            other => Self::Other(other.to_owned()),
        })
    }
}

impl std::fmt::Display for ControlAction {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(self.as_str())
    }
}

impl Serialize for ControlAction {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(self.as_str())
    }
}

impl<'de> Deserialize<'de> for ControlAction {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let raw = String::deserialize(deserializer)?;
        Ok(Self::from_str(&raw).unwrap_or_else(Self::Other))
    }
}

/// Control request outcome.
///
/// Unknown legacy outcomes are preserved in [`ControlOutcome::Other`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ControlOutcome {
    /// Request applied.
    Applied,
    /// Request rejected.
    Rejected,
    /// Unrecognized legacy outcome preserved verbatim.
    Other(String),
}

impl ControlOutcome {
    /// Stable JSON spelling.
    #[must_use]
    pub fn as_str(&self) -> &str {
        match self {
            Self::Applied => "applied",
            Self::Rejected => "rejected",
            Self::Other(value) => value,
        }
    }
}

impl FromStr for ControlOutcome {
    type Err = String;

    /// Parse from a JSON spelling; unknown values wrap in [`Self::Other`].
    fn from_str(value: &str) -> Result<Self, Self::Err> {
        Ok(match value {
            "applied" => Self::Applied,
            "rejected" => Self::Rejected,
            other => Self::Other(other.to_owned()),
        })
    }
}

impl std::fmt::Display for ControlOutcome {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(self.as_str())
    }
}

impl Serialize for ControlOutcome {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(self.as_str())
    }
}

impl<'de> Deserialize<'de> for ControlOutcome {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let raw = String::deserialize(deserializer)?;
        Ok(Self::from_str(&raw).unwrap_or_else(Self::Other))
    }
}

/// Process resource target inside a control request.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub struct ProcessResourceTarget {
    /// Target kind (`daemon` or `service`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kind: Option<String>,
    /// Target service uid, when the kind is `service`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub uid: Option<String>,
    /// Unknown fields preserved verbatim.
    #[serde(flatten)]
    pub extra: serde_json::Map<String, Value>,
}

/// Ephemeral service definition inside a `create-ephemeral` request.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub struct EphemeralDefinition {
    /// Working directory.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cwd: Option<String>,
    /// Command argv.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub command: Option<Vec<String>>,
    /// Public hostname.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub to: Option<String>,
    /// Stable service id.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    /// Fixed upstream port.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub upstream_port: Option<u16>,
    /// Listener config object or `false`; kept as JSON to tolerate partial forms.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub listen: Option<Value>,
    /// Unknown fields preserved verbatim.
    #[serde(flatten)]
    pub extra: serde_json::Map<String, Value>,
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
    pub action: ControlAction,
    /// Process resource target, if any.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target: Option<ProcessResourceTarget>,
    /// Target service uid, if any.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub uid: Option<String>,
    /// Expected service generation, if any.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub generation: Option<u64>,
    /// Ephemeral service definition, if any.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub definition: Option<EphemeralDefinition>,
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
    pub action: ControlAction,
    /// Request fingerprint.
    pub request_fingerprint: String,
    /// `applied` or `rejected`.
    pub outcome: ControlOutcome,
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
        return Err(StateError::Invalid(format!("invalid control request id: {request_id:?}")));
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

/// Whether a control result outcome is `applied`.
#[must_use]
pub fn outcome_is_applied(result: &ControlResult) -> bool {
    result.outcome == ControlOutcome::Applied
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
    fn control_result_outcome_and_error_roundtrip() {
        let result = ControlResult {
            version: 2,
            request_id: "req".to_owned(),
            daemon_instance_id: "inst".to_owned(),
            action: ControlAction::Start,
            request_fingerprint: "fp".to_owned(),
            outcome: ControlOutcome::Applied,
            created_at: "now".to_owned(),
            service: None,
            status: None,
            resource: None,
            error: Some(ControlError { code: "E".to_owned(), message: "bad".to_owned() }),
        };
        assert!(outcome_is_applied(&result));
        let value = serde_json::to_value(&result).expect("json");
        assert_eq!(value["requestId"], "req");
        assert_eq!(value["action"], "start");
        assert_eq!(value["outcome"], "applied");
        assert_eq!(value["error"]["code"], "E");
        let mut rejected = result;
        rejected.outcome = ControlOutcome::Rejected;
        assert!(!outcome_is_applied(&rejected));
    }

    #[test]
    fn control_actions_and_outcomes_roundtrip_kebab_case_with_unknown_fallback() {
        let action: ControlAction = serde_json::from_str("\"create-ephemeral\"").expect("action");
        assert_eq!(action, ControlAction::CreateEphemeral);
        assert_eq!(serde_json::to_string(&action).expect("serialize"), "\"create-ephemeral\"");
        let unknown = ControlAction::from_str("bogus-action").expect("unknown action wraps Other");
        assert_eq!(unknown.as_str(), "bogus-action");
        let unknown_value = serde_json::to_value(&unknown).expect("serialize");
        assert_eq!(unknown_value, json!("bogus-action"));
        let parsed: ControlAction = serde_json::from_value(unknown_value).expect("roundtrip");
        assert_eq!(parsed, unknown);

        let outcome: ControlOutcome = serde_json::from_str("\"rejected\"").expect("outcome");
        assert_eq!(outcome, ControlOutcome::Rejected);
        assert_eq!(serde_json::to_string(&outcome).expect("serialize"), "\"rejected\"");
        let unknown_outcome =
            ControlOutcome::from_str("pending").expect("unknown outcome wraps Other");
        assert_eq!(unknown_outcome.as_str(), "pending");
    }

    #[test]
    fn control_target_and_definition_preserve_unknown_fields() {
        let target: ProcessResourceTarget = serde_json::from_value(json!({
            "kind": "service",
            "uid": "abc",
            "note": "keep me"
        }))
        .expect("target");
        assert_eq!(target.kind.as_deref(), Some("service"));
        assert_eq!(target.uid.as_deref(), Some("abc"));
        assert_eq!(target.extra.get("note"), Some(&json!("keep me")));
        let target_value = serde_json::to_value(&target).expect("serialize");
        assert_eq!(target_value["note"], "keep me");
        let parsed_target: ProcessResourceTarget =
            serde_json::from_value(target_value).expect("roundtrip");
        assert_eq!(parsed_target, target);

        let definition: EphemeralDefinition = serde_json::from_value(json!({
            "cwd": "/app",
            "command": ["npm", "run", "dev"],
            "to": "app.test",
            "id": "api",
            "upstreamPort": 3000,
            "listen": {"protocol": "http", "port": 4000},
            "region": "local"
        }))
        .expect("definition");
        assert_eq!(definition.cwd.as_deref(), Some("/app"));
        assert_eq!(
            definition.command,
            Some(vec!["npm".to_owned(), "run".to_owned(), "dev".to_owned()])
        );
        assert_eq!(definition.upstream_port, Some(3000));
        assert_eq!(definition.extra.get("region"), Some(&json!("local")));
        let definition_value = serde_json::to_value(&definition).expect("serialize");
        assert_eq!(definition_value["upstreamPort"], 3000);
        let parsed_definition: EphemeralDefinition =
            serde_json::from_value(definition_value).expect("roundtrip");
        assert_eq!(parsed_definition, definition);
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
