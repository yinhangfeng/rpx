//! Machine-level daemon and dashboard configuration (`<rpxDir>/config.json`).

use std::path::Path;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use thiserror::Error;

/// Shared HTTP listener disabled.
pub const DAEMON_HTTP_PORT_DISABLED: u16 = 0;
/// Shared HTTPS listener disabled.
pub const DAEMON_HTTPS_PORT_DISABLED: u16 = 0;
/// Default maximum wait for a daemon-managed service to become ready.
pub const DEFAULT_DAEMON_STARTUP_TIMEOUT_MS: u64 = 120_000;
/// Default development suffixes for convention discovery.
pub const DEFAULT_DISCOVERY_TLDS: [&str; 2] = ["localhost", "test"];
/// Default idle sleep for convention-discovered projects.
pub const DEFAULT_DISCOVERY_IDLE_TIMEOUT_MS: u64 = 15 * 60_000;
/// Default long-idle threshold for deleting sleeping registry definitions.
pub const DEFAULT_REAP_IDLE_DEFINITIONS_AFTER_MS: u64 = 10 * 24 * 60 * 60_000;
/// Default cap on simultaneous implicit (on-demand) starts.
pub const DEFAULT_MAX_AUTO_START_SERVICES: u64 = 6;

/// Default dashboard path prefix.
pub const DEFAULT_DASHBOARD_SITE_PATH: &str = "/__rpx__";
/// Default management bind host.
pub const DEFAULT_MANAGEMENT_HOST: &str = "auto";
/// Default management port.
pub const DEFAULT_MANAGEMENT_PORT: u16 = 7777;
/// Default log tail line count.
pub const DEFAULT_TAIL_LINES: u32 = 200;

/// Configuration errors for machine-level config.
#[derive(Debug, Error)]
pub enum MachineConfigError {
    /// I/O failure while reading or writing config.
    #[error("daemon config: {0}")]
    Io(String),
    /// Invalid JSON or schema.
    #[error("{0}")]
    Invalid(String),
}

fn invalid(message: impl Into<String>) -> MachineConfigError {
    MachineConfigError::Invalid(message.into())
}

fn only_keys(
    object: &serde_json::Map<String, Value>,
    allowed: &[&str],
    where_: &str,
) -> Result<(), MachineConfigError> {
    if let Some(key) = object.keys().find(|key| !allowed.contains(&key.as_str())) {
        return Err(invalid(format!("daemon config: unknown {where_} key {}", json_str(key))));
    }
    Ok(())
}

fn only_dashboard_keys(
    object: &serde_json::Map<String, Value>,
    allowed: &[&str],
    where_: &str,
) -> Result<(), MachineConfigError> {
    if let Some(key) = object.keys().find(|key| !allowed.contains(&key.as_str())) {
        return Err(invalid(format!("dashboard config: unknown {where_} key {}", json_str(key))));
    }
    Ok(())
}

fn json_str(value: &str) -> String {
    serde_json::to_string(value).unwrap_or_else(|_| format!("\"{value}\""))
}

fn as_bool(value: &Value, where_: &str, dashboard: bool) -> Result<bool, MachineConfigError> {
    value.as_bool().ok_or_else(|| {
        invalid(format!(
            "{} config: {where_} must be a boolean",
            if dashboard { "dashboard" } else { "daemon" }
        ))
    })
}

fn as_non_negative_u64(
    value: &Value,
    where_: &str,
    dashboard: bool,
) -> Result<u64, MachineConfigError> {
    value.as_u64().ok_or_else(|| {
        invalid(format!(
            "{} config: {where_} must be a non-negative integer",
            if dashboard { "dashboard" } else { "daemon" }
        ))
    })
}

/// Management listener configuration.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ManagementConfig {
    /// Whether the management listener is enabled.
    pub enabled: bool,
    /// Bind host (`auto` binds LAN + loopback).
    pub host: String,
    /// TCP port.
    pub port: u16,
    /// Additional host names accepted by the console.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub allow_hosts: Option<Vec<String>>,
}

/// Dashboard options.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DashboardOptions {
    /// Reserved path prefix on proxied hosts.
    pub site_path: String,
    /// Separate management listener, or disabled.
    pub management: ManagementSetting,
    /// Initial log tail lines.
    pub tail_lines: u32,
}

