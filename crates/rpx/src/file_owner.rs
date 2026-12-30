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
pub(crate) fn spawn_privileges() -> Result<Option<(u32, u32)>, &'static str> {
    decide_spawn_privileges(
        std::env::consts::OS,
        effective_uid(),
        std::env::var("SUDO_UID").ok().as_deref(),
        std::env::var("SUDO_GID").ok().as_deref(),
        std::env::var("RPX_ALLOW_ROOT_SITES").ok().as_deref() == Some("1"),
    )
}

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
