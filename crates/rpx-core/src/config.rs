//! Project configuration parsing and normalization for `config:resolve`.

use std::collections::BTreeMap;
use std::path::{Component, Path, PathBuf};

use serde::{Deserialize, Deserializer, Serialize};
use serde_json::Value;
use thiserror::Error;

/// Default idle timeout for managed sites (15 minutes).
pub const DEFAULT_IDLE_TIMEOUT_MS: u64 = 900_000;

/// Configuration parsing or normalization errors.
#[derive(Debug, Error)]
pub enum ConfigError {
    /// Top-level project config contains an unsupported key.
    #[error("rpx project config only supports top-level sites; unsupported key: {0}")]
    UnsupportedTopLevel(String),
    /// Legacy `onDemand` key was moved to top-level `sites`.
    #[error("rpx project config uses removed onDemand; move onDemand.sites to top-level sites")]
    RemovedOnDemand,
    /// Top-level `sites` is not an array.
    #[error("rpx project config sites must be an array")]
    SitesMustBeArray,
    /// Config-managed sites cannot declare selectors.
    #[error("config managed site does not accept dependsOnSelector")]
    DependsOnSelectorNotAllowed,
    /// Any validation error with an already formatted message.
    #[error("{0}")]
    Invalid(String),
}

/// Presence-aware `cwdKey` value: missing, explicit `null`, or a named marker.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub enum CwdKeyValue {
    /// The key was not present.
    #[default]
    Unset,
    /// The key was explicitly `null`.
    Null,
    /// The key was a named marker string.
    Named(String),
}

impl CwdKeyValue {
    /// Whether the key was absent.
    #[must_use]
    pub const fn is_unset(&self) -> bool {
        matches!(self, Self::Unset)
    }

    /// Whether the key was present (as `null` or a named marker).
    #[must_use]
    pub const fn is_set(&self) -> bool {
        !self.is_unset()
    }

    /// Named marker value, if any.
    #[must_use]
    pub fn named(&self) -> Option<&str> {
        match self {
            Self::Named(value) => Some(value.as_str()),
            Self::Unset | Self::Null => None,
        }
    }

    /// Convert to the TS-style `undefined | null | string` marker shape.
    #[must_use]
    pub fn marker(&self) -> Option<Option<&str>> {
        match self {
            Self::Unset => None,
            Self::Null => Some(None),
            Self::Named(value) => Some(Some(value.as_str())),
        }
    }
}

impl Serialize for CwdKeyValue {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: serde::Serializer,
    {
        match self {
            Self::Unset => serializer.serialize_unit(),
            Self::Null => serializer.serialize_none(),
            Self::Named(value) => serializer.serialize_str(value),
        }
    }
}

impl<'de> Deserialize<'de> for CwdKeyValue {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: Deserializer<'de>,
    {
        match Option::<String>::deserialize(deserializer)? {
            Some(value) => Ok(Self::Named(value)),
            None => Ok(Self::Null),
        }
    }
}

/// A command supplied either as a shell string or an argv array.
#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(untagged)]
pub enum SiteCommand {
    /// Shell command string (`sh -c <command>`).
    Shell(String),
    /// Explicit argv list.
    Argv(Vec<String>),
}

/// Listener port selector.
#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(untagged)]
pub enum ListenPort {
    /// Fixed TCP port.
    Number(u16),
    /// Symbolic port selector (`auto` or `upstream`).
    Keyword(String),
}

/// Raw listener input from a config file.
#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RawListener {
    /// Protocol (`http` or `https`).
    pub protocol: Option<String>,
    /// Bind address or `auto`.
    pub address: Option<String>,
    /// Port or symbolic selector.
    pub port: Option<ListenPort>,
    /// Explicit resolved bind address.
    pub resolved_address: Option<String>,
    /// Explicit resolved port.
    pub resolved_port: Option<u16>,
}

/// `listen` may be `false` or a listener object.
#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(untagged)]
pub enum ListenInput {
    /// Boolean form (only `false` has meaning).
    Bool(bool),
    /// Object form.
    Object(RawListener),
}

/// Normalized listener target.
#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ListenerTarget {
    /// Protocol (`http` or `https`).
    pub protocol: String,
    /// Bind address or `auto`.
    pub address: String,
    /// Port or symbolic selector.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub port: Option<ListenPort>,
    /// Resolved bind address, when fixed.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub resolved_address: Option<String>,
    /// Resolved port, when fixed.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub resolved_port: Option<u16>,
}

