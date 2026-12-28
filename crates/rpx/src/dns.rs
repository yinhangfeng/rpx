#![allow(dead_code)]

//! Local development DNS for macOS hosts.
//!
//! The baseline answers A/AAAA queries for managed development domains on
//! `127.0.0.1:15353` and installs domain-scoped `/etc/resolver/<basename>`
//! files. The UDP server itself is platform independent and unit tested on
//! Linux; resolver installation is macOS-only.

use std::collections::HashSet;
use std::net::{Ipv4Addr, Ipv6Addr, SocketAddr};
use std::sync::Arc;

use rpx_core::resolver::{
    DNS_PORT, RPX_RESOLVER_MARKER, content_looks_like_rpx_resolver, dev_domains_from_hosts,
    resolver_basenames_for_domains,
};
use tokio::net::UdpSocket;
use tokio::sync::RwLock;

const MAX_NAME_DEPTH: usize = 10;

/// A running UDP DNS responder with a mutable domain set.
pub(crate) struct DnsServer {
    domains: Arc<RwLock<HashSet<String>>>,
    port: u16,
    task: tokio::task::JoinHandle<()>,
}

impl std::fmt::Debug for DnsServer {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("DnsServer").field("port", &self.port).finish_non_exhaustive()
    }
}

impl DnsServer {
    /// Bind the responder on `127.0.0.1:<port>` (`0` picks a free port).
    pub(crate) async fn start(
        domains: Vec<String>,
        port: u16,
        verbose: bool,
    ) -> std::io::Result<Self> {
        let socket = Arc::new(UdpSocket::bind((Ipv4Addr::LOCALHOST, port)).await?);
        let bound = socket.local_addr()?.port();
        let domains = Arc::new(RwLock::new(domains.into_iter().collect::<HashSet<_>>()));
        let shared = Arc::clone(&domains);
        let task = tokio::spawn(async move {
            let mut buffer = [0u8; 1500];
            loop {
                let Ok((len, peer)) = socket.recv_from(&mut buffer).await else {
                    break;
                };
                let query = &buffer[..len];
                let Some((id, name, qtype, qclass)) = parse_query(query) else {
                    continue;
                };
                let name = name.to_ascii_lowercase();
                let configured = shared.read().await;
                let should_handle = configured
                    .iter()
                    .any(|domain| name == *domain || name.ends_with(&format!(".{domain}")));
                drop(configured);
                let response = if should_handle && (qtype == 1 || qtype == 28) {
                    build_answer(id, &name, qtype, qclass)
                } else {
                    build_nxdomain(id, &name, qtype, qclass)
                };
                if verbose {
                    crate::daemon_error!(
                        "[rpx dns] {name} type {qtype} -> {}",
                        if should_handle { "local" } else { "NXDOMAIN" }
                    );
                }
                let _ = socket.send_to(&response, peer).await;
            }
        });
        Ok(Self { domains, port: bound, task })
    }

    /// Port the responder is bound to.
    pub(crate) fn port(&self) -> u16 {
        self.port
    }

    /// Merge additional managed domains into the running responder.
    pub(crate) async fn merge(&self, domains: &[String]) {
        let mut configured = self.domains.write().await;
        for domain in domains {
            configured.insert(domain.clone());
        }
    }

    /// Replace the managed domain set.
    pub(crate) async fn set_domains(&self, domains: &[String]) {
        let mut configured = self.domains.write().await;
        configured.clear();
        configured.extend(domains.iter().cloned());
    }
}

impl Drop for DnsServer {
    fn drop(&mut self) {
        self.task.abort();
    }
}

fn parse_query(packet: &[u8]) -> Option<(u16, String, u16, u16)> {
    if packet.len() < 12 {
        return None;
    }
    let id = u16::from_be_bytes([packet[0], packet[1]]);
    let questions = u16::from_be_bytes([packet[4], packet[5]]);
    if questions == 0 {
        return None;
    }
    let (name, offset) = parse_name(packet, 12, 0)?;
    if offset + 4 > packet.len() {
        return None;
    }
    let qtype = u16::from_be_bytes([packet[offset], packet[offset + 1]]);
    let qclass = u16::from_be_bytes([packet[offset + 2], packet[offset + 3]]);
    Some((id, name, qtype, qclass))
}

