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
use std::time::{Duration, SystemTime};

use anyhow::{Context, Result};
use base64::Engine as _;
use bytes::Bytes;
use flate2::Compression;
use flate2::write::GzEncoder;
use http::{HeaderMap, HeaderName, HeaderValue, Request, Response, StatusCode, Uri};
use http_body::{Body as _, Frame};
use http_body_util::{BodyExt as _, Full, StreamBody, combinators::BoxBody};
use hyper::body::Incoming;
use hyper_util::client::legacy::Client;
use hyper_util::client::legacy::connect::{Connected, Connection};
use hyper_util::rt::{TokioExecutor, TokioIo};
use rpx_core::registry::AuthConfig;
use std::io::Write;

use subtle::ConstantTimeEq as _;
use tokio::net::TcpStream;
use tokio_rustls::TlsConnector;
use tokio_stream::StreamExt as _;
use tokio_stream::wrappers::ReceiverStream;
use tower_http::services::ServeFile;
use tower_service::Service;

/// Boxed response body.
pub(crate) type BoxError = Box<dyn std::error::Error + Send + Sync>;
/// Hyper response body type.
pub(crate) type RespBody = BoxBody<Bytes, BoxError>;

/// Boxed upstream stream (TCP or TLS).
pub(crate) type UpstreamIo = Box<dyn AsyncReadWrite>;

/// Hyper client that owns its connection pool, keyed by origin.
pub(crate) type PooledClient = Client<PoolConnector, RespBody>;

/// `hyper-util` connector adapter over the injectable upstream dialer.
#[derive(Clone)]
pub(crate) struct PoolConnector {
    inner: Arc<dyn UpstreamConnector>,
}

impl std::fmt::Debug for PoolConnector {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("PoolConnector").finish_non_exhaustive()
    }
}

impl PoolConnector {
    /// Wrap a dialer.
    pub(crate) fn new(inner: Arc<dyn UpstreamConnector>) -> Self {
        Self { inner }
    }
}

/// Local newtype around the boxed upstream stream; `Connection` is a foreign
/// trait, so the orphan rule requires a local wrapper. Inner `TokioIo` already
/// adapts the boxed Tokio stream to Hyper's `Read`/`Write`.
pub(crate) struct PooledIo(TokioIo<UpstreamIo>);

impl hyper::rt::Read for PooledIo {
    fn poll_read(
        self: Pin<&mut Self>,
        cx: &mut TaskContext<'_>,
        buf: hyper::rt::ReadBufCursor<'_>,
    ) -> Poll<std::io::Result<()>> {
        Pin::new(&mut self.get_mut().0).poll_read(cx, buf)
    }
}

impl hyper::rt::Write for PooledIo {
    fn poll_write(
        self: Pin<&mut Self>,
        cx: &mut TaskContext<'_>,
        buf: &[u8],
    ) -> Poll<std::io::Result<usize>> {
        Pin::new(&mut self.get_mut().0).poll_write(cx, buf)
    }

    fn poll_flush(self: Pin<&mut Self>, cx: &mut TaskContext<'_>) -> Poll<std::io::Result<()>> {
        Pin::new(&mut self.get_mut().0).poll_flush(cx)
    }

    fn poll_shutdown(self: Pin<&mut Self>, cx: &mut TaskContext<'_>) -> Poll<std::io::Result<()>> {
        Pin::new(&mut self.get_mut().0).poll_shutdown(cx)
    }
}

impl Connection for PooledIo {
    fn connected(&self) -> Connected {
        Connected::new()
    }
}

impl Service<Uri> for PoolConnector {
    type Response = PooledIo;
    type Error = anyhow::Error;
    type Future = Pin<Box<dyn Future<Output = Result<Self::Response>> + Send>>;

    fn poll_ready(&mut self, _cx: &mut TaskContext<'_>) -> Poll<Result<(), Self::Error>> {
        Poll::Ready(Ok(()))
    }

    fn call(&mut self, uri: Uri) -> Self::Future {
        let inner = Arc::clone(&self.inner);
        Box::pin(async move {
            let tls = uri.scheme_str() == Some("https");
            let host = uri.host().unwrap_or_default().to_owned();
            let port = uri.port_u16().unwrap_or(if tls { 443 } else { 80 });
            inner.connect(host.clone(), port, tls, host).await.map(PooledIo)
        })
    }
}

/// Build the pooled upstream client. The baseline `proxy-pool` keeps idle
/// sockets for 30 seconds; Hyper's legacy pool provides the same reuse and
/// idle eviction instead of a hand-written socket cache.
pub(crate) fn pooled_client(connector: Arc<dyn UpstreamConnector>) -> PooledClient {
    Client::builder(TokioExecutor::new())
        .pool_idle_timeout(Duration::from_secs(30))
        .pool_max_idle_per_host(256)
        .build(PoolConnector::new(connector))
}

/// Default TLS handshake timeout for incoming connections.
const DEFAULT_TLS_HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(10);
/// Default maximum request body size (100 MB). Response bodies are not size
/// bounded at the proxy boundary; only the per-frame idle timeout applies.
const DEFAULT_MAX_BODY_SIZE: usize = 100 * 1024 * 1024;

/// Read a millisecond duration from an environment variable, when set and valid.
fn env_millis(var: &str) -> Option<Duration> {
    let raw = std::env::var(var).ok()?;
    let millis: u64 = raw.trim().parse().ok()?;
    Some(Duration::from_millis(millis))
}

/// Upstream inactivity timeout in seconds from `RPX_UPSTREAM_TIMEOUT`.
///
/// Aligned with the TS baseline: `0` (the default) disables the timeout — rpx
/// commonly fronts dev servers doing SSE/HMR/long-poll, where an inactivity
/// timeout would sever legitimately-quiet streams. A non-zero value enables
/// both the connect and the request/response-headers bound.
#[must_use]
pub(crate) fn upstream_timeout() -> Option<Duration> {
    parse_upstream_timeout(std::env::var("RPX_UPSTREAM_TIMEOUT").ok().as_deref())
}

/// Parse `RPX_UPSTREAM_TIMEOUT` as seconds (`0`/invalid disables the timeout,
/// matching the TS baseline which parses seconds and treats `<= 0` as off).
fn parse_upstream_timeout(raw: Option<&str>) -> Option<Duration> {
    let secs: u64 = raw?.trim().parse().ok()?;
    (secs > 0).then(|| Duration::from_secs(secs))
}

/// Upstream connect timeout (`None` when disabled via `RPX_UPSTREAM_TIMEOUT=0`).
#[must_use]
pub(crate) fn connect_timeout() -> Option<Duration> {
    upstream_timeout()
}

/// Reclaim a checked-out upstream request that has seen no I/O for this long,
/// from the baseline `RPX_CHECKOUT_IDLE_MS`. Unset or `0` disables it.
#[must_use]
pub(crate) fn checkout_idle_timeout() -> Option<Duration> {
    env_millis("RPX_CHECKOUT_IDLE_MS").filter(|timeout| !timeout.is_zero())
}

/// Upstream request/response headers timeout (`None` when disabled). The
/// baseline arms `RPX_UPSTREAM_TIMEOUT` plus its checked-out reclaim.
#[must_use]
pub(crate) fn request_timeout() -> Option<Duration> {
    match (upstream_timeout(), checkout_idle_timeout()) {
        (Some(upstream), Some(checkout)) => Some(upstream.min(checkout)),
        (upstream, checkout) => upstream.or(checkout),
    }
}

/// TLS handshake timeout for incoming connections (overridable via
/// `RPX_TLS_HANDSHAKE_TIMEOUT` in milliseconds).
#[must_use]
pub(crate) fn tls_handshake_timeout() -> Duration {
    env_millis("RPX_TLS_HANDSHAKE_TIMEOUT").unwrap_or(DEFAULT_TLS_HANDSHAKE_TIMEOUT)
}

/// Idle timeout between upstream response body frames, overridable via
/// `RPX_RESPONSE_BODY_TIMEOUT` in milliseconds. Unset or `0` disables it, like
/// the baseline `RPX_UPSTREAM_TIMEOUT=0`: rpx fronts dev servers doing SSE/HMR
/// and long-poll, where an always-on inactivity bound would sever a
/// legitimately quiet stream.
#[must_use]
pub(crate) fn response_body_idle_timeout() -> Option<Duration> {
    env_millis("RPX_RESPONSE_BODY_TIMEOUT")
        .or_else(checkout_idle_timeout)
        .filter(|timeout| !timeout.is_zero())
}

/// Maximum permitted request body size (overridable via `RPX_MAX_REQUEST_BODY_SIZE`).
/// Response bodies are streamed without a byte cap (only the per-frame idle timeout).
#[must_use]
pub(crate) fn max_body_size() -> usize {
    parse_max_body_size(std::env::var("RPX_MAX_REQUEST_BODY_SIZE").ok().as_deref())
        .unwrap_or(DEFAULT_MAX_BODY_SIZE)
}

/// Parse `RPX_MAX_REQUEST_BODY_SIZE`; invalid values are a startup error like
/// the baseline (positive safe integer, nothing else).
pub(crate) fn parse_max_body_size(raw: Option<&str>) -> Option<usize> {
    let raw = raw?;
    let value = raw.trim().parse::<u64>().ok()?;
    if value == 0 || value > 9_007_199_254_740_991 {
        return None;
    }
    usize::try_from(value).ok()
}

/// Reject an invalid `RPX_MAX_REQUEST_BODY_SIZE` before listeners or state
/// files are touched.
pub(crate) fn validate_max_body_size() -> Result<()> {
    if let Ok(raw) = std::env::var("RPX_MAX_REQUEST_BODY_SIZE")
        && parse_max_body_size(Some(&raw)).is_none()
    {
        anyhow::bail!("RPX_MAX_REQUEST_BODY_SIZE must be a positive safe integer");
    }
    Ok(())
}