/// One project config site input.
#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ConfigSiteInput {
    /// Optional config-local reference used by `--ref`/`dependsOn`.
    #[serde(rename = "ref")]
    pub ref_name: Option<String>,
    /// Stable service id.
    pub id: Option<String>,
    /// Public hostname.
    pub to: Option<String>,
    /// Project directory.
    pub cwd: Option<String>,
    /// Deprecated alias for `cwd`.
    pub dir: Option<String>,
    /// Dev command.
    pub command: Option<SiteCommand>,
    /// Response contract (`web` or `api`).
    pub service_type: Option<String>,
    /// Extra environment variables.
    pub env: Option<BTreeMap<String, String>>,
    /// Managed backend routes.
    pub routes: Option<Vec<Value>>,
    /// Whether the command registers its own routes.
    pub self_registers: Option<bool>,
    /// Idle timeout in milliseconds.
    pub idle_timeout_ms: Option<u64>,
    /// Fixed upstream port.
    pub upstream_port: Option<u16>,
    /// Per-site cwd cleanup override.
    pub check_cwd_on_idle: Option<bool>,
    /// Dedicated listener instead of hostname routing.
    pub listen: Option<ListenInput>,
    /// Range start for automatic dedicated listeners.
    pub listen_port_start: Option<u16>,
    /// Canonical-cwd identity marker.
    #[serde(default)]
    pub cwd_key: CwdKeyValue,
    /// Dependency selector strings.
    pub depends_on: Option<Vec<String>>,
}

/// Parsed project config.
#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
pub struct ProjectConfig {
    /// Managed sites in config order.
    pub sites: Vec<ConfigSiteInput>,
}

/// Normalized managed service input.
#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct NormalizedServiceInput {
    /// Stable service id.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    /// Normalized public hostname.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub to: Option<String>,
    /// Absolute project directory.
    pub cwd: String,
    /// Canonical-cwd marker.
    #[serde(default, skip_serializing_if = "CwdKeyValue::is_unset")]
    pub cwd_key: CwdKeyValue,
    /// Normalized argv.
    pub command: Vec<String>,
    /// Service type (`web` or `api`).
    pub service_type: String,
    /// Extra environment variables.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub env: Option<BTreeMap<String, String>>,
    /// Idle timeout in milliseconds.
    pub idle_timeout_ms: u64,
    /// Per-site cwd cleanup override.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub check_cwd_on_idle: Option<bool>,
    /// Fixed upstream port.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub upstream_port: Option<u16>,
    /// Managed backend routes.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub routes: Option<Vec<Value>>,
    /// Whether the command registers its own routes.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub self_registers: Option<bool>,
    /// Normalized listener.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub listen: Option<ListenerTarget>,
    /// Range start for automatic dedicated listeners.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub listen_port_start: Option<u16>,
}

/// One normalized config entry with its index, ref and dependency strings.
#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
pub struct NormalizedConfigSite {
    /// Position in the config file.
    pub index: usize,
    /// Optional config-local ref.
    #[serde(rename = "ref", skip_serializing_if = "Option::is_none")]
    pub ref_name: Option<String>,
    /// Raw dependency selectors.
    pub depends_on: Vec<String>,
    /// Normalized service input.
    pub input: NormalizedServiceInput,
}

/// Parse a JSON value as a project config, enforcing the top-level contract.
///
/// # Errors
///
/// Returns an error for non-object configs, unsupported top-level keys,
/// removed legacy keys, or malformed site entries.
pub fn parse_project_config(value: &Value) -> Result<ProjectConfig, ConfigError> {
    let Some(object) = value.as_object() else {
        return Err(ConfigError::Invalid("rpx project config must be an object".to_owned()));
    };
    if object.contains_key("onDemand") {
        return Err(ConfigError::RemovedOnDemand);
    }
    if let Some(key) = object.keys().find(|key| key.as_str() != "sites") {
        return Err(ConfigError::UnsupportedTopLevel(key.clone()));
    }
    let Some(sites_value) = object.get("sites") else {
        return Ok(ProjectConfig { sites: Vec::new() });
    };
    let Some(sites_array) = sites_value.as_array() else {
        return Err(ConfigError::SitesMustBeArray);
    };
    for site in sites_array {
        if let Some(site_object) = site.as_object() {
            if site_object.contains_key("dependsOnSelector") {
                return Err(ConfigError::DependsOnSelectorNotAllowed);
            }
            if let Some(depends_on) = site_object.get("dependsOn")
                && !depends_on.as_array().is_some_and(|values| values.iter().all(Value::is_string))
            {
                return Err(ConfigError::Invalid(
                    "config managed site dependsOn must be an array of dependency strings"
                        .to_owned(),
                ));
            }
        }
    }
    let sites: Vec<ConfigSiteInput> = serde_json::from_value(Value::Array(sites_array.clone()))
        .map_err(|err| ConfigError::Invalid(format!("invalid config site: {err}")))?;
    Ok(ProjectConfig { sites })
}

fn is_valid_id(value: &str) -> bool {
    let bytes = value.as_bytes();
    !bytes.is_empty()
        && bytes.len() <= 128
        && bytes
            .iter()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-'))
}

fn invalid(message: impl Into<String>) -> ConfigError {
    ConfigError::Invalid(message.into())
}

