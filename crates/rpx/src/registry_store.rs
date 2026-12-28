//! Registry persistence and process helpers.

use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use anyhow::{Context, Result, bail};
use rpx_core::registry::{
    PersistentServiceRecord, RegistryRecordIdentity, is_service_uid, parse_registry_identity,
    validate_persistent_record,
};
use rpx_storage::state::write_json_atomic;
use serde_json::Value;

/// Default state directory: `~/.stacks/rpx` (honors `RPX_DIR`).
#[must_use]
pub(crate) fn default_rpx_dir() -> PathBuf {
    if let Some(dir) = std::env::var_os("RPX_DIR").filter(|value| !value.is_empty()) {
        return PathBuf::from(dir);
    }
    rpx_storage::state::default_rpx_dir()
}

/// Warn about a registry file that was skipped, in the baseline's exact wording.
///
/// The baseline prints this on stderr from every read path, so a caller silently
/// dropping a record would hide a real compatibility break.
fn warn_ignored_registry_file(registry_dir: &Path, name: &str, reason: &str) {
    crate::daemon_error!(
        "[rpx registry] ignoring registry file {}: {reason}",
        registry_dir.join(name).display()
    );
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
        let raw = match std::fs::read_to_string(&path) {
            Ok(raw) => raw,
            Err(error) => {
                warn_ignored_registry_file(
                    registry_dir,
                    &format!("{file_uid}.json"),
                    &error.to_string(),
                );
                continue;
            }
        };
        let Ok(value) = serde_json::from_str::<Value>(&raw) else {
            warn_ignored_registry_file(registry_dir, &format!("{file_uid}.json"), "invalid JSON");
            continue;
        };
        if let Some(rejection) = validate_persistent_record(&value) {
            warn_ignored_registry_file(
                registry_dir,
                &format!("{file_uid}.json"),
                rejection.reason(),
            );
            continue;
        }
        let Some(record) = parse_registry_identity(&value) else {
            warn_ignored_registry_file(
                registry_dir,
                &format!("{file_uid}.json"),
                "record failed validation",
            );
            continue;
        };
        if let Some(payload_uid) = value.get("uid").and_then(Value::as_str)
            && record.uid != file_uid
        {
            warn_ignored_registry_file(
                registry_dir,
                &format!("{file_uid}.json"),
                &format!("filename uid {file_uid} does not match payload uid {payload_uid}"),
            );
            continue;
        }
        records.push(record);
    }
    // The baseline lists records by `id ?? uid` (`sortRecords` in registry.ts),
    // not by file name: the file name is a minted uid, so a directory order
    // would put registrations in an order the baseline never shows.
    records.sort_by(|left, right| {
        left.id.as_deref().unwrap_or(&left.uid).cmp(right.id.as_deref().unwrap_or(&right.uid))
    });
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
        let name = format!("{file_uid}.json");
        let raw = match std::fs::read_to_string(&path) {
            Ok(raw) => raw,
            Err(error) => {
                warn_ignored_registry_file(registry_dir, &name, &error.to_string());
                continue;
            }
        };
        let Ok(value) = serde_json::from_str::<Value>(&raw) else {
            warn_ignored_registry_file(registry_dir, &name, "invalid JSON");
            continue;
        };
        if let Some(rejection) = validate_persistent_record(&value) {
            warn_ignored_registry_file(registry_dir, &name, rejection.reason());
            continue;
        }
        let Ok(record) = serde_json::from_value::<PersistentServiceRecord>(value.clone()) else {
            warn_ignored_registry_file(registry_dir, &name, "record failed validation");
            continue;
        };
        let Some(payload_uid) = value.get("uid").and_then(Value::as_str) else {
            warn_ignored_registry_file(registry_dir, &name, "record failed validation");
            continue;
        };
        if payload_uid != file_uid {
            warn_ignored_registry_file(
                registry_dir,
                &name,
                &format!("filename uid {file_uid} does not match payload uid {payload_uid}"),
            );
            continue;
        }
        records.push(record);
    }
    // The baseline lists records by `id ?? uid` (`sortRecords` in registry.ts),
    // not by file name: the file name is a minted uid, so a directory order
    // would put registrations in an order the baseline never shows.
    records.sort_by(|left, right| {
        left.id.as_deref().unwrap_or(&left.uid).cmp(right.id.as_deref().unwrap_or(&right.uid))
    });
    Ok(records)
}

