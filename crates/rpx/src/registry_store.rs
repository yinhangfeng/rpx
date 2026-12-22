//! Read-only registry snapshot loading for config resolution.

use std::path::{Path, PathBuf};

use anyhow::{Context, Result};
use rpx_core::registry::{RegistryRecordIdentity, is_service_uid, parse_registry_identity};
use serde_json::Value;

/// Default state directory: `~/.stacks/rpx`.
#[must_use]
pub(crate) fn default_rpx_dir() -> PathBuf {
    let home = std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map_or_else(|| PathBuf::from("."), PathBuf::from);
    home.join(".stacks").join("rpx")
}

/// Load valid registry record identities from `registry.d`.
///
/// Invalid or mismatched files are ignored, matching the TS registry reader's
/// tolerant snapshot behavior while keeping config resolution read-only.
pub(crate) fn read_registry_identities(registry_dir: &Path) -> Result<Vec<RegistryRecordIdentity>> {
    let entries = match std::fs::read_dir(registry_dir) {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => {
            return Err(error).with_context(|| {
                format!("failed to read registry directory {}", registry_dir.display())
            });
        }
    };
    let mut files = Vec::new();
    for entry in entries {
        let entry =
            entry.with_context(|| format!("failed to read entry in {}", registry_dir.display()))?;
        let file_name = entry.file_name();
        let Some(name) = file_name.to_str() else {
            continue;
        };
        let Some(stem) = name.strip_suffix(".json") else {
            continue;
        };
        if !is_service_uid(stem) {
            continue;
        }
        files.push((stem.to_owned(), entry.path()));
    }
    files.sort_by(|left, right| left.0.cmp(&right.0));

    let mut records = Vec::new();
    for (file_uid, path) in files {
        let Ok(raw) = std::fs::read_to_string(&path) else {
            continue;
        };
        let Ok(value) = serde_json::from_str::<Value>(&raw) else {
            continue;
        };
        let Some(record) = parse_registry_identity(&value) else {
            continue;
        };
        if record.uid != file_uid {
            continue;
        }
        records.push(record);
    }
    Ok(records)
}
