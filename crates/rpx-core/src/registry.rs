//! Registry records, identity claims and selection helpers compatible with the
//! legacy `registry.d/<uid>.json` format.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::config::CwdKeyValue;

/// True when `uid` is the 32-character lowercase hex service uid used by registry files.
#[must_use]
pub fn is_service_uid(uid: &str) -> bool {
    uid.len() == 32 && uid.bytes().all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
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

/// Listener configuration persisted on a service record.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub struct ListenerConfig {
    /// Listener protocol (`http` or `https`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub protocol: Option<String>,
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
    pub kind: String,
    /// `persistent` or `ephemeral`.
    pub persistence: String,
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
    /// Upstream address for static routes (e.g. `localhost:3000`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub from: Option<String>,
    /// Trimmed request path prefix.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    /// Path rewrites.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub path_rewrites: Option<Vec<Value>>,
    /// Static clean-urls option.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub clean_urls: Option<bool>,
    /// Static change-origin option.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub change_origin: Option<bool>,
    /// Image transform option.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub imgx: Option<Value>,
    /// Redirect target or route config.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub redirect: Option<Value>,
    /// Scan option.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scan: Option<Value>,
    /// Static root/config.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub r#static: Option<Value>,
    /// Basic auth config.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auth: Option<Value>,
    /// Load balancer config.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub load_balancer: Option<Value>,
    /// Managed command argv.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub command: Option<Vec<String>>,
    /// Service type (`web` or `api`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub service_type: Option<String>,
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
            kind: "managed".to_owned(),
            persistence: "persistent".to_owned(),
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
            service_type: Some("web".to_owned()),
            env: None,
            idle_timeout_ms: None,
            check_cwd_on_idle: None,
            upstream_port: None,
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
        self.kind == "managed" && self.persistence == "persistent"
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

/// Resolve one selector against records.
///
/// # Errors
///
/// Returns a human-readable error when the selector matches zero or multiple records.
pub fn select_record<'a>(
    records: &'a [PersistentServiceRecord],
    selector: &str,
) -> Result<&'a PersistentServiceRecord, String> {
    let selector = selector.trim();
    if selector.is_empty() {
        return Err("service selector is empty".to_owned());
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
        return Err(format!("selector {selector:?} matches multiple services; pass --uid"));
    }
    let prefixed: Vec<&PersistentServiceRecord> =
        records.iter().filter(|record| record_matches_selector(record, selector)).collect();
    match prefixed.len() {
        0 => Err(format!("no service matches selector {selector:?}")),
        1 => Ok(prefixed[0]),
        count => Err(format!("selector {selector:?} is ambiguous ({count} matches)")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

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
        record.service_type = Some("api".to_owned());
        record.cwd_key = CwdKeyValue::Null;
        record.idle_timeout_ms = Some(0);
        record.check_cwd_on_idle = Some(false);
        record.path_rewrites = Some(vec![serde_json::json!({"path": "/api", "stripPrefix": true})]);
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
        record.kind = "static".to_owned();
        assert!(!record.is_persistent_managed());
        record.kind = "managed".to_owned();
        record.persistence = "ephemeral".to_owned();
        assert!(!record.is_persistent_managed());
    }
}