fn normalize_command(command: Option<&SiteCommand>) -> Result<Vec<String>, ConfigError> {
    let normalized = match command {
        Some(SiteCommand::Shell(command)) => {
            vec!["sh".to_owned(), "-c".to_owned(), command.clone()]
        }
        Some(SiteCommand::Argv(argv)) => argv.clone(),
        None => Vec::new(),
    };
    if normalized.first().is_none_or(String::is_empty) {
        return Err(invalid("managed service command requires a non-empty executable"));
    }
    Ok(normalized)
}

fn normalize_service_type(value: Option<&str>) -> Result<String, ConfigError> {
    match value {
        None | Some("web") => Ok("web".to_owned()),
        Some("api") => Ok("api".to_owned()),
        Some(other) => Err(invalid(format!("invalid managed service type: {other}"))),
    }
}

fn normalize_hostname(value: &str) -> Result<String, ConfigError> {
    let trimmed = value.strip_suffix('.').unwrap_or(value);
    let lower = trimmed.to_ascii_lowercase();
    if lower.is_empty() || lower.len() > 253 {
        return Err(invalid(format!("invalid hostname: {}", json_string(value))));
    }
    for label in lower.split('.') {
        let valid = !label.is_empty()
            && label.len() <= 63
            && label.bytes().all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
            && label.as_bytes()[0] != b'-'
            && label.as_bytes()[label.len() - 1] != b'-';
        if !valid {
            return Err(invalid(format!(
                "invalid hostname label: {} (from {})",
                json_string(label),
                json_string(value)
            )));
        }
    }
    Ok(lower)
}

fn json_string(value: &str) -> String {
    serde_json::to_string(value).unwrap_or_else(|_| format!("\"{value}\""))
}

fn normalize_lexical(path: &Path) -> PathBuf {
    let mut result = PathBuf::new();
    for component in path.components() {
        match component {
            Component::Prefix(prefix) => result.push(prefix.as_os_str()),
            Component::RootDir => result.push(component.as_os_str()),
            Component::CurDir => {}
            Component::ParentDir => {
                if !result.pop() && !result.has_root() {
                    result.push("..");
                }
            }
            Component::Normal(part) => result.push(part),
        }
    }
    result
}

fn resolve_cwd(cwd: &str, base: &Path) -> PathBuf {
    let path = Path::new(cwd);
    if path.is_absolute() { normalize_lexical(path) } else { normalize_lexical(&base.join(path)) }
}

fn normalize_listener(
    listen: Option<&ListenInput>,
    identity_free: bool,
) -> Result<Option<ListenerTarget>, ConfigError> {
    let Some(listen) = listen else {
        return Ok(if identity_free {
            Some(ListenerTarget {
                protocol: "https".to_owned(),
                address: "127.0.0.1".to_owned(),
                port: Some(ListenPort::Keyword("auto".to_owned())),
                resolved_address: None,
                resolved_port: None,
            })
        } else {
            None
        });
    };
    let listen = match listen {
        ListenInput::Bool(false) => {
            return Err(invalid(
                "managed services require a hostname or dedicated listener; listen:false is not supported",
            ));
        }
        ListenInput::Bool(true) => {
            return Err(invalid("invalid listener: boolean true is not supported"));
        }
        ListenInput::Object(listen) => listen,
    };
    let protocol = listen.protocol.clone().unwrap_or_else(|| "https".to_owned());
    let default_address = if matches!(&listen.port, Some(ListenPort::Keyword(word)) if word == "upstream")
    {
        "auto"
    } else {
        "127.0.0.1"
    };
    let address = listen.address.clone().unwrap_or_else(|| default_address.to_owned());
    let mut target = ListenerTarget {
        protocol,
        address,
        port: listen.port.clone(),
        resolved_address: listen.resolved_address.clone(),
        resolved_port: listen.resolved_port,
    };
    if let Some(ListenPort::Number(port)) = target.port
        && target.address != "auto"
    {
        target.resolved_address = Some(target.address.clone());
        target.resolved_port = Some(port);
    }
    Ok(Some(target))
}

