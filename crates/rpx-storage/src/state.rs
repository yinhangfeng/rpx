//! On-disk state adapters: default directories, atomic writes and optional
//! JSON reads for the legacy `<rpxDir>` layout.

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use rpx_core::state::{RPX_DIR_NAME, SSL_DIR_NAME};

/// State directory errors.
#[derive(Debug, thiserror::Error)]
pub enum StorageError {
    /// Filesystem error.
    #[error("state: {0}")]
    Io(#[from] std::io::Error),
    /// JSON parse or schema error.
    #[error("state: {0}")]
    Json(#[from] serde_json::Error),
    /// Invalid path or schema value.
    #[error("state: {0}")]
    Invalid(String),
}

fn io_error(error: std::io::Error) -> StorageError {
    StorageError::Io(error)
}

/// Resolve the default rpx state dir (`$HOME/.stacks/rpx`).
#[must_use]
pub fn default_rpx_dir() -> PathBuf {
    let home = std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map_or_else(|| PathBuf::from("."), PathBuf::from);
    home.join(RPX_DIR_NAME)
}

/// Resolve the default shared TLS directory (`$HOME/.stacks/ssl`).
#[must_use]
pub fn default_ssl_dir() -> PathBuf {
    let home = std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map_or_else(|| PathBuf::from("."), PathBuf::from);
    home.join(SSL_DIR_NAME)
}

/// Write a file atomically with a pretty JSON payload and trailing newline.
///
/// # Errors
///
/// Returns an error when the directory or file cannot be written.
pub fn write_json_atomic<T: Serialize>(target: &Path, value: &T) -> Result<(), StorageError> {
    let payload = serde_json::to_string_pretty(value).map_err(StorageError::Json)?;
    write_bytes_atomic(target, format!("{payload}\n").as_bytes())
}

/// Write bytes atomically via a sibling temp file + rename.
///
/// # Errors
///
/// Returns an error when the directory or temp file cannot be written.
pub fn write_bytes_atomic(target: &Path, bytes: &[u8]) -> Result<(), StorageError> {
    let parent = target.parent().unwrap_or_else(|| Path::new("."));
    std::fs::create_dir_all(parent).map_err(io_error)?;
    let name = target.file_name().and_then(|name| name.to_str()).unwrap_or("state");
    let mut suffix = [0u8; 8];
    let _ = getrandom::fill(&mut suffix);
    let suffix = u64::from_le_bytes(suffix);
    let tmp = parent.join(format!(".{name}.{}.{suffix:016x}.tmp", std::process::id()));
    std::fs::write(&tmp, bytes).map_err(io_error)?;
    if let Err(error) = std::fs::rename(&tmp, target) {
        let _ = std::fs::remove_file(&tmp);
        return Err(io_error(error));
    }
    #[cfg(unix)]
    if let Some((uid, gid)) = std::env::var("SUDO_UID")
        .ok()
        .and_then(|value| value.trim().parse::<u32>().ok())
        .zip(std::env::var("SUDO_GID").ok().and_then(|value| value.trim().parse::<u32>().ok()))
        .filter(|(uid, gid)| *uid > 0 && *gid > 0)
    {
        let _ = std::os::unix::fs::chown(target, Some(uid), Some(gid));
    }
    Ok(())
}

/// Read an optional JSON file. Missing file returns `Ok(None)`; malformed JSON
/// returns an error so callers can choose compatibility behavior.
///
/// # Errors
///
/// Returns an error on I/O failure or invalid JSON.
pub fn read_json_optional<T: for<'de> Deserialize<'de>>(
    target: &Path,
) -> Result<Option<T>, StorageError> {
    let raw = match std::fs::read_to_string(target) {
        Ok(raw) => raw,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(io_error(error)),
    };
    serde_json::from_str(&raw)
        .map(Some)
        .map_err(|error| StorageError::Invalid(format!("{}: {error}", target.display())))
}

#[cfg(test)]
mod tests {
    use super::*;
    use rpx_core::state::DaemonState;
    use serde_json::{Value, json};

    #[test]
    fn writes_json_atomically_with_newline() {
        let dir = tempfile::tempdir().expect("tempdir");
        let target = dir.path().join("nested/state.json");
        write_json_atomic(&target, &json!({ "version": 1 })).expect("writes");
        let raw = std::fs::read_to_string(&target).expect("reads");
        assert!(raw.ends_with('\n'));
        assert!(raw.contains("\"version\": 1"));
    }

    #[test]
    fn read_json_optional_handles_missing_valid_and_malformed() {
        let dir = tempfile::tempdir().expect("tempdir");
        let missing =
            read_json_optional::<DaemonState>(&dir.path().join("missing.json")).expect("missing");
        assert_eq!(missing, None);
        let path = dir.path().join("state.json");
        write_json_atomic(&path, &json!({"a": 1})).expect("write");
        let present = read_json_optional::<Value>(&path).expect("read").expect("some");
        assert_eq!(present["a"], 1);
        std::fs::write(&path, "{bad").expect("write");
        assert!(read_json_optional::<Value>(&path).is_err());
    }

    #[test]
    fn atomic_writes_fail_for_directory_target_without_leaving_temp_files() {
        let dir = tempfile::tempdir().expect("tempdir");
        let target = dir.path().join("state.json");
        std::fs::create_dir(&target).expect("dir");
        assert!(write_json_atomic(&target, &json!({"a": 1})).is_err());
        let leftovers: Vec<_> = std::fs::read_dir(dir.path())
            .expect("read dir")
            .filter_map(Result::ok)
            .filter(|entry| entry.file_name().to_string_lossy().contains(".tmp"))
            .collect();
        assert!(leftovers.is_empty());
    }
}
