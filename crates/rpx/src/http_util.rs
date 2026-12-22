//! Shared HTTP helpers used by both the dedicated proxy and the shared gateway.
//!
//! Everything here is intentionally independent of any listener stack: pure
//! header/body/timeout/authorization helpers plus the upstream dialer.

use std::future::Future;
use std::net::SocketAddr;
use std::path::{Component, Path, PathBuf};
use std::pin::Pin;
use std::sync::Arc;
use std::task::{Context as TaskContext, Poll};
use std::time::Duration;

use anyhow::{Context, Result};
use base64::Engine as _;
use bytes::Bytes;
use http::{HeaderMap, HeaderName, HeaderValue, Request, Response, StatusCode};
use http_body_util::{BodyExt as _, Full, Limited, combinators::BoxBody};
use hyper::body::Incoming;
use hyper_util::rt::TokioIo;
use rpx_core::registry::AuthConfig;
use sha1::Digest as _;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio_rustls::TlsConnector;

/// Boxed response body.
pub(crate) type BoxError = Box<dyn std::error::Error + Send + Sync>;
/// Hyper response body type.
pub(crate) type RespBody = BoxBody<Bytes, BoxError>;

/// Default upstream TCP connect timeout.
const DEFAULT_CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
/// Default upstream request / response headers timeout.
const DEFAULT_REQUEST_TIMEOUT: Duration = Duration::from_secs(60);
/// Default TLS handshake timeout for incoming connections.
const DEFAULT_TLS_HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(10);
/// Default idle timeout between upstream response body frames.
const DEFAULT_RESPONSE_BODY_IDLE_TIMEOUT: Duration = Duration::from_secs(60);
/// WebSocket idle timeout between frames.
const DEFAULT_WS_IDLE_TIMEOUT: Duration = Duration::from_secs(300);
/// Maximum total lifetime of a tunneled WebSocket connection.
const DEFAULT_WS_TOTAL_TIMEOUT: Duration = Duration::from_secs(1800);
/// Default maximum request/response body size (100 MB).
const DEFAULT_MAX_BODY_SIZE: usize = 100 * 1024 * 1024;

/// Read a millisecond duration from an environment variable, when set and valid.
fn env_millis(var: &str) -> Option<Duration> {
    let raw = std::env::var(var).ok()?;
    let millis: u64 = raw.trim().parse().ok()?;
    Some(Duration::from_millis(millis))
}

/// Upstream connect timeout (overridable via `RPX_UPSTREAM_TIMEOUT` in milliseconds).
#[must_use]
pub(crate) fn connect_timeout() -> Duration {
    env_millis("RPX_UPSTREAM_TIMEOUT").unwrap_or(DEFAULT_CONNECT_TIMEOUT)
}

/// Upstream request/response headers timeout (overridable via `RPX_UPSTREAM_TIMEOUT`).
#[must_use]
pub(crate) fn request_timeout() -> Duration {
    env_millis("RPX_UPSTREAM_TIMEOUT").unwrap_or(DEFAULT_REQUEST_TIMEOUT)
}

/// TLS handshake timeout for incoming connections (overridable via
/// `RPX_TLS_HANDSHAKE_TIMEOUT` in milliseconds).
#[must_use]
pub(crate) fn tls_handshake_timeout() -> Duration {
    env_millis("RPX_TLS_HANDSHAKE_TIMEOUT").unwrap_or(DEFAULT_TLS_HANDSHAKE_TIMEOUT)
}

/// Idle timeout between upstream response body frames (overridable via
/// `RPX_RESPONSE_BODY_TIMEOUT` in milliseconds).
#[must_use]
pub(crate) fn response_body_idle_timeout() -> Duration {
    env_millis("RPX_RESPONSE_BODY_TIMEOUT").unwrap_or(DEFAULT_RESPONSE_BODY_IDLE_TIMEOUT)
}

/// Maximum permitted request/response body size (overridable via `RPX_MAX_REQUEST_BODY_SIZE`).
#[must_use]
pub(crate) fn max_body_size() -> usize {
    std::env::var("RPX_MAX_REQUEST_BODY_SIZE")
        .ok()
        .and_then(|raw| raw.trim().parse::<usize>().ok())
        .unwrap_or(DEFAULT_MAX_BODY_SIZE)
}

/// Length-prefixed constant-time byte comparison (no early exit on mismatch).
#[must_use]
pub(crate) fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (left, right) in a.iter().zip(b.iter()) {
        diff |= left ^ right;
    }
    diff == 0
}

/// Headers that must be preserved when tunneling a WebSocket 101 response.
pub(crate) fn is_ws_special_header(name: &HeaderName) -> bool {
    name == http::header::UPGRADE
        || name == http::header::CONNECTION
        || name.as_str().starts_with("sec-websocket-")
}

