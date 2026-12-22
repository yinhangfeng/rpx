//! File-based control protocol between CLI and daemon (`control.d`).

use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use anyhow::{Context, Result, bail};
use rpx_core::state::{
    ControlRequest, ControlResult, DaemonState, control_dir, control_path, daemon_state_path,
    write_json_atomic,
};
use serde::Serialize;
use serde_json::Value;

/// Generate a random 32-char hex request id.
#[must_use]
pub(crate) fn new_request_id() -> String {
    rpx_core::registry::generate_service_uid()
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct FingerprintRequest<'a> {
    version: u32,
    request_id: &'a str,
    daemon_instance_id: &'a str,
    action: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    target: Option<&'a Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    uid: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    generation: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    definition: Option<&'a Value>,
}

/// Compute the canonical request fingerprint (JSON without `createdAt`).
///
/// # Errors
///
/// Returns an error when serialization fails.
pub(crate) fn request_fingerprint(request: &ControlRequest) -> Result<String> {
    let payload = FingerprintRequest {
        version: request.version,
        request_id: &request.request_id,
        daemon_instance_id: &request.daemon_instance_id,
        action: &request.action,
        target: request.target.as_ref(),
        uid: request.uid.as_deref(),
        generation: request.generation,
        definition: request.definition.as_ref(),
    };
    serde_json::to_string(&payload).context("serialize control fingerprint")
}

/// Read the daemon state file.
pub(crate) fn read_daemon_state(rpx_dir: &Path) -> Option<DaemonState> {
    std::fs::read_to_string(daemon_state_path(rpx_dir))
        .ok()
        .and_then(|raw| serde_json::from_str(&raw).ok())
}

/// Write a control request into `control.d`.
///
/// # Errors
///
/// Returns an error when the file cannot be written.
pub(crate) fn write_control_request(rpx_dir: &Path, request: &ControlRequest) -> Result<()> {
    let path = control_path(rpx_dir, &request.request_id, "request")
        .map_err(|error| anyhow::anyhow!(error.to_string()))?;
    write_json_atomic(&path, request).map_err(|error| anyhow::anyhow!(error.to_string()))?;
    Ok(())
}

/// Wait for `control.d/<id>.result.json` matching the request.
///
/// # Errors
///
/// Returns an error on timeout or if the request/result is malformed.
pub(crate) fn wait_control_result(
    rpx_dir: &Path,
    request: &ControlRequest,
    timeout: Duration,
) -> Result<ControlResult> {
    let result_path = control_path(rpx_dir, &request.request_id, "result")
        .map_err(|error| anyhow::anyhow!(error.to_string()))?;
    let deadline = Instant::now() + timeout;
    let expected_fingerprint = request_fingerprint(request)?;
    loop {
        if let Ok(raw) = std::fs::read_to_string(&result_path)
            && let Ok(result) = serde_json::from_str::<ControlResult>(&raw)
        {
            if result.request_id == request.request_id
                && result.daemon_instance_id == request.daemon_instance_id
                && result.action == request.action
                && result.request_fingerprint == expected_fingerprint
            {
                return Ok(result);
            }
        }
        if Instant::now() >= deadline {
            bail!("timed out waiting for daemon result for request {}", request.request_id);
        }
        std::thread::sleep(Duration::from_millis(25));
    }
}

/// Clean up request/result/execution files for a request.
pub(crate) fn cleanup_control_files(rpx_dir: &Path, request_id: &str) {
    for suffix in ["request", "result", "execution"] {
        if let Ok(path) = control_path(rpx_dir, request_id, suffix) {
            let _ = std::fs::remove_file(path);
        }
    }
}

/// List pending request JSON files in `control.d`, sorted by name.
#[must_use]
pub(crate) fn pending_request_files(rpx_dir: &Path) -> Vec<PathBuf> {
    let Ok(entries) = std::fs::read_dir(control_dir(rpx_dir)) else {
        return Vec::new();
    };
    let mut files: Vec<PathBuf> = entries
        .filter_map(std::result::Result::ok)
        .map(|entry| entry.path())
        .filter(|path| {
            path.file_name()
                .and_then(|name| name.to_str())
                .is_some_and(|name| name.ends_with(".request.json"))
        })
        .collect();
    files.sort();
    files
}

/// Move a malformed request file aside.
pub(crate) fn quarantine_request(path: &Path) {
    let Some(name) = path.file_name().and_then(|name| name.to_str()) else {
        return;
    };
    let target_name = name.replace(".request.json", ".request.malformed.json");
    let _ = std::fs::rename(path, path.with_file_name(target_name));
}