fn parse_name(packet: &[u8], offset: usize, depth: usize) -> Option<(String, usize)> {
    let mut labels = Vec::new();
    let mut cursor = offset;
    let mut guard = 0;
    loop {
        guard += 1;
        if cursor >= packet.len() || guard > 128 {
            return None;
        }
        let length = packet[cursor];
        if length == 0 {
            return Some((labels.join("."), cursor + 1));
        }
        if length & 0xC0 == 0xC0 {
            if cursor + 1 >= packet.len() || depth >= MAX_NAME_DEPTH {
                return None;
            }
            let pointer =
                (usize::from(packet[cursor] & 0x3F) << 8) | usize::from(packet[cursor + 1]);
            let (suffix, _) = parse_name(packet, pointer, depth + 1)?;
            if !suffix.is_empty() {
                labels.push(suffix);
            }
            return Some((labels.join("."), cursor + 2));
        }
        cursor += 1;
        let end = cursor + usize::from(length);
        if end > packet.len() {
            return None;
        }
        labels.push(String::from_utf8_lossy(&packet[cursor..end]).into_owned());
        cursor = end;
    }
}

fn encode_name(name: &str) -> Vec<u8> {
    let mut out = Vec::with_capacity(name.len() + 2);
    for label in name.split('.').filter(|label| !label.is_empty()) {
        let bytes = label.as_bytes();
        let length = u8::try_from(bytes.len()).unwrap_or(63).min(63);
        out.push(length);
        out.extend_from_slice(&bytes[..usize::from(length)]);
    }
    out.push(0);
    out
}

fn header(id: u16, flags: u16, answers: u16) -> Vec<u8> {
    let mut out = Vec::with_capacity(12);
    out.extend_from_slice(&id.to_be_bytes());
    out.extend_from_slice(&flags.to_be_bytes());
    out.extend_from_slice(&1u16.to_be_bytes());
    out.extend_from_slice(&answers.to_be_bytes());
    out.extend_from_slice(&0u16.to_be_bytes());
    out.extend_from_slice(&0u16.to_be_bytes());
    out
}

fn build_answer(id: u16, name: &str, qtype: u16, qclass: u16) -> Vec<u8> {
    let mut out = header(id, 0x8180, 1);
    out.extend_from_slice(&encode_name(name));
    out.extend_from_slice(&qtype.to_be_bytes());
    out.extend_from_slice(&qclass.to_be_bytes());
    out.extend_from_slice(&encode_name(name));
    out.extend_from_slice(&qtype.to_be_bytes());
    out.extend_from_slice(&1u16.to_be_bytes());
    out.extend_from_slice(&300u32.to_be_bytes());
    match qtype {
        1 => {
            out.extend_from_slice(&4u16.to_be_bytes());
            out.extend_from_slice(&Ipv4Addr::LOCALHOST.octets());
        }
        28 => {
            out.extend_from_slice(&16u16.to_be_bytes());
            out.extend_from_slice(&Ipv6Addr::LOCALHOST.octets());
        }
        _ => return build_nxdomain(id, name, qtype, qclass),
    }
    out
}

fn build_nxdomain(id: u16, name: &str, qtype: u16, qclass: u16) -> Vec<u8> {
    let mut out = header(id, 0x8183, 0);
    out.extend_from_slice(&encode_name(name));
    out.extend_from_slice(&qtype.to_be_bytes());
    out.extend_from_slice(&qclass.to_be_bytes());
    out
}

/// Managed development domains derived from registry hostnames.
#[must_use]
pub(crate) fn managed_domains(hosts: &[String]) -> Vec<String> {
    dev_domains_from_hosts(hosts)
}

