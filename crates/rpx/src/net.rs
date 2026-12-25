//! Small network-interface helpers shared by the daemon and listeners.

use std::net::ToSocketAddrs;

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
/// `if-addrs` provides the platform interface table on Linux, macOS and
/// Windows; virtual bridge/container interfaces are filtered by name so the
/// automatic LAN address matches what a browser on the host would use.
#[must_use]
pub(crate) fn local_machine_ips() -> Vec<String> {
    let mut ips = Vec::new();
    if let Ok(interfaces) = if_addrs::get_if_addrs() {
        for interface in interfaces {
            if is_virtual_interface(&interface.name) {
                continue;
            }
            let if_addrs::IfAddr::V4(address) = interface.addr else {
                continue;
            };
            if address.ip.is_loopback() {
                continue;
            }
            let ip = address.ip.to_string();
            if !ips.contains(&ip) {
                ips.push(ip);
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

/// Whether an env value opts into `SO_REUSEPORT`; the baseline accepts `1` and
/// `true` and treats everything else (including unset) as off.
pub(crate) fn reuse_port_value(raw: Option<&str>) -> bool {
    matches!(raw.map(str::trim), Some("1" | "true"))
}

/// `RPX_REUSE_PORT` opt-in for the solo daemon and standalone gateway.
pub(crate) fn should_reuse_port() -> bool {
    reuse_port_value(std::env::var("RPX_REUSE_PORT").ok().as_deref())
}

/// Bind address for the standalone gateway: `RPX_BIND_HOSTNAME` when set,
/// otherwise `::` on a host with any IPv6 interface (dual-stack), else IPv4.
pub(crate) fn gateway_bind_hostname() -> String {
    if let Ok(value) = std::env::var("RPX_BIND_HOSTNAME")
        && !value.trim().is_empty()
    {
        return value;
    }
    let has_ipv6 = if_addrs::get_if_addrs()
        .is_ok_and(|interfaces| interfaces.iter().any(|interface| interface.addr.ip().is_ipv6()));
    if has_ipv6 { "::".to_owned() } else { "0.0.0.0".to_owned() }
}

/// Bind a listener with the baseline's socket options. `reuse` maps to
/// `SO_REUSEPORT`; `SO_REUSEADDR` stays on either way so a quick restart after
/// `TIME_WAIT` behaves like Bun's listener.
pub(crate) fn bind_tcp(
    hostname: &str,
    port: u16,
    reuse: bool,
) -> std::io::Result<tokio::net::TcpListener> {
    let address = (hostname, port).to_socket_addrs()?.next().ok_or_else(|| {
        std::io::Error::new(std::io::ErrorKind::AddrNotAvailable, "no socket address")
    })?;
    let domain = socket2::Domain::for_address(address);
    let socket = socket2::Socket::new(domain, socket2::Type::STREAM, Some(socket2::Protocol::TCP))?;
    socket.set_reuse_address(true)?;
    if reuse {
        #[cfg(unix)]
        socket.set_reuse_port(true)?;
    }
    #[cfg(unix)]
    if domain == socket2::Domain::IPV6 {
        let _ = socket.set_only_v6(false);
    }
    socket.bind(&address.into())?;
    socket.listen(1024)?;
    socket.set_nonblocking(true)?;
    tokio::net::TcpListener::from_std(socket.into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reuse_port_is_opt_in() {
        assert!(reuse_port_value(Some("1")));
        assert!(reuse_port_value(Some("true")));
        assert!(reuse_port_value(Some(" true ")));
        assert!(!reuse_port_value(None));
        assert!(!reuse_port_value(Some("0")));
        assert!(!reuse_port_value(Some("false")));
    }

    #[tokio::test]
    async fn reuse_port_requires_both_sockets_to_opt_in() {
        let first = bind_tcp("127.0.0.1", 0, true).expect("first");
        let port = first.local_addr().expect("addr").port();
        let second = bind_tcp("127.0.0.1", port, true).expect("opt-in second");
        assert_eq!(second.local_addr().expect("addr").port(), port);
        let plain = bind_tcp("127.0.0.1", port, false);
        assert!(plain.is_err(), "a non-reuse socket must still conflict");
        drop(second);
        drop(first);
    }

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