/// Build a full response body.
#[must_use]
pub(crate) fn full_body(body: impl Into<Bytes>) -> RespBody {
    Full::new(body.into()).map_err(|never| match never {}).boxed()
}

pub(crate) fn host_header(headers: &HeaderMap) -> String {
    headers
        .get(http::header::HOST)
        .and_then(|value| value.to_str().ok())
        .map(str::to_owned)
        .unwrap_or_default()
}

pub(crate) fn is_websocket_upgrade(request: &Request<Incoming>) -> bool {
    request
        .headers()
        .get(http::header::UPGRADE)
        .and_then(|value| value.to_str().ok())
        .is_some_and(|value| value.eq_ignore_ascii_case("websocket"))
}

pub(crate) fn is_forwarded_address_header(name: &HeaderName) -> bool {
    matches!(
        name.as_str(),
        "x-forwarded-for" | "x-forwarded-proto" | "x-forwarded-host" | "x-real-ip"
    )
}

pub(crate) fn insert_forwarded_headers(
    headers: &mut HeaderMap,
    forwarded_host: &str,
    peer: SocketAddr,
    is_https: bool,
) {
    let client_ip = peer.ip().to_string();
    if let Ok(value) = HeaderValue::from_str(&client_ip) {
        headers.insert(HeaderName::from_static("x-forwarded-for"), value.clone());
        headers.insert(HeaderName::from_static("x-real-ip"), value);
    }
    headers.insert(
        HeaderName::from_static("x-forwarded-proto"),
        HeaderValue::from_static(if is_https { "https" } else { "http" }),
    );
    if let Ok(value) = HeaderValue::from_str(forwarded_host) {
        headers.insert(HeaderName::from_static("x-forwarded-host"), value);
    }
}

/// Relay one direction of a tunneled WebSocket, enforcing idle and total timeouts.
pub(crate) async fn relay_tunnel<R, W>(mut reader: R, mut writer: W) -> std::io::Result<()>
where
    R: tokio::io::AsyncRead + Unpin,
    W: tokio::io::AsyncWrite + Unpin,
{
    let mut buf = vec![0u8; 8192];
    let total = tokio::time::sleep(DEFAULT_WS_TOTAL_TIMEOUT);
    tokio::pin!(total);
    loop {
        let read = tokio::time::timeout(DEFAULT_WS_IDLE_TIMEOUT, reader.read(&mut buf));
        tokio::select! {
            () = &mut total => break,
            result = read => {
                let n = match result {
                    Ok(Ok(n)) => n,
                    Ok(Err(error)) => return Err(error),
                    Err(_) => break,
                };
                if n == 0 {
                    break;
                }
                writer.write_all(&buf[..n]).await?;
                writer.flush().await?;
            }
        }
    }
    Ok(())
}

pub(crate) fn is_hop_by_hop(name: &HeaderName) -> bool {
    name == http::header::CONNECTION
        || name == http::header::PROXY_AUTHENTICATE
        || name == http::header::PROXY_AUTHORIZATION
        || name == http::header::TE
        || name == http::header::TRAILER
        || name == http::header::TRANSFER_ENCODING
        || name == http::header::UPGRADE
        || name.as_str() == "keep-alive"
}

/// Build a plain text response.
#[must_use]
pub(crate) fn text_response(status: StatusCode, body: String) -> Response<RespBody> {
    let mut response = Response::new(full_body(body));
    *response.status_mut() = status;
    response
        .headers_mut()
        .insert(http::header::CONTENT_TYPE, HeaderValue::from_static("text/plain; charset=utf-8"));
    response
}

/// Build an HTML response.
#[must_use]
pub(crate) fn html_response(status: StatusCode, body: String) -> Response<RespBody> {
    let mut response = Response::new(full_body(body));
    *response.status_mut() = status;
    response
        .headers_mut()
        .insert(http::header::CONTENT_TYPE, HeaderValue::from_static("text/html; charset=utf-8"));
    response
}

/// Build a JSON response.
#[must_use]
pub(crate) fn json_response(status: StatusCode, value: &serde_json::Value) -> Response<RespBody> {
    let body = serde_json::to_string_pretty(value).unwrap_or_else(|_| "{}".to_owned());
    let mut response = Response::new(full_body(body));
    *response.status_mut() = status;
    response.headers_mut().insert(
        http::header::CONTENT_TYPE,
        HeaderValue::from_static("application/json; charset=utf-8"),
    );
    response
}