/// Resolver basenames for managed domains.
#[must_use]
pub(crate) fn resolver_basenames(domains: &[String]) -> Vec<String> {
    resolver_basenames_for_domains(domains)
}

/// Install domain-scoped resolver files (macOS only, best effort, never prompts).
#[cfg(target_os = "macos")]
pub(crate) fn install_resolvers(basenames: &[String], verbose: bool) -> bool {
    let content = rpx_core::resolver::resolver_file_content();
    for basename in basenames {
        if rpx_core::resolver::normalize_dev_domain(basename).is_none() && !basename.contains('.') {
            continue;
        }
        let path = format!("/etc/resolver/{basename}");
        let status = std::process::Command::new("sudo")
            .args(["-n", "bash", "-c"])
            .arg(format!(
                "mkdir -p /etc/resolver && printf '%s' {} > {path}",
                shell_single_quote(&content)
            ))
            .status();
        if !matches!(status, Ok(status) if status.success()) {
            if verbose {
                crate::daemon_error!("[rpx dns] cannot write {path} without sudo");
            }
            return false;
        }
    }
    flush_dns_cache(verbose);
    true
}

#[cfg(not(target_os = "macos"))]
pub(crate) fn install_resolvers(_basenames: &[String], _verbose: bool) -> bool {
    true
}

#[cfg(target_os = "macos")]
fn shell_single_quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\\''"))
}

#[cfg(target_os = "macos")]
fn flush_dns_cache(verbose: bool) {
    let status =
        std::process::Command::new("sudo").args(["-n", "dscacheutil", "-flushcache"]).status();
    if !matches!(status, Ok(status) if status.success()) && verbose {
        crate::daemon_error!("[rpx dns] could not flush the DNS cache");
    }
    let _ = std::process::Command::new("sudo")
        .args(["-n", "killall", "-HUP", "mDNSResponder"])
        .status();
}

/// Remove resolver files and state left by a previous run.
pub(crate) fn teardown(rpx_dir: &std::path::Path, verbose: bool) {
    let state_path = rpx_core::state::dns_state_path(rpx_dir);
    let Ok(raw) = std::fs::read_to_string(&state_path) else {
        return;
    };
    let Ok(state) = serde_json::from_str::<rpx_core::state::DnsState>(&raw) else {
        let _ = std::fs::remove_file(&state_path);
        return;
    };
    #[cfg(target_os = "macos")]
    {
        for basename in &state.resolvers {
            let path = std::path::Path::new("/etc/resolver").join(basename);
            if let Ok(content) = std::fs::read_to_string(&path)
                && content_looks_like_rpx_resolver(&content)
            {
                let _ =
                    std::process::Command::new("sudo").args(["-n", "rm", "-f"]).arg(&path).status();
            }
        }
        let _ = verbose;
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (&state.resolvers, &state.domains, state.owner_pid);
        let _ = verbose;
    }
    let _ = std::fs::remove_file(&state_path);
}

/// Whole-TLD resolver labels created by older rpx versions.
const LEGACY_TLD_LABELS: [&str; 9] =
    ["com", "test", "dev", "app", "page", "local", "localhost", "example", "invalid"];

/// Remove legacy whole-TLD resolver files and return the labels removed.
pub(crate) fn remove_legacy_resolvers(verbose: bool) -> Vec<String> {
    let mut removed = Vec::new();
    for label in LEGACY_TLD_LABELS {
        let path = std::path::Path::new("/etc/resolver").join(label);
        let Ok(content) = std::fs::read_to_string(&path) else {
            continue;
        };
        if !content_looks_like_rpx_resolver(&content) {
            continue;
        }
        #[cfg(target_os = "macos")]
        {
            let status =
                std::process::Command::new("sudo").args(["-n", "rm", "-f"]).arg(&path).status();
            if !matches!(status, Ok(status) if status.success()) {
                if verbose {
                    crate::daemon_error!("[rpx dns] cannot remove legacy resolver {label}");
                }
                continue;
            }
        }
        let _ = verbose;
        removed.push(label.to_owned());
    }
    removed
}

