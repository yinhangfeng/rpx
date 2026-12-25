//! Registry records, identity claims and selection helpers compatible with the
//! legacy `registry.d/<uid>.json` format.

use std::collections::BTreeMap;
use std::str::FromStr;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::config::CwdKeyValue;

/// True when `uid` is the 32-character lowercase hex service uid used by registry files.
#[must_use]
pub fn is_service_uid(uid: &str) -> bool {
    uid.len() == 32 && uid.bytes().all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
}

/// Record lifecycle kind persisted on a registry record.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum RecordKind {
    /// Managed by rpx (spawned command).
    Managed,
    /// Static site or upstream proxy.
    Static,
    /// Unrecognized legacy value preserved verbatim.
    Other(String),
}

impl RecordKind {
    /// Stable JSON spelling.
    #[must_use]
    pub fn as_str(&self) -> &str {
        match self {
            Self::Managed => "managed",
            Self::Static => "static",
            Self::Other(value) => value,
        }
    }
}

impl FromStr for RecordKind {
    type Err = String;

    /// Parse from a JSON spelling; unknown values wrap in `Other`.
    fn from_str(value: &str) -> Result<Self, Self::Err> {
        Ok(match value {
            "managed" => Self::Managed,
            "static" => Self::Static,
            other => Self::Other(other.to_owned()),
        })
    }
}

impl std::fmt::Display for RecordKind {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(self.as_str())
    }
}

impl Serialize for RecordKind {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(self.as_str())
    }
}

impl<'de> Deserialize<'de> for RecordKind {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let raw = String::deserialize(deserializer)?;
        Ok(Self::from_str(&raw).unwrap_or_else(Self::Other))
    }
}

/// Persistence class of a registry record.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum Persistence {
    /// Survives daemon restarts.
    Persistent,
    /// Removed when the daemon stops.
    Ephemeral,
    /// Unrecognized legacy value preserved verbatim.
    Other(String),
}

impl Persistence {
    /// Stable JSON spelling.
    #[must_use]
    pub fn as_str(&self) -> &str {
        match self {
            Self::Persistent => "persistent",
            Self::Ephemeral => "ephemeral",
            Self::Other(value) => value,
        }
    }
}

impl FromStr for Persistence {
    type Err = String;

    /// Parse from a JSON spelling; unknown values wrap in `Other`.
    fn from_str(value: &str) -> Result<Self, Self::Err> {
        Ok(match value {
            "persistent" => Self::Persistent,
            "ephemeral" => Self::Ephemeral,
            other => Self::Other(other.to_owned()),
        })
    }
}

impl std::fmt::Display for Persistence {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(self.as_str())
    }
}

impl Serialize for Persistence {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(self.as_str())
    }
}

impl<'de> Deserialize<'de> for Persistence {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let raw = String::deserialize(deserializer)?;
        Ok(Self::from_str(&raw).unwrap_or_else(Self::Other))
    }
}

/// Response contract for a managed service.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum ServiceType {
    /// Browser-facing web app.
    Web,
    /// API service.
    Api,
    /// Unrecognized legacy value preserved verbatim.
    Other(String),
}

impl ServiceType {
    /// Stable JSON spelling.
    #[must_use]
    pub fn as_str(&self) -> &str {
        match self {
            Self::Web => "web",
            Self::Api => "api",
            Self::Other(value) => value,
        }
    }
}

impl FromStr for ServiceType {
    type Err = String;

    /// Parse from a JSON spelling; unknown values wrap in `Other`.
    fn from_str(value: &str) -> Result<Self, Self::Err> {
        Ok(match value {
            "web" => Self::Web,
            "api" => Self::Api,
            other => Self::Other(other.to_owned()),
        })
    }
}

impl std::fmt::Display for ServiceType {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(self.as_str())
    }
}

impl Serialize for ServiceType {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(self.as_str())
    }
}

impl<'de> Deserialize<'de> for ServiceType {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let raw = String::deserialize(deserializer)?;
        Ok(Self::from_str(&raw).unwrap_or_else(Self::Other))
    }
}

/// Listener transport protocol.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum ListenerProtocol {
    /// Plain HTTP.
    Http,
    /// TLS HTTPS.
    Https,
    /// Unrecognized legacy value preserved verbatim.
    Other(String),
}

impl ListenerProtocol {
    /// Stable JSON spelling.
    #[must_use]
    pub fn as_str(&self) -> &str {
        match self {
            Self::Http => "http",
            Self::Https => "https",
            Self::Other(value) => value,
        }
    }
}

impl FromStr for ListenerProtocol {
    type Err = String;

    /// Parse from a JSON spelling; unknown values wrap in `Other`.
    fn from_str(value: &str) -> Result<Self, Self::Err> {
        Ok(match value {
            "http" => Self::Http,
            "https" => Self::Https,
            other => Self::Other(other.to_owned()),
        })
    }
}

impl std::fmt::Display for ListenerProtocol {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(self.as_str())
    }
}

impl Serialize for ListenerProtocol {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(self.as_str())
    }
}

impl<'de> Deserialize<'de> for ListenerProtocol {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let raw = String::deserialize(deserializer)?;
        Ok(Self::from_str(&raw).unwrap_or_else(Self::Other))
    }
}

/// One path rewrite rule on a registry record.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub struct PathRewriteConfig {
    /// Request path prefix matched against the incoming URL.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub from: Option<String>,
    /// Target upstream origin (or rewritten prefix).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub to: Option<String>,
    /// Whether to strip `from` from the proxied path.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub strip_prefix: Option<bool>,
    /// Unknown fields preserved verbatim.
    #[serde(flatten)]
    pub extra: serde_json::Map<String, Value>,
}

/// Redirect target object form (string form is [`RedirectConfig::Target`]).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub struct RedirectOptions {
    /// Redirect target origin or path.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub to: Option<String>,
    /// Legacy alias for `to`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target: Option<String>,
    /// Redirect status code; legacy default `301`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<u64>,
    /// Whether to preserve the request path; legacy default `true`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preserve_path: Option<bool>,
    /// Unknown fields preserved verbatim.
    #[serde(flatten)]
    pub extra: serde_json::Map<String, Value>,
}

/// Redirect target accepted as either a plain string or an object.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(untagged)]
pub enum RedirectConfig {
    /// Plain target string.
    Target(String),
    /// Object form.
    Options(RedirectOptions),
}

impl RedirectConfig {
    /// Redirect target (`to`, then legacy `target`), if any.
    #[must_use]
    pub fn target(&self) -> Option<&str> {
        match self {
            Self::Target(value) => Some(value.as_str()),
            Self::Options(options) => options.to.as_deref().or(options.target.as_deref()),
        }
    }

