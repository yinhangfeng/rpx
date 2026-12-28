//! Discover HTTP listener ports owned by a managed service process tree.
//!
//! Most development servers either honor the route `portEnv` value or bind a fixed
//! default port (Vite defaults to `5173`). The runtime injects a port for the
//! former, then discovers the actual listening HTTP port for the latter instead
//! of waiting forever on the injected port.

use std::collections::{BTreeSet, HashMap, HashSet, VecDeque};
#[cfg(target_os = "linux")]
use std::path::Path;
use std::time::Duration;

#[cfg(target_os = "macos")]
use anyhow::bail;
use anyhow::{Context, Result};
use http_body_util::{BodyExt, Empty};
use hyper::Uri;
use hyper::client::conn::http1 as client_http1;
use hyper::header::{CONTENT_TYPE, HOST, LOCATION};
use hyper_util::rt::TokioIo;
use tokio::net::TcpStream;
use tokio::task::JoinSet;

/// Total budget for one classifying HTTP probe (`fetch` + abort in the baseline).
const PROBE_TIMEOUT: Duration = Duration::from_millis(1_500);

/// Delay before retrying a probe that failed to answer at all.
const PROBE_RETRY_DELAY: Duration = Duration::from_millis(150);

/// Maximum response-body prefix kept for the HTML sniff.
const PROBE_BODY_LIMIT: usize = 2_048;

/// Maximum redirects followed by one probe, matching common fetch defaults.
const PROBE_REDIRECT_LIMIT: usize = 20;

/// Coarse classification of what a listening port serves.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum UpstreamKind {
    /// Root document is HTML: the app the user wants to open.
    Web,
    /// Root answers JSON: an API-only backend.
    Json,
    /// Anything else (4xx/5xx, plain text, unknown): auxiliary server.
    Other,
}

impl UpstreamKind {
    /// Stable lowercase spelling used by the dashboard DTO.
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Self::Web => "web",
            Self::Json => "json",
            Self::Other => "other",
        }
    }
}

/// A listener port plus its classification.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct DiscoveredPort {
    /// Loopback port.
    pub port: u16,
    /// What the root document looked like.
    pub kind: UpstreamKind,
    /// False when every probe failed and this is a raw-listener fallback.
    pub probed: bool,
}

/// Discover live HTTP listener ports owned by `root_pid` or its descendants.
///
/// The returned ports are sorted and de-duplicated. Only listeners that answer
/// an HTTP request on loopback are included.
///
/// # Errors
///
/// Returns an error on unsupported platforms or when the process snapshot
/// cannot be collected.
#[cfg_attr(not(test), allow(dead_code))]
pub(crate) async fn discover_child_http_ports(root_pid: u32) -> Result<Vec<u16>> {
    Ok(discover_child_http_ports_detailed(root_pid)
        .await?
        .into_iter()
        .filter(|item| item.probed)
        .map(|item| item.port)
        .collect())
}

/// Every TCP listen port owned by a process tree, without an HTTP probe.
///
/// Pin ownership checks use this raw set: a port can be taken by another
/// process after a restart, and an HTTP probe alone cannot prove ownership.
///
/// # Errors
///
/// Returns an error on unsupported platforms or when the process snapshot
/// cannot be collected.
pub(crate) async fn discover_child_listen_ports(root_pid: u32) -> Result<Vec<u16>> {
    #[cfg(target_os = "linux")]
    let candidates =
        tokio::task::spawn_blocking(move || proc_listener_ports(root_pid, Path::new("/proc")))
            .await
            .context("port discovery task failed")?;
    #[cfg(target_os = "macos")]
    let candidates = lsof_listener_ports(root_pid).await?;
    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    let candidates: Vec<u16> = {
        let _ = root_pid;
        anyhow::bail!(
            "automatic upstream discovery is supported on Linux and macOS only; provide --upstream-port"
        )
    };
    Ok(candidates)
}

