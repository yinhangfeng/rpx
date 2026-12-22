//! Registry record identity and validation shared with disk compatibility code.

use serde_json::Value;

use crate::config::CwdKeyValue;

/// True when `uid` is the 32-character lowercase hex service uid used by registry files.
#[must_use]
pub fn is_service_uid(uid: &str) -> bool {
    uid.len() == 32 && uid.bytes().all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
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
