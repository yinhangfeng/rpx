//! Resolution of config sites to stable service identities.

use std::collections::{BTreeMap, BTreeSet};

use serde::{Deserialize, Serialize};
use serde_json::Value;
use thiserror::Error;

use crate::config::{
    CwdKeyValue, ListenPort, NormalizedConfigSite, NormalizedServiceInput, normalize_cwd_key,
};
use crate::registry::RegistryRecordIdentity;

/// Version of the stable `rpx config:resolve --json` envelope.
pub const CONFIG_RESOLVE_SCHEMA_VERSION: u32 = 1;

/// Errors raised while resolving config refs.
#[derive(Debug, Error)]
pub enum ResolveError {
    /// One or more requested refs do not exist.
    #[error("unknown config ref {}; available: {}", refs.iter().map(|r| format!("\"{r}\"")).collect::<Vec<_>>().join(", "), if available.is_empty() { "(none)".to_owned() } else { available.join(", ") })]
    UnknownRef {
        /// Requested refs not found in the config.
        refs: Vec<String>,
        /// Available refs in config order.
        available: Vec<String>,
    },
}

/// Cacheable site definition without commands, env or registry results.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ConfigSiteDefinition {
    /// Position in the config file.
    pub index: usize,
    /// Optional config-local ref.
    #[serde(rename = "ref", skip_serializing_if = "Option::is_none")]
    pub ref_name: Option<String>,
    /// Dependency selector strings.
    pub depends_on: Vec<String>,
    /// Stable id.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    /// Route hostname.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub to: Option<String>,
    /// Absolute project cwd.
    pub cwd: String,
    /// Canonical-cwd marker.
    #[serde(default, skip_serializing_if = "CwdKeyValue::is_unset")]
    pub cwd_key: CwdKeyValue,
    /// Dedicated listener target.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub listen: Option<crate::config::ListenerTarget>,
}

/// One config site resolved to its registry identity.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ResolvedConfigSite {
    /// Position in the config file.
    pub index: usize,
    /// Optional config ref.
    #[serde(rename = "ref")]
    pub ref_name: Option<String>,
    /// Stable id.
    pub id: Option<String>,
    /// Route hostname.
    pub to: Option<String>,
    /// Absolute project cwd.
    pub cwd: String,
    /// Canonical-cwd marker serialized as string or null.
    pub cwd_key: Option<String>,
    /// `persistent` when a stable locator exists, else `ephemeral`.
    pub persistence: String,
    /// Dependency selector strings.
    pub depends_on: Vec<String>,
    /// Matching registry uid, if registered.
    pub uid: Option<String>,
    /// Whether a matching registry record exists.
    pub registered: bool,
}

/// Stable JSON envelope emitted by `rpx config:resolve --json`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ConfigResolveReport {
    /// Envelope schema version.
    pub schema_version: u32,
    /// Absolute config path that was loaded.
    pub config_path: String,
    /// Resolved sites in config order.
    pub sites: Vec<ResolvedConfigSite>,
}

