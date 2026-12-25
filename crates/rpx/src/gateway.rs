//! Production gateway: merge `<sitesDir>/*.json` fragments and serve them on
//! shared HTTP/HTTPS ports.

use std::collections::{HashMap, HashSet};
use std::convert::Infallible;
use std::fs;
use std::net::IpAddr;
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, RwLock};
use std::time::{Duration, Instant, SystemTime};

use anyhow::{Context, Result, bail};
use bytes::Bytes;
use http::{HeaderMap, HeaderName, HeaderValue, Method, Request, Response, StatusCode};
use http_body_util::{Full, Limited, combinators::BoxBody};
use hyper::body::Incoming;
use hyper::client::conn::http1 as client_http1;
use hyper::server::conn::http1 as server_http1;
use hyper::service::service_fn;
use hyper_util::rt::TokioIo;
use rpx_core::registry::{
    AuthConfig, LoadBalancerConfig, PathRewriteConfig, RedirectConfig, StaticConfig,
};
use serde_json::Value;
use tokio::net::TcpListener;
use tokio_rustls::TlsAcceptor;

use crate::http_util::{
    BoxError, DefaultUpstreamConnector, RedirectMode, UpstreamConnector, auth_challenge,
    bounded_idle_body, check_basic_auth, clean_url_location, compress_response, connect_timeout,
    forwarded_host_name, full_body, gateway_static_candidates, has_hidden_static_segment,
    host_header, host_pattern_matches, insert_forwarded_headers, insert_static_headers,
    is_forwarded_address_header, is_hop_by_hop, is_websocket_upgrade, is_ws_special_header,
    is_ws_upgrade_header, max_body_size, parse_upstream_origin, redirect_parts, relay_tunnel,
    request_timeout, response_body_idle_timeout, safe_static_relative, static_base_dir,
    text_response, tls_handshake_timeout, upstream_candidates,
};
use crate::load_balance::UpstreamPool;
use crate::tls::{LocalCa, certified_key_from_files, leaf_cache_deadline};

/// Default fragment directory.
pub(crate) const DEFAULT_GATEWAY_SITES_DIR: &str = "/etc/rpx/sites.d";
/// Default fallback certificates directory.
pub(crate) const DEFAULT_GATEWAY_CERTS_DIR: &str = "/etc/rpx/certs";
/// Reserved dashboard path prefix blocked on the public gateway.
const RESERVED_DASHBOARD_PATH: &str = "/__rpx__";

type GatewayBody = BoxBody<Bytes, BoxError>;

/// CLI options for the production LAN local-CA mode.
#[derive(Debug, Clone, Default)]
pub(crate) struct LocalCaOptions {
    /// Directory holding the Root CA and the local leaf.
    pub dir: Option<PathBuf>,
    /// DNS names the leaf must cover.
    pub hosts: Vec<String>,
    /// IP addresses the leaf must cover.
    pub ips: Vec<String>,
    /// Install the Root CA into the system trust store.
    pub install_trust: bool,
    /// Root CA location when it differs from `dir`.
    pub root_ca_dir: Option<PathBuf>,
    /// Leaf validity in days (baseline default 825).
    pub validity_days: Option<i64>,
    /// Re-mint the leaf when fewer days than this remain (default 30).
    pub renew_before_days: Option<i64>,
}

#[derive(Debug, Clone)]
struct GatewayRoute {
    id: Option<String>,
    to: String,
    path: String,
    from: Value,
    r#static: Option<StaticConfig>,
    redirect: Option<RedirectConfig>,
    auth: Option<AuthConfig>,
    clean_urls: bool,
    change_origin: bool,
    path_rewrites: Option<Vec<PathRewriteConfig>>,
    load_balancer: Option<LoadBalancerConfig>,
}

impl GatewayRoute {
    /// Stable identity for the route's upstream pool across refreshes.
    fn pool_key(&self) -> String {
        format!(
            "{}|{}|{}|{:?}|{:?}",
            self.id.as_deref().unwrap_or(""),
            self.to,
            self.path,
            self.from,
            self.load_balancer
        )
    }
}

struct SelectedGatewayUpstream {
    upstream: String,
    pool: Option<Arc<UpstreamPool>>,
}

impl SelectedGatewayUpstream {
    fn mark_success(&self) {
        if let Some(pool) = &self.pool {
            pool.mark_success(&self.upstream);
        }
    }

    fn mark_failure(&self) {
        if let Some(pool) = &self.pool {
            pool.mark_failure(&self.upstream);
        }
    }

    fn guard(&self) -> GatewayPoolGuard {
        GatewayPoolGuard(self.pool.as_ref().map(|pool| (Arc::clone(pool), self.upstream.clone())))
    }
}

struct GatewayPoolGuard(Option<(Arc<UpstreamPool>, String)>);

impl Drop for GatewayPoolGuard {
    fn drop(&mut self) {
        if let Some((pool, url)) = &self.0 {
            pool.release(url);
        }
    }
}

#[derive(Debug, Clone)]
struct OriginGuard {
    header: HeaderName,
    value: String,
    hosts: HashSet<String>,
}

#[derive(Debug, Clone, Default)]
struct GatewayMeta {
    acme_webroot: Option<PathBuf>,
    origin_guard: Option<OriginGuard>,
    /// `onDemandTls` enabled: a challenge miss is a 404, not an HTTPS redirect.
    on_demand: bool,
    /// Contact address for ACME account registration.
    on_demand_email: Option<String>,
    /// Use Let's Encrypt staging.
    on_demand_staging: bool,
    /// Directory holding issued on-demand certificates.
    certs_dir: PathBuf,
}

struct GatewaySnapshot {
    routes: Vec<GatewayRoute>,
    meta: GatewayMeta,
    cert_files: HashMap<String, (PathBuf, PathBuf)>,
    allowed_suffixes: Vec<String>,
}

fn normalize_fragment_host(raw: &str) -> Option<String> {
    let value = raw.trim().trim_end_matches('.').to_ascii_lowercase();
    if value.is_empty() { None } else { Some(value) }
}

pub(crate) fn normalize_path_prefix(raw: Option<&str>) -> String {
    let Some(value) = raw.map(str::trim).filter(|value| !value.is_empty()) else {
        return "/".to_owned();
    };
    let mut path = if value.starts_with('/') { value.to_owned() } else { format!("/{value}") };
    while path.len() > 1 && path.ends_with('/') {
        path.pop();
    }
    path
}

fn fragment_route(object: &serde_json::Map<String, Value>, file: &str) -> Option<GatewayRoute> {
    let Some(to) = object.get("to").and_then(Value::as_str) else {
        crate::daemon_error!(
            "[rpx gateway] route entry in {file} missing valid \"to\" hostname; ignored"
        );
        return None;
    };
    let Some(to) = normalize_fragment_host(to) else {
        crate::daemon_error!(
            "[rpx gateway] route entry in {file} missing valid \"to\" hostname; ignored"
        );
        return None;
    };
    let path = normalize_path_prefix(object.get("path").and_then(Value::as_str));
    Some(GatewayRoute {
        id: object
            .get("id")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|id| !id.is_empty())
            .map(str::to_owned),
        to,
        path,
        from: object.get("from").cloned().unwrap_or(Value::Null),
        r#static: object.get("static").and_then(|value| serde_json::from_value(value.clone()).ok()),
        redirect: object
            .get("redirect")
            .and_then(|value| serde_json::from_value(value.clone()).ok()),
        auth: object.get("auth").and_then(|value| serde_json::from_value(value.clone()).ok()),
        clean_urls: object.get("cleanUrls").and_then(Value::as_bool).unwrap_or(false),
        change_origin: object.get("changeOrigin").and_then(Value::as_bool).unwrap_or(false),
        path_rewrites: object.get("pathRewrites").and_then(Value::as_array).map(|items| {
            items
                .iter()
                .filter_map(|item| serde_json::from_value(item.clone()).ok())
                .collect::<Vec<_>>()
        }),
        load_balancer: object
            .get("loadBalancer")
            .and_then(|value| serde_json::from_value(value.clone()).ok()),
    })
}

