//! Linux user-level systemd unit status for the rpx daemon.
//!
//! The daemon can be managed as a `systemd --user` unit, so `daemon:status`
//! reports what systemd thinks of it next to the pid file. The shape mirrors the
//! baseline's `LinuxUserDaemonStatus`: a missing unit is not an error, while a
//! systemctl that cannot talk to the user bus reports the diagnostic verbatim so
//! the operator sees why the state is unknown.

use std::process::Command;

use serde::Serialize;

/// Unit name the installer writes into `~/.config/systemd/user`.
pub(crate) const UNIT_NAME: &str = "rpx-daemon.service";

const SHOW_PROPERTIES: [&str; 4] = [
    "--property=LoadState",
    "--property=UnitFileState",
    "--property=ActiveState",
    "--property=MainPID",
];

/// `systemctl --user show` reduced to the fields the CLI reports.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct UserDaemonServiceStatus {
    /// Unit name.
    pub(crate) name: &'static str,
    /// Whether systemd loaded the unit.
    pub(crate) installed: bool,
    /// `UnitFileState=enabled|disabled`, or unknown.
    pub(crate) enabled: Option<bool>,
    /// `ActiveState` as reported by systemd.
    pub(crate) active_state: Option<String>,
    /// `MainPID` when systemd reports one.
    pub(crate) main_pid: Option<u32>,
    /// Diagnostic when systemctl could not answer.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) error: Option<String>,
}

impl UserDaemonServiceStatus {
    pub(crate) fn unknown() -> Self {
        Self {
            name: UNIT_NAME,
            installed: false,
            enabled: None,
            active_state: None,
            main_pid: None,
            error: None,
        }
    }
}

/// Read the unit status, degrading to "unknown" off Linux or without systemctl.
pub(crate) fn read_user_daemon_status() -> UserDaemonServiceStatus {
    if !cfg!(target_os = "linux") {
        return UserDaemonServiceStatus::unknown();
    }
    let output = Command::new("systemctl")
        .args(["--user", "show", UNIT_NAME])
        .args(SHOW_PROPERTIES)
        .output();
    let output = match output {
        Ok(output) => output,
        Err(error) => {
            return UserDaemonServiceStatus {
                error: Some(format!("failed to launch systemctl --user: {error}")),
                ..UserDaemonServiceStatus::unknown()
            };
        }
    };
    let stdout = String::from_utf8_lossy(&output.stdout).into_owned();
    let stderr = String::from_utf8_lossy(&output.stderr).into_owned();
    if !output.status.success() {
        let code = output.status.code().unwrap_or(-1);
        // A machine without the unit installed answers "not found"; that is a
        // normal state, not a systemd failure.
        if is_missing_unit(&stdout, &stderr) {
            return UserDaemonServiceStatus::unknown();
        }
        let diagnostic = if stderr.trim().is_empty() {
            if stdout.trim().is_empty() {
                "no diagnostic output".to_owned()
            } else {
                stdout.trim().to_owned()
            }
        } else {
            stderr.trim().to_owned()
        };
        return UserDaemonServiceStatus {
            error: Some(format!("systemctl show failed (exit {code}): {diagnostic}")),
            ..UserDaemonServiceStatus::unknown()
        };
    }
    parse_status(&stdout)
}

fn is_missing_unit(stdout: &str, stderr: &str) -> bool {
    let haystack = format!("{stdout}\n{stderr}").to_lowercase();
    haystack.contains("not found")
        || haystack.contains("not-found")
        || haystack.contains("not loaded")
        || haystack.contains("could not be found")
}

fn parse_status(output: &str) -> UserDaemonServiceStatus {
    let mut status = UserDaemonServiceStatus::unknown();
    for line in output.lines() {
        let Some((key, value)) = line.split_once('=') else {
            continue;
        };
        match key {
            "LoadState" => status.installed = value == "loaded",
            "UnitFileState" => {
                status.enabled = match value {
                    "enabled" => Some(true),
                    "disabled" => Some(false),
                    _ => None,
                };
            }
            "ActiveState" => {
                status.active_state = (!value.is_empty()).then(|| value.to_owned());
            }
            "MainPID" => {
                status.main_pid = value.parse::<u32>().ok().filter(|pid| *pid > 0);
            }
            _ => {}
        }
    }
    status
}

/// A unit is managed by systemd when it is active with the pid we know.
pub(crate) fn is_managed(status: &UserDaemonServiceStatus, pid: u32) -> bool {
    status.active_state.as_deref() == Some("active") && status.main_pid == Some(pid)
}

fn run_systemctl(args: &[&str]) -> std::io::Result<std::process::Output> {
    Command::new("systemctl").arg("--user").args(args).output()
}

fn checked_systemctl(args: &[&str]) -> Result<(), String> {
    let output = run_systemctl(args)
        .map_err(|error| format!("failed to launch systemctl --user: {error}"))?;
    if output.status.success() {
        return Ok(());
    }
    let stdout = String::from_utf8_lossy(&output.stdout);
    let stderr = String::from_utf8_lossy(&output.stderr);
    let diagnostic = if stderr.trim().is_empty() {
        if stdout.trim().is_empty() {
            "no diagnostic output".to_owned()
        } else {
            stdout.trim().to_owned()
        }
    } else {
        stderr.trim().to_owned()
    };
    Err(format!(
        "systemctl --user {} failed (exit {}): {diagnostic}",
        args.join(" "),
        output.status.code().unwrap_or(-1)
    ))
}

