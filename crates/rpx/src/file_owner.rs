//! Keep daemon-created files writable by the invoking user under `sudo`
//! (baseline `file-owner.ts`).

fn select_invoking_user(
    platform: &str,
    effective_uid: u32,
    sudo_owner: Option<&str>,
    sudo_group: Option<&str>,
) -> Option<(u32, u32)> {
    if !matches!(platform, "linux" | "macos") || effective_uid != 0 {
        return None;
    }
    let uid = sudo_owner?.trim().parse::<u32>().ok()?;
    let gid = sudo_group?.trim().parse::<u32>().ok()?;
    (uid > 0 && gid > 0).then_some((uid, gid))
}

/// Original non-root user when rpx was re-executed through sudo.
pub(crate) fn invoking_user() -> Option<(u32, u32)> {
    let effective_uid = effective_uid();
    let uid = std::env::var("SUDO_UID").ok();
    let gid = std::env::var("SUDO_GID").ok();
    select_invoking_user(std::env::consts::OS, effective_uid, uid.as_deref(), gid.as_deref())
}

#[cfg(unix)]
fn effective_uid() -> u32 {
    #[cfg(target_os = "linux")]
    if let Some(uid) = std::fs::read_to_string("/proc/self/status").ok().and_then(|status| {
        status
            .lines()
            .find_map(|line| line.strip_prefix("Uid:"))
            .and_then(|line| line.split_whitespace().nth(1)?.parse().ok())
    }) {
        return uid;
    }
    nix::unistd::geteuid().as_raw()
}

#[cfg(not(unix))]
fn effective_uid() -> u32 {
    u32::MAX
}

/// How a spawned managed site should run relative to the daemon's uid.
///
/// Mirrors the baseline's default launcher: a daemon running as root drops to
/// the invoking user (`SUDO_UID`/`SUDO_GID`); without that identity it refuses
/// to spawn unless `RPX_ALLOW_ROOT_SITES=1` is set.
#[cfg(unix)]
pub(crate) fn spawn_privileges() -> Result<Option<(u32, u32)>, &'static str> {
    decide_spawn_privileges(
        std::env::consts::OS,
        effective_uid(),
        std::env::var("SUDO_UID").ok().as_deref(),
        std::env::var("SUDO_GID").ok().as_deref(),
        std::env::var("RPX_ALLOW_ROOT_SITES").ok().as_deref() == Some("1"),
    )
}

#[cfg(any(unix, test))]
fn decide_spawn_privileges(
    platform: &str,
    effective_uid: u32,
    sudo_owner: Option<&str>,
    sudo_group: Option<&str>,
    allow_root: bool,
) -> Result<Option<(u32, u32)>, &'static str> {
    if !matches!(platform, "linux" | "macos") || effective_uid != 0 {
        return Ok(None);
    }
    if let Some(owner) = select_invoking_user(platform, effective_uid, sudo_owner, sudo_group) {
        return Ok(Some(owner));
    }
    if allow_root {
        return Ok(None);
    }
    Err(
        "refusing to spawn on-demand site as root without SUDO_UID/SUDO_GID (set RPX_ALLOW_ROOT_SITES=1 to override)",
    )
}

/// Hidden argv marker for the internal privilege-drop launcher.
pub(crate) const PRIVDROP_LAUNCH_ARG: &str = "--rpx-internal-drop-privileges";

/// Handle the hidden privilege-drop launcher invocation before normal CLI
/// parsing. Returns `true` when this process was the launcher (it either
/// exec'd the target or exited after reporting an error).
#[cfg(unix)]
pub(crate) fn handle_privdrop_launch() -> bool {
    use std::ffi::{OsStr, OsString};
    let mut args = std::env::args_os().skip(1);
    if args.next().as_deref() != Some(OsStr::new(PRIVDROP_LAUNCH_ARG)) {
        return false;
    }
    let rest: Vec<OsString> = args.collect();
    if let Err(error) = exec_dropped(&rest) {
        eprintln!("rpx: {error}");
        std::process::exit(127);
    }
    true
}

/// Parse `uid gid -- program args...`, drop privileges, then exec the target.
///
/// The launcher runs as a fresh single-threaded process so clearing
/// supplementary groups cannot race with other threads in the daemon.
#[cfg(unix)]
fn parse_privdrop_args(
    args: &[std::ffi::OsString],
) -> Result<(u32, u32, &[std::ffi::OsString]), String> {
    let [uid_arg, gid_arg, separator, program @ ..] = args else {
        return Err("invalid internal privilege-drop arguments".to_owned());
    };
    if separator != "--" || program.is_empty() {
        return Err("invalid internal privilege-drop arguments".to_owned());
    }
    let uid = uid_arg
        .to_str()
        .and_then(|value| value.parse::<u32>().ok())
        .ok_or_else(|| "invalid internal privilege-drop uid".to_owned())?;
    let gid = gid_arg
        .to_str()
        .and_then(|value| value.parse::<u32>().ok())
        .ok_or_else(|| "invalid internal privilege-drop gid".to_owned())?;
    Ok((uid, gid, program))
}