    /// Redirect status code; legacy default `301`.
    #[must_use]
    pub fn status(&self) -> u64 {
        match self {
            Self::Target(_) => 301,
            Self::Options(options) => options.status.unwrap_or(301),
        }
    }

    /// Whether to preserve the request path; legacy default `true`.
    #[must_use]
    pub fn preserve_path(&self) -> bool {
        match self {
            Self::Target(_) => true,
            Self::Options(options) => options.preserve_path.unwrap_or(true),
        }
    }
}

/// Static site object form (string form is [`StaticConfig::Dir`]).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub struct StaticOptions {
    /// Static files directory.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dir: Option<String>,
    /// Whether SPA fallback is enabled.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub spa: Option<bool>,
    /// Cache-control max-age in seconds.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_age: Option<u64>,
    /// Whether clean URLs are enabled.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub clean_urls: Option<bool>,
    /// Dotfiles serving policy (`allow` serves dotfiles).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dotfiles: Option<String>,
    /// Path rewrite style (`flat` flattens static paths).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub path_rewrite_style: Option<String>,
    /// Unknown fields preserved verbatim.
    #[serde(flatten)]
    pub extra: serde_json::Map<String, Value>,
}

/// Static site accepted as either a plain directory string or an object.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(untagged)]
pub enum StaticConfig {
    /// Plain directory string.
    Dir(String),
    /// Object form.
    Options(StaticOptions),
}

impl StaticConfig {
    /// Static files directory; legacy default `.`.
    #[must_use]
    pub fn dir(&self) -> &str {
        match self {
            Self::Dir(value) => value.as_str(),
            Self::Options(options) => options.dir.as_deref().unwrap_or("."),
        }
    }

    /// Whether SPA fallback is enabled.
    #[must_use]
    pub fn spa(&self) -> bool {
        match self {
            Self::Dir(_) => false,
            Self::Options(options) => options.spa.unwrap_or(false),
        }
    }

    /// Cache-control max-age in seconds.
    #[must_use]
    pub fn max_age(&self) -> u64 {
        match self {
            Self::Dir(_) => 0,
            Self::Options(options) => options.max_age.unwrap_or(0),
        }
    }

    /// Whether clean URLs are enabled.
    #[must_use]
    pub fn clean_urls(&self) -> bool {
        match self {
            Self::Dir(_) => false,
            Self::Options(options) => options.clean_urls.unwrap_or(false),
        }
    }

    /// Whether dotfiles are served (`dotfiles: "allow"`).
    #[must_use]
    pub fn dotfiles_allow(&self) -> bool {
        match self {
            Self::Dir(_) => false,
            Self::Options(options) => options.dotfiles.as_deref() == Some("allow"),
        }
    }

    /// Whether the flat path rewrite style is enabled.
    #[must_use]
    pub fn path_rewrite_flat(&self) -> bool {
        match self {
            Self::Dir(_) => false,
            Self::Options(options) => options.path_rewrite_style.as_deref() == Some("flat"),
        }
    }
}

/// One inline basic-auth credential.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub struct AuthUser {
    /// Username.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub username: Option<String>,
    /// Password.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub password: Option<String>,
    /// Unknown fields preserved verbatim.
    #[serde(flatten)]
    pub extra: serde_json::Map<String, Value>,
}

/// Basic auth config on a registry record.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub struct AuthConfig {
    /// Single inline username.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub username: Option<String>,
    /// Single inline password.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub password: Option<String>,
    /// Inline credential list.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub users: Option<Vec<AuthUser>>,
    /// htpasswd file path.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub htpasswd_file: Option<String>,
    /// Auth realm.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub realm: Option<String>,
    /// Unknown fields preserved verbatim.
    #[serde(flatten)]
    pub extra: serde_json::Map<String, Value>,
}

/// One load-balancer upstream target.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub struct LoadBalancerUpstream {
    /// Upstream origin URL or authority.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    /// Relative pick weight for weighted strategies.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub weight: Option<u32>,
    /// Unknown fields preserved verbatim.
    #[serde(flatten)]
    pub extra: serde_json::Map<String, Value>,
}

/// Load balancer config on a registry record.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub struct LoadBalancerConfig {
    /// Upstream targets.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub upstreams: Option<Vec<LoadBalancerUpstream>>,
    /// Balancing strategy name.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub strategy: Option<String>,
    /// Active health-check configuration.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub health_check: Option<HealthCheckConfig>,
    /// Unknown fields preserved verbatim.
    #[serde(flatten)]
    pub extra: serde_json::Map<String, Value>,
}

/// Active health-check configuration for a load-balanced route.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HealthCheckConfig {
    /// Whether active probing is enabled.
    #[serde(default)]
    pub enabled: bool,
    /// Request path probed on each upstream.
    #[serde(default = "default_health_path")]
    pub path: String,
    /// Probe interval in milliseconds.
    #[serde(default = "default_health_interval")]
    pub interval: u64,
    /// Per-probe timeout in milliseconds.
    #[serde(default = "default_health_timeout")]
    pub timeout: u64,
    /// Consecutive successes required to mark an upstream healthy.
    #[serde(default = "default_healthy_threshold")]
    pub healthy_threshold: u32,
    /// Consecutive failures required to mark an upstream unhealthy.
    #[serde(default = "default_unhealthy_threshold")]
    pub unhealthy_threshold: u32,
}

fn default_health_path() -> String {
    "/".to_owned()
}

fn default_health_interval() -> u64 {
    10_000
}

fn default_health_timeout() -> u64 {
    2_000
}

fn default_healthy_threshold() -> u32 {
    2
}

fn default_unhealthy_threshold() -> u32 {
    3
}

/// Generate a random 32-character lowercase hex service uid.
#[must_use]
pub fn generate_service_uid() -> String {
    let mut bytes = [0u8; 16];
    let _ = getrandom::fill(&mut bytes);
    let mut out = String::with_capacity(32);
    for byte in bytes {
        use std::fmt::Write as _;
        let _ = write!(out, "{byte:02x}");
    }
    out
}

/// Minimal identity fields needed to resolve config sites against the registry.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RegistryRecordIdentity {
    /// Service uid.
    pub uid: String,
    /// Stable service id, when present.
    pub id: Option<String>,
    /// Route hostname, when present.
    pub to: Option<String>,
    /// Canonical working directory, when present.
    pub cwd: Option<String>,
    /// `cwdKey`: missing, explicit null, or named marker.
    pub cwd_key: CwdKeyValue,
    /// Listener object or `false`.
    pub listen: Option<Value>,
}

