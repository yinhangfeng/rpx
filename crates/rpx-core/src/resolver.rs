//! macOS `/etc/resolver` naming rules and systemd user unit rendering.

use std::path::{Path, PathBuf};

/// Marker written into macOS resolver files.
pub const RPX_RESOLVER_MARKER: &str = "# managed-by: rpx";
/// Local DNS port used by resolver files (matches the legacy TypeScript implementation).
pub const DNS_PORT: u16 = 15353;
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

/// Systemd unit rendering failures.
#[derive(Debug, thiserror::Error, Clone, PartialEq, Eq)]
pub enum ResolverError {
    /// The launcher path is not absolute.
    #[error("rpx systemd launcher must be an absolute path")]
    NotAbsolute,
    /// The launcher path contains a NUL/CR/LF control character.
    #[error("rpx systemd launcher path contains an invalid control character")]
    InvalidLauncherControlChar,
    /// The PATH value contains a NUL/CR/LF control character.
    #[error("PATH contains an invalid control character")]
    InvalidPathControlChar,
}

/// Render the Linux user systemd unit.
///
/// # Errors
///
/// Returns a [`ResolverError`] when `executable` is not absolute or contains
/// control chars, or when `environment_path` contains control chars.
pub fn render_linux_user_daemon_unit(
    executable: &str,
    environment_path: Option<&str>,
) -> Result<String, ResolverError> {
    if !Path::new(executable).is_absolute() {
        return Err(ResolverError::NotAbsolute);
    }
    if executable.bytes().any(|b| b == 0 || b == b'\r' || b == b'\n') {
        return Err(ResolverError::InvalidLauncherControlChar);
    }
    let path_environment = match environment_path {
        Some(path) => {
            if path.bytes().any(|b| b == 0 || b == b'\r' || b == b'\n') {
                return Err(ResolverError::InvalidPathControlChar);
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

    #[test]
    fn normalize_dev_domain_lowercases_trims_and_validates_rfc1123() {
        assert_eq!(normalize_dev_domain("postline.test").as_deref(), Some("postline.test"));
        assert_eq!(normalize_dev_domain("api.Postline.COM.").as_deref(), Some("api.postline.com"));
        for invalid in [
            "postline.localhost",
            "localhost",
            "127.0.0.1",
            "::1",
            "...",
            "..",
            "foo..test",
            "-bad.test",
            "bad-.test",
            "bad_host.test",
            "bad host",
        ] {
            assert_eq!(normalize_dev_domain(invalid), None, "{invalid}");
        }
    }

    #[test]
    fn resolver_basenames_keep_public_hosts_separate() {
        assert_eq!(
            resolver_basename_for_domain("api.postline.test").as_deref(),
            Some("postline.test")
        );
        assert_eq!(resolver_basename_for_domain("postline.test").as_deref(), Some("postline.test"));
        assert_eq!(
            resolver_basename_for_domain("dashboard.stacksjs.com").as_deref(),
            Some("dashboard.stacksjs.com")
        );
        assert_eq!(resolver_basename_for_domain("myapp.com").as_deref(), Some("myapp.com"));
        assert_eq!(resolver_basename_for_domain("postline.localhost"), None);
        assert_eq!(
            resolver_basenames_for_domains(&[
                "postline.test".to_owned(),
                "api.postline.test".to_owned(),
                "cdn.postline.test".to_owned(),
            ]),
            ["postline.test"]
        );
        assert_eq!(
            resolver_basenames_for_domains(&[
                "dashboard.stacksjs.com".to_owned(),
                "docs.stacksjs.com".to_owned(),
            ]),
            ["dashboard.stacksjs.com", "docs.stacksjs.com"]
        );
        assert_eq!(
            resolver_basenames_for_domains(&["foo.test".to_owned(), "bar.test".to_owned()]),
            ["bar.test", "foo.test"]
        );
    }

    #[test]
    fn resolver_file_shape_and_detection() {
        assert_eq!(
            resolver_file_content(),
            "# managed-by: rpx\nnameserver 127.0.0.1\nport 15353\n"
        );
        assert!(content_looks_like_rpx_resolver(&resolver_file_content()));
        assert!(!content_looks_like_rpx_resolver("nameserver 1.1.1.1\n"));
        assert!(!content_looks_like_rpx_resolver("nameserver 127.0.0.1\n"));
    }

    #[test]
    fn systemd_unit_rejects_bad_input_and_escapes_arguments() {
        assert!(render_linux_user_daemon_unit("rpx", None).is_err());
        assert!(render_linux_user_daemon_unit("/usr/bin/rpx\n", None).is_err());
        assert!(render_linux_user_daemon_unit("/usr/bin/rpx", Some("/bin:/usr/bin\n")).is_err());
        let unit = render_linux_user_daemon_unit("/opt/rpx-100%/rpx", Some("/opt/a b:/bin"))
            .expect("unit");
        assert!(unit.contains("Environment=\"PATH=/opt/a b:/bin\""));
        assert!(unit.contains("ExecStart=/opt/rpx-100%%/rpx daemon:start --foreground"));
        assert_eq!(
            linux_user_daemon_unit_path(Path::new("/home/u")),
            Path::new("/home/u/.config/systemd/user/rpx-daemon.service")
        );
    }
}