/// Length-prefixed constant-time byte comparison (no early exit on mismatch).
#[must_use]
pub(crate) fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    a.ct_eq(b).into()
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

/// Hostname without the port, as the baseline derives it from `new URL(...)`'s
/// `hostname` for `x-forwarded-host`. IPv6 literals keep their brackets.
#[must_use]
pub(crate) fn forwarded_host_name(headers: &HeaderMap) -> String {
    let host = host_header(headers);
    if host.starts_with('[')
        && let Some(end) = host.find(']')
    {
        return host[..=end].to_owned();
    }
    host.split(':').next().unwrap_or_default().to_owned()
}

/// Whether a host pattern is a wildcard (`*.example.com`).
pub(crate) fn is_wildcard_pattern(pattern: &str) -> bool {
    pattern.starts_with("*.")
}

/// Wildcard match: `*.example.com` matches `a.example.com` and `a.b.example.com`,
/// but NOT the bare apex `example.com` (the matched suffix must carry at least
/// one leading label).
pub(crate) fn matches_wildcard(hostname: &str, pattern: &str) -> bool {
    if !is_wildcard_pattern(pattern) {
        return false;
    }
    let suffix = pattern[1..].to_ascii_lowercase();
    let host = hostname.to_ascii_lowercase();
    host.len() > suffix.len() && host.ends_with(&suffix)
}

/// Exact case-insensitive match, or a wildcard suffix match.
pub(crate) fn host_pattern_matches(pattern: &str, hostname: &str) -> bool {
    pattern.eq_ignore_ascii_case(hostname) || matches_wildcard(hostname, pattern)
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
) {
    let client_ip = peer.ip().to_string();
    if let Ok(value) = HeaderValue::from_str(&client_ip) {
        headers.insert(HeaderName::from_static("x-forwarded-for"), value.clone());
        headers.insert(HeaderName::from_static("x-real-ip"), value);
    }
    // Aligned with the TS baseline: the proxy terminates TLS and is the first
    // hop, so `x-forwarded-proto` is always `https` regardless of the listener
    // scheme the client connected on.
    headers.insert(HeaderName::from_static("x-forwarded-proto"), HeaderValue::from_static("https"));
    if let Ok(value) = HeaderValue::from_str(forwarded_host) {
        headers.insert(HeaderName::from_static("x-forwarded-host"), value);
    }
}

/// Hop-by-hop headers that describe the single proxy hop and must not be
/// forwarded to (or copied from) the upstream.
pub(crate) fn is_hop_by_hop(name: &HeaderName) -> bool {
    matches!(
        name.as_str(),
        "connection"
            | "keep-alive"
            | "proxy-connection"
            | "proxy-authenticate"
            | "proxy-authorization"
            | "te"
            | "trailer"
            | "transfer-encoding"
            | "upgrade"
    )
}

/// Headers that must survive the WebSocket outbound filter so the transparent
/// upgrade handshake reaches the upstream intact: the upgrade directive
/// itself and the `Sec-WebSocket-*` handshake parameters.
pub(crate) fn is_ws_upgrade_header(name: &HeaderName) -> bool {
    name == http::header::UPGRADE
        || name == http::header::CONNECTION
        || name.as_str().starts_with("sec-websocket-")
}

/// Build a plain text response.
#[must_use]
pub(crate) fn text_response(status: StatusCode, body: String) -> Response<RespBody> {
    let mut response = Response::new(full_body(body));
    *response.status_mut() = status;
    response
        .headers_mut()
        .insert(http::header::CONTENT_TYPE, HeaderValue::from_static("text/plain;charset=utf-8"));
    response
}

/// Build a body-only response with no implicit `content-type`.
///
/// The baseline writes timeout/saturation envelopes as `new Response(string)`,
/// which Bun sends without a content-type header. Contrast [`text_response`],
/// whose `text/plain;charset=utf-8` mirrors `Response` only where the baseline
/// sets it explicitly (dashboard JSON errors, health payloads, ...).
#[must_use]
pub(crate) fn bare_text_response(status: StatusCode, body: &str) -> Response<RespBody> {
    let mut response = Response::new(full_body(Bytes::copy_from_slice(body.as_bytes())));
    *response.status_mut() = status;
    response
}