/// Management listener setting.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ManagementSetting {
    /// Management listener disabled.
    Disabled,
    /// Management listener enabled with configuration.
    Enabled(ManagementConfig),
}

impl<'de> Deserialize<'de> for ManagementSetting {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: serde::Deserializer<'de>,
    {
        let value = Value::deserialize(deserializer)?;
        match value {
            Value::Bool(false) => Ok(Self::Disabled),
            Value::Object(object) => {
                let config = ManagementConfig {
                    enabled: object.get("enabled").and_then(Value::as_bool).unwrap_or(true),
                    host: object
                        .get("host")
                        .and_then(Value::as_str)
                        .map_or_else(|| DEFAULT_MANAGEMENT_HOST.to_owned(), str::to_owned),
                    port: object
                        .get("port")
                        .and_then(Value::as_u64)
                        .and_then(|port| u16::try_from(port).ok())
                        .unwrap_or(DEFAULT_MANAGEMENT_PORT),
                    allow_hosts: object.get("allowHosts").and_then(Value::as_array).map(|items| {
                        items.iter().filter_map(Value::as_str).map(str::to_owned).collect()
                    }),
                };
                Ok(Self::Enabled(config))
            }
            _ => Err(serde::de::Error::custom(
                "dashboard config: management must be false or an object",
            )),
        }
    }
}

impl Serialize for ManagementSetting {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: serde::Serializer,
    {
        match self {
            Self::Disabled => serializer.serialize_bool(false),
            Self::Enabled(config) => config.serialize(serializer),
        }
    }
}

/// Dashboard configuration (`false` disables every dashboard surface).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DashboardConfig {
    /// Dashboard disabled.
    Disabled,
    /// Dashboard enabled with options.
    Enabled(DashboardOptions),
}

impl Default for DashboardConfig {
    fn default() -> Self {
        Self::Enabled(default_dashboard_options())
    }
}

/// Machine-wide convention-discovery policy.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DaemonOnDemandConfig {
    /// Ordered project roots.
    pub roots: Vec<String>,
    /// Development hostname suffixes.
    pub tlds: Vec<String>,
    /// Idle sleep duration in milliseconds.
    pub idle_timeout_ms: u64,
}

/// Machine-level daemon settings.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DaemonMachineConfig {
    /// Shared HTTP redirect/ACME port; 0 disables.
    pub http_port: u16,
    /// Shared HTTPS gateway port; 0 disables.
    pub https_port: u16,
    /// Default first port for automatic dedicated listeners.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub listen_port_start: Option<u16>,
    /// Max startup readiness timeout.
    pub startup_timeout_ms: u64,
    /// Convention discovery; absent disables it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub on_demand: Option<DaemonOnDemandConfig>,
    /// Machine default for removing registry entries when cwd disappears.
    pub check_cwd_on_idle: bool,
    /// Delete persistent definitions after sleeping for the configured duration.
    pub reap_idle_definitions: bool,
    /// Sleeping duration before reaping idle definitions.
    pub reap_idle_definitions_after_ms: u64,
    /// Maximum simultaneous implicit starts; 0 disables cap.
    pub max_auto_start_services: u64,
}

/// Machine-level configuration (`<rpxDir>/config.json`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MachineConfig {
    /// Dashboard configuration.
    pub dashboard: DashboardConfig,
    /// Daemon configuration.
    pub daemon: DaemonMachineConfig,
}

impl Default for MachineConfig {
    fn default() -> Self {
        Self { dashboard: DashboardConfig::default(), daemon: default_daemon_machine_config() }
    }
}

/// Default dashboard options.
#[must_use]
pub fn default_dashboard_options() -> DashboardOptions {
    DashboardOptions {
        site_path: DEFAULT_DASHBOARD_SITE_PATH.to_owned(),
        management: ManagementSetting::Enabled(ManagementConfig {
            enabled: true,
            host: DEFAULT_MANAGEMENT_HOST.to_owned(),
            port: DEFAULT_MANAGEMENT_PORT,
            allow_hosts: None,
        }),
        tail_lines: DEFAULT_TAIL_LINES,
    }
}

