#![allow(
    clippy::expect_used,
    clippy::unwrap_used,
    clippy::too_many_lines,
    clippy::too_many_arguments,
    clippy::needless_pass_by_value,
    clippy::similar_names,
    clippy::used_underscore_binding,
    clippy::uninlined_format_args,
    clippy::assert_is_empty,
    clippy::manual_assert_eq,
    clippy::bool_comparison,
    clippy::needless_raw_string_hashes,
    clippy::while_let_loop
)]
#![allow(dead_code, unreachable_pub)]

use std::io::{Read as _, Write as _};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Output, Stdio};
use std::time::{Duration, Instant};

pub const RPX_BIN: &str = env!("CARGO_BIN_EXE_rpx");

pub struct TempEnv {
    pub dir: tempfile::TempDir,
}

impl TempEnv {
    pub fn new() -> Self {
        let dir = tempfile::tempdir().expect("tempdir");
        Self { dir }
    }

    pub fn root(&self) -> &Path {
        self.dir.path()
    }

    pub fn rpx_dir(&self) -> PathBuf {
        self.root().join("rpx")
    }

    pub fn registry_dir(&self) -> PathBuf {
        self.rpx_dir().join("registry.d")
    }

    /// The persisted record, which keeps the fields the `sites` projection drops.
    pub fn record(&self, uid: &str) -> serde_json::Value {
        let path = self.registry_dir().join(format!("{uid}.json"));
        let raw =
            std::fs::read(&path).unwrap_or_else(|error| panic!("read {}: {error}", path.display()));
        serde_json::from_slice(&raw).expect("record json")
    }

    pub fn ssl_dir(&self) -> PathBuf {
        self.root().join("ssl")
    }

    pub fn command(&self) -> Command {
        let mut command = Command::new(RPX_BIN);
        command
            .env("HOME", self.root())
            .env("RPX_DIR", self.rpx_dir())
            .env("RPX_SSL_DIR", self.ssl_dir())
            .env("RPX_DAEMON_FOREGROUND", "0")
            .env_remove("RPX_DISABLE_DASHBOARD")
            .current_dir(self.root());
        command
    }

    pub fn run(&self, args: &[&str]) -> Output {
        self.command().args(args).output().expect("run rpx")
    }

    pub fn run_ok(&self, args: &[&str]) -> Output {
        let output = self.run(args);
        assert!(
            output.status.success(),
            "rpx {:?} failed\nstdout:\n{}\nstderr:\n{}",
            args,
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
        output
    }

    pub fn run_json(&self, args: &[&str]) -> serde_json::Value {
        let output = self.run_ok(args);
        serde_json::from_slice(&output.stdout).unwrap_or_else(|error| {
            panic!(
                "invalid JSON from rpx {:?}: {error}\n{}",
                args,
                String::from_utf8_lossy(&output.stdout)
            )
        })
    }

    pub fn run_fail(&self, args: &[&str]) -> String {
        let output = self.run(args);
        assert!(!output.status.success(), "rpx {:?} unexpectedly succeeded", args);
        let mut text = String::from_utf8_lossy(&output.stderr).into_owned();
        if !output.stdout.is_empty() {
            if !text.is_empty() {
                text.push('\n');
            }
            text.push_str(&String::from_utf8_lossy(&output.stdout));
        }
        text
    }
}

pub fn free_port() -> u16 {
    use std::sync::atomic::{AtomicUsize, Ordering};
    static NEXT: AtomicUsize = AtomicUsize::new(0);
    // Each test process owns a disjoint 16-port slice below the Linux
    // ephemeral range. The pid slot is a permutation modulo the available
    // slices so consecutive nextest worker pids (not just pid % 120) spread
    // across the range instead of colliding when hundreds of tests run in
    // parallel.
    const BASE: usize = 15_000;
    const END: usize = 32_000;
    const SLOT: usize = 16;
    const SLOTS: usize = (END - BASE) / SLOT;
    let pid_slot = (std::process::id() as usize).wrapping_mul(431) % SLOTS;
    let base = BASE + pid_slot * SLOT;
    for _ in 0..SLOT {
        let offset = NEXT.fetch_add(1, Ordering::Relaxed);
        if offset >= SLOT {
            break;
        }
        let port = u16::try_from(base + offset).expect("port");
        if let Ok(listener) = TcpListener::bind(("127.0.0.1", port)) {
            let bound = listener.local_addr().expect("addr").port();
            drop(listener);
            return bound;
        }
    }
    TcpListener::bind("127.0.0.1:0").expect("bind").local_addr().expect("addr").port()
}

pub fn wait_port(port: u16, timeout: Duration) -> bool {
    let deadline = Instant::now() + timeout;
    while Instant::now() < deadline {
        if TcpStream::connect(("127.0.0.1", port)).is_ok() {
            return true;
        }
        std::thread::sleep(Duration::from_millis(30));
    }
    false
}

pub struct ChildGuard {
    pub child: Child,
}

impl ChildGuard {
    pub fn spawn(mut command: Command) -> Self {
        let child = command.stdout(Stdio::null()).stderr(Stdio::null()).spawn().expect("spawn");
        Self { child }
    }

    pub fn stop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

impl Drop for ChildGuard {
    fn drop(&mut self) {
        self.stop();
    }
}

#[derive(Debug)]
pub struct HttpResponse {
    pub status: u16,
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
}

impl HttpResponse {
    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(key, _)| key.eq_ignore_ascii_case(name))
            .map(|(_, value)| value.as_str())
    }

    pub fn text(&self) -> String {
        String::from_utf8_lossy(&self.body).into_owned()
    }