/// Persist the current macOS resolver state.
pub(crate) fn save_state(
    rpx_dir: &std::path::Path,
    domains: &[String],
    basenames: &[String],
    owner_pid: u32,
) -> std::io::Result<()> {
    let state = rpx_core::state::DnsState {
        version: 1,
        resolvers: basenames.to_vec(),
        domains: domains.to_vec(),
        owner_pid: Some(owner_pid),
        updated_at: crate::registry_store::now_iso(),
    };
    std::fs::create_dir_all(rpx_dir)?;
    std::fs::write(
        rpx_core::state::dns_state_path(rpx_dir),
        format!("{}\n", serde_json::to_string_pretty(&state).unwrap_or_default()),
    )
}

/// Marker constant used by resolver files.
#[must_use]
pub(crate) fn resolver_marker() -> &'static str {
    RPX_RESOLVER_MARKER
}

/// Default DNS port.
#[must_use]
pub(crate) fn default_port() -> u16 {
    DNS_PORT
}

#[must_use]
pub(crate) fn peer_is_loopback(peer: SocketAddr) -> bool {
    peer.ip().is_loopback()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn query(name: &str, qtype: u16) -> Vec<u8> {
        let mut packet = header(0x1234, 0x0100, 0);
        packet.extend_from_slice(&encode_name(name));
        packet.extend_from_slice(&qtype.to_be_bytes());
        packet.extend_from_slice(&1u16.to_be_bytes());
        packet
    }

    #[tokio::test]
    async fn answers_a_and_aaaa_for_managed_domains() {
        let server = DnsServer::start(vec!["app.test".to_owned()], 0, false).await.expect("dns");
        let socket = UdpSocket::bind((Ipv4Addr::LOCALHOST, 0)).await.expect("client");
        let mut buffer = [0u8; 1500];

        socket
            .send_to(&query("api.app.test", 1), ("127.0.0.1", server.port()))
            .await
            .expect("send");
        let (len, _) = socket.recv_from(&mut buffer).await.expect("recv");
        let response = &buffer[..len];
        assert_eq!(u16::from_be_bytes([response[6], response[7]]), 1, "one answer");
        assert_eq!(&response[len - 4..], &[127, 0, 0, 1]);

        socket.send_to(&query("app.test", 28), ("127.0.0.1", server.port())).await.expect("send");
        let (len, _) = socket.recv_from(&mut buffer).await.expect("recv");
        let response = &buffer[..len];
        assert_eq!(&response[len - 16..], &Ipv6Addr::LOCALHOST.octets());
    }

    #[tokio::test]
    async fn refuses_unmanaged_names_and_other_types() {
        let server = DnsServer::start(vec!["app.test".to_owned()], 0, false).await.expect("dns");
        let socket = UdpSocket::bind((Ipv4Addr::LOCALHOST, 0)).await.expect("client");
        let mut buffer = [0u8; 1500];

        socket.send_to(&query("other.test", 1), ("127.0.0.1", server.port())).await.expect("send");
        let (_len, _) = socket.recv_from(&mut buffer).await.expect("recv");
        assert_eq!(u16::from_be_bytes([buffer[6], buffer[7]]), 0);
        assert_eq!(&buffer[2..4], &[0x81, 0x83]);

        socket.send_to(&query("app.test", 15), ("127.0.0.1", server.port())).await.expect("send");
        let (_len, _) = socket.recv_from(&mut buffer).await.expect("recv");
        assert_eq!(u16::from_be_bytes([buffer[6], buffer[7]]), 0);
    }

    #[test]
    fn resolver_basenames_collapse_only_dev_tlds() {
        assert_eq!(resolver_basenames(&["api.postline.test".to_owned()]), vec!["postline.test"]);
        assert_eq!(
            resolver_basenames(&["dashboard.stacksjs.com".to_owned()]),
            vec!["dashboard.stacksjs.com"]
        );
        assert_eq!(resolver_basenames(&["localhost".to_owned()]), Vec::<String>::new());
    }
}