/// Default daemon machine configuration.
#[must_use]
pub fn default_daemon_machine_config() -> DaemonMachineConfig {
    DaemonMachineConfig {
        http_port: DAEMON_HTTP_PORT_DISABLED,
        https_port: DAEMON_HTTPS_PORT_DISABLED,
        listen_port_start: None,
        startup_timeout_ms: DEFAULT_DAEMON_STARTUP_TIMEOUT_MS,
        on_demand: None,
        check_cwd_on_idle: false,
        reap_idle_definitions: true,
        reap_idle_definitions_after_ms: DEFAULT_REAP_IDLE_DEFINITIONS_AFTER_MS,
        max_auto_start_services: DEFAULT_MAX_AUTO_START_SERVICES,
    }
}

fn validate_site_path(value: &str) -> Result<String, MachineConfigError> {
    if !value.starts_with('/') || value.ends_with('/') || value == "/" {
        return Err(invalid(
            "dashboard config: sitePath must be a /-prefixed non-root path without trailing slash (e.g. /__rpx__)",
        ));
    }
    for segment in value[1..].split('/') {
        let valid = !segment.is_empty()
            && segment
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'.' | b'_' | b'-'));
        if !valid {
            return Err(invalid(
                "dashboard config: sitePath contains an invalid segment (e.g. /__rpx__)",
            ));
        }
    }
    Ok(value.to_owned())
}

fn validate_host_list(value: &Value, label: &str) -> Result<Vec<String>, MachineConfigError> {
    let Some(items) = value.as_array() else {
        return Err(invalid(format!(
            "dashboard config: {label} must be an array of at most 32 host names"
        )));
    };
    if items.len() > 32 {
        return Err(invalid(format!(
            "dashboard config: {label} must be an array of at most 32 host names"
        )));
    }
    let mut out = Vec::with_capacity(items.len());
    for item in items {
        let Some(raw) = item.as_str() else {
            return Err(invalid(format!(
                "dashboard config: {label} entries must be host names without a scheme or port"
            )));
        };
        let trimmed = raw.trim();
        if trimmed.is_empty()
            || trimmed.bytes().any(|c| c.is_ascii_whitespace() || c == b'/' || c == b':')
        {
            return Err(invalid(format!(
                "dashboard config: {label} entries must be host names without a scheme or port"
            )));
        }
        out.push(trimmed.to_ascii_lowercase());
    }
    Ok(out)
}

fn resolve_management(value: Option<&Value>) -> Result<ManagementSetting, MachineConfigError> {
    let Some(value) = value else {
        return Ok(default_dashboard_options().management);
    };
    if value == &Value::Bool(false) {
        return Ok(ManagementSetting::Disabled);
    }
    let Some(object) = value.as_object() else {
        return Err(invalid("dashboard config: management must be false or an object"));
    };
    only_dashboard_keys(object, &["enabled", "host", "port", "allowHosts"], "management")?;
    let enabled = match object.get("enabled") {
        None => true,
        Some(value) => as_bool(value, "management.enabled", true)?,
    };
    let host = match object.get("host") {
        None => DEFAULT_MANAGEMENT_HOST.to_owned(),
        Some(value) => {
            let Some(host) = value.as_str().map(str::trim).filter(|host| !host.is_empty()) else {
                return Err(invalid(
                    "dashboard config: management.host must be a non-empty bind address",
                ));
            };
            host.to_owned()
        }
    };
    let port = match object.get("port") {
        None => DEFAULT_MANAGEMENT_PORT,
        Some(value) => {
            let valid = value.as_u64().is_some_and(|port| (1024..=65535).contains(&port));
            if !valid {
                return Err(invalid(
                    "dashboard config: management.port must be an integer between 1024 and 65535",
                ));
            }
            u16::try_from(value.as_u64().unwrap_or(0)).unwrap_or(0)
        }
    };
    let allow_hosts = object
        .get("allowHosts")
        .map(|v| validate_host_list(v, "management.allowHosts"))
        .transpose()?;
    Ok(ManagementSetting::Enabled(ManagementConfig { enabled, host, port, allow_hosts }))
}

