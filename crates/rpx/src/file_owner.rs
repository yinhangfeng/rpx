//! Keep daemon-created files writable by the invoking user under `sudo`
//! (baseline `file-owner.ts`).

/// Original non-root user when rpx was re-executed through sudo.
pub(crate) fn invoking_user() -> Option<(u32, u32)> {
    let uid = std::env::var("SUDO_UID").ok()?.trim().parse::<u32>().ok()?;
    let gid = std::env::var("SUDO_GID").ok()?.trim().parse::<u32>().ok()?;
    (uid > 0 && gid > 0).then_some((uid, gid))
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
