//! HTTP reverse proxy, static files, redirects, auth and WebSocket tunneling.

use std::collections::HashMap;
use std::convert::Infallible;
use std::net::SocketAddr;
use std::path::{Component, Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use anyhow::{Context, Result, anyhow};
use base64::Engine as _;
use bytes::Bytes;
use http::{HeaderMap, HeaderName, HeaderValue, Request, Response, StatusCode, Uri};
use http_body_util::{BodyExt as _, Full, combinators::BoxBody};
use hyper::body::Incoming;
use hyper::client::conn::http1 as client_http1;
use hyper::server::conn::http1 as server_http1;
use hyper::service::service_fn;
use hyper_util::rt::TokioIo;
use rpx_core::registry::PersistentServiceRecord;
use sha1::Digest as _;
use tokio::net::TcpStream;
use tokio_rustls::TlsConnector;

use crate::runtime::Runtime;
use crate::tls::SingleCertResolver;

/// Boxed response body.
pub(crate) type BoxError = Box<dyn std::error::Error + Send + Sync>;
/// Hyper response body type.
pub(crate) type RespBody = BoxBody<Bytes, BoxError>;

/// Build a full response body.
#[must_use]
pub(crate) fn full_body(body: impl Into<Bytes>) -> RespBody {
    Full::new(body.into()).map_err(|never| match never {}).boxed()
}

/// Shared context for proxy handlers.
pub(crate) struct ProxyContext {
    /// Daemon runtime.
    pub runtime: Arc<Runtime>,
    /// SSL directory.
    pub ssl_dir: PathBuf,
}

/// Route selection mode for an HTTP server.
#[derive(Debug, Clone)]
pub(crate) enum RouteMode {
    /// Shared gateway selected by Host/SNI.
    SharedHost,
    /// Shared HTTP listener redirecting to HTTPS.
    RedirectHttps {
        /// HTTPS gateway port.
        port: u16,
    },
    /// Dedicated listener bound for a specific service uid.
    Dedicated {
        /// Service uid.
        uid: String,
    },
}

/// Serve plain HTTP requests on an existing listener.
pub(crate) async fn serve_http(
    listener: tokio::net::TcpListener,
    ctx: Arc<ProxyContext>,
    mode: RouteMode,
) -> Result<()> {
    loop {
        let (stream, peer) = match listener.accept().await {
            Ok(pair) => pair,
            Err(error) => {
                ctx.runtime.log(format!("http accept error: {error}"));
                tokio::time::sleep(Duration::from_millis(50)).await;
                continue;
            }
        };
        let ctx = Arc::clone(&ctx);
        let mode = mode.clone();
        tokio::spawn(async move {
            let io = TokioIo::new(stream);
            let service = service_fn(move |request| {
                let ctx = Arc::clone(&ctx);
                let mode = mode.clone();
                async move { Ok::<_, Infallible>(dispatch(request, &ctx, &mode, peer, false).await) }
            });
            if let Err(error) = server_http1::Builder::new()
                .preserve_header_case(true)
                .title_case_headers(true)
                .serve_connection(io, service)
                .with_upgrades()
                .await
            {
                let _ = error;
            }
        });
    }
}

/// Serve HTTPS requests on an existing listener using our local CA.
pub(crate) async fn serve_https(
    listener: tokio::net::TcpListener,
    ctx: Arc<ProxyContext>,
    mode: RouteMode,
    cert_pem: String,
    key_pem: String,
) -> Result<()> {
    let resolver = SingleCertResolver::new(&cert_pem, &key_pem)?;
    let config = crate::tls::server_config_with_resolver(Arc::new(resolver))?;
    serve_https_with_config(listener, ctx, mode, config).await
}

/// Serve HTTPS with a pre-built rustls server config.
pub(crate) async fn serve_https_with_config(
    listener: tokio::net::TcpListener,
    ctx: Arc<ProxyContext>,
    mode: RouteMode,
    config: Arc<rustls::ServerConfig>,
) -> Result<()> {
    let acceptor = tokio_rustls::TlsAcceptor::from(config);
    loop {
        let (stream, peer) = match listener.accept().await {
            Ok(pair) => pair,
            Err(error) => {
                ctx.runtime.log(format!("https accept error: {error}"));
                tokio::time::sleep(Duration::from_millis(50)).await;
                continue;
            }
        };
        let ctx = Arc::clone(&ctx);
        let mode = mode.clone();
        let acceptor = acceptor.clone();
        tokio::spawn(async move {
            let Ok(tls_stream) = acceptor.accept(stream).await else {
                return;
            };
            let io = TokioIo::new(tls_stream);
            let service = service_fn(move |request| {
                let ctx = Arc::clone(&ctx);
                let mode = mode.clone();
                async move { Ok::<_, Infallible>(dispatch(request, &ctx, &mode, peer, true).await) }
            });
            if let Err(error) = server_http1::Builder::new()
                .preserve_header_case(true)
                .serve_connection(io, service)
                .with_upgrades()
                .await
            {
                let _ = error;
            }
        });
    }
}

async fn dispatch(
    request: Request<Incoming>,
    ctx: &Arc<ProxyContext>,
    mode: &RouteMode,
    peer: SocketAddr,
    is_https: bool,
) -> Response<RespBody> {
    match handle_request(request, ctx, mode, is_https).await {
        Ok(response) => response,
        Err(error) => {
            ctx.runtime.log(format!("proxy error from {peer}: {error}"));
            text_response(StatusCode::BAD_GATEWAY, format!("rpx proxy error: {error}\n"))
        }
    }
}

async fn handle_request(
    mut request: Request<Incoming>,
    ctx: &Arc<ProxyContext>,
    mode: &RouteMode,
    is_https: bool,
) -> Result<Response<RespBody>> {
    if let RouteMode::RedirectHttps { port } = mode {
        let host = request_host(&request);
        let hostname = host.split(':').next().unwrap_or(&host);
        let port_suffix = if *port == 443 { String::new() } else { format!(":{port}") };
        let path = request.uri().path();
        let query = request.uri().query().map(|query| format!("?{query}")).unwrap_or_default();
        let location = format!("https://{hostname}{port_suffix}{path}{query}");
        let mut response = Response::new(full_body(Bytes::new()));
        *response.status_mut() = StatusCode::PERMANENT_REDIRECT;
        response.headers_mut().insert(
            http::header::LOCATION,
            HeaderValue::from_str(&location).context("redirect location")?,
        );
        return Ok(response);
    }
    let records = ctx.runtime.records()?;
    let record = match mode {
        RouteMode::Dedicated { uid } => records.iter().find(|record| record.uid == *uid),
        RouteMode::SharedHost | RouteMode::RedirectHttps { .. } => {
            let host = request_host(&request);
            select_host_record(&records, &host, request.uri().path())
        }
    };
    let Some(record) = record else {
        return Ok(text_response(
            StatusCode::NOT_FOUND,
            "rpx: no service matches this host/path\n".to_owned(),
        ));
    };
    let record = record.clone();

    // Dashboard panel on proxied hosts.
    let dashboard = rpx_core::machine_config::load_machine_config(&ctx.runtime.rpx_dir)
        .unwrap_or_default()
        .dashboard;
    if let rpx_core::machine_config::DashboardConfig::Enabled(options) = dashboard
        && request.uri().path().starts_with(&options.site_path)
    {
        return Ok(dashboard_response(&ctx.runtime, &record, &records).await);
    }

    if let Some(auth) = &record.auth {
        if !check_auth(auth, &request, &record)? {
            let realm =
                auth.get("realm").and_then(serde_json::Value::as_str).unwrap_or("Restricted");
            let mut response =
                text_response(StatusCode::UNAUTHORIZED, "Authentication required\n".to_owned());
            response.headers_mut().insert(
                http::header::WWW_AUTHENTICATE,
                HeaderValue::from_str(&format!("Basic realm=\"{}\"", realm.replace('"', "")))
                    .unwrap_or_else(|_| HeaderValue::from_static("Basic realm=\"Restricted\"")),
            );
            return Ok(response);
        }
    }

    if let Some(redirect) = &record.redirect {
        return build_redirect(redirect, request.uri());
    }

    let _connection = ctx.runtime.track_connection(&record.uid).await;

    if record.r#static.is_some() {
        return serve_static(&request, &record).await;
    }

    let port = ctx.runtime.upstream_port(&record).await?;
    let is_ws = is_websocket_upgrade(&request);
    if is_ws {
        return proxy_websocket(&mut request, ctx, &record, port).await;
    }

    let (status, headers, body) = {
        let bytes = request.body_mut().collect().await.context("read request body")?.to_bytes();
        let body_bytes = bytes.clone();
        forward_http_request(&mut request, ctx, &record, port, body_bytes, is_https).await?
    };
    let mut response = Response::builder().status(status);
    if let Some(response_headers) = response.headers_mut() {
        for (name, value) in headers {
            if let Some(name) = name
                && !is_hop_by_hop(&name)
            {
                response_headers.append(name, value);
            }
        }
    }
    Ok(response.body(full_body(body)).unwrap_or_else(|_| {
        text_response(StatusCode::BAD_GATEWAY, "invalid upstream response\n".to_owned())
    }))
}

