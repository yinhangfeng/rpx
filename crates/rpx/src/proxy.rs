//! HTTP reverse proxy, static files, redirects, auth and WebSocket tunneling.

use std::convert::Infallible;
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use anyhow::{Context, Result};
use bytes::Bytes;
use http::{HeaderMap, HeaderValue, Request, Response, StatusCode, Uri};
use http_body_util::{BodyExt, Full, Limited};
use hyper::body::Incoming;
use hyper::client::conn::http1 as client_http1;
use hyper::server::conn::http1 as server_http1;
use hyper::service::service_fn;
use hyper_util::rt::TokioIo;
use rpx_core::registry::{PersistentServiceRecord, RedirectConfig, StaticConfig};
use serde_json::json;

// Re-exported for modules (e.g. the daemon) that still refer to the proxy
// module surface; the definitions themselves live in `crate::http_util`.
#[cfg(test)]
use crate::http_util::proxy_static_candidates;
use crate::http_util::{
    RedirectMode, UpstreamConnector, auth_challenge, bounded_idle_body, check_basic_auth,
    clean_url_location, compress_response, connect_timeout, forwarded_host_name,
    has_hidden_static_segment, host_header, host_pattern_matches, insert_forwarded_headers,
    is_forwarded_address_header, is_hop_by_hop, is_websocket_upgrade, is_ws_special_header,
    is_ws_upgrade_header, max_body_size, parse_upstream_origin, redirect_parts, relay_tunnel,
    request_timeout, response_body_idle_timeout, safe_static_relative, sse_log_response,
    static_base_dir, tls_handshake_timeout, upstream_candidates,
};
pub(crate) use crate::http_util::{
    RespBody, full_body, html_response, json_response, text_response,
};
use crate::runtime::Runtime;
use crate::tls::SingleCertResolver;

/// Shared context for proxy handlers.
pub(crate) struct ProxyContext {
    /// Daemon runtime.
    pub runtime: Arc<Runtime>,
    /// SSL directory.
    pub ssl_dir: PathBuf,
    /// Upstream dialer seam.
    pub connector: Arc<dyn UpstreamConnector>,
    /// Per-upstream connection admission (baseline `proxy-pool`).
    admission: crate::upstream_admission::UpstreamAdmission,
    /// Pooled upstream HTTP client (Hyper's legacy connection pool).
    client: crate::http_util::PooledClient,
}

impl ProxyContext {
    /// Construct a context with an empty upstream admission table.
    pub(crate) fn new(
        runtime: Arc<Runtime>,
        ssl_dir: PathBuf,
        connector: Arc<dyn UpstreamConnector>,
    ) -> Self {
        Self {
            runtime,
            ssl_dir,
            client: crate::http_util::pooled_client(Arc::clone(&connector)),
            connector,
            admission: crate::upstream_admission::UpstreamAdmission::new(),
        }
    }
}

/// Route selection mode for an HTTP server.
#[derive(Debug, Clone)]
pub(crate) enum RouteMode {
    /// Shared gateway selected by Host/SNI.
    SharedHost,
    /// Shared HTTP listener redirecting to HTTPS.
    RedirectHttps,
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
    let idle = crate::http_conn::proxy_idle_timeout();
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
            let service = service_fn(move |request| {
                let ctx = Arc::clone(&ctx);
                let mode = mode.clone();
                async move { Ok::<_, Infallible>(dispatch(request, ctx, mode, peer, false).await) }
            });
            let mut builder = server_http1::Builder::new();
            builder.preserve_header_case(true).title_case_headers(true);
            if let Err(error) =
                crate::http_conn::serve_connection(&mut builder, stream, service, true, idle).await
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
    let idle = crate::http_conn::proxy_idle_timeout();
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
            let Ok(Ok(tls_stream)) =
                tokio::time::timeout(tls_handshake_timeout(), acceptor.accept(stream)).await
            else {
                return;
            };
            let service = service_fn(move |request| {
                let ctx = Arc::clone(&ctx);
                let mode = mode.clone();
                async move { Ok::<_, Infallible>(dispatch(request, ctx, mode, peer, true).await) }
            });
            let mut builder = server_http1::Builder::new();
            builder.preserve_header_case(true);
            if let Err(error) =
                crate::http_conn::serve_connection(&mut builder, tls_stream, service, true, idle)
                    .await
            {
                let _ = error;
            }
        });
    }
}