#[allow(clippy::too_many_lines)]
fn load_snapshot(sites_dir: &Path, fallback_certs_dir: &Path) -> Result<GatewaySnapshot> {
    let mut files: Vec<PathBuf> = match fs::read_dir(sites_dir) {
        Ok(entries) => entries
            .filter_map(std::result::Result::ok)
            .map(|entry| entry.path())
            .filter(|path| path.extension().and_then(|ext| ext.to_str()) == Some("json"))
            .collect(),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Vec::new(),
        Err(error) => return Err(error).with_context(|| format!("read {}", sites_dir.display())),
    };
    files.sort();

    let mut routes: Vec<GatewayRoute> = Vec::new();
    let mut seen_ids: HashMap<String, String> = HashMap::new();
    let mut seen_targets: HashMap<String, String> = HashMap::new();
    let mut suffixes: Vec<String> = Vec::new();
    let mut on_demand_email: Option<String> = None;
    let mut any_production = false;
    let mut certs_dir = fallback_certs_dir.to_path_buf();
    let mut explicit_domains: Vec<(String, PathBuf, PathBuf)> = Vec::new();
    let mut seen_domains: HashSet<String> = HashSet::new();
    let mut acme_webroot: Option<PathBuf> = None;
    let mut guard: Option<OriginGuard> = None;
    let mut guard_hosts: HashSet<String> = HashSet::new();

    for file in files {
        let display =
            file.file_name().and_then(|name| name.to_str()).unwrap_or("fragment.json").to_owned();
        let raw = match fs::read_to_string(&file) {
            Ok(raw) => raw,
            Err(error) => {
                crate::daemon_error!(
                    "[rpx gateway] SKIPPING malformed fragment {}: {error}",
                    file.display()
                );
                continue;
            }
        };
        let fragment: Value = match serde_json::from_str::<Value>(&raw) {
            Ok(value) if value.is_object() => value,
            Ok(_) => {
                crate::daemon_error!(
                    "[rpx gateway] SKIPPING malformed fragment {}: fragment is not a JSON object",
                    file.display()
                );
                continue;
            }
            Err(error) => {
                crate::daemon_error!(
                    "[rpx gateway] SKIPPING malformed fragment {}: {error}",
                    file.display()
                );
                continue;
            }
        };
        if let Some(proxies) = fragment.get("proxies").and_then(Value::as_array) {
            for proxy in proxies {
                let Some(object) = proxy.as_object() else {
                    crate::daemon_error!(
                        "[rpx gateway] invalid non-object route entry in {display} ignored"
                    );
                    continue;
                };
                let Some(route) = fragment_route(object, &display) else {
                    continue;
                };
                let target_key = format!("{}|{}", route.to, route.path);
                if let Some(id) = &route.id
                    && let Some(first) = seen_ids.get(id)
                {
                    crate::daemon_error!(
                        "[rpx gateway] duplicate route {id} in {display} ignored; first declared by {first}"
                    );
                    continue;
                }
                if let Some(first) = seen_targets.get(&target_key) {
                    crate::daemon_error!(
                        "[rpx gateway] duplicate route {}{} in {display} ignored; first declared by {first}",
                        route.to,
                        if route.path == "/" { "" } else { &route.path }
                    );
                    continue;
                }
                if let Some(id) = &route.id {
                    seen_ids.insert(id.clone(), display.clone());
                }
                seen_targets.insert(target_key, display.clone());
                routes.push(route);
            }
        }
        if let Some(od) = fragment.get("onDemandTls").and_then(Value::as_object) {
            if od.get("staging").and_then(Value::as_bool) != Some(true) {
                any_production = true;
            }
            if on_demand_email.is_none()
                && let Some(email) = od
                    .get("email")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|email| !email.is_empty())
            {
                on_demand_email = Some(email.to_owned());
            }
            if let Some(dir) = od
                .get("certsDir")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|dir| !dir.is_empty())
            {
                certs_dir = PathBuf::from(dir);
            }
            if let Some(items) = od.get("allowedSuffixes").and_then(Value::as_array) {
                for item in items {
                    if let Some(suffix) =
                        item.as_str().map(str::trim).filter(|suffix| !suffix.is_empty())
                        && !suffixes.iter().any(|existing| existing.eq_ignore_ascii_case(suffix))
                    {
                        suffixes.push(suffix.to_owned());
                    }
                }
            }
        }
        if let Some(dir) = fragment
            .get("productionCerts")
            .and_then(|value| value.get("certsDir"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|dir| !dir.is_empty())
        {
            certs_dir = PathBuf::from(dir);
        }
        if let Some(domains) = fragment
            .get("productionCerts")
            .and_then(|value| value.get("domains"))
            .and_then(Value::as_object)
        {
            for (domain, pair) in domains {
                let key = domain.trim().trim_end_matches('.').to_ascii_lowercase();
                if key.is_empty()
                    || matches!(key.as_str(), "__proto__" | "constructor" | "prototype")
                {
                    continue;
                }
                let Some(cert_path) = pair.get("certPath").and_then(Value::as_str) else {
                    continue;
                };
                let Some(key_path) = pair.get("keyPath").and_then(Value::as_str) else {
                    continue;
                };
                if !seen_domains.insert(key.clone()) {
                    crate::daemon_error!(
                        "[rpx gateway] duplicate domain cert for {key} in {display} ignored; keeping first declared cert"
                    );
                    continue;
                }
                explicit_domains.push((key, PathBuf::from(cert_path), PathBuf::from(key_path)));
            }
        }
        if acme_webroot.is_none()
            && let Some(webroot) = fragment
                .get("acmeChallengeWebroot")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|webroot| !webroot.is_empty())
        {
            acme_webroot = Some(PathBuf::from(webroot));
        }
        if let Some(og) = fragment.get("originGuard").and_then(Value::as_object) {
            let header = og.get("header").and_then(Value::as_str).map_or("", str::trim);
            let value = og.get("value").and_then(Value::as_str).unwrap_or("");
            if !header.is_empty()
                && !value.is_empty()
                && let Ok(header_name) = HeaderName::from_bytes(header.as_bytes())
            {
                let agrees = guard
                    .as_ref()
                    .is_none_or(|current| current.header == header_name && current.value == value);
                if agrees {
                    if guard.is_none() {
                        guard = Some(OriginGuard {
                            header: header_name.clone(),
                            value: value.to_owned(),
                            hosts: HashSet::new(),
                        });
                    }
                    if let Some(hosts) = og.get("hosts").and_then(Value::as_array) {
                        for host in hosts {
                            if let Some(host) =
                                host.as_str().map(str::trim).filter(|host| !host.is_empty())
                            {
                                guard_hosts.insert(host.to_ascii_lowercase());
                            }
                        }
                    }
                } else {
                    crate::daemon_error!(
                        "[rpx gateway] origin-guard secret in {display} differs from the one already in force; its hosts stay unguarded rather than rejecting all traffic"
                    );
                }
            }
        }
    }

    if let Some(current) = &mut guard {
        current.hosts.clone_from(&guard_hosts);
    }

    let mut cert_files: HashMap<String, (PathBuf, PathBuf)> = HashMap::new();
    for (domain, cert_path, key_path) in explicit_domains {
        cert_files.insert(domain, (cert_path, key_path));
    }
    if let Ok(entries) = fs::read_dir(&certs_dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            let Some(name) = path.file_name().and_then(|name| name.to_str()) else {
                continue;
            };
            let Some(stem) = name.strip_suffix(".crt") else {
                continue;
            };
            let key_path = certs_dir.join(format!("{stem}.key"));
            if !key_path.is_file() {
                continue;
            }
            let host = if let Some(apex) = stem.strip_prefix("_wildcard.") {
                format!("*.{}", apex.to_ascii_lowercase())
            } else {
                stem.to_ascii_lowercase()
            };
            cert_files.entry(host).or_insert((path, key_path));
        }
    }

    // The baseline only enables on-demand TLS when at least one suffix was
    // collected; `enabled` is not consulted during fragment merge, and any
    // non-staging fragment forces the production directory.
    let on_demand = !suffixes.is_empty();
    let on_demand_staging = on_demand && !any_production;
    let meta = GatewayMeta {
        acme_webroot,
        origin_guard: guard,
        on_demand,
        on_demand_email,
        on_demand_staging,
        certs_dir: certs_dir.clone(),
    };
    Ok(GatewaySnapshot {
        routes,
        meta,
        cert_files,
        allowed_suffixes: if on_demand { suffixes } else { Vec::new() },
    })
}

/// Cached on-demand leaf with its expiry deadline.
struct CachedLeaf {
    key: Arc<rustls::sign::CertifiedKey>,
    expires_at: SystemTime,
}

/// Maximum number of on-demand leaves retained by the gateway resolver.
const ISSUED_LEAF_CAPACITY: usize = 1024;

/// Shared TLS resolver with static cert files plus on-demand local CA certificates.
struct GatewayTls {
    certs: RwLock<HashMap<String, Arc<rustls::sign::CertifiedKey>>>,
    issued: Mutex<HashMap<String, CachedLeaf>>,
    route_hosts: RwLock<HashSet<String>>,
    allowed_suffixes: RwLock<Vec<String>>,
    ca: LocalCa,
    local: RwLock<Option<Arc<rustls::sign::CertifiedKey>>>,
    max_contexts: usize,
}

impl std::fmt::Debug for GatewayTls {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.debug_struct("GatewayTls").finish_non_exhaustive()
    }
}

impl GatewayTls {
    fn new(ca: LocalCa, max_contexts: Option<usize>) -> Arc<Self> {
        Arc::new(Self {
            certs: RwLock::new(HashMap::new()),
            issued: Mutex::new(HashMap::new()),
            route_hosts: RwLock::new(HashSet::new()),
            allowed_suffixes: RwLock::new(Vec::new()),
            ca,
            local: RwLock::new(None),
            max_contexts: max_contexts.unwrap_or(ISSUED_LEAF_CAPACITY).max(1),
        })
    }

    fn set_local(&self, key: Arc<rustls::sign::CertifiedKey>) {
        if let Ok(mut guard) = self.local.write() {
            *guard = Some(key);
        }
    }

    fn reload(
        &self,
        cert_files: &HashMap<String, (PathBuf, PathBuf)>,
        suffixes: Vec<String>,
        routes: &[GatewayRoute],
    ) {
        let mut loaded = HashMap::new();
        for (host, (cert_path, key_path)) in cert_files {
            match certified_key_from_files(cert_path, key_path) {
                Ok(key) => {
                    loaded.insert(host.clone(), key);
                }
                Err(error) => {
                    crate::daemon_error!(
                        "[rpx gateway] failed to load certificate {host} ({} / {}): {error:#}",
                        cert_path.display(),
                        key_path.display()
                    );
                }
            }
        }
        if let Ok(mut guard) = self.certs.write() {
            *guard = loaded;
        }
        if let Ok(mut guard) = self.allowed_suffixes.write() {
            *guard = suffixes;
        }
        if let Ok(mut guard) = self.route_hosts.write() {
            guard.clear();
            for route in routes {
                guard.insert(route.to.split(':').next().unwrap_or(&route.to).to_ascii_lowercase());
            }
        }
    }

    /// Whether an explicit or previously issued certificate covers `host`.
    fn covers(&self, host: &str) -> bool {
        let name = host.trim_end_matches('.').to_ascii_lowercase();
        if self.certs.read().is_ok_and(|certs| certs.contains_key(&name)) {
            return true;
        }
        if self.issued.lock().is_ok_and(|issued| issued.contains_key(&name)) {
            return true;
        }
        self.certs.read().is_ok_and(|certs| {
            certs.keys().any(|configured| {
                configured
                    .strip_prefix("*.")
                    .is_some_and(|suffix| name.ends_with(&format!(".{suffix}")))
            })
        })
    }

    /// Hot-install a certificate written by the on-demand ACME task.
    fn install_from_files(&self, host: &str, dir: &Path) -> Result<()> {
        let key = certified_key_from_files(
            &dir.join(format!("{host}.crt")),
            &dir.join(format!("{host}.key")),
        )?;
        let mut cache =
            self.issued.lock().map_err(|_| anyhow::anyhow!("issued certificate cache"))?;
        if cache.len() >= self.max_contexts {
            cache.clear();
        }
        cache.insert(
            host.to_ascii_lowercase(),
            CachedLeaf { key, expires_at: leaf_cache_deadline() },
        );
        Ok(())
    }

    fn resolve_host(&self, raw_name: &str) -> Option<Arc<rustls::sign::CertifiedKey>> {
        let name = raw_name.trim_end_matches('.').to_ascii_lowercase();
        if let Ok(certs) = self.certs.read() {
            if let Some(found) = certs.get(&name) {
                return Some(Arc::clone(found));
            }
            let mut wildcard_match = None;
            for (host, key) in certs.iter() {
                if let Some(suffix) = host.strip_prefix("*.") {
                    let suffix = format!(".{suffix}");
                    if name.ends_with(&suffix) && wildcard_match.is_none() {
                        wildcard_match = Some(Arc::clone(key));
                    }
                }
            }
            if wildcard_match.is_some() {
                return wildcard_match;
            }
        }
        if let Ok(issued) = self.issued.lock()
            && let Some(found) = issued.get(&name)
            && found.expires_at > SystemTime::now()
        {
            return Some(Arc::clone(&found.key));
        }
        let allowed = self.allowed_suffixes.read().map_or_else(|_| Vec::new(), |list| list.clone());
        let routed = self.route_hosts.read().is_ok_and(|hosts| hosts.contains(&name));
        let suffix_allowed = allowed.iter().any(|suffix| {
            let suffix = suffix.trim_start_matches('.').to_ascii_lowercase();
            name == suffix || name.ends_with(&format!(".{suffix}"))
        });
        if !routed && !suffix_allowed {
            return None;
        }
        let pair = self.ca.issue_leaf(std::slice::from_ref(&name)).ok();
        if let Some(pair) = pair
            && let (Ok(certs), Ok(key)) =
                (crate::tls::parse_certs(&pair.cert), crate::tls::parse_key(&pair.key))
            && let Ok(signing_key) =
                crate::tls::crypto_provider().key_provider.load_private_key(key)
        {
            let certified = Arc::new(rustls::sign::CertifiedKey::new(certs, signing_key));
            if let Ok(mut cache) = self.issued.lock() {
                if cache.len() >= self.max_contexts {
                    cache.clear();
                }
                cache.insert(
                    name,
                    CachedLeaf { key: Arc::clone(&certified), expires_at: leaf_cache_deadline() },
                );
            }
            return Some(certified);
        }
        self.local.read().ok().and_then(|guard| guard.clone())
    }
}