/// Build an HTML response. Panel/trust/splash HTML is never cached, matching
/// the baseline dashboard middleware (`cache-control: no-store`).
#[must_use]
pub(crate) fn html_response(status: StatusCode, body: String) -> Response<RespBody> {
    let mut response = Response::new(full_body(body));
    *response.status_mut() = status;
    response
        .headers_mut()
        .insert(http::header::CONTENT_TYPE, HeaderValue::from_static("text/html; charset=utf-8"));
    response
        .headers_mut()
        .insert(http::header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

/// Build a JSON response.
///
/// Every JSON body the baseline serves (console API, panel API, action and
/// dependency answers) is uncacheable; `json_response` carries that header so a
/// call site cannot forget it.
#[must_use]
pub(crate) fn json_response(status: StatusCode, value: &serde_json::Value) -> Response<RespBody> {
    // HTTP bodies are compact (`JSON.stringify`); only CLI stdout is pretty.
    let body = serde_json::to_string(value).unwrap_or_else(|_| "{}".to_owned());
    let mut response = Response::new(full_body(body));
    *response.status_mut() = status;
    response.headers_mut().insert(
        http::header::CONTENT_TYPE,
        HeaderValue::from_static("application/json; charset=utf-8"),
    );
    response
        .headers_mut()
        .insert(http::header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

/// Mark a response as uncacheable (the baseline's `NO_STORE_JSON`).
#[must_use]
pub(crate) fn no_store(mut response: Response<RespBody>) -> Response<RespBody> {
    response
        .headers_mut()
        .insert(http::header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

/// HTML-escape a value interpolated into markup (`& < > " '`).
#[must_use]
pub(crate) fn escape_html(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for ch in input.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#39;"),
            _ => out.push(ch),
        }
    }
    out
}

/// Build the clean-URL redirect `Location` for a `.html` request, keeping the
/// mount prefix and the query string. Aligned with the TS `cleanUrl`:
/// `/index.html` → `/`, `docs/index.html` → `/docs/`, `about.html` → `/about`.
#[must_use]
pub(crate) fn clean_url_location(mount: &str, rel: &str, query: Option<&str>) -> String {
    let mounted = mount.trim_end_matches('/');
    let clean = if rel.eq_ignore_ascii_case("index.html") {
        "/".to_owned()
    } else if let Some(stripped) =
        rel.strip_suffix("/index.html").or_else(|| rel.strip_suffix("/index.HTML"))
    {
        format!("/{stripped}/")
    } else if let Some(stripped) = rel.strip_suffix(".html").or_else(|| rel.strip_suffix(".HTML")) {
        format!("/{stripped}")
    } else {
        format!("/{rel}")
    };
    let mut location = format!("{mounted}{clean}");
    if location.is_empty() {
        location.push('/');
    }
    if let Some(query) = query {
        location.push('?');
        location.push_str(query);
    }
    location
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
        return verify_htpasswd_hash(password, hash);
    }
    constant_time_eq(stored.as_bytes(), password.as_bytes())
}

/// Verify a plaintext password against one htpasswd hash field: bcrypt,
/// Apache apr1 MD5, `{SHA}` SHA-1, or plaintext.
fn verify_htpasswd_hash(password: &str, hash: &str) -> bool {
    if hash.starts_with("$2a$") || hash.starts_with("$2b$") || hash.starts_with("$2y$") {
        let normalized;
        let hash = if let Some(rest) = hash.strip_prefix("$2y$") {
            normalized = format!("$2b${rest}");
            normalized.as_str()
        } else {
            hash
        };
        return bcrypt::verify(password, hash).unwrap_or(false);
    }
    if hash.starts_with("$apr1$") {
        return htauth::verify_password(password, hash).unwrap_or(false);
    }
    if let Some(expected) = hash.strip_prefix("{SHA}") {
        use sha1::{Digest, Sha1};
        let digest = Sha1::digest(password.as_bytes());
        let encoded = base64::engine::general_purpose::STANDARD.encode(digest);
        return constant_time_eq(encoded.as_bytes(), expected.as_bytes());
    }
    constant_time_eq(password.as_bytes(), hash.as_bytes())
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
///
/// Note on status codes: the TS baseline restricts redirects to
/// `301 | 302 | 307 | 308`; this Rust implementation deliberately keeps a
/// broader superset — any valid 1xx–5xx status is honored, falling back to the
/// mode default when the configured value cannot be parsed.
#[must_use]
pub(crate) fn redirect_parts(
    redirect: &rpx_core::registry::RedirectConfig,
    uri: &Uri,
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
                // TS `buildRedirectLocation`: when the request tail is the bare
                // root (`/`) with no query, the target keeps one trailing slash;
                // otherwise the request path + query are appended to the trimmed
                // target base.
                if path == "/" && query.is_empty() {
                    format!("{}/", to.trim_end_matches('/'))
                } else {
                    format!(
                        "{}{}{}",
                        to.trim_end_matches('/'),
                        if path.starts_with('/') { path.to_owned() } else { format!("/{path}") },
                        query
                    )
                }
            } else {
                to.trim_end_matches('/').to_owned()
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
                    let path = uri.path();
                    let query = uri.query().map(|query| format!("?{query}")).unwrap_or_default();
                    if path == "/" && query.is_empty() {
                        base = format!("{}/", base.trim_end_matches('/'));
                    } else {
                        base = format!("{}{}{}", base.trim_end_matches('/'), path, query);
                    }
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

/// Static relative path sanitizer, aligned with the TS `safeRelativePath`.
///
/// Decodes `%XX` (rejecting NUL, controls and backslashes), then normalizes
/// `..`/`.` segments the way `path.posix.normalize('/' + decoded)` does: a
/// leading root keeps the result rooted so traversal above the base is clamped
/// away rather than rejected outright. A filename may legitimately contain
/// `..` (e.g. a bundler chunk named `_...grid_.js`); only a literal residual
/// `..` segment after normalization is a safety violation.
pub(crate) fn safe_static_relative(pathname: &str) -> Option<PathBuf> {
    let decoded = decode_static_path(pathname)?;
    let mut out = PathBuf::new();
    for segment in decoded.split('/') {
        match segment {
            "" | "." => {}
            ".." => {
                out.pop();
            }
            other => out.push(other),
        }
    }
    if out.components().any(|component| match component {
        Component::Normal(part) => part == "..",
        _ => false,
    }) {
        return None;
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
#[cfg(test)]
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

/// Minimal extension → MIME map, aligned with the TS `contentTypeFor`.
/// Textual types carry `charset=utf-8`; binary assets do not.
pub(crate) fn content_type_for(file: &Path) -> &'static str {
    let ext =
        file.extension().and_then(|ext| ext.to_str()).unwrap_or_default().to_ascii_lowercase();
    match ext.as_str() {
        "html" | "htm" => "text/html; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "js" | "mjs" => "text/javascript; charset=utf-8",
        "json" | "map" => "application/json; charset=utf-8",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "avif" => "image/avif",
        "ico" => "image/x-icon",
        "woff" => "font/woff",
        "woff2" => "font/woff2",
        "ttf" => "font/ttf",
        "otf" => "font/otf",
        "eot" => "application/vnd.ms-fontobject",
        "txt" => "text/plain; charset=utf-8",
        "xml" => "application/xml; charset=utf-8",
        "pdf" => "application/pdf",
        "wasm" => "application/wasm",
        "mp4" => "video/mp4",
        "webm" => "video/webm",
        "mp3" => "audio/mpeg",
        "wav" => "audio/wav",
        _ => "application/octet-stream",
    }
}

/// One resolved static file, including the candidate path that selected it.
///
/// The candidate matters for MIME selection: a content-addressed symlink target
/// may have no useful extension, while the requested candidate does.
#[derive(Clone)]
pub(crate) struct StaticFileMeta {
    pub file: PathBuf,
    pub candidate: PathBuf,
    pub size: u64,
    pub modified: Option<SystemTime>,
    pub cache_control: String,
}

/// Serve one static file with the baseline's validators and range semantics.
///
/// `tower-http`'s [`ServeFile`] owns the file I/O and the 200/206 body stream;
/// this wrapper keeps rpx's observable headers and the baseline's stricter
/// `If-Range`/multi-range behavior.
pub(crate) async fn static_file_response<B>(
    request: &Request<B>,
    meta: StaticFileMeta,
) -> Result<Response<RespBody>> {
    let method = request.method();
    if method != http::Method::GET && method != http::Method::HEAD {
        let mut response = Response::new(full_body(Bytes::from_static(b"Method Not Allowed")));
        *response.status_mut() = StatusCode::METHOD_NOT_ALLOWED;
        response.headers_mut().insert(http::header::ALLOW, HeaderValue::from_static("GET, HEAD"));
        return Ok(response);
    }

    let (etag, last_modified) = static_validators(meta.size, meta.modified);
    if let Some(response) = static_not_modified(
        request,
        etag.as_deref(),
        last_modified.as_deref(),
        meta.modified,
        &meta.cache_control,
    ) {
        return Ok(response);
    }

    let byte_range = match request.headers().get(http::header::RANGE).and_then(|v| v.to_str().ok())
    {
        Some(value)
            if if_range_allows_partial(
                request.headers(),
                last_modified.as_deref(),
                meta.modified,
            ) =>
        {
            match parse_single_byte_range(value, meta.size) {
                ByteRange::Unsatisfiable => {
                    let mut response = Response::new(full_body(if method == http::Method::HEAD {
                        Bytes::new()
                    } else {
                        Bytes::from_static(b"Range Not Satisfiable")
                    }));
                    *response.status_mut() = StatusCode::RANGE_NOT_SATISFIABLE;
                    if let Ok(value) = HeaderValue::from_str(&format!("bytes */{}", meta.size)) {
                        response.headers_mut().insert(http::header::CONTENT_RANGE, value);
                    }
                    return Ok(response);
                }
                ByteRange::Partial { start, end } => Some((start, end)),
                ByteRange::Ignore => None,
            }
        }
        _ => None,
    };

    let mut serve_request =
        Request::builder().method(method.clone()).uri(request.uri().clone()).body(())?;
    if let Some((start, end)) = byte_range
        && let Ok(value) = HeaderValue::from_str(&format!("bytes={start}-{end}"))
    {
        serve_request.headers_mut().insert(http::header::RANGE, value);
    }

    let mut service = ServeFile::new(&meta.file);
    let served = service.try_call(serve_request).await.context("serve static file")?;
    if served.status() != StatusCode::OK && served.status() != StatusCode::PARTIAL_CONTENT {
        anyhow::bail!("static file service returned {}", served.status());
    }

    let content_type = static_content_type(&meta);
    let content_length = byte_range.map_or(meta.size, |(start, end)| end - start + 1);
    let headers = static_response_headers(
        &meta,
        content_type,
        content_length,
        etag,
        last_modified,
        byte_range,
    );
    let (parts, body) = served.into_parts();
    let mut response = Response::new(ServeFileBody::new(body).boxed());
    *response.status_mut() =
        if byte_range.is_some() { StatusCode::PARTIAL_CONTENT } else { StatusCode::OK };
    *response.version_mut() = parts.version;
    *response.headers_mut() = headers;
    Ok(response)
}

fn static_content_type(meta: &StaticFileMeta) -> &'static str {
    let candidate_type = content_type_for(&meta.candidate);
    if meta.candidate.extension().is_some() && candidate_type != "application/octet-stream" {
        candidate_type
    } else {
        content_type_for(&meta.file)
    }
}

fn static_validators(size: u64, modified: Option<SystemTime>) -> (Option<String>, Option<String>) {
    modified.map_or((None, None), |modified| {
        (
            Some(format!("W/\"{size:x}-{:x}\"", system_time_millis(modified))),
            Some(httpdate::fmt_http_date(modified)),
        )
    })
}

fn static_response_headers(
    meta: &StaticFileMeta,
    content_type: &str,
    content_length: u64,
    etag: Option<String>,
    last_modified: Option<String>,
    byte_range: Option<(u64, u64)>,
) -> HeaderMap {
    let mut headers = HeaderMap::new();
    if let Ok(value) = HeaderValue::from_str(content_type) {
        headers.insert(http::header::CONTENT_TYPE, value);
    }
    if content_type == "application/octet-stream"
        && let Some(name) = meta.file.file_name().and_then(|name| name.to_str())
        && let Ok(value) = HeaderValue::from_str(&format!("inline; filename=\"{name}\""))
    {
        headers.insert(http::header::CONTENT_DISPOSITION, value);
    }
    if let Ok(value) = HeaderValue::from_str(&meta.cache_control) {
        headers.insert(http::header::CACHE_CONTROL, value);
    }
    headers.insert(http::header::CONTENT_LENGTH, HeaderValue::from(content_length));
    headers.insert(http::header::ACCEPT_RANGES, HeaderValue::from_static("bytes"));
    if let Some(etag) = etag
        && let Ok(value) = HeaderValue::from_str(&etag)
    {
        headers.insert(http::header::ETAG, value);
    }
    if let Some(last_modified) = last_modified
        && let Ok(value) = HeaderValue::from_str(&last_modified)
    {
        headers.insert(http::header::LAST_MODIFIED, value);
    }
    if let Some((start, end)) = byte_range
        && let Ok(value) = HeaderValue::from_str(&format!("bytes {start}-{end}/{}", meta.size))
    {
        headers.insert(http::header::CONTENT_RANGE, value);
    }
    headers
}

fn static_not_modified<B>(
    request: &Request<B>,
    etag: Option<&str>,
    last_modified: Option<&str>,
    modified: Option<SystemTime>,
    cache_control: &str,
) -> Option<Response<RespBody>> {
    if let Some(if_none_match) =
        request.headers().get(http::header::IF_NONE_MATCH).and_then(|v| v.to_str().ok())
    {
        let matched = if_none_match.split(',').any(|tag| {
            let tag = tag.trim();
            tag == "*"
                || etag.is_some_and(|etag| {
                    tag == etag || etag.strip_prefix("W/").is_some_and(|strong| tag == strong)
                })
        });
        if matched {
            return Some(static_304(etag, last_modified, cache_control));
        }
        // RFC 9110: If-None-Match takes precedence over If-Modified-Since.
        return None;
    }
    let modified = modified?;
    let if_modified_since =
        request.headers().get(http::header::IF_MODIFIED_SINCE).and_then(|v| v.to_str().ok())?;
    let parsed = httpdate::parse_http_date(if_modified_since).ok()?;
    (system_time_millis(modified) / 1000 * 1000 <= system_time_millis(parsed))
        .then(|| static_304(etag, last_modified, cache_control))
}

fn static_304(
    etag: Option<&str>,
    last_modified: Option<&str>,
    cache_control: &str,
) -> Response<RespBody> {
    let mut response = Response::new(full_body(Bytes::new()));
    *response.status_mut() = StatusCode::NOT_MODIFIED;
    if let Some(etag) = etag
        && let Ok(value) = HeaderValue::from_str(etag)
    {
        response.headers_mut().insert(http::header::ETAG, value);
    }
    if let Some(last_modified) = last_modified
        && let Ok(value) = HeaderValue::from_str(last_modified)
    {
        response.headers_mut().insert(http::header::LAST_MODIFIED, value);
    }
    if let Ok(value) = HeaderValue::from_str(cache_control) {
        response.headers_mut().insert(http::header::CACHE_CONTROL, value);
    }
    bodyless_response(response)
}

fn if_range_allows_partial(
    headers: &HeaderMap,
    last_modified: Option<&str>,
    modified: Option<SystemTime>,
) -> bool {
    let Some(value) = headers.get(http::header::IF_RANGE).and_then(|v| v.to_str().ok()) else {
        return true;
    };
    let value = value.trim();
    if value.is_empty() {
        return true;
    }
    // The baseline only emits weak ETags; a strong comparison against them can
    // never succeed, so any entity-tag If-Range disables the partial response.
    if value.starts_with('"') || value.starts_with("W/\"") {
        return false;
    }
    if last_modified.is_some_and(|last_modified| value == last_modified) {
        return true;
    }
    let Some(modified) = modified else {
        return false;
    };
    let Ok(parsed) = httpdate::parse_http_date(value) else {
        return false;
    };
    system_time_millis(modified) / 1000 * 1000 == system_time_millis(parsed)
}

enum ByteRange {
    Ignore,
    Unsatisfiable,
    Partial { start: u64, end: u64 },
}

const JS_MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;

fn parse_single_byte_range(header: &str, size: u64) -> ByteRange {
    let trimmed = header.trim();
    let is_bytes_prefix =
        trimmed.get(..6).is_some_and(|prefix| prefix.eq_ignore_ascii_case("bytes="));
    if !is_bytes_prefix {
        return ByteRange::Ignore;
    }
    let spec = trimmed.get(6..).unwrap_or_default().trim();
    // Only a single byte range is supported; multi-range falls back to 200.
    if spec.is_empty() || spec.contains(',') {
        return ByteRange::Ignore;
    }
    let Some((start_str, end_str)) = spec.split_once('-') else {
        return ByteRange::Ignore;
    };
    let start_str = start_str.trim();
    let end_str = end_str.trim();
    if start_str.is_empty() && end_str.is_empty() {
        return ByteRange::Ignore;
    }
    if (!start_str.is_empty() && !start_str.bytes().all(|byte| byte.is_ascii_digit()))
        || (!end_str.is_empty() && !end_str.bytes().all(|byte| byte.is_ascii_digit()))
    {
        return ByteRange::Ignore;
    }
    if size == 0 {
        return ByteRange::Unsatisfiable;
    }
    if start_str.is_empty() {
        let Ok(suffix) = end_str.parse::<u64>() else {
            return ByteRange::Unsatisfiable;
        };
        if suffix == 0 || suffix > JS_MAX_SAFE_INTEGER {
            return ByteRange::Unsatisfiable;
        }
        return ByteRange::Partial { start: size.saturating_sub(suffix), end: size - 1 };
    }
    let Ok(start) = start_str.parse::<u64>() else {
        return ByteRange::Unsatisfiable;
    };
    if start > JS_MAX_SAFE_INTEGER {
        return ByteRange::Unsatisfiable;
    }
    if end_str.is_empty() {
        if start >= size {
            return ByteRange::Unsatisfiable;
        }
        return ByteRange::Partial { start, end: size - 1 };
    }
    let Ok(end_raw) = end_str.parse::<u64>() else {
        return ByteRange::Ignore;
    };
    if end_raw > JS_MAX_SAFE_INTEGER {
        return ByteRange::Ignore;
    }
    if end_raw < start {
        return ByteRange::Ignore;
    }
    if start >= size {
        return ByteRange::Unsatisfiable;
    }
    ByteRange::Partial { start, end: end_raw.min(size - 1) }
}

fn system_time_millis(time: SystemTime) -> u64 {
    time.duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |duration| u64::try_from(duration.as_millis()).unwrap_or(u64::MAX))
}

/// Adapter that makes `tower-http`'s non-`Sync` file body usable in rpx's
/// `BoxBody` responses. The mutex is never locked: `get_mut` gives exclusive
/// access through `&mut self`, and it only exists to satisfy the `Sync` bound.
struct ServeFileBody {
    inner: tokio::sync::Mutex<tower_http::services::fs::ServeFileSystemResponseBody>,
}

impl ServeFileBody {
    fn new(inner: tower_http::services::fs::ServeFileSystemResponseBody) -> Self {
        Self { inner: tokio::sync::Mutex::new(inner) }
    }
}

impl http_body::Body for ServeFileBody {
    type Data = Bytes;
    type Error = BoxError;

    fn poll_frame(
        self: Pin<&mut Self>,
        cx: &mut TaskContext<'_>,
    ) -> Poll<Option<Result<Frame<Self::Data>, Self::Error>>> {
        let this = self.get_mut();
        let inner = this.inner.get_mut();
        match Pin::new(inner).poll_frame(cx) {
            Poll::Ready(Some(Ok(frame))) => Poll::Ready(Some(Ok(frame))),
            Poll::Ready(Some(Err(error))) => Poll::Ready(Some(Err(Box::new(error)))),
            Poll::Ready(None) => Poll::Ready(None),
            Poll::Pending => Poll::Pending,
        }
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
    ) -> Poll<Option<Result<Frame<Bytes>, BoxError>>> {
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

/// Body wrapper that hides an upstream's known length so Hyper re-frames the
/// response with chunked transfer encoding, matching Bun's streamed `Response`.
struct UnknownLengthBody<B> {
    inner: B,
}

impl<B> hyper::body::Body for UnknownLengthBody<B>
where
    B: hyper::body::Body + Unpin,
{
    type Data = B::Data;
    type Error = B::Error;

    fn poll_frame(
        mut self: Pin<&mut Self>,
        cx: &mut TaskContext<'_>,
    ) -> Poll<Option<Result<Frame<Self::Data>, Self::Error>>> {
        Pin::new(&mut self.inner).poll_frame(cx)
    }

    fn is_end_stream(&self) -> bool {
        self.inner.is_end_stream()
    }

    fn size_hint(&self) -> http_body::SizeHint {
        http_body::SizeHint::default()
    }
}

/// Drop `content-length` and hide the body's exact size so the listener answers
/// with `transfer-encoding: chunked`, like the baseline's streamed proxy
/// Drop body-framing headers for HEAD/204/304 responses.
///
/// The baseline builds these as `new Response(null, { headers })`; Bun omits
/// `content-length`/`transfer-encoding` from the wire because there is no body.
pub(crate) fn bodyless_response<B>(mut response: Response<B>) -> Response<B> {
    response.headers_mut().remove(http::header::CONTENT_LENGTH);
    response.headers_mut().remove(http::header::TRANSFER_ENCODING);
    response
}

/// `Response`. Bodyless statuses and HEAD are handled by the caller.
#[must_use]
/// Match the baseline's response framing. Bun hands an HTTP/1.0 body with a
/// complete `content-length` back as one byte buffer, so it emits a
/// `content-length` response; streaming it here would add a chunked frame the
/// baseline never sends. Larger and HTTP/1.1 bodies stay streamed.
pub(crate) async fn framed_response_body(response: Response<RespBody>) -> Response<RespBody> {
    const MAX_BUFFERED: u64 = 8 * 1024 * 1024;
    let (parts, mut body) = response.into_parts();
    let content_length = parts
        .headers
        .get(http::header::CONTENT_LENGTH)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.parse::<u64>().ok());
    // An already-encoded upstream response whose declared length matches the
    // body exact size is passed through with `content-length` (the baseline
    // leaves encoded responses untouched and Bun reuses the known length);
    // responses compressed here are streamed and stay chunked.
    let buffered_transform = parts.headers.contains_key(http::header::CONTENT_ENCODING);
    if buffered_transform
        && content_length.is_some_and(|length| length <= MAX_BUFFERED)
        && body.size_hint().exact() == content_length
    {
        return Response::from_parts(parts, body);
    }
    if parts.version == http::Version::HTTP_10
        && content_length.is_some_and(|length| length <= MAX_BUFFERED)
    {
        // Mirror the baseline's buffered fast path: when the upstream body is
        // already readable together with the headers, Bun hands the bytes to
        // `Response` directly and the client sees `content-length`. Polling once
        // distinguishes that from a body that still has to arrive, which the
        // baseline streams (and therefore frames as chunked).
        // A loopback upstream usually writes headers and body in one go, but
        // hyper may still hand us the head frame first. Give the body a couple
        // of scheduler turns to become readable before deciding that the
        // baseline would have streamed it (as the slowed runtime fixture does).
        let mut first = {
            let waker = std::task::Waker::noop();
            let mut cx = TaskContext::from_waker(waker);
            Pin::new(&mut body).poll_frame(&mut cx)
        };
        for _ in 0..3 {
            if !matches!(first, Poll::Pending) {
                break;
            }
            tokio::task::yield_now().await;
            let waker = std::task::Waker::noop();
            let mut cx = TaskContext::from_waker(waker);
            first = Pin::new(&mut body).poll_frame(&mut cx);
        }
        match first {
            Poll::Ready(Some(Ok(frame))) => {
                let mut bytes = Vec::new();
                if let Some(data) = frame.data_ref() {
                    bytes.extend_from_slice(data);
                }
                match body.collect().await {
                    Ok(collected) => bytes.extend_from_slice(&collected.to_bytes()),
                    Err(_) => return bad_gateway_body(),
                }
                return Response::from_parts(
                    parts,
                    Full::new(Bytes::from(bytes)).map_err(|never| match never {}).boxed(),
                );
            }
            Poll::Ready(Some(Err(_))) => return bad_gateway_body(),
            Poll::Ready(None) => {
                return Response::from_parts(
                    parts,
                    Full::new(Bytes::new()).map_err(|never| match never {}).boxed(),
                );
            }
            Poll::Pending => {}
        }
    }
    streamed_response_body(Response::from_parts(parts, body))
}

fn bad_gateway_body() -> Response<RespBody> {
    let mut response = Response::new(
        Full::new(Bytes::from_static(b"Bad Gateway\n")).map_err(|never| match never {}).boxed(),
    );
    *response.status_mut() = StatusCode::BAD_GATEWAY;
    response
}

/// Pass a static route's upstream response through with its declared length.
///
/// The baseline's static proxy path returns the upstream `Response` directly,
/// so Bun keeps `content-length` when the upstream declared one. Managed routes
/// are wrapped in an activity `ReadableStream`, which loses the declared length
/// and is chunked by [`streamed_response_body`].
pub(crate) fn pass_through_response_body(response: Response<RespBody>) -> Response<RespBody> {
    let (parts, body) = response.into_parts();
    let Some(length) = parts
        .headers
        .get(http::header::CONTENT_LENGTH)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.parse::<u64>().ok())
    else {
        return streamed_response_body(Response::from_parts(parts, body));
    };
    if body.size_hint().exact() == Some(length) {
        Response::from_parts(parts, body)
    } else {
        streamed_response_body(Response::from_parts(parts, body))
    }
}

pub(crate) fn streamed_response_body(response: Response<RespBody>) -> Response<RespBody> {
    let (mut parts, body) = response.into_parts();
    parts.headers.remove(http::header::CONTENT_LENGTH);
    // The downstream client is HTTP/1.1 even when the upstream spoke 1.0; the
    // baseline emits a 1.1 response with `transfer-encoding: chunked` for a
    // streamed body. Keeping 1.0 here would close-delimit the body instead.
    parts.version = http::Version::HTTP_11;
    // An upstream `connection: close` is forwarded to the client. Without an
    // explicit frame hyper would honour it by close-delimiting the body, while
    // Bun still chunks an unknown-length stream. State the chunked frame so the
    // forwarded connection header cannot change the framing.
    if !parts.headers.contains_key(http::header::TRANSFER_ENCODING) {
        parts.headers.insert(http::header::TRANSFER_ENCODING, HeaderValue::from_static("chunked"));
    }
    Response::from_parts(parts, UnknownLengthBody { inner: body }.boxed())
}

/// Stream an upstream response body with only the per-frame idle timeout.
///
/// The response body is not size-bounded at the proxy boundary (the TS
/// baseline streams upstream bodies through without a 100 MB cap); the idle
/// timer resets after every frame and terminates the stream if no frame
/// arrives in time. Request bodies keep their own `Limited` bound at the
/// outbound call site.
#[must_use]
pub(crate) fn bounded_idle_body(incoming: Incoming, idle: Option<Duration>) -> RespBody {
    match idle {
        Some(idle) => IdleBody::new(incoming, idle).boxed(),
        None => incoming.map_err(|error| Box::new(error) as BoxError).boxed(),
    }
}

/// Response content-types worth compressing at the proxy boundary, aligned
/// with the TS `COMPRESSIBLE_RESPONSE_TYPES`.
const COMPRESSIBLE_RESPONSE_TYPES: &[&str] = &[
    "text/",
    "application/json",
    "application/javascript",
    "application/xml",
    "application/xhtml+xml",
    "application/rss+xml",
    "application/atom+xml",
    "application/manifest+json",
    "image/svg+xml",
];

/// Bodies smaller than this are passed through uncompressed.
const MIN_COMPRESSION_BYTES: u64 = 1024;

/// Whether the client accepts gzip, honoring `q` values: `gzip;q=0` is an
/// explicit refusal, and a wildcard only counts when gzip was not named
/// directly.
#[must_use]
pub(crate) fn accepts_gzip(header: Option<&str>) -> bool {
    let Some(header) = header else {
        return false;
    };
    let mut wildcard_quality: Option<f64> = None;
    for raw_part in header.split(',') {
        let mut parts = raw_part.trim().split(';');
        let Some(name) = parts.next() else {
            continue;
        };
        let name = name.trim().to_ascii_lowercase();
        if name != "gzip" && name != "*" && name != "*/*" {
            continue;
        }
        let mut quality = 1.0;
        for parameter in parts {
            let parameter = parameter.trim();
            if let Some(value) = parameter
                .strip_prefix("q=")
                .or_else(|| parameter.strip_prefix("Q="))
                .and_then(|value| value.trim().parse::<f64>().ok())
            {
                quality = value;
            }
        }
        if name == "gzip" {
            return quality.is_finite() && quality > 0.0;
        }
        wildcard_quality = Some(quality);
    }
    wildcard_quality.is_some_and(|quality| quality.is_finite() && quality > 0.0)
}

fn add_vary_accept_encoding(headers: &mut HeaderMap) {
    let has_accept_encoding =
        headers.get(http::header::VARY).and_then(|value| value.to_str().ok()).is_some_and(|vary| {
            vary.split(',').any(|item| item.trim().eq_ignore_ascii_case("accept-encoding"))
        });
    if has_accept_encoding {
        return;
    }
    match headers.get(http::header::VARY) {
        Some(existing) => {
            let mut value = existing.to_str().unwrap_or_default().to_owned();
            value.push_str(", Accept-Encoding");
            if let Ok(value) = HeaderValue::from_str(&value) {
                headers.insert(http::header::VARY, value);
            }
        }
        None => {
            headers.insert(http::header::VARY, HeaderValue::from_static("Accept-Encoding"));
        }
    }
}

/// Streaming gzip body aligned with the baseline's streaming
/// `CompressionStream('gzip')` pipeline: each upstream frame is emitted as
/// soon as it is compressed instead of buffering the whole response first.
/// Unlike WHATWG `CompressionStream`, Rust sync-flushes every frame, so the
/// first byte arrives earlier while the body carries a few extra bytes.
struct GzipBody {
    inner: RespBody,
    encoder: Option<GzEncoder<Vec<u8>>>,
    failed: bool,
}

impl GzipBody {
    fn new(inner: RespBody) -> Self {
        Self {
            inner,
            encoder: Some(GzEncoder::new(Vec::new(), Compression::default())),
            failed: false,
        }
    }
}

impl hyper::body::Body for GzipBody {
    type Data = Bytes;
    type Error = BoxError;

    fn poll_frame(
        self: Pin<&mut Self>,
        cx: &mut TaskContext<'_>,
    ) -> Poll<Option<Result<Frame<Self::Data>, Self::Error>>> {
        let this = self.get_mut();
        loop {
            if this.failed {
                return Poll::Ready(None);
            }
            match Pin::new(&mut this.inner).poll_frame(cx) {
                Poll::Pending => return Poll::Pending,
                Poll::Ready(Some(Ok(frame))) => {
                    let Some(data) = frame.data_ref() else {
                        continue;
                    };
                    if data.is_empty() {
                        continue;
                    }
                    let Some(encoder) = this.encoder.as_mut() else {
                        continue;
                    };
                    if let Err(error) = encoder.write_all(data).and_then(|()| encoder.flush()) {
                        this.failed = true;
                        this.encoder = None;
                        return Poll::Ready(Some(Err(Box::new(error))));
                    }
                    let compressed = std::mem::replace(
                        encoder.get_mut(),
                        Vec::with_capacity(data.len().max(1024)),
                    );
                    if compressed.is_empty() {
                        continue;
                    }
                    return Poll::Ready(Some(Ok(Frame::data(Bytes::from(compressed)))));
                }
                Poll::Ready(Some(Err(error))) => {
                    this.failed = true;
                    this.encoder = None;
                    return Poll::Ready(Some(Err(error)));
                }
                Poll::Ready(None) => {
                    let Some(encoder) = this.encoder.take() else {
                        return Poll::Ready(None);
                    };
                    return match encoder.finish() {
                        Ok(bytes) if bytes.is_empty() => Poll::Ready(None),
                        Ok(bytes) => Poll::Ready(Some(Ok(Frame::data(Bytes::from(bytes))))),
                        Err(error) => {
                            this.failed = true;
                            Poll::Ready(Some(Err(Box::new(error))))
                        }
                    };
                }
            }
        }
    }
}

/// Compress an upstream response at the proxy boundary when the app did not,
/// aligned with the TS `compressResponseForClient`.
///
/// Exemptions: HEAD, 204/206/304, an already encoded response, `no-transform`
/// cache control, Range requests, non-gzip clients, event streams,
/// non-compressible types, and bodies whose declared length is below
/// [`MIN_COMPRESSION_BYTES`]. The original `Content-Length`/`MD5`/`Digest`/
/// `Accept-Ranges` describe the untransformed representation and are dropped
/// after compression; a strong `ETag` is weakened to `W/...` like the baseline.
///
/// The response body is compressed incrementally as upstream frames arrive
/// (TS pipes through `CompressionStream('gzip')` instead of buffering). Rust
/// sync-flushes each frame, trading a few extra gzip bytes for an earlier
/// first byte than WHATWG's block-buffered `CompressionStream`.
pub(crate) fn compress_response(
    request_method: &http::Method,
    request_headers: &HeaderMap,
    mut response: Response<RespBody>,
) -> Response<RespBody> {
    let status = response.status();
    let headers = response.headers();
    let content_type = headers
        .get(http::header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .unwrap_or_default()
        .to_ascii_lowercase();
    let content_base = content_type.split(';').next().unwrap_or_default().trim();
    let declared_length = headers
        .get(http::header::CONTENT_LENGTH)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.parse::<u64>().ok());
    let cache_control = headers
        .get(http::header::CACHE_CONTROL)
        .and_then(|value| value.to_str().ok())
        .unwrap_or_default()
        .to_ascii_lowercase();

    let applies = *request_method != http::Method::HEAD
        && status != StatusCode::NO_CONTENT
        && status != StatusCode::PARTIAL_CONTENT
        && status != StatusCode::NOT_MODIFIED
        && !headers.contains_key(http::header::CONTENT_ENCODING)
        && !cache_control.contains("no-transform")
        && !request_headers.contains_key(http::header::RANGE)
        && accepts_gzip(
            request_headers
                .get(http::header::ACCEPT_ENCODING)
                .and_then(|value| value.to_str().ok()),
        )
        && content_base != "text/event-stream"
        && COMPRESSIBLE_RESPONSE_TYPES.iter().any(|prefix| content_type.starts_with(*prefix))
        && declared_length.is_none_or(|length| length >= MIN_COMPRESSION_BYTES);

    if !applies {
        return response;
    }

    let headers = response.headers_mut();
    headers.insert(http::header::CONTENT_ENCODING, HeaderValue::from_static("gzip"));
    add_vary_accept_encoding(headers);
    for doomed in [
        http::header::CONTENT_LENGTH,
        HeaderName::from_static("content-md5"),
        HeaderName::from_static("content-digest"),
        http::header::ACCEPT_RANGES,
    ] {
        headers.remove(doomed);
    }
    if let Some(etag) = headers
        .get(http::header::ETAG)
        .and_then(|value| value.to_str().ok())
        .map(str::trim)
        .filter(|value| !value.is_empty() && !value.starts_with("W/"))
        .and_then(|value| HeaderValue::from_str(&format!("W/{value}")).ok())
    {
        headers.insert(http::header::ETAG, etag);
    }
    let inner = std::mem::replace(response.body_mut(), full_body(Bytes::new()));
    *response.body_mut() = GzipBody::new(inner).boxed();
    response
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

/// Build a TS-compatible SSE log tail response: initial last `tail_lines`
/// lines, then appended contents, with `: connected` / `: ping` comments.
pub(crate) fn sse_log_response(log_path: PathBuf, tail_lines: usize) -> Response<RespBody> {
    use tokio::sync::mpsc;

    let (tx, rx) = mpsc::channel::<String>(128);
    tokio::spawn(async move {
        let send_line = |line: &str| {
            let cleaned = line.replace('\r', "");
            format!("data: {cleaned}\n\n")
        };
        if tx.send(": connected\n\n".to_owned()).await.is_err() {
            return;
        }
        let mut offset = 0u64;
        let mut sent_initial = false;
        let mut heartbeat = tokio::time::interval(Duration::from_secs(15));
        heartbeat.tick().await;
        loop {
            if !sent_initial {
                if let Ok(content) = tokio::fs::read(&log_path).await {
                    offset = u64::try_from(content.len()).unwrap_or(0);
                    let text = String::from_utf8_lossy(&content);
                    // The baseline splits the raw tail on `\n` and emits every
                    // segment, so a file ending in a newline produces one last
                    // empty frame. That empty frame is a real `<span>` in the
                    // panel's log region, so `lines()` (which drops it) is a
                    // structural difference on every crashed service.
                    let all: Vec<&str> = text.split_inclusive('\n').collect();
                    let start = all.len().saturating_sub(tail_lines);
                    let tail: String = all[start..].concat();
                    for segment in tail.split('\n') {
                        if tx.send(send_line(segment)).await.is_err() {
                            return;
                        }
                    }
                    sent_initial = true;
                }
            } else if let Ok(metadata) = tokio::fs::metadata(&log_path).await {
                let len = metadata.len();
                if len < offset {
                    offset = 0;
                }
                if len > offset
                    && let Ok(mut file) = tokio::fs::File::open(&log_path).await
                {
                    use tokio::io::{AsyncReadExt as _, AsyncSeekExt as _};
                    if file.seek(std::io::SeekFrom::Start(offset)).await.is_ok() {
                        let mut chunk = Vec::new();
                        if file.read_to_end(&mut chunk).await.is_ok() {
                            offset = len;
                            let text = String::from_utf8_lossy(&chunk);
                            // Raw chunk, split the same way as the initial tail.
                            for segment in text.split('\n') {
                                if tx.send(send_line(segment)).await.is_err() {
                                    return;
                                }
                            }
                        }
                    }
                }
            }
            tokio::select! {
                () = tokio::time::sleep(Duration::from_millis(250)) => {}
                _ = heartbeat.tick() => {
                    if tx.send(": ping\n\n".to_owned()).await.is_err() {
                        return;
                    }
                }
            }
        }
    });

    let stream =
        ReceiverStream::new(rx).map(|chunk| Ok::<_, BoxError>(Frame::data(Bytes::from(chunk))));
    let body = StreamBody::new(stream).boxed();
    let mut response = Response::new(body);
    response.headers_mut().insert(
        http::header::CONTENT_TYPE,
        HeaderValue::from_static("text/event-stream; charset=utf-8"),
    );
    response
        .headers_mut()
        .insert(http::header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response.headers_mut().insert(http::header::CONNECTION, HeaderValue::from_static("keep-alive"));
    response
}

#[cfg(test)]
mod tests {
    use super::*;
    use http::HeaderName;
    use rpx_core::registry::AuthConfig;
    use serde_json::json;
    use sha1::Digest as _;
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
        insert_forwarded_headers(&mut headers, "public.test", peer);
        assert_eq!(headers["x-forwarded-for"], "203.0.113.7");
        assert_eq!(headers["x-real-ip"], "203.0.113.7");
        // X-Forwarded-Proto is always `https` on the edge, matching the TS baseline.
        assert_eq!(headers["x-forwarded-proto"], "https");
        assert_eq!(headers["x-forwarded-host"], "public.test");
    }

    #[test]
    fn response_helpers_set_status_and_content_type() {
        let text = text_response(StatusCode::NOT_FOUND, "missing".to_owned());
        assert_eq!(text.status(), StatusCode::NOT_FOUND);
        assert_eq!(text.headers()[http::header::CONTENT_TYPE], "text/plain;charset=utf-8");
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
            "proxy-connection",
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
    fn ws_outbound_keeps_upgrade_directive_and_handshake_parameters() {
        // The transparent upgrade must reach the upstream: Connection/Upgrade
        // and every Sec-WebSocket-* header survive the hop-by-hop filter, while
        // proxy-connection/keep-alive/te/trailer/proxy-authorization are dropped.
        for name in [
            "connection",
            "upgrade",
            "sec-websocket-key",
            "sec-websocket-version",
            "sec-websocket-extensions",
        ] {
            let header = HeaderName::from_bytes(name.as_bytes()).expect("header");
            assert!(is_ws_upgrade_header(&header), "passthrough: {name}");
        }
        for name in [
            "proxy-connection",
            "keep-alive",
            "te",
            "trailer",
            "proxy-authorization",
            "proxy-authenticate",
        ] {
            let header = HeaderName::from_bytes(name.as_bytes()).expect("header");
            assert!(!is_ws_upgrade_header(&header), "filtered: {name}");
            assert!(is_hop_by_hop(&header), "hop-by-hop: {name}");
        }
    }

    #[test]
    fn auth_checks_basic_users_array_htpasswd_sha_and_failures() {
        let dir = TempDir::new().expect("tempdir");
        let sha = base64::engine::general_purpose::STANDARD.encode(sha1::Sha1::digest(b"secret"));
        let bcrypt = bcrypt::hash("secret", 4).expect("bcrypt");
        std::fs::write(
            dir.path().join(".htpasswd"),
            format!(
                "# comment\n\nhashuser:{{SHA}}{sha}\nplain:pass\napr1user:$apr1$abc123$i8aZw0pDl9Ea713mgwzXy1\nbcryptuser:{bcrypt}\n"
            ),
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
        assert!(check_basic_auth(
            &auth,
            &auth_headers(&format!("Basic {}", encode("apr1user:secret"))),
            base
        ));
        assert!(check_basic_auth(
            &auth,
            &auth_headers(&format!("Basic {}", encode("bcryptuser:secret"))),
            base
        ));
        assert!(!check_basic_auth(
            &auth,
            &auth_headers(&format!("Basic {}", encode("apr1user:wrong"))),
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
    fn max_body_size_rejects_zero_fractional_and_unsafe_values() {
        assert_eq!(parse_max_body_size(None), None);
        assert_eq!(parse_max_body_size(Some("65536")), Some(65536));
        for bad in ["0", "-1", "NaN", "Infinity", "1.5", "9007199254740992", ""] {
            assert_eq!(parse_max_body_size(Some(bad)), None, "{bad}");
        }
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
        let uri: Uri = "/old?q=1".parse().expect("uri");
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

        let bare: rpx_core::registry::RedirectConfig =
            serde_json::from_value(json!({"to": "https://example.test/", "preservePath": false}))
                .expect("redirect");
        assert_eq!(
            redirect_parts(&bare, &uri, RedirectMode::Proxy),
            (StatusCode::MOVED_PERMANENTLY, "https://example.test".to_owned())
        );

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
        // `..` segments normalize against a leading root (clamped away), not
        // rejected outright; only NUL/controls/backslash and malformed encoding
        // are unsafe. A bundler chunk name containing `..` is a valid asset.
        assert_eq!(safe_static_relative("/a/../b"), Some(PathBuf::from("b")));
        assert_eq!(safe_static_relative("/../a"), Some(PathBuf::from("a")));
        assert_eq!(safe_static_relative("/a//b/./c"), Some(PathBuf::from("a/b/c")));
        assert_eq!(safe_static_relative("/_...grid_.js"), Some(PathBuf::from("_...grid_.js")));
        assert_eq!(safe_static_relative("/a/%2e%2e/b"), Some(PathBuf::from("b")));
        assert_eq!(safe_static_relative("/a%5Cb"), None);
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
            ) -> Poll<Option<Result<Frame<Bytes>, BoxError>>> {
                if self.sent_first {
                    Poll::Pending
                } else {
                    self.sent_first = true;
                    Poll::Ready(Some(Ok(Frame::data(Bytes::from_static(b"ok")))))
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

    #[tokio::test]
    async fn sse_log_response_sets_headers_and_streams_initial_tail() {
        use http_body_util::BodyExt as _;
        let dir = TempDir::new().expect("tmp");
        let log = dir.path().join("site.log");
        std::fs::write(&log, "one\r\ntwo\nthree\n").expect("log");
        let mut response = sse_log_response(log, 2);
        assert_eq!(
            response.headers()[http::header::CONTENT_TYPE],
            "text/event-stream; charset=utf-8"
        );
        assert_eq!(response.headers()[http::header::CACHE_CONTROL], "no-store");
        let mut text = String::new();
        for _ in 0..3 {
            let frame = tokio::time::timeout(Duration::from_secs(2), response.body_mut().frame())
                .await
                .expect("frame timeout")
                .expect("frame")
                .expect("data");
            text.push_str(&String::from_utf8_lossy(frame.data_ref().expect("bytes")));
        }
        assert!(text.contains(": connected\n\n"), "{text}");
        assert!(text.contains("data: two\n\n"), "{text}");
        assert!(text.contains("data: three\n\n"), "{text}");
        assert!(!text.contains("data: one\n\n"), "{text}");
    }

    #[test]
    fn host_pattern_exact_and_longest_suffix_wildcard_match() {
        assert!(host_pattern_matches("api.example.com", "api.example.com"));
        assert!(host_pattern_matches("API.Example.COM", "api.example.com"));
        assert!(matches_wildcard("a.example.com", "*.example.com"));
        assert!(matches_wildcard("a.b.example.com", "*.example.com"));
        // Bare apex does not match a wildcard.
        assert!(!matches_wildcard("example.com", "*.example.com"));
        assert!(!matches_wildcard("notexample.com", "*.example.com"));
        // Longer (more specific) suffix wins over a broader one.
        assert!(matches_wildcard("deep.a.example.com", "*.a.example.com"));
        assert!(!matches_wildcard("other.test", "*.example.com"));
    }

    #[test]
    fn html_escaping_neutralizes_special_characters() {
        let nasty = "<script>alert(1)</script>&\"'";
        let html = escape_html(nasty);
        assert!(!html.contains('<') || html.contains("&lt;"));
        assert!(html.contains("&lt;script&gt;"));
        assert!(html.contains("&amp;"));
        assert!(html.contains("&quot;"));
        assert!(html.contains("&#39;"));
    }

    #[test]
    fn clean_url_location_keeps_mount_and_query() {
        assert_eq!(clean_url_location("", "index.html", None), "/");
        assert_eq!(clean_url_location("/app", "about.html", Some("x=1")), "/app/about?x=1");
        assert_eq!(clean_url_location("/app/", "docs/index.html", None), "/app/docs/");
        assert_eq!(clean_url_location("/", "page/index.HTML", None), "/page/");
        assert_eq!(clean_url_location("/", "FILE.HTML", None), "/FILE");
        assert_eq!(clean_url_location("/", "assets/app.js", None), "/assets/app.js");
    }

    #[test]
    fn accepts_gzip_parses_quality_and_wildcard() {
        assert!(accepts_gzip(Some("gzip")));
        assert!(accepts_gzip(Some("gzip, deflate")));
        assert!(accepts_gzip(Some("*/*")));
        assert!(accepts_gzip(Some("deflate, *;q=0.8")));
        assert!(!accepts_gzip(Some("gzip;q=0")));
        assert!(!accepts_gzip(Some("deflate")));
        assert!(!accepts_gzip(None));
        assert!(!accepts_gzip(Some("*;q=0")));
    }

    #[tokio::test]
    async fn compress_response_gzips_text_and_strips_invalidation_headers() {
        let payload = "hello rpx ".repeat(200);
        let mut response = Response::new(full_body(Bytes::from(payload.clone())));
        response.headers_mut().insert(
            http::header::CONTENT_TYPE,
            HeaderValue::from_static("text/html; charset=utf-8"),
        );
        response.headers_mut().insert(
            http::header::CONTENT_LENGTH,
            HeaderValue::from_str(&payload.len().to_string()).expect("content-length"),
        );
        response.headers_mut().insert(http::header::ETAG, HeaderValue::from_static("\"abc\""));
        let mut request_headers = HeaderMap::new();
        request_headers.insert(http::header::ACCEPT_ENCODING, HeaderValue::from_static("gzip"));

        let mut compressed = compress_response(&http::Method::GET, &request_headers, response);
        assert_eq!(compressed.headers()[http::header::CONTENT_ENCODING], "gzip");
        assert!(!compressed.headers().contains_key(http::header::CONTENT_LENGTH));
        assert_eq!(compressed.headers()[http::header::ETAG], "W/\"abc\"");
        assert!(compressed.headers().contains_key(http::header::VARY));

        let body = compressed.body_mut().collect().await.expect("body").to_bytes();
        let decoder = flate2::read::GzDecoder::new(&body[..]);
        let restored = std::io::read_to_string(decoder).expect("decode");
        assert_eq!(restored, payload);
    }

    #[tokio::test]
    async fn compress_response_skips_head_range_sse_and_already_encoded() {
        let make_response = |content_type: &str, encoding: Option<&str>| {
            let mut response = Response::new(full_body(Bytes::from("x".repeat(2000))));
            response.headers_mut().insert(
                http::header::CONTENT_TYPE,
                HeaderValue::from_str(content_type).expect("ct"),
            );
            if let Some(encoding) = encoding {
                response.headers_mut().insert(
                    http::header::CONTENT_ENCODING,
                    HeaderValue::from_str(encoding).expect("ce"),
                );
            }
            response
        };
        let mut request_headers = HeaderMap::new();
        request_headers.insert(http::header::ACCEPT_ENCODING, HeaderValue::from_static("gzip"));

        // HEAD requests are never compressed.
        let head = compress_response(
            &http::Method::HEAD,
            &request_headers,
            make_response("text/plain", None),
        );
        assert!(!head.headers().contains_key(http::header::CONTENT_ENCODING));

        // Range responses are passed through byte-for-byte.
        request_headers.insert(http::header::RANGE, HeaderValue::from_static("bytes=0-99"));
        let ranged = compress_response(
            &http::Method::GET,
            &request_headers,
            make_response("text/plain", None),
        );
        assert!(!ranged.headers().contains_key(http::header::CONTENT_ENCODING));
        request_headers.remove(http::header::RANGE);

        // Event streams keep their small frames.
        let sse = compress_response(
            &http::Method::GET,
            &request_headers,
            make_response("text/event-stream", None),
        );
        assert!(!sse.headers().contains_key(http::header::CONTENT_ENCODING));

        // Already encoded responses are untouched.
        let encoded = compress_response(
            &http::Method::GET,
            &request_headers,
            make_response("text/plain", Some("br")),
        );
        assert_eq!(encoded.headers()[http::header::CONTENT_ENCODING], "br");
    }

    #[tokio::test]
    async fn compress_response_streams_each_frame_and_preserves_weak_etags() {
        let (tx, rx) = tokio::sync::mpsc::channel::<Result<Frame<Bytes>, BoxError>>(4);
        let mut response = Response::new(StreamBody::new(ReceiverStream::new(rx)).boxed());
        response.headers_mut().insert(
            http::header::CONTENT_TYPE,
            HeaderValue::from_static("text/plain; charset=utf-8"),
        );
        response
            .headers_mut()
            .insert(http::header::ETAG, HeaderValue::from_static("W/\"already\""));
        let mut request_headers = HeaderMap::new();
        request_headers.insert(http::header::ACCEPT_ENCODING, HeaderValue::from_static("gzip"));

        let mut compressed = compress_response(&http::Method::GET, &request_headers, response);
        assert_eq!(compressed.headers()[http::header::ETAG], "W/\"already\"");

        tx.send(Ok(Frame::data(Bytes::from_static(b"first chunk ")))).await.expect("send");
        let frame = tokio::time::timeout(Duration::from_secs(1), compressed.body_mut().frame())
            .await
            .expect("compressed frame should not wait for the upstream to finish")
            .expect("frame")
            .expect("data");
        let mut bytes = Vec::new();
        bytes.extend_from_slice(frame.data_ref().expect("data frame"));

        // The first frame must already decode to the first plaintext chunk,
        // not just contain the gzip header, while the upstream is still open.
        let mut decoder = flate2::read::GzDecoder::new(&bytes[..]);
        let mut first = String::new();
        let _ = std::io::Read::read_to_string(&mut decoder, &mut first);
        assert_eq!(first, "first chunk ");

        tx.send(Ok(Frame::data(Bytes::from_static(b"second chunk")))).await.expect("send");
        drop(tx);
        let rest = compressed.body_mut().collect().await.expect("body").to_bytes();
        bytes.extend_from_slice(&rest);

        let decoder = flate2::read::GzDecoder::new(&bytes[..]);
        let restored = std::io::read_to_string(decoder).expect("decode");
        assert_eq!(restored, "first chunk second chunk");
    }

    #[tokio::test]
    async fn pooled_client_reuses_idle_connections() {
        use std::sync::atomic::{AtomicUsize, Ordering};

        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.expect("bind");
        let addr = listener.local_addr().expect("addr");
        let accepts = Arc::new(AtomicUsize::new(0));
        let counter = Arc::clone(&accepts);
        tokio::spawn(async move {
            loop {
                let Ok((stream, _)) = listener.accept().await else { break };
                counter.fetch_add(1, Ordering::SeqCst);
                tokio::spawn(async move {
                    let service = hyper::service::service_fn(|_request| async {
                        Ok::<_, std::convert::Infallible>(Response::new(Full::new(
                            Bytes::from_static(b"ok"),
                        )))
                    });
                    let _ = hyper::server::conn::http1::Builder::new()
                        .serve_connection(TokioIo::new(stream), service)
                        .await;
                });
            }
        });

        let client = pooled_client(Arc::new(DefaultUpstreamConnector));
        for _ in 0..3 {
            let request = Request::builder()
                .uri(format!("http://{addr}/"))
                .header(http::header::CONNECTION, "keep-alive")
                .body(
                    Full::new(Bytes::new()).map_err(|never| -> BoxError { match never {} }).boxed(),
                )
                .expect("request");
            let response = client.request(request).await.expect("response");
            let body = response.into_body().collect().await.expect("body").to_bytes();
            assert_eq!(&body[..], b"ok");
        }
        assert_eq!(accepts.load(Ordering::SeqCst), 1, "three requests must share one socket");
    }

    fn static_meta(dir: &TempDir, name: &str, content: &[u8]) -> StaticFileMeta {
        let file = dir.path().join(name);
        std::fs::write(&file, content).expect("write static fixture");
        let metadata = std::fs::metadata(&file).expect("metadata");
        StaticFileMeta {
            file: file.clone(),
            candidate: file,
            size: metadata.len(),
            modified: metadata.modified().ok(),
            cache_control: "no-cache".to_owned(),
        }
    }

    fn static_request(method: http::Method, headers: &[(&str, &str)]) -> Request<()> {
        let mut builder = Request::builder().method(method).uri("/asset.txt");
        for (name, value) in headers {
            builder = builder.header(*name, *value);
        }
        builder.body(()).expect("static request")
    }

    async fn static_body(response: Response<RespBody>) -> Bytes {
        response.into_body().collect().await.expect("body").to_bytes()
    }

    #[tokio::test]
    async fn static_file_serves_head_and_single_ranges() {
        let dir = TempDir::new().expect("tempdir");
        let meta = static_meta(&dir, "asset.txt", b"0123456789");

        let response = static_file_response(&static_request(http::Method::GET, &[]), meta.clone())
            .await
            .expect("get");
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(response.headers()[http::header::CONTENT_LENGTH], "10");
        assert_eq!(response.headers()[http::header::ACCEPT_RANGES], "bytes");
        assert!(response.headers()[http::header::ETAG].to_str().unwrap_or("").starts_with("W/"));
        assert_eq!(&static_body(response).await[..], b"0123456789");

        let response = static_file_response(&static_request(http::Method::HEAD, &[]), meta.clone())
            .await
            .expect("head");
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(response.headers()[http::header::CONTENT_LENGTH], "10");
        assert!(static_body(response).await.is_empty());

        let response = static_file_response(
            &static_request(http::Method::GET, &[("range", "bytes=2-5")]),
            meta.clone(),
        )
        .await
        .expect("range");
        assert_eq!(response.status(), StatusCode::PARTIAL_CONTENT);
        assert_eq!(response.headers()[http::header::CONTENT_LENGTH], "4");
        assert_eq!(response.headers()[http::header::CONTENT_RANGE], "bytes 2-5/10");
        assert_eq!(&static_body(response).await[..], b"2345");

        let response = static_file_response(
            &static_request(http::Method::HEAD, &[("range", "bytes=2-5")]),
            meta.clone(),
        )
        .await
        .expect("head range");
        assert_eq!(response.status(), StatusCode::PARTIAL_CONTENT);
        assert_eq!(response.headers()[http::header::CONTENT_LENGTH], "4");
        assert_eq!(response.headers()[http::header::CONTENT_RANGE], "bytes 2-5/10");
        assert!(static_body(response).await.is_empty());

        let response = static_file_response(
            &static_request(http::Method::GET, &[("range", "bytes=-3")]),
            meta.clone(),
        )
        .await
        .expect("suffix range");
        assert_eq!(response.status(), StatusCode::PARTIAL_CONTENT);
        assert_eq!(response.headers()[http::header::CONTENT_RANGE], "bytes 7-9/10");
        assert_eq!(&static_body(response).await[..], b"789");

        let response = static_file_response(
            &static_request(http::Method::GET, &[("range", "bytes=20-")]),
            meta.clone(),
        )
        .await
        .expect("unsatisfiable");
        assert_eq!(response.status(), StatusCode::RANGE_NOT_SATISFIABLE);
        assert_eq!(response.headers()[http::header::CONTENT_RANGE], "bytes */10");
        assert_eq!(&static_body(response).await[..], b"Range Not Satisfiable");

        // Multi-range and malformed specs fall back to the full representation.
        for range in ["bytes=0-1,4-5", "bytes=abc", "bytes=5-3"] {
            let response = static_file_response(
                &static_request(http::Method::GET, &[("range", range)]),
                meta.clone(),
            )
            .await
            .expect("ignored range");
            assert_eq!(response.status(), StatusCode::OK, "{range}");
            assert_eq!(&static_body(response).await[..], b"0123456789", "{range}");
        }
    }

    #[tokio::test]
    async fn static_file_conditionals_and_if_range_match_the_baseline() {
        let dir = TempDir::new().expect("tempdir");
        let meta = static_meta(&dir, "asset.txt", b"0123456789");
        let first = static_file_response(&static_request(http::Method::GET, &[]), meta.clone())
            .await
            .expect("first");
        let etag = first.headers()[http::header::ETAG].to_str().expect("etag").to_owned();
        let last_modified = first.headers()[http::header::LAST_MODIFIED]
            .to_str()
            .expect("last-modified")
            .to_owned();

        let response = static_file_response(
            &static_request(http::Method::GET, &[("if-none-match", &etag)]),
            meta.clone(),
        )
        .await
        .expect("if-none-match");
        assert_eq!(response.status(), StatusCode::NOT_MODIFIED);
        assert_eq!(response.headers()[http::header::ETAG], etag);
        assert_eq!(response.headers()[http::header::CACHE_CONTROL], "no-cache");
        assert!(!response.headers().contains_key(http::header::CONTENT_LENGTH));
        assert!(static_body(response).await.is_empty());

        // The baseline accepts both the weak tag and its strong form.
        let strong = etag.strip_prefix("W/").expect("weak etag");
        let response = static_file_response(
            &static_request(http::Method::GET, &[("if-none-match", strong)]),
            meta.clone(),
        )
        .await
        .expect("strong form");
        assert_eq!(response.status(), StatusCode::NOT_MODIFIED);

        let response = static_file_response(
            &static_request(http::Method::GET, &[("if-modified-since", &last_modified)]),
            meta.clone(),
        )
        .await
        .expect("if-modified-since");
        assert_eq!(response.status(), StatusCode::NOT_MODIFIED);

        // If-None-Match wins over If-Modified-Since when it does not match.
        let response = static_file_response(
            &static_request(
                http::Method::GET,
                &[("if-none-match", "\"other\""), ("if-modified-since", &last_modified)],
            ),
            meta.clone(),
        )
        .await
        .expect("precedence");
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(&static_body(response).await[..], b"0123456789");

        // Weak ETags never satisfy If-Range; an exact Last-Modified does.
        let response = static_file_response(
            &static_request(http::Method::GET, &[("range", "bytes=2-5"), ("if-range", &etag)]),
            meta.clone(),
        )
        .await
        .expect("weak if-range");
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(&static_body(response).await[..], b"0123456789");

        let response = static_file_response(
            &static_request(
                http::Method::GET,
                &[("range", "bytes=2-5"), ("if-range", &last_modified)],
            ),
            meta.clone(),
        )
        .await
        .expect("date if-range");
        assert_eq!(response.status(), StatusCode::PARTIAL_CONTENT);
        assert_eq!(&static_body(response).await[..], b"2345");
    }

    #[tokio::test]
    async fn static_file_rejects_other_methods_and_marks_opaque_payloads() {
        let dir = TempDir::new().expect("tempdir");
        let text = static_meta(&dir, "asset.txt", b"0123456789");
        let response = static_file_response(&static_request(http::Method::POST, &[]), text)
            .await
            .expect("post");
        assert_eq!(response.status(), StatusCode::METHOD_NOT_ALLOWED);
        assert_eq!(response.headers()[http::header::ALLOW], "GET, HEAD");
        assert_eq!(&static_body(response).await[..], b"Method Not Allowed");

        let binary = static_meta(&dir, "blob.bin", b"\x00\x01");
        let response = static_file_response(&static_request(http::Method::GET, &[]), binary)
            .await
            .expect("binary");
        assert_eq!(response.headers()[http::header::CONTENT_TYPE], "application/octet-stream");
        assert_eq!(
            response.headers()[http::header::CONTENT_DISPOSITION],
            "inline; filename=\"blob.bin\""
        );
    }
}