/// HTTP listeners owned by a process tree, with a classification.
///
/// A listener whose probe fails is kept as an unprobed `other` candidate when
/// *no* probe succeeded, so a busy dev server that times out is not mistaken
/// for "no listener at all". When at least one port answers, failed ports are
/// omitted, like the baseline's `discoverChildHttpPortsDetailed`.
///
/// # Errors
///
/// Returns an error on unsupported platforms or when the process snapshot
/// cannot be collected.
pub(crate) async fn discover_child_http_ports_detailed(
    root_pid: u32,
) -> Result<Vec<DiscoveredPort>> {
    let ports = discover_child_listen_ports(root_pid).await?;
    let mut tasks = JoinSet::new();
    for port in ports.iter().copied() {
        tasks.spawn(async move { (port, probe_and_retry(port).await) });
    }
    let mut found = Vec::new();
    while let Some(result) = tasks.join_next().await {
        let Ok((port, Some(probe))) = result else {
            continue;
        };
        found.push(DiscoveredPort { port, kind: classify_http_probe_answer(&probe), probed: true });
    }
    found.sort_by_key(|item| item.port);
    if found.is_empty() && !ports.is_empty() {
        return Ok(ports
            .into_iter()
            .map(|port| DiscoveredPort { port, kind: UpstreamKind::Other, probed: false })
            .collect());
    }
    Ok(found)
}

/// Retry one failed probe once after a short delay; a real HTTP answer is not
/// retried even when it classifies as `other`.
async fn probe_and_retry(port: u16) -> Option<HttpProbe> {
    if let Some(probe) = probe_http_detail(port).await {
        return Some(probe);
    }
    tokio::time::sleep(PROBE_RETRY_DELAY).await;
    probe_http_detail(port).await
}

/// What `GET /` on a candidate port answered after redirects.
#[derive(Debug, Clone, PartialEq, Eq)]
struct HttpProbe {
    status: u16,
    content_type: String,
    html: bool,
}

/// Classify one probe answer into an [`UpstreamKind`].
#[cfg_attr(not(test), allow(dead_code))]
pub(crate) fn classify_http_probe(
    probe_status: u16,
    content_type: &str,
    body: &[u8],
) -> UpstreamKind {
    let type_lower = content_type.to_ascii_lowercase();
    if (200..400).contains(&probe_status) {
        if type_lower.contains("text/html") || looks_like_html(body) {
            return UpstreamKind::Web;
        }
        if type_lower.contains("application/json") {
            return UpstreamKind::Json;
        }
    }
    UpstreamKind::Other
}

fn classify_http_probe_answer(probe: &HttpProbe) -> UpstreamKind {
    let type_lower = probe.content_type.to_ascii_lowercase();
    if (200..400).contains(&probe.status) {
        if type_lower.contains("text/html") || probe.html {
            return UpstreamKind::Web;
        }
        if type_lower.contains("application/json") {
            return UpstreamKind::Json;
        }
    }
    UpstreamKind::Other
}

/// Baseline HTML sniff: `<!doctype\s+html` or `<html[\s>]`, case-insensitive.
fn looks_like_html(body: &[u8]) -> bool {
    let text = String::from_utf8_lossy(body).to_ascii_lowercase();
    if let Some(at) = text.find("<!doctype") {
        let rest = text[at + "<!doctype".len()..].trim_start();
        if rest.starts_with("html") {
            return true;
        }
    }
    if let Some(at) = text.find("<html") {
        return text[at + "<html".len()..]
            .chars()
            .next()
            .is_none_or(|next| next.is_ascii_whitespace() || next == '>');
    }
    false
}

/// Probe a loopback port with an HTTP GET, following redirects within one
/// 1500ms budget. `None` means the port did not answer HTTP at all.
async fn probe_http_detail(port: u16) -> Option<HttpProbe> {
    let exchange = async move {
        let mut url = url::Url::parse(&format!("http://127.0.0.1:{port}/")).ok()?;
        for _ in 0..=PROBE_REDIRECT_LIMIT {
            let (status, content_type, body, location) = probe_once(&url).await?;
            if (300..400).contains(&status)
                && let Some(location) = location
                && let Ok(next) = url.join(&location)
            {
                url = next;
                continue;
            }
            return Some(HttpProbe { status, content_type, html: looks_like_html(&body) });
        }
        None
    };
    tokio::time::timeout(PROBE_TIMEOUT, exchange).await.ok().flatten()
}

