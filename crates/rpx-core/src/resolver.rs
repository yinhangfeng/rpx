//! macOS `/etc/resolver` naming rules and systemd user unit rendering.

use std::path::{Path, PathBuf};

/// Marker written into macOS resolver files.
pub const RPX_RESOLVER_MARKER: &str = "# managed-by: rpx";
/// Local DNS port used by resolver files.
pub const DNS_PORT: u16 = 53;
/// Linux user systemd unit name.
pub const LINUX_USER_DAEMON_UNIT: &str = "rpx-daemon.service";

/// Development-only TLDs whose resolver can safely collapse to the registered
/// two-label base.
pub const DEV_ONLY_TLDS: [&str; 8] =
    ["test", "localhost", "local", "example", "invalid", "internal", "home", "lan"];

/// Normalize a development domain; returns `None` for localhost / IPs / unsafe labels.
#[must_use]
pub fn normalize_dev_domain(raw: &str) -> Option<String> {
    let domain = raw.trim().to_ascii_lowercase();
    let domain = domain.strip_suffix('.').unwrap_or(&domain).to_owned();
    if domain.is_empty() || domain.len() > 253 || domain.contains("127.0.0.1") {
        return None;
    }
    if domain == "localhost" || domain.ends_with(".localhost") {
        return None;
    }
    if domain.parse::<std::net::IpAddr>().is_ok() {
        return None;
    }
    let valid = domain.split('.').all(|label| {
        !label.is_empty()
            && label.len() <= 63
            && label.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
            && label.as_bytes()[0] != b'-'
            && label.as_bytes()[label.len() - 1] != b'-'
    });
    valid.then_some(domain)
}

/// Resolver basename under `/etc/resolver/` for a domain.
#[must_use]
pub fn resolver_basename_for_domain(raw: &str) -> Option<String> {
    let domain = normalize_dev_domain(raw)?;
    let parts: Vec<&str> = domain.split('.').collect();
    if parts.len() < 2 {
        return None;
    }
    let tld = parts[parts.len() - 1];
    if DEV_ONLY_TLDS.contains(&tld) {
        return Some(parts[parts.len() - 2..].join("."));
    }
    Some(domain)
}

/// Resolver basenames for a set of domains, sorted and deduplicated.
#[must_use]
pub fn resolver_basenames_for_domains(domains: &[String]) -> Vec<String> {
    let mut basenames: Vec<String> =
        domains.iter().filter_map(|domain| resolver_basename_for_domain(domain)).collect();
    basenames.sort();
    basenames.dedup();
    basenames
}

/// Development domains extracted from hosts, sorted and deduplicated.
#[must_use]
pub fn dev_domains_from_hosts(hosts: &[String]) -> Vec<String> {
    let mut domains: Vec<String> =
        hosts.iter().filter_map(|host| normalize_dev_domain(host)).collect();
    domains.sort();
    domains.dedup();
    domains
}

/// Content of a macOS resolver file.
#[must_use]
pub fn resolver_file_content() -> String {
    format!("{RPX_RESOLVER_MARKER}\nnameserver 127.0.0.1\nport {DNS_PORT}\n")
}

/// Whether a resolver file looks like an rpx resolver file.
#[must_use]
pub fn content_looks_like_rpx_resolver(content: &str) -> bool {
    content.contains("127.0.0.1") && content.contains(&DNS_PORT.to_string())
}

/// Path of the Linux user daemon unit under a home directory.
#[must_use]
pub fn linux_user_daemon_unit_path(home_dir: &Path) -> PathBuf {
    home_dir.join(".config/systemd/user").join(LINUX_USER_DAEMON_UNIT)
}

fn escape_systemd_arg(value: &str) -> String {
    let escaped = value.replace('%', "%%");
    let safe = escaped.bytes().all(|b| {
        b.is_ascii_alphanumeric()
            || matches!(b, b'_' | b'@' | b'%' | b'+' | b'=' | b':' | b',' | b'.' | b'/' | b'-')
    });
    if safe {
        escaped
    } else {
        format!("\"{}\"", escaped.replace('\\', "\\\\").replace('"', "\\\""))
    }
}

/// Render the Linux user systemd unit.
///
/// # Errors
///
/// Returns an error when `executable` is not absolute or contains control chars.
pub fn render_linux_user_daemon_unit(
    executable: &str,
    environment_path: Option<&str>,
) -> Result<String, String> {
    if !Path::new(executable).is_absolute() {
        return Err("rpx systemd launcher must be an absolute path".to_owned());
    }
    if executable.bytes().any(|b| b == 0 || b == b'\r' || b == b'\n') {
        return Err("rpx systemd launcher path contains an invalid control character".to_owned());
    }
    let path_environment = match environment_path {
        Some(path) => {
            if path.bytes().any(|b| b == 0 || b == b'\r' || b == b'\n') {
                return Err("PATH contains an invalid control character".to_owned());
            }
            format!("Environment={}\n", escape_systemd_arg(&format!("PATH={path}")))
        }
        None => String::new(),
    };
    Ok(format!(
        "[Unit]\nDescription=rpx daemon\n\n[Service]\nType=simple\n{path_environment}ExecStart={} daemon:start --foreground\nRestart=on-failure\nRestartSec=2\n\n[Install]\nWantedBy=default.target\n",
        escape_systemd_arg(executable)
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolver_basename_rules_match_legacy_behavior() {
        assert_eq!(
            resolver_basename_for_domain("api.postline.test").as_deref(),
            Some("postline.test")
        );
        assert_eq!(
            resolver_basename_for_domain("dashboard.stacksjs.com").as_deref(),
            Some("dashboard.stacksjs.com")
        );
        assert_eq!(resolver_basename_for_domain("localhost"), None);
        assert_eq!(resolver_basename_for_domain("app.localhost"), None);
        assert_eq!(resolver_basename_for_domain("127.0.0.1"), None);
        assert_eq!(resolver_basename_for_domain("bad..test"), None);
    }

    #[test]
    fn resolver_files_are_detected() {
        assert!(content_looks_like_rpx_resolver(&resolver_file_content()));
        assert!(!content_looks_like_rpx_resolver("nameserver 8.8.8.8\n"));
    }

    #[test]
    fn unit_rendering_matches_legacy_layout() {
        let unit = render_linux_user_daemon_unit("/usr/local/bin/rpx", Some("/usr/bin:/bin"))
            .expect("unit");
        assert!(unit.contains("ExecStart=/usr/local/bin/rpx daemon:start --foreground"));
        assert!(unit.contains("Environment=PATH=/usr/bin:/bin"));
        assert!(unit.contains("WantedBy=default.target"));
        assert!(render_linux_user_daemon_unit("rpx", None).is_err());
        let spaced = render_linux_user_daemon_unit("/opt/rpx bin/rpx", None).expect("unit");
        assert!(spaced.contains("ExecStart=\"/opt/rpx bin/rpx\" daemon:start --foreground"));
    }

    #[test]
    fn domains_are_sorted_and_deduplicated() {
        let hosts = vec![
            "b.test".to_owned(),
            "A.test".to_owned(),
            "localhost".to_owned(),
            "app.localhost".to_owned(),
        ];
        assert_eq!(dev_domains_from_hosts(&hosts), ["a.test", "b.test"]);
        assert_eq!(
            resolver_basenames_for_domains(&["api.one.test".to_owned(), "one.test".to_owned()]),
            ["one.test"]
        );
    }
}