fn select_host_record<'a>(
    records: &'a [PersistentServiceRecord],
    host: &str,
    request_path: &str,
) -> Option<&'a PersistentServiceRecord> {
    let host = host.split(':').next().unwrap_or(host).trim_end_matches('.').to_ascii_lowercase();
    let mut candidates: Vec<&PersistentServiceRecord> = records
        .iter()
        .filter(|record| {
            record.to.as_deref().is_some_and(|candidate| {
                candidate.trim_end_matches('.').eq_ignore_ascii_case(&host)
            })
        })
        .collect();
    candidates.sort_by_key(|record| std::cmp::Reverse(record.path.as_deref().unwrap_or("/").len()));
    candidates
        .into_iter()
        .find(|record| {
            let Some(prefix) =
                record.path.as_deref().filter(|prefix| *prefix != "/" && !prefix.is_empty())
            else {
                return true;
            };
            request_path == prefix || request_path.starts_with(&format!("{prefix}/"))
        })
        .or_else(|| {
            records.iter().find(|record| {
                record.to.as_deref().is_some_and(|candidate| {
                    candidate.trim_end_matches('.').eq_ignore_ascii_case(&host)
                })
            })
        })
}

fn request_host(request: &Request<Incoming>) -> String {
    request
        .headers()
        .get(http::header::HOST)
        .and_then(|value| value.to_str().ok())
        .map(str::to_owned)
        .or_else(|| request.uri().authority().map(|authority| authority.to_string()))
        .unwrap_or_default()
}