#[cfg(unix)]
fn exec_dropped(args: &[std::ffi::OsString]) -> Result<(), String> {
    use std::os::unix::process::CommandExt as _;
    let (uid, gid, program) = parse_privdrop_args(args)?;
    drop_to(uid, gid)?;
    let mut target = std::process::Command::new(&program[0]);
    target.args(&program[1..]);
    let error = target.exec();
    Err(format!("failed to exec {}: {error}", program[0].to_string_lossy()))
}

#[cfg(unix)]
fn drop_to(uid: u32, gid: u32) -> Result<(), String> {
    #[cfg(not(target_os = "macos"))]
    nix::unistd::setgroups(&[])
        .map_err(|error| format!("failed to clear supplementary groups: {error}"))?;
    // nix does not expose setgroups on macOS; supplementary groups are left
    // as inherited there (documented in docs/compatibility.md).
    nix::unistd::setgid(nix::unistd::Gid::from_raw(gid))
        .map_err(|error| format!("failed to setgid({gid}): {error}"))?;
    nix::unistd::setuid(nix::unistd::Uid::from_raw(uid))
        .map_err(|error| format!("failed to setuid({uid}): {error}"))?;
    Ok(())
}

/// Hand a daemon-created path back to the invoking user; best effort.
pub(crate) fn chown_to_invoking_user(path: &std::path::Path) {
    #[cfg(unix)]
    if let Some((uid, gid)) = invoking_user() {
        let _ = std::os::unix::fs::chown(path, Some(uid), Some(gid));
    }
    #[cfg(not(unix))]
    let _ = path;
}

#[cfg(test)]
mod tests {
    use super::{decide_spawn_privileges, select_invoking_user};

    #[cfg(unix)]
    #[test]
    fn parses_privilege_launcher_argv() {
        use super::parse_privdrop_args;
        use std::ffi::OsString;

        let args = ["501", "20", "--", "sh", "-c", "echo hi"]
            .into_iter()
            .map(OsString::from)
            .collect::<Vec<_>>();
        let (uid, gid, program) = parse_privdrop_args(&args).expect("parse");
        assert_eq!((uid, gid), (501, 20));
        assert_eq!(program, ["sh", "-c", "echo hi"].map(OsString::from));

        let missing_program = ["501", "20", "--"].map(OsString::from);
        assert!(parse_privdrop_args(&missing_program).is_err());
        let bad_separator = ["501", "20", "-", "sh"].map(OsString::from);
        assert!(parse_privdrop_args(&bad_separator).is_err());
        let bad_uid = ["root", "20", "--", "sh"].map(OsString::from);
        assert!(parse_privdrop_args(&bad_uid).is_err());
    }

    #[test]
    fn selects_the_original_sudo_uid_and_gid_only_for_a_root_process() {
        assert_eq!(select_invoking_user("linux", 0, Some("501"), Some("20")), Some((501, 20)));
        assert_eq!(select_invoking_user("macos", 0, Some("501"), Some("20")), Some((501, 20)));
        assert_eq!(select_invoking_user("linux", 501, Some("501"), Some("20")), None);
    }

    #[test]
    fn rejects_missing_root_and_malformed_sudo_identities() {
        assert_eq!(select_invoking_user("linux", 0, None, None), None);
        assert_eq!(select_invoking_user("linux", 0, Some("0"), Some("0")), None);
        assert_eq!(select_invoking_user("linux", 0, Some("nope"), Some("20")), None);
        assert_eq!(select_invoking_user("win32", 0, Some("501"), Some("20")), None);
    }

    #[test]
    fn root_spawns_drop_to_the_invoking_user_or_refuse() {
        assert_eq!(
            decide_spawn_privileges("linux", 0, Some("501"), Some("20"), false),
            Ok(Some((501, 20)))
        );
        assert_eq!(
            decide_spawn_privileges("linux", 0, None, None, false),
            Err(
                "refusing to spawn on-demand site as root without SUDO_UID/SUDO_GID (set RPX_ALLOW_ROOT_SITES=1 to override)"
            )
        );
        assert_eq!(decide_spawn_privileges("linux", 0, None, None, true), Ok(None));
        assert_eq!(decide_spawn_privileges("linux", 501, None, None, false), Ok(None));
        assert_eq!(decide_spawn_privileges("win32", 0, None, None, false), Ok(None));
    }
}