/// Name of the atomic takeover marker created inside a stale lock directory
/// before it is removed by a contender.
const TAKEOVER_DIR_NAME: &str = ".takeover";

/// Restrict the lock directory to its owner on Unix platforms.
#[cfg(unix)]
fn set_lock_dir_permissions(dir: &Path) {
    use std::os::unix::fs::PermissionsExt;
    let _ = std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700));
}

#[cfg(not(unix))]
fn set_lock_dir_permissions(_dir: &Path) {}

/// Write the owner pid file with owner-only permissions on Unix platforms.
fn write_owner_pid(owner_path: &Path, pid: u32) -> Result<()> {
    use std::io::Write as _;
    let mut file = std::fs::File::create(owner_path)
        .with_context(|| format!("failed to create {}", owner_path.display()))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(owner_path, std::fs::Permissions::from_mode(0o600));
    }
    file.write_all(format!("{pid}\n").as_bytes())
        .with_context(|| format!("failed to write {}", owner_path.display()))?;
    Ok(())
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
    let takeover_path = lock_dir.join(TAKEOVER_DIR_NAME);
    let deadline = std::time::Instant::now() + timeout;
    loop {
        match std::fs::create_dir(&lock_dir) {
            Ok(()) => {
                set_lock_dir_permissions(&lock_dir);
                let pid = std::process::id();
                write_owner_pid(&owner_path, pid)?;
                return Ok(RegistryLock { dir: lock_dir, owner_pid: pid });
            }
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
                let owner = std::fs::read_to_string(&owner_path)
                    .ok()
                    .and_then(|raw| raw.trim().parse::<u32>().ok());
                let stale = owner.is_none_or(|pid| !is_pid_alive(pid));
                if stale {
                    // A contender may only remove a stale lock after atomically
                    // claiming it via a unique takeover marker, so two contenders
                    // cannot both delete the lock and then recreate it.
                    match std::fs::create_dir(&takeover_path) {
                        Ok(()) => {
                            let still_stale = std::fs::read_to_string(&owner_path)
                                .ok()
                                .and_then(|raw| raw.trim().parse::<u32>().ok())
                                .is_none_or(|pid| !is_pid_alive(pid));
                            if still_stale {
                                let _ = std::fs::remove_dir_all(&lock_dir);
                            } else {
                                let _ = std::fs::remove_dir_all(&takeover_path);
                            }
                            continue;
                        }
                        Err(takeover_err)
                            if takeover_err.kind() == std::io::ErrorKind::AlreadyExists =>
                        {
                            std::thread::sleep(Duration::from_millis(10));
                            continue;
                        }
                        Err(takeover_err)
                            if takeover_err.kind() == std::io::ErrorKind::NotFound =>
                        {
                            continue;
                        }
                        Err(takeover_err) => {
                            return Err(takeover_err).with_context(|| {
                                format!(
                                    "failed to claim takeover marker {}",
                                    takeover_path.display()
                                )
                            });
                        }
                    }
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

/// Held registry lock; removes the lock directory on drop, but only when the
/// owner pid still matches this process.
#[derive(Debug)]
pub(crate) struct RegistryLock {
    dir: PathBuf,
    owner_pid: u32,
}

impl Drop for RegistryLock {
    fn drop(&mut self) {
        let owner_path = self.dir.join("owner.pid");
        let still_owner = std::fs::read_to_string(&owner_path)
            .ok()
            .and_then(|raw| raw.trim().parse::<u32>().ok())
            .is_some_and(|pid| pid == self.owner_pid);
        if still_owner {
            let _ = std::fs::remove_dir_all(&self.dir);
        }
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
    write_json_atomic(&path, record)?;
    Ok(())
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

/// Persistence seam for registry records.
///
/// Production code uses `FsRegistryStore`; tests and future backends can
/// substitute an in-memory implementation without touching runtime logic.
pub(crate) trait RegistryStore: Send + Sync {
    /// Read all valid records.
    ///
    /// # Errors
    ///
    /// Returns an error when the backing directory cannot be read.
    fn read_records(&self) -> Result<Vec<PersistentServiceRecord>>;
    /// Write or replace one record.
    ///
    /// # Errors
    ///
    /// Returns an error when validation or persistence fails.
    fn write_record(&self, record: &PersistentServiceRecord) -> Result<()>;
    /// Remove one record by uid, returning whether it existed.
    ///
    /// # Errors
    ///
    /// Returns an error when validation or removal fails.
    fn remove_record(&self, uid: &str) -> Result<bool>;
}

/// Filesystem-backed registry store rooted at `registry.d`.
#[derive(Debug, Clone)]
pub(crate) struct FsRegistryStore {
    registry_dir: PathBuf,
}

impl FsRegistryStore {
    /// Create a store for `registry_dir`.
    #[must_use]
    pub(crate) fn new(registry_dir: PathBuf) -> Self {
        Self { registry_dir }
    }
}

impl RegistryStore for FsRegistryStore {
    fn read_records(&self) -> Result<Vec<PersistentServiceRecord>> {
        read_registry_records(&self.registry_dir)
    }

    fn write_record(&self, record: &PersistentServiceRecord) -> Result<()> {
        write_registry_record(&self.registry_dir, record)
    }

    fn remove_record(&self, uid: &str) -> Result<bool> {
        remove_registry_record(&self.registry_dir, uid)
    }
}

/// Whether a process id is alive (`kill(pid, 0)`).
#[must_use]
pub(crate) fn is_pid_alive(pid: u32) -> bool {
    if pid == 0 {
        return false;
    }
    if let Ok(stat) = std::fs::read_to_string(format!("/proc/{pid}/stat")) {
        // A zombie still owns `/proc/<pid>` but can never run again. Treating
        // it as alive made `daemon:stop` wait out its timeout and SIGKILL an
        // already-exited process, printing `(SIGKILL)` where the baseline
        // printed a plain `stopped`.
        let state = stat.rsplit_once(')').and_then(|(_, rest)| rest.split_whitespace().next());
        return state != Some("Z");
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
/// `new Date().toISOString()` shape: UTC, millisecond precision, `Z` suffix.
///
/// RFC 3339 renders whatever sub-second digits the clock carries, so a record
/// written here would say `.620444744Z` where the baseline says `.620Z`. These
/// strings are compared as text in the registry, echoed by `/status.json` and
/// printed by the panel, so the precision is part of the contract.
pub(crate) fn now_iso() -> String {
    static FORMAT: std::sync::LazyLock<Vec<time::format_description::BorrowedFormatItem<'static>>> =
        std::sync::LazyLock::new(|| {
            time::format_description::parse_borrowed::<2>(
                "[year]-[month]-[day]T[hour]:[minute]:[second].[subsecond digits:3]Z",
            )
            .unwrap_or_default()
        });
    time::OffsetDateTime::now_utc().format(&FORMAT).unwrap_or_else(|_| {
        let millis =
            SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |duration| duration.as_millis());
        format!("{millis}ms")
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use rpx_core::config::CwdKeyValue;
    use serde_json::json;
    use tempfile::TempDir;

    fn record(uid: &str, to: &str) -> PersistentServiceRecord {
        let mut record = PersistentServiceRecord::new_managed(
            uid.to_owned(),
            "/tmp".to_owned(),
            vec!["true".to_owned()],
            "now".to_owned(),
        );
        record.to = Some(to.to_owned());
        record
    }

    #[test]
    fn directory_helpers_match_layout() {
        assert_eq!(registry_dir_for(Path::new("/state")), Path::new("/state/registry.d"));
        assert!(
            default_rpx_dir().ends_with(".stacks/rpx") || std::env::var_os("RPX_DIR").is_some()
        );
    }

    #[test]
    fn identity_reader_ignores_malformed_invalid_and_mismatched_files() {
        let dir = TempDir::new().expect("tempdir");
        assert_eq!(
            read_registry_identities(&dir.path().join("missing")).expect("missing").len(),
            0
        );
        let registry = dir.path().join("registry.d");
        std::fs::create_dir(&registry).expect("mkdir");
        let valid_a = "a".repeat(32);
        let valid_b = "b".repeat(32);
        // Only records that pass the baseline validator are readable, so the
        // fixtures carry the full minimal shape (`kind`, `persistence`,
        // `createdAt`, `generation`, upstream and route target).
        std::fs::write(
            registry.join(format!("{valid_b}.json")),
            json!({
                "uid": valid_b,
                "kind": "static",
                "persistence": "persistent",
                "from": "127.0.0.1:4000",
                "to": "b.test",
                "cwdKey": "dev",
                "generation": 2,
                "createdAt": "2026-01-01T00:00:00.000Z"
            })
            .to_string(),
        )
        .expect("write");
        std::fs::write(
            registry.join(format!("{valid_a}.json")),
            json!({
                "uid": valid_a,
                "kind": "static",
                "persistence": "persistent",
                "from": "127.0.0.1:4000",
                "listen": {"protocol": "http", "port": 4001},
                "cwdKey": null,
                "generation": 1,
                "createdAt": "2026-01-01T00:00:00.000Z"
            })
            .to_string(),
        )
        .expect("write");
        std::fs::write(registry.join(format!("{}.json", "c".repeat(32))), "{bad").expect("write");
        std::fs::write(registry.join("not-a-uid.json"), "{}").expect("write");
        std::fs::write(registry.join("readme.txt"), "ignored").expect("write");
        std::fs::write(
            registry.join(format!("{valid_a}.json.tmp")),
            json!({"uid": valid_a}).to_string(),
        )
        .expect("write");
        // mismatched filename/uid: the payload itself is a valid record, so the
        // reason is the uid mismatch rather than a validation failure.
        std::fs::write(
            registry.join(format!("{}.json", "d".repeat(32))),
            json!({
                "uid": "e".repeat(32),
                "kind": "static",
                "persistence": "persistent",
                "from": "127.0.0.1:4000",
                "to": "d.test",
                "generation": 1,
                "createdAt": "2026-01-01T00:00:00.000Z"
            })
            .to_string(),
        )
        .expect("write");
        let identities = read_registry_identities(&registry).expect("read");
        assert_eq!(identities.len(), 2);
        assert_eq!(identities[0].uid, valid_a);
        assert_eq!(identities[0].cwd_key, CwdKeyValue::Null);
        assert_eq!(identities[0].listen, Some(json!({"protocol": "http", "port": 4001})));
        assert_eq!(identities[1].uid, valid_b);
        assert_eq!(identities[1].cwd_key, CwdKeyValue::Named("dev".to_owned()));
    }

    #[test]
    fn record_reader_parses_full_records_and_skips_bad_ones() {
        let dir = TempDir::new().expect("tempdir");
        let registry = dir.path().join("registry.d");
        assert_eq!(read_registry_records(&registry).expect("missing").len(), 0);
        std::fs::create_dir(&registry).expect("mkdir");
        let uid = "1".repeat(32);
        write_registry_record(&registry, &record(&uid, "one.test")).expect("write");
        std::fs::write(registry.join(format!("{}.json", "2".repeat(32))), "{bad").expect("write");
        let mut wrong = record(&"3".repeat(32), "three.test");
        wrong.uid = "4".repeat(32);
        std::fs::write(
            registry.join(format!("{}.json", "3".repeat(32))),
            serde_json::to_string(&wrong).expect("json"),
        )
        .expect("write");
        let records = read_registry_records(&registry).expect("read");
        assert_eq!(records.len(), 1);
        assert_eq!(records[0].uid, uid);
        assert_eq!(records[0].to.as_deref(), Some("one.test"));
    }

    #[test]
    fn record_reader_applies_baseline_validation_and_keeps_unknown_fields() {
        let dir = TempDir::new().expect("tempdir");
        let registry = dir.path().join("registry.d");
        std::fs::create_dir_all(&registry).expect("mkdir");
        // A record with unknown keys must survive the read/round-trip untouched.
        let uid = "5".repeat(32);
        std::fs::write(
            registry.join(format!("{uid}.json")),
            json!({
                "uid": uid,
                "kind": "static",
                "persistence": "persistent",
                "from": "127.0.0.1:4000",
                "to": "app.test",
                "createdAt": "2026-12-22T00:00:00.000Z",
                "generation": 1,
                "futureField": { "flag": true }
            })
            .to_string(),
        )
        .expect("write");
        // `source` is not a persisted field: the baseline validator rejects the
        // whole record, so it must be ignored rather than half-read.
        std::fs::write(
            registry.join(format!("{}.json", "6".repeat(32))),
            json!({
                "uid": "6".repeat(32),
                "kind": "static",
                "persistence": "persistent",
                "source": "registry",
                "from": "127.0.0.1:4000",
                "to": "ghost.test",
                "createdAt": "2026-12-22T00:00:00.000Z",
                "generation": 1
            })
            .to_string(),
        )
        .expect("write");
        let records = read_registry_records(&registry).expect("read");
        assert_eq!(records.len(), 1);
        assert_eq!(records[0].uid, uid);
        assert!(records[0].extra.contains_key("futureField"));
        let identities = read_registry_identities(&registry).expect("identities");
        assert_eq!(identities.len(), 1);
        assert_eq!(identities[0].uid, uid);
    }

    #[test]
    fn write_and_remove_validate_uid_and_report_presence() {
        let dir = TempDir::new().expect("tempdir");
        let registry = dir.path().join("registry.d");
        assert!(write_registry_record(&registry, &record("bad", "x.test")).is_err());
        let uid = "f".repeat(32);
        write_registry_record(&registry, &record(&uid, "x.test")).expect("write");
        assert!(registry.join(format!("{uid}.json")).is_file());
        assert!(remove_registry_record(&registry, &uid).expect("remove"));
        assert!(!remove_registry_record(&registry, &uid).expect("second"));
        assert!(remove_registry_record(&registry, "bad").is_err());
    }

    #[test]
    fn registry_lock_drops_stale_owner_and_times_out_on_live_owner() {
        let dir = TempDir::new().expect("tempdir");
        let registry = dir.path().join("registry.d");
        let lock_dir = registry.join(".registry.lock");
        std::fs::create_dir_all(&lock_dir).expect("mkdir");
        std::fs::write(lock_dir.join("owner.pid"), "999999999\n").expect("owner");
        let lock =
            acquire_registry_lock(&registry, Duration::from_millis(100)).expect("stale lock");
        assert!(lock_dir.is_dir());
        std::fs::write(lock_dir.join("owner.pid"), format!("{}\n", std::process::id()))
            .expect("owner");
        // Our own lock is already held; a second waiter sees a live owner and times out.
        let error =
            acquire_registry_lock(&registry, Duration::from_millis(60)).expect_err("timeout");
        assert!(error.to_string().contains("timed out waiting for registry lock"));
        drop(lock);
        assert!(!lock_dir.exists());
    }

    #[test]
    fn pid_and_timestamp_helpers() {
        assert!(!is_pid_alive(0));
        assert!(is_pid_alive(std::process::id()));
        assert!(!is_pid_alive(999_999_999));
        let now = now_iso();
        assert!(now.contains('T'));
        assert!(now.len() >= 20);
    }
}