fn is_websocket_upgrade(request: &Request<Incoming>) -> bool {
    request
        .headers()
        .get(http::header::UPGRADE)
        .and_then(|value| value.to_str().ok())
        .is_some_and(|value| value.eq_ignore_ascii_case("websocket"))
}

async fn forward_http_request(
    request: &mut Request<Incoming>,
    ctx: &Arc<ProxyContext>,
    record: &PersistentServiceRecord,
    default_port: u16,
    body: Bytes,
    is_https: bool,
) -> Result<(StatusCode, HeaderMap, Bytes)> {
    let upstream = choose_upstream(record, default_port, request.uri().path(), &ctx.runtime);
    let target_path = rewritten_path(record, &upstream, request.uri().path());
    let query = request.uri().query().map(|query| format!("?{query}")).unwrap_or_default();
    let path_and_query = format!("{target_path}{query}");
    let (scheme, host, port) = parse_upstream(&upstream.origin)?;
    let io = connect_upstream(&host, port, scheme == "https", &host).await?;
    let (mut sender, connection) =
        client_http1::Builder::new().handshake(io).await.context("upstream handshake")?;
    tokio::spawn(async move {
        let _ = connection.await;
    });
    let mut builder = Request::builder().method(request.method().clone()).uri(&path_and_query);
    {
        let headers = builder.headers_mut().context("build request headers")?;
        for (name, value) in request.headers() {
            if is_hop_by_hop(name) || name == http::header::HOST {
                continue;
            }
            headers.append(name.clone(), value.clone());
        }
        if record.change_origin == Some(true) {
            headers.insert(
                http::header::HOST,
                HeaderValue::from_str(&format!("{host}:{port}"))
                    .unwrap_or_else(|_| HeaderValue::from_static("localhost")),
            );
        } else if let Some(host_value) = request.headers().get(http::header::HOST) {
            headers.insert(http::header::HOST, host_value.clone());
        }
        headers.insert(
            HeaderName::from_static("x-forwarded-proto"),
            HeaderValue::from_static(if is_https { "https" } else { "http" }),
        );
    }
    let outbound = builder.body(Full::new(body)).context("build upstream request")?;
    let response = sender.send_request(outbound).await.context("upstream request")?;
    let status = response.status();
    let headers = response.headers().clone();
    let body = response.into_body().collect().await.context("read upstream body")?.to_bytes();
    Ok((status, headers, body))
}

