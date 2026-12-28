//! `/etc/hosts` compatibility helpers using the legacy inline `# rpx` markers.

use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};

/// Inline ownership marker written by rpx.
pub const RPX_HOSTS_MARKER: &str = "# rpx";
/// Legacy marker written above a pair of address lines by older versions.
pub const LEGACY_HOSTS_MARKER: &str = "# Added by rpx";

/// Parsed hosts line.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HostsLine {
    /// Address token.
    pub address: String,
    /// Host names.
    pub names: Vec<String>,
    /// Comment without `#`.
    pub comment: String,
    /// Inline rpx pid, if any.
    pub rpx_pid: Option<u32>,
    /// Whether the line carries an rpx ownership marker.
    pub rpx_managed: bool,
}

/// Parse one hosts line; returns `None` for blank/comment lines.
#[must_use]
pub fn parse_hosts_line(line: &str) -> Option<HostsLine> {
    let hash_index = line.find('#');
    let body = hash_index.map_or(line, |index| &line[..index]).trim();
    if body.is_empty() {
        return None;
    }
    let comment = hash_index.map_or("", |index| line[index + 1..].trim());
    let mut tokens = body.split_whitespace();
    let address = tokens.next()?;
    let names: Vec<String> = tokens.map(str::to_owned).collect();
    if names.is_empty() {
        return None;
    }
    let marker = if comment == "rpx" {
        Some(None)
    } else if let Some(pid) = comment.strip_prefix("rpx:pid=") {
        pid.parse::<u32>().ok().map(Some)
    } else {
        None
    };
    let rpx_managed = marker.is_some();
    let rpx_pid = marker.flatten();
    Some(HostsLine {
        address: address.to_owned(),
        names,
        comment: comment.to_owned(),
        rpx_pid,
        rpx_managed,
    })
}

/// Whether the line maps `host` exactly to loopback.
#[must_use]
pub fn hosts_line_maps_host(line: &str, host: &str) -> bool {
    let Some(parsed) = parse_hosts_line(line) else {
        return false;
    };
    if !is_loopback(&parsed.address) {
        return false;
    }
    let target = host.trim().to_ascii_lowercase();
    parsed.names.iter().any(|name| name.to_ascii_lowercase() == target)
}

/// Result of filtering rpx-owned host entries.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HostsFilterResult {
    /// Updated content.
    pub content: String,
    /// Hostnames removed from managed lines.
    pub removed: Vec<String>,
}

fn detect_eol(content: &str) -> &'static str {
    if content.contains("\r\n") { "\r\n" } else { "\n" }
}

fn is_loopback(address: &str) -> bool {
    address == "127.0.0.1" || address == "::1"
}