/// Resolve a parsed `dashboard` config value.
///
/// # Errors
///
/// Returns an error for invalid types, unknown keys or out-of-range values.
pub fn resolve_dashboard_config(
    input: Option<&Value>,
) -> Result<DashboardConfig, MachineConfigError> {
    let Some(input) = input else {
        return Ok(DashboardConfig::Enabled(default_dashboard_options()));
    };
    if input == &Value::Bool(false) {
        return Ok(DashboardConfig::Disabled);
    }
    let Some(object) = input.as_object() else {
        return Err(invalid("dashboard config: dashboard must be false or an object"));
    };
    only_dashboard_keys(object, &["sitePath", "management", "tailLines"], "dashboard")?;
    let defaults = default_dashboard_options();
    let site_path = match object.get("sitePath") {
        None => defaults.site_path,
        Some(Value::String(value)) => validate_site_path(value)?,
        Some(_) => {
            return Err(invalid(
                "dashboard config: sitePath must be a /-prefixed non-root path without trailing slash (e.g. /__rpx__)",
            ));
        }
    };
    let management = resolve_management(object.get("management"))?;
    let tail_lines = match object.get("tailLines") {
        None => defaults.tail_lines,
        Some(value) => {
            let valid = value.as_u64().is_some_and(|lines| lines <= 10_000);
            if !valid {
                return Err(invalid(
                    "dashboard config: tailLines must be an integer between 0 and 10000",
                ));
            }
            u32::try_from(value.as_u64().unwrap_or(0)).unwrap_or(0)
        }
    };
    Ok(DashboardConfig::Enabled(DashboardOptions { site_path, management, tail_lines }))
}

fn non_empty_string_array(value: &Value, where_: &str) -> Result<Vec<String>, MachineConfigError> {
    let Some(items) = value.as_array() else {
        return Err(invalid(format!(
            "daemon config: {where_} must be a non-empty array of non-empty strings"
        )));
    };
    if items.is_empty() {
        return Err(invalid(format!(
            "daemon config: {where_} must be a non-empty array of non-empty strings"
        )));
    }
    let mut out = Vec::with_capacity(items.len());
    for item in items {
        let Some(value) = item.as_str().filter(|value| !value.trim().is_empty()) else {
            return Err(invalid(format!(
                "daemon config: {where_} must be a non-empty array of non-empty strings"
            )));
        };
        out.push(value.to_owned());
    }
    Ok(out)
}

#[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
fn non_negative_millis(number: &serde_json::Number) -> Option<u64> {
    if let Some(value) = number.as_u64() {
        return Some(value);
    }
    let value = number.as_f64()?;
    if !value.is_finite() || value < 0.0 || value > f64::from(u32::MAX) * 1_000_000.0 {
        return None;
    }
    Some(value.round() as u64)
}

fn resolve_on_demand(input: &Value) -> Result<DaemonOnDemandConfig, MachineConfigError> {
    let Some(object) = input.as_object() else {
        return Err(invalid("daemon config: onDemand must be an object"));
    };
    only_keys(object, &["roots", "tlds", "idleTimeoutMs"], "onDemand")?;
    let roots = match object.get("roots") {
        Some(value) => non_empty_string_array(value, "onDemand.roots")?,
        None => {
            return Err(invalid(
                "daemon config: onDemand.roots must be a non-empty array of non-empty strings",
            ));
        }
    };
    let tlds = match object.get("tlds") {
        None => DEFAULT_DISCOVERY_TLDS.iter().map(|tld| (*tld).to_owned()).collect(),
        Some(value) => non_empty_string_array(value, "onDemand.tlds")?,
    };
    for tld in &tlds {
        let bytes = tld.as_bytes();
        let valid = !bytes.is_empty()
            && bytes.iter().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || *c == b'-')
            && bytes[0].is_ascii_alphanumeric()
            && bytes[bytes.len() - 1].is_ascii_alphanumeric();
        if !valid {
            return Err(invalid(
                "daemon config: onDemand.tlds must contain lower-case single-label TLDs",
            ));
        }
    }
    let idle_timeout_ms = match object.get("idleTimeoutMs") {
        None => DEFAULT_DISCOVERY_IDLE_TIMEOUT_MS,
        Some(Value::Number(number)) => non_negative_millis(number).ok_or_else(|| {
            invalid("daemon config: onDemand.idleTimeoutMs must be a non-negative number of milliseconds")
        })?,
        Some(_) => {
            return Err(invalid(
                "daemon config: onDemand.idleTimeoutMs must be a non-negative number of milliseconds",
            ));
        }
    };
    Ok(DaemonOnDemandConfig { roots, tlds, idle_timeout_ms })
}