impl rustls::server::ResolvesServerCert for GatewayTls {
    fn resolve(
        &self,
        client_hello: rustls::server::ClientHello<'_>,
    ) -> Option<Arc<rustls::sign::CertifiedKey>> {
        client_hello
            .server_name()
            .and_then(|name| self.resolve_host(name))
            .or_else(|| self.local.read().ok().and_then(|guard| guard.clone()))
    }
}

struct GatewayState {
    routes: RwLock<Arc<Vec<GatewayRoute>>>,
    meta: RwLock<Arc<GatewayMeta>>,
    tls: Arc<GatewayTls>,
    acme: Arc<crate::acme::OnDemandAcme>,
    connector: Arc<dyn UpstreamConnector>,
    pools: Mutex<HashMap<String, Arc<UpstreamPool>>>,
    admission: crate::upstream_admission::UpstreamAdmission,
    https_port: u16,
    https_enabled: bool,
    verbose: bool,
}

impl GatewayState {
    fn refresh(&self, sites_dir: &Path, fallback_certs_dir: &Path) {
        match load_snapshot(sites_dir, fallback_certs_dir) {
            Ok(snapshot) => {
                self.tls.reload(
                    &snapshot.cert_files,
                    snapshot.allowed_suffixes.clone(),
                    &snapshot.routes,
                );
                if let Ok(mut routes) = self.routes.write() {
                    let changed = routes.len() != snapshot.routes.len();
                    *routes = Arc::new(snapshot.routes);
                    if changed && self.verbose {
                        crate::daemon_error!("[rpx gateway] routes now {} entries", routes.len());
                    }
                }
                if let Ok(mut meta) = self.meta.write() {
                    *meta = Arc::new(snapshot.meta);
                }
            }
            Err(error) => {
                crate::daemon_error!("[rpx gateway] failed to load fragments: {error:#}");
            }
        }
    }

    fn current_routes(&self) -> Arc<Vec<GatewayRoute>> {
        self.routes.read().map(|routes| Arc::clone(&routes)).unwrap_or_default()
    }

    /// Return (and memoize) the upstream pool for one route.
    fn pool_for(&self, route: &GatewayRoute) -> Option<Arc<UpstreamPool>> {
        let key = route.pool_key();
        if let Ok(pools) = self.pools.lock()
            && let Some(pool) = pools.get(&key)
        {
            return Some(Arc::clone(pool));
        }
        let pool = Arc::new(UpstreamPool::new(Some(&route.from), route.load_balancer.as_ref())?);
        if let Ok(mut pools) = self.pools.lock() {
            return Some(Arc::clone(pools.entry(key).or_insert(pool)));
        }
        Some(pool)
    }

    /// Spawn active probes that are due for every route pool.
    fn probe_health_tick(self: &Arc<Self>) {
        let now = Instant::now();
        for route in self.current_routes().iter() {
            let Some(pool) = self.pool_for(route) else {
                continue;
            };
            for url in pool.due_probes(now) {
                let state = Arc::clone(self);
                let pool = Arc::clone(&pool);
                tokio::spawn(async move {
                    probe_pool_upstream(&state, &pool, &url).await;
                });
            }
        }
    }

    fn current_meta(&self) -> Arc<GatewayMeta> {
        self.meta.read().map(|meta| Arc::clone(&meta)).unwrap_or_default()
    }
}

fn unique_hosts(hosts: &[String]) -> Result<Vec<String>> {
    let mut out = Vec::new();
    for raw in hosts {
        let host = raw.trim().trim_end_matches('.').to_ascii_lowercase();
        if host.is_empty() {
            continue;
        }
        if host.starts_with('*')
            || host.contains('/')
            || host.contains(':')
            || host.contains(' ')
            || host.parse::<IpAddr>().is_ok()
        {
            bail!(
                "localCa.hosts entry {host:?} is not a hostname (wildcards are not supported; put IP addresses in --local-ca-ips)"
            );
        }
        if !out.contains(&host) {
            out.push(host);
        }
    }
    if out.is_empty() {
        bail!("--local-ca-dir needs at least one --local-ca-hosts entry");
    }
    Ok(out)
}

fn unique_ips(ips: &[String]) -> Result<Vec<String>> {
    let mut out = Vec::new();
    for raw in ips {
        let ip = raw.trim();
        if ip.is_empty() {
            continue;
        }
        ip.parse::<IpAddr>()
            .with_context(|| format!("localCa.ips entry {ip:?} is not an IP address"))?;
        if !out.iter().any(|seen| seen == ip) {
            out.push(ip.to_owned());
        }
    }
    Ok(out)
}

/// Load the Root CA under `dir`, mint the multi-SAN leaf and optionally install trust.
fn prepare_local_ca(
    options: &LocalCaOptions,
    rpx_dir: &Path,
) -> Result<Option<(Arc<rustls::sign::CertifiedKey>, PathBuf)>> {
    let Some(dir) = options.dir.as_deref() else {
        if !options.hosts.is_empty() || !options.ips.is_empty() || options.install_trust {
            bail!("--local-ca-hosts / --local-ca-ips / --install-trust need --local-ca-dir");
        }
        return Ok(None);
    };
    let hosts = unique_hosts(&options.hosts)?;
    if hosts.is_empty() {
        bail!("--local-ca-dir needs at least one --local-ca-hosts entry");
    }
    let ips = unique_ips(&options.ips)?;
    let validity_days = options.validity_days.unwrap_or(crate::tls::LEAF_LIFETIME_DAYS);
    let renew_before_days = options.renew_before_days.unwrap_or(crate::tls::LEAF_RENEW_BEFORE_DAYS);
    if validity_days == 0 {
        bail!("localCa.validityDays must be a positive number of days");
    }
    if renew_before_days >= validity_days {
        bail!("localCa.renewBeforeDays must be between 0 and localCa.validityDays");
    }
    let root_ca_dir = options.root_ca_dir.as_deref().unwrap_or(dir);
    fs::create_dir_all(dir)
        .with_context(|| format!("failed to create local CA dir {}", dir.display()))?;
    fs::create_dir_all(root_ca_dir)
        .with_context(|| format!("failed to create local root CA dir {}", root_ca_dir.display()))?;
    let ca = crate::tls::load_or_create_shared_ca(root_ca_dir, rpx_dir)?;
    let cert_path = dir.join("rpx-local-host.crt");
    let key_path = dir.join("rpx-local-host.key");
    let ca_path = rpx_core::state::root_ca_cert_path(root_ca_dir);
    let ca_pem =
        fs::read_to_string(&ca_path).with_context(|| format!("read {}", ca_path.display()))?;
    let existing_cert = fs::read_to_string(&cert_path).ok();
    let existing_key = fs::read_to_string(&key_path).ok();
    let parsed_ips: Vec<IpAddr> = ips.iter().filter_map(|ip| ip.parse().ok()).collect();
    let renewal = existing_cert.as_deref().zip(existing_key.as_deref()).map_or_else(
        || Some("no leaf on disk".to_owned()),
        |(cert, key)| {
            crate::tls::leaf_renewal_reason(
                cert,
                key,
                &ca_pem,
                &hosts,
                &parsed_ips,
                renew_before_days,
            )
        },
    );
    if renewal.is_some() {
        let mut sans = hosts.clone();
        sans.extend(ips.iter().cloned());
        let pair = ca.issue_leaf_with_validity(&sans, validity_days)?;
        fs::write(&cert_path, pair.cert.as_bytes())
            .with_context(|| format!("write {}", cert_path.display()))?;
        fs::write(&key_path, pair.key.as_bytes())
            .with_context(|| format!("write {}", key_path.display()))?;
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&key_path, fs::Permissions::from_mode(0o600))
                .with_context(|| format!("chmod {}", key_path.display()))?;
        }
    }
    let key = certified_key_from_files(&cert_path, &key_path)?;
    if options.install_trust {
        crate::tls::install_root_ca(&ca_path)?;
    }
    Ok(Some((key, ca_path)))
}

/// Entry point for `rpx gateway`.
///
/// # Errors
///
/// Returns an error when binding fails or no listener is enabled.
#[allow(clippy::similar_names)]
#[allow(clippy::too_many_arguments)]
pub(crate) fn run_gateway_command(
    sites_dir: Option<PathBuf>,
    certs_dir: Option<PathBuf>,
    no_https: bool,
    http_port: Option<u16>,
    https_port: Option<u16>,
    local_ca: LocalCaOptions,
    max_tls_contexts: Option<usize>,
    verbose: bool,
) -> Result<()> {
    crate::http_util::validate_max_body_size()?;
    let sites_dir = sites_dir.unwrap_or_else(|| PathBuf::from(DEFAULT_GATEWAY_SITES_DIR));
    let certs_dir = certs_dir.unwrap_or_else(|| PathBuf::from(DEFAULT_GATEWAY_CERTS_DIR));
    let http_port = http_port.unwrap_or(80);
    let https_port = https_port.unwrap_or(443);
    let runtime = tokio::runtime::Builder::new_multi_thread().enable_all().build()?;
    runtime.block_on(async move {
        let rpx_dir = crate::registry_store::default_rpx_dir();
        let ssl_dir = crate::tls::ssl_dir();
        let ca = crate::tls::load_or_create_shared_ca(&ssl_dir, &rpx_dir)?;
        let tls = GatewayTls::new(ca, max_tls_contexts);
        if let Some((local, ca_path)) = prepare_local_ca(&local_ca, &rpx_dir)? {
            tls.set_local(local);
            crate::daemon_error!(
                "[rpx gateway] local CA leaf ready at {} (root {})",
                local_ca.dir.as_deref().unwrap_or(Path::new("")).display(),
                ca_path.display()
            );
        }

        let http_enabled = http_port > 0;
        let https_enabled = !no_https && https_port > 0;
        if !http_enabled && !https_enabled {
            bail!("no gateway listener enabled");
        }
        let state = Arc::new(GatewayState {
            routes: RwLock::new(Arc::new(Vec::new())),
            meta: RwLock::new(Arc::new(GatewayMeta::default())),
            tls: Arc::clone(&tls),
            acme: Arc::new(crate::acme::OnDemandAcme::default()),
            connector: Arc::new(DefaultUpstreamConnector),
            pools: Mutex::new(HashMap::new()),
            admission: crate::upstream_admission::UpstreamAdmission::new(),
            https_port,
            https_enabled,
            verbose,
        });
        state.refresh(&sites_dir, &certs_dir);
        tokio::spawn({
            let state = Arc::clone(&state);
            let sites_dir = sites_dir.clone();
            let certs_dir = certs_dir.clone();
            async move {
                let mut tick = tokio::time::interval(Duration::from_secs(2));
                loop {
                    tick.tick().await;
                    state.refresh(&sites_dir, &certs_dir);
                }
            }
        });
        tokio::spawn({
            let state = Arc::clone(&state);
            async move {
                let mut tick = tokio::time::interval(Duration::from_millis(500));
                loop {
                    tick.tick().await;
                    state.probe_health_tick();
                }
            }
        });
        let bind_hostname = crate::net::gateway_bind_hostname();
        let reuse = crate::net::should_reuse_port();
        if http_enabled {
            let listener = crate::net::bind_tcp(&bind_hostname, http_port, reuse)
                .with_context(|| format!("bind gateway HTTP {bind_hostname}:{http_port}"))?;
            let state = Arc::clone(&state);
            tokio::spawn(async move {
                serve_gateway_http(listener, state).await;
            });
        }
        if https_enabled {
            let resolver = Arc::clone(&tls) as Arc<dyn rustls::server::ResolvesServerCert>;
            let config = crate::tls::server_config_with_resolver(resolver)?;
            let listener = crate::net::bind_tcp(&bind_hostname, https_port, reuse)
                .with_context(|| format!("bind gateway HTTPS {bind_hostname}:{https_port}"))?;
            let acceptor = TlsAcceptor::from(config);
            let state = Arc::clone(&state);
            tokio::spawn(async move {
                serve_gateway_https(listener, state, acceptor).await;
            });
        }
        let route_count = state.current_routes().len();
        let listening = match (http_enabled, https_enabled) {
            (true, true) => format!(":{http_port} (http) and :{https_port} (https)"),
            (true, false) => format!(":{http_port} (http only)"),
            (false, true) => format!(":{https_port} (https)"),
            (false, false) => String::new(),
        };
        crate::daemon_error!(
            "[rpx gateway] serving {route_count} route(s) from {}; listening on {listening}",
            sites_dir.display()
        );
        wait_for_shutdown().await;
        Ok(())
    })
}