/// Normalize one config site. `realpath` is injected so `rpx-core` stays pure.
///
/// # Errors
///
/// Returns an error when the site fields violate the managed-site contract or
/// `realpath` fails for a site that declares `cwdKey`.
pub fn normalize_managed_site(
    site: &ConfigSiteInput,
    index: usize,
    cwd_base: &Path,
    realpath: &dyn Fn(&Path) -> Result<PathBuf, String>,
) -> Result<NormalizedConfigSite, ConfigError> {
    if let Some(id) = &site.id
        && !id.is_empty()
        && !is_valid_id(id)
    {
        return Err(invalid(format!("invalid managed site id: {id}")));
    }
    if let Some(cwd_key) = site.cwd_key.named()
        && !is_valid_id(cwd_key)
    {
        return Err(invalid(format!("invalid cwdKey: {cwd_key}")));
    }
    let cwd = site
        .cwd
        .as_deref()
        .or(site.dir.as_deref())
        .ok_or_else(|| invalid("managed config item requires cwd"))?;
    let resolved_cwd = resolve_cwd(cwd, cwd_base);
    let final_cwd = if site.cwd_key.is_set() {
        realpath(&resolved_cwd).map_err(|err| {
            invalid(format!("failed to resolve realpath for {}: {err}", resolved_cwd.display()))
        })?
    } else {
        resolved_cwd
    };
    let raw_to = site.to.as_deref().filter(|value| !value.is_empty());
    let identity_free = raw_to.is_none();
    let listen = normalize_listener(site.listen.as_ref(), identity_free)?;
    let to = match raw_to {
        Some(to) => Some(normalize_hostname(to)?),
        None => None,
    };
    if to.is_some() && listen.is_some() {
        return Err(invalid("managed site definition cannot set both `to` and `listen`"));
    }
    if let Some(ListenerTarget { port: Some(ListenPort::Keyword(word)), .. }) = &listen
        && word == "upstream"
        && site.upstream_port.is_none_or(|port| port == 0)
    {
        return Err(invalid("managed site listen port `upstream` requires `upstreamPort`"));
    }
    if let Some(listen_port_start) = site.listen_port_start {
        if !(1024..=65535).contains(&listen_port_start) {
            return Err(invalid(
                "invalid listen port start: expected an integer from 1024 through 65535",
            ));
        }
        if let Some(ListenInput::Object(listener)) = &site.listen
            && listener
                .port
                .as_ref()
                .is_some_and(|port| !matches!(port, ListenPort::Keyword(word) if word == "auto"))
        {
            return Err(invalid("cannot set both a fixed listener port and listen port start"));
        }
        if to.is_some() {
            return Err(invalid(
                "listen port start requires a dedicated auto listener, not a hostname route",
            ));
        }
    }
    let depends_on = site.depends_on.clone().unwrap_or_default();
    let input = NormalizedServiceInput {
        id: site.id.clone().filter(|id| !id.is_empty()),
        to,
        cwd: final_cwd.to_string_lossy().into_owned(),
        cwd_key: site.cwd_key.clone(),
        command: normalize_command(site.command.as_ref())?,
        service_type: normalize_service_type(site.service_type.as_deref())?,
        env: site.env.clone(),
        idle_timeout_ms: site.idle_timeout_ms.unwrap_or(DEFAULT_IDLE_TIMEOUT_MS),
        check_cwd_on_idle: site.check_cwd_on_idle,
        upstream_port: site.upstream_port,
        routes: site.routes.clone(),
        self_registers: site.self_registers,
        listen,
        listen_port_start: site.listen_port_start,
    };
    Ok(NormalizedConfigSite { index, ref_name: site.ref_name.clone(), depends_on, input })
}

/// Normalize all sites in config order.
///
/// # Errors
///
/// Returns the first site normalization error in config order.
pub fn normalize_project_config(
    config: &ProjectConfig,
    cwd_base: &Path,
    realpath: &dyn Fn(&Path) -> Result<PathBuf, String>,
) -> Result<Vec<NormalizedConfigSite>, ConfigError> {
    config
        .sites
        .iter()
        .enumerate()
        .map(|(index, site)| normalize_managed_site(site, index, cwd_base, realpath))
        .collect()
}

/// Validate duplicate managed site claims (id, hostname, cwd-key, listener).
///
/// # Errors
///
/// Returns an error when two sites claim the same id, hostname, cwd key or listener.
pub fn validate_managed_site_conflicts(sites: &[NormalizedConfigSite]) -> Result<(), ConfigError> {
    let mut claims = BTreeMap::<String, String>::new();
    for site in sites {
        let input = &site.input;
        let owner =
            input.id.clone().or_else(|| input.to.clone()).unwrap_or_else(|| input.cwd.clone());
        let mut site_claims = Vec::new();
        if let Some(id) = &input.id {
            site_claims.push(format!("id:{id}"));
        }
        if let Some(to) = &input.to {
            site_claims.push(format!("domain:{to}"));
        }
        if let Some(claim) = normalize_cwd_key(&input.cwd, input.cwd_key.marker()) {
            site_claims.push(format!("cwd:{claim}"));
        }
        if let Some(listen) = &input.listen {
            let port = listen.resolved_port.or(match &listen.port {
                Some(ListenPort::Number(port)) => Some(*port),
                _ => None,
            });
            if let Some(port) = port {
                let protocol = listen.protocol.as_str();
                let address = listen.resolved_address.as_deref().unwrap_or(listen.address.as_str());
                site_claims.push(format!("listener:{protocol}:{address}:{port}"));
            }
        }
        for claim in site_claims {
            if let Some(previous) = claims.insert(claim.clone(), owner.clone()) {
                return Err(invalid(format!(
                    "duplicate managed site claim {claim}: {previous}, {owner}"
                )));
            }
        }
    }
    Ok(())
}