    pub fn json(&self) -> serde_json::Value {
        serde_json::from_slice(&self.body).expect("json body")
    }
}

pub fn try_http_request(port: u16, request: &str) -> Result<HttpResponse, String> {
    try_http_request_to("127.0.0.1", port, request)
}

pub fn try_http_request_to(host: &str, port: u16, request: &str) -> Result<HttpResponse, String> {
    let mut stream = TcpStream::connect((host, port)).map_err(|error| error.to_string())?;
    stream.set_read_timeout(Some(Duration::from_secs(5))).map_err(|error| error.to_string())?;
    stream.write_all(request.as_bytes()).map_err(|error| error.to_string())?;
    let mut raw = Vec::new();
    stream.read_to_end(&mut raw).map_err(|error| error.to_string())?;
    if !raw.windows(4).any(|window| window == b"\r\n\r\n") {
        return Err("connection closed before a complete HTTP response".to_owned());
    }
    Ok(parse_response(&raw))
}

pub fn http_request(port: u16, request: &str) -> HttpResponse {
    try_http_request(port, request)
        .unwrap_or_else(|error| panic!("http request 127.0.0.1:{port}: {error}"))
}

pub fn parse_response(raw: &[u8]) -> HttpResponse {
    let split = raw.windows(4).position(|window| window == b"\r\n\r\n").expect("header end");
    let head = String::from_utf8_lossy(&raw[..split]);
    let mut lines = head.split("\r\n");
    let status = lines
        .next()
        .and_then(|line| line.split_whitespace().nth(1))
        .and_then(|code| code.parse::<u16>().ok())
        .expect("status");
    let headers: Vec<(String, String)> = lines
        .filter_map(|line| line.split_once(':'))
        .map(|(key, value)| (key.trim().to_owned(), value.trim().to_owned()))
        .collect();
    let mut body = raw[split + 4..].to_vec();
    if headers.iter().any(|(key, value)| {
        key.eq_ignore_ascii_case("transfer-encoding") && value.eq_ignore_ascii_case("chunked")
    }) {
        body = decode_chunked(&body);
    }
    HttpResponse { status, headers, body }
}

fn decode_chunked(mut input: &[u8]) -> Vec<u8> {
    let mut out = Vec::new();
    loop {
        let Some(pos) = input.windows(2).position(|w| w == b"\r\n") else { break };
        let size = usize::from_str_radix(
            String::from_utf8_lossy(&input[..pos]).split(';').next().unwrap_or("").trim(),
            16,
        )
        .unwrap_or(0);
        input = &input[pos + 2..];
        if size == 0 {
            break;
        }
        let take = size.min(input.len());
        out.extend_from_slice(&input[..take]);
        input = &input[take..];
        if input.starts_with(b"\r\n") {
            input = &input[2..];
        }
    }
    out
}

pub fn wait_file(path: &Path, timeout: Duration) -> bool {
    let deadline = Instant::now() + timeout;
    while Instant::now() < deadline {
        if path.is_file() {
            return true;
        }
        std::thread::sleep(Duration::from_millis(30));
    }
    false
}

pub fn python_http_server(dir: &Path) -> Command {
    let mut command = Command::new("python3");
    command.args(["-m", "http.server", "0", "--bind", "127.0.0.1"]).current_dir(dir);
    command
}

pub fn https_request(
    port: u16,
    sni: &str,
    ca_cert_path: &Path,
    request: &str,
) -> Result<HttpResponse, String> {
    https_request_to("127.0.0.1", port, sni, ca_cert_path, request)
}

pub fn https_request_to(
    connect_host: &str,
    port: u16,
    sni: &str,
    ca_cert_path: &Path,
    request: &str,
) -> Result<HttpResponse, String> {
    use rustls::pki_types::pem::PemObject as _;
    use std::sync::Arc;

    let mut roots = rustls::RootCertStore::empty();
    let ca_pem = std::fs::read(ca_cert_path).map_err(|error| error.to_string())?;
    for cert in rustls::pki_types::CertificateDer::pem_slice_iter(&ca_pem) {
        let cert = cert.map_err(|error| error.to_string())?;
        roots.add(cert).map_err(|error| error.to_string())?;
    }
    #[allow(deprecated)]
    let provider = Arc::new(rustls::crypto::ring::default_provider());
    let config = rustls::ClientConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .map_err(|error| error.to_string())?
        .with_root_certificates(roots)
        .with_no_client_auth();
    let server_name = rustls::pki_types::ServerName::try_from(sni.to_owned())
        .map_err(|error| error.to_string())?;
    let connection = rustls::ClientConnection::new(Arc::new(config), server_name)
        .map_err(|error| error.to_string())?;
    let stream = TcpStream::connect((connect_host, port)).map_err(|error| error.to_string())?;
    stream.set_read_timeout(Some(Duration::from_secs(5))).map_err(|error| error.to_string())?;
    let mut tls = rustls::StreamOwned::new(connection, stream);
    tls.write_all(request.as_bytes()).map_err(|error| error.to_string())?;
    let mut raw = Vec::new();
    tls.read_to_end(&mut raw).map_err(|error| error.to_string())?;
    Ok(parse_response(&raw))
}

pub fn wait_http(port: u16, host: &str, timeout: Duration) -> Option<HttpResponse> {
    let deadline = Instant::now() + timeout;
    while Instant::now() < deadline {
        if TcpStream::connect(("127.0.0.1", port)).is_ok() {
            let response = http_request(
                port,
                &format!("GET / HTTP/1.1\r\nHost: {host}\r\nConnection: close\r\n\r\n"),
            );
            if response.status != 404 || response.text().contains("no route") {
                return Some(response);
            }
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    None
}
