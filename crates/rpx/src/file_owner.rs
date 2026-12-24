//! Keep daemon-created files writable by the invoking user under `sudo`
//! (baseline `file-owner.ts`).

fn select_invoking_user(
    platform: &str,
    effective_uid: u32,
    sudo_owner: Option<&str>,
    sudo_group: Option<&str>,
) -> Option<(u32, u32)> {
    if platform != "linux" || effective_uid != 0 {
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

fn effective_uid() -> u32 {
    if std::env::consts::OS != "linux" {
        return u32::MAX;
    }
    std::fs::read_to_string("/proc/self/status")
        .ok()
        .and_then(|status| {
            status
                .lines()
                .find_map(|line| line.strip_prefix("Uid:"))
                .and_then(|line| line.split_whitespace().nth(1)?.parse().ok())
        })
        .unwrap_or(0)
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
    use super::select_invoking_user;

    #[test]
    fn selects_the_original_sudo_uid_and_gid_only_for_a_root_linux_process() {
        assert_eq!(select_invoking_user("linux", 0, Some("501"), Some("20")), Some((501, 20)));
        assert_eq!(select_invoking_user("linux", 501, Some("501"), Some("20")), None);
    }

    #[test]
    fn rejects_missing_root_and_malformed_sudo_identities() {
        assert_eq!(select_invoking_user("linux", 0, None, None), None);
        assert_eq!(select_invoking_user("linux", 0, Some("0"), Some("0")), None);
        assert_eq!(select_invoking_user("linux", 0, Some("nope"), Some("20")), None);
        assert_eq!(select_invoking_user("win32", 0, Some("501"), Some("20")), None);
    }
}