async fn wait_for_shutdown() {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{SignalKind, signal};
        if let Ok(mut interrupt) = signal(SignalKind::interrupt())
            && let Ok(mut terminate) = signal(SignalKind::terminate())
        {
            tokio::select! {
                _ = interrupt.recv() => {}
                _ = terminate.recv() => {}
            }
            return;
        }
    }
    let _ = tokio::signal::ctrl_c().await;
}

async fn serve_gateway_http(listener: TcpListener, state: Arc<GatewayState>) {
    let idle = crate::http_conn::proxy_idle_timeout();
    loop {
        let Ok((stream, peer)) = listener.accept().await else {
            tokio::time::sleep(Duration::from_millis(50)).await;
            continue;
        };
        let state = Arc::clone(&state);
        tokio::spawn(async move {
            let service = service_fn(move |request| {
                let state = Arc::clone(&state);
                async move {
                    Ok::<_, Infallible>(handle_gateway_request(request, state, peer, false).await)
                }
            });
            let mut builder = server_http1::Builder::new();
            let _ =
                crate::http_conn::serve_connection(&mut builder, stream, service, true, idle).await;
        });
    }
}

async fn serve_gateway_https(
    listener: TcpListener,
    state: Arc<GatewayState>,
    acceptor: TlsAcceptor,
) {
    let idle = crate::http_conn::proxy_idle_timeout();
    loop {
        let Ok((stream, peer)) = listener.accept().await else {
            tokio::time::sleep(Duration::from_millis(50)).await;
            continue;
        };
        let state = Arc::clone(&state);
        let acceptor = acceptor.clone();
        tokio::spawn(async move {
            let Ok(Ok(tls_stream)) =
                tokio::time::timeout(tls_handshake_timeout(), acceptor.accept(stream)).await
            else {
                return;
            };
            let service = service_fn(move |request| {
                let state = Arc::clone(&state);
                async move {
                    Ok::<_, Infallible>(handle_gateway_request(request, state, peer, true).await)
                }
            });
            let mut builder = server_http1::Builder::new();
            let _ =
                crate::http_conn::serve_connection(&mut builder, tls_stream, service, true, idle)
                    .await;
        });
    }
}

/// First plaintext hit for an approved host starts issuance without blocking the
/// redirect, matching the baseline's `onDemand.ensureCert(host)` fire-and-forget.
fn maybe_ensure_on_demand(
    state: &Arc<GatewayState>,
    meta: &GatewayMeta,
    host: &str,
    is_https: bool,
) {
    if is_https || !meta.on_demand || host.is_empty() || state.tls.covers(host) {
        return;
    }
    let suffixes =
        state.tls.allowed_suffixes.read().map_or_else(|_| Vec::new(), |suffixes| suffixes.clone());
    let policy = crate::acme::OnDemandPolicy {
        enabled: true,
        allowed_suffixes: suffixes,
        email: meta.on_demand_email.clone(),
        staging: meta.on_demand_staging,
    };
    let tls = Arc::clone(&state.tls);
    let on_ready: crate::acme::InstallCallback = Arc::new(move |name, dir| {
        if let Err(error) = tls.install_from_files(name, dir) {
            crate::daemon_error!("[rpx acme] failed to install {name}: {error:#}");
        }
    });
    state.acme.ensure(host, &policy, Some(on_ready), &meta.certs_dir);
}

async fn handle_gateway_request(
    request: Request<Incoming>,
    state: Arc<GatewayState>,
    peer: SocketAddr,
    is_https: bool,
) -> Response<GatewayBody> {
    let host = request
        .headers()
        .get(http::header::HOST)
        .and_then(|value| value.to_str().ok())
        .unwrap_or("")
        .split(':')
        .next()
        .unwrap_or("")
        .trim_end_matches('.')
        .to_ascii_lowercase();
    let meta = state.current_meta();
    let path = request.uri().path().to_owned();

    if let Some(token) = path.strip_prefix("/.well-known/acme-challenge/")
        && acme_token_is_safe(token)
        && let Some(key_authorization) = state.acme.challenge(token)
    {
        return acme_challenge_response(&key_authorization, request.method());
    }
    if let Some(webroot) = &meta.acme_webroot
        && let Some(token) = path.strip_prefix("/.well-known/acme-challenge/")
        && acme_token_is_safe(token)
        && let Some(response) = serve_acme_challenge(webroot, token, request.method()).await
    {
        return response;
    }

    // Baseline: with on-demand TLS enabled, a challenge request that both the
    // in-memory store and the webroot miss must 404 rather than redirect.
    if meta.on_demand && path.starts_with("/.well-known/acme-challenge/") {
        let mut response = Response::new(full_body(Bytes::from_static(b"challenge not found")));
        *response.status_mut() = StatusCode::NOT_FOUND;
        return response;
    }

    maybe_ensure_on_demand(&state, &meta, &host, is_https);

    if let Some(response) = gateway_https_redirect(&request, &state, &host, is_https) {
        return response;
    }

    if path == RESERVED_DASHBOARD_PATH || path.starts_with(&format!("{RESERVED_DASHBOARD_PATH}/")) {
        return text_response(StatusCode::NOT_FOUND, "not found\n".to_owned());
    }

    if let Some(guard) = &meta.origin_guard
        && guard.hosts.contains(&host)
    {
        let supplied = request
            .headers()
            .get(&guard.header)
            .and_then(|value| value.to_str().ok())
            .unwrap_or("");
        if supplied != guard.value {
            return text_response(StatusCode::FORBIDDEN, "Forbidden\n".to_owned());
        }
    }

    let routes = state.current_routes();
    let Some(route) = select_gateway_route(&routes, &host, &path) else {
        return text_response(StatusCode::NOT_FOUND, "rpx gateway: no route for host\n".to_owned());
    };
    if let Some(auth) = &route.auth
        && !check_gateway_auth(auth, &request)
    {
        let mut response =
            text_response(StatusCode::UNAUTHORIZED, "Authentication required\n".to_owned());
        response.headers_mut().insert(http::header::WWW_AUTHENTICATE, auth_challenge(auth));
        return response;
    }
    if let Some(redirect) = &route.redirect {
        return gateway_redirect(redirect, request.uri());
    }
    if let Some(static_cfg) = &route.r#static {
        return gateway_static(
            static_cfg,
            &path,
            &route.path,
            route.clean_urls,
            request.method(),
            request.uri().query(),
        )
        .await;
    }
    if is_websocket_upgrade(&request) {
        return proxy_gateway_websocket(request, route, &state, peer, is_https).await;
    }
    // Gateway proxy-side cleanUrls: strip `.html` and 301 to the extensionless
    // path, keeping the query string.
    if route.clean_urls
        && let Some(clean_path) = request.uri().path().strip_suffix(".html")
    {
        let query = request.uri().query().map(|query| format!("?{query}")).unwrap_or_default();
        let mut response = Response::new(full_body(Bytes::new()));
        *response.status_mut() = StatusCode::MOVED_PERMANENTLY;
        if let Ok(location) = HeaderValue::from_str(&format!("{clean_path}{query}")) {
            response.headers_mut().insert(http::header::LOCATION, location);
        }
        return response;
    }
    proxy_gateway_upstream(request, route, &state, peer, is_https).await
}

fn gateway_https_redirect(
    request: &Request<Incoming>,
    state: &GatewayState,
    host: &str,
    is_https: bool,
) -> Option<Response<GatewayBody>> {
    if is_https || !state.https_enabled {
        return None;
    }
    let port_suffix =
        if state.https_port == 443 { String::new() } else { format!(":{}", state.https_port) };
    let host_header = request
        .headers()
        .get(http::header::HOST)
        .and_then(|value| value.to_str().ok())
        .map_or_else(|| host.to_owned(), str::to_owned);
    let host_only = host_header.split(':').next().unwrap_or(&host_header);
    let location = format!(
        "https://{host_only}{port_suffix}{}{}",
        request.uri().path(),
        request.uri().query().map(|query| format!("?{query}")).unwrap_or_default()
    );
    let mut response = Response::new(full_body(Bytes::new()));
    *response.status_mut() = StatusCode::PERMANENT_REDIRECT;
    if let Ok(value) = HeaderValue::from_str(&location) {
        response.headers_mut().insert(http::header::LOCATION, value);
    }
    Some(response)
}

/// Exact host match wins over wildcards; among wildcards the longest (most
/// specific) suffix wins, matching the TS `matchHost` semantics.
fn select_gateway_route<'a>(
    routes: &'a [GatewayRoute],
    host: &str,
    path: &str,
) -> Option<&'a GatewayRoute> {
    let path_matches = |route: &GatewayRoute| {
        route.path == "/" || path == route.path || path.starts_with(&format!("{}/", route.path))
    };
    // Stable sort on the route index, reversed, means a later declaration wins
    // an equal-path collision exactly like `buildHostRoutes` in the baseline.
    let mut candidates: Vec<(usize, &GatewayRoute)> = routes
        .iter()
        .enumerate()
        .filter(|(_, route)| route_host(route).eq_ignore_ascii_case(host))
        .filter(|(_, route)| path_matches(route))
        .collect();
    if candidates.is_empty() {
        candidates = routes
            .iter()
            .enumerate()
            .filter(|(_, route)| host_pattern_matches(route_host(route), host))
            .filter(|(_, route)| path_matches(route))
            .collect();
        candidates.sort_by_key(|(index, route)| {
            (std::cmp::Reverse(route_host(route).len()), std::cmp::Reverse(*index))
        });
    } else {
        candidates.sort_by_key(|(index, route)| {
            (std::cmp::Reverse(route.path.len()), std::cmp::Reverse(*index))
        });
    }
    candidates.first().map(|(_, route)| *route)
}

/// ACME tokens are a single base64url path segment.
fn acme_token_is_safe(token: &str) -> bool {
    !token.is_empty()
        && token.bytes().all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
}

/// Serve `<webroot>/<token>` (flat, matching tlsx/nginx webroots). `None` on a
/// miss so the caller falls through to the normal HTTPS redirect.
async fn serve_acme_challenge(
    webroot: &Path,
    token: &str,
    method: &Method,
) -> Option<Response<GatewayBody>> {
    let content = tokio::fs::read(webroot.join(token)).await.ok()?;
    let mut response = Response::new(full_body(if method == Method::HEAD {
        Bytes::new()
    } else {
        Bytes::from(content)
    }));
    response
        .headers_mut()
        .insert(http::header::CONTENT_TYPE, HeaderValue::from_static("text/plain"));
    Some(response)
}

