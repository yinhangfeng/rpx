//! File-based control protocol between CLI and daemon (`control.d`).

use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use anyhow::{Context, Result, bail};
use rpx_core::state::{
    ControlAction, ControlRequest, ControlResult, DaemonState, EphemeralDefinition,
    ProcessResourceTarget, control_dir, control_path, daemon_state_path,
};
use serde::Serialize;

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
    action: &'a ControlAction,
    #[serde(skip_serializing_if = "Option::is_none")]
    target: Option<&'a ProcessResourceTarget>,
    #[serde(skip_serializing_if = "Option::is_none")]
    uid: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    generation: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    definition: Option<&'a EphemeralDefinition>,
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
///
/// A missing file is treated as "no daemon" silently; other I/O or JSON
/// failures are logged as warnings rather than masked.
pub(crate) fn read_daemon_state(rpx_dir: &Path) -> Option<DaemonState> {
    let raw = match std::fs::read_to_string(daemon_state_path(rpx_dir)) {
        Ok(raw) => raw,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return None,
        Err(error) => {
            crate::daemon_error!("warning: failed to read daemon state: {error}");
            return None;
        }
    };
    match serde_json::from_str::<DaemonState>(&raw) {
        Ok(state) => Some(state),
        Err(error) => {
            crate::daemon_error!("warning: failed to parse daemon state: {error}");
            None
        }
    }
}

/// Write a control request into `control.d`.
///
/// # Errors
///
/// Returns an error when the file cannot be written.
pub(crate) fn write_control_request(rpx_dir: &Path, request: &ControlRequest) -> Result<()> {
    use std::io::Write;
    let control_dir = control_dir(rpx_dir);
    std::fs::create_dir_all(&control_dir)?;
    let request_path = control_path(rpx_dir, &request.request_id, "request")
        .context("resolve control request path")?;

    // Match the TS baseline `createJsonFile` O_EXCL + hardlink semantics: the
    // request is published atomically and never overwritten, so two concurrent
    // clients cannot truncate each other's in-flight control action.
    let body = serde_json::to_string_pretty(request)?;
    let temp_path =
        control_dir.join(format!("{}.request.tmp-{}", request.request_id, std::process::id()));
    {
        let mut temp = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&temp_path)
            .context("create control request temp file")?;
        temp.write_all(body.as_bytes())?;
        temp.write_all(b"\n")?;
        temp.sync_all()?;
    }
    match std::fs::hard_link(&temp_path, &request_path) {
        Ok(()) => {
            let _ = std::fs::remove_file(&temp_path);
            Ok(())
        }
        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
            let _ = std::fs::remove_file(&temp_path);
            reconcile_existing_request(&request_path, request)
        }
        Err(error) => {
            let _ = std::fs::remove_file(&temp_path);
            Err(error).context("publish control request file")
        }
    }
}

/// Reconcile a pre-existing request slot: an identical request is a replay
/// (accepted), a different definition occupying the same id is a collision.
fn reconcile_existing_request(path: &Path, request: &ControlRequest) -> Result<()> {
    let raw = std::fs::read_to_string(path).context("read existing control request")?;
    let existing: ControlRequest =
        serde_json::from_str(&raw).context("parse existing control request")?;
    let identical = existing.request_id == request.request_id
        && existing.daemon_instance_id == request.daemon_instance_id
        && existing.action == request.action
        && existing.uid == request.uid
        && existing.generation == request.generation;
    if identical {
        Ok(())
    } else {
        bail!("control request {} already exists with a different definition", request.request_id)
    }
}