/// Percent-decode a URI path component.
///
/// This only decodes `%XX` sequences and validates UTF-8; callers that serve
/// static files must additionally reject control characters, NUL bytes and
/// backslashes.
pub(crate) fn percent_decode(input: &str) -> Option<String> {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] == b'%' {
            let hex = input.get(index + 1..index + 3)?;
            let value = u8::from_str_radix(hex, 16).ok()?;
            out.push(value);
            index += 3;
        } else {
            out.push(bytes[index]);
            index += 1;
        }
    }
    String::from_utf8(out).ok()
}

pub(crate) fn auth_challenge(auth: &AuthConfig) -> HeaderValue {
    let realm = auth.realm.as_deref().unwrap_or("Restricted");
    let sanitized: String = realm
        .chars()
        .filter(|character| {
            !character.is_control()
                && (*character as u32) <= 0xFF
                && *character != '"'
                && *character != '\\'
        })
        .collect();
    HeaderValue::from_str(&format!("Basic realm=\"{sanitized}\", charset=\"UTF-8\""))
        .unwrap_or_else(|_| {
            HeaderValue::from_static("Basic realm=\"Restricted\", charset=\"UTF-8\"")
        })
}

/// Check a `Authorization` Basic header against inline credentials, the
/// `users[]` list and an optional htpasswd file.
///
/// `base_dir` resolves relative htpasswd paths; pass `None` when the listener
/// has no working directory context (relative paths then resolve against the
/// process working directory). Returns `true` when access is allowed,
/// including the case where no credentials are configured at all.
pub(crate) fn check_basic_auth(
    auth: &AuthConfig,
    headers: &HeaderMap,
    base_dir: Option<&Path>,
) -> bool {
    let mut users: std::collections::HashMap<String, String> = std::collections::HashMap::new();
    if let (Some(username), Some(password)) = (auth.username.as_deref(), auth.password.as_deref()) {
        users.insert(username.to_owned(), password.to_owned());
    }
    if let Some(items) = &auth.users {
        for item in items {
            if let (Some(username), Some(password)) =
                (item.username.as_deref(), item.password.as_deref())
            {
                users.insert(username.to_owned(), password.to_owned());
            }
        }
    }
    if let Some(file) = auth.htpasswd_file.as_deref() {
        let path = Path::new(file);
        let path = if path.is_absolute() {
            path.to_path_buf()
        } else {
            base_dir.map_or_else(|| path.to_path_buf(), |dir| dir.join(path))
        };
        if let Ok(content) = std::fs::read_to_string(path) {
            for line in content.lines() {
                let line = line.trim();
                if line.is_empty() || line.starts_with('#') {
                    continue;
                }
                if let Some((username, hash)) = line.split_once(':') {
                    users.insert(username.to_owned(), format!("htpasswd:{hash}"));
                }
            }
        }
    }
    if users.is_empty() {
        return true;
    }
    let Some(header) =
        headers.get(http::header::AUTHORIZATION).and_then(|value| value.to_str().ok())
    else {
        return false;
    };
    let Some(encoded) = header.strip_prefix("Basic ") else {
        return false;
    };
    if encoded.len() > 4096 {
        return false;
    }
    let Ok(decoded) = base64::engine::general_purpose::STANDARD.decode(encoded.trim()) else {
        return false;
    };
    let Ok(decoded) = String::from_utf8(decoded) else {
        return false;
    };
    let Some((username, password)) = decoded.split_once(':') else {
        return false;
    };
    let Some(stored) = users.get(username) else {
        return false;
    };
    if let Some(hash) = stored.strip_prefix("htpasswd:") {
        if let Some(sha) = hash.strip_prefix("{SHA}") {
            let digest = sha1::Sha1::digest(password.as_bytes());
            let expected = base64::engine::general_purpose::STANDARD.encode(digest);
            return constant_time_eq(expected.as_bytes(), sha.as_bytes());
        }
        return constant_time_eq(hash.as_bytes(), password.as_bytes());
    }
    constant_time_eq(stored.as_bytes(), password.as_bytes())
}

/// Collect upstream origins from a `from` value: a plain string, or an array
/// of strings / `{ "url": ... }` objects.
pub(crate) fn upstream_candidates(from: &serde_json::Value) -> Vec<String> {
    let mut out = Vec::new();
    match from {
        serde_json::Value::String(url) => out.push(url.clone()),
        serde_json::Value::Array(items) => {
            for item in items {
                if let Some(url) = item.as_str() {
                    out.push(url.to_owned());
                } else if let Some(url) = item.get("url").and_then(serde_json::Value::as_str) {
                    out.push(url.to_owned());
                }
            }
        }
        _ => {}
    }
    out
}

/// Redirect policy differences between the dedicated proxy and shared gateway.
///
/// Locked-down semantics:
/// - proxy forces `https://` on scheme-less targets and falls back to 302 when
///   an invalid redirect status is configured;
/// - gateway keeps `/...` targets relative and falls back to 301.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum RedirectMode {
    Proxy,
    Gateway,
}