fn acme_challenge_response(key_authorization: &str, method: &Method) -> Response<GatewayBody> {
    let mut response = Response::new(full_body(if method == Method::HEAD {
        Bytes::new()
    } else {
        Bytes::copy_from_slice(key_authorization.as_bytes())
    }));
    response
        .headers_mut()
        .insert(http::header::CONTENT_TYPE, HeaderValue::from_static("text/plain"));
    response
}

/// Strip an optional `:port` from a gateway route host.
fn route_host(route: &GatewayRoute) -> &str {
    route.to.split(':').next().unwrap_or(&route.to)
}

fn gateway_redirect(redirect: &RedirectConfig, uri: &http::Uri) -> Response<GatewayBody> {
    let (status, location) = redirect_parts(redirect, uri, RedirectMode::Gateway);
    let mut response = Response::new(full_body(Bytes::new()));
    *response.status_mut() = status;
    if let Ok(value) = HeaderValue::from_str(&location) {
        response.headers_mut().insert(http::header::LOCATION, value);
    }
    response
}

fn gateway_static_method_guard(method: &Method) -> Option<Response<GatewayBody>> {
    if method == Method::GET || method == Method::HEAD {
        return None;
    }
    let mut response =
        text_response(StatusCode::METHOD_NOT_ALLOWED, "Method Not Allowed\n".to_owned());
    response.headers_mut().insert(http::header::ALLOW, HeaderValue::from_static("GET, HEAD"));
    Some(response)
}

async fn gateway_static(
    cfg: &StaticConfig,
    request_path: &str,
    mount_path: &str,
    clean_urls: bool,
    method: &Method,
    query: Option<&str>,
) -> Response<GatewayBody> {
    if let Some(response) = gateway_static_method_guard(method) {
        return response;
    }
    // Dotfiles are served by default (TS baseline); only an explicit `deny`
    // policy rejects them. `.well-known` stays allowed either way.
    let (dir, spa, max_age, flat, dotfiles_allow) = match cfg {
        StaticConfig::Dir(dir) => (dir.clone(), false, 0u64, false, true),
        StaticConfig::Options(options) => (
            options.dir.clone().unwrap_or_else(|| ".".to_owned()),
            options.spa.unwrap_or(false),
            options.max_age.unwrap_or(0),
            options.path_rewrite_style.as_deref() == Some("flat"),
            options.dotfiles.as_deref() == Some("allow"),
        ),
    };
    let base = static_base_dir(&dir, None);
    let Ok(base_real) = tokio::fs::canonicalize(&base).await else {
        return text_response(StatusCode::NOT_FOUND, "not found\n".to_owned());
    };
    let mount = if mount_path.is_empty() { "/" } else { mount_path };
    let trimmed_request = if mount == "/" {
        request_path
    } else if request_path == mount {
        "/"
    } else if let Some(rest) = request_path.strip_prefix(mount)
        && rest.starts_with('/')
    {
        rest
    } else {
        return text_response(StatusCode::NOT_FOUND, "not found\n".to_owned());
    };
    let Some(rel_path) = safe_static_relative(trimmed_request) else {
        return text_response(StatusCode::FORBIDDEN, "forbidden\n".to_owned());
    };
    let rel = rel_path.to_string_lossy().into_owned();
    if has_hidden_static_segment(&rel_path) && !dotfiles_allow {
        return text_response(StatusCode::FORBIDDEN, "forbidden\n".to_owned());
    }
    let ext = Path::new(&rel)
        .extension()
        .and_then(|ext| ext.to_str())
        .map(str::to_ascii_lowercase)
        .unwrap_or_default();
    if clean_urls && ext == "html" {
        let mut response = Response::new(full_body(Bytes::new()));
        *response.status_mut() = StatusCode::MOVED_PERMANENTLY;
        if let Ok(value) = HeaderValue::from_str(&clean_url_location(mount, &rel, query)) {
            response.headers_mut().insert(http::header::LOCATION, value);
        }
        return response;
    }
    let candidates = gateway_static_candidates(crate::http_util::GatewayStaticLookup {
        rel: &rel,
        trailing_slash: trimmed_request.ends_with('/'),
        has_extension: !ext.is_empty(),
        spa,
        flat,
    });
    let mut chosen: Option<(PathBuf, fs::Metadata)> = None;
    for candidate in candidates {
        let full = base.join(&candidate);
        let Ok(canonical) = tokio::fs::canonicalize(&full).await else {
            continue;
        };
        if !canonical.starts_with(&base_real) {
            return text_response(StatusCode::FORBIDDEN, "forbidden\n".to_owned());
        }
        if let Ok(meta) = tokio::fs::metadata(&canonical).await
            && meta.is_file()
        {
            chosen = Some((canonical, meta));
            break;
        }
    }
    let Some((file, _metadata)) = chosen else {
        return text_response(StatusCode::NOT_FOUND, "not found\n".to_owned());
    };
    let Ok(bytes) = tokio::fs::read(&file).await else {
        return text_response(StatusCode::INTERNAL_SERVER_ERROR, "read error\n".to_owned());
    };
    // SPA fallback (root index.html) is always served `no-cache`, per the TS
    // baseline; regular static files honor the configured maxAge.
    let is_spa_fallback = spa && ext.is_empty();
    let mut response = Response::new(full_body(if method == Method::HEAD {
        Bytes::new()
    } else {
        Bytes::from(bytes)
    }));
    if is_spa_fallback {
        response.headers_mut().insert(
            http::header::CONTENT_TYPE,
            HeaderValue::from_static("text/html; charset=utf-8"),
        );
        response
            .headers_mut()
            .insert(http::header::CACHE_CONTROL, HeaderValue::from_static("no-cache"));
    } else {
        insert_static_headers(response.headers_mut(), &file, max_age);
    }
    response
}

/// Resolve the upstream origin and rewritten target path for a gateway route.
fn select_gateway_upstream(
    route: &GatewayRoute,
    request: &Request<Incoming>,
    state: &GatewayState,
) -> Option<(SelectedGatewayUpstream, String)> {
    let mut upstream = None;
    let mut strip_prefix = None;
    if let Some(rewrites) = &route.path_rewrites {
        let path = request.uri().path();
        for rewrite in rewrites {
            let from = rewrite.from.as_deref().unwrap_or("");
            let to = rewrite.to.as_deref().unwrap_or("");
            if !to.is_empty() && (path == from || path.starts_with(&format!("{from}/"))) {
                if rewrite.strip_prefix == Some(true) {
                    strip_prefix = Some(from.to_owned());
                }
                upstream = Some(to.to_owned());
                break;
            }
        }
    }
    let selected = if let Some(upstream) = upstream {
        SelectedGatewayUpstream { upstream, pool: None }
    } else if let Some(pool) = state.pool_for(route) {
        let upstream = pool.select()?;
        SelectedGatewayUpstream { upstream, pool: Some(pool) }
    } else {
        SelectedGatewayUpstream {
            upstream: upstream_candidates(&route.from).into_iter().next()?,
            pool: None,
        }
    };
    let mut path = request.uri().path().to_owned();
    if let Some(prefix) = strip_prefix
        && let Some(rest) = path.strip_prefix(&prefix)
    {
        path = if rest.is_empty() { "/".to_owned() } else { rest.to_owned() };
        if !path.starts_with('/') {
            path.insert(0, '/');
        }
    }
    Some((selected, path))
}

/// Split an upstream authority/URL into scheme, host and port.
fn parse_gateway_upstream(upstream: &str) -> (String, String, u16) {
    if let Ok(parsed) = parse_upstream_origin(upstream) {
        return parsed;
    }
    if let Some((host, _port)) = upstream.rsplit_once(':') {
        ("http".to_owned(), host.to_owned(), 80)
    } else {
        ("http".to_owned(), upstream.to_owned(), 80)
    }
}

fn oversized_request(request: &Request<Incoming>) -> bool {
    request
        .headers()
        .get(http::header::CONTENT_LENGTH)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.parse::<usize>().ok())
        .is_some_and(|length| length > max_body_size())
}

/// Copy upstream response headers into a gateway response, stripping hop-by-hop
/// headers (and optionally `Content-Length`).
fn build_gateway_response(
    response: Response<Incoming>,
    strip_content_length: bool,
) -> Response<GatewayBody> {
    let (parts, incoming) = response.into_parts();
    let mut result = Response::builder().status(parts.status);
    if let Some(result_headers) = result.headers_mut() {
        for (name, value) in &parts.headers {
            let skip = is_hop_by_hop(name)
                || (strip_content_length && name == http::header::CONTENT_LENGTH);
            if !skip {
                result_headers.append(name.clone(), value.clone());
            }
        }
    }
    let body = bounded_idle_body(incoming, response_body_idle_timeout());
    result
        .body(body)
        .unwrap_or_else(|_| text_response(StatusCode::BAD_GATEWAY, "Bad Gateway".to_owned()))
}

type GatewayIo = TokioIo<Box<dyn crate::http_util::AsyncReadWrite>>;

async fn connect_gateway_io(
    connector: &Arc<dyn UpstreamConnector>,
    host: &str,
    port: u16,
    tls: bool,
) -> std::result::Result<GatewayIo, Response<GatewayBody>> {
    let connect_fut = connector.connect(host.to_owned(), port, tls, host.to_owned());
    let result = match connect_timeout() {
        Some(duration) => tokio::time::timeout(duration, connect_fut).await,
        None => Ok(connect_fut.await),
    };
    match result {
        Ok(Ok(io)) => Ok(io),
        Ok(Err(_)) => Err(text_response(StatusCode::BAD_GATEWAY, "Bad Gateway".to_owned())),
        Err(_) => Err(text_response(StatusCode::GATEWAY_TIMEOUT, "Gateway Timeout".to_owned())),
    }
}

async fn probe_pool_upstream(state: &GatewayState, pool: &UpstreamPool, url: &str) {
    let (scheme, host, port) = parse_gateway_upstream(url);
    let probe = async {
        let io =
            state.connector.connect(host.clone(), port, scheme == "https", host.clone()).await?;
        let (mut sender, connection) = client_http1::Builder::new().handshake(io).await?;
        tokio::spawn(async move {
            let _ = connection.await;
        });
        let request = Request::builder()
            .method(Method::GET)
            .uri(pool.probe_path())
            .header(
                http::header::HOST,
                HeaderValue::from_str(&format!("{host}:{port}"))
                    .unwrap_or_else(|_| HeaderValue::from_static("localhost")),
            )
            .body(Full::new(Bytes::new()))?;
        sender.send_request(request).await?;
        Ok::<(), BoxError>(())
    };
    match tokio::time::timeout(pool.probe_timeout(), probe).await {
        Ok(Ok(())) => {
            pool.mark_success(url);
            if state.verbose {
                crate::daemon_error!("[rpx gateway] health probe {url} ok");
            }
        }
        Ok(Err(error)) => {
            pool.mark_failure(url);
            if state.verbose {
                crate::daemon_error!("[rpx gateway] health probe {url} failed: {error:#}");
            }
        }
        Err(_) => {
            pool.mark_failure(url);
            if state.verbose {
                crate::daemon_error!("[rpx gateway] health probe {url} timed out");
            }
        }
    }
}