async fn dispatch(
    request: Request<Incoming>,
    ctx: Arc<ProxyContext>,
    mode: RouteMode,
    peer: SocketAddr,
    is_https: bool,
) -> Response<RespBody> {
    let ctx = &ctx;
    let requested_host = request
        .headers()
        .get(http::header::HOST)
        .and_then(|value| value.to_str().ok())
        .map_or_else(
            || "this site".to_owned(),
            |value| value.split(':').next().unwrap_or(value).to_owned(),
        );
    match handle_request(request, Arc::clone(ctx), mode, peer, is_https).await {
        Ok(response) => response,
        Err(error) => {
            if let Some(limit) = error.downcast_ref::<crate::runtime::AutoStartLimitReached>() {
                ctx.runtime.log(format!("proxy auto-start refused from {peer}: {limit}"));
                let mut response = crate::dashboard::render_auto_start_paused_page(
                    &requested_host,
                    limit.limit,
                    limit.running,
                );
                response
                    .headers_mut()
                    .insert(http::header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
                return response;
            }
            ctx.runtime.log(format!("proxy error from {peer}: {error}"));
            text_response(StatusCode::BAD_GATEWAY, "Bad Gateway".to_owned())
        }
    }
}

#[allow(clippy::too_many_lines)]
async fn handle_request(
    mut request: Request<Incoming>,
    ctx: Arc<ProxyContext>,
    mode: RouteMode,
    peer: SocketAddr,
    is_https: bool,
) -> Result<Response<RespBody>> {
    let ctx = &ctx;
    if matches!(&mode, RouteMode::RedirectHttps) {
        let host = request_host(&request);
        let hostname = host.split(':').next().unwrap_or(&host);
        let path = request.uri().path();
        let query = request.uri().query().map(|query| format!("?{query}")).unwrap_or_default();
        let location = format!("https://{hostname}{path}{query}");
        let mut response = Response::new(full_body(Bytes::new()));
        *response.status_mut() = StatusCode::MOVED_PERMANENTLY;
        response.headers_mut().insert(
            http::header::LOCATION,
            HeaderValue::from_str(&location).context("redirect location")?,
        );
        return Ok(response);
    }
    let records = ctx.runtime.records()?;
    let record = match &mode {
        RouteMode::Dedicated { uid } => records.iter().find(|record| record.uid == *uid),
        RouteMode::SharedHost | RouteMode::RedirectHttps => {
            let host = request_host(&request);
            select_host_record(&records, &host, request.uri().path())
        }
    }
    .cloned();
    let Some(record) = record else {
        return Ok(text_response(
            StatusCode::NOT_FOUND,
            "rpx: no service matches this host/path\n".to_owned(),
        ));
    };

    // Dashboard panel on proxied hosts.
    let dashboard = ctx.runtime.machine_config().dashboard;
    if let rpx_core::machine_config::DashboardConfig::Enabled(options) = dashboard {
        let site_path = options.site_path.as_str();
        let panel_path = request.uri().path();
        let is_panel = panel_path == site_path || panel_path.starts_with(&format!("{site_path}/"));
        let panel_rest = if panel_path == site_path {
            "/"
        } else {
            panel_path.strip_prefix(site_path).unwrap_or(panel_path)
        };
        if request.method() == http::Method::POST && is_panel && panel_rest == "/deps" {
            return Ok(
                crate::daemon::dependency_post_response(request, &ctx.runtime, &record.uid).await
            );
        }
        if let Some(response) =
            site_panel_response(&request, ctx, &record, &records, &options).await
        {
            return Ok(response);
        }
    }

    if let Some(auth) = &record.auth
        && !check_basic_auth(auth, request.headers(), record.cwd.as_deref().map(Path::new))
    {
        let mut response =
            text_response(StatusCode::UNAUTHORIZED, "Authentication required\n".to_owned());
        response.headers_mut().insert(http::header::WWW_AUTHENTICATE, auth_challenge(auth));
        return Ok(response);
    }

    if let Some(redirect) = &record.redirect {
        return build_redirect(redirect, request.uri());
    }

    if record.r#static.is_some() {
        let _connection = ctx.runtime.track_connection(&record.uid).await;
        return serve_static(&request, &record).await;
    }

    // On-demand web services boot asynchronously so the first navigation gets
    // the baseline starting splash (or the boot-mode dashboard panel) instead of
    // hanging until the child is ready. API services keep the synchronous
    // wait-for-ready contract.
    // A fixed `upstreamPort` only removes discovery; the boot still happens on
    // demand, so it must not bypass the starting placeholder (RUNTIME-07).
    if record.kind == rpx_core::registry::RecordKind::Managed
        && record.service_type != Some(rpx_core::registry::ServiceType::Api)
    {
        let tail = if matches!(&mode, RouteMode::Dedicated { .. }) {
            String::new()
        } else {
            read_log_tail(ctx, &record)
        };
        let statuses = ctx.runtime.statuses().await;
        let status = statuses.iter().find(|status| status.uid == record.uid).cloned();
        if let Some(status) = status {
            // A request that drives the boot counts as activity: the panel shows
            // `activity.lastAccess`, and the baseline stamps it on every
            // lifecycle-driving request (not only on proxied traffic).
            if !matches!(
                status.state,
                crate::runtime::ServiceState::Sleeping | crate::runtime::ServiceState::Stopped
            ) || ctx.runtime.auto_start_gate().await.is_none()
            {
                ctx.runtime.touch_activity(&record.uid).await;
            }
            match status.state {
                crate::runtime::ServiceState::Running | crate::runtime::ServiceState::Active => {}
                crate::runtime::ServiceState::Starting => {
                    return Ok(
                        present_starting(&request, ctx, &record, &records, &status, &tail).await
                    );
                }
                crate::runtime::ServiceState::Failed => {
                    let error_text =
                        status.error.clone().unwrap_or_else(|| "failed to start".to_owned());
                    let host = splash_host(&record);
                    let failed_status = crate::runtime::ServiceStatus {
                        state: crate::runtime::ServiceState::Failed,
                        error: Some(error_text.clone()),
                        ..status
                    };
                    // Reloading / the next request retries the boot, matching
                    // the failed splash copy and the TS onRequest contract.
                    ctx.runtime.clear_boot_failure(&record.uid).await;
                    spawn_on_demand_start(ctx, &record);
                    if can_render_boot_panel(&request, ctx, &record)
                        && let Some(response) = render_boot_panel_response(
                            &request,
                            ctx,
                            &record,
                            &records,
                            &failed_status,
                            None,
                        )
                        .await
                    {
                        return Ok(response);
                    }
                    return Ok(crate::dashboard::render_failed_page(&host, &error_text, &tail));
                }
                crate::runtime::ServiceState::Sleeping | crate::runtime::ServiceState::Stopped => {
                    if let Some(gate) = ctx.runtime.auto_start_gate().await {
                        let host = splash_host(&record);
                        if can_render_boot_panel(&request, ctx, &record)
                            && let Some(response) = render_boot_panel_response(
                                &request,
                                ctx,
                                &record,
                                &records,
                                &status,
                                Some((gate.limit, gate.running)),
                            )
                            .await
                        {
                            return Ok(response);
                        }
                        return Ok(crate::dashboard::render_auto_start_paused_page(
                            &host,
                            gate.limit,
                            gate.running,
                        ));
                    }
                    spawn_on_demand_start(ctx, &record);
                    let starting_status = crate::runtime::ServiceStatus {
                        state: crate::runtime::ServiceState::Starting,
                        error: None,
                        ..status
                    };
                    return Ok(present_starting(
                        &request,
                        ctx,
                        &record,
                        &records,
                        &starting_status,
                        &tail,
                    )
                    .await);
                }
            }
        }
    }

    let port = match ctx.runtime.upstream_port(&record).await {
        Ok(port) => port,
        Err(error) => {
            let api = is_api_service(&record) && !is_websocket_upgrade(&request);
            // API services answer boot failures as JSON (baseline
            // `apiStartupFailure`); browser traffic keeps the HTML splash.
            if let Some(gate) = error.downcast_ref::<crate::runtime::AutoStartLimitReached>() {
                if api {
                    return Ok(api_startup_failure(
                        ctx,
                        &request,
                        &format!(
                            "auto-start paused: {}/{} services are already running — start {} manually",
                            gate.running, gate.limit, record.uid
                        ),
                    ));
                }
                return Err(error);
            }
            if api {
                return Ok(api_startup_failure(ctx, &request, &error.to_string()));
            }
            let log_tail = read_log_tail(ctx, &record);
            let requested = request_host(&request);
            let requested = requested.split(':').next().unwrap_or(&requested).trim();
            let host = if requested.is_empty() {
                record.to.clone().unwrap_or_else(|| record.uid.clone())
            } else {
                requested.to_owned()
            };
            return Ok(crate::dashboard::render_failed_page(&host, &error.to_string(), &log_tail));
        }
    };
    let connection = ctx.runtime.track_connection(&record.uid).await;
    if is_websocket_upgrade(&request) {
        // A tunnel is counted separately from HTTP requests (TS
        // `activeWebSockets`), so release the request slot before upgrading.
        drop(connection);
        let _tunnel = ctx.runtime.track_websocket(&record.uid).await;
        return proxy_websocket(&mut request, ctx, &record, port, peer, is_https).await;
    }

    // Proxy-side cleanUrls: strip `.html` and 301 to the extensionless URL,
    // keeping the mount prefix and the query string (TS `createProxyFetchHandler`).
    if record.clean_urls.unwrap_or(false)
        && let Some(clean_path) = request.uri().path().strip_suffix(".html")
    {
        let query = request.uri().query().map(|query| format!("?{query}")).unwrap_or_default();
        let mut response = Response::new(full_body(Bytes::new()));
        *response.status_mut() = StatusCode::MOVED_PERMANENTLY;
        response.headers_mut().insert(
            http::header::LOCATION,
            HeaderValue::from_str(&format!("{clean_path}{query}")).context("clean-url location")?,
        );
        return Ok(response);
    }

    if let Some(content_length) = request
        .headers()
        .get(http::header::CONTENT_LENGTH)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.parse::<usize>().ok())
        && content_length > max_body_size()
    {
        return Ok(text_response(
            StatusCode::PAYLOAD_TOO_LARGE,
            "rpx: request body exceeds configured limit\n".to_owned(),
        ));
    }

    proxy_http(request, ctx, &record, port, peer, is_https).await
}

fn path_matches(record: &PersistentServiceRecord, request_path: &str) -> bool {
    let Some(prefix) = record.path.as_deref().filter(|prefix| *prefix != "/" && !prefix.is_empty())
    else {
        return true;
    };
    request_path == prefix || request_path.starts_with(&format!("{prefix}/"))
}

fn pick_path<'b>(
    mut candidates: Vec<&'b PersistentServiceRecord>,
    request_path: &str,
) -> Option<&'b PersistentServiceRecord> {
    candidates.sort_by_key(|record| std::cmp::Reverse(record.path.as_deref().unwrap_or("/").len()));
    candidates.into_iter().find(|record| path_matches(record, request_path))
}

/// Handle the per-site dashboard panel prefixed at `dashboard.sitePath`.
/// Returns `None` when the request does not target the panel so normal routing
/// (auth, static, proxy) continues.
async fn site_panel_response(
    request: &Request<Incoming>,
    ctx: &Arc<ProxyContext>,
    record: &PersistentServiceRecord,
    records: &[PersistentServiceRecord],
    options: &rpx_core::machine_config::DashboardOptions,
) -> Option<Response<RespBody>> {
    let site_path = options.site_path.as_str();
    let path = request.uri().path();

    // Absorb the browser's conventional favicon request for the panel so it
    // never falls through to (and wakes) a sleeping proxied site. Only when
    // the image request's same-page referrer lives under this dashboard
    // prefix; other `/favicon.ico` requests are proxied normally.
    if request.method() == http::Method::GET
        && path == "/favicon.ico"
        && request.headers().get("sec-fetch-dest").and_then(|value| value.to_str().ok())
            == Some("image")
        && request
            .headers()
            .get(http::header::REFERER)
            .and_then(|value| value.to_str().ok())
            .and_then(referer_path)
            .is_some_and(|referer| {
                referer == site_path || referer.starts_with(&format!("{site_path}/"))
            })
    {
        let mut response = Response::new(full_body(Bytes::new()));
        *response.status_mut() = StatusCode::NO_CONTENT;
        response
            .headers_mut()
            .insert(http::header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
        return Some(response);
    }

    if path != site_path && !path.starts_with(&format!("{site_path}/")) {
        return None;
    }
    let rest = if path == site_path { "/" } else { &path[site_path.len()..] };
    let response = match rest {
        "/" => dashboard_response(&ctx.runtime, request, record, records, site_path).await,
        "/api.json" => dashboard_json_response(&ctx.runtime, record, records).await,
        "/status.json" if request.method() == http::Method::GET => {
            site_status_json_response(&ctx.runtime, record, records).await
        }
        "/resources.json" if request.method() == http::Method::GET => {
            site_resources_response(&ctx.runtime, &record.uid).await
        }
        "/deps" => json_panel(StatusCode::METHOD_NOT_ALLOWED, &json!({"error": "POST required"})),
        "/log" if request.method() == http::Method::GET => {
            if record.kind == rpx_core::registry::RecordKind::Static {
                json_panel(StatusCode::NOT_FOUND, &json!({"error": "this service has no log"}))
            } else {
                let tail_lines = options.tail_lines as usize;
                let log_path =
                    ctx.runtime.rpx_dir.join("sites").join(format!("{}.log", record.uid));
                sse_log_response(log_path, tail_lines)
            }
        }
        rest if rest.starts_with("/action/") => {
            let verb = &rest["/action/".len()..];
            site_action_response(request, &ctx.runtime, record, verb).await
        }
        _ => json_panel(StatusCode::NOT_FOUND, &json!({"error": "not found"})),
    };
    Some(response)
}

fn select_host_record<'a>(
    records: &'a [PersistentServiceRecord],
    host: &str,
    request_path: &str,
) -> Option<&'a PersistentServiceRecord> {
    let host = host.split(':').next().unwrap_or(host).trim_end_matches('.').to_ascii_lowercase();

    // Exact host match wins over any wildcard, mirroring the TS `matchHost`
    // semantics (exact first, then the most-specific suffix wildcard).
    let exact: Vec<&PersistentServiceRecord> = records
        .iter()
        .filter(|record| {
            record.to.as_deref().is_some_and(|candidate| candidate.eq_ignore_ascii_case(&host))
        })
        .collect();
    if let Some(found) = pick_path(exact, request_path) {
        return Some(found);
    }

    let mut wildcard: Vec<&PersistentServiceRecord> = records
        .iter()
        .filter(|record| {
            record.to.as_deref().is_some_and(|candidate| {
                !candidate.eq_ignore_ascii_case(&host) && host_pattern_matches(candidate, &host)
            })
        })
        .collect();
    wildcard
        .sort_by_key(|record| std::cmp::Reverse(record.to.as_deref().unwrap_or_default().len()));
    pick_path(wildcard, request_path)
}