/// One HTTP GET without redirect handling. Returns status, content type,
/// body prefix and `Location`.
async fn probe_once(url: &url::Url) -> Option<(u16, String, Vec<u8>, Option<String>)> {
    if url.scheme() != "http" {
        return None;
    }
    let host = url.host_str()?;
    let port = url.port_or_known_default()?;
    let stream = TcpStream::connect((host, port)).await.ok()?;
    let io = TokioIo::new(stream);
    let (mut sender, conn) = client_http1::handshake(io).await.ok()?;
    tokio::spawn(async move {
        let _ = conn.await;
    });
    let authority = match url.port() {
        Some(port) => format!("{host}:{port}"),
        None => host.to_owned(),
    };
    let target = match url.path() {
        "" => "/".to_owned(),
        path => match url.query() {
            Some(query) => format!("{path}?{query}"),
            None => path.to_owned(),
        },
    };
    let uri = Uri::try_from(target).ok()?;
    let request = hyper::Request::builder()
        .method(hyper::Method::GET)
        .uri(uri)
        .header(HOST, authority)
        .header("accept", "*/*")
        .header("connection", "close")
        .body(Empty::<bytes::Bytes>::new())
        .ok()?;
    let response = sender.send_request(request).await.ok()?;
    let status = response.status().as_u16();
    let content_type = response
        .headers()
        .get(CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .unwrap_or_default()
        .to_owned();
    let location =
        response.headers().get(LOCATION).and_then(|value| value.to_str().ok()).map(str::to_owned);
    let mut body = response.into_body();
    let mut prefix = Vec::new();
    while prefix.len() < PROBE_BODY_LIMIT {
        let Some(frame) = body.frame().await else {
            break;
        };
        let Ok(frame) = frame else {
            break;
        };
        if let Some(data) = frame.data_ref() {
            let take = data.len().min(PROBE_BODY_LIMIT - prefix.len());
            prefix.extend_from_slice(&data[..take]);
        }
    }
    Some((status, content_type, prefix, location))
}

/// Probe `127.0.0.1:<port>` with a minimal HTTP GET; any valid HTTP response
/// (including 4xx/5xx) means the port is an HTTP listener.
#[cfg_attr(not(test), allow(dead_code))]
async fn probe_http(port: u16) -> bool {
    probe_http_detail(port).await.is_some()
}

/// All listening TCP ports owned by the process tree rooted at `root_pid`,
/// parsed from a Linux `/proc` tree.
///
/// Unlike the TypeScript baseline, the listener set here excludes sockets that
/// the daemon itself already holds. Bun opens its listeners close-on-exec, so
/// the baseline never sees them in a child; `std::net::TcpListener` does not
/// guarantee that, and a non-CLOEXEC daemon socket inherited by the service
/// would otherwise be reported as the service's own port. This is a
/// Rust-runtime safeguard, not an extra product rule: the resulting candidate
/// set still contains exactly the service-owned listeners the baseline sees.
///
/// `proc_root` is a seam: production passes `/proc`, tests pass a synthesized
/// tree so the parsing rules can be exercised without depending on what the
/// machine happens to be listening on.
#[cfg(target_os = "linux")]
fn proc_listener_ports(root_pid: u32, proc_root: &Path) -> Vec<u16> {
    proc_listener_ports_excluding(root_pid, proc_root, std::process::id())
}

/// Same as [`proc_listener_ports`], with the tree whose sockets count as
/// inherited made explicit so a fixture can name the daemon it stands in for.
#[cfg(target_os = "linux")]
fn proc_listener_ports_excluding(
    root_pid: u32,
    proc_root: &Path,
    inherited_root_pid: u32,
) -> Vec<u16> {
    let inherited = socket_inodes_for_pid(inherited_root_pid, proc_root);
    let owned_inodes = owned_socket_inodes(root_pid, proc_root);
    let mut listeners: HashMap<String, u16> = HashMap::new();
    for table in ["tcp", "tcp6"] {
        let path = proc_root.join("net").join(table);
        let Ok(text) = std::fs::read_to_string(&path) else {
            continue;
        };
        listeners.extend(parse_proc_net_listeners(&text));
    }
    let mut ports = BTreeSet::new();
    for inode in owned_inodes {
        // A spawned child can inherit non-CLOEXEC listening sockets from the
        // daemon (or the daemon's parent). Those belong to the daemon, not the
        // managed service, so exclude every socket already held by this process.
        if inherited.contains(&inode) {
            continue;
        }
        if let Some(port) = listeners.get(&inode) {
            ports.insert(*port);
        }
    }
    ports.into_iter().collect()
}

/// PIDs of `root_pid` and descendants using `/proc/<pid>/task/*/children`.
#[cfg(target_os = "linux")]
fn descendant_pids(root_pid: u32, proc_root: &Path) -> Vec<u32> {
    let mut seen = HashSet::new();
    let mut queue = VecDeque::from([root_pid]);
    while let Some(pid) = queue.pop_front() {
        if !seen.insert(pid) {
            continue;
        }
        let task_dir = proc_root.join(pid.to_string()).join("task");
        let Ok(read_dir) = std::fs::read_dir(&task_dir) else {
            continue;
        };
        for entry in read_dir.flatten() {
            let children_path = entry.path().join("children");
            let Ok(raw) = std::fs::read_to_string(children_path) else {
                continue;
            };
            for child in raw.split_whitespace().filter_map(|value| value.parse::<u32>().ok()) {
                if !seen.contains(&child) {
                    queue.push_back(child);
                }
            }
        }
    }
    seen.into_iter().collect()
}

/// Socket inodes referenced by open file descriptors of one process.
#[cfg(target_os = "linux")]
fn socket_inodes_for_pid(pid: u32, proc_root: &Path) -> HashSet<String> {
    let mut inodes = HashSet::new();
    let fd_dir = proc_root.join(pid.to_string()).join("fd");
    let Ok(read_dir) = std::fs::read_dir(&fd_dir) else {
        return inodes;
    };
    for entry in read_dir.flatten() {
        let Ok(target) = std::fs::read_link(entry.path()) else {
            continue;
        };
        let Some(target) = target.to_str() else {
            continue;
        };
        if let Some(inode) =
            target.strip_prefix("socket:[").and_then(|value| value.strip_suffix(']'))
        {
            inodes.insert(inode.to_owned());
        }
    }
    inodes
}

/// Socket inodes referenced by open file descriptors in the process tree.
#[cfg(target_os = "linux")]
fn owned_socket_inodes(root_pid: u32, proc_root: &Path) -> HashSet<String> {
    let mut inodes = HashSet::new();
    for pid in descendant_pids(root_pid, proc_root) {
        inodes.extend(socket_inodes_for_pid(pid, proc_root));
    }
    inodes
}

/// Parse `local_address` inode/port pairs from `/proc/net/tcp` or `tcp6`.
#[cfg(target_os = "linux")]
fn parse_proc_net_listeners(text: &str) -> HashMap<String, u16> {
    let mut listeners = HashMap::new();
    for line in text.lines().skip(1) {
        let fields: Vec<&str> = line.split_whitespace().collect();
        if fields.len() < 10 || fields[3] != "0A" {
            continue;
        }
        let Some(port_hex) = fields[1].rsplit(':').next() else {
            continue;
        };
        let Ok(port) = u16::from_str_radix(port_hex, 16) else {
            continue;
        };
        listeners.insert(fields[9].to_owned(), port);
    }
    listeners
}

/// Descendant PIDs from `ps -axo pid=,ppid=` output.
#[cfg(any(target_os = "macos", test))]
fn descendant_pids_from_tree(root_pid: u32, tree: &str) -> HashSet<u32> {
    let mut children: HashMap<u32, Vec<u32>> = HashMap::new();
    for line in tree.lines() {
        let mut fields = line.split_whitespace();
        let (Some(pid_text), Some(parent_text)) = (fields.next(), fields.next()) else {
            continue;
        };
        let (Ok(child_pid), Ok(parent_pid)) = (pid_text.parse::<u32>(), parent_text.parse::<u32>())
        else {
            continue;
        };
        children.entry(parent_pid).or_default().push(child_pid);
    }
    let mut seen = HashSet::new();
    let mut queue = VecDeque::from([root_pid]);
    while let Some(pid) = queue.pop_front() {
        if !seen.insert(pid) {
            continue;
        }
        if let Some(kids) = children.get(&pid) {
            for kid in kids {
                if !seen.contains(kid) {
                    queue.push_back(*kid);
                }
            }
        }
    }
    seen
}

/// Listening ports from `lsof -F pn` output, restricted to `owned` PIDs.
#[cfg(any(target_os = "macos", test))]
fn parse_lsof_listeners(text: &str, owned: &HashSet<u32>) -> Vec<u16> {
    let mut ports = BTreeSet::new();
    let mut current: Option<u32> = None;
    for line in text.lines() {
        let mut chars = line.chars();
        let Some(tag) = chars.next() else {
            continue;
        };
        let value = chars.as_str();
        if tag == 'p' {
            current = value.parse::<u32>().ok();
        } else if tag == 'n'
            && current.is_some_and(|pid| owned.contains(&pid))
            && let Some(port) = value.rsplit(':').next().and_then(|port| port.parse::<u16>().ok())
        {
            ports.insert(port);
        }
    }
    ports.into_iter().collect()
}

#[cfg(target_os = "macos")]
async fn run_command(command: &str, args: &[String]) -> Result<String> {
    let output = tokio::process::Command::new(command)
        .args(args)
        .output()
        .await
        .with_context(|| format!("failed to run {command}"))?;
    let stdout = String::from_utf8_lossy(&output.stdout).into_owned();
    if output.status.success() || !stdout.is_empty() {
        return Ok(stdout);
    }
    bail!("{command} exited with status {}", output.status)
}

#[cfg(target_os = "macos")]
async fn lsof_listener_ports(root_pid: u32) -> Result<Vec<u16>> {
    let tree = run_command("ps", &["-axo".to_owned(), "pid=,ppid=".to_owned()]).await?;
    let owned = descendant_pids_from_tree(root_pid, &tree);
    if owned.is_empty() {
        return Ok(Vec::new());
    }
    let mut pids: Vec<String> = owned.iter().map(u32::to_string).collect();
    pids.sort();
    let args = vec![
        "-nP".to_owned(),
        "-iTCP".to_owned(),
        "-sTCP:LISTEN".to_owned(),
        "-a".to_owned(),
        "-p".to_owned(),
        pids.join(","),
        "-F".to_owned(),
        "pn".to_owned(),
    ];
    let stdout = run_command("lsof", &args).await.unwrap_or_default();
    let mut ports = parse_lsof_listeners(&stdout, &owned);
    // Exclude listeners inherited from the daemon/ancestors.
    let self_tree = run_command("ps", &["-axo".to_owned(), "pid=,ppid=".to_owned()]).await?;
    let self_owned = descendant_pids_from_tree(std::process::id(), &self_tree);
    if let Ok(self_stdout) = run_command(
        "lsof",
        &[
            "-nP".to_owned(),
            "-iTCP".to_owned(),
            "-sTCP:LISTEN".to_owned(),
            "-a".to_owned(),
            "-p".to_owned(),
            std::process::id().to_string(),
            "-F".to_owned(),
            "pn".to_owned(),
        ],
    )
    .await
    {
        let inherited = parse_lsof_listeners(&self_stdout, &self_owned);
        ports.retain(|port| !inherited.contains(port));
    }
    Ok(ports)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    #[cfg(any(target_os = "linux", target_os = "macos"))]
    #[tokio::test]
    async fn discovers_a_real_child_http_listener() {
        use std::io::{BufRead, BufReader};
        use std::process::{Command, Stdio};

        let script = r#"
import http.server
class Handler(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(200)
        self.end_headers()
        self.wfile.write(b"ok")
    def log_message(self, *args):
        pass
server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
print(server.server_address[1], flush=True)
server.serve_forever()
"#;
        let mut child = Command::new("python3")
            .args(["-c", script])
            .stdout(Stdio::piped())
            .spawn()
            .expect("spawn python http server");
        let mut reader = BufReader::new(child.stdout.take().expect("child stdout should be piped"));
        let mut line = String::new();
        reader.read_line(&mut line).expect("read child port");
        let port: u16 = line.trim().parse().expect("child should print its port");

        let ports = discover_child_http_ports(child.id()).await.expect("discover child ports");
        assert!(ports.contains(&port), "expected {port} in {ports:?}");

        let _ = child.kill();
        let _ = child.wait();
    }

    #[cfg(any(target_os = "linux", target_os = "macos"))]
    #[tokio::test]
    async fn probe_accepts_an_http_error_response() {
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.expect("bind");
        let port = listener.local_addr().expect("addr").port();
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.expect("accept");
            let mut buffer = [0u8; 256];
            let _ = socket.read(&mut buffer).await;
            socket
                .write_all(b"HTTP/1.1 500 Internal Server Error\r\nContent-Length: 0\r\n\r\n")
                .await
                .expect("write");
        });
        assert!(probe_http(port).await);
        server.await.expect("server task");
    }

    #[cfg(any(target_os = "linux", target_os = "macos"))]
    #[tokio::test]
    async fn probe_uses_one_1500ms_budget_for_the_whole_exchange() {
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.expect("bind");
        let port = listener.local_addr().expect("addr").port();
        let server = tokio::spawn(async move {
            let (_socket, _) = listener.accept().await.expect("accept");
            tokio::time::sleep(Duration::from_secs(2)).await;
        });
        let started = std::time::Instant::now();
        assert!(!probe_http(port).await);
        let elapsed = started.elapsed();
        server.abort();
        assert!(elapsed < Duration::from_millis(1_900), "probe took {elapsed:?}");
    }

    #[test]
    fn classifies_html_json_and_auxiliary_roots() {
        assert_eq!(classify_http_probe(200, "text/html; charset=utf-8", b""), UpstreamKind::Web);
        assert_eq!(
            classify_http_probe(200, "text/plain", b"<!DOCTYPE html><html>"),
            UpstreamKind::Web
        );
        assert_eq!(
            classify_http_probe(200, "application/json", br#"{"ok":true}"#),
            UpstreamKind::Json
        );
        assert_eq!(classify_http_probe(404, "text/html", b"<html>"), UpstreamKind::Other);
        assert_eq!(classify_http_probe(500, "text/html", b"<html>"), UpstreamKind::Other);
        assert_eq!(classify_http_probe(204, "text/plain", b"ok"), UpstreamKind::Other);
    }

    #[test]
    fn html_sniff_matches_the_baseline_regex() {
        assert!(looks_like_html(b"<!doctype   HTML>"));
        assert!(looks_like_html(b"<html lang=\"en\">"));
        assert!(looks_like_html(b"<HTML>"));
        assert!(!looks_like_html(b"<htmlx>"));
        assert!(!looks_like_html(b"not html"));
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn parse_proc_net_listeners_reads_listen_sockets_only() {
        let sample = "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n 0: 0100007F:1421 00000000:0000 0A 00000000:00000000 00:00000000 00000000 1000        0 4242 1 0 100 0 0 10 0\n 1: 0100007F:1422 00000000:0000 01 00000000:00000000 00:00000000 00000000 1000        0 4243 1 0 100 0 0 10 0\n";
        let listeners = parse_proc_net_listeners(sample);
        assert_eq!(listeners.get("4242"), Some(&0x1421));
        assert!(!listeners.contains_key("4243"));
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn proc_tree_discovers_descendant_sockets() {
        use std::os::unix::fs::symlink;

        let dir = tempfile::TempDir::new().expect("tempdir");
        let root = dir.path();
        std::fs::create_dir_all(root.join("net")).expect("net");
        std::fs::write(
            root.join("net").join("tcp"),
            "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n 0: 0100007F:1F90 00000000:0000 0A 00000000:00000000 00:00000000 00000000 1000 0 777 1 0\n",
        )
        .expect("tcp");
        std::fs::create_dir_all(root.join("100").join("task").join("100")).expect("task");
        std::fs::write(root.join("100").join("task").join("100").join("children"), "200\n")
            .expect("children");
        std::fs::create_dir_all(root.join("200").join("task").join("200")).expect("task");
        std::fs::write(root.join("200").join("task").join("200").join("children"), "")
            .expect("children");
        std::fs::create_dir_all(root.join("200").join("fd")).expect("fd");
        symlink("socket:[777]", root.join("200").join("fd").join("3")).expect("symlink");
        let ports = proc_listener_ports(100, root);
        assert_eq!(ports, vec![8080]);
    }

    /// Build a `/proc`-shaped fixture: `<root>/net/{tcp,tcp6}` plus one
    /// directory per pid with `fd/` symlinks and thread-level `children` files.
    #[cfg(target_os = "linux")]
    struct ProcFixture {
        dir: tempfile::TempDir,
    }

    #[cfg(target_os = "linux")]
    use std::fmt::Write as _;

    #[cfg(target_os = "linux")]
    impl ProcFixture {
        fn new() -> Self {
            let dir = tempfile::TempDir::new().expect("tempdir");
            std::fs::create_dir_all(dir.path().join("net")).expect("net");
            Self { dir }
        }

        fn root(&self) -> &Path {
            self.dir.path()
        }

        /// One socket table (`tcp` or `tcp6`) with `(inode, port, state)` rows.
        fn table(&self, name: &str, rows: &[(&str, u16, &str)]) {
            let mut text = String::from(
                "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n",
            );
            for (index, (inode, port, state)) in rows.iter().enumerate() {
                writeln!(
                    text,
                    " {index}: 0100007F:{port:04X} 00000000:0000 {state} 00000000:00000000 00:00000000 00000000 1000 0 {inode} 1 0"
                )
                .expect("format");
            }
            std::fs::write(self.root().join("net").join(name), text).expect("table");
        }

        /// One pid with a set of thread-level child lists and held socket inodes.
        fn pid(&self, pid: u32, tasks: &[&[u32]], sockets: &[&str]) {
            let task_dir = self.root().join(pid.to_string()).join("task");
            for (index, children) in tasks.iter().enumerate() {
                let tid = u32::try_from(index).expect("thread index") + pid;
                let thread = task_dir.join(tid.to_string());
                std::fs::create_dir_all(&thread).expect("thread");
                let list = children.iter().map(u32::to_string).collect::<Vec<_>>().join(" ");
                std::fs::write(thread.join("children"), list).expect("children");
            }
            let fd_dir = self.root().join(pid.to_string()).join("fd");
            std::fs::create_dir_all(&fd_dir).expect("fd");
            for (index, inode) in sockets.iter().enumerate() {
                std::os::unix::fs::symlink(
                    format!("socket:[{inode}]"),
                    fd_dir.join((index + 3).to_string()),
                )
                .expect("symlink");
            }
        }
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn proc_fixture_reads_tcp6_and_skips_non_listening_sockets() {
        let fixture = ProcFixture::new();
        // `01` is ESTABLISHED, `0A` is LISTEN.
        fixture.table("tcp", &[("700", 4000, "01")]);
        fixture.table("tcp6", &[("701", 5000, "0A"), ("702", 6000, "06")]);
        fixture.pid(1000, &[&[2000]], &[]);
        // The child holds three sockets: established, tcp6 LISTEN and TIME_WAIT.
        fixture.pid(2000, &[&[]], &["700", "701", "702"]);
        assert_eq!(proc_listener_ports_excluding(1000, fixture.root(), 9000), vec![5000]);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn proc_fixture_excludes_sockets_inherited_from_the_daemon() {
        let fixture = ProcFixture::new();
        fixture.table("tcp", &[("710", 4001, "0A"), ("711", 4002, "0A")]);
        // The daemon (standing in for `std::process::id()`) holds 710 and the
        // spawned child inherited it; only 711 is the service's own listener.
        fixture.pid(9000, &[&[]], &["710"]);
        fixture.pid(1000, &[&[2000]], &[]);
        fixture.pid(2000, &[&[]], &["710", "711"]);
        assert_eq!(proc_listener_ports_excluding(1000, fixture.root(), 9000), vec![4002]);
        // With no inherited holder the same tree reports both listeners, which
        // proves the exclusion above came from the inherited fd, not the table.
        assert_eq!(proc_listener_ports_excluding(1000, fixture.root(), 123_456), vec![4001, 4002]);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn proc_fixture_follows_thread_level_children() {
        let fixture = ProcFixture::new();
        fixture.table("tcp", &[("720", 4003, "0A")]);
        // The leader thread has no children; a worker thread spawned the service.
        fixture.pid(1000, &[&[], &[2000]], &[]);
        fixture.pid(2000, &[&[], &[3000]], &[]);
        fixture.pid(3000, &[&[]], &["720"]);
        assert_eq!(proc_listener_ports_excluding(1000, fixture.root(), 9000), vec![4003]);
    }

    #[test]
    fn parse_lsof_listeners_filters_pids_and_ports() {
        let owned = HashSet::from([10u32, 20]);
        let sample = "p10\nn127.0.0.1:5173\nn*:3000\np99\nn127.0.0.1:9999\np20\nn[::1]:8080\n";
        assert_eq!(parse_lsof_listeners(sample, &owned), vec![3000, 5173, 8080]);
        let tree = "1 0\n10 1\n20 10\n99 1\n";
        assert_eq!(descendant_pids_from_tree(1, tree), HashSet::from([1, 10, 20, 99]));
    }
}