/// Compute the redirect status and Location value under an explicit mode.
#[must_use]
pub(crate) fn redirect_parts(
    redirect: &rpx_core::registry::RedirectConfig,
    uri: &http::Uri,
    mode: RedirectMode,
) -> (StatusCode, String) {
    let target = redirect.target().unwrap_or("/");
    let preserve = redirect.preserve_path();
    let location = match mode {
        RedirectMode::Proxy => {
            let mut to = target.trim().to_owned();
            if !to.contains("://") {
                to = format!("https://{}", to.trim_start_matches('/'));
            }
            if preserve {
                let path = uri.path();
                let query = uri.query().map(|query| format!("?{query}")).unwrap_or_default();
                if path == "/" && query.is_empty() {
                    to
                } else {
                    format!(
                        "{}{}{}",
                        to.trim_end_matches('/'),
                        if path.starts_with('/') { path.to_owned() } else { format!("/{path}") },
                        query
                    )
                }
            } else {
                to
            }
        }
        RedirectMode::Gateway => {
            if target.starts_with('/') {
                target.to_owned()
            } else {
                let mut base = if target.contains("://") {
                    target.to_owned()
                } else {
                    format!("https://{target}")
                };
                if preserve {
                    base = format!(
                        "{}{}{}",
                        base.trim_end_matches('/'),
                        uri.path(),
                        uri.query().map(|query| format!("?{query}")).unwrap_or_default()
                    );
                }
                base
            }
        }
    };
    let fallback = match mode {
        RedirectMode::Proxy => StatusCode::FOUND,
        RedirectMode::Gateway => StatusCode::MOVED_PERMANENTLY,
    };
    let raw = u16::try_from(redirect.status()).unwrap_or(fallback.as_u16());
    let status = StatusCode::from_u16(raw).unwrap_or(fallback);
    (status, location)
}

/// Strict upstream origin parser shared by proxy and gateway.
///
/// Accepts full URLs (`http://host:port`, `https://host`) and plain
/// authorities (`host:port`, `host`, `host/path`). Invalid URLs are errors;
/// gateway callers may layer their legacy fallback on top.
pub(crate) fn parse_upstream_origin(origin: &str) -> Result<(String, String, u16)> {
    let origin = origin.trim();
    if origin.contains("://") {
        let url =
            url::Url::parse(origin).with_context(|| format!("invalid upstream url {origin:?}"))?;
        let scheme = url.scheme().to_owned();
        let host = url.host_str().unwrap_or("127.0.0.1").to_owned();
        let port = url.port_or_known_default().unwrap_or(if scheme == "https" { 443 } else { 80 });
        return Ok((scheme, host, port));
    }
    let authority = origin.split('/').next().unwrap_or(origin);
    if let Some((host, port)) = authority.rsplit_once(':')
        && let Ok(port) = port.parse::<u16>()
    {
        return Ok(("http".to_owned(), host.to_owned(), port));
    }
    Ok(("http".to_owned(), authority.to_owned(), 80))
}

/// Percent-decode a static path and reject NUL, controls, backslashes and
/// invalid UTF-8. Shared by both listeners.
pub(crate) fn decode_static_path(pathname: &str) -> Option<String> {
    let decoded = percent_decode(pathname)?;
    if decoded.bytes().any(|byte| byte < 0x20 || byte == 0x7f || byte == b'\\') {
        return None;
    }
    Some(decoded)
}

/// Strict static relative path sanitizer.
///
/// `..` segments are rejected (not popped) for both proxy and gateway; empty
/// and `.` segments are skipped. Callers still canonicalize under the base dir.
pub(crate) fn safe_static_relative(pathname: &str) -> Option<PathBuf> {
    let decoded = decode_static_path(pathname)?;
    let mut out = PathBuf::new();
    for segment in decoded.split('/') {
        if segment.is_empty() || segment == "." {
            continue;
        }
        if segment == ".." {
            return None;
        }
        out.push(segment);
    }
    Some(out)
}

/// True when any normal component starts with `.` except `.well-known`.
#[must_use]
pub(crate) fn has_hidden_static_segment(rel: &Path) -> bool {
    rel.components().any(|component| match component {
        Component::Normal(part) => {
            part.to_str().is_some_and(|part| part.starts_with('.') && part != ".well-known")
        }
        _ => false,
    })
}

/// Resolve a static directory against an optional service working directory.
#[must_use]
pub(crate) fn static_base_dir(dir: &str, cwd: Option<&Path>) -> PathBuf {
    let path = Path::new(dir);
    if path.is_absolute() {
        path.to_path_buf()
    } else {
        cwd.map_or_else(|| path.to_path_buf(), |cwd| cwd.join(path))
    }
}