/// Resolve a parsed `daemon` config value.
///
/// # Errors
///
/// Returns an error for invalid types, unknown keys or out-of-range values.
pub fn resolve_daemon_machine_config(
    input: Option<&Value>,
) -> Result<DaemonMachineConfig, MachineConfigError> {
    let defaults = default_daemon_machine_config();
    let Some(input) = input else {
        return Ok(defaults);
    };
    let Some(object) = input.as_object() else {
        return Err(invalid("daemon config: daemon must be an object"));
    };
    only_keys(
        object,
        &[
            "httpPort",
            "httpsPort",
            "listenPortStart",
            "startupTimeoutMs",
            "onDemand",
            "checkCwdOnIdle",
            "reapIdleDefinitions",
            "reapIdleDefinitionsAfterMs",
            "maxAutoStartServices",
        ],
        "daemon",
    )?;
    let shared_port = |key: &str, default: u16| -> Result<u16, MachineConfigError> {
        match object.get(key) {
            None => Ok(default),
            Some(value) => {
                let valid = value.as_u64().is_some_and(|port| port <= 65535);
                if !valid {
                    return Err(invalid(format!(
                        "daemon config: {key} must be 0 (disabled) or an integer between 1 and 65535"
                    )));
                }
                u16::try_from(value.as_u64().unwrap_or(0)).map_err(|_| invalid("invalid port"))
            }
        }
    };
    let plain_bind = shared_port("httpPort", defaults.http_port)?;
    let secure_bind = shared_port("httpsPort", defaults.https_port)?;
    let listen_port_start = match object.get("listenPortStart") {
        None => None,
        Some(value) => {
            let valid = value.as_u64().is_some_and(|port| (1024..=65535).contains(&port));
            if !valid {
                return Err(invalid(
                    "daemon config: listenPortStart must be an integer between 1024 and 65535",
                ));
            }
            Some(u16::try_from(value.as_u64().unwrap_or(0)).unwrap_or(0))
        }
    };
    let positive_duration = |key: &str, default: u64| -> Result<u64, MachineConfigError> {
        match object.get(key) {
            None => Ok(default),
            Some(Value::Number(number)) => {
                non_negative_millis(number).filter(|value| *value > 0).ok_or_else(|| {
                    invalid(format!(
                        "daemon config: {key} must be a positive number of milliseconds"
                    ))
                })
            }
            Some(_) => Err(invalid(format!(
                "daemon config: {key} must be a positive number of milliseconds"
            ))),
        }
    };
    let startup_timeout_ms = positive_duration("startupTimeoutMs", defaults.startup_timeout_ms)?;
    let on_demand = object.get("onDemand").map(resolve_on_demand).transpose()?;
    let check_cwd_on_idle = match object.get("checkCwdOnIdle") {
        None => defaults.check_cwd_on_idle,
        Some(value) => as_bool(value, "checkCwdOnIdle", false)?,
    };
    let reap_idle_definitions = match object.get("reapIdleDefinitions") {
        None => defaults.reap_idle_definitions,
        Some(value) => as_bool(value, "reapIdleDefinitions", false)?,
    };
    let reap_idle_definitions_after_ms =
        positive_duration("reapIdleDefinitionsAfterMs", defaults.reap_idle_definitions_after_ms)?;
    let max_auto_start_services = match object.get("maxAutoStartServices") {
        None => defaults.max_auto_start_services,
        Some(value) => as_non_negative_u64(value, "maxAutoStartServices", false)?,
    };
    Ok(DaemonMachineConfig {
        http_port: plain_bind,
        https_port: secure_bind,
        listen_port_start,
        startup_timeout_ms,
        on_demand,
        check_cwd_on_idle,
        reap_idle_definitions,
        reap_idle_definitions_after_ms,
        max_auto_start_services,
    })
}

/// Parse a machine config document.
///
/// # Errors
///
/// Returns an error for non-object roots, unknown keys or invalid values.
pub fn parse_machine_config(value: &Value) -> Result<MachineConfig, MachineConfigError> {
    let Some(object) = value.as_object() else {
        return Err(invalid("daemon config: config.json must contain a JSON object"));
    };
    if let Some(key) = object.keys().find(|key| !["dashboard", "daemon"].contains(&key.as_str())) {
        return Err(invalid(format!("daemon config: unknown top-level key {}", json_str(key))));
    }
    let dashboard = resolve_dashboard_config(object.get("dashboard"))?;
    let daemon = resolve_daemon_machine_config(object.get("daemon"))?;
    Ok(MachineConfig { dashboard, daemon })
}