fn resolve_installed_rpx() -> Result<String, String> {
    let candidate = which::which("rpx").map_err(|error| {
        format!(
            "cannot resolve installed rpx from PATH; install @vuact/rpx before starting the Linux user service: {error}"
        )
    })?;
    let resolved = candidate
        .canonicalize()
        .map_err(|error| format!("resolve {}: {error}", candidate.display()))?;
    let resolved = resolved.to_string_lossy().into_owned();
    if resolved.contains("/oneteam_workspaces/") || resolved.contains("/workdir/") {
        return Err(format!(
            "refusing to install a user service from task/worktree launcher: {resolved}"
        ));
    }
    Ok(resolved)
}

fn unit_path() -> Result<std::path::PathBuf, String> {
    let home = std::env::var_os("HOME").ok_or_else(|| "HOME is not set".to_owned())?;
    Ok(std::path::PathBuf::from(home).join(".config/systemd/user").join(UNIT_NAME))
}

/// Restart the installed user unit in place, preserving its enablement.
pub(crate) fn restart_user_daemon() -> Result<UserDaemonServiceStatus, String> {
    checked_systemctl(&["restart", UNIT_NAME])?;
    Ok(read_user_daemon_status())
}

/// Rewrite the unit from the current CLI, reload systemd, and restart it so an
/// active daemon picks up the new unit file instead of escaping unit control.
pub(crate) fn ensure_and_restart_user_daemon() -> Result<UserDaemonServiceStatus, String> {
    ensure_user_daemon()?;
    restart_user_daemon()
}

/// Write the unit (0600 temp → rename → 0644) and enable/start it.
pub(crate) fn ensure_user_daemon() -> Result<UserDaemonServiceStatus, String> {
    let path = unit_path()?;
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|error| format!("create {}: {error}", parent.display()))?;
    }
    let executable = resolve_installed_rpx()?;
    let unit = rpx_core::resolver::render_linux_user_daemon_unit(
        &executable,
        std::env::var("PATH").ok().as_deref(),
    )
    .map_err(|error| error.to_string())?;
    let temporary = path.with_file_name(format!("{UNIT_NAME}.{}.tmp", std::process::id()));
    std::fs::write(&temporary, unit)
        .map_err(|error| format!("write {}: {error}", temporary.display()))?;
    std::fs::set_permissions(&temporary, std::os::unix::fs::PermissionsExt::from_mode(0o644))
        .map_err(|error| format!("chmod {}: {error}", temporary.display()))?;
    std::fs::rename(&temporary, &path)
        .map_err(|error| format!("rename {}: {error}", path.display()))?;
    let _ = std::fs::remove_file(&temporary);
    checked_systemctl(&["daemon-reload"])?;
    checked_systemctl(&["enable", "--now", UNIT_NAME])?;
    let status = read_user_daemon_status();
    if let Some(error) = status.error {
        return Err(error);
    }
    if !status.installed {
        return Err(format!("systemctl did not load {UNIT_NAME} after it was started"));
    }
    Ok(status)
}

pub(crate) fn stop_user_daemon() -> Result<(), String> {
    checked_systemctl(&["stop", UNIT_NAME])
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_loaded_active_unit() {
        let status = parse_status(
            "LoadState=loaded\nUnitFileState=enabled\nActiveState=active\nMainPID=4242\n",
        );
        assert!(status.installed);
        assert_eq!(status.enabled, Some(true));
        assert_eq!(status.active_state.as_deref(), Some("active"));
        assert_eq!(status.main_pid, Some(4242));
        assert!(status.error.is_none());
    }

    #[test]
    fn managed_status_requires_active_unit_and_matching_pid() {
        let mut status = parse_status(
            "LoadState=loaded\nUnitFileState=enabled\nActiveState=active\nMainPID=4242\n",
        );
        assert!(is_managed(&status, 4242));
        assert!(!is_managed(&status, 4243));
        status.active_state = Some("inactive".to_owned());
        assert!(!is_managed(&status, 4242));
    }

    #[test]
    fn parses_documented_states_and_unknown_unit_file_state() {
        let status =
            parse_status("LoadState=not-found\nUnitFileState=static\nActiveState=\nMainPID=0\n");
        assert!(!status.installed);
        assert_eq!(status.enabled, None);
        assert_eq!(status.active_state, None);
        assert_eq!(status.main_pid, None);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn status_is_unknown_off_linux_without_invoking_systemctl() {
        let status = read_user_daemon_status();
        assert!(!status.installed);
        assert_eq!(status.enabled, None);
        assert_eq!(status.active_state, None);
        assert_eq!(status.main_pid, None);
        assert!(status.error.is_none(), "{status:?}");
    }

    #[test]
    fn missing_unit_detection_matches_systemd_wording() {
        assert!(is_missing_unit("Unit rpx-daemon.service could not be found.", ""));
        assert!(is_missing_unit("", "Failed to get unit file state: not found"));
        assert!(!is_missing_unit("", "Failed to connect to user scope bus"));
    }
}