/// Candidate lookup order for the dedicated proxy (tries exact file, directory
/// index, clean/flat `.html`, then SPA fallback).
#[must_use]
pub(crate) fn proxy_static_candidates(
    rel: &str,
    spa: bool,
    clean_urls: bool,
    style: &str,
) -> Vec<PathBuf> {
    let mut candidates = Vec::new();
    if rel.is_empty() {
        candidates.push(PathBuf::from("index.html"));
    } else {
        candidates.push(PathBuf::from(rel));
        candidates.push(PathBuf::from(rel).join("index.html"));
        if !rel.contains('.') && (clean_urls || style == "flat" || style == "clean") {
            candidates.push(PathBuf::from(format!("{rel}.html")));
            candidates.push(PathBuf::from(rel).join("index.html"));
        }
    }
    if spa {
        candidates.push(PathBuf::from("index.html"));
    }
    candidates
}

/// Candidate lookup options for the shared gateway.
#[derive(Debug, Clone, Copy)]
#[allow(clippy::struct_excessive_bools)]
pub(crate) struct GatewayStaticLookup<'a> {
    /// Decoded relative path.
    pub rel: &'a str,
    /// Request path ended with `/`.
    pub trailing_slash: bool,
    /// Last segment contains a file extension.
    pub has_extension: bool,
    /// SPA fallback enabled.
    pub spa: bool,
    /// Flat rewrite style.
    pub flat: bool,
}

/// Candidate lookup order for the shared gateway (branch-based: trailing slash
/// or empty -> directory index, extension -> exact file, flat -> `.html`,
/// otherwise directory index; optional SPA fallback).
#[must_use]
pub(crate) fn gateway_static_candidates(lookup: GatewayStaticLookup<'_>) -> Vec<PathBuf> {
    let GatewayStaticLookup { rel, trailing_slash, has_extension, spa, flat } = lookup;
    let mut candidates = Vec::new();
    if rel.is_empty() || trailing_slash {
        candidates.push(PathBuf::from(rel).join("index.html"));
    } else if has_extension {
        candidates.push(PathBuf::from(rel));
    } else if flat {
        candidates.push(PathBuf::from(format!("{rel}.html")));
    } else {
        candidates.push(PathBuf::from(rel).join("index.html"));
    }
    if spa {
        candidates.push(PathBuf::from("index.html"));
    }
    candidates
}

/// Insert content-type and optional cache-control headers for static files.
pub(crate) fn insert_static_headers(headers: &mut HeaderMap, file: &Path, max_age: u64) {
    let mime = mime_guess::from_path(file).first_or_octet_stream();
    if let Ok(value) = HeaderValue::from_str(mime.as_ref()) {
        headers.insert(http::header::CONTENT_TYPE, value);
    }
    if max_age > 0
        && let Ok(value) = HeaderValue::from_str(&format!("public, max-age={max_age}"))
    {
        headers.insert(http::header::CACHE_CONTROL, value);
    }
}

/// Stream an upstream body with both a maximum size and per-frame idle timeout.
///
/// The idle timer resets after every frame; if no frame arrives in time the
/// stream yields an error and terminates.
struct IdleBody<B> {
    inner: Pin<Box<B>>,
    timer: Pin<Box<tokio::time::Sleep>>,
    idle: Duration,
    done: bool,
}

impl<B> IdleBody<B> {
    fn new(inner: B, idle: Duration) -> Self {
        Self {
            inner: Box::pin(inner),
            timer: Box::pin(tokio::time::sleep(idle)),
            idle,
            done: false,
        }
    }
}

impl<B> hyper::body::Body for IdleBody<B>
where
    B: hyper::body::Body<Data = Bytes> + 'static,
    B::Error: Into<BoxError>,
{
    type Data = Bytes;
    type Error = BoxError;

    fn poll_frame(
        mut self: Pin<&mut Self>,
        cx: &mut TaskContext<'_>,
    ) -> Poll<Option<Result<hyper::body::Frame<Bytes>, BoxError>>> {
        if self.done {
            return Poll::Ready(None);
        }
        if self.timer.as_mut().poll(cx).is_ready() {
            self.done = true;
            return Poll::Ready(Some(Err(Box::new(std::io::Error::new(
                std::io::ErrorKind::TimedOut,
                "upstream response body idle timeout",
            )))));
        }
        match self.inner.as_mut().poll_frame(cx) {
            Poll::Ready(Some(Ok(frame))) => {
                let idle = self.idle;
                self.timer.as_mut().reset(tokio::time::Instant::now() + idle);
                Poll::Ready(Some(Ok(frame)))
            }
            Poll::Ready(Some(Err(error))) => {
                self.done = true;
                Poll::Ready(Some(Err(error.into())))
            }
            Poll::Ready(None) => {
                self.done = true;
                Poll::Ready(None)
            }
            Poll::Pending => Poll::Pending,
        }
    }
}