#[allow(clippy::single_match_else, clippy::too_many_lines)]
async fn proxy_gateway_upstream(
    request: Request<Incoming>,
    route: &GatewayRoute,
    state: &GatewayState,
    peer: SocketAddr,
    _is_https: bool,
) -> Response<GatewayBody> {
    if oversized_request(&request) {
        return text_response(
            StatusCode::PAYLOAD_TOO_LARGE,
            "rpx gateway: request body exceeds configured limit\n".to_owned(),
        );
    }
    let Some((selected, target_path)) = select_gateway_upstream(route, &request, state) else {
        return text_response(StatusCode::BAD_GATEWAY, "Bad Gateway".to_owned());
    };
    let _pool_guard = selected.guard();
    let (scheme, host, port) = parse_gateway_upstream(&selected.upstream);
    let Ok(slot) = state.admission.acquire(&format!("{scheme}://{host}:{port}")).await else {
        return crate::upstream_admission::service_unavailable();
    };
    let query = request.uri().query().map(|query| format!("?{query}")).unwrap_or_default();
    let target = format!("{target_path}{query}");

    let io = match connect_gateway_io(&state.connector, &host, port, scheme == "https").await {
        Ok(io) => io,
        Err(response) => {
            selected.mark_failure();
            return response;
        }
    };
    let Ok((mut sender, connection)) = client_http1::Builder::new().handshake(io).await else {
        selected.mark_failure();
        return text_response(StatusCode::BAD_GATEWAY, "Bad Gateway".to_owned());
    };
    tokio::spawn(async move {
        let _ = connection.await;
    });

    let (parts, incoming_body) = request.into_parts();
    let request_headers = parts.headers.clone();
    let mut builder = Request::builder().method(parts.method.clone()).uri(&target);
    if let Some(headers) = builder.headers_mut() {
        for (name, value) in &parts.headers {
            if is_hop_by_hop(name)
                || name == http::header::HOST
                || name == http::header::CONTENT_LENGTH
                || is_forwarded_address_header(name)
                || (route.change_origin && name.as_str() == "origin")
            {
                continue;
            }
            headers.append(name.clone(), value.clone());
        }
        // The Host header always names the upstream `host:port` (TS behavior).
        headers.insert(
            http::header::HOST,
            HeaderValue::from_str(&format!("{host}:{port}"))
                .unwrap_or_else(|_| HeaderValue::from_static("localhost")),
        );
        if route.change_origin {
            headers.insert(
                http::header::ORIGIN,
                HeaderValue::from_str(&format!("http://{host}:{port}"))
                    .unwrap_or_else(|_| HeaderValue::from_static("http://localhost")),
            );
        }
        insert_forwarded_headers(headers, &forwarded_host_name(&parts.headers), peer);
    }
    let limited_request = Limited::new(incoming_body, max_body_size());
    let Ok(outbound) = builder.body(limited_request) else {
        return text_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "invalid upstream request\n".to_owned(),
        );
    };
    let response = match request_timeout() {
        Some(duration) => match tokio::time::timeout(duration, sender.send_request(outbound)).await
        {
            Ok(Ok(response)) => response,
            Ok(Err(_)) => {
                selected.mark_failure();
                return text_response(StatusCode::BAD_GATEWAY, "Bad Gateway".to_owned());
            }
            Err(_) => {
                selected.mark_failure();
                return text_response(StatusCode::GATEWAY_TIMEOUT, "Gateway Timeout".to_owned());
            }
        },
        None => match sender.send_request(outbound).await {
            Ok(response) => response,
            Err(_) => {
                selected.mark_failure();
                return text_response(StatusCode::BAD_GATEWAY, "Bad Gateway".to_owned());
            }
        },
    };
    selected.mark_success();
    let built = build_gateway_response(response, true);
    let response = compress_response(&parts.method, &request_headers, built)
        .await
        .unwrap_or_else(|_| text_response(StatusCode::BAD_GATEWAY, "bad response\n".to_owned()));
    let response = if parts.method == Method::HEAD
        || response.status() == StatusCode::NO_CONTENT
        || response.status() == StatusCode::NOT_MODIFIED
    {
        response
    } else {
        crate::http_util::framed_response_body(response).await
    };
    crate::upstream_admission::hold_slot(response, slot)
}