/// Extract a registry identity from a persisted JSON record.
#[must_use]
pub fn parse_registry_identity(value: &Value) -> Option<RegistryRecordIdentity> {
    let object = value.as_object()?;
    let uid = object.get("uid")?.as_str()?;
    if !is_service_uid(uid) {
        return None;
    }
    let cwd_key = match object.get("cwdKey") {
        None => CwdKeyValue::Unset,
        Some(Value::Null) => CwdKeyValue::Null,
        Some(Value::String(value)) => CwdKeyValue::Named(value.clone()),
        Some(_) => return None,
    };
    Some(RegistryRecordIdentity {
        uid: uid.to_owned(),
        id: object.get("id").and_then(Value::as_str).map(str::to_owned),
        to: object.get("to").and_then(Value::as_str).map(str::to_owned),
        cwd: object.get("cwd").and_then(Value::as_str).map(str::to_owned),
        cwd_key,
        listen: object.get("listen").cloned(),
    })
}

/// Why a persisted payload is not a valid registry record, in the wording the
/// TypeScript baseline prints.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RecordRejection {
    /// The payload is not a plain object, or fails a field rule.
    FailedValidation,
}

impl RecordRejection {
    /// Message used in the `[rpx registry] ignoring registry file ...` warning.
    #[must_use]
    pub fn reason(self) -> &'static str {
        match self {
            Self::FailedValidation => "record failed validation",
        }
    }
}

/// Validate a `registry.d/<uid>.json` payload the way the TypeScript baseline's
/// `isValidPersistentRecord` does.
///
/// Every rule here is mirrored one-for-one: unknown keys are tolerated (they are
/// preserved by the round trip), `source` is not, and the field types match the
/// baseline's `commonFieldValidation`. A record rejected here must be ignored
/// and reported, never silently half-read.
#[must_use]
pub fn validate_persistent_record(value: &Value) -> Option<RecordRejection> {
    if valid_persistent_record(value) { None } else { Some(RecordRejection::FailedValidation) }
}

/// `isValidPersistentRecord` from the baseline.
fn valid_persistent_record(value: &Value) -> bool {
    let Some(record) = value.as_object() else {
        return false;
    };
    if record.contains_key("source") {
        return false;
    }
    let Some(uid) = record.get("uid").and_then(Value::as_str) else {
        return false;
    };
    if !is_service_uid(uid) {
        return false;
    }
    if let Some(id) = record.get("id")
        && !is_valid_service_id(id)
    {
        return false;
    }
    let kind = record.get("kind").and_then(Value::as_str);
    if !matches!(kind, Some("managed" | "static")) {
        return false;
    }
    if !matches!(
        record.get("persistence").and_then(Value::as_str),
        Some("persistent" | "ephemeral")
    ) {
        return false;
    }
    if record.get("createdAt").and_then(Value::as_str).is_none() {
        return false;
    }
    let generation_ok =
        record.get("generation").and_then(Value::as_u64).is_some_and(|generation| generation > 0)
            && record.get("generation").is_some_and(Value::is_number);
    if !generation_ok {
        return false;
    }
    if !common_fields_valid(record) {
        return false;
    }
    if let Some(pending) = record.get("pendingReplacement") {
        // `pending.previous` must itself be a valid record for the same uid one
        // generation earlier, and must not carry its own pending replacement.
        let Some(pending) = pending.as_object() else {
            return false;
        };
        let Some(previous) = pending.get("previous").and_then(Value::as_object) else {
            return false;
        };
        if previous.contains_key("pendingReplacement") {
            return false;
        }
        let previous_value = Value::Object(previous.clone());
        if !valid_persistent_record(&previous_value) {
            return false;
        }
        let same_uid = previous.get("uid").and_then(Value::as_str) == Some(uid);
        let previous_generation = previous.get("generation").and_then(Value::as_u64);
        let generation = record.get("generation").and_then(Value::as_u64).unwrap_or(0);
        if !same_uid || previous_generation != generation.checked_sub(1) {
            return false;
        }
    }
    if kind == Some("managed") {
        let command_ok = record.get("command").is_some_and(is_non_empty_string_array);
        let cwd_ok = record.get("cwd").and_then(Value::as_str).is_some_and(|cwd| !cwd.is_empty());
        if !command_ok || !cwd_ok {
            return false;
        }
        let has_to = record.get("to").and_then(Value::as_str).is_some_and(|to| !to.is_empty());
        let has_listen = active_listener(record.get("listen"));
        if has_to && has_listen {
            return false;
        }
        return true;
    }
    // Static records reject `serviceType`, need an upstream and a route target.
    if record.get("serviceType").is_some() {
        return false;
    }
    has_upstream(record) && has_route_target(record)
}

/// `commonFieldValidation` from the baseline.
fn common_fields_valid(record: &serde_json::Map<String, Value>) -> bool {
    let is_positive_integer = |value: &Value, max: u64| {
        value.as_u64().is_some_and(|number| number > 0 && number <= max) && value.is_number()
    };
    let pid_ok = match record.get("pid") {
        None => true,
        Some(value) => is_positive_integer(value, u64::from(u32::MAX)),
    };
    let path_ok = record.get("path").is_none_or(Value::is_string);
    let env_ok = match record.get("env") {
        None => true,
        Some(value) => value.as_object().is_some_and(|env| env.values().all(Value::is_string)),
    };
    let idle_ok = match record.get("idleTimeoutMs") {
        None => true,
        Some(value) => value.as_f64().is_some_and(|number| number.is_finite() && number >= 0.0),
    };
    let check_cwd_ok = record.get("checkCwdOnIdle").is_none_or(Value::is_boolean);
    let sleeping_ok = record.get("sleepingSinceAt").is_none_or(Value::is_string);
    let routes_ok = match record.get("routes") {
        None => true,
        Some(value) => value.as_array().is_some_and(|routes| {
            routes.iter().all(|route| {
                route
                    .as_object()
                    .is_some_and(|route| route.get("portEnv").is_some_and(Value::is_string))
            })
        }),
    };
    let self_registers_ok = record.get("selfRegisters").is_none_or(Value::is_boolean);
    let service_type_ok =
        record.get("serviceType").is_none_or(|value| matches!(value.as_str(), Some("web" | "api")));
    let upstream_port_ok =
        record.get("upstreamPort").is_none_or(|value| is_positive_integer(value, 65_535));
    let pinned_upstream_port_ok =
        record.get("pinnedUpstreamPort").is_none_or(|value| is_positive_integer(value, 65_535));
    let listen_port_start_ok = record.get("listenPortStart").is_none_or(|value| {
        value.as_u64().is_some_and(|port| (1024..=65_535).contains(&port)) && value.is_number()
    });
    let listen_ok = match record.get("listen") {
        None | Some(Value::Bool(false)) => true,
        Some(value) => is_listener_target(value),
    };
    let depends_on_ok = match record.get("dependsOn") {
        None => true,
        Some(value) => value.as_array().is_some_and(|edges| {
            edges.iter().all(|edge| {
                edge.as_object().is_some_and(|edge| edge.get("uid").is_some_and(Value::is_string))
            })
        }),
    };
    let depends_on_selector_ok = match record.get("dependsOnSelector") {
        None => true,
        Some(value) => value.as_array().is_some_and(|edges| {
            edges.iter().all(|edge| {
                edge.as_object()
                    .is_some_and(|edge| edge.get("selector").is_some_and(Value::is_string))
            })
        }),
    };
    pid_ok
        && path_ok
        && env_ok
        && idle_ok
        && check_cwd_ok
        && sleeping_ok
        && routes_ok
        && self_registers_ok
        && service_type_ok
        && upstream_port_ok
        && pinned_upstream_port_ok
        && listen_port_start_ok
        && listen_ok
        && depends_on_ok
        && depends_on_selector_ok
}