/// Keep locator inputs without commands, env values or registry results.
#[must_use]
pub fn describe_config_sites(sites: &[NormalizedConfigSite]) -> Vec<ConfigSiteDefinition> {
    sites
        .iter()
        .map(|site| ConfigSiteDefinition {
            index: site.index,
            ref_name: site.ref_name.clone(),
            depends_on: site.depends_on.clone(),
            id: site.input.id.clone(),
            to: site.input.to.clone(),
            cwd: site.input.cwd.clone(),
            cwd_key: site.input.cwd_key.clone(),
            listen: site.input.listen.clone(),
        })
        .collect()
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum DefinitionLocator {
    Id(String),
    Hostname(String),
    Listener { protocol: String, address: String, port: u16 },
    CwdKey { cwd: String, marker: Option<String> },
}

fn definition_locator(input: &NormalizedServiceInput) -> Option<DefinitionLocator> {
    if let Some(id) = input.id.as_deref().filter(|id| !id.is_empty()) {
        return Some(DefinitionLocator::Id(id.to_owned()));
    }
    if let Some(to) = input.to.as_deref().filter(|to| !to.is_empty()) {
        return Some(DefinitionLocator::Hostname(to.to_owned()));
    }
    if let Some(listen) = &input.listen
        && let Some(address) = listen.resolved_address.as_deref().filter(|value| !value.is_empty())
        && let Some(port) = listen.resolved_port
    {
        return Some(DefinitionLocator::Listener {
            protocol: listen.protocol.clone(),
            address: address.to_owned(),
            port,
        });
    }
    if input.cwd_key.is_set() && !input.cwd.is_empty() {
        return Some(DefinitionLocator::CwdKey {
            cwd: input.cwd.clone(),
            marker: input.cwd_key.named().map(str::to_owned),
        });
    }
    None
}

fn record_matches(record: &RegistryRecordIdentity, locator: &DefinitionLocator) -> bool {
    match locator {
        DefinitionLocator::Id(id) => record.id.as_deref() == Some(id.as_str()),
        DefinitionLocator::Hostname(host) => record.to.as_deref() == Some(host.as_str()),
        DefinitionLocator::Listener { protocol, address, port } => {
            let Some(Value::Object(listen)) = &record.listen else {
                return false;
            };
            let record_protocol = listen.get("protocol").and_then(Value::as_str).unwrap_or("https");
            let record_address = listen
                .get("resolvedAddress")
                .and_then(Value::as_str)
                .or_else(|| listen.get("address").and_then(Value::as_str));
            let record_port = listen
                .get("resolvedPort")
                .and_then(Value::as_u64)
                .or_else(|| listen.get("port").and_then(Value::as_u64));
            record_protocol == protocol
                && record_address == Some(address.as_str())
                && record_port == Some(u64::from(*port))
        }
        DefinitionLocator::CwdKey { cwd, marker } => {
            if record.cwd.as_deref() != Some(cwd.as_str()) {
                return false;
            }
            // TS compares normalizeCwdKey(record.cwd, record.cwdKey) with the locator marker.
            let record_marker = record.cwd_key.marker();
            let locator_marker = Some(marker.as_deref());
            let record_token = normalize_cwd_key(cwd, record_marker);
            let locator_token = normalize_cwd_key(cwd, locator_marker);
            record_token.is_some() && record_token == locator_token
        }
    }
}

/// Resolve cached site definitions against a registry snapshot.
#[must_use]
pub fn resolve_config_definitions(
    sites: &[ConfigSiteDefinition],
    records: &[RegistryRecordIdentity],
) -> Vec<ResolvedConfigSite> {
    sites
        .iter()
        .map(|site| {
            let locator = definition_locator(&NormalizedServiceInput {
                id: site.id.clone(),
                to: site.to.clone(),
                cwd: site.cwd.clone(),
                cwd_key: site.cwd_key.clone(),
                command: Vec::new(),
                service_type: String::new(),
                env: None,
                idle_timeout_ms: 0,
                check_cwd_on_idle: None,
                upstream_port: None,
                routes: None,
                self_registers: None,
                listen: site.listen.clone(),
                listen_port_start: None,
            });
            let matching = locator
                .as_ref()
                .and_then(|locator| records.iter().find(|record| record_matches(record, locator)));
            let persistent = locator.is_some();
            let cwd_key = site.cwd_key.named().map(str::to_owned);
            ResolvedConfigSite {
                index: site.index,
                ref_name: site.ref_name.clone(),
                id: site.id.clone(),
                to: site.to.clone(),
                cwd: site.cwd.clone(),
                cwd_key,
                persistence: if persistent { "persistent" } else { "ephemeral" }.to_owned(),
                depends_on: site.depends_on.clone(),
                uid: matching.map(|record| record.uid.clone()),
                registered: matching.is_some(),
            }
        })
        .collect()
}

/// Resolve normalized config sites against a registry snapshot.
#[must_use]
pub fn resolve_config_sites(
    sites: &[NormalizedConfigSite],
    records: &[RegistryRecordIdentity],
) -> Vec<ResolvedConfigSite> {
    resolve_config_definitions(&describe_config_sites(sites), records)
}

/// Build the versioned report emitted by `rpx config:resolve --json`.
#[must_use]
pub fn build_config_resolve_report(
    config_path: &str,
    sites: &[NormalizedConfigSite],
    records: &[RegistryRecordIdentity],
) -> ConfigResolveReport {
    ConfigResolveReport {
        schema_version: CONFIG_RESOLVE_SCHEMA_VERSION,
        config_path: config_path.to_owned(),
        sites: resolve_config_sites(sites, records),
    }
}

fn config_ref_of(dependency: &str) -> Option<&str> {
    let value = dependency.rsplit_once('=').map_or(dependency, |(_, value)| value);
    value.strip_prefix("ref:").filter(|value| !value.is_empty())
}

fn visit_site(
    site: &NormalizedConfigSite,
    by_ref: &BTreeMap<&str, &NormalizedConfigSite>,
    selected: &mut BTreeSet<usize>,
) {
    if !selected.insert(site.index) {
        return;
    }
    for dependency in &site.depends_on {
        if let Some(ref_name) = config_ref_of(dependency)
            && let Some(target) = by_ref.get(ref_name)
        {
            visit_site(target, by_ref, selected);
        }
    }
}

/// Select config sites by `ref`, keeping referenced dependencies in config order.
///
/// # Errors
///
/// Returns `ResolveError::UnknownRef` when any requested ref is not defined.
pub fn select_config_sites(
    sites: &[NormalizedConfigSite],
    refs: &[String],
) -> Result<Vec<NormalizedConfigSite>, ResolveError> {
    if refs.is_empty() {
        return Ok(sites.to_vec());
    }
    let mut by_ref = BTreeMap::<&str, &NormalizedConfigSite>::new();
    for site in sites {
        if let Some(ref_name) = site.ref_name.as_deref()
            && !by_ref.contains_key(ref_name)
        {
            by_ref.insert(ref_name, site);
        }
    }
    let unknown: Vec<String> =
        refs.iter().filter(|value| !by_ref.contains_key(value.as_str())).cloned().collect();
    if !unknown.is_empty() {
        let mut available = Vec::new();
        for site in sites {
            if let Some(ref_name) = site.ref_name.as_deref()
                && !available.iter().any(|value: &String| value == ref_name)
            {
                available.push(ref_name.to_owned());
            }
        }
        return Err(ResolveError::UnknownRef { refs: unknown, available });
    }
    let mut selected = BTreeSet::<usize>::new();
    for ref_name in refs {
        if let Some(site) = by_ref.get(ref_name.as_str()) {
            visit_site(site, &by_ref, &mut selected);
        }
    }
    Ok(sites.iter().filter(|site| selected.contains(&site.index)).cloned().collect())
}

/// Simplified dependency selector parse used by `--ref` selection.
#[must_use]
pub fn config_ref_dependency(dependency: &str) -> Option<&str> {
    config_ref_of(dependency)
}

/// Convert a listener keyword port check (used in tests).
#[must_use]
pub fn is_auto_port(port: &ListenPort) -> bool {
    matches!(port, ListenPort::Keyword(word) if word == "auto")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::{NormalizedConfigSite, NormalizedServiceInput};
    use crate::registry::parse_registry_identity;
    use serde_json::json;

    fn site(
        index: usize,
        ref_name: Option<&str>,
        input: NormalizedServiceInput,
    ) -> NormalizedConfigSite {
        NormalizedConfigSite {
            index,
            ref_name: ref_name.map(str::to_owned),
            depends_on: Vec::new(),
            input,
        }
    }

    fn input(cwd: &str, id: Option<&str>, to: Option<&str>) -> NormalizedServiceInput {
        NormalizedServiceInput {
            id: id.map(str::to_owned),
            to: to.map(str::to_owned),
            cwd: cwd.to_owned(),
            cwd_key: CwdKeyValue::Unset,
            command: vec!["true".to_owned()],
            service_type: "web".to_owned(),
            env: None,
            idle_timeout_ms: 900_000,
            check_cwd_on_idle: None,
            upstream_port: None,
            routes: None,
            self_registers: None,
            listen: None,
            listen_port_start: None,
        }
    }

    fn record(value: &Value) -> RegistryRecordIdentity {
        parse_registry_identity(value).expect("valid record")
    }

    #[test]
    fn resolves_unregistered_id_site_as_persistent() {
        let sites = vec![site(0, Some("web"), input("/repo/web", Some("web-id"), None))];
        let resolved = resolve_config_sites(&sites, &[]);
        assert_eq!(resolved[0].persistence, "persistent");
        assert!(!resolved[0].registered);
        assert_eq!(resolved[0].uid, None);
    }

    #[test]
    fn matches_id_hostname_and_cwd_key_precedence() {
        let records = vec![
            record(&json!({ "uid": "a".repeat(32), "id": "web-id", "cwd": "/other" })),
            record(&json!({ "uid": "b".repeat(32), "to": "web.test" })),
            record(&json!({ "uid": "c".repeat(32), "cwd": "/repo/web", "cwdKey": null })),
            record(&json!({ "uid": "d".repeat(32), "cwd": "/repo/web", "cwdKey": "dev" })),
        ];
        let by_id = site(0, Some("web"), input("/repo/web", Some("web-id"), None));
        let by_host = site(1, Some("web"), input("/repo/web", None, Some("web.test")));
        let mut null_key = input("/repo/web", None, None);
        null_key.cwd_key = CwdKeyValue::Null;
        let mut named_key = input("/repo/web", None, None);
        named_key.cwd_key = CwdKeyValue::Named("dev".to_owned());
        let mut missing_key = input("/repo/web", None, None);
        missing_key.cwd_key = CwdKeyValue::Unset;
        let sites = vec![
            by_id,
            by_host,
            site(2, None, null_key),
            site(3, None, named_key),
            site(4, None, missing_key),
        ];
        let resolved = resolve_config_sites(&sites, &records);
        assert_eq!(resolved[0].uid.as_deref(), Some("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"));
        assert_eq!(resolved[1].uid.as_deref(), Some("bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"));
        assert_eq!(resolved[2].uid.as_deref(), Some("cccccccccccccccccccccccccccccccc"));
        assert_eq!(resolved[3].uid.as_deref(), Some("dddddddddddddddddddddddddddddddd"));
        assert!(!resolved[4].registered);
        assert_eq!(resolved[4].persistence, "ephemeral");
    }

    #[test]
    fn report_omits_secret_values_and_keeps_order() {
        let config = crate::config::parse_project_config(&json!({
            "sites": [{ "ref": "web", "cwd": "/repo/app", "command": "true", "env": { "TOKEN": "secret" } }]
        }))
        .expect("parses");
        let normalized =
            crate::config::normalize_project_config(&config, std::path::Path::new("/repo"), &|p| {
                Ok(p.to_path_buf())
            })
            .expect("normalizes");
        let report = build_config_resolve_report("/repo/rpx.config.yaml", &normalized, &[]);
        let text = serde_json::to_string(&report).expect("serializes");
        assert!(!text.contains("secret"));
        assert_eq!(report.schema_version, CONFIG_RESOLVE_SCHEMA_VERSION);
        assert_eq!(report.config_path, "/repo/rpx.config.yaml");
    }

    #[test]
    fn selects_refs_with_transitive_config_dependencies() {
        let config = crate::config::parse_project_config(&json!({
            "sites": [
                { "ref": "db", "cwd": "./db", "command": "true" },
                { "ref": "api", "cwd": "./api", "command": "true", "dependsOn": ["ref:db"] },
                { "ref": "web", "cwd": "./web", "command": "true", "dependsOn": ["ref:api", "id:external"] },
                { "ref": "other", "cwd": "./other", "command": "true" }
            ]
        }))
        .expect("parses");
        let normalized =
            crate::config::normalize_project_config(&config, std::path::Path::new("/repo"), &|p| {
                Ok(p.to_path_buf())
            })
            .expect("normalizes");
        let selected = select_config_sites(&normalized, &["web".to_owned()]).expect("selects");
        assert_eq!(
            selected
                .iter()
                .map(|site| site.ref_name.clone().unwrap_or_default())
                .collect::<Vec<_>>(),
            ["db", "api", "web"]
        );
        let error =
            select_config_sites(&normalized, &["missing".to_owned()]).expect_err("unknown ref");
        assert!(error.to_string().contains("unknown config ref \"missing\""));
        assert!(error.to_string().contains("available: db, api, web, other"));
    }

    #[allow(clippy::needless_pass_by_value)]
    fn normalized(value: Value) -> Vec<NormalizedConfigSite> {
        let parsed = crate::config::parse_project_config(&value).expect("parse config");
        crate::config::normalize_project_config(&parsed, std::path::Path::new("/repo"), &|p| {
            Ok(p.to_path_buf())
        })
        .expect("normalize")
    }

    #[test]
    fn describe_strips_commands_env_and_secrets() {
        let sites = normalized(serde_json::json!({"sites": [{
            "ref": "api",
            "cwd": "./api",
            "command": "API_TOKEN=secret pnpm dev",
            "env": {"SECRET": "top-secret"},
            "to": "api.test"
        }]}));
        let described = describe_config_sites(&sites);
        let text = serde_json::to_string(&described).expect("serialize");
        assert!(!text.contains("pnpm"));
        assert!(!text.contains("secret"));
        assert_eq!(described[0].ref_name.as_deref(), Some("api"));
        assert_eq!(described[0].to.as_deref(), Some("api.test"));
    }

    #[test]
    fn resolves_by_id_before_hostname_and_keeps_identity_free_ephemeral() {
        let sites = normalized(serde_json::json!({"sites": [
            {"id": "api", "to": "api.test", "cwd": "./a", "command": "true"},
            {"cwd": "./free", "command": "true"}
        ]}));
        let records = vec![
            RegistryRecordIdentity {
                uid: "a".repeat(32),
                id: Some("api".to_owned()),
                to: Some("other.test".to_owned()),
                cwd: Some("/repo/a".to_owned()),
                cwd_key: CwdKeyValue::Unset,
                listen: None,
            },
            RegistryRecordIdentity {
                uid: "b".repeat(32),
                id: None,
                to: Some("api.test".to_owned()),
                cwd: None,
                cwd_key: CwdKeyValue::Unset,
                listen: None,
            },
        ];
        let resolved = resolve_config_sites(&sites, &records);
        assert_eq!(resolved[0].uid.as_deref(), Some("a".repeat(32).as_str()));
        assert_eq!(resolved[0].persistence, "persistent");
        assert_eq!(resolved[1].uid, None);
        assert_eq!(resolved[1].persistence, "ephemeral");
        assert!(!resolved[1].registered);
    }

    #[test]
    fn matches_listener_by_protocol_address_and_port() {
        let sites = normalized(serde_json::json!({"sites": [
            {"cwd": "./a", "command": "true", "listen": {"protocol": "http", "address": "127.0.0.1", "port": 9001}},
            {"cwd": "./b", "command": "true", "listen": {"port": 9002}}
        ]}));
        let records = vec![
            RegistryRecordIdentity {
                uid: "c".repeat(32),
                id: None,
                to: None,
                cwd: None,
                cwd_key: CwdKeyValue::Unset,
                listen: Some(
                    serde_json::json!({"protocol": "http", "resolvedAddress": "127.0.0.1", "resolvedPort": 9001}),
                ),
            },
            RegistryRecordIdentity {
                uid: "d".repeat(32),
                id: None,
                to: None,
                cwd: None,
                cwd_key: CwdKeyValue::Unset,
                listen: Some(serde_json::json!({"address": "127.0.0.1", "port": 9002})),
            },
        ];
        let resolved = resolve_config_sites(&sites, &records);
        assert_eq!(resolved[0].uid.as_deref(), Some("c".repeat(32).as_str()));
        assert_eq!(resolved[1].uid.as_deref(), Some("d".repeat(32).as_str()));
    }

    #[test]
    fn matches_cwd_key_only_when_marker_and_cwd_match() {
        let sites = normalized(serde_json::json!({"sites": [
            {"cwd": "./a", "command": "true", "cwdKey": null},
            {"cwd": "./a", "command": "true", "cwdKey": "dev"}
        ]}));
        let record = |uid: &str, marker: CwdKeyValue| RegistryRecordIdentity {
            uid: uid.to_owned(),
            id: None,
            to: None,
            cwd: Some("/repo/a".to_owned()),
            cwd_key: marker,
            listen: None,
        };
        let records = vec![
            record(&"e".repeat(32), CwdKeyValue::Named("dev".to_owned())),
            record(&"f".repeat(32), CwdKeyValue::Null),
        ];
        let resolved = resolve_config_sites(&sites, &records);
        assert_eq!(resolved[0].uid.as_deref(), Some("f".repeat(32).as_str()));
        assert_eq!(resolved[1].uid.as_deref(), Some("e".repeat(32).as_str()));
        let records = vec![record(&"e".repeat(32), CwdKeyValue::Unset)];
        let resolved = resolve_config_sites(&sites, &records);
        assert_eq!(resolved[0].uid, None);
        assert_eq!(resolved[0].persistence, "persistent");
        assert_eq!(resolved[0].cwd_key, None);
        let resolved_named = resolve_config_sites(&sites[1..], &records);
        assert_eq!(resolved_named[0].uid, None);
        assert_eq!(resolved_named[0].cwd_key.as_deref(), Some("dev"));
    }

    #[test]
    fn cached_definitions_resolve_against_new_registry_snapshots() {
        let sites = normalized(
            serde_json::json!({"sites": [{"to": "api.test", "cwd": "./a", "command": "true"}]}),
        );
        let definitions = describe_config_sites(&sites);
        assert!(!resolve_config_definitions(&definitions, &[])[0].registered);
        let records = vec![RegistryRecordIdentity {
            uid: "1".repeat(32),
            id: None,
            to: Some("api.test".to_owned()),
            cwd: None,
            cwd_key: CwdKeyValue::Unset,
            listen: None,
        }];
        let resolved = resolve_config_definitions(&definitions, &records);
        assert_eq!(resolved[0].uid.as_deref(), Some("1".repeat(32).as_str()));
        assert!(resolved[0].registered);
    }

    #[test]
    fn selection_handles_multiple_refs_aliases_cycles_and_missing_refs() {
        let sites = normalized(serde_json::json!({"sites": [
            {"ref": "a", "cwd": "./a", "command": "true", "dependsOn": ["alias=ref:b"]},
            {"ref": "b", "cwd": "./b", "command": "true"},
            {"ref": "c", "cwd": "./c", "command": "true", "dependsOn": ["ref:missing"]},
            {"cwd": "./d", "command": "true"}
        ]}));
        let selected =
            select_config_sites(&sites, &["c".to_owned(), "a".to_owned()]).expect("select");
        let refs: Vec<Option<&str>> =
            selected.iter().map(|site| site.ref_name.as_deref()).collect();
        assert_eq!(refs, [Some("a"), Some("b"), Some("c")]);
        let error =
            select_config_sites(&sites, &["a".to_owned(), "nope".to_owned()]).expect_err("missing");
        assert!(error.to_string().contains("unknown config ref \"nope\""));
        assert_eq!(config_ref_dependency("alias=ref:b"), Some("b"));
        assert_eq!(config_ref_dependency("ref:a"), Some("a"));
        assert_eq!(config_ref_dependency("uid:abc"), None);
        assert_eq!(config_ref_dependency("ref:"), None);

        let cycle = normalized(serde_json::json!({"sites": [
            {"ref": "x", "cwd": "./x", "command": "true", "dependsOn": ["ref:y"]},
            {"ref": "y", "cwd": "./y", "command": "true", "dependsOn": ["ref:x"]}
        ]}));
        assert_eq!(select_config_sites(&cycle, &["x".to_owned()]).expect("cycle").len(), 2);
        assert!(select_config_sites(&cycle, &["z".to_owned()]).is_err());
    }

    #[test]
    fn report_envelope_contains_version_and_path() {
        let sites = normalized(
            serde_json::json!({"sites": [{"ref": "web", "to": "web.test", "cwd": "./web", "command": "true"}]}),
        );
        let report = build_config_resolve_report("/repo/rpx.config.yaml", &sites, &[]);
        assert_eq!(report.schema_version, CONFIG_RESOLVE_SCHEMA_VERSION);
        assert_eq!(report.config_path, "/repo/rpx.config.yaml");
        assert_eq!(report.sites.len(), 1);
        assert_eq!(report.sites[0].ref_name.as_deref(), Some("web"));
        let value = serde_json::to_value(&report).expect("json");
        assert_eq!(value["schemaVersion"], 1);
        assert_eq!(value["sites"][0]["dependsOn"], serde_json::json!([]));
        assert!(is_auto_port(&ListenPort::Keyword("auto".to_owned())));
        assert!(!is_auto_port(&ListenPort::Keyword("upstream".to_owned())));
    }
}