fn request_host(request: &Request<Incoming>) -> String {
    let header = host_header(request.headers());
    if header.is_empty() {
        request.uri().authority().map(ToString::to_string).unwrap_or_default()
    } else {
        header
    }
}

/// Render a transport failure the way Bun's `fetch` renders it in the TS
/// baseline (`Proxy Error: ${fetchErr}` + `new Response(string)` headers).
fn proxy_fetch_error(error: &(dyn std::error::Error + 'static), host: &str) -> Response<RespBody> {
    let mut detail = error.to_string();
    let mut source = error.source();
    while let Some(cause) = source {
        detail.push_str(": ");
        detail.push_str(&cause.to_string());
        source = cause.source();
    }
    let message = if detail.contains("Connection refused") {
        "ECONNREFUSED: Unable to connect. Is the computer able to access the url?".to_owned()
    } else if detail.contains("failed to lookup address")
        || detail.contains("Name or service not known")
        || detail.to_ascii_lowercase().contains("dns error")
    {
        format!("getaddrinfo ENOTFOUND {host}")
    } else {
        error.to_string()
    };
    text_response(StatusCode::BAD_GATEWAY, format!("Proxy Error: TypeError: {message}"))
}

/// Forward a plain HTTP request to the selected upstream, streaming both bodies.
#[allow(clippy::too_many_lines)]
async fn proxy_http(
    request: Request<Incoming>,
    ctx: &Arc<ProxyContext>,
    record: &PersistentServiceRecord,
    default_port: u16,
    peer: SocketAddr,
    _is_https: bool,
) -> Result<Response<RespBody>> {
    let upstream = choose_upstream(record, default_port, request.uri().path(), &ctx.runtime);
    let path_rewrite = upstream.path_rewrite;
    let mut pool_guard = upstream.guard();
    let target_path = rewritten_path(record, &upstream, request.uri().path());
    let query = request.uri().query().map(|query| format!("?{query}")).unwrap_or_default();
    let path_and_query = format!("{target_path}{query}");
    let (scheme, host, port) = parse_upstream_origin(&upstream.origin)?;
    let Ok(slot) = ctx.admission.acquire(&format!("{scheme}://{host}:{port}")).await else {
        return Ok(crate::upstream_admission::service_unavailable());
    };

    let change_origin = record.change_origin == Some(true);
    let (parts, incoming_body) = request.into_parts();
    let request_method = parts.method.clone();
    let request_headers = parts.headers.clone();
    let absolute_uri = format!("{scheme}://{host}:{port}{path_and_query}");
    let mut builder = Request::builder().method(parts.method.clone()).uri(&absolute_uri);
    {
        let headers = builder.headers_mut().context("build request headers")?;
        for (name, value) in &parts.headers {
            if is_hop_by_hop(name)
                || name == http::header::HOST
                || is_forwarded_address_header(name)
                || (change_origin && name.as_str() == "origin")
            {
                continue;
            }
            headers.append(name.clone(), value.clone());
        }
        // The Host header always names the upstream `host:port` (TS behavior),
        // regardless of `changeOrigin`.
        headers.insert(
            http::header::HOST,
            HeaderValue::from_str(&format!("{host}:{port}"))
                .unwrap_or_else(|_| HeaderValue::from_static("localhost")),
        );
        if change_origin {
            // `changeOrigin` rewrites Origin to the upstream origin and drops the
            // client-supplied Origin; otherwise the client Origin is preserved.
            headers.insert(
                http::header::ORIGIN,
                HeaderValue::from_str(&format!("http://{host}:{port}"))
                    .unwrap_or_else(|_| HeaderValue::from_static("http://localhost")),
            );
        }
        insert_forwarded_headers(headers, &forwarded_host_name(&parts.headers), peer);
        // The baseline pooled transport always writes `connection: keep-alive`
        // after the forwarded headers; HTTP/1.1 defaults to it, but upstreams
        // that echo the header would otherwise see a difference.
        headers.insert(http::header::CONNECTION, HeaderValue::from_static("keep-alive"));
    }
    let limited_request = Limited::new(incoming_body, max_body_size())
        .map_err(|error| -> crate::http_util::BoxError { error })
        .boxed();
    let outbound = builder.body(limited_request).context("build upstream request")?;

    let response = match request_timeout() {
        Some(duration) => {
            match tokio::time::timeout(duration, ctx.client.request(outbound)).await {
                Ok(Ok(response)) => response,
                Ok(Err(error)) => return Ok(proxy_fetch_error(&error, &host)),
                Err(_) => {
                    return Ok(crate::http_util::bare_text_response(
                        StatusCode::GATEWAY_TIMEOUT,
                        "Gateway Timeout",
                    ));
                }
            }
        }
        None => match ctx.client.request(outbound).await {
            Ok(response) => response,
            Err(error) => return Ok(proxy_fetch_error(&error, &host)),
        },
    };

    pool_guard.success();
    let (parts, incoming) = response.into_parts();
    let mut response_builder = Response::builder().status(parts.status).version(parts.version);
    if let Some(response_headers) = response_builder.headers_mut() {
        for (name, value) in &parts.headers {
            if !is_hop_by_hop(name) {
                response_headers.append(name.clone(), value.clone());
            }
        }
    }
    let body = bounded_idle_body(incoming, response_body_idle_timeout());
    let response = response_builder
        .body(body)
        .unwrap_or_else(|_| text_response(StatusCode::BAD_GATEWAY, "Bad Gateway".to_owned()));
    // Compress eligible text responses at the proxy boundary (TS
    // `compressResponseForClient`); exemptions live in the helper.
    let response = compress_response(&request_method, &request_headers, response).await?;
    let response = if request_method == http::Method::HEAD {
        // Bun keeps the upstream `content-length` on HEAD responses: the
        // declared representation length describes the GET body and must be
        // forwarded even though the response itself carries no bytes.
        let mut response = response;
        response.headers_mut().remove(http::header::TRANSFER_ENCODING);
        response
    } else if response.status() == StatusCode::NO_CONTENT
        || response.status() == StatusCode::NOT_MODIFIED
    {
        crate::http_util::bodyless_response(response)
    } else if path_rewrite {
        // Path-rewrite routes go through the baseline's `fetch` wrapper, which
        // always drops the declared length and frames the body as chunked.
        crate::http_util::streamed_response_body(response)
    } else if record.kind == rpx_core::registry::RecordKind::Static
        && !response.headers().contains_key(http::header::CONTENT_ENCODING)
    {
        crate::http_util::pass_through_response_body(response)
    } else {
        crate::http_util::framed_response_body(response).await
    };
    Ok(crate::upstream_admission::hold_slot(response, slot))
}

#[allow(clippy::too_many_lines)]
/// Maximum bytes buffered between the client WS upgrade and the upstream open.
///
/// Mirrors the baseline's `RPX_MAX_WS_PENDING_BYTES`: an invalid/non-positive
/// value falls back to 8 MiB, matching `Math.max(0, Number(env)) || 8 MiB`.
fn ws_pending_limit() -> usize {
    parse_ws_pending_limit(std::env::var("RPX_MAX_WS_PENDING_BYTES").ok().as_deref())
}

fn parse_ws_pending_limit(raw: Option<&str>) -> usize {
    const DEFAULT: usize = 8 * 1024 * 1024;
    raw.and_then(|raw| raw.trim().parse::<i64>().ok()).map_or(DEFAULT, |value| {
        if value > 0 { usize::try_from(value).unwrap_or(DEFAULT) } else { DEFAULT }
    })
}

#[allow(clippy::too_many_lines)]
async fn proxy_websocket(
    request: &mut Request<Incoming>,
    ctx: &Arc<ProxyContext>,
    record: &PersistentServiceRecord,
    default_port: u16,
    peer: SocketAddr,
    _is_https: bool,
) -> Result<Response<RespBody>> {
    let client_upgrade = hyper::upgrade::on(&mut *request);
    let upstream = choose_upstream(record, default_port, request.uri().path(), &ctx.runtime);
    let mut pool_guard = upstream.guard();
    let target_path = rewritten_path(record, &upstream, request.uri().path());
    let query = request.uri().query().map(|query| format!("?{query}")).unwrap_or_default();
    let path_and_query = format!("{target_path}{query}");
    let (scheme, host, port) = parse_upstream_origin(&upstream.origin)?;
    let connector = Arc::clone(&ctx.connector);
    let connect_fut = connector.connect(host.clone(), port, scheme == "https", host.clone());
    let io = match connect_timeout() {
        Some(duration) => match tokio::time::timeout(duration, connect_fut).await {
            Ok(Ok(io)) => io,
            Ok(Err(error)) => return Err(error),
            Err(_) => {
                return Ok(text_response(
                    StatusCode::GATEWAY_TIMEOUT,
                    "rpx: upstream connect timed out\n".to_owned(),
                ));
            }
        },
        None => connect_fut.await?,
    };
    let (mut sender, connection) =
        client_http1::Builder::new().handshake(io).await.context("upstream ws handshake")?;
    tokio::spawn(async move {
        let _ = connection.with_upgrades().await;
    });
    let mut builder = Request::builder().method(request.method().clone()).uri(&path_and_query);
    {
        let headers = builder.headers_mut().context("build ws headers")?;
        for (name, value) in request.headers() {
            // Drop hop-by-hop framing headers, but keep the transparent upgrade
            // directive and the Sec-WebSocket-* handshake parameters so the
            // upstream completes the WS upgrade.
            if name == http::header::HOST
                || is_forwarded_address_header(name)
                || (is_hop_by_hop(name) && !is_ws_upgrade_header(name))
            {
                continue;
            }
            headers.append(name.clone(), value.clone());
        }
        headers.insert(
            http::header::HOST,
            HeaderValue::from_str(&format!("{host}:{port}"))
                .unwrap_or_else(|_| HeaderValue::from_static("localhost")),
        );
        insert_forwarded_headers(headers, &request_host(request), peer);
    }
    let outbound = builder.body(Full::<Bytes>::new(Bytes::new())).context("build ws request")?;
    let mut response = match request_timeout() {
        Some(duration) => match tokio::time::timeout(duration, sender.send_request(outbound)).await
        {
            Ok(Ok(response)) => response,
            Ok(Err(error)) => return Err(error).context("upstream ws request"),
            Err(_) => {
                return Ok(crate::http_util::bare_text_response(
                    StatusCode::GATEWAY_TIMEOUT,
                    "Gateway Timeout",
                ));
            }
        },
        None => sender.send_request(outbound).await.context("upstream ws request")?,
    };
    pool_guard.success();
    if response.status() != StatusCode::SWITCHING_PROTOCOLS {
        let (parts, incoming) = response.into_parts();
        let mut result = Response::builder().status(parts.status);
        if let Some(result_headers) = result.headers_mut() {
            for (name, value) in &parts.headers {
                if !is_hop_by_hop(name) {
                    result_headers.append(name.clone(), value.clone());
                }
            }
        }
        let body = bounded_idle_body(incoming, response_body_idle_timeout());
        return Ok(result.body(body)?);
    }
    let upstream_upgrade = hyper::upgrade::on(&mut response);
    let mut response_headers = HeaderMap::new();
    for (name, value) in response.headers() {
        if !is_hop_by_hop(name) || is_ws_special_header(name) {
            response_headers.insert(name.clone(), value.clone());
        }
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
        let (mut client_r, mut client_w) = tokio::io::split(TokioIo::new(client_io));
        let (up_r, mut up_w) = tokio::io::split(TokioIo::new(upstream_io));
        // The baseline caps bytes queued between the HTTP upgrade and the
        // upstream WS open. Hyper hands those read-ahead bytes to us with the
        // upgraded stream, so drain what is immediately available and enforce
        // the same 8 MiB/1009 contract before relaying.
        let mut pending = Vec::new();
        let limit = ws_pending_limit();
        loop {
            let mut chunk = [0u8; 16 * 1024];
            match tokio::time::timeout(
                Duration::from_millis(20),
                tokio::io::AsyncReadExt::read(&mut client_r, &mut chunk),
            )
            .await
            {
                Ok(Ok(0)) | Err(_) => break,
                Ok(Ok(read)) => {
                    pending.extend_from_slice(&chunk[..read]);
                    if pending.len() > limit {
                        let _ =
                            tokio::io::AsyncWriteExt::write_all(&mut client_w, &[0x88, 0x00]).await;
                        let _ = tokio::io::AsyncWriteExt::flush(&mut client_w).await;
                        return;
                    }
                }
                Ok(Err(_)) => return,
            }
        }
        if !pending.is_empty()
            && tokio::io::AsyncWriteExt::write_all(&mut up_w, &pending).await.is_err()
        {
            return;
        }
        let a = tokio::spawn(relay_tunnel(client_r, up_w));
        let b = tokio::spawn(relay_tunnel(up_r, client_w));
        let _ = a.await;
        let _ = b.await;
    });
    Ok(out)
}