/// Remove rpx-owned loopback lines for `hosts_to_remove` while preserving all
/// unmarked user entries and legacy `# Added by rpx` ownership semantics.
#[must_use]
pub fn filter_rpx_hosts_entries(content: &str, hosts_to_remove: &[String]) -> HostsFilterResult {
    let eol = detect_eol(content);
    let removal: std::collections::BTreeSet<String> = hosts_to_remove
        .iter()
        .map(|host| host.trim().to_ascii_lowercase())
        .filter(|h| !h.is_empty())
        .collect();
    let mut removed = std::collections::BTreeSet::new();
    let lines: Vec<&str> =
        content.split('\n').map(|line| line.strip_suffix('\r').unwrap_or(line)).collect();
    let mut out: Vec<String> = Vec::new();
    let mut index = 0;
    while index < lines.len() {
        let line = lines[index];
        if line.trim() == LEGACY_HOSTS_MARKER {
            let mut block = Vec::new();
            let mut end = index + 1;
            while end < lines.len() {
                let block_line = lines[end];
                if block_line.trim().is_empty() || block_line.trim().starts_with('#') {
                    break;
                }
                block.push(block_line);
                end += 1;
            }
            let mut kept = Vec::new();
            for block_line in &block {
                let Some(parsed) = parse_hosts_line(block_line) else {
                    kept.push((*block_line).to_owned());
                    continue;
                };
                let hit = is_loopback(&parsed.address)
                    && parsed.names.iter().any(|name| removal.contains(&name.to_ascii_lowercase()));
                if !hit {
                    kept.push((*block_line).to_owned());
                    continue;
                }
                let mut remaining = Vec::new();
                for name in &parsed.names {
                    if removal.contains(&name.to_ascii_lowercase()) {
                        removed.insert(name.to_ascii_lowercase());
                    } else {
                        remaining.push(name.clone());
                    }
                }
                if !remaining.is_empty() {
                    kept.push(format!("{} {}", parsed.address, remaining.join(" ")));
                }
            }
            if !kept.is_empty() || block.is_empty() {
                out.push(line.to_owned());
                out.extend(kept);
            }
            index = end;
            continue;
        }
        if let Some(parsed) = parse_hosts_line(line)
            && parsed.rpx_managed
            && is_loopback(&parsed.address)
            && parsed.names.iter().any(|name| removal.contains(&name.to_ascii_lowercase()))
        {
            let mut remaining = Vec::new();
            for name in &parsed.names {
                if removal.contains(&name.to_ascii_lowercase()) {
                    removed.insert(name.to_ascii_lowercase());
                } else {
                    remaining.push(name.clone());
                }
            }
            if !remaining.is_empty() {
                out.push(format!(
                    "{} {} # {}",
                    parsed.address,
                    remaining.join(" "),
                    parsed.comment
                ));
            }
            index += 1;
            continue;
        }
        out.push(line.to_owned());
        index += 1;
    }
    while out.last().is_some_and(|line| line.trim().is_empty()) {
        out.pop();
    }
    let content = if out.is_empty() { String::new() } else { format!("{}{}", out.join(eol), eol) };
    HostsFilterResult { content, removed: removed.into_iter().collect() }
}

/// Whether a hostname is a safe `/etc/hosts` token.
#[must_use]
pub fn is_valid_hosts_hostname(raw: &str) -> bool {
    let host = raw.trim().to_ascii_lowercase();
    if host.is_empty() || host.len() > 253 {
        return false;
    }
    if host == "localhost" || host.ends_with(".localhost") {
        return true;
    }
    host.split('.').all(|label| {
        !label.is_empty()
            && label.len() <= 63
            && label.bytes().all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
            && label.as_bytes()[0] != b'-'
            && label.as_bytes()[label.len() - 1] != b'-'
    })
}

/// Whether a hostname is served by loopback DNS without an `/etc/hosts` entry.
#[must_use]
pub fn is_loopback_development_host(host: &str) -> bool {
    let lowered = host.trim().trim_end_matches('.').to_ascii_lowercase();
    lowered == "localhost"
        || lowered.ends_with(".localhost")
        || lowered.parse::<IpAddr>().is_ok_and(|ip| {
            ip == IpAddr::V4(Ipv4Addr::LOCALHOST) || ip == IpAddr::V6(Ipv6Addr::LOCALHOST)
        })
}

