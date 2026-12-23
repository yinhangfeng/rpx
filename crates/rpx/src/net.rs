//! Small network-interface helpers shared by the daemon and listeners.

/// Normalize a user-supplied bind address for classification.
fn normalize_addr(address: &str) -> String {
    let value = address.trim().to_ascii_lowercase();
    let value = value.strip_prefix('[').and_then(|v| v.strip_suffix(']')).unwrap_or(&value);
    value.trim_end_matches('.').to_owned()
}

/// Whether `address` is a loopback bind address (`localhost`, `127.0.0.0/8`, `::1`).
#[must_use]
pub(crate) fn is_loopback_bind(address: &str) -> bool {
    let value = normalize_addr(address);
    if value == "localhost" || value.starts_with("127.") || value == "::1" {
        return true;
    }
    if let Ok(ip) = value.parse::<std::net::Ipv6Addr>() {
        return ip.is_loopback() || ip.to_ipv4_mapped().is_some_and(|v4| v4.is_loopback());
    }
    false
}

/// Whether `address` binds every local interface.
#[must_use]
pub(crate) fn is_wildcard_bind(address: &str) -> bool {
    let value = normalize_addr(address);
    if value.is_empty() || value == "0.0.0.0" {
        return true;
    }
    value.parse::<std::net::Ipv6Addr>().is_ok_and(|ip| ip.is_unspecified())
}

/// Best-effort default-route source address (works on Linux, macOS and Windows
/// without sending any packets for a connected UDP socket).
#[must_use]
pub(crate) fn detect_lan_ip() -> Option<String> {
    let socket = std::net::UdpSocket::bind("0.0.0.0:0").ok()?;
    socket.connect("8.8.8.8:80").ok()?;
    let ip = socket.local_addr().ok()?.ip();
    (!ip.is_loopback() && !ip.is_unspecified()).then(|| ip.to_string())
}

fn is_virtual_interface(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    [
        "lo",
        "docker",
        "br-",
        "veth",
        "feth",
        "virbr",
        "vmnet",
        "utun",
        "tailscale",
        "cni",
        "flannel",
        "wg",
        "tun",
        "tap",
    ]
    .iter()
    .any(|prefix| lower == *prefix || lower.starts_with(prefix))
}

/// Enumerate non-loopback IPv4 addresses of physical-looking interfaces.
///
/// `/sys`-based enumeration is intentionally avoided; on Linux `ip -4 -o addr`
/// provides interface names and addresses in one line, with a UDP-route
/// fallback everywhere else.
#[must_use]
pub(crate) fn local_machine_ips() -> Vec<String> {
    let mut ips = Vec::new();
    if let Ok(output) = std::process::Command::new("ip")
        .args(["-4", "-o", "addr", "show", "scope", "global"])
        .output()
        && output.status.success()
    {
        for line in String::from_utf8_lossy(&output.stdout).lines() {
            let Some((index_part, rest)) = line.split_once(':') else {
                continue;
            };
            let _ = index_part;
            let name = rest.split_whitespace().next().unwrap_or("");
            if name.is_empty() || is_virtual_interface(name) {
                continue;
            }
            let mut tokens = rest.split_whitespace();
            while let Some(token) = tokens.next() {
                if token == "inet" {
                    if let Some(address) = tokens.next()
                        && let Some(ip) = address.split('/').next()
                        && ip.parse::<std::net::Ipv4Addr>().is_ok()
                        && !ips.iter().any(|existing| existing == ip)
                    {
                        ips.push(ip.to_owned());
                    }
                    break;
                }
            }
        }
    }
    if ips.is_empty()
        && let Some(ip) = detect_lan_ip()
    {
        ips.push(ip);
    }
    ips
}

/// Pick the automatic LAN address for `address: "auto"` listeners.
///
/// The default-route address wins when it is among the non-virtual
/// interfaces, matching what a browser on the host would use. If only one
/// candidate exists that candidate is returned.
#[must_use]
pub(crate) fn select_lan_ipv4() -> Option<String> {
    let candidates = local_machine_ips();
    if let Some(default_route) = detect_lan_ip()
        && (candidates.is_empty() || candidates.contains(&default_route))
    {
        return Some(default_route);
    }
    if candidates.len() == 1 {
        return candidates.into_iter().next();
    }
    candidates.into_iter().next()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classifies_bind_addresses() {
        assert!(is_loopback_bind("127.0.0.1"));
        assert!(is_loopback_bind("localhost"));
        assert!(is_loopback_bind("::1"));
        assert!(is_loopback_bind("[::1]"));
        assert!(!is_loopback_bind("0.0.0.0"));
        assert!(!is_loopback_bind("192.168.1.10"));
        assert!(is_wildcard_bind("0.0.0.0"));
        assert!(is_wildcard_bind("::"));
        assert!(!is_wildcard_bind("127.0.0.1"));
    }
}