/// Wait for `control.d/<id>.result.json` matching the request.
///
/// # Errors
///
/// Returns an error on timeout or if the request/result is malformed.
pub(crate) async fn wait_control_result(
    rpx_dir: &Path,
    request: &ControlRequest,
    timeout: Duration,
) -> Result<ControlResult> {
    let result_path = control_path(rpx_dir, &request.request_id, "result")
        .context("resolve control result path")?;
    let deadline = Instant::now() + timeout;
    let expected_fingerprint = request_fingerprint(request)?;
    loop {
        if let Ok(raw) = std::fs::read_to_string(&result_path)
            && let Ok(result) = serde_json::from_str::<ControlResult>(&raw)
            && result.request_id == request.request_id
            && result.daemon_instance_id == request.daemon_instance_id
            && result.action == request.action
            && result.request_fingerprint == expected_fingerprint
        {
            return Ok(result);
        }
        if Instant::now() >= deadline {
            bail!("timed out waiting for daemon result for request {}", request.request_id);
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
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

#[cfg(test)]
mod tests {
    use super::*;
    use rpx_core::state::{ControlError, ControlOutcome, daemon_state_path};
    use rpx_storage::state::write_json_atomic;
    use serde_json::json;
    use std::str::FromStr;
    use tempfile::TempDir;

    fn request(id: &str, action: &str) -> ControlRequest {
        ControlRequest {
            version: 2,
            request_id: id.to_owned(),
            daemon_instance_id: "inst".to_owned(),
            action: ControlAction::from_str(action)
                .unwrap_or_else(|_| ControlAction::Other(action.to_owned())),
            target: None,
            uid: Some("u".to_owned()),
            generation: Some(1),
            definition: None,
            created_at: "created".to_owned(),
        }
    }

    fn result_for(request: &ControlRequest, outcome: &str) -> ControlResult {
        ControlResult {
            version: 2,
            request_id: request.request_id.clone(),
            daemon_instance_id: request.daemon_instance_id.clone(),
            action: request.action.clone(),
            request_fingerprint: request_fingerprint(request).expect("fingerprint"),
            outcome: ControlOutcome::from_str(outcome)
                .unwrap_or_else(|_| ControlOutcome::Other(outcome.to_owned())),
            created_at: "result".to_owned(),
            service: None,
            status: None,
            resource: None,
            error: Some(ControlError { code: "E".to_owned(), message: "bad".to_owned() }),
        }
    }

    #[test]
    fn fingerprint_excludes_created_at_and_changes_with_payload() {
        let base = request("req", "start");
        let mut changed = base.clone();
        changed.created_at = "different".to_owned();
        assert_eq!(
            request_fingerprint(&base).expect("a"),
            request_fingerprint(&changed).expect("b")
        );
        changed.action = ControlAction::Stop;
        assert_ne!(
            request_fingerprint(&base).expect("a"),
            request_fingerprint(&changed).expect("b")
        );
        changed = base.clone();
        changed.uid = Some("other".to_owned());
        assert_ne!(
            request_fingerprint(&base).expect("a"),
            request_fingerprint(&changed).expect("b")
        );
        changed = base.clone();
        changed.target = Some(ProcessResourceTarget {
            kind: Some("daemon".to_owned()),
            uid: None,
            extra: serde_json::Map::new(),
        });
        assert!(
            request_fingerprint(&changed)
                .expect("target")
                .contains("\"target\":{\"kind\":\"daemon\"}")
        );
    }

    #[test]
    fn request_ids_are_32_hex_and_unique() {
        let first = new_request_id();
        let second = new_request_id();
        assert_eq!(first.len(), 32);
        assert!(first.chars().all(|ch| ch.is_ascii_hexdigit()));
        assert_ne!(first, second);
    }

    #[test]
    fn write_list_quarantine_and_cleanup_control_files() {
        let dir = TempDir::new().expect("tempdir");
        let b = request("req_b", "status");
        let a = request("req_a", "status");
        write_control_request(dir.path(), &b).expect("write");
        write_control_request(dir.path(), &a).expect("write");
        std::fs::write(control_dir(dir.path()).join("ignore.txt"), "x").expect("write");
        let pending = pending_request_files(dir.path());
        let names: Vec<String> = pending
            .iter()
            .map(|path| path.file_name().expect("name").to_string_lossy().into_owned())
            .collect();
        assert_eq!(names, ["req_a.request.json", "req_b.request.json"]);

        let malformed = control_dir(dir.path()).join("broken.request.json");
        std::fs::write(&malformed, "{bad").expect("write");
        quarantine_request(&malformed);
        assert!(!malformed.exists());
        assert!(control_dir(dir.path()).join("broken.request.malformed.json").is_file());

        cleanup_control_files(dir.path(), "req_a");
        assert!(!control_dir(dir.path()).join("req_a.request.json").exists());
        assert!(control_dir(dir.path()).join("req_b.request.json").exists());
    }

    #[test]
    fn request_file_is_exclusive_replay_same_and_reject_collision() {
        let dir = TempDir::new().expect("tempdir");
        let req = request("req_exclusive", "start");
        write_control_request(dir.path(), &req).expect("first write");
        // An identical replay over an existing slot is accepted.
        write_control_request(dir.path(), &req).expect("replay");
        // A different definition occupying the same request id is a collision.
        let mut colliding = req.clone();
        colliding.action = ControlAction::Stop;
        let error = write_control_request(dir.path(), &colliding).expect_err("collision");
        assert!(error.to_string().contains("already exists"));
    }

    #[test]
    fn concurrent_distinct_requests_both_publish() {
        let dir = TempDir::new().expect("tempdir");
        let handles: Vec<_> = (0..4)
            .map(|index| {
                let dir_path = dir.path().to_owned();
                std::thread::spawn(move || {
                    let mut req = request("req_concurrent", "start");
                    req.request_id = format!("req-concurrent-{index}");
                    write_control_request(&dir_path, &req).expect("concurrent write");
                })
            })
            .collect();
        for handle in handles {
            handle.join().expect("join");
        }
        let pending = pending_request_files(dir.path());
        assert_eq!(pending.len(), 4);
    }

    #[tokio::test]
    async fn wait_control_result_accepts_matching_result_and_rejects_mismatches() {
        let dir = TempDir::new().expect("tempdir");
        let req = request("req", "start");
        let result_path = control_path(dir.path(), "req", "result").expect("path");
        let expected = result_for(&req, "applied");
        let mut wrong_fp = expected.clone();
        wrong_fp.request_fingerprint = "wrong".to_owned();
        let mut wrong_id = expected.clone();
        wrong_id.request_id = "other".to_owned();
        let mut wrong_instance = expected.clone();
        wrong_instance.daemon_instance_id = "other".to_owned();
        let mut wrong_action = expected.clone();
        wrong_action.action = ControlAction::Stop;
        for wrong in [wrong_fp, wrong_id, wrong_instance, wrong_action] {
            write_json_atomic(&result_path, &wrong).expect("write");
            let error = wait_control_result(dir.path(), &req, Duration::from_millis(30))
                .await
                .expect_err("mismatch");
            assert!(error.to_string().contains("timed out"));
        }
        write_json_atomic(&result_path, &expected).expect("write");
        let got =
            wait_control_result(dir.path(), &req, Duration::from_millis(30)).await.expect("match");
        assert_eq!(got.outcome, ControlOutcome::Applied);
        assert_eq!(got.error.expect("error").code, "E");
    }

    #[test]
    fn read_daemon_state_returns_none_for_missing_or_corrupt_file() {
        let dir = TempDir::new().expect("tempdir");
        assert!(read_daemon_state(dir.path()).is_none());
        std::fs::create_dir_all(dir.path()).expect("mkdir");
        std::fs::write(daemon_state_path(dir.path()), "{bad").expect("write");
        assert!(read_daemon_state(dir.path()).is_none());
        write_json_atomic(
            &daemon_state_path(dir.path()),
            &json!({"instanceId":"i","pid":7,"onDemand":false,"createdAt":"now"}),
        )
        .expect("write");
        let state = read_daemon_state(dir.path()).expect("state");
        assert_eq!(state.pid, 7);
        assert_eq!(state.instance_id, "i");
    }
}