/// Load `<rpx_dir>/config.json`; a missing file yields defaults.
///
/// # Errors
///
/// Returns an error when the file cannot be read, contains malformed JSON, or
/// fails schema validation.
pub fn load_machine_config(rpx_dir: &Path) -> Result<MachineConfig, MachineConfigError> {
    let file = rpx_dir.join("config.json");
    let raw = match std::fs::read_to_string(&file) {
        Ok(raw) => raw,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Ok(MachineConfig::default());
        }
        Err(error) => return Err(MachineConfigError::Io(error.to_string())),
    };
    let parsed: Value = serde_json::from_str(&raw).map_err(|error| {
        invalid(format!("daemon config: failed to parse {}: {error}", file.display()))
    })?;
    parse_machine_config(&parsed)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn missing_file_uses_defaults() {
        let dir = tempfile::tempdir().expect("tempdir");
        let config = load_machine_config(dir.path()).expect("loads");
        assert_eq!(config, MachineConfig::default());
        assert_eq!(config.daemon.http_port, 0);
        assert_eq!(config.daemon.https_port, 0);
        assert_eq!(config.daemon.max_auto_start_services, 6);
    }

    #[test]
    fn parses_dashboard_and_daemon_settings() {
        let config = parse_machine_config(&json!({
            "dashboard": {
                "sitePath": "/_rpx",
                "management": { "enabled": true, "host": "127.0.0.1", "port": 8888, "allowHosts": ["Foo.TEST"] },
                "tailLines": 50
            },
            "daemon": {
                "httpPort": 80,
                "httpsPort": 443,
                "listenPortStart": 8200,
                "startupTimeoutMs": 5000,
                "onDemand": { "roots": ["/tmp/apps"], "tlds": ["test"] },
                "checkCwdOnIdle": true,
                "reapIdleDefinitions": false,
                "reapIdleDefinitionsAfterMs": 1000,
                "maxAutoStartServices": 0
            }
        }))
        .expect("parses");
        let DashboardConfig::Enabled(dash) = config.dashboard else {
            panic!("dashboard enabled");
        };
        assert_eq!(dash.site_path, "/_rpx");
        assert_eq!(dash.tail_lines, 50);
        let ManagementSetting::Enabled(management) = dash.management else {
            panic!("management enabled");
        };
        assert_eq!(management.allow_hosts, Some(vec!["foo.test".to_owned()]));
        assert_eq!(config.daemon.http_port, 80);
        assert_eq!(config.daemon.https_port, 443);
        assert_eq!(config.daemon.listen_port_start, Some(8200));
        assert_eq!(
            config.daemon.on_demand.as_ref().map(|o| o.tlds.clone()),
            Some(vec!["test".to_owned()])
        );
        assert!(config.daemon.check_cwd_on_idle);
        assert!(!config.daemon.reap_idle_definitions);
        assert_eq!(config.daemon.max_auto_start_services, 0);
    }

    #[test]
    fn rejects_unknown_keys_and_bad_values() {
        let error = parse_machine_config(&json!({ "extra": 1 })).expect_err("reject");
        assert!(error.to_string().contains("unknown top-level key \"extra\""));
        let error = parse_machine_config(&json!({ "dashboard": true })).expect_err("reject");
        assert!(error.to_string().contains("dashboard must be false or an object"));
        let error = parse_machine_config(&json!({
            "daemon": { "onDemand": { "roots": ["/a"], "tlds": [".TEST"] } }
        }))
        .expect_err("reject");
        assert!(error.to_string().contains("lower-case single-label TLDs"));
        let error =
            parse_machine_config(&json!({ "daemon": { "httpsPort": 70000 } })).expect_err("reject");
        assert!(error.to_string().contains("httpsPort must be 0"));
    }

    #[test]
    fn dashboard_false_disables() {
        let config = parse_machine_config(&json!({ "dashboard": false })).expect("parses");
        assert_eq!(config.dashboard, DashboardConfig::Disabled);
    }

    #[test]
    fn dashboard_defaults_and_management_false() {
        let defaults = default_dashboard_options();
        assert_eq!(defaults.site_path, "/__rpx__");
        assert_eq!(defaults.tail_lines, 200);
        let ManagementSetting::Enabled(management) = &defaults.management else {
            panic!("default management enabled");
        };
        assert!(management.enabled);
        assert_eq!(management.host, "auto");
        assert_eq!(management.port, 7777);
        assert_eq!(management.allow_hosts, None);
        let config =
            parse_machine_config(&json!({"dashboard": {"management": false}})).expect("parses");
        let DashboardConfig::Enabled(dash) = config.dashboard else {
            panic!("enabled");
        };
        assert_eq!(dash.management, ManagementSetting::Disabled);
        let config = parse_machine_config(
            &json!({"dashboard": {"management": {"enabled": false}, "tailLines": 0}}),
        )
        .expect("parses");
        let DashboardConfig::Enabled(dash) = config.dashboard else {
            panic!("enabled");
        };
        assert_eq!(dash.tail_lines, 0);
        let ManagementSetting::Enabled(management) = dash.management else {
            panic!("management enabled config");
        };
        assert!(!management.enabled);
    }

    #[test]
    fn dashboard_rejects_invalid_site_paths_and_hosts_and_tail_lines() {
        for path in ["", "/", "__rpx__", "/__rpx__/", " /__rpx__", "/rpx panel", "/a//b"] {
            let error =
                parse_machine_config(&json!({"dashboard": {"sitePath": path}})).expect_err(path);
            assert!(error.to_string().contains("sitePath"), "{path}: {error}");
        }
        parse_machine_config(&json!({"dashboard": {"sitePath": "/.rpx/console"}}))
            .expect("multi segment");
        for port in [json!(80), json!(70000), json!(0), json!("7777"), json!(7777.5)] {
            assert!(
                parse_machine_config(&json!({"dashboard": {"management": {"port": port}}}))
                    .is_err()
            );
        }
        assert!(
            parse_machine_config(&json!({"dashboard": {"management": {"enabled": "yes"}}}))
                .is_err()
        );
        assert!(parse_machine_config(&json!({"dashboard": {"management": {"host": ""}}})).is_err());
        for lines in [json!(-1), json!(10001), json!("200"), json!(1.5)] {
            assert!(parse_machine_config(&json!({"dashboard": {"tailLines": lines}})).is_err());
        }
        for allow in [
            json!("inline.test"),
            json!([1]),
            json!(["http://a.test"]),
            json!(["a.test:80"]),
            json!(["bad host"]),
            json!(["a/b"]),
        ] {
            assert!(
                parse_machine_config(&json!({"dashboard": {"management": {"allowHosts": allow}}}))
                    .is_err()
            );
        }
        let too_many: Vec<String> = (0..33).map(|i| format!("h{i}.test")).collect();
        assert!(
            parse_machine_config(&json!({"dashboard": {"management": {"allowHosts": too_many}}}))
                .is_err()
        );
    }

    #[test]
    fn dashboard_rejects_unknown_and_wrong_shape_fields() {
        assert!(parse_machine_config(&json!({"dashboard": {"nope": 1}})).is_err());
        assert!(
            parse_machine_config(&json!({"dashboard": {"management": {"tls": true}}})).is_err()
        );
        assert!(parse_machine_config(&json!({"dashboard": true})).is_err());
        assert!(parse_machine_config(&json!({"dashboard": "off"})).is_err());
        assert!(parse_machine_config(&json!({"dashboard": {"sitePath": 1}})).is_err());
    }

    #[test]
    fn daemon_defaults_disable_shared_gateway_and_disable_discovery() {
        let defaults = default_daemon_machine_config();
        assert_eq!(defaults.http_port, 0);
        assert_eq!(defaults.https_port, 0);
        assert_eq!(defaults.startup_timeout_ms, DEFAULT_DAEMON_STARTUP_TIMEOUT_MS);
        assert!(defaults.on_demand.is_none());
        assert!(!defaults.check_cwd_on_idle);
        assert!(defaults.reap_idle_definitions);
        assert_eq!(defaults.max_auto_start_services, 6);
        assert_eq!(defaults.listen_port_start, None);
    }

    #[test]
    fn daemon_on_demand_defaults_tlds_and_idle_timeout() {
        let config =
            parse_machine_config(&json!({"daemon": {"onDemand": {"roots": ["/a", "/b"]}}}))
                .expect("parses");
        let on_demand = config.daemon.on_demand.expect("onDemand");
        assert_eq!(on_demand.roots, ["/a", "/b"]);
        assert_eq!(on_demand.tlds, ["localhost", "test"]);
        assert_eq!(on_demand.idle_timeout_ms, DEFAULT_DISCOVERY_IDLE_TIMEOUT_MS);
        let config = parse_machine_config(
            &json!({"daemon": {"onDemand": {"roots": ["/a"], "idleTimeoutMs": 0}}}),
        )
        .expect("parses");
        assert_eq!(config.daemon.on_demand.expect("od").idle_timeout_ms, 0);
        let config = parse_machine_config(
            &json!({"daemon": {"onDemand": {"roots": ["/a"], "idleTimeoutMs": 1.5}}}),
        )
        .expect("parses");
        assert_eq!(config.daemon.on_demand.expect("od").idle_timeout_ms, 2);
    }

    #[test]
    fn daemon_rejects_invalid_on_demand_and_ports() {
        for value in [
            json!("on"),
            json!([]),
            json!({}),
            json!({"roots": []}),
            json!({"roots": [""]}),
            json!({"roots": "/a"}),
            json!({"roots": ["/a"], "tlds": []}),
            json!({"roots": ["/a"], "tlds": ["TEST"]}),
            json!({"roots": ["/a"], "tlds": [".test"]}),
            json!({"roots": ["/a"], "tlds": ["-test"]}),
            json!({"roots": ["/a"], "tlds": ["test-"]}),
            json!({"roots": ["/a"], "idleTimeoutMs": -1}),
            json!({"roots": ["/a"], "idleTimeoutMs": "1"}),
            json!({"roots": ["/a"], "extra": 1}),
        ] {
            assert!(
                parse_machine_config(&json!({"daemon": {"onDemand": value}})).is_err(),
                "{value}"
            );
        }
        for port in [json!(-1), json!(65536), json!("80"), json!(80.5)] {
            assert!(parse_machine_config(&json!({"daemon": {"httpPort": port}})).is_err());
            assert!(parse_machine_config(&json!({"daemon": {"httpsPort": port}})).is_err());
        }
        for port in [json!(0), json!(80), json!(65535)] {
            parse_machine_config(&json!({"daemon": {"httpPort": port, "httpsPort": port}}))
                .expect("valid port");
        }
        for start in [json!(1023), json!(65536), json!("8200")] {
            assert!(parse_machine_config(&json!({"daemon": {"listenPortStart": start}})).is_err());
        }
        parse_machine_config(&json!({"daemon": {"listenPortStart": 1024}})).expect("valid start");
        parse_machine_config(&json!({"daemon": {"listenPortStart": 65535}})).expect("valid start");
    }

    #[test]
    fn daemon_rejects_invalid_duration_and_policy_values() {
        for field in ["startupTimeoutMs", "reapIdleDefinitionsAfterMs"] {
            for value in [json!(0), json!(-1), json!("1000")] {
                assert!(
                    parse_machine_config(&json!({"daemon": {field: value}})).is_err(),
                    "{field}={value}"
                );
            }
        }
        let rounded =
            parse_machine_config(&json!({"daemon": {"startupTimeoutMs": 1.5}})).expect("rounded");
        assert_eq!(rounded.daemon.startup_timeout_ms, 2);
        parse_machine_config(&json!({"daemon": {"startupTimeoutMs": 1}})).expect("positive");
        for value in [json!("yes"), json!(1)] {
            assert!(parse_machine_config(&json!({"daemon": {"checkCwdOnIdle": value}})).is_err());
            assert!(
                parse_machine_config(&json!({"daemon": {"reapIdleDefinitions": value}})).is_err()
            );
        }
        for value in [json!(-1), json!("6"), json!(true)] {
            assert!(
                parse_machine_config(&json!({"daemon": {"maxAutoStartServices": value}})).is_err()
            );
        }
        parse_machine_config(&json!({"daemon": {"maxAutoStartServices": 0}})).expect("disable cap");
    }

    #[test]
    fn load_machine_config_reports_malformed_and_unknown_file_keys() {
        let dir = tempfile::tempdir().expect("tempdir");
        std::fs::write(dir.path().join("config.json"), "{bad").expect("write");
        let error = load_machine_config(dir.path()).expect_err("bad json");
        assert!(error.to_string().contains("config.json"));
        std::fs::write(dir.path().join("config.json"), json!({"gateway": {}}).to_string())
            .expect("write");
        let error = load_machine_config(dir.path()).expect_err("unknown");
        assert!(error.to_string().contains("unknown top-level key"));
        std::fs::write(dir.path().join("config.json"), "42").expect("write");
        assert!(load_machine_config(dir.path()).is_err());
    }
}
