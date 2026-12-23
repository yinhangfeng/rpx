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
    fn unknown() -> Self {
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
    fn parses_documented_states_and_unknown_unit_file_state() {
        let status =
            parse_status("LoadState=not-found\nUnitFileState=static\nActiveState=\nMainPID=0\n");
        assert!(!status.installed);
        assert_eq!(status.enabled, None);
        assert_eq!(status.active_state, None);
        assert_eq!(status.main_pid, None);
    }

    #[test]
    fn missing_unit_detection_matches_systemd_wording() {
        assert!(is_missing_unit("Unit rpx-daemon.service could not be found.", ""));
        assert!(is_missing_unit("", "Failed to get unit file state: not found"));
        assert!(!is_missing_unit("", "Failed to connect to user scope bus"));
    }
}