/// `isValidId` from the baseline: 1..=128 chars of `[A-Za-z0-9._-]`.
fn is_valid_service_id(value: &Value) -> bool {
    let Some(id) = value.as_str() else {
        return false;
    };
    !id.is_empty()
        && id.len() <= 128
        && id.bytes().all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-'))
}

/// `isNonEmptyStringArray` from the baseline.
fn is_non_empty_string_array(value: &Value) -> bool {
    value.as_array().is_some_and(|items| !items.is_empty() && items.iter().all(Value::is_string))
}

/// `hasActiveListenerRoute` from the baseline.
fn active_listener(listen: Option<&Value>) -> bool {
    matches!(listen, Some(value) if !matches!(value, Value::Bool(false)))
}

/// `isListenerTarget` from the baseline.
fn is_listener_target(value: &Value) -> bool {
    let Some(target) = value.as_object() else {
        return false;
    };
    let protocol_ok =
        target.get("protocol").is_none_or(|value| matches!(value.as_str(), Some("http" | "https")));
    let address_ok = match target.get("address") {
        None => true,
        Some(Value::String(address)) => address == "auto" || !address.is_empty(),
        Some(_) => false,
    };
    let port_ok = match target.get("port") {
        None => true,
        Some(Value::String(keyword)) => keyword == "auto" || keyword == "upstream",
        Some(value) => {
            value.as_u64().is_some_and(|port| (1..=65_535).contains(&port)) && value.is_number()
        }
    };
    let resolved_address_ok = match target.get("resolvedAddress") {
        None => true,
        Some(Value::String(address)) => !address.is_empty(),
        Some(_) => false,
    };
    let resolved_port_ok = match target.get("resolvedPort") {
        None => true,
        Some(value) => {
            value.as_u64().is_some_and(|port| (1..=65_535).contains(&port)) && value.is_number()
        }
    };
    let local_address_ok = match target.get("localAddress") {
        None => true,
        Some(Value::String(address)) => !address.is_empty(),
        Some(_) => false,
    };
    protocol_ok
        && address_ok
        && port_ok
        && resolved_address_ok
        && resolved_port_ok
        && local_address_ok
}

/// `hasUpstream` from the baseline.
fn has_upstream(record: &serde_json::Map<String, Value>) -> bool {
    let from_ok = match record.get("from") {
        Some(Value::String(from)) => !from.is_empty(),
        Some(Value::Array(from)) => !from.is_empty(),
        _ => false,
    };
    let static_ok = match record.get("static") {
        Some(Value::String(_)) => true,
        Some(value) => {
            value.as_object().is_some_and(|config| config.get("dir").is_some_and(Value::is_string))
        }
        None => false,
    };
    from_ok || static_ok
}

/// `hasRouteTarget` from the baseline.
fn has_route_target(record: &serde_json::Map<String, Value>) -> bool {
    let has_domain = record.get("to").and_then(Value::as_str).is_some_and(|to| !to.is_empty());
    let has_listener = active_listener(record.get("listen"));
    (has_domain || has_listener) && !(has_domain && has_listener)
}

/// Listener configuration persisted on a service record.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub struct ListenerConfig {
    /// Listener protocol (`http` or `https`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub protocol: Option<ListenerProtocol>,
    /// Bind address or `auto`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub address: Option<String>,
    /// Port, `auto` or `upstream`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub port: Option<Value>,
    /// Resolved bind address at runtime.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resolved_address: Option<String>,
    /// Resolved port at runtime.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resolved_port: Option<u16>,
    /// Loopback sibling address at runtime.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub local_address: Option<String>,
}

/// `listen` may be `false` or a listener object.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(untagged)]
pub enum ListenValue {
    /// `false` disables listeners.
    Disabled(bool),
    /// Listener config object.
    Listener(ListenerConfig),
}

/// Persistent service record (`registry.d/<uid>.json`).
///
/// Unknown future/legacy fields are preserved via `extra` so a round-trip
/// through the Rust implementation never loses data written by another version.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PersistentServiceRecord {
    /// 32-char hex uid.
    pub uid: String,
    /// `managed` or `static`.
    pub kind: RecordKind,
    /// `persistent` or `ephemeral`.
    pub persistence: Persistence,
    /// Optional stable alias.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    /// Public hostname.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub to: Option<String>,
    /// Canonical project cwd.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cwd: Option<String>,
    /// Canonical-cwd marker (string or explicit null).
    #[serde(default, skip_serializing_if = "CwdKeyValue::is_unset")]
    pub cwd_key: CwdKeyValue,
    /// Upstream address(es) for static routes: a string or an array of
    /// strings/`{url}` objects, exactly as the TS registry stores it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub from: Option<Value>,
    /// Trimmed request path prefix.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    /// Path rewrites.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub path_rewrites: Option<Vec<PathRewriteConfig>>,
    /// Static clean-urls option.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub clean_urls: Option<bool>,
    /// Static change-origin option.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub change_origin: Option<bool>,
    /// Legacy image transform option. Retained only so old registry records
    /// round-trip unchanged; the Rust implementation does not act on it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub imgx: Option<Value>,
    /// Redirect target or route config.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub redirect: Option<RedirectConfig>,
    /// Scan option.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scan: Option<Value>,
    /// Static root/config.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub r#static: Option<StaticConfig>,
    /// Basic auth config.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auth: Option<AuthConfig>,
    /// Load balancer config.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub load_balancer: Option<LoadBalancerConfig>,
    /// Managed command argv.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub command: Option<Vec<String>>,
    /// Service type (`web` or `api`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub service_type: Option<ServiceType>,
    /// Extra process environment.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub env: Option<BTreeMap<String, String>>,
    /// Idle timeout in milliseconds.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub idle_timeout_ms: Option<u64>,
    /// cwd-check override.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub check_cwd_on_idle: Option<bool>,
    /// Fixed upstream port.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub upstream_port: Option<u16>,
    /// Dashboard-picked upstream overlay; runtime only, never a definition field.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pinned_upstream_port: Option<u16>,
    /// Managed route templates.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub routes: Option<Vec<Value>>,
    /// Whether the command registers its own routes.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub self_registers: Option<bool>,
    /// Dedicated listener or `false`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub listen: Option<ListenValue>,
    /// Starting port for automatic listener allocation.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub listen_port_start: Option<u16>,
    /// Runtime process id.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pid: Option<u32>,
    /// Sleeping-since timestamp.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sleeping_since_at: Option<String>,
    /// Definition generation.
    pub generation: u64,
    /// ISO creation timestamp.
    pub created_at: String,
    /// Pending replacement (blue/green update).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pending_replacement: Option<Value>,
    /// Resolved dependencies.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub depends_on: Option<Vec<Value>>,
    /// Dependency selectors.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub depends_on_selector: Option<Vec<Value>>,
    /// Unknown or legacy fields preserved verbatim.
    #[serde(flatten)]
    pub extra: serde_json::Map<String, Value>,
}