/// Stream an upstream body with both a maximum size and per-frame idle timeout.
///
/// The idle timer resets after every frame; if no frame arrives in time the
/// stream yields an error and terminates.
#[must_use]
pub(crate) fn bounded_idle_body(incoming: Incoming, max_bytes: usize, idle: Duration) -> RespBody {
    IdleBody::new(Limited::new(incoming, max_bytes), idle).boxed()
}

pub(crate) trait AsyncReadWrite:
    tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin + Send
{
}
impl<T: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin + Send> AsyncReadWrite for T {}

/// Boxed future returned by an upstream connector.
pub(crate) type UpstreamConnectFuture =
    Pin<Box<dyn Future<Output = Result<TokioIo<Box<dyn AsyncReadWrite>>>> + Send>>;

/// Async upstream dialer seam injected into proxy/gateway contexts.
pub(crate) trait UpstreamConnector: Send + Sync {
    /// Connect to an upstream HTTP or HTTPS origin.
    fn connect(
        &self,
        host: String,
        port: u16,
        tls: bool,
        server_name: String,
    ) -> UpstreamConnectFuture;
}

/// Default connector backed by `connect_upstream`.
#[derive(Debug, Clone, Copy, Default)]
pub(crate) struct DefaultUpstreamConnector;

impl UpstreamConnector for DefaultUpstreamConnector {
    fn connect(
        &self,
        host: String,
        port: u16,
        tls: bool,
        server_name: String,
    ) -> UpstreamConnectFuture {
        Box::pin(async move { connect_upstream(&host, port, tls, &server_name).await })
    }
}

pub(crate) async fn connect_upstream(
    host: &str,
    port: u16,
    tls: bool,
    server_name: &str,
) -> Result<TokioIo<Box<dyn AsyncReadWrite>>> {
    let stream = TcpStream::connect((host, port))
        .await
        .with_context(|| format!("connect upstream {host}:{port}"))?;
    if !tls {
        return Ok(TokioIo::new(Box::new(stream) as Box<dyn AsyncReadWrite>));
    }
    let mut roots = rustls::RootCertStore::empty();
    let native = rustls_native_certs::load_native_certs();
    for cert in native.certs {
        let _ = roots.add(cert);
    }
    let provider = crate::tls::crypto_provider();
    let config = rustls::ClientConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .context("client tls versions")?
        .with_root_certificates(roots)
        .with_no_client_auth();
    let server_name = rustls::pki_types::ServerName::try_from(server_name.to_owned())
        .context("invalid TLS server name")?;
    let tls_stream = TlsConnector::from(Arc::new(config))
        .connect(server_name, stream)
        .await
        .context("upstream TLS handshake")?;
    Ok(TokioIo::new(Box::new(tls_stream) as Box<dyn AsyncReadWrite>))
}

#[cfg(test)]
mod tests {
    use super::*;
    use http::HeaderName;
    use rpx_core::registry::AuthConfig;
    use serde_json::json;
    use tempfile::TempDir;

    fn auth_headers(value: &str) -> HeaderMap {
        let mut headers = HeaderMap::new();
        headers.insert(http::header::AUTHORIZATION, HeaderValue::from_str(value).expect("header"));
        headers
    }

    #[test]
    fn auth_challenge_sanitizes_realm_and_appends_charset() {
        let empty: AuthConfig = serde_json::from_value(json!({})).expect("auth");
        assert_eq!(auth_challenge(&empty), "Basic realm=\"Restricted\", charset=\"UTF-8\"");
        let realm: AuthConfig =
            serde_json::from_value(json!({"realm": "a\"b\\c\n\u{1f512}Zone"})).expect("auth");
        assert_eq!(auth_challenge(&realm), "Basic realm=\"abcZone\", charset=\"UTF-8\"");
    }

    #[test]
    fn forwarded_headers_are_authoritative_and_strip_client_supplied_copies() {
        let mut headers = HeaderMap::new();
        for name in ["x-forwarded-for", "x-forwarded-proto", "x-forwarded-host", "x-real-ip"] {
            headers.insert(HeaderName::from_static(name), HeaderValue::from_static("spoof"));
        }
        for name in ["x-forwarded-for", "x-forwarded-proto", "x-forwarded-host", "x-real-ip"] {
            assert!(is_forwarded_address_header(&HeaderName::from_static(name)));
            headers.remove(name);
        }
        let peer: SocketAddr = "203.0.113.7:5555".parse().expect("addr");
        insert_forwarded_headers(&mut headers, "public.test", peer, true);
        assert_eq!(headers["x-forwarded-for"], "203.0.113.7");
        assert_eq!(headers["x-real-ip"], "203.0.113.7");
        assert_eq!(headers["x-forwarded-proto"], "https");
        assert_eq!(headers["x-forwarded-host"], "public.test");
    }