#[allow(clippy::single_match_else, clippy::too_many_lines)]
async fn proxy_gateway_websocket(
    mut request: Request<Incoming>,
    route: &GatewayRoute,
    state: &GatewayState,
    peer: SocketAddr,
    _is_https: bool,
) -> Response<GatewayBody> {
    let client_upgrade = hyper::upgrade::on(&mut request);
    let Some((selected, target_path)) = select_gateway_upstream(route, &request, state) else {
        return text_response(
            StatusCode::BAD_GATEWAY,
            "rpx gateway: route has no upstream\n".to_owned(),
        );
    };
    let _pool_guard = selected.guard();
    let (scheme, host, port) = parse_gateway_upstream(&selected.upstream);
    let query = request.uri().query().map(|query| format!("?{query}")).unwrap_or_default();
    let target = format!("{target_path}{query}");

    let connector = Arc::clone(&state.connector);
    let connect_fut = connector.connect(host.clone(), port, scheme == "https", host.clone());
    let io = match connect_timeout() {
        Some(duration) => match tokio::time::timeout(duration, connect_fut).await {
            Ok(Ok(io)) => io,
            Ok(Err(_)) => {
                selected.mark_failure();
                return text_response(
                    StatusCode::BAD_GATEWAY,
                    format!("rpx gateway: cannot connect upstream {host}:{port}\n"),
                );
            }
            Err(_) => {
                selected.mark_failure();
                return text_response(
                    StatusCode::GATEWAY_TIMEOUT,
                    "rpx gateway: upstream connect timed out\n".to_owned(),
                );
            }
        },
        None => match connect_fut.await {
            Ok(io) => io,
            Err(_) => {
                selected.mark_failure();
                return text_response(
                    StatusCode::BAD_GATEWAY,
                    format!("rpx gateway: cannot connect upstream {host}:{port}\n"),
                );
            }
        },
    };
    let Ok((mut sender, connection)) = client_http1::Builder::new().handshake(io).await else {
        selected.mark_failure();
        return text_response(
            StatusCode::BAD_GATEWAY,
            "rpx gateway: upstream ws handshake failed\n".to_owned(),
        );
    };
    tokio::spawn(async move {
        let _ = connection.with_upgrades().await;
    });

    let mut builder = Request::builder().method(request.method().clone()).uri(&target);
    if let Some(headers) = builder.headers_mut() {
        for (name, value) in request.headers() {
            // Drop hop-by-hop framing headers, but keep the transparent upgrade
            // directive and the Sec-WebSocket-* handshake parameters.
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
        insert_forwarded_headers(headers, &host_header(request.headers()), peer);
    }
    let Ok(outbound) = builder.body(Full::<Bytes>::new(Bytes::new())) else {
        return text_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            "invalid upstream ws request\n".to_owned(),
        );
    };
    let mut response = match request_timeout() {
        Some(duration) => match tokio::time::timeout(duration, sender.send_request(outbound)).await
        {
            Ok(Ok(response)) => response,
            Ok(Err(_)) => {
                selected.mark_failure();
                return text_response(
                    StatusCode::BAD_GATEWAY,
                    format!("rpx gateway: upstream ws error: cannot reach {host}:{port}\n"),
                );
            }
            Err(_) => {
                selected.mark_failure();
                return text_response(
                    StatusCode::GATEWAY_TIMEOUT,
                    "rpx gateway: upstream ws response timed out\n".to_owned(),
                );
            }
        },
        None => match sender.send_request(outbound).await {
            Ok(response) => response,
            Err(_) => {
                selected.mark_failure();
                return text_response(
                    StatusCode::BAD_GATEWAY,
                    format!("rpx gateway: upstream ws error: cannot reach {host}:{port}\n"),
                );
            }
        },
    };
    selected.mark_success();
    if response.status() != StatusCode::SWITCHING_PROTOCOLS {
        return build_gateway_response(response, false);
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
    let out = out.body(full_body(Bytes::new())).unwrap_or_else(|_| {
        text_response(StatusCode::BAD_GATEWAY, "invalid upstream response\n".to_owned())
    });
    tokio::spawn(async move {
        let (Ok(client_io), Ok(upstream_io)) = (client_upgrade.await, upstream_upgrade.await)
        else {
            return;
        };
        let (client_r, client_w) = tokio::io::split(TokioIo::new(client_io));
        let (up_r, up_w) = tokio::io::split(TokioIo::new(upstream_io));
        let a = tokio::spawn(relay_tunnel(client_r, up_w));
        let b = tokio::spawn(relay_tunnel(up_r, client_w));
        let _ = a.await;
        let _ = b.await;
    });
    out
}

fn check_gateway_auth(auth: &AuthConfig, request: &Request<Incoming>) -> bool {
    check_gateway_auth_headers(auth, request.headers())
}

fn check_gateway_auth_headers(auth: &AuthConfig, headers: &HeaderMap) -> bool {
    check_basic_auth(auth, headers, None)
}

#[cfg(test)]
mod tests {
    use super::*;
    use base64::Engine as _;
    use serde_json::json;

    use crate::http_util::decode_static_path;
    use sha1::Digest as _;
    use tempfile::TempDir;

    fn write(path: &Path, content: &str) {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).expect("mkdir");
        }
        fs::write(path, content).expect("write");
    }

    #[test]
    fn host_and_path_prefix_normalization() {
        assert_eq!(normalize_fragment_host("  App.Test. "), Some("app.test".to_owned()));
        assert_eq!(normalize_fragment_host("."), None);
        assert_eq!(normalize_fragment_host(""), None);
        assert_eq!(normalize_path_prefix(None), "/");
        assert_eq!(normalize_path_prefix(Some("")), "/");
        assert_eq!(normalize_path_prefix(Some("api/")), "/api");
        assert_eq!(normalize_path_prefix(Some("/api///")), "/api");
        assert_eq!(normalize_path_prefix(Some("///")), "/");
    }

    #[test]
    fn fragment_route_requires_target_and_normalizes_fields() {
        let map = |value: Value| value.as_object().expect("object").clone();
        assert!(fragment_route(&map(json!({})), "f.json").is_none());
        assert!(fragment_route(&map(json!({"to": "  "})), "f.json").is_none());
        assert!(fragment_route(&map(json!({"to": 3})), "f.json").is_none());
        let route = fragment_route(
            &map(json!({
                "to": " App.Test. ", "path": "api/", "id": " web ", "from": "http://127.0.0.1:3000",
                "static": {"dir": "dist"}, "cleanUrls": true, "changeOrigin": true,
                "pathRewrites": [{"from": "/api", "to": "http://127.0.0.1:4000"}]
            })),
            "f.json",
        )
        .expect("route");
        assert_eq!(route.to, "app.test");
        assert_eq!(route.path, "/api");
        assert_eq!(route.id.as_deref(), Some("web"));
        assert_eq!(route.from, json!("http://127.0.0.1:3000"));
        let static_cfg: StaticConfig =
            serde_json::from_value(json!({"dir": "dist"})).expect("static");
        assert_eq!(route.r#static, Some(static_cfg));
        assert!(route.clean_urls);
        assert!(route.change_origin);
        assert_eq!(route.path_rewrites.expect("rewrites").len(), 1);
        let blank_id =
            fragment_route(&map(json!({"to": "a.test", "id": "   "})), "f.json").expect("route");
        assert_eq!(blank_id.id, None);
        assert_eq!(blank_id.path, "/");
    }

    #[test]
    fn snapshot_missing_dir_is_empty_and_malformed_fragments_are_skipped() {
        let dir = TempDir::new().expect("tempdir");
        let snapshot =
            load_snapshot(&dir.path().join("missing"), &dir.path().join("certs")).expect("missing");
        assert!(snapshot.routes.is_empty());
        assert!(snapshot.cert_files.is_empty());
        assert_eq!(snapshot.allowed_suffixes.len(), 0);
        let sites = dir.path().join("sites.d");
        write(&sites.join("01-bad.json"), "{bad");
        write(&sites.join("02-array.json"), "[]");
        write(&sites.join("03-empty.json"), "{}");
        write(&sites.join("04-good.json"), r#"{"proxies":[null,{"noTo":true},{"to":"a.test"}]}"#);
        write(&sites.join("ignored.txt"), r#"{"proxies":[{"to":"ignored.test"}]}"#);
        let snapshot = load_snapshot(&sites, &dir.path().join("certs")).expect("snapshot");
        assert_eq!(snapshot.routes.len(), 1);
        assert_eq!(snapshot.routes[0].to, "a.test");
    }

    #[test]
    fn snapshot_deduplicates_ids_and_targets_in_sorted_file_order() {
        let dir = TempDir::new().expect("tempdir");
        let sites = dir.path().join("sites.d");
        write(
            &sites.join("a.json"),
            &json!({"proxies":[
                {"id":"web","to":"one.test","path":"/api"},
                {"id":"api","to":"one.test","path":"/api"},
                {"id":"other","to":"two.test"}
            ]})
            .to_string(),
        );
        write(
            &sites.join("b.json"),
            &json!({"proxies":[
                {"id":"web","to":"three.test"},
                {"to":"one.test","path":"/api"},
                {"to":"two.test","path":"/v2"},
                {"to":"four.test"}
            ]})
            .to_string(),
        );
        let snapshot = load_snapshot(&sites, &dir.path().join("certs")).expect("snapshot");
        let routes: Vec<(&str, &str)> =
            snapshot.routes.iter().map(|route| (route.to.as_str(), route.path.as_str())).collect();
        assert_eq!(
            routes,
            [("one.test", "/api"), ("two.test", "/"), ("two.test", "/v2"), ("four.test", "/")]
        );
        assert_eq!(snapshot.routes[0].id.as_deref(), Some("web"));
        assert_eq!(snapshot.routes[2].id, None);
    }

    #[test]
    fn snapshot_collects_cert_files_domains_and_ignores_prototype_keys() {
        let dir = TempDir::new().expect("tempdir");
        let sites = dir.path().join("sites.d");
        let default_certs = dir.path().join("default-certs");
        let explicit_certs = dir.path().join("explicit-certs");
        write(&default_certs.join("fallback.test.crt"), "cert");
        write(&default_certs.join("fallback.test.key"), "key");
        write(&default_certs.join("missingkey.test.crt"), "cert");
        write(&explicit_certs.join("_wildcard.platform.test.crt"), "wild-cert");
        write(&explicit_certs.join("_wildcard.platform.test.key"), "wild-key");
        write(&explicit_certs.join("app.test.crt"), "file-app-cert");
        write(&explicit_certs.join("app.test.key"), "file-app-key");
        write(
            &sites.join("certs.json"),
            &json!({
                "productionCerts": {
                    "certsDir": explicit_certs.to_string_lossy(),
                    "domains": {
                        "App.Test.": {"certPath": "/explicit/app.crt", "keyPath": "/explicit/app.key"},
                        "app.test": {"certPath": "/dup/app.crt", "keyPath": "/dup/app.key"},
                        "__proto__": {"certPath": "/bad", "keyPath": "/bad"},
                        "constructor": {"certPath": "/bad", "keyPath": "/bad"},
                        "prototype": {"certPath": "/bad", "keyPath": "/bad"},
                        "empty": {"certPath": "only"}
                    }
                }
            })
            .to_string(),
        );
        let snapshot = load_snapshot(&sites, &default_certs).expect("snapshot");
        assert_eq!(
            snapshot.cert_files.get("app.test").expect("app").0,
            Path::new("/explicit/app.crt")
        );
        let wildcard = snapshot.cert_files.get("*.platform.test").expect("wildcard");
        assert_eq!(wildcard.0, explicit_certs.join("_wildcard.platform.test.crt"));
        assert!(!snapshot.cert_files.contains_key("missingkey.test"));
        assert!(
            !snapshot.cert_files.contains_key("fallback.test"),
            "explicit certsDir replaces fallback dir"
        );
        assert_eq!(snapshot.cert_files.len(), 2);
    }

    #[test]
    fn snapshot_handles_on_demand_suffixes_acme_and_origin_guard() {
        let dir = TempDir::new().expect("tempdir");
        let sites = dir.path().join("sites.d");
        write(
            &sites.join("a.json"),
            &json!({
                "onDemandTls": {"allowedSuffixes": [" Test ", "test", "", "localhost"], "email": "ops@example.com", "staging": true, "certsDir": "/srv/acme"},
                "acmeChallengeWebroot": "/www/acme",
                "originGuard": {"header": "X-RPX-Token", "value": "secret", "hosts": ["App.Test", "", 3]}
            })
            .to_string(),
        );
        write(
            &sites.join("b.json"),
            &json!({
                "acmeChallengeWebroot": "/second",
                "originGuard": {"header": "X-RPX-Token", "value": "secret", "hosts": ["other.test"]}
            })
            .to_string(),
        );
        let snapshot = load_snapshot(&sites, &dir.path().join("certs")).expect("snapshot");
        assert_eq!(snapshot.allowed_suffixes, ["Test", "localhost"]);
        assert_eq!(snapshot.meta.acme_webroot.as_deref(), Some(Path::new("/www/acme")));
        assert_eq!(snapshot.meta.on_demand_email.as_deref(), Some("ops@example.com"));
        assert!(snapshot.meta.on_demand_staging);
        assert_eq!(snapshot.meta.certs_dir, Path::new("/srv/acme"));
        let guard = snapshot.meta.origin_guard.expect("guard");
        assert_eq!(guard.header.as_str(), "x-rpx-token");
        assert_eq!(guard.value, "secret");
        assert!(guard.hosts.contains("app.test"));
        assert!(guard.hosts.contains("other.test"));
        assert!(!guard.hosts.contains(""));
    }

    #[test]
    fn snapshot_merges_on_demand_suffixes_and_ignores_conflicting_origin_guard() {
        let dir = TempDir::new().expect("tempdir");
        let sites = dir.path().join("sites.d");
        write(
            &sites.join("a.json"),
            &json!({
                "onDemandTls": {"enabled": false, "allowedSuffixes": ["test"]},
                "originGuard": {"header": "X-Token", "value": "one", "hosts": ["a.test"]}
            })
            .to_string(),
        );
        write(
            &sites.join("b.json"),
            &json!({
                "onDemandTls": {"allowedSuffixes": ["other"]},
                "originGuard": {"header": "X-Token", "value": "two", "hosts": ["b.test"]}
            })
            .to_string(),
        );
        let snapshot = load_snapshot(&sites, &dir.path().join("certs")).expect("snapshot");
        assert_eq!(snapshot.allowed_suffixes, ["test", "other"]);
        let guard = snapshot.meta.origin_guard.expect("guard");
        assert_eq!(guard.value, "one");
        assert!(guard.hosts.contains("a.test"));
        assert!(!guard.hosts.contains("b.test"));
        let invalid = dir.path().join("invalid");
        write(
            &invalid.join("a.json"),
            &json!({"originGuard": {"header": "bad header", "value": "x", "hosts": ["a.test"]}})
                .to_string(),
        );
        let snapshot = load_snapshot(&invalid, &dir.path().join("certs")).expect("snapshot");
        assert!(snapshot.meta.origin_guard.is_none());
    }

    #[test]
    fn gateway_redirects_handle_relative_external_preserve_and_bad_status() {
        let uri: http::Uri = "/old?q=1".parse().expect("uri");
        let login: RedirectConfig = serde_json::from_value(json!("/login")).expect("redirect");
        let response = gateway_redirect(&login, &uri);
        assert_eq!(response.status(), StatusCode::MOVED_PERMANENTLY);
        assert_eq!(response.headers()[http::header::LOCATION], "/login");

        let object: RedirectConfig =
            serde_json::from_value(json!({"to": "example.test", "status": 302})).expect("redirect");
        let response = gateway_redirect(&object, &uri);
        assert_eq!(response.status(), StatusCode::FOUND);
        assert_eq!(response.headers()[http::header::LOCATION], "https://example.test/old?q=1");

        let legacy: RedirectConfig =
            serde_json::from_value(json!({"target": "https://other.test/", "preservePath": false}))
                .expect("redirect");
        let response = gateway_redirect(&legacy, &uri);
        assert_eq!(response.headers()[http::header::LOCATION], "https://other.test/");

        let root: RedirectConfig =
            serde_json::from_value(json!({"to": "/root"})).expect("redirect");
        let response = gateway_redirect(&root, &uri);
        assert_eq!(response.headers()[http::header::LOCATION], "/root");

        let bad_status: RedirectConfig =
            serde_json::from_value(json!({"to": "example.test", "status": 1000}))
                .expect("redirect");
        let response = gateway_redirect(&bad_status, &uri);
        assert_eq!(response.status(), StatusCode::MOVED_PERMANENTLY);
        assert_eq!(response.headers()[http::header::LOCATION], "https://example.test/old?q=1");

        let empty: RedirectConfig = serde_json::from_value(json!({})).expect("redirect");
        let response = gateway_redirect(&empty, &uri);
        assert_eq!(response.headers()[http::header::LOCATION], "/");
    }

    #[test]
    fn path_and_url_helpers_sanitize_inputs() {
        assert_eq!(decode_static_path("/a%20b").as_deref(), Some("/a b"));
        assert_eq!(decode_static_path("/%E4%B8%AD").as_deref(), Some("/中"));
        assert_eq!(decode_static_path("/a%00b"), None);
        assert_eq!(decode_static_path("/a%0Ab"), None);
        assert_eq!(decode_static_path("/a%5Cb"), None);
        assert_eq!(decode_static_path("/a%zz"), None);
        assert_eq!(decode_static_path("/a%2"), None);
        assert_eq!(decode_static_path("/a%FF"), None);
        // `..` segments normalize against the root (clamped away) per the TS
        // `path.posix.normalize` semantics; only NUL/controls/backslash and
        // malformed encoding are unsafe.
        assert_eq!(safe_static_relative("/a//b/./c/../d"), Some(PathBuf::from("a/b/d")),);
        assert_eq!(safe_static_relative("/../a"), Some(PathBuf::from("a")));
        assert_eq!(safe_static_relative("/"), Some(PathBuf::new()));
        assert_eq!(clean_url_location("", "index.html", None), "/");
        assert_eq!(clean_url_location("/app", "about.html", Some("x=1")), "/app/about?x=1");
        assert_eq!(clean_url_location("/app/", "docs/index.html", None), "/app/docs/");
        assert_eq!(clean_url_location("/", "page/index.HTML", None), "/page/");
        assert_eq!(clean_url_location("/", "FILE.HTML", None), "/FILE");
        assert_eq!(clean_url_location("/", "assets/app.js", None), "/assets/app.js");
    }

    #[test]
    fn gateway_auth_supports_inline_users_and_htpasswd_sha() {
        let dir = TempDir::new().expect("tempdir");
        let hash = base64::engine::general_purpose::STANDARD.encode(sha1::Sha1::digest(b"secret"));
        let htpasswd = dir.path().join("users.htpasswd");
        write(&htpasswd, &format!("sha:{{SHA}}{hash}\nplain:pass\n"));
        let auth: AuthConfig = serde_json::from_value(json!({
            "username": "inline",
            "password": "inlinepass",
            "users": [{"username": "team", "password": "teampass"}],
            "htpasswdFile": htpasswd.to_string_lossy()
        }))
        .expect("auth");
        let encode = |raw: &str| base64::engine::general_purpose::STANDARD.encode(raw.as_bytes());
        let check = |raw: &str| {
            let mut headers = HeaderMap::new();
            headers.insert(
                http::header::AUTHORIZATION,
                HeaderValue::from_str(&format!("Basic {}", encode(raw))).expect("header"),
            );
            check_gateway_auth_headers(&auth, &headers)
        };
        assert!(check("inline:inlinepass"));
        assert!(check("team:teampass"));
        assert!(check("sha:secret"));
        assert!(check("plain:pass"));
        assert!(!check("sha:wrong"));
        assert!(!check("missing:pass"));
        assert!(!check_gateway_auth_headers(&auth, &HeaderMap::new()));
        let empty: AuthConfig = serde_json::from_value(json!({})).expect("auth");
        assert!(check_gateway_auth_headers(&empty, &HeaderMap::new()));
        assert!(!check_gateway_auth_headers(&auth, &{
            let mut headers = HeaderMap::new();
            headers.insert(http::header::AUTHORIZATION, HeaderValue::from_static("Bearer x"));
            headers
        }));
    }

    fn route_with_path(host: &str, path: &str) -> GatewayRoute {
        GatewayRoute {
            id: None,
            to: host.to_owned(),
            path: path.to_owned(),
            from: Value::Null,
            r#static: None,
            redirect: None,
            auth: None,
            clean_urls: false,
            change_origin: false,
            path_rewrites: None,
            load_balancer: None,
        }
    }

    fn route_with_host(host: &str) -> GatewayRoute {
        route_with_path(host, "/")
    }

    #[test]
    fn gateway_route_selection_prefers_exact_then_deepest_wildcard() {
        let routes = vec![
            route_with_host("*.example.com"),
            route_with_host("*.api.example.com"),
            route_with_host("api.example.com"),
        ];
        assert_eq!(
            select_gateway_route(&routes, "api.example.com", "/").unwrap().to,
            "api.example.com"
        );
        assert_eq!(
            select_gateway_route(&routes, "v1.api.example.com", "/").unwrap().to,
            "*.api.example.com"
        );
        assert_eq!(
            select_gateway_route(&routes, "foo.example.com", "/").unwrap().to,
            "*.example.com"
        );
        assert!(select_gateway_route(&routes, "example.com", "/").is_none());
        assert!(select_gateway_route(&routes, "evil.com", "/").is_none());
        assert!(select_gateway_route(&[], "anything.com", "/").is_none());
    }

    #[test]
    fn gateway_route_paths_match_only_on_segment_boundaries() {
        let routes = vec![
            route_with_path("stacksjs.com", "/"),
            route_with_path("stacksjs.com", "/api"),
            route_with_path("stacksjs.com", "/docs"),
        ];
        let pick = |path: &str| {
            select_gateway_route(&routes, "stacksjs.com", path).map(|r| r.path.as_str())
        };
        assert_eq!(pick("/api"), Some("/api"));
        assert_eq!(pick("/api/users/1"), Some("/api"));
        assert_eq!(pick("/docs/guide"), Some("/docs"));
        assert_eq!(pick("/apidocs"), Some("/"));
        assert_eq!(pick("/about"), Some("/"));
        assert!(select_gateway_route(&routes, "other.com", "/api").is_none());

        let no_default = vec![route_with_path("h.com", "/api")];
        assert_eq!(
            select_gateway_route(&no_default, "h.com", "/api/x").map(|r| r.path.as_str()),
            Some("/api")
        );
        assert!(select_gateway_route(&no_default, "h.com", "/other").is_none());

        let collision = vec![route_with_path("a.com", "/x"), {
            let mut later = route_with_path("a.com", "/x");
            later.from = Value::String("second".to_owned());
            later
        }];
        assert_eq!(
            select_gateway_route(&collision, "a.com", "/x").map(|r| r.from.as_str()),
            Some(Some("second"))
        );
    }

    #[test]
    fn gateway_tls_resolves_exact_wildcard_routed_and_suffix_hosts() {
        let dir = TempDir::new().expect("tempdir");
        let ca =
            crate::tls::load_or_create_shared_ca(&dir.path().join("ssl"), &dir.path().join("rpx"))
                .expect("ca");
        let pair = ca.issue_leaf(&["app.test".to_owned(), "*.wild.test".to_owned()]).expect("leaf");
        let cert_path = dir.path().join("app.crt");
        let key_path = dir.path().join("app.key");
        write(&cert_path, &pair.cert);
        write(&key_path, &pair.key);
        let tls = GatewayTls::new(ca, None);
        let mut cert_files = HashMap::new();
        cert_files.insert("app.test".to_owned(), (cert_path.clone(), key_path.clone()));
        cert_files.insert("*.wild.test".to_owned(), (cert_path, key_path));
        cert_files.insert(
            "broken.test".to_owned(),
            (dir.path().join("missing"), dir.path().join("missing")),
        );
        let route = GatewayRoute {
            id: None,
            to: "routed.test".to_owned(),
            path: "/".to_owned(),
            from: Value::Null,
            r#static: None,
            redirect: None,
            auth: None,
            clean_urls: false,
            change_origin: false,
            path_rewrites: None,
            load_balancer: None,
        };
        tls.reload(&cert_files, vec!["allowed.test".to_owned()], std::slice::from_ref(&route));
        assert!(tls.resolve_host("APP.TEST.").is_some());
        assert!(tls.resolve_host("api.wild.test").is_some());
        assert!(tls.resolve_host("wild.test").is_none(), "wildcard does not match apex");
        assert!(tls.resolve_host("broken.test").is_none());
        assert!(tls.resolve_host("routed.test").is_some());
        let routed = tls.resolve_host("routed.test").expect("cached");
        assert!(Arc::ptr_eq(&routed, &tls.resolve_host("routed.test").expect("cached")));
        assert!(tls.resolve_host("allowed.test").is_some());
        assert!(tls.resolve_host("sub.allowed.test").is_some());
        assert!(tls.resolve_host("notallowed.test").is_none());
        assert!(tls.resolve_host("evilallowed.test").is_none());
        assert!(
            certified_key_from_files(&dir.path().join("missing"), &dir.path().join("missing"))
                .is_err()
        );
    }

    #[test]
    fn local_ca_validates_hosts_and_ips() {
        assert_eq!(
            unique_hosts(&["Pi.Local.".to_owned(), "pi.local".to_owned()]).expect("hosts"),
            ["pi.local"]
        );
        assert!(unique_hosts(&[]).is_err());
        assert!(unique_hosts(&["192.168.1.10".to_owned()]).is_err());
        assert!(unique_hosts(&["*.lan".to_owned()]).is_err());
        assert_eq!(
            unique_ips(&["127.0.0.1".to_owned(), "::1".to_owned()]).expect("ips"),
            ["127.0.0.1", "::1"]
        );
        assert!(unique_ips(&["not-an-ip".to_owned()]).is_err());
        let error = prepare_local_ca(
            &LocalCaOptions { install_trust: true, ..LocalCaOptions::default() },
            Path::new("/tmp"),
        )
        .expect_err("missing dir");
        assert!(error.to_string().contains("need --local-ca-dir"));
        assert!(
            prepare_local_ca(&LocalCaOptions::default(), Path::new("/tmp"))
                .expect("disabled")
                .is_none()
        );
    }

    #[test]
    fn prepare_local_ca_writes_a_multi_san_leaf() {
        let dir = TempDir::new().expect("tempdir");
        let local_dir = dir.path().join("local-ca");
        let rpx_dir = dir.path().join("rpx");
        let options = LocalCaOptions {
            dir: Some(local_dir.clone()),
            hosts: vec!["Pi.Stacks.Local".to_owned()],
            ips: vec!["192.168.1.20".to_owned()],
            install_trust: false,
            ..LocalCaOptions::default()
        };
        let (key, ca_path) =
            prepare_local_ca(&options, &rpx_dir).expect("local ca").expect("enabled");
        assert!(Arc::strong_count(&key) >= 1);
        assert!(ca_path.exists());
        let cert_path = local_dir.join("rpx-local-host.crt");
        let key_path = local_dir.join("rpx-local-host.key");
        assert!(cert_path.exists());
        assert!(key_path.exists());
        let pem = fs::read_to_string(&cert_path).expect("cert");
        assert_eq!(crate::tls::parse_certs(&pem).expect("chain").len(), 2);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(&key_path).expect("key metadata").permissions().mode() & 0o777;
            assert_eq!(mode, 0o600);
        }
    }
    #[tokio::test]
    async fn in_memory_acme_challenge_is_plain_text_and_head_has_no_body() {
        use http_body_util::BodyExt;
        let response = acme_challenge_response("token.key-auth", &Method::GET);
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(response.headers()[http::header::CONTENT_TYPE], "text/plain");
        let body = response.into_body().collect().await.expect("body").to_bytes();
        assert_eq!(&body[..], b"token.key-auth");

        let response = acme_challenge_response("token.key-auth", &Method::HEAD);
        let body = response.into_body().collect().await.expect("body").to_bytes();
        assert!(body.is_empty());
    }

    #[test]
    fn acme_tokens_are_flat_base64url_segments() {
        assert!(acme_token_is_safe("tok3n_AB-cd"));
        for bad in ["", "..", "../secret", "..%2fsecret", "a/b", ".", "a b"] {
            assert!(!acme_token_is_safe(bad), "{bad}");
        }
    }

    #[test]
    fn snapshot_on_demand_email_first_wins_and_any_production_fragment_wins() {
        let dir = TempDir::new().expect("tempdir");
        let sites = dir.path().join("sites.d");
        write(
            &sites.join("a.json"),
            &json!({
                "onDemandTls": {
                    "staging": true,
                    "email": "first@example.com",
                    "allowedSuffixes": ["a.test"]
                }
            })
            .to_string(),
        );
        write(
            &sites.join("b.json"),
            &json!({
                "onDemandTls": {"email": "second@example.com", "allowedSuffixes": ["b.test"]}
            })
            .to_string(),
        );
        let snapshot = load_snapshot(&sites, &dir.path().join("certs")).expect("snapshot");
        assert_eq!(snapshot.allowed_suffixes, ["a.test", "b.test"]);
        assert_eq!(snapshot.meta.on_demand_email.as_deref(), Some("first@example.com"));
        assert!(!snapshot.meta.on_demand_staging);
    }
}