impl PersistentServiceRecord {
    /// Construct a new managed record for a command.
    #[must_use]
    pub fn new_managed(uid: String, cwd: String, command: Vec<String>, created_at: String) -> Self {
        Self {
            uid,
            kind: RecordKind::Managed,
            persistence: Persistence::Persistent,
            id: None,
            to: None,
            cwd: Some(cwd),
            cwd_key: CwdKeyValue::Unset,
            from: None,
            path: None,
            path_rewrites: None,
            clean_urls: None,
            change_origin: None,
            imgx: None,
            redirect: None,
            scan: None,
            r#static: None,
            auth: None,
            load_balancer: None,
            command: Some(command),
            service_type: Some(ServiceType::Web),
            env: None,
            idle_timeout_ms: None,
            check_cwd_on_idle: None,
            upstream_port: None,
            pinned_upstream_port: None,
            routes: None,
            self_registers: None,
            listen: None,
            listen_port_start: None,
            pid: None,
            sleeping_since_at: None,
            generation: 1,
            created_at,
            pending_replacement: None,
            depends_on: None,
            depends_on_selector: None,
            extra: serde_json::Map::new(),
        }
    }

    /// Whether this is a persistent managed definition.
    #[must_use]
    pub fn is_persistent_managed(&self) -> bool {
        self.kind == RecordKind::Managed && self.persistence == Persistence::Persistent
    }

    /// Whether a dashboard-picked upstream can apply to this definition.
    ///
    /// A pin only describes one backend, so a fixed `upstreamPort`, a
    /// self-registering service, a disabled listener, or a multi-route service
    /// cannot carry one (baseline `isPinableDefinition`).
    #[must_use]
    pub fn is_pinable_definition(&self) -> bool {
        self.upstream_port.is_none()
            && self.self_registers != Some(true)
            && !matches!(self.listen, Some(ListenValue::Disabled(_)))
            && self.routes.as_ref().is_none_or(|routes| routes.len() == 1)
    }

    /// Convert the record to the identity shape used by config resolution.
    #[must_use]
    pub fn identity(&self) -> Option<RegistryRecordIdentity> {
        if !is_service_uid(&self.uid) {
            return None;
        }
        let listen = self.listen.as_ref().and_then(|value| serde_json::to_value(value).ok());
        Some(RegistryRecordIdentity {
            uid: self.uid.clone(),
            id: self.id.clone(),
            to: self.to.clone(),
            cwd: self.cwd.clone(),
            cwd_key: self.cwd_key.clone(),
            listen,
        })
    }

    /// Whether the record owns a claim overlapping `other`.
    #[must_use]
    pub fn conflicts_with(&self, other: &Self) -> bool {
        if self.uid == other.uid {
            return false;
        }
        if self.id.is_some() && self.id == other.id {
            return true;
        }
        if let (Some(left), Some(right)) = (&self.to, &other.to)
            && left.eq_ignore_ascii_case(right)
        {
            return true;
        }
        if self.cwd.is_some()
            && self.cwd == other.cwd
            && self.cwd_key.is_set()
            && self.cwd_key == other.cwd_key
        {
            return true;
        }
        if let (Some(ListenValue::Listener(left)), Some(ListenValue::Listener(right))) =
            (&self.listen, &other.listen)
            && left.resolved_address.is_some()
            && left.resolved_port.is_some()
            && left.resolved_address == right.resolved_address
            && left.resolved_port == right.resolved_port
        {
            return true;
        }
        false
    }

    /// Effective route hostname, if any.
    #[must_use]
    pub fn hostname(&self) -> Option<&str> {
        self.to.as_deref()
    }
}

/// Match a selector against a record (exact uid, unique uid prefix, id,
/// hostname, resolved port, or cwd suffix).
#[must_use]
pub fn record_matches_selector(record: &PersistentServiceRecord, selector: &str) -> bool {
    let selector = selector.trim();
    if selector.is_empty() {
        return false;
    }
    if record.uid == selector {
        return true;
    }
    if selector.len() >= 4
        && selector.len() < 32
        && selector.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
        && record.uid.starts_with(selector)
    {
        return true;
    }
    if record.id.as_deref().is_some_and(|id| id == selector) {
        return true;
    }
    if record.to.as_deref().is_some_and(|host| host.eq_ignore_ascii_case(selector)) {
        return true;
    }
    if let Some(cwd) = &record.cwd
        && (cwd == selector || cwd.ends_with(selector))
    {
        return true;
    }
    if let Some(ListenValue::Listener(listen)) = &record.listen {
        let port_text = selector.strip_prefix(':').unwrap_or(selector);
        if let Ok(port) = port_text.parse::<u16>()
            && listen.resolved_port == Some(port)
        {
            return true;
        }
    }
    false
}

/// Registry record selection failures.
#[derive(Debug, thiserror::Error, Clone, PartialEq, Eq)]
pub enum RegistryError {
    /// The selector was empty or whitespace only.
    #[error("service selector is empty")]
    SelectorEmpty,
    /// No record matched the selector.
    #[error("no service matches selector {selector:?}")]
    NotFound {
        /// The unmatched selector, trimmed.
        selector: String,
    },
    /// Several records matched the exact selector.
    #[error("selector {selector:?} matches multiple services; pass --uid")]
    Multiple {
        /// The ambiguous selector, trimmed.
        selector: String,
    },
    /// Several records matched the uid-prefix fallback.
    #[error("selector {selector:?} is ambiguous ({count} matches)")]
    Ambiguous {
        /// The ambiguous selector, trimmed.
        selector: String,
        /// Number of matching records.
        count: usize,
    },
}