/// Apply desired rpx-managed hosts to existing hosts content.
///
/// Existing unmarked entries and live rpx-managed entries are preserved; dead
/// rpx lines for target hosts are dropped and missing IPv4/IPv6 mappings added
/// with `# rpx:pid=<pid>`.
#[must_use]
pub fn apply_rpx_hosts(
    content: &str,
    hosts: &[String],
    owner_pid: u32,
    pid_alive: &dyn Fn(u32) -> bool,
) -> String {
    let eol = detect_eol(content);
    let target_set: std::collections::BTreeSet<String> = hosts
        .iter()
        .map(|h| h.trim().to_ascii_lowercase())
        .filter(|h| is_valid_hosts_hostname(h) && !is_loopback_development_host(h))
        .collect();
    if target_set.is_empty() {
        return content.to_owned();
    }
    let mut kept_lines: Vec<String> = Vec::new();
    for raw_line in content.split('\n').map(|line| line.strip_suffix('\r').unwrap_or(line)) {
        let drop_stale = parse_hosts_line(raw_line).is_some_and(|parsed| {
            parsed.rpx_managed
                && parsed.rpx_pid.is_some_and(|pid| !pid_alive(pid))
                && is_loopback(&parsed.address)
                && parsed.names.iter().any(|name| target_set.contains(&name.to_ascii_lowercase()))
        });
        if !drop_stale {
            kept_lines.push(raw_line.to_owned());
        }
    }
    let mut additions = Vec::new();
    for host in &target_set {
        let mut has_v4 = false;
        let mut has_v6 = false;
        for line in &kept_lines {
            let Some(parsed) = parse_hosts_line(line) else {
                continue;
            };
            if !parsed.names.iter().any(|name| name.eq_ignore_ascii_case(host)) {
                continue;
            }
            if parsed.address == "127.0.0.1" {
                has_v4 = true;
            } else if parsed.address == "::1" {
                has_v6 = true;
            }
        }
        if !has_v4 {
            additions.push(format!("127.0.0.1 {host} {RPX_HOSTS_MARKER}:pid={owner_pid}"));
        }
        if !has_v6 {
            additions.push(format!("::1 {host} {RPX_HOSTS_MARKER}:pid={owner_pid}"));
        }
    }
    let base = kept_lines.join(eol);
    if additions.is_empty() {
        return base;
    }
    let prefix = if base.is_empty() || base.ends_with(eol) { "" } else { eol };
    format!("{base}{prefix}{}{eol}", additions.join(eol))
}