async fn proxy_websocket(
    request: &mut Request<Incoming>,
    ctx: &Arc<ProxyContext>,
    record: &PersistentServiceRecord,
    default_port: u16,
) -> Result<Response<RespBody>> {
    let client_upgrade = hyper::upgrade::on(&mut *request);
    let upstream = choose_upstream(record, default_port, request.uri().path(), &ctx.runtime);
    let target_path = rewritten_path(record, &upstream, request.uri().path());
    let query = request.uri().query().map(|query| format!("?{query}")).unwrap_or_default();
    let path_and_query = format!("{target_path}{query}");
    let (scheme, host, port) = parse_upstream(&upstream.origin)?;
    let io = connect_upstream(&host, port, scheme == "https", &host).await?;
    let (mut sender, connection) =
        client_http1::Builder::new().handshake(io).await.context("upstream ws handshake")?;
    tokio::spawn(async move {
        let _ = connection.await;
    });
    let mut builder = Request::builder().method(request.method().clone()).uri(&path_and_query);
    {
        let headers = builder.headers_mut().context("build ws headers")?;
        for (name, value) in request.headers() {
            if name == http::header::HOST {
                continue;
            }
            headers.append(name.clone(), value.clone());
        }
        headers.insert(
            http::header::HOST,
            HeaderValue::from_str(&format!("{host}:{port}"))
                .unwrap_or_else(|_| HeaderValue::from_static("localhost")),
        );
    }
    let outbound = builder.body(Full::<Bytes>::new(Bytes::new())).context("build ws request")?;
    let mut response = sender.send_request(outbound).await.context("upstream ws request")?;
    let status = response.status();
    if status != StatusCode::SWITCHING_PROTOCOLS {
        let headers = response.headers().clone();
        let body = response.into_body().collect().await?.to_bytes();
        let mut result = Response::builder().status(status);
        if let Some(result_headers) = result.headers_mut() {
            for (name, value) in headers {
                if let Some(name) = name
                    && !is_hop_by_hop(&name)
                {
                    result_headers.append(name, value);
                }
            }
        }
        return Ok(result.body(full_body(body))?);
    }
    let upstream_upgrade = hyper::upgrade::on(&mut response);
    let mut response_headers = HeaderMap::new();
    for (name, value) in response.headers() {
        response_headers.insert(name.clone(), value.clone());
    }
    let mut out = Response::builder().status(StatusCode::SWITCHING_PROTOCOLS);
    if let Some(out_headers) = out.headers_mut() {
        *out_headers = response_headers;
    }
    let out = out.body(full_body(Bytes::new()))?;
    tokio::spawn(async move {
        let (Ok(client_io), Ok(upstream_io)) = (client_upgrade.await, upstream_upgrade.await)
        else {
            return;
        };
        let mut client_io = TokioIo::new(client_io);
        let mut upstream_io = TokioIo::new(upstream_io);
        let _ = tokio::io::copy_bidirectional(&mut client_io, &mut upstream_io).await;
    });
    Ok(out)
}

struct SelectedUpstream {
    origin: String,
}