struct SelectedUpstream {
    origin: String,
    pool: Option<Arc<crate::load_balance::UpstreamPool>>,
    /// Selected by a `pathRewrites` entry rather than the record's main route.
    path_rewrite: bool,
}

impl SelectedUpstream {
    fn guard(&self) -> UpstreamGuard {
        UpstreamGuard {
            pool: self.pool.as_ref().map(|pool| (Arc::clone(pool), self.origin.clone())),
            success: false,
        }
    }
}

struct UpstreamGuard {
    pool: Option<(Arc<crate::load_balance::UpstreamPool>, String)>,
    success: bool,
}

impl UpstreamGuard {
    fn success(&mut self) {
        self.success = true;
        if let Some((pool, url)) = &self.pool {
            pool.mark_success(url);
        }
    }
}

impl Drop for UpstreamGuard {
    fn drop(&mut self) {
        if let Some((pool, url)) = &self.pool {
            if !self.success {
                pool.mark_failure(url);
            }
            pool.release(url);
        }
    }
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
            let Some(from) = rewrite.from.as_deref() else {
                continue;
            };
            let Some(to) = rewrite.to.as_deref() else {
                continue;
            };
            if (path == from || path.starts_with(&format!("{from}/")))
                && best.as_ref().is_none_or(|(len, _)| from.len() > *len)
            {
                best = Some((from.len(), to.to_owned()));
            }
        }
        if let Some((_, to)) = best {
            return SelectedUpstream { origin: to, pool: None, path_rewrite: true };
        }
    }
    if let Some(pool) = runtime.upstream_pool(record)
        && let Some(origin) = pool.select()
    {
        return SelectedUpstream { origin, pool: Some(pool), path_rewrite: false };
    }
    if let Some(from) = &record.from {
        let candidates = upstream_candidates(from);
        if !candidates.is_empty() {
            let index = runtime.next_round_robin(candidates.len());
            return SelectedUpstream {
                origin: candidates[index].clone(),
                pool: None,
                path_rewrite: false,
            };
        }
    }
    SelectedUpstream {
        origin: format!("127.0.0.1:{default_port}"),
        pool: None,
        path_rewrite: false,
    }
}