    #[test]
    fn response_helpers_set_status_and_content_type() {
        let text = text_response(StatusCode::NOT_FOUND, "missing".to_owned());
        assert_eq!(text.status(), StatusCode::NOT_FOUND);
        assert_eq!(text.headers()[http::header::CONTENT_TYPE], "text/plain; charset=utf-8");
        let html = html_response(StatusCode::OK, "<h1>x</h1>".to_owned());
        assert_eq!(html.headers()[http::header::CONTENT_TYPE], "text/html; charset=utf-8");
        let json = json_response(StatusCode::CREATED, &json!({"a": 1}));
        assert_eq!(json.status(), StatusCode::CREATED);
        assert_eq!(json.headers()[http::header::CONTENT_TYPE], "application/json; charset=utf-8");
    }

    #[test]
    fn percent_decode_handles_hex_and_invalid_sequences() {
        assert_eq!(percent_decode("a%20b").as_deref(), Some("a b"));
        assert_eq!(percent_decode("%e4%b8%ad").as_deref(), Some("中"));
        assert_eq!(percent_decode("abc").as_deref(), Some("abc"));
        assert_eq!(percent_decode("%"), None);
        assert_eq!(percent_decode("%2"), None);
        assert_eq!(percent_decode("%gg"), None);
        assert_eq!(percent_decode("%ff"), None);
    }

    #[test]
    fn hop_by_hop_header_helper_covers_standard_headers() {
        for name in [
            "connection",
            "proxy-authenticate",
            "proxy-authorization",
            "te",
            "trailer",
            "transfer-encoding",
            "upgrade",
            "keep-alive",
        ] {
            let header = HeaderName::from_bytes(name.as_bytes()).expect("header");
            assert!(is_hop_by_hop(&header), "{name}");
        }
        assert!(!is_hop_by_hop(&http::header::HOST));
        assert!(!is_hop_by_hop(&http::header::CONTENT_TYPE));
    }

    #[test]
    fn auth_checks_basic_users_array_htpasswd_sha_and_failures() {
        let dir = TempDir::new().expect("tempdir");
        let sha = base64::engine::general_purpose::STANDARD.encode(sha1::Sha1::digest(b"secret"));
        std::fs::write(
            dir.path().join(".htpasswd"),
            format!("# comment\n\nhashuser:{{SHA}}{sha}\nplain:pass\n"),
        )
        .expect("write");
        let auth: AuthConfig = serde_json::from_value(json!({
            "username": "inline",
            "password": "inlinepass",
            "users": [{"username": "team", "password": "teampass"}],
            "htpasswdFile": ".htpasswd"
        }))
        .expect("auth");
        let base = Some(Path::new(dir.path()));
        let encode =
            |value: &str| base64::engine::general_purpose::STANDARD.encode(value.as_bytes());
        assert!(check_basic_auth(
            &auth,
            &auth_headers(&format!("Basic {}", encode("inline:inlinepass"))),
            base
        ));
        assert!(check_basic_auth(
            &auth,
            &auth_headers(&format!("Basic {}", encode("team:teampass"))),
            base
        ));
        assert!(check_basic_auth(
            &auth,
            &auth_headers(&format!("Basic {}", encode("hashuser:secret"))),
            base
        ));
        assert!(check_basic_auth(
            &auth,
            &auth_headers(&format!("Basic {}", encode("plain:pass"))),
            base
        ));
        for bad in [
            "Basic ".to_owned() + &encode("inline:wrong"),
            format!("Bearer {}", encode("inline:inlinepass")),
            "Basic !!!".to_owned(),
            format!("Basic {}", encode("inline")),
            format!("Basic {}", encode("unknown:x")),
        ] {
            assert!(!check_basic_auth(&auth, &auth_headers(&bad), base), "{bad}");
        }
        assert!(!check_basic_auth(&auth, &HeaderMap::new(), base));
        let empty: AuthConfig = serde_json::from_value(json!({})).expect("auth");
        assert!(check_basic_auth(&empty, &HeaderMap::new(), base));
        let missing_file: AuthConfig =
            serde_json::from_value(json!({"htpasswdFile": "missing"})).expect("auth");
        assert!(check_basic_auth(&missing_file, &HeaderMap::new(), base));
        let long = "Basic ".to_owned() + &"a".repeat(4100);
        assert!(!check_basic_auth(&auth, &auth_headers(&long), base));
    }

