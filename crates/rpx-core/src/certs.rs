//! Certificate SAN planning and shared filename compatibility rules.

use std::collections::BTreeSet;

/// Leaf certificate validity in days for the shared dev certificate.
pub const SHARED_DEV_CERT_DAYS: u32 = 365;
/// Root CA validity in days.
pub const ROOT_CA_DAYS: u32 = 3650;

/// Build the deterministic shared-leaf hostname list from a primary host and
/// registered route hosts.
#[must_use]
pub fn shared_dev_hostnames(primary: &str, registry_hosts: &[String]) -> Vec<String> {
    let mut hosts = BTreeSet::new();
    let primary = primary.trim().to_ascii_lowercase();
    if !primary.is_empty() {
        hosts.insert(primary);
    }
    for host in registry_hosts {
        let host = host.trim().to_ascii_lowercase();
        if !host.is_empty() {
            hosts.insert(host);
        }
    }
    hosts.insert("rpx.localhost".to_owned());
    hosts.into_iter().collect()
}

/// Split SAN entries into DNS names and IP addresses.
#[must_use]
pub fn classify_sans(hosts: &[String]) -> (Vec<String>, Vec<std::net::IpAddr>) {
    let mut dns = BTreeSet::new();
    let mut ips = BTreeSet::new();
    for raw in hosts {
        let host = raw.trim().to_ascii_lowercase();
        if host.is_empty() {
            continue;
        }
        if let Ok(ip) = host.parse::<std::net::IpAddr>() {
            ips.insert(ip);
        } else if is_valid_dns_name(&host) {
            dns.insert(host);
        }
    }
    (dns.into_iter().collect(), ips.into_iter().collect())
}

/// Whether a hostname is a valid DNS SAN (wildcard allowed as leading `*.`).
#[must_use]
pub fn is_valid_dns_name(raw: &str) -> bool {
    let host = raw.trim().to_ascii_lowercase();
    if host.is_empty() || host.len() > 253 {
        return false;
    }
    let stripped = host.strip_prefix("*.").unwrap_or(&host);
    if stripped.is_empty() {
        return false;
    }
    stripped.split('.').all(|label| {
        !label.is_empty()
            && label.len() <= 63
            && label.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
            && label.as_bytes()[0] != b'-'
            && label.as_bytes()[label.len() - 1] != b'-'
    })
}

/// Whether a hostname should be excluded from a wildcard DNS SAN.
#[must_use]
pub fn is_wildcard_eligible(host: &str) -> bool {
    let labels: Vec<&str> = host.split('.').collect();
    labels.len() >= 3 && !host.eq_ignore_ascii_case("localhost")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hostnames_are_sorted_unique_with_rpx_localhost() {
        let hosts =
            shared_dev_hostnames("API.Test", &["api.test".to_owned(), "web.test".to_owned()]);
        assert_eq!(hosts, ["api.test", "rpx.localhost", "web.test"]);
    }

    #[test]
    fn sans_split_dns_and_ip() {
        let (dns, ips) = classify_sans(&[
            "127.0.0.1".to_owned(),
            "::1".to_owned(),
            "App.Test".to_owned(),
            "*.app.test".to_owned(),
            "bad host".to_owned(),
        ]);
        assert_eq!(dns, ["*.app.test", "app.test"]);
        assert_eq!(ips.len(), 2);
    }

    #[test]
    fn dns_validation_handles_wildcards() {
        assert!(is_valid_dns_name("*.app.test"));
        assert!(is_valid_dns_name("localhost"));
        assert!(!is_valid_dns_name("a..b"));
        assert!(!is_valid_dns_name("*.bad host"));
    }

    #[test]
    fn shared_hostnames_are_deterministic_even_without_primary() {
        assert_eq!(
            shared_dev_hostnames("", &[String::new(), "Web.Test".to_owned()]),
            ["rpx.localhost", "web.test"]
        );
    }

    #[test]
    fn classify_sans_skips_invalid_duplicates_and_groups_ip_versions() {
        let (dns, ips) = classify_sans(&[
            "app.test".to_owned(),
            "APP.TEST".to_owned(),
            String::new(),
            "bad_host.test".to_owned(),
            "127.0.0.1".to_owned(),
            "127.0.0.1".to_owned(),
        ]);
        assert_eq!(dns, ["app.test"]);
        assert_eq!(ips.len(), 1);
    }

    #[test]
    fn wildcard_eligibility_and_dns_validation_boundaries() {
        assert!(!is_wildcard_eligible("example.com"));
        assert!(!is_wildcard_eligible("localhost"));
        assert!(is_wildcard_eligible("app.example.com"));
        assert!(is_valid_dns_name("APP.TEST"));
        assert!(!is_valid_dns_name("*.*.test"));
        assert!(!is_valid_dns_name(""));
        let label = "a".repeat(64);
        assert!(!is_valid_dns_name(&label));
        assert!(!is_valid_dns_name("-bad.test"));
    }
}