/// Resolve one selector against records.
///
/// # Errors
///
/// Returns a [`RegistryError`] when the selector matches zero or multiple records.
pub fn select_record<'a>(
    records: &'a [PersistentServiceRecord],
    selector: &str,
) -> Result<&'a PersistentServiceRecord, RegistryError> {
    let selector = selector.trim();
    if selector.is_empty() {
        return Err(RegistryError::SelectorEmpty);
    }
    let exact: Vec<&PersistentServiceRecord> = records
        .iter()
        .filter(|record| {
            record.uid == selector
                || record.id.as_deref() == Some(selector)
                || record.to.as_deref().is_some_and(|host| host.eq_ignore_ascii_case(selector))
        })
        .collect();
    if exact.len() == 1 {
        return Ok(exact[0]);
    }
    if exact.len() > 1 {
        return Err(RegistryError::Multiple { selector: selector.to_owned() });
    }
    let prefixed: Vec<&PersistentServiceRecord> =
        records.iter().filter(|record| record_matches_selector(record, selector)).collect();
    match prefixed.len() {
        0 => Err(RegistryError::NotFound { selector: selector.to_owned() }),
        1 => Ok(prefixed[0]),
        count => Err(RegistryError::Ambiguous { selector: selector.to_owned(), count }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn record(uid: &str, host: &str) -> PersistentServiceRecord {
        let mut record = PersistentServiceRecord::new_managed(
            uid.to_owned(),
            "/tmp/app".to_owned(),
            vec!["npm".to_owned(), "run".to_owned(), "dev".to_owned()],
            "2026-12-22T00:00:00.000Z".to_owned(),
        );
        record.to = Some(host.to_owned());
        record
    }

    #[test]
    fn uid_generation_is_valid() {
        let uid = generate_service_uid();
        assert!(is_service_uid(&uid));
        assert!(!is_service_uid("ABC"));
    }

    #[test]
    fn persistent_record_validation_matches_baseline_rules() {
        let uid = "0123456789abcdef0123456789abcdef";
        let valid_static = json!({
            "uid": uid,
            "kind": "static",
            "persistence": "persistent",
            "from": "127.0.0.1:4000",
            "to": "app.test",
            "createdAt": "2026-12-22T00:00:00.000Z",
            "generation": 1
        });
        assert_eq!(validate_persistent_record(&valid_static), None);

        // Unknown keys are tolerated so a newer rpx can round-trip them.
        let mut with_unknown = valid_static.clone();
        with_unknown["futureField"] = json!({ "flag": true });
        assert_eq!(validate_persistent_record(&with_unknown), None);

        // `source` is a presentation-only field and must never be persisted.
        let mut with_source = valid_static.clone();
        with_source["source"] = json!("registry");
        assert_eq!(
            validate_persistent_record(&with_source),
            Some(RecordRejection::FailedValidation)
        );

        // `generation` must be a positive integer.
        let mut zero_generation = valid_static.clone();
        zero_generation["generation"] = json!(0);
        assert_eq!(
            validate_persistent_record(&zero_generation),
            Some(RecordRejection::FailedValidation)
        );

        // Static records may not carry `serviceType`, and need an upstream.
        let mut typed_static = valid_static.clone();
        typed_static["serviceType"] = json!("web");
        assert_eq!(
            validate_persistent_record(&typed_static),
            Some(RecordRejection::FailedValidation)
        );

        // managed requires command + cwd and rejects `to` together with a listener.
        let managed = json!({
            "uid": uid,
            "kind": "managed",
            "persistence": "persistent",
            "cwd": "/tmp/app",
            "command": ["npm", "run", "dev"],
            "listen": { "port": 4100 },
            "createdAt": "2026-12-22T00:00:00.000Z",
            "generation": 1
        });
        assert_eq!(validate_persistent_record(&managed), None);
        let mut both_targets = managed.clone();
        both_targets["to"] = json!("app.test");
        assert_eq!(
            validate_persistent_record(&both_targets),
            Some(RecordRejection::FailedValidation)
        );
        let mut no_command = managed.clone();
        no_command["command"] = json!([]);
        assert_eq!(
            validate_persistent_record(&no_command),
            Some(RecordRejection::FailedValidation)
        );

        // A dashboard pin is a runtime port in the same 1..=65535 range.
        let mut pinned = managed.clone();
        pinned["pinnedUpstreamPort"] = json!(5174);
        assert_eq!(validate_persistent_record(&pinned), None);
        pinned["pinnedUpstreamPort"] = json!(0);
        assert_eq!(validate_persistent_record(&pinned), Some(RecordRejection::FailedValidation));

        // A pending replacement's `previous` must be one generation earlier.
        let mut pending = valid_static.clone();
        let mut previous = valid_static.clone();
        previous["generation"] = json!(0);
        pending["pendingReplacement"] = json!({ "previous": previous });
        assert_eq!(validate_persistent_record(&pending), Some(RecordRejection::FailedValidation));
    }

    #[test]
    fn pinable_definition_requires_one_discovered_backend() {
        let mut record = record("0123456789abcdef0123456789abcdef", "app.test");
        assert!(record.is_pinable_definition());
        record.upstream_port = Some(5173);
        assert!(!record.is_pinable_definition());
        record.upstream_port = None;
        record.self_registers = Some(true);
        assert!(!record.is_pinable_definition());
        record.self_registers = None;
        record.listen = Some(ListenValue::Disabled(false));
        assert!(!record.is_pinable_definition());
        record.listen = None;
        record.routes = Some(vec![json!({ "portEnv": "A" }), json!({ "portEnv": "B" })]);
        assert!(!record.is_pinable_definition());
        record.routes = Some(vec![]);
        assert!(!record.is_pinable_definition());
        record.routes = Some(vec![json!({ "portEnv": "PORT" })]);
        assert!(record.is_pinable_definition());
    }

    #[test]
    fn record_roundtrip_preserves_unknown_fields() {
        let mut original = record("0123456789abcdef0123456789abcdef", "app.test");
        original.extra.insert("legacyFutureField".to_owned(), Value::Bool(true));
        let json = serde_json::to_value(&original).expect("serialize");
        let parsed: PersistentServiceRecord = serde_json::from_value(json).expect("parse");
        assert!(parsed.extra.contains_key("legacyFutureField"));
        assert_eq!(parsed.generation, 1);
    }

    #[test]
    fn selector_matches_uid_prefix_id_host_port_cwd() {
        let mut one = record("abcdef0123456789abcdef0123456789", "app.test");
        one.id = Some("api".to_owned());
        one.listen = Some(ListenValue::Listener(ListenerConfig {
            resolved_address: Some("127.0.0.1".to_owned()),
            resolved_port: Some(9001),
            ..ListenerConfig::default()
        }));
        let records = vec![one];
        assert_eq!(select_record(&records, "api").expect("id").uid, records[0].uid);
        assert_eq!(select_record(&records, "app.test").expect("host").uid, records[0].uid);
        assert_eq!(select_record(&records, "abcdef01").expect("uid prefix").uid, records[0].uid);
        assert_eq!(select_record(&records, ":9001").expect("port").uid, records[0].uid);
        assert_eq!(select_record(&records, "/tmp/app").expect("cwd").uid, records[0].uid);
        assert!(select_record(&records, "missing").is_err());
    }

    #[test]
    fn parse_identity_handles_cwd_key_shapes_and_invalid_records() {
        let uid = "a".repeat(32);
        let identity = parse_registry_identity(&serde_json::json!({"uid": uid})).expect("id");
        assert_eq!(identity.cwd_key, CwdKeyValue::Unset);
        let identity = parse_registry_identity(&serde_json::json!({"uid": uid, "cwdKey": null}))
            .expect("null");
        assert_eq!(identity.cwd_key, CwdKeyValue::Null);
        let identity = parse_registry_identity(
            &serde_json::json!({"uid": uid, "cwdKey": "dev", "listen": false}),
        )
        .expect("named");
        assert_eq!(identity.cwd_key, CwdKeyValue::Named("dev".to_owned()));
        assert_eq!(identity.listen, Some(Value::Bool(false)));
        assert!(parse_registry_identity(&serde_json::json!({"uid": uid, "cwdKey": 1})).is_none());
        assert!(parse_registry_identity(&serde_json::json!({"uid": "A".repeat(32)})).is_none());
        assert!(parse_registry_identity(&serde_json::json!({"uid": uid.to_uppercase()})).is_none());
        assert!(parse_registry_identity(&serde_json::json!({"id": "no-uid"})).is_none());
        assert!(parse_registry_identity(&serde_json::json!([])).is_none());
    }

    #[test]
    fn conflicts_cover_id_hostname_cwd_key_and_listener() {
        let base = record(&"1".repeat(32), "app.test");
        let mut same = base.clone();
        assert!(!base.conflicts_with(&same), "same uid never conflicts");
        same.uid = "2".repeat(32);
        assert!(base.conflicts_with(&same));
        let mut other_host = same.clone();
        other_host.to = Some("APP.TEST".to_owned());
        assert!(base.conflicts_with(&other_host));
        let mut by_id = same.clone();
        by_id.to = Some("other.test".to_owned());
        let mut other_id = base.clone();
        other_id.uid = "3".repeat(32);
        other_id.to = Some("third.test".to_owned());
        by_id.id = Some("api".to_owned());
        other_id.id = Some("api".to_owned());
        assert!(by_id.conflicts_with(&other_id));
        assert!(!base.conflicts_with(&other_id), "only id shared? base has no id");
        let mut cwd_a = base.clone();
        cwd_a.uid = "4".repeat(32);
        cwd_a.to = None;
        cwd_a.cwd_key = CwdKeyValue::Null;
        let mut cwd_b = base.clone();
        cwd_b.uid = "5".repeat(32);
        cwd_b.to = None;
        cwd_b.cwd_key = CwdKeyValue::Null;
        assert!(cwd_a.conflicts_with(&cwd_b));
        cwd_b.cwd_key = CwdKeyValue::Unset;
        assert!(!cwd_a.conflicts_with(&cwd_b));
        let listener = |addr: &str, port: u16| {
            ListenValue::Listener(ListenerConfig {
                resolved_address: Some(addr.to_owned()),
                resolved_port: Some(port),
                ..ListenerConfig::default()
            })
        };
        let mut listener_a = base.clone();
        listener_a.uid = "6".repeat(32);
        listener_a.to = None;
        listener_a.listen = Some(listener("127.0.0.1", 9001));
        let mut listener_b = base.clone();
        listener_b.uid = "7".repeat(32);
        listener_b.to = None;
        listener_b.listen = Some(listener("127.0.0.1", 9001));
        assert!(listener_a.conflicts_with(&listener_b));
        listener_b.listen = Some(listener("127.0.0.1", 9002));
        assert!(!listener_a.conflicts_with(&listener_b));
    }

    #[test]
    fn selectors_require_four_char_uid_prefixes_and_report_ambiguity() {
        let mut a = record("abcdef0123456789abcdef0123456789", "a.test");
        a.id = Some("api".to_owned());
        let mut b = record("abcdef1123456789abcdef0123456789", "b.test");
        b.id = Some("b-api".to_owned());
        let records = vec![a, b];
        assert!(select_record(&records, "abc").is_err());
        assert!(select_record(&records, "abcd").is_err(), "ambiguous uid prefix");
        assert_eq!(
            select_record(&records, "abcdef01").expect("prefix").to.as_deref(),
            Some("a.test")
        );
        assert_eq!(select_record(&records, "api").expect("exact id").to.as_deref(), Some("a.test"));
        assert!(select_record(&records, "").is_err());
        assert!(select_record(&records, "   ").is_err());
        assert!(select_record(&records, "A.TEST").is_ok());
        assert!(record_matches_selector(&records[0], "a.test"));
        assert!(!record_matches_selector(&records[0], "9001"));
    }

    #[test]
    fn record_roundtrip_serializes_camel_case_and_skips_unset_options() {
        let mut record = record("0123456789abcdef0123456789abcdef", "app.test");
        record.service_type = Some(ServiceType::Api);
        record.cwd_key = CwdKeyValue::Null;
        record.idle_timeout_ms = Some(0);
        record.check_cwd_on_idle = Some(false);
        record.path_rewrites = Some(vec![PathRewriteConfig {
            from: Some("/api".to_owned()),
            to: Some("http://api:3000".to_owned()),
            strip_prefix: Some(true),
            extra: serde_json::Map::new(),
        }]);
        record.depends_on = Some(vec![serde_json::json!({"uid": "x"})]);
        let value = serde_json::to_value(&record).expect("serialize");
        assert_eq!(value["serviceType"], "api");
        assert!(value.get("cwdKey").is_some_and(Value::is_null));
        assert_eq!(value["idleTimeoutMs"], 0);
        assert_eq!(value["checkCwdOnIdle"], false);
        assert!(value.get("id").is_none());
        let parsed: PersistentServiceRecord = serde_json::from_value(value).expect("parse");
        assert_eq!(parsed, record);
        assert!(record.is_persistent_managed());
        record.kind = RecordKind::Static;
        assert!(!record.is_persistent_managed());
        record.kind = RecordKind::Managed;
        record.persistence = Persistence::Ephemeral;
        assert!(!record.is_persistent_managed());
    }

    #[test]
    fn enums_roundtrip_legacy_strings_and_preserve_unknown_values() {
        assert_eq!(RecordKind::Managed.as_str(), "managed");
        assert_eq!(RecordKind::Static.as_str(), "static");
        assert_eq!(Persistence::Persistent.as_str(), "persistent");
        assert_eq!(Persistence::Ephemeral.as_str(), "ephemeral");
        assert_eq!(ServiceType::Web.as_str(), "web");
        assert_eq!(ServiceType::Api.as_str(), "api");
        assert_eq!(ListenerProtocol::Http.as_str(), "http");
        assert_eq!(ListenerProtocol::Https.as_str(), "https");
        let unknown_kind = RecordKind::from_str("proxy").expect("unknown kind wraps Other");
        assert_eq!(unknown_kind.as_str(), "proxy");
        let unknown_persistence =
            Persistence::from_str("legacy").expect("unknown persistence wraps Other");
        assert_eq!(unknown_persistence.as_str(), "legacy");
        let roundtrip: RecordKind = serde_json::from_str("\"managed\"").expect("kind");
        assert_eq!(roundtrip, RecordKind::Managed);
        let roundtrip: Persistence = serde_json::from_str("\"ephemeral\"").expect("persistence");
        assert_eq!(roundtrip, Persistence::Ephemeral);
    }

    #[test]
    fn redirect_config_roundtrips_string_and_object_shapes() {
        let from_string: RedirectConfig =
            serde_json::from_value(json!("example.test")).expect("string");
        assert_eq!(from_string.target(), Some("example.test"));
        assert_eq!(from_string.status(), 301);
        assert!(from_string.preserve_path());
        let string_value = serde_json::to_value(&from_string).expect("serialize");
        assert_eq!(string_value, json!("example.test"));

        let object: RedirectConfig = serde_json::from_value(json!({
            "to": "example.test",
            "status": 302,
            "preservePath": false,
            "extraFlag": true
        }))
        .expect("object");
        assert_eq!(object.target(), Some("example.test"));
        assert_eq!(object.status(), 302);
        assert!(!object.preserve_path());
        let object_value = serde_json::to_value(&object).expect("serialize");
        assert_eq!(object_value["status"], 302);
        assert_eq!(object_value["preservePath"], false);
        assert_eq!(object_value["extraFlag"], true);
        let parsed: RedirectConfig = serde_json::from_value(object_value).expect("roundtrip");
        assert_eq!(parsed, object);

        let legacy_target: RedirectConfig =
            serde_json::from_value(json!({"target": "old.example", "status": 308}))
                .expect("target");
        assert_eq!(legacy_target.target(), Some("old.example"));
        assert_eq!(legacy_target.status(), 308);
    }

    #[test]
    fn static_config_roundtrips_string_and_object_shapes() {
        let from_string: StaticConfig = serde_json::from_value(json!("dist")).expect("string");
        assert_eq!(from_string.dir(), "dist");
        assert!(!from_string.spa());
        assert_eq!(from_string.max_age(), 0);
        let string_value = serde_json::to_value(&from_string).expect("serialize");
        assert_eq!(string_value, json!("dist"));

        let object: StaticConfig = serde_json::from_value(json!({
            "dir": "dist",
            "spa": true,
            "maxAge": 3600,
            "cleanUrls": true,
            "dotfiles": "allow",
            "pathRewriteStyle": "flat",
            "legacy": 1
        }))
        .expect("object");
        assert_eq!(object.dir(), "dist");
        assert!(object.spa());
        assert_eq!(object.max_age(), 3600);
        assert!(object.clean_urls());
        assert!(object.dotfiles_allow());
        assert!(object.path_rewrite_flat());
        let object_value = serde_json::to_value(&object).expect("serialize");
        assert_eq!(object_value["maxAge"], 3600);
        assert_eq!(object_value["dotfiles"], "allow");
        assert_eq!(object_value["pathRewriteStyle"], "flat");
        assert_eq!(object_value["legacy"], 1);
        let parsed: StaticConfig = serde_json::from_value(object_value).expect("roundtrip");
        assert_eq!(parsed, object);
    }

    #[test]
    fn auth_config_roundtrips_inline_users_and_unknown_fields() {
        let auth: AuthConfig = serde_json::from_value(json!({
            "realm": "Team",
            "users": [{"username": "u", "password": "p", "group": "admin"}],
            "htpasswdFile": "/etc/htpasswd"
        }))
        .expect("auth");
        let users = auth.users.as_ref().expect("users");
        assert_eq!(users[0].username.as_deref(), Some("u"));
        assert_eq!(users[0].password.as_deref(), Some("p"));
        assert_eq!(users[0].extra.get("group"), Some(&json!("admin")));
        assert_eq!(auth.realm.as_deref(), Some("Team"));
        assert_eq!(auth.htpasswd_file.as_deref(), Some("/etc/htpasswd"));
        let value = serde_json::to_value(&auth).expect("serialize");
        assert_eq!(value["realm"], "Team");
        assert_eq!(value["users"][0]["group"], "admin");
        let parsed: AuthConfig = serde_json::from_value(value).expect("roundtrip");
        assert_eq!(parsed, auth);
    }

    #[test]
    fn load_balancer_config_roundtrips_upstreams_and_strategy() {
        let lb: LoadBalancerConfig = serde_json::from_value(json!({
            "strategy": "weighted-round-robin",
            "upstreams": [{"url": "http://a:1", "weight": 3}, {"host": "b"}],
            "healthCheck": {"enabled": true, "path": "/health", "interval": 500},
            "region": "local"
        }))
        .expect("lb");
        let upstreams = lb.upstreams.as_ref().expect("upstreams");
        assert_eq!(upstreams[0].url.as_deref(), Some("http://a:1"));
        assert_eq!(upstreams[0].weight, Some(3));
        let health = lb.health_check.as_ref().expect("healthCheck");
        assert!(health.enabled);
        assert_eq!(health.path, "/health");
        assert_eq!(health.interval, 500);
        assert_eq!(health.timeout, 2000);
        assert_eq!(health.healthy_threshold, 2);
        assert_eq!(health.unhealthy_threshold, 3);
        assert_eq!(upstreams[1].extra.get("host"), Some(&json!("b")));
        assert_eq!(lb.strategy.as_deref(), Some("weighted-round-robin"));
        assert_eq!(lb.extra.get("region"), Some(&json!("local")));
        let value = serde_json::to_value(&lb).expect("serialize");
        let parsed: LoadBalancerConfig = serde_json::from_value(value).expect("roundtrip");
        assert_eq!(parsed, lb);
    }
}