fn choose_upstream(
    record: &PersistentServiceRecord,
    default_port: u16,
    path: &str,
    runtime: &Runtime,
) -> SelectedUpstream {
    if let Some(rewrites) = &record.path_rewrites {
        let mut best: Option<(usize, String)> = None;
        for rewrite in rewrites {
            let Some(from) = rewrite.get("from").and_then(serde_json::Value::as_str) else {
                continue;
            };
            let Some(to) = rewrite.get("to").and_then(serde_json::Value::as_str) else {
                continue;
            };
            if path == from || path.starts_with(&format!("{from}/")) {
                if best.as_ref().is_none_or(|(len, _)| from.len() > *len) {
                    best = Some((from.len(), to.to_owned()));
                }
            }
        }
        if let Some((_, to)) = best {
            return SelectedUpstream { origin: to };
        }
    }
    if let Some(from) = &record.from {
        let candidates = upstream_candidates(&serde_json::Value::String(from.clone()));
        if !candidates.is_empty() {
            let index = runtime.next_round_robin(candidates.len());
            return SelectedUpstream { origin: candidates[index].clone() };
        }
    }
    SelectedUpstream { origin: format!("127.0.0.1:{default_port}") }
}

fn upstream_candidates(from: &serde_json::Value) -> Vec<String> {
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

fn rewritten_path(
    record: &PersistentServiceRecord,
    upstream: &SelectedUpstream,
    path: &str,
) -> String {
    let mut current = path.to_owned();
    if let Some(rewrites) = &record.path_rewrites {
        for rewrite in rewrites {
            let from = rewrite.get("from").and_then(serde_json::Value::as_str).unwrap_or_default();
            let to = rewrite.get("to").and_then(serde_json::Value::as_str).unwrap_or_default();
            if to == upstream.origin
                && (current == from || current.starts_with(&format!("{from}/")))
                && rewrite.get("stripPrefix").and_then(serde_json::Value::as_bool) == Some(true)
            {
                current = current.strip_prefix(from).unwrap_or("/").to_owned();
                if !current.starts_with('/') {
                    current.insert(0, '/');
                }
                break;
            }
        }
    }
    if current.is_empty() {
        current.push('/');
    }
    current
}

fn parse_upstream(origin: &str) -> Result<(String, String, u16)> {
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

trait AsyncReadWrite: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin + Send {}
impl<T: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin + Send> AsyncReadWrite for T {}

async fn connect_upstream(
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
        .map_err(|error| anyhow!("invalid TLS server name: {error}"))?;
    let tls_stream = TlsConnector::from(Arc::new(config))
        .connect(server_name, stream)
        .await
        .context("upstream TLS handshake")?;
    Ok(TokioIo::new(Box::new(tls_stream) as Box<dyn AsyncReadWrite>))
}

fn is_hop_by_hop(name: &HeaderName) -> bool {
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

fn build_redirect(redirect: &serde_json::Value, uri: &Uri) -> Result<Response<RespBody>> {
    let (target, status, preserve) = match redirect {
        serde_json::Value::String(target) => (target.as_str(), 301, true),
        value => (
            value.get("to").and_then(serde_json::Value::as_str).unwrap_or("/"),
            value.get("status").and_then(serde_json::Value::as_u64).unwrap_or(301),
            value.get("preservePath").and_then(serde_json::Value::as_bool).unwrap_or(true),
        ),
    };
    let mut to = target.trim().to_owned();
    if !to.contains("://") {
        to = format!("https://{}", to.trim_start_matches('/'));
    }
    let location = if preserve {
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
    };
    let status =
        StatusCode::from_u16(u16::try_from(status).unwrap_or(301)).unwrap_or(StatusCode::FOUND);
    let mut response = Response::new(full_body(Bytes::new()));
    *response.status_mut() = status;
    response.headers_mut().insert(
        http::header::LOCATION,
        HeaderValue::from_str(&location).context("invalid redirect location")?,
    );
    Ok(response)
}

async fn serve_static(
    request: &Request<Incoming>,
    record: &PersistentServiceRecord,
) -> Result<Response<RespBody>> {
    let cfg = record.r#static.as_ref().unwrap_or(&serde_json::Value::Null);
    let (dir, spa, max_age, clean_urls, dotfiles, rewrite_style) = match cfg {
        serde_json::Value::String(dir) => (
            dir.clone(),
            false,
            0u64,
            record.clean_urls.unwrap_or(false),
            "deny".to_owned(),
            "directory".to_owned(),
        ),
        value => {
            let dir =
                value.get("dir").and_then(serde_json::Value::as_str).unwrap_or(".").to_owned();
            let spa = value.get("spa").and_then(serde_json::Value::as_bool).unwrap_or(false);
            let max_age = value.get("maxAge").and_then(serde_json::Value::as_u64).unwrap_or(0);
            let clean_urls = value
                .get("cleanUrls")
                .and_then(serde_json::Value::as_bool)
                .unwrap_or_else(|| record.clean_urls.unwrap_or(false));
            let dotfiles = value
                .get("dotfiles")
                .and_then(serde_json::Value::as_str)
                .unwrap_or("deny")
                .to_owned();
            let rewrite_style = value
                .get("pathRewriteStyle")
                .and_then(serde_json::Value::as_str)
                .unwrap_or("directory")
                .to_owned();
            (dir, spa, max_age, clean_urls, dotfiles, rewrite_style)
        }
    };
    let base = if Path::new(&dir).is_absolute() {
        PathBuf::from(&dir)
    } else {
        record.cwd.as_deref().map_or_else(|| PathBuf::from(&dir), |cwd| Path::new(cwd).join(&dir))
    };
    let raw_path = request.uri().path();
    let path = record
        .path
        .as_deref()
        .filter(|prefix| *prefix != "/" && !prefix.is_empty())
        .and_then(|prefix| raw_path.strip_prefix(prefix))
        .unwrap_or(raw_path);
    let Some(rel) = safe_relative_path(path) else {
        return Ok(text_response(StatusCode::FORBIDDEN, "forbidden path\n".to_owned()));
    };
    if dotfiles != "allow"
        && rel.components().any(|component| match component {
            Component::Normal(part) => {
                part.to_str().is_some_and(|part| part.starts_with('.') && part != ".well-known")
            }
            _ => false,
        })
    {
        return Ok(text_response(StatusCode::FORBIDDEN, "forbidden path\n".to_owned()));
    }
    let candidate = base.join(&rel);
    let rel_string = rel.to_string_lossy().into_owned();
    let resolved = resolve_static_file(&base, &rel_string, spa, clean_urls, &rewrite_style);
    let Some(file_path) = resolved else {
        if spa {
            let index = base.join("index.html");
            if index.is_file() {
                let bytes = tokio::fs::read(&index).await?;
                let mut response = Response::new(full_body(bytes));
                response.headers_mut().insert(
                    http::header::CONTENT_TYPE,
                    HeaderValue::from_static("text/html; charset=utf-8"),
                );
                return Ok(response);
            }
        }
        let _ = candidate;
        return Ok(text_response(StatusCode::NOT_FOUND, "not found\n".to_owned()));
    };
    let bytes = tokio::fs::read(&file_path).await?;
    let mime = mime_guess::from_path(&file_path).first_or_octet_stream();
    let mut response = Response::new(full_body(bytes));
    if let Ok(value) = HeaderValue::from_str(mime.as_ref()) {
        response.headers_mut().insert(http::header::CONTENT_TYPE, value);
    }
    if max_age > 0
        && let Ok(value) = HeaderValue::from_str(&format!("public, max-age={max_age}"))
    {
        response.headers_mut().insert(http::header::CACHE_CONTROL, value);
    }
    Ok(response)
}

fn resolve_static_file(
    base: &Path,
    rel: &str,
    spa: bool,
    clean_urls: bool,
    style: &str,
) -> Option<PathBuf> {
    let mut candidates = Vec::new();
    if rel.is_empty() {
        candidates.push(base.join("index.html"));
    } else {
        candidates.push(base.join(rel));
        candidates.push(base.join(rel).join("index.html"));
        if !rel.contains('.') && (clean_urls || style == "flat" || style == "clean") {
            candidates.push(base.join(format!("{rel}.html")));
            candidates.push(base.join(rel).join("index.html"));
        }
    }
    for candidate in candidates {
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    if spa {
        let index = base.join("index.html");
        if index.is_file() {
            return Some(index);
        }
    }
    None
}

fn safe_relative_path(pathname: &str) -> Option<PathBuf> {
    let decoded = percent_decode(pathname)?;
    if decoded.bytes().any(|byte| byte < 0x20 || byte == 0x7f) || decoded.contains('\\') {
        return None;
    }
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

fn percent_decode(input: &str) -> Option<String> {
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

fn check_auth(
    auth: &serde_json::Value,
    request: &Request<Incoming>,
    record: &PersistentServiceRecord,
) -> Result<bool> {
    let mut users: HashMap<String, String> = HashMap::new();
    if let (Some(username), Some(password)) = (
        auth.get("username").and_then(serde_json::Value::as_str),
        auth.get("password").and_then(serde_json::Value::as_str),
    ) {
        users.insert(username.to_owned(), password.to_owned());
    }
    if let Some(items) = auth.get("users").and_then(serde_json::Value::as_array) {
        for item in items {
            if let (Some(username), Some(password)) = (
                item.get("username").and_then(serde_json::Value::as_str),
                item.get("password").and_then(serde_json::Value::as_str),
            ) {
                users.insert(username.to_owned(), password.to_owned());
            }
        }
    }
    if let Some(file) = auth.get("htpasswdFile").and_then(serde_json::Value::as_str) {
        let path = Path::new(file);
        let path = if path.is_absolute() {
            path.to_path_buf()
        } else {
            record
                .cwd
                .as_deref()
                .map_or_else(|| path.to_path_buf(), |cwd| Path::new(cwd).join(path))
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
        return Ok(true);
    }
    let Some(header) =
        request.headers().get(http::header::AUTHORIZATION).and_then(|value| value.to_str().ok())
    else {
        return Ok(false);
    };
    let Some(encoded) = header.strip_prefix("Basic ") else {
        return Ok(false);
    };
    if encoded.len() > 4096 {
        return Ok(false);
    }
    let Ok(decoded) = base64::engine::general_purpose::STANDARD.decode(encoded.trim()) else {
        return Ok(false);
    };
    let Ok(decoded) = String::from_utf8(decoded) else {
        return Ok(false);
    };
    let Some((username, password)) = decoded.split_once(':') else {
        return Ok(false);
    };
    let Some(stored) = users.get(username) else {
        return Ok(false);
    };
    if let Some(hash) = stored.strip_prefix("htpasswd:") {
        if let Some(sha) = hash.strip_prefix("{SHA}") {
            let digest = sha1::Sha1::digest(password.as_bytes());
            return Ok(base64::engine::general_purpose::STANDARD.encode(digest) == sha);
        }
        return Ok(hash == password);
    }
    Ok(stored == password)
}

async fn dashboard_response(
    runtime: &Arc<Runtime>,
    record: &PersistentServiceRecord,
    records: &[PersistentServiceRecord],
) -> Response<RespBody> {
    let statuses = runtime.statuses().await;
    let status = statuses.iter().find(|status| status.uid == record.uid);
    let services: Vec<serde_json::Value> = records
        .iter()
        .map(|item| {
            crate::runtime::service_json(
                item,
                statuses.iter().find(|status| status.uid == item.uid),
            )
        })
        .collect();
    let payload = serde_json::json!({
        "service": crate::runtime::service_json(record, status),
        "services": services,
    });
    let page = format!(
        "<!doctype html><html><head><meta charset=\"utf-8\"><title>rpx · {}</title><style>body{{font-family:system-ui;margin:2rem;background:#0b1020;color:#e6edf3}}code{{background:#161b22;padding:.1rem .3rem;border-radius:4px}}li{{margin:.4rem 0}}</style></head><body><h1>rpx</h1><p>Service <code>{}</code> · <code>{}</code></p><pre id=\"state\"></pre><script>fetch(location.pathname.replace(/\\/$/,'') + '/api.json').then(r=>r.json()).then(d=>document.getElementById('state').textContent=JSON.stringify(d,null,2)).catch(()=>{{}})</script></body></html>",
        record.uid,
        record.uid,
        record.to.as_deref().unwrap_or("-")
    );
    let _ = payload;
    html_response(StatusCode::OK, page)
}