/// Reproduce the TS `normalizeCwdKey` helper.
///
/// `marker == None` maps to TS `undefined`; `Some(None)` maps to explicit
/// `null`; `Some(Some(value))` maps to a named marker.
#[must_use]
pub fn normalize_cwd_key(cwd: &str, marker: Option<Option<&str>>) -> Option<String> {
    match marker {
        None => None,
        Some(None) => Some(cwd.to_owned()),
        Some(Some(value)) => {
            Some(serde_json::to_string(&(cwd.len(), cwd, value)).unwrap_or_else(|_| {
                format!("[{}, {}, {}]", cwd.len(), json_string(cwd), json_string(value))
            }))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn normalize(value: &Value) -> Vec<NormalizedConfigSite> {
        let config = parse_project_config(value).expect("config parses");
        normalize_project_config(&config, Path::new("/repo"), &|path| Ok(PathBuf::from(path)))
            .expect("config normalizes")
    }

    #[test]
    fn parse_rejects_unsupported_top_level_keys() {
        let error = parse_project_config(&json!({ "onDemand": {} })).expect_err("must reject");
        assert_eq!(
            error.to_string(),
            "rpx project config uses removed onDemand; move onDemand.sites to top-level sites"
        );
        let error =
            parse_project_config(&json!({ "from": "localhost:3000" })).expect_err("must reject");
        assert_eq!(
            error.to_string(),
            "rpx project config only supports top-level sites; unsupported key: from"
        );
        let error = parse_project_config(&json!({ "sites": "bad" })).expect_err("must reject");
        assert_eq!(error.to_string(), "rpx project config sites must be an array");
    }

    #[test]
    fn parse_rejects_depends_on_selector() {
        let error = parse_project_config(&json!({
            "sites": [{ "cwd": "./app", "command": "true", "dependsOnSelector": [] }]
        }))
        .expect_err("must reject");
        assert_eq!(error.to_string(), "config managed site does not accept dependsOnSelector");
        let error = parse_project_config(&json!({
            "sites": [{ "cwd": "./app", "command": "true", "dependsOn": [1] }]
        }))
        .expect_err("must reject");
        assert_eq!(
            error.to_string(),
            "config managed site dependsOn must be an array of dependency strings"
        );
    }

    #[test]
    fn normalizes_command_cwd_hostname_and_dependencies() {
        let sites = normalize(&json!({
            "sites": [
                { "ref": "api", "dir": "./apps/api", "command": "pnpm dev --filter api" },
                { "ref": "web", "cwd": "./apps/web", "command": ["pnpm", "dev"], "to": "Web.Test.", "dependsOn": ["ref:api", "auth=id:shared"] }
            ]
        }));
        assert_eq!(sites.len(), 2);
        assert_eq!(sites[0].input.cwd, "/repo/apps/api");
        assert_eq!(sites[0].input.command, ["sh", "-c", "pnpm dev --filter api"]);
        assert_eq!(sites[0].input.idle_timeout_ms, DEFAULT_IDLE_TIMEOUT_MS);
        assert_eq!(sites[0].input.service_type, "web");
        assert_eq!(sites[1].input.cwd, "/repo/apps/web");
        assert_eq!(sites[1].input.to.as_deref(), Some("web.test"));
        assert_eq!(sites[1].depends_on, ["ref:api", "auth=id:shared"]);
        assert_eq!(sites[1].index, 1);
    }

    #[test]
    fn identity_free_site_gets_default_listener_and_fixed_listener_resolves() {
        let sites = normalize(&json!({
            "sites": [
                { "cwd": "./app", "command": "true" },
                { "cwd": "./app2", "command": "true", "listen": { "protocol": "http", "address": "127.0.0.1", "port": 8080 } }
            ]
        }));
        let default_listen = sites[0].input.listen.as_ref().expect("default listener");
        assert_eq!(default_listen.protocol, "https");
        assert_eq!(default_listen.address, "127.0.0.1");
        assert_eq!(default_listen.port, Some(ListenPort::Keyword("auto".to_owned())));
        let fixed = sites[1].input.listen.as_ref().expect("fixed listener");
        assert_eq!(fixed.resolved_address.as_deref(), Some("127.0.0.1"));
        assert_eq!(fixed.resolved_port, Some(8080));
    }

    #[test]
    fn rejects_to_and_listen_combination_and_bad_ports() {
        let error = normalize_project_config(
            &parse_project_config(&json!({
                "sites": [{ "to": "app.test", "cwd": "./app", "command": "true", "listen": { "port": 8080 } }]
            })).expect("parses"),
            Path::new("/repo"),
            &|path| Ok(path.to_path_buf()),
        )
        .expect_err("must reject");
        assert_eq!(error.to_string(), "managed site definition cannot set both `to` and `listen`");

        let error = normalize_project_config(
            &parse_project_config(&json!({
                "sites": [{ "cwd": "./app", "command": "true", "listen": { "port": 8080 }, "listenPortStart": 9000 }]
            })).expect("parses"),
            Path::new("/repo"),
            &|path| Ok(path.to_path_buf()),
        )
        .expect_err("must reject");
        assert_eq!(
            error.to_string(),
            "cannot set both a fixed listener port and listen port start"
        );
    }

    #[test]
    fn cwd_key_uses_injected_realpath() {
        let config = parse_project_config(&json!({
            "sites": [{ "cwd": "./app", "command": "true", "cwdKey": "dev" }]
        }))
        .expect("parses");
        let sites = normalize_project_config(&config, Path::new("/repo"), &|path| {
            assert_eq!(path, Path::new("/repo/app"));
            Ok(PathBuf::from("/real/app"))
        })
        .expect("normalizes");
        assert_eq!(sites[0].input.cwd, "/real/app");
        assert_eq!(sites[0].input.cwd_key, CwdKeyValue::Named("dev".to_owned()));
    }

    #[test]
    fn validates_duplicate_claims() {
        let sites = normalize(&json!({
            "sites": [
                { "id": "same", "dir": "./a", "command": "true" },
                { "id": "same", "dir": "./b", "command": "true" }
            ]
        }));
        let error = validate_managed_site_conflicts(&sites).expect_err("must detect duplicate");
        assert!(error.to_string().contains("duplicate managed site claim id:same"));
    }

    #[test]
    fn absolute_cwd_stays_under_root() {
        let sites = normalize(&json!({
            "sites": [{ "cwd": "/../../apps/web", "command": "true" }]
        }));
        assert_eq!(sites[0].input.cwd, "/apps/web");
    }

    #[test]
    fn normalize_cwd_key_matches_ts_shapes() {
        assert_eq!(normalize_cwd_key("/cwd", None), None);
        assert_eq!(normalize_cwd_key("/cwd", Some(None)), Some("/cwd".to_owned()));
        assert_eq!(
            normalize_cwd_key("/cwd", Some(Some("dev"))),
            Some("[4,\"/cwd\",\"dev\"]".to_owned())
        );
    }

    #[test]
    fn parse_requires_object_and_site_entries() {
        assert!(parse_project_config(&json!([])).is_err());
        assert!(parse_project_config(&json!({"sites": [1]})).is_err());
        let config = parse_project_config(&json!({"sites": [null]})).expect_err("null site");
        assert!(config.to_string().contains("invalid config site"));
        let config = parse_project_config(&json!({})).expect("default");
        assert_eq!(config.sites.len(), 0);
    }

    #[test]
    fn service_type_defaults_to_web_and_accepts_api() {
        let sites = normalize(&json!({"sites": [
            {"cwd": "./a", "command": "true"},
            {"cwd": "./b", "command": "true", "serviceType": "api"}
        ]}));
        assert_eq!(sites[0].input.service_type, "web");
        assert_eq!(sites[1].input.service_type, "api");
        let error = normalize_project_config(
            &parse_project_config(
                &json!({"sites": [{"cwd": "./a", "command": "true", "serviceType": "worker"}]}),
            )
            .expect("parse"),
            Path::new("/repo"),
            &|p| Ok(p.to_path_buf()),
        )
        .expect_err("bad type");
        assert!(error.to_string().contains("invalid managed service type"));
    }

    #[test]
    fn hostnames_are_lowercased_and_trailing_dot_trimmed() {
        let sites = normalize(
            &json!({"sites": [{"cwd": "./a", "command": "true", "to": "API.Example.Test."}]}),
        );
        assert_eq!(sites[0].input.to.as_deref(), Some("api.example.test"));
        for host in ["bad host", "-bad.test", "bad-.test", "a..test"] {
            let parsed = parse_project_config(
                &json!({"sites": [{"cwd": "./a", "command": "true", "to": host}]}),
            )
            .expect("parse");
            assert!(
                normalize_project_config(&parsed, Path::new("/repo"), &|p| Ok(p.to_path_buf()))
                    .is_err(),
                "host {host} must fail"
            );
        }
    }

    #[test]
    fn commands_normalize_shell_and_argvs() {
        let sites = normalize(&json!({"sites": [
            {"cwd": "./a", "command": "pnpm dev"},
            {"cwd": "./b", "command": ["node", "server.js"]}
        ]}));
        assert_eq!(sites[0].input.command, ["sh", "-c", "pnpm dev"]);
        assert_eq!(sites[1].input.command, ["node", "server.js"]);
        for command in [json!([]), json!(["", "arg"])] {
            let parsed =
                parse_project_config(&json!({"sites": [{"cwd": "./a", "command": command}]}))
                    .expect("parse");
            assert!(
                normalize_project_config(&parsed, Path::new("/repo"), &|p| Ok(p.to_path_buf()))
                    .is_err()
            );
        }
        let parsed = parse_project_config(&json!({"sites": [{"cwd": "./a"}]})).expect("parse");
        assert!(
            normalize_project_config(&parsed, Path::new("/repo"), &|p| Ok(p.to_path_buf()))
                .is_err()
        );
    }

    #[test]
    fn cwd_resolution_supports_dir_alias_and_cwd_key_realpath() {
        let sites = normalize(&json!({"sites": [
            {"dir": "../a/./b", "command": "true"},
            {"cwd": "/abs/./x/../y", "command": "true"}
        ]}));
        assert_eq!(sites[0].input.cwd, "/a/b");
        assert_eq!(sites[1].input.cwd, "/abs/y");
        let parsed = parse_project_config(&json!({"sites": [
            {"cwd": "./a", "command": "true", "cwdKey": null}
        ]}))
        .expect("parse");
        let normalized = normalize_project_config(&parsed, Path::new("/repo"), &|p| {
            Ok(PathBuf::from("/real").join(p.file_name().expect("name")))
        })
        .expect("normalizes");
        assert_eq!(normalized[0].input.cwd, "/real/a");
        assert_eq!(normalized[0].input.cwd_key, CwdKeyValue::Null);
        let parsed = parse_project_config(
            &json!({"sites": [{"cwd": "./a", "command": "true", "cwdKey": "bad key"}]}),
        )
        .expect("parse");
        assert!(
            normalize_project_config(&parsed, Path::new("/repo"), &|p| Ok(p.to_path_buf()))
                .is_err()
        );
        let parsed = parse_project_config(
            &json!({"sites": [{"cwd": "./a", "command": "true", "cwdKey": null}]}),
        )
        .expect("parse");
        let err =
            normalize_project_config(&parsed, Path::new("/repo"), &|_| Err("miss".to_owned()))
                .expect_err("realpath");
        assert!(err.to_string().contains("failed to resolve realpath"));
    }

    #[test]
    fn ids_are_validated() {
        let parsed = parse_project_config(
            &json!({"sites": [{"cwd": "./a", "command": "true", "id": "bad id"}]}),
        )
        .expect("parse");
        assert!(
            normalize_project_config(&parsed, Path::new("/repo"), &|p| Ok(p.to_path_buf()))
                .is_err()
        );
        let sites = normalize(&json!({"sites": [{"cwd": "./a", "command": "true", "id": ""}]}));
        assert_eq!(sites[0].input.id, None);
        let sites =
            normalize(&json!({"sites": [{"cwd": "./a", "command": "true", "id": "web_1.x-y"}]}));
        assert_eq!(sites[0].input.id.as_deref(), Some("web_1.x-y"));
    }

    #[test]
    fn listeners_default_to_loopback_https_auto_when_identity_free() {
        let sites = normalize(&json!({"sites": [{"cwd": "./a", "command": "true"}]}));
        let listen = sites[0].input.listen.as_ref().expect("listener");
        assert_eq!(listen.protocol, "https");
        assert_eq!(listen.address, "127.0.0.1");
        assert_eq!(listen.port, Some(ListenPort::Keyword("auto".to_owned())));
        assert_eq!(sites[0].input.listen_port_start, None);
        let sites = normalize(
            &json!({"sites": [{"cwd": "./a", "command": "true", "listen": {"protocol": "http", "port": 9001}}]}),
        );
        let listen = sites[0].input.listen.as_ref().expect("listener");
        assert_eq!(listen.protocol, "http");
        assert_eq!(listen.address, "127.0.0.1");
        assert_eq!(listen.port, Some(ListenPort::Number(9001)));
        assert_eq!(listen.resolved_address.as_deref(), Some("127.0.0.1"));
        assert_eq!(listen.resolved_port, Some(9001));
    }

    #[test]
    fn listener_rejects_invalid_combinations() {
        for listen in [
            json!(false),
            json!(true),
            json!({"port": "upstream"}),
            json!({"port": "upstream", "address": "auto"}),
        ] {
            let parsed = parse_project_config(
                &json!({"sites": [{"cwd": "./a", "command": "true", "listen": listen}]}),
            )
            .expect("parse");
            assert!(
                normalize_project_config(&parsed, Path::new("/repo"), &|p| Ok(p.to_path_buf()))
                    .is_err()
            );
        }
        let parsed = parse_project_config(&json!({"sites": [{"cwd": "./a", "command": "true", "to": "a.test", "listen": {"port": 9001}}]}))
            .expect("parse");
        let error = normalize_project_config(&parsed, Path::new("/repo"), &|p| Ok(p.to_path_buf()))
            .expect_err("both");
        assert!(error.to_string().contains("cannot set both `to` and `listen`"));
        let sites = normalize(
            &json!({"sites": [{"cwd": "./a", "command": "true", "listen": {"port": "upstream"}, "upstreamPort": 3001}]}),
        );
        let listen = sites[0].input.listen.as_ref().expect("listener");
        assert_eq!(listen.address, "auto");
    }

    #[test]
    fn listen_port_start_requires_auto_dedicated_listener() {
        let sites = normalize(
            &json!({"sites": [{"cwd": "./a", "command": "true", "listenPortStart": 8200}]}),
        );
        assert_eq!(sites[0].input.listen_port_start, Some(8200));
        let sites = normalize(
            &json!({"sites": [{"cwd": "./a", "command": "true", "listen": {"port": "auto"}, "listenPortStart": 1024}]}),
        );
        assert_eq!(sites[0].input.listen_port_start, Some(1024));
        for site in [
            json!({"cwd": "./a", "command": "true", "listenPortStart": 1023}),
            json!({"cwd": "./a", "command": "true", "listenPortStart": 70000}),
            json!({"cwd": "./a", "command": "true", "listenPortStart": 8200, "to": "a.test"}),
            json!({"cwd": "./a", "command": "true", "listenPortStart": 8200, "listen": {"port": 9001}}),
        ] {
            let result = parse_project_config(&json!({"sites": [site]})).and_then(|parsed| {
                normalize_project_config(&parsed, Path::new("/repo"), &|p| Ok(p.to_path_buf()))
            });
            assert!(result.is_err());
        }
    }

    #[test]
    fn service_identity_normalizes_hostnames_and_encodes_cwd_markers() {
        assert_eq!(normalize_hostname("Demo.LOCALHOST.").unwrap(), "demo.localhost");
        assert_eq!(normalize_hostname("my--app.localhost").unwrap(), "my--app.localhost");
        assert_eq!(normalize_hostname("XN--fsqu00a.localhost").unwrap(), "xn--fsqu00a.localhost");
        for invalid in ["-demo.localhost", "demo-.localhost", "demo..localhost"] {
            assert!(
                normalize_hostname(invalid)
                    .unwrap_err()
                    .to_string()
                    .contains("invalid hostname label"),
                "{invalid}"
            );
        }

        assert_eq!(normalize_cwd_key("/workspace/demo", None), None);
        assert_eq!(
            normalize_cwd_key("/workspace/demo", Some(None)).as_deref(),
            Some("/workspace/demo")
        );
        let ambiguous_left = normalize_cwd_key("/workspace::demo", Some(Some("marker"))).unwrap();
        let ambiguous_right = normalize_cwd_key("/workspace", Some(Some("demo::marker"))).unwrap();
        assert_ne!(ambiguous_left, ambiguous_right);
        assert_eq!(ambiguous_left, r#"[16,"/workspace::demo","marker"]"#);
        assert_eq!(ambiguous_right, r#"[10,"/workspace","demo::marker"]"#);
    }

    #[test]
    fn conflict_validation_checks_id_hostname_cwd_key_and_listener() {
        let duplicate_id = normalize(&json!({"sites": [
            {"cwd": "./a", "command": "true", "id": "same"},
            {"cwd": "./b", "command": "true", "id": "same"}
        ]}));
        assert!(validate_managed_site_conflicts(&duplicate_id).is_err());
        let duplicate_host = normalize(&json!({"sites": [
            {"cwd": "./a", "command": "true", "to": "API.test"},
            {"cwd": "./b", "command": "true", "to": "api.test."}
        ]}));
        assert!(validate_managed_site_conflicts(&duplicate_host).is_err());
        let same_cwd_different_key = normalize(&json!({"sites": [
            {"cwd": "./a", "command": "true", "cwdKey": null},
            {"cwd": "./a", "command": "true", "cwdKey": "other"}
        ]}));
        assert!(validate_managed_site_conflicts(&same_cwd_different_key).is_ok());
        let duplicate_key = normalize(&json!({"sites": [
            {"cwd": "./a", "command": "true", "cwdKey": null},
            {"cwd": "./a", "command": "true", "cwdKey": null}
        ]}));
        assert!(validate_managed_site_conflicts(&duplicate_key).is_err());
        let duplicate_listener = normalize(&json!({"sites": [
            {"cwd": "./a", "command": "true", "listen": {"protocol": "http", "address": "127.0.0.1", "port": 9001}},
            {"cwd": "./b", "command": "true", "listen": {"protocol": "http", "address": "127.0.0.1", "port": 9001}}
        ]}));
        assert!(validate_managed_site_conflicts(&duplicate_listener).is_err());
        let different_protocol = normalize(&json!({"sites": [
            {"cwd": "./a", "command": "true", "listen": {"protocol": "http", "port": 9001}},
            {"cwd": "./b", "command": "true", "listen": {"protocol": "https", "port": 9001}}
        ]}));
        assert!(validate_managed_site_conflicts(&different_protocol).is_ok());
    }

    #[test]
    fn defaults_preserve_idle_timeout_override_and_extra_fields() {
        let sites = normalize(&json!({"sites": [
            {"cwd": "./a", "command": "true"},
            {"cwd": "./b", "command": "true", "idleTimeoutMs": 0, "checkCwdOnIdle": false, "env": {"A": "1"}}
        ]}));
        assert_eq!(sites[0].input.idle_timeout_ms, DEFAULT_IDLE_TIMEOUT_MS);
        assert_eq!(sites[1].input.idle_timeout_ms, 0);
        assert_eq!(sites[1].input.check_cwd_on_idle, Some(false));
        assert_eq!(
            sites[1].input.env.as_ref().expect("env").get("A").map(String::as_str),
            Some("1")
        );
    }
}