    #[test]
    fn upstream_candidates_collects_strings_and_url_objects() {
        assert_eq!(upstream_candidates(&json!("http://a:1")), ["http://a:1"]);
        assert_eq!(
            upstream_candidates(&json!(["http://a:1", {"url": "http://b:2"}, 3, {"no": 1}])),
            ["http://a:1", "http://b:2"]
        );
        assert_eq!(upstream_candidates(&json!({"url": "http://a"})).len(), 0);
    }

    #[test]
    fn redirect_parts_preserves_proxy_vs_gateway_policies() {
        let uri: http::Uri = "/old?q=1".parse().expect("uri");
        let relative: rpx_core::registry::RedirectConfig =
            serde_json::from_value(json!("/login")).expect("redirect");
        let (status, location) = redirect_parts(&relative, &uri, RedirectMode::Proxy);
        assert_eq!(status, StatusCode::MOVED_PERMANENTLY);
        assert_eq!(location, "https://login/old?q=1");
        let (status, location) = redirect_parts(&relative, &uri, RedirectMode::Gateway);
        assert_eq!(status, StatusCode::MOVED_PERMANENTLY);
        assert_eq!(location, "/login");

        let object: rpx_core::registry::RedirectConfig =
            serde_json::from_value(json!({"to": "example.test", "status": 302})).expect("redirect");
        let (status, location) = redirect_parts(&object, &uri, RedirectMode::Gateway);
        assert_eq!(status, StatusCode::FOUND);
        assert_eq!(location, "https://example.test/old?q=1");

        let bad: rpx_core::registry::RedirectConfig =
            serde_json::from_value(json!({"to": "https://example.test", "status": 99}))
                .expect("redirect");
        assert_eq!(redirect_parts(&bad, &uri, RedirectMode::Proxy).0, StatusCode::FOUND);
        assert_eq!(
            redirect_parts(&bad, &uri, RedirectMode::Gateway).0,
            StatusCode::MOVED_PERMANENTLY
        );
    }

    #[test]
    fn shared_upstream_and_static_candidates_lock_semantics() {
        assert_eq!(
            parse_upstream_origin("https://example.test").expect("parse"),
            ("https".to_owned(), "example.test".to_owned(), 443)
        );
        assert_eq!(
            parse_upstream_origin("127.0.0.1:3100/base").expect("parse"),
            ("http".to_owned(), "127.0.0.1".to_owned(), 3100)
        );
        assert!(parse_upstream_origin("http://[bad").is_err());

        let proxy = proxy_static_candidates("about", true, true, "clean");
        assert_eq!(
            proxy,
            vec![
                PathBuf::from("about"),
                PathBuf::from("about/index.html"),
                PathBuf::from("about.html"),
                PathBuf::from("about/index.html"),
                PathBuf::from("index.html"),
            ]
        );
        let gateway = gateway_static_candidates(GatewayStaticLookup {
            rel: "about",
            trailing_slash: false,
            has_extension: false,
            spa: true,
            flat: true,
        });
        assert_eq!(gateway, vec![PathBuf::from("about.html"), PathBuf::from("index.html")]);
        assert_eq!(safe_static_relative("/a/../b"), None);
        assert_eq!(safe_static_relative("/a//b/./c"), Some(PathBuf::from("a/b/c")));
    }

    #[tokio::test]
    async fn idle_body_times_out_when_a_frame_stalls() {
        struct StallingBody {
            sent_first: bool,
        }

        impl hyper::body::Body for StallingBody {
            type Data = Bytes;
            type Error = BoxError;

            fn poll_frame(
                mut self: Pin<&mut Self>,
                _cx: &mut TaskContext<'_>,
            ) -> Poll<Option<Result<hyper::body::Frame<Bytes>, BoxError>>> {
                if self.sent_first {
                    Poll::Pending
                } else {
                    self.sent_first = true;
                    Poll::Ready(Some(Ok(hyper::body::Frame::data(Bytes::from_static(b"ok")))))
                }
            }
        }

        let mut body =
            IdleBody::new(StallingBody { sent_first: false }, Duration::from_millis(25)).boxed();
        let first = body.frame().await.expect("first frame").expect("first ok");
        assert_eq!(first.into_data().expect("data"), Bytes::from_static(b"ok"));
        let started = std::time::Instant::now();
        let second = body.frame().await.expect("second frame result");
        assert!(second.is_err(), "stalled stream must yield an idle timeout error");
        assert!(started.elapsed() >= Duration::from_millis(15));
        assert!(body.frame().await.is_none(), "body terminates after timeout");
    }
}