/// Remove all rpx-owned entries for the provided hosts.
#[must_use]
pub fn remove_rpx_hosts(content: &str, hosts: &[String]) -> String {
    filter_rpx_hosts_entries(content, hosts).content
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_inline_and_legacy_markers() {
        let line = parse_hosts_line("127.0.0.1 app.test # rpx:pid=123").expect("line");
        assert!(line.rpx_managed);
        assert_eq!(line.rpx_pid, Some(123));
        assert_eq!(line.names, ["app.test"]);
        let line = parse_hosts_line("127.0.0.1 app.test # rpx").expect("line");
        assert!(line.rpx_managed);
        assert_eq!(line.rpx_pid, None);
        let line = parse_hosts_line("127.0.0.1 user.test # mine").expect("line");
        assert!(!line.rpx_managed);
    }

    #[test]
    fn apply_and_remove_preserves_user_lines() {
        let original = "127.0.0.1 localhost\n# user\n127.0.0.1 custom.test\n";
        let updated = apply_rpx_hosts(
            original,
            &["App.Test".to_owned(), "localhost".to_owned()],
            42,
            &|_| true,
        );
        assert!(updated.contains("127.0.0.1 app.test # rpx:pid=42\n"));
        assert!(updated.contains("::1 app.test # rpx:pid=42\n"));
        assert!(updated.contains("127.0.0.1 custom.test"));
        let cleaned = remove_rpx_hosts(&updated, &["app.test".to_owned()]);
        assert!(!cleaned.contains("app.test"));
        assert!(cleaned.contains("127.0.0.1 custom.test"));
        assert!(cleaned.contains("127.0.0.1 localhost"));
    }

    #[test]
    fn legacy_blocks_are_understood() {
        let content = "# Added by rpx\n127.0.0.1 legacy.test\n127.0.0.1 keep.test\n";
        let filtered = filter_rpx_hosts_entries(content, &["legacy.test".to_owned()]);
        assert!(!filtered.content.contains("legacy.test"));
        assert!(filtered.content.contains("127.0.0.1 keep.test"));
        assert!(filtered.content.contains(LEGACY_HOSTS_MARKER));
        assert_eq!(filtered.removed, ["legacy.test"]);
    }

    #[test]
    fn dead_pid_lines_are_replaced() {
        let content = "127.0.0.1 app.test # rpx:pid=999\n";
        let updated = apply_rpx_hosts(content, &["app.test".to_owned()], 7, &|pid| pid == 7);
        assert!(updated.contains("127.0.0.1 app.test # rpx:pid=7"));
        assert!(!updated.contains("pid=999"));
    }

    #[test]
    fn host_validation_rejects_unsafe_tokens() {
        assert!(is_valid_hosts_hostname("app.test"));
        assert!(!is_valid_hosts_hostname("bad host"));
        assert!(!is_valid_hosts_hostname("-bad.test"));
        assert!(!is_valid_hosts_hostname(""));
    }

    #[test]
    fn parse_hosts_lines_handles_comments_whitespace_and_markers() {
        assert!(parse_hosts_line("# comment").is_none());
        assert!(parse_hosts_line("   ").is_none());
        assert!(parse_hosts_line("127.0.0.1").is_none());
        let parsed = parse_hosts_line("127.0.0.1 a.test b.test # note").expect("line");
        assert_eq!(parsed.names, ["a.test", "b.test"]);
        assert_eq!(parsed.comment, "note");
        assert!(!parsed.rpx_managed);
        assert_eq!(parsed.rpx_pid, None);
        for lookalike in ["rpxy", "rpx:pid=abc", "note about rpx:pid=1", "rpx:other=1"] {
            let line = parse_hosts_line(&format!("127.0.0.1 a.test # {lookalike}")).expect("line");
            assert!(!line.rpx_managed, "{lookalike}");
        }
        let bare = parse_hosts_line("::1 a.test # rpx").expect("line");
        assert!(bare.rpx_managed);
        assert_eq!(bare.rpx_pid, None);
    }

    #[test]
    fn exact_loopback_host_matching_is_case_insensitive() {
        assert!(hosts_line_maps_host("127.0.0.1 Example.Test", "example.test"));
        assert!(hosts_line_maps_host("::1 example.test", "example.test"));
        assert!(!hosts_line_maps_host("127.0.0.1 api.example.test", "example.test"));
        assert!(!hosts_line_maps_host("127.0.0.1 example.test.evil", "example.test"));
        assert!(!hosts_line_maps_host("10.0.0.1 example.test", "example.test"));
    }

    #[test]
    fn filter_removes_inline_entries_and_preserves_unmarked_siblings() {
        let content = [
            "127.0.0.1 localhost",
            "127.0.0.1 example.test # rpx:pid=100",
            "::1 example.test # rpx:pid=100",
            "",
        ]
        .join("\n");
        let result = filter_rpx_hosts_entries(&content, &["example.test".to_owned()]);
        assert_eq!(result.removed, ["example.test"]);
        assert_eq!(result.content, "127.0.0.1 localhost\n");

        let unmarked = "127.0.0.1 example.test\n";
        let result = filter_rpx_hosts_entries(unmarked, &["example.test".to_owned()]);
        assert_eq!(result.removed.len(), 0);
        assert_eq!(result.content, unmarked);

        let subdomain =
            "127.0.0.1 example.test # rpx:pid=1\n127.0.0.1 api.example.test # rpx:pid=1\n";
        let result = filter_rpx_hosts_entries(subdomain, &["example.test".to_owned()]);
        assert_eq!(result.content, "127.0.0.1 api.example.test # rpx:pid=1\n");
    }

    #[test]
    fn filter_handles_legacy_blocks_and_mixed_content() {
        let content = [
            "127.0.0.1 localhost",
            "# Added by rpx",
            "127.0.0.1 example.test",
            "::1 example.test",
            "",
        ]
        .join("\n");
        let result = filter_rpx_hosts_entries(&content, &["example.test".to_owned()]);
        assert_eq!(result.removed, ["example.test"]);
        assert_eq!(result.content, "127.0.0.1 localhost\n");

        let content = [
            "# Added by rpx",
            "127.0.0.1 example.test",
            "::1 example.test",
            "# Added by rpx",
            "127.0.0.1 other.test",
            "::1 other.test",
            "",
        ]
        .join("\n");
        let result = filter_rpx_hosts_entries(&content, &["example.test".to_owned()]);
        assert_eq!(result.removed, ["example.test"]);
        assert_eq!(result.content, "# Added by rpx\n127.0.0.1 other.test\n::1 other.test\n");

        let content = [
            "255.255.255.255 broadcasthost",
            "# Added by rpx",
            "127.0.0.1 old.test",
            "::1 old.test",
            "127.0.0.1 new.test # rpx:pid=7",
            "::1 new.test # rpx:pid=7",
            "",
        ]
        .join("\n");
        let result =
            filter_rpx_hosts_entries(&content, &["new.test".to_owned(), "old.test".to_owned()]);
        assert_eq!(result.removed, ["new.test", "old.test"]);
        assert_eq!(result.content, "255.255.255.255 broadcasthost\n");
    }

    #[test]
    fn multi_host_lines_keep_sibling_hosts_and_crlf() {
        let content = "127.0.0.1 a.test b.test # rpx:pid=42\r\n::1 a.test # rpx:pid=42\r\n";
        let result = filter_rpx_hosts_entries(content, &["A.TEST".to_owned()]);
        assert_eq!(result.content, "127.0.0.1 b.test # rpx:pid=42\r\n");
        assert!(result.content.contains("\r\n"));
        assert!(!result.content.contains("\n\n"));
    }

    #[test]
    fn apply_adds_missing_family_once_and_drops_stale_owner_lines() {
        let content = "127.0.0.1 app.test # rpx:pid=999\n127.0.0.1 manual.test\n";
        let updated = apply_rpx_hosts(
            content,
            &[
                "app.test".to_owned(),
                "manual.test".to_owned(),
                "localhost".to_owned(),
                "bad host".to_owned(),
            ],
            7,
            &|pid| pid == 7,
        );
        assert!(!updated.contains("pid=999"));
        assert_eq!(updated.matches("127.0.0.1 app.test").count(), 1);
        assert!(updated.contains("::1 app.test # rpx:pid=7"));
        assert!(updated.contains("127.0.0.1 manual.test"));
        assert_eq!(updated.matches("manual.test").count(), 2, "only missing v6 added");
        assert!(!updated.contains("bad host"));
        assert!(!updated.to_ascii_lowercase().contains("localhost # rpx"));
        let again = apply_rpx_hosts(&updated, &["app.test".to_owned()], 7, &|pid| pid == 7);
        assert_eq!(again.matches("app.test").count(), 2);
        let untouched = apply_rpx_hosts("127.0.0.1 a.test\n", &[], 7, &|_| true);
        assert_eq!(untouched, "127.0.0.1 a.test\n");
    }

    #[test]
    fn stale_unpinned_non_loopback_and_legacy_lines_are_kept() {
        let content = [
            "127.0.0.1 manual.test",
            "127.0.0.1 pinned.test # rpx",
            "10.0.0.5 elsewhere.test # rpx:pid=999",
            "# Added by rpx",
            "127.0.0.1 legacy.test",
            "",
        ]
        .join("\n");
        let updated = apply_rpx_hosts(
            &content,
            &[
                "manual.test".to_owned(),
                "pinned.test".to_owned(),
                "elsewhere.test".to_owned(),
                "legacy.test".to_owned(),
            ],
            7,
            &|_| false,
        );
        assert!(updated.contains("10.0.0.5 elsewhere.test # rpx:pid=999"));
        assert!(updated.contains("127.0.0.1 pinned.test # rpx"));
        assert!(updated.contains("127.0.0.1 legacy.test"));
        assert_eq!(updated.matches("127.0.0.1 manual.test").count(), 1);
        assert!(updated.contains("::1 manual.test # rpx:pid=7"));
    }

    #[test]
    fn host_validation_and_loopback_dev_detection() {
        assert!(is_valid_hosts_hostname("app.example.test"));
        assert!(is_valid_hosts_hostname("nsdap-registry.localhost"));
        assert!(!is_valid_hosts_hostname("bad.test\n127.0.0.1 evil.com"));
        assert!(!is_valid_hosts_hostname("bad.test # comment"));
        assert!(!is_valid_hosts_hostname("-leading.test"));
        assert!(!is_valid_hosts_hostname("a..test"));
        assert!(is_loopback_development_host("nsdap-registry.localhost"));
        assert!(is_loopback_development_host("api.foo.localhost."));
        assert!(is_loopback_development_host("localhost"));
        assert!(is_loopback_development_host("127.0.0.1"));
        assert!(is_loopback_development_host("::1"));
        assert!(!is_loopback_development_host("example.test"));
    }
}