fn rewritten_path(
    record: &PersistentServiceRecord,
    upstream: &SelectedUpstream,
    path: &str,
) -> String {
    let mut current = path.to_owned();
    if let Some(rewrites) = &record.path_rewrites {
        for rewrite in rewrites {
            let from = rewrite.from.as_deref().unwrap_or_default();
            let to = rewrite.to.as_deref().unwrap_or_default();
            if to == upstream.origin
                && (current == from || current.starts_with(&format!("{from}/")))
                && rewrite.strip_prefix == Some(true)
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

fn build_redirect(redirect: &RedirectConfig, uri: &Uri) -> Result<Response<RespBody>> {
    let (status, location) = redirect_parts(redirect, uri, RedirectMode::Proxy);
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
    let (dir, spa, max_age, clean_urls, dotfiles, rewrite_style) = match &record.r#static {
        Some(StaticConfig::Dir(dir)) => (
            dir.clone(),
            false,
            0u64,
            record.clean_urls.unwrap_or(false),
            "deny".to_owned(),
            "directory".to_owned(),
        ),
        Some(StaticConfig::Options(options)) => (
            options.dir.clone().unwrap_or_else(|| ".".to_owned()),
            options.spa.unwrap_or(false),
            options.max_age.unwrap_or(0),
            record.clean_urls.unwrap_or(false),
            options.dotfiles.clone().unwrap_or_else(|| "deny".to_owned()),
            options.path_rewrite_style.clone().unwrap_or_else(|| "directory".to_owned()),
        ),
        None => return Ok(text_response(StatusCode::NOT_FOUND, "Not Found".to_owned())),
    };
    let base = static_base_dir(&dir, record.cwd.as_deref().map(Path::new));
    let Ok(base_real) = tokio::fs::canonicalize(&base).await else {
        return Ok(text_response(StatusCode::NOT_FOUND, "Not Found".to_owned()));
    };
    let mount =
        record.path.as_deref().filter(|prefix| *prefix != "/" && !prefix.is_empty()).unwrap_or("");
    let raw_path = request.uri().path();
    let path = record
        .path
        .as_deref()
        .filter(|prefix| *prefix != "/" && !prefix.is_empty())
        .and_then(|prefix| raw_path.strip_prefix(prefix))
        .unwrap_or(raw_path);
    let Some(rel) = safe_static_relative(path) else {
        return Ok(text_response(StatusCode::FORBIDDEN, "Forbidden".to_owned()));
    };
    // The baseline denies hidden segments unless `dotfiles: "allow"`;
    // `.well-known` stays exempt either way.
    if dotfiles == "deny" && has_hidden_static_segment(&rel) {
        return Ok(text_response(StatusCode::FORBIDDEN, "Forbidden".to_owned()));
    }
    let rel_string = rel.to_string_lossy().into_owned();

    // Static cleanUrls: redirect an explicit `.html` request to its clean URL,
    // restoring the mount prefix and keeping the query string.
    if clean_urls && rel_string.to_ascii_lowercase().ends_with(".html") {
        let location = clean_url_location(mount, &rel_string, request.uri().query());
        let mut response = Response::new(full_body(Bytes::new()));
        *response.status_mut() = StatusCode::MOVED_PERMANENTLY;
        response.headers_mut().insert(
            http::header::LOCATION,
            HeaderValue::from_str(&location).context("clean-url location")?,
        );
        return Ok(response);
    }

    let (file_real, metadata, cache_control) = match lookup_static_asset(
        &base,
        &base_real,
        &rel_string,
        raw_path,
        spa,
        max_age,
        &rewrite_style,
    )
    .await
    {
        StaticLookup::Found { file, metadata, cache_control } => (file, metadata, cache_control),
        StaticLookup::Forbidden => {
            return Ok(text_response(StatusCode::FORBIDDEN, "Forbidden".to_owned()));
        }
        StaticLookup::NotFound => {
            return Ok(text_response(StatusCode::NOT_FOUND, "Not Found".to_owned()));
        }
    };

    let bytes = tokio::fs::read(&file_real).await?;
    let mut response = Response::new(full_body(bytes));
    insert_static_file_headers(
        response.headers_mut(),
        &file_real,
        metadata.len(),
        metadata.modified().ok(),
        &cache_control,
    );
    Ok(response)
}

enum StaticLookup {
    Found { file: PathBuf, metadata: Box<std::fs::Metadata>, cache_control: String },
    Forbidden,
    NotFound,
}

/// Resolve the baseline's candidate order: primary rewrite, exact
/// extensionless path, `<path>/index.html`, then the uncached SPA fallback.
async fn lookup_static_asset(
    base: &Path,
    base_real: &Path,
    rel: &str,
    raw_path: &str,
    spa: bool,
    max_age: u64,
    rewrite_style: &str,
) -> StaticLookup {
    let mut candidates = Vec::new();
    let ext = Path::new(rel)
        .extension()
        .and_then(|ext| ext.to_str())
        .map(str::to_ascii_lowercase)
        .unwrap_or_default();
    let primary = if rel.is_empty() || raw_path.ends_with('/') {
        Some(PathBuf::from(rel).join("index.html"))
    } else if !ext.is_empty() {
        Some(PathBuf::from(rel))
    } else if rewrite_style == "flat" {
        Some(PathBuf::from(format!("{rel}.html")))
    } else {
        Some(PathBuf::from(rel).join("index.html"))
    };
    if let Some(primary) = primary {
        candidates.push(base.join(primary));
    }
    if !rel.is_empty() && !raw_path.ends_with('/') {
        let direct = base.join(rel);
        if !candidates.contains(&direct) {
            candidates.push(direct.clone());
        }
        let dir_index = direct.join("index.html");
        if !candidates.contains(&dir_index) {
            candidates.push(dir_index);
        }
    }

    for candidate in candidates {
        let Ok(file) = tokio::fs::canonicalize(&candidate).await else {
            continue;
        };
        if !file.starts_with(base_real) {
            return StaticLookup::Forbidden;
        }
        let Ok(metadata) = tokio::fs::metadata(&file).await else {
            continue;
        };
        if metadata.is_file() {
            let cache_control = if max_age > 0 {
                format!("public, max-age={max_age}")
            } else {
                "no-cache".to_owned()
            };
            return StaticLookup::Found { file, metadata: Box::new(metadata), cache_control };
        }
    }

    if spa {
        let index = base.join("index.html");
        let Ok(file) = tokio::fs::canonicalize(&index).await else {
            return StaticLookup::NotFound;
        };
        if !file.starts_with(base_real) {
            return StaticLookup::Forbidden;
        }
        let Ok(metadata) = tokio::fs::metadata(&file).await else {
            return StaticLookup::NotFound;
        };
        if metadata.is_file() {
            // SPA fallback is never cached (TS `serveStaticFile`).
            return StaticLookup::Found {
                file,
                metadata: Box::new(metadata),
                cache_control: "no-cache".to_owned(),
            };
        }
    }
    StaticLookup::NotFound
}

/// Headers emitted by the baseline's `buildStaticFileResponse`: the MIME type
/// follows the requested candidate (falling back to the real path), and every
/// file carries strong length plus a weak size/mtime validator and byte-range
/// advertisement.
fn insert_static_file_headers(
    headers: &mut HeaderMap,
    file: &Path,
    size: u64,
    modified: Option<std::time::SystemTime>,
    cache_control: &str,
) {
    let content_type = crate::http_util::content_type_for(file);
    if let Ok(value) = HeaderValue::from_str(content_type) {
        headers.insert(http::header::CONTENT_TYPE, value);
    }
    // Bun's file-backed responses add an inline disposition for opaque
    // (`application/octet-stream`) payloads.
    if content_type == "application/octet-stream"
        && let Some(name) = file.file_name().and_then(|name| name.to_str())
        && let Ok(value) = HeaderValue::from_str(&format!("inline; filename=\"{name}\""))
    {
        headers.insert(http::header::CONTENT_DISPOSITION, value);
    }
    if let Ok(value) = HeaderValue::from_str(cache_control) {
        headers.insert(http::header::CACHE_CONTROL, value);
    }
    headers.insert(http::header::CONTENT_LENGTH, HeaderValue::from(size));
    headers.insert(http::header::ACCEPT_RANGES, HeaderValue::from_static("bytes"));
    if let Some(modified) = modified {
        let millis = modified
            .duration_since(std::time::UNIX_EPOCH)
            .map_or(0, |duration| u64::try_from(duration.as_millis()).unwrap_or(u64::MAX));
        let etag = format!("W/\"{size:x}-{millis:x}\"");
        if let Ok(value) = HeaderValue::from_str(&etag) {
            headers.insert(http::header::ETAG, value);
        }
        if let Ok(value) = HeaderValue::from_str(&httpdate::fmt_http_date(modified)) {
            headers.insert(http::header::LAST_MODIFIED, value);
        }
    }
}

#[cfg(test)]
fn resolve_static_file(
    base: &Path,
    rel: &str,
    spa: bool,
    clean_urls: bool,
    style: &str,
) -> Option<PathBuf> {
    proxy_static_candidates(rel, spa, clean_urls, style)
        .into_iter()
        .map(|candidate| base.join(candidate))
        .find(|candidate| candidate.is_file())
}

/// Extract the pathname from an absolute `Referer` URL, when it parses.
fn referer_path(referer: &str) -> Option<&str> {
    let after_scheme = referer.split("://").nth(1)?;
    let slash = after_scheme.find('/')?;
    Some(&after_scheme[slash..])
}

/// Build a panel JSON response with `no-store`, matching the TS dashboard
/// middleware headers.
fn json_panel(status: StatusCode, value: &serde_json::Value) -> Response<RespBody> {
    let mut response = json_response(status, value);
    response
        .headers_mut()
        .insert(http::header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

async fn dashboard_payload(
    runtime: &Arc<Runtime>,
    record: &PersistentServiceRecord,
    records: &[PersistentServiceRecord],
) -> serde_json::Value {
    let statuses = runtime.statuses().await;
    let status = statuses.iter().find(|status| status.uid == record.uid);
    let services: Vec<serde_json::Value> = records
        .iter()
        .map(|item| {
            crate::dashboard::site_dto(
                item,
                statuses.iter().find(|status| status.uid == item.uid),
                &statuses,
                records,
                None,
            )
        })
        .collect();
    serde_json::json!({
        "service": crate::dashboard::site_dto(record, status, &statuses, records, None),
        "services": services,
    })
}

async fn dashboard_json_response(
    runtime: &Arc<Runtime>,
    record: &PersistentServiceRecord,
    records: &[PersistentServiceRecord],
) -> Response<RespBody> {
    let payload = dashboard_payload(runtime, record, records).await;
    json_response(StatusCode::OK, &payload)
}

async fn site_status_json_response(
    runtime: &Arc<Runtime>,
    record: &PersistentServiceRecord,
    records: &[PersistentServiceRecord],
) -> Response<RespBody> {
    let statuses = runtime.statuses().await;
    let mut dto = crate::dashboard::site_dto(
        record,
        statuses.iter().find(|status| status.uid == record.uid),
        &statuses,
        records,
        None,
    );
    crate::dashboard::inject_live_pid(&mut dto, runtime.live_pid(&record.uid).await);
    json_panel(StatusCode::OK, &dto)
}

async fn site_resources_response(runtime: &Arc<Runtime>, uid: &str) -> Response<RespBody> {
    // A starting site has no published status yet, but it does have a pid: the
    // baseline samples the supervisor entry, so the panel's Resources line is
    // filled from the moment the child exists.
    let pid = match runtime.live_pid(uid).await {
        Some(pid) => Some(pid),
        None => runtime
            .statuses()
            .await
            .iter()
            .find(|status| status.uid == uid)
            .and_then(|status| status.pid),
    };
    let Some(pid) = pid else {
        return json_panel(
            StatusCode::CONFLICT,
            &json!({"code": "target-unavailable", "error": "service has no live process"}),
        );
    };
    json_panel(StatusCode::OK, &crate::daemon::process_resource_dto(pid).await)
}

async fn site_action_response(
    request: &Request<Incoming>,
    runtime: &Arc<Runtime>,
    record: &PersistentServiceRecord,
    verb: &str,
) -> Response<RespBody> {
    if !matches!(verb, "start" | "stop" | "restart" | "pin-upstream") {
        return json_panel(StatusCode::NOT_FOUND, &json!({"error": "unknown action"}));
    }
    if request.method() != http::Method::POST {
        return json_panel(StatusCode::METHOD_NOT_ALLOWED, &json!({"error": "POST required"}));
    }
    if request.headers().get("x-rpx-action").and_then(|value| value.to_str().ok()) != Some("1") {
        return json_panel(StatusCode::FORBIDDEN, &json!({"error": "missing x-rpx-action header"}));
    }
    if verb == "pin-upstream" {
        let Some(pin) = crate::dashboard::parse_pin_port_query(request.uri().query()) else {
            return json_panel(StatusCode::BAD_REQUEST, &json!({"error": "invalid port"}));
        };
        if record.kind != rpx_core::registry::RecordKind::Managed {
            return json_panel(
                StatusCode::BAD_REQUEST,
                &json!({"error": "static service has no managed process"}),
            );
        }
        let port = match pin {
            crate::dashboard::PinPortQuery::Port(port) => Some(port),
            crate::dashboard::PinPortQuery::Auto => None,
        };
        return match runtime.pin_upstream(&record.uid, port).await {
            Ok(()) => json_panel(StatusCode::OK, &json!({"ok": true})),
            Err(crate::runtime::PinUpstreamError::Unknown) => {
                json_panel(StatusCode::NOT_FOUND, &json!({"error": "unknown service uid"}))
            }
            Err(error) => json_panel(StatusCode::BAD_REQUEST, &json!({"error": error.to_string()})),
        };
    }
    if record.kind != rpx_core::registry::RecordKind::Managed {
        return json_panel(
            StatusCode::BAD_REQUEST,
            &json!({"error": "static service has no managed process"}),
        );
    }
    if verb != "stop" && runtime.is_starting(&record.uid).await {
        return json_panel(
            StatusCode::CONFLICT,
            &json!({"error": "service operation in progress"}),
        );
    }
    let outcome = match verb {
        "start" => runtime.ensure_started(record).await.map(|_| ()),
        "stop" => runtime.stop_service(&record.uid).await.map(|_| ()),
        "restart" => match runtime.stop_service(&record.uid).await {
            Ok(_) => runtime.ensure_started(record).await.map(|_| ()),
            Err(error) => Err(error),
        },
        _ => unreachable!("validated above"),
    };
    match outcome {
        Ok(()) => json_panel(StatusCode::OK, &json!({"ok": true})),
        Err(error) => {
            let message = error.to_string();
            let status = if message.to_ascii_lowercase().contains("in progress") {
                StatusCode::CONFLICT
            } else {
                StatusCode::INTERNAL_SERVER_ERROR
            };
            json_panel(status, &json!({"error": message}))
        }
    }
}

/// The name the baseline shows on splash pages: `site.host`, i.e. the public
/// hostname when there is one and the uid for listener-only definitions.
fn splash_host(record: &PersistentServiceRecord) -> String {
    record.to.clone().filter(|host| !host.is_empty()).unwrap_or_else(|| record.uid.clone())
}

/// Machine-readable startup failure for `serviceType: api` (baseline
/// `apiStartupFailure`): 502 JSON with the dashboard link instead of HTML.
fn api_startup_failure(
    ctx: &Arc<ProxyContext>,
    request: &Request<Incoming>,
    message: &str,
) -> Response<RespBody> {
    let mut payload = serde_json::Map::new();
    payload.insert("error".to_owned(), json!("service_startup_failed"));
    let mut message = message.to_owned();
    if let rpx_core::machine_config::DashboardConfig::Enabled(options) =
        ctx.runtime.machine_config().dashboard
    {
        let site_path = options.site_path.trim_end_matches('/');
        let host = request_host(request);
        let scheme = if request.uri().scheme_str() == Some("https") { "https" } else { "http" };
        let dashboard_url = format!("{scheme}://{host}{site_path}/");
        payload.insert("dashboardUrl".to_owned(), json!(dashboard_url));
        message = format!("{message}. Inspect service status and logs at {dashboard_url}");
    }
    payload.insert("message".to_owned(), json!(message));
    let response = json_response(StatusCode::BAD_GATEWAY, &serde_json::Value::Object(payload));
    crate::http_util::no_store(response)
}

fn is_api_service(record: &PersistentServiceRecord) -> bool {
    record.service_type == Some(rpx_core::registry::ServiceType::Api)
}

/// Whether a request should receive the boot-mode dashboard panel rather than
/// the plain splash: the dashboard is enabled, the service is web-facing, and
/// the browser asked for HTML (`Accept: text/html`, TS `canRenderBootPanel`).
fn can_render_boot_panel(
    request: &Request<Incoming>,
    ctx: &ProxyContext,
    record: &PersistentServiceRecord,
) -> bool {
    if record.service_type == Some(rpx_core::registry::ServiceType::Api) {
        return false;
    }
    if !matches!(
        ctx.runtime.machine_config().dashboard,
        rpx_core::machine_config::DashboardConfig::Enabled(_)
    ) {
        return false;
    }
    request.headers().get(http::header::ACCEPT).and_then(|value| value.to_str().ok()).is_some_and(
        |accept| {
            accept
                .split(',')
                .map(|part| part.trim().split(';').next().unwrap_or("").trim())
                .any(|media| media.eq_ignore_ascii_case("text/html"))
        },
    )
}

async fn render_boot_panel_response(
    request: &Request<Incoming>,
    ctx: &ProxyContext,
    record: &PersistentServiceRecord,
    records: &[PersistentServiceRecord],
    status: &crate::runtime::ServiceStatus,
    wake_blocked: Option<(u64, usize)>,
) -> Option<Response<RespBody>> {
    let rpx_core::machine_config::DashboardConfig::Enabled(options) =
        ctx.runtime.machine_config().dashboard
    else {
        return None;
    };
    let statuses = ctx.runtime.statuses().await;
    let mut dto =
        crate::dashboard::site_dto(record, Some(status), &statuses, records, wake_blocked);
    crate::dashboard::inject_live_pid(&mut dto, ctx.runtime.live_pid(&record.uid).await);
    let return_to = request
        .uri()
        .path_and_query()
        .map(|path| path.as_str().to_owned())
        .filter(|path| path.starts_with('/'))
        .unwrap_or_else(|| "/".to_owned());
    let bootstrap = json!({
        "status": dto,
        "returnTo": return_to,
        "daemonVersion": env!("CARGO_PKG_VERSION"),
    });
    let html = crate::dashboard::render_dashboard_html(crate::dashboard::RenderOptions {
        scope: "site",
        bootstrap,
        site_path: options.site_path.as_str(),
        boot: true,
        management_url: None,
        daemon_version: Some(env!("CARGO_PKG_VERSION")),
    });
    Some(html_response(StatusCode::OK, html))
}

fn spawn_on_demand_start(ctx: &Arc<ProxyContext>, record: &PersistentServiceRecord) {
    let runtime = Arc::clone(&ctx.runtime);
    let record = record.clone();
    tokio::spawn(async move {
        if let Err(error) = runtime.ensure_started(&record).await {
            runtime.log(format!("on-demand boot failed for {}: {error}", record.uid));
        }
    });
}

async fn present_starting(
    request: &Request<Incoming>,
    ctx: &Arc<ProxyContext>,
    record: &PersistentServiceRecord,
    records: &[PersistentServiceRecord],
    status: &crate::runtime::ServiceStatus,
    log_tail: &str,
) -> Response<RespBody> {
    if can_render_boot_panel(request, ctx, record)
        && let Some(response) =
            render_boot_panel_response(request, ctx, record, records, status, None).await
    {
        return response;
    }
    let tail = (!log_tail.is_empty()).then_some(log_tail);
    crate::dashboard::render_starting_page(&splash_host(record), 0, tail)
}

/// Read the trailing lines of the service's boot log for the failure splash.
/// A missing or unreadable log yields an empty tail.
fn read_log_tail(ctx: &ProxyContext, record: &PersistentServiceRecord) -> String {
    let log_path = ctx.runtime.rpx_dir.join("sites").join(format!("{}.log", record.uid));
    let Ok(content) = std::fs::read_to_string(log_path) else {
        return String::new();
    };
    let mut lines: Vec<&str> = content.lines().collect();
    if lines.len() > 20 {
        lines.drain(..lines.len() - 20);
    }
    lines.join("\n")
}

/// Strip the port and any trailing dot from a `Host` header value.
fn host_without_port(value: &str) -> String {
    value.split(':').next().unwrap_or(value).trim_end_matches('.').to_ascii_lowercase()
}

async fn dashboard_response(
    runtime: &Arc<Runtime>,
    request: &Request<Incoming>,
    record: &PersistentServiceRecord,
    records: &[PersistentServiceRecord],
    site_path: &str,
) -> Response<RespBody> {
    let statuses = runtime.statuses().await;
    let mut dto = crate::dashboard::site_dto(
        record,
        statuses.iter().find(|status| status.uid == record.uid),
        &statuses,
        records,
        None,
    );
    crate::dashboard::inject_live_pid(&mut dto, runtime.live_pid(&record.uid).await);
    // The baseline inlines exactly these three keys, in this order, so the
    // header's Home link and version span paint before the first poll.
    let host = request
        .headers()
        .get(http::header::HOST)
        .and_then(|value| value.to_str().ok())
        .map(host_without_port)
        .unwrap_or_default();
    let management_url = runtime.management_url_for(&host);
    let daemon_version = env!("CARGO_PKG_VERSION");
    // Key order is part of the bytes the panel ships: `status`, then
    // `managementUrl` (when the console knows its own address), then
    // `daemonVersion`.
    let mut bootstrap = serde_json::Map::new();
    bootstrap.insert("status".to_owned(), dto);
    if let Some(url) = management_url.as_deref() {
        bootstrap.insert("managementUrl".to_owned(), json!(url));
    }
    bootstrap.insert("daemonVersion".to_owned(), json!(daemon_version));
    let page = crate::dashboard::render_dashboard_html(crate::dashboard::RenderOptions {
        scope: "site",
        bootstrap: serde_json::Value::Object(bootstrap),
        site_path,
        boot: false,
        management_url: management_url.as_deref(),
        daemon_version: Some(daemon_version),
    });
    html_response(StatusCode::OK, page)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::http_util::upstream_candidates;
    use rpx_core::registry::{PathRewriteConfig, PersistentServiceRecord};
    use serde_json::json;
    use tempfile::TempDir;

    fn record(uid: &str, to: &str) -> PersistentServiceRecord {
        let mut record = PersistentServiceRecord::new_managed(
            uid.to_owned(),
            "/tmp".to_owned(),
            vec!["true".to_owned()],
            "now".to_owned(),
        );
        record.to = Some(to.to_owned());
        record
    }

    #[test]
    fn redirects_support_strings_objects_preserve_and_status() {
        let uri: Uri = "/old/path?q=1".parse().expect("uri");
        let string: RedirectConfig =
            serde_json::from_value(json!("example.test")).expect("redirect");
        let response = build_redirect(&string, &uri).expect("redirect");
        assert_eq!(response.status(), StatusCode::MOVED_PERMANENTLY);
        assert_eq!(response.headers()[http::header::LOCATION], "https://example.test/old/path?q=1");

        let object: RedirectConfig = serde_json::from_value(json!({
            "to": "https://target.test/",
            "status": 302,
            "preservePath": false
        }))
        .expect("redirect");
        let response = build_redirect(&object, &uri).expect("redirect");
        assert_eq!(response.status(), StatusCode::FOUND);
        assert_eq!(response.headers()[http::header::LOCATION], "https://target.test");

        let root: Uri = "/".parse().expect("uri");
        let string: RedirectConfig = serde_json::from_value(json!("example.test")).expect("root");
        let response = build_redirect(&string, &root).expect("root");
        // preservePath on the bare root keeps one trailing slash (TS `buildRedirectLocation`).
        assert_eq!(response.headers()[http::header::LOCATION], "https://example.test/");
        let with_query: Uri = "/x?a=b".parse().expect("uri");
        let bad_status: RedirectConfig =
            serde_json::from_value(json!({"to": "example.test", "status": 1000}))
                .expect("bad status");
        let response = build_redirect(&bad_status, &with_query).expect("bad status");
        assert_eq!(response.status(), StatusCode::FOUND);
        assert_eq!(response.headers()[http::header::LOCATION], "https://example.test/x?a=b");
    }

    #[test]
    fn static_file_resolution_covers_index_clean_urls_flat_spa_and_missing() {
        let dir = TempDir::new().expect("tempdir");
        let base = dir.path();
        std::fs::create_dir_all(base.join("docs")).expect("dirs");
        std::fs::write(base.join("index.html"), "root").expect("write");
        std::fs::write(base.join("about.html"), "about").expect("write");
        std::fs::write(base.join("docs/index.html"), "docs").expect("write");
        assert_eq!(
            resolve_static_file(base, "", false, false, "directory"),
            Some(base.join("index.html"))
        );
        assert_eq!(
            resolve_static_file(base, "docs", false, false, "directory"),
            Some(base.join("docs/index.html"))
        );
        assert_eq!(
            resolve_static_file(base, "about.html", false, false, "directory"),
            Some(base.join("about.html"))
        );
        assert_eq!(
            resolve_static_file(base, "about", true, true, "clean"),
            Some(base.join("about.html"))
        );
        assert_eq!(
            resolve_static_file(base, "about", false, false, "flat"),
            Some(base.join("about.html"))
        );
        assert_eq!(resolve_static_file(base, "missing", false, false, "directory"), None);
        assert_eq!(
            resolve_static_file(base, "missing", true, false, "directory"),
            Some(base.join("index.html"))
        );
        let empty = TempDir::new().expect("empty");
        assert_eq!(resolve_static_file(empty.path(), "", true, false, "directory"), None);
    }

    #[test]
    fn safe_relative_path_normalizes_traversal_but_rejects_controls_backslashes() {
        assert_eq!(safe_static_relative("/a//b/./c").as_deref(), Some(Path::new("a/b/c")));
        // `..` segments normalize against the root (clamped away) rather than
        // being rejected outright; traversal above the base cannot escape.
        assert_eq!(safe_static_relative("/a/%2e%2e/b").as_deref(), Some(Path::new("b")));
        assert_eq!(safe_static_relative("/a/..%2Fb").as_deref(), Some(Path::new("b")));
        assert_eq!(safe_static_relative("/../a").as_deref(), Some(Path::new("a")));
        assert_eq!(safe_static_relative("/a\\b"), None);
        assert_eq!(safe_static_relative("/a%5Cb"), None);
        assert_eq!(safe_static_relative("/a%00b"), None);
        assert_eq!(safe_static_relative("/a%0Ab"), None);
        assert_eq!(safe_static_relative("/a%zz"), None);
        assert_eq!(safe_static_relative("/a%"), None);
        assert_eq!(safe_static_relative("/a%20b").as_deref(), Some(Path::new("a b")));
        assert_eq!(safe_static_relative("/%E4%B8%AD").as_deref(), Some(Path::new("中")));
        assert_eq!(safe_static_relative("/%FF"), None);
        assert_eq!(safe_static_relative("/"), Some(PathBuf::new()));
    }

    #[test]
    fn load_balanced_from_array_is_selected_round_robin() {
        let mut rec = record("lb", "app.test");
        rec.from = Some(serde_json::json!(["http://127.0.0.1:9101", "http://127.0.0.1:9102"]));
        let runtime = Runtime::new(
            TempDir::new().expect("d1").path().to_path_buf(),
            TempDir::new().expect("d2").path().to_path_buf(),
            TempDir::new().expect("d3").path().to_path_buf(),
            "127.0.0.1".to_owned(),
            0,
            0,
            3000,
            1000,
            false,
            false,
        )
        .expect("runtime");
        let first = choose_upstream(&rec, 4000, "/", &runtime);
        let second = choose_upstream(&rec, 4000, "/", &runtime);
        assert_eq!(first.origin, "http://127.0.0.1:9101");
        assert_eq!(second.origin, "http://127.0.0.1:9102");
        assert!(first.pool.is_some());
    }

    #[test]
    fn host_record_selection_uses_longest_matching_path_and_case_insensitive_host() {
        let mut root = record("00000000000000000000000000000001", "app.test");
        root.path = Some("/".to_owned());
        let mut api = record("00000000000000000000000000000002", "app.test");
        api.path = Some("/api".to_owned());
        let records = vec![root, api];
        let chosen = select_host_record(&records, "APP.TEST:8443", "/api/users").expect("api");
        assert_eq!(chosen.uid, "00000000000000000000000000000002");
        assert_eq!(
            select_host_record(&records, "app.test.", "/").expect("root").uid,
            "00000000000000000000000000000001"
        );
        assert_eq!(
            select_host_record(&records, "app.test", "/apix").expect("root").uid,
            "00000000000000000000000000000001"
        );
        assert!(select_host_record(&records, "other.test", "/").is_none());
        assert!(select_host_record(&[], "app.test", "/").is_none());
    }

    #[test]
    fn wildcard_host_routes_exact_first_then_longest_suffix_and_skip_bare_apex() {
        let mut broad = record("00000000000000000000000000000003", "*.app.test");
        broad.path = Some("/".to_owned());
        let mut narrow = record("00000000000000000000000000000004", "*.api.app.test");
        narrow.path = Some("/".to_owned());
        let records = vec![broad, narrow];

        // Subdomains match the wildcard; the narrow suffix wins over the broad one.
        assert_eq!(
            select_host_record(&records, "deep.api.app.test", "/").expect("narrow").uid,
            "00000000000000000000000000000004"
        );
        assert_eq!(
            select_host_record(&records, "other.app.test", "/").expect("broad").uid,
            "00000000000000000000000000000003"
        );
        // The bare apex does not match a wildcard; a look-alike domain does not either.
        assert!(select_host_record(&records, "app.test", "/").is_none());
        assert!(select_host_record(&records, "notapp.test", "/").is_none());
    }

    #[test]
    fn rewrite_selection_and_path_rewriting() {
        let mut rec = record("u", "app.test");
        rec.path_rewrites = Some(vec![
            PathRewriteConfig {
                from: Some("/api".to_owned()),
                to: Some("http://127.0.0.1:9001".to_owned()),
                strip_prefix: Some(true),
                extra: serde_json::Map::new(),
            },
            PathRewriteConfig {
                from: Some("/api/admin".to_owned()),
                to: Some("http://127.0.0.1:9002".to_owned()),
                strip_prefix: Some(true),
                extra: serde_json::Map::new(),
            },
            PathRewriteConfig {
                from: Some("/keep".to_owned()),
                to: Some("http://127.0.0.1:9003".to_owned()),
                strip_prefix: None,
                extra: serde_json::Map::new(),
            },
        ]);
        let runtime = Runtime::new(
            TempDir::new().expect("d1").path().to_path_buf(),
            TempDir::new().expect("d2").path().to_path_buf(),
            TempDir::new().expect("d3").path().to_path_buf(),
            "127.0.0.1".to_owned(),
            0,
            0,
            3000,
            1000,
            false,
            false,
        )
        .expect("runtime");
        let selected = choose_upstream(&rec, 4000, "/api/admin/users", &runtime);
        assert_eq!(selected.origin, "http://127.0.0.1:9002");
        assert_eq!(rewritten_path(&rec, &selected, "/api/admin/users"), "/users");
        let selected = choose_upstream(&rec, 4000, "/api/users", &runtime);
        assert_eq!(selected.origin, "http://127.0.0.1:9001");
        assert_eq!(rewritten_path(&rec, &selected, "/api"), "/");
        assert_eq!(rewritten_path(&rec, &selected, "/api/users"), "/users");
        assert_eq!(rewritten_path(&rec, &selected, "/other"), "/other");
        let keep = choose_upstream(&rec, 4000, "/keep/x", &runtime);
        assert_eq!(rewritten_path(&rec, &keep, "/keep/x"), "/keep/x");
        let fallback = choose_upstream(&rec, 4567, "/else", &runtime);
        assert_eq!(fallback.origin, "127.0.0.1:4567");
    }

    #[test]
    fn upstream_candidates_and_round_robin() {
        assert_eq!(upstream_candidates(&json!("http://a:1")), ["http://a:1"]);
        assert_eq!(
            upstream_candidates(&json!(["http://a:1", {"url": "http://b:2"}, 3, {"no": 1}])),
            ["http://a:1", "http://b:2"]
        );
        assert_eq!(upstream_candidates(&json!({"url": "http://a"})).len(), 0);
        let runtime = Runtime::new(
            TempDir::new().expect("d1").path().to_path_buf(),
            TempDir::new().expect("d2").path().to_path_buf(),
            TempDir::new().expect("d3").path().to_path_buf(),
            "127.0.0.1".to_owned(),
            0,
            0,
            3000,
            1000,
            false,
            false,
        )
        .expect("runtime");
        let mut rec = record("u", "app.test");
        rec.from = Some(serde_json::json!("http://a:1"));
        assert_eq!(choose_upstream(&rec, 4000, "/", &runtime).origin, "http://a:1");
        rec.from = Some(serde_json::json!("http://a:1"));
    }

    #[test]
    fn parse_upstream_handles_urls_plain_authorities_and_errors() {
        assert_eq!(
            parse_upstream_origin("http://127.0.0.1:9000").expect("http"),
            ("http".to_owned(), "127.0.0.1".to_owned(), 9000)
        );
        assert_eq!(
            parse_upstream_origin("https://example.test").expect("https"),
            ("https".to_owned(), "example.test".to_owned(), 443)
        );
        assert_eq!(
            parse_upstream_origin("HTTP://Example.Test:8080/path").expect("upper"),
            ("http".to_owned(), "example.test".to_owned(), 8080)
        );
        assert_eq!(
            parse_upstream_origin("localhost:3100").expect("plain"),
            ("http".to_owned(), "localhost".to_owned(), 3100)
        );
        assert_eq!(
            parse_upstream_origin("localhost").expect("no port"),
            ("http".to_owned(), "localhost".to_owned(), 80)
        );
        assert_eq!(
            parse_upstream_origin("localhost/path").expect("path"),
            ("http".to_owned(), "localhost".to_owned(), 80)
        );
        assert!(parse_upstream_origin("://bad").is_err());
        assert!(parse_upstream_origin("http://[bad").is_err());
    }

    #[test]
    fn ws_pending_limit_matches_baseline_parsing() {
        assert_eq!(parse_ws_pending_limit(None), 8 * 1024 * 1024);
        assert_eq!(parse_ws_pending_limit(Some("65536")), 65536);
        assert_eq!(parse_ws_pending_limit(Some(" 12 ")), 12);
        assert_eq!(parse_ws_pending_limit(Some("0")), 8 * 1024 * 1024);
        assert_eq!(parse_ws_pending_limit(Some("-1")), 8 * 1024 * 1024);
        assert_eq!(parse_ws_pending_limit(Some("nope")), 8 * 1024 * 1024);
    }
}
