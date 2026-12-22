//! Registry persistence and process helpers.

use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use anyhow::{Context, Result, bail};
use rpx_core::registry::{
    PersistentServiceRecord, RegistryRecordIdentity, is_service_uid, parse_registry_identity,
};
use rpx_core::state::write_json_atomic;
use serde_json::Value;

/// Default state directory: `~/.stacks/rpx` (honors `RPX_DIR`).
#[must_use]
pub(crate) fn default_rpx_dir() -> PathBuf {
    if let Some(dir) = std::env::var_os("RPX_DIR").filter(|value| !value.is_empty()) {
        return PathBuf::from(dir);
    }
    let home = std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map_or_else(|| PathBuf::from("."), PathBuf::from);
    home.join(".stacks").join("rpx")
}

/// Registry dir under an rpx state dir.
#[must_use]
pub(crate) fn registry_dir_for(rpx_dir: &Path) -> PathBuf {
    rpx_dir.join("registry.d")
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

/// Load all valid registry records. Malformed and mismatched files are ignored.
pub(crate) fn read_registry_records(registry_dir: &Path) -> Result<Vec<PersistentServiceRecord>> {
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
        let Ok(record) = serde_json::from_str::<PersistentServiceRecord>(&raw) else {
            continue;
        };
        if record.uid == file_uid {
            records.push(record);
        }
    }
    Ok(records)
}

/// Acquire the disk-compatible registry lock directory, retrying for up to
/// `timeout`.
pub(crate) fn acquire_registry_lock(
    registry_dir: &Path,
    timeout: Duration,
) -> Result<RegistryLock> {
    std::fs::create_dir_all(registry_dir)
        .with_context(|| format!("failed to create {}", registry_dir.display()))?;
    let lock_dir = registry_dir.join(".registry.lock");
    let owner_path = lock_dir.join("owner.pid");
    let deadline = std::time::Instant::now() + timeout;
    loop {
        match std::fs::create_dir(&lock_dir) {
            Ok(()) => {
                let _ = std::fs::write(&owner_path, format!("{}\n", std::process::id()));
                return Ok(RegistryLock { dir: lock_dir });
            }
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
                let owner = std::fs::read_to_string(&owner_path)
                    .ok()
                    .and_then(|raw| raw.trim().parse::<u32>().ok());
                if owner.is_some_and(|pid| !is_pid_alive(pid)) {
                    let _ = std::fs::remove_dir_all(&lock_dir);
                    continue;
                }
                if std::time::Instant::now() >= deadline {
                    bail!("timed out waiting for registry lock {}", lock_dir.display());
                }
                std::thread::sleep(Duration::from_millis(25));
            }
            Err(error) => {
                return Err(error)
                    .with_context(|| format!("failed to acquire {}", lock_dir.display()));
            }
        }
    }
}

/// Held registry lock; removes the lock directory on drop.
pub(crate) struct RegistryLock {
    dir: PathBuf,
}

impl Drop for RegistryLock {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

/// Write a record to `registry.d/<uid>.json`.
pub(crate) fn write_registry_record(
    registry_dir: &Path,
    record: &PersistentServiceRecord,
) -> Result<()> {
    if !is_service_uid(&record.uid) {
        bail!("invalid service uid: {}", record.uid);
    }
    let path = registry_dir.join(format!("{}.json", record.uid));
    write_json_atomic(&path, record).map_err(|error| anyhow::anyhow!(error.to_string()))
}

/// Remove a record from `registry.d`.
pub(crate) fn remove_registry_record(registry_dir: &Path, uid: &str) -> Result<bool> {
    if !is_service_uid(uid) {
        bail!("invalid service uid: {uid}");
    }
    let path = registry_dir.join(format!("{uid}.json"));
    match std::fs::remove_file(&path) {
        Ok(()) => Ok(true),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(error).with_context(|| format!("failed to remove {}", path.display())),
    }
}

/// Whether a process id is alive (`kill(pid, 0)`).
#[must_use]
pub(crate) fn is_pid_alive(pid: u32) -> bool {
    if pid == 0 {
        return false;
    }
    if Path::new(&format!("/proc/{pid}")).exists() {
        return true;
    }
    std::process::Command::new("kill")
        .arg("-0")
        .arg(pid.to_string())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status()
        .is_ok_and(|status| status.success())
}

/// Current UTC timestamp in ISO-8601 millisecond form.
#[must_use]
pub(crate) fn now_iso() -> String {
    match time::OffsetDateTime::now_utc().format(&time::format_description::well_known::Rfc3339) {
        Ok(value) => value,
        Err(_) => {
            let millis = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map_or(0, |duration| duration.as_millis());
            format!("{millis}ms")
        }
    }
}
