//! Daemon lifecycle, control-plane requests, dedicated listeners and dashboard.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use anyhow::{Context, Result, bail};
use http::{Method, Request, Response, StatusCode};
use hyper::body::Incoming;
use hyper::server::conn::http1 as server_http1;
use hyper::service::service_fn;
use hyper_util::rt::TokioIo;
use rpx_core::machine_config::{DashboardConfig, ManagementSetting, load_machine_config};
use rpx_core::registry::{ListenValue, PersistentServiceRecord};
use rpx_core::state::{
    ClusterSni, ControlExecution, ControlRequest, ControlResult, DaemonState, DashboardPublication,
    EphemeralClaims, PublishedCa, PublishedManagement, cluster_sni_path, control_path,
    daemon_state_path, dashboard_path, ephemeral_claims_path, write_json_atomic,
};
use serde_json::{Value, json};
use tokio::net::TcpListener;

use crate::control::{pending_request_files, quarantine_request, request_fingerprint};
use crate::proxy::{
    ProxyContext, RespBody, RouteMode, full_body, html_response, json_response, serve_http,
    serve_https, serve_https_with_config, text_response,
};
use crate::registry_store::{
    default_rpx_dir, is_pid_alive, now_iso, registry_dir_for, remove_registry_record,
    write_registry_record,
};
use crate::runtime::{Runtime, service_json, terminate_child};
use crate::tls::{DynamicSniResolver, server_config_with_resolver};

/// Options for running the daemon.
#[derive(Debug, Clone, Default)]
#[allow(dead_code)]
pub(crate) struct DaemonOptions {
    /// Override state directory.
    pub rpx_dir: Option<PathBuf>,
    /// Override registry directory.
    pub registry_dir: Option<PathBuf>,
    /// Shared bind hostname.
    pub hostname: Option<String>,
    /// Override shared HTTP port.
    pub http_port: Option<u16>,
    /// Override shared HTTPS port.
    pub https_port: Option<u16>,
    /// Override default dedicated listen port start.
    pub listen_port_start: Option<u16>,
    /// Run attached to terminal.
    pub foreground: bool,
    /// Disable on-demand service control.
    pub no_on_demand: bool,
    /// Verbose logs.
    pub verbose: bool,
    /// Production certs dir.
    pub certs_dir: Option<PathBuf>,
}

/// Result of stopping the daemon.
#[derive(Debug, Clone, Default)]
pub(crate) struct StopResult {
    /// Whether an alive daemon was stopped.
    pub stopped: bool,
    /// Process id found.
    pub pid: Option<u32>,
    /// Whether SIGKILL escalation was used.
    pub forced: bool,
}

/// Resolve effective rpx/registry dirs from options.
#[must_use]
pub(crate) fn resolve_dirs(options: &DaemonOptions) -> (PathBuf, PathBuf) {
    let rpx_dir = options.rpx_dir.clone().unwrap_or_else(default_rpx_dir);
    let registry_dir = options.registry_dir.clone().unwrap_or_else(|| registry_dir_for(&rpx_dir));
    (rpx_dir, registry_dir)
}

/// Read the daemon pid from `daemon.pid`.
#[must_use]
pub(crate) fn read_daemon_pid(rpx_dir: &Path) -> Option<u32> {
    std::fs::read_to_string(rpx_dir.join("daemon.pid"))
        .ok()
        .and_then(|raw| raw.trim().parse::<u32>().ok())
}

/// Whether a daemon process is alive.
#[must_use]
pub(crate) fn is_daemon_running(rpx_dir: &Path) -> bool {
    read_daemon_pid(rpx_dir).is_some_and(is_pid_alive)
}

/// Wait for `daemon.state.json` with a matching pid and return it.
pub(crate) async fn wait_for_daemon_state(
    rpx_dir: &Path,
    pid: u32,
    timeout: Duration,
) -> Option<DaemonState> {
    let deadline = tokio::time::Instant::now() + timeout;
    loop {
        if let Some(state) = crate::control::read_daemon_state(rpx_dir)
            && state.pid == pid
        {
            return Some(state);
        }
        if tokio::time::Instant::now() >= deadline {
            return None;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
}

/// Ensure a background daemon is running, spawning the current executable in
/// foreground mode if needed. Returns the daemon state and whether it was
/// freshly spawned.
///
/// # Errors
///
/// Returns an error when the daemon fails to start or does not become ready.
pub(crate) async fn ensure_daemon_running(
    rpx_dir: &Path,
    registry_dir: &Path,
    extra_args: &[String],
    startup_timeout: Duration,
) -> Result<(DaemonState, bool)> {
    if let Some(pid) = read_daemon_pid(rpx_dir)
        && is_pid_alive(pid)
    {
        if let Some(state) = crate::control::read_daemon_state(rpx_dir)
            && state.pid == pid
        {
            return Ok((state, false));
        }
        return Ok((
            DaemonState {
                instance_id: "unknown".to_owned(),
                pid,
                version: None,
                build_id: None,
                on_demand: true,
                shared_ports: None,
                shared_gateway_port: None,
                startup_timeout_ms: None,
                listen_port_start: None,
                created_at: now_iso(),
            },
            false,
        ));
    }
    let exe = std::env::current_exe().context("resolve current executable")?;
    let mut command = std::process::Command::new(exe);
    command
        .arg("daemon:start")
        .arg("--foreground")
        .arg("--rpx-dir")
        .arg(rpx_dir)
        .arg("--registry-dir")
        .arg(registry_dir)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null());
    for arg in extra_args {
        command.arg(arg);
    }
    let mut child = command.spawn().context("spawn rpx daemon")?;
    let pid = child.id();
    let deadline = tokio::time::Instant::now() + startup_timeout;
    loop {
        if let Some(state) = wait_for_daemon_state(rpx_dir, pid, Duration::from_millis(100)).await {
            return Ok((state, true));
        }
        if let Ok(Some(status)) = child.try_wait() {
            let log = crate::runtime::tail_file(&rpx_dir.join("daemon.log"), 20);
            bail!(
                "rpx daemon exited during startup ({status}){}",
                if log.is_empty() { String::new() } else { format!(":\n{log}") }
            );
        }
        if tokio::time::Instant::now() >= deadline {
            let _ = child.kill();
            bail!("timed out waiting for rpx daemon to become ready");
        }
    }
}

/// Stop the running daemon.
///
/// # Errors
///
/// Returns an error only for invalid pid values.
pub(crate) async fn stop_daemon(
    rpx_dir: &Path,
    timeout_ms: u64,
    force_after_timeout: bool,
) -> Result<StopResult> {
    let Some(pid) = read_daemon_pid(rpx_dir) else {
        return Ok(StopResult::default());
    };
    if !is_pid_alive(pid) {
        let _ = std::fs::remove_file(rpx_dir.join("daemon.pid"));
        let _ = std::fs::remove_file(daemon_state_path(rpx_dir));
        let _ = std::fs::remove_file(dashboard_path(rpx_dir));
        return Ok(StopResult { stopped: false, pid: Some(pid), forced: false });
    }
    let status = std::process::Command::new("kill")
        .arg("-TERM")
        .arg(pid.to_string())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status();
    if let Ok(status) = status
        && !status.success()
        && !is_pid_alive(pid)
    {
        return Ok(StopResult { stopped: false, pid: Some(pid), forced: false });
    }
    let deadline = tokio::time::Instant::now() + Duration::from_millis(timeout_ms.max(100));
    while tokio::time::Instant::now() < deadline {
        if !is_pid_alive(pid) {
            return Ok(StopResult { stopped: true, pid: Some(pid), forced: false });
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    let mut forced = false;
    if force_after_timeout {
        let _ = std::process::Command::new("kill")
            .arg("-KILL")
            .arg(pid.to_string())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status();
        forced = true;
        for _ in 0..80 {
            if !is_pid_alive(pid) {
                break;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    }
    let _ = std::fs::remove_file(rpx_dir.join("daemon.pid"));
    let _ = std::fs::remove_file(daemon_state_path(rpx_dir));
    let _ = std::fs::remove_file(dashboard_path(rpx_dir));
    Ok(StopResult { stopped: true, pid: Some(pid), forced })
}

struct ActiveListener {
    protocol: String,
    address: String,
    port: u16,
    task: tokio::task::JoinHandle<()>,
}

#[allow(dead_code)]
struct DaemonInner {
    runtime: Arc<Runtime>,
    ctx: Arc<ProxyContext>,
    options: DaemonOptions,
    machine_daemon: rpx_core::machine_config::DaemonMachineConfig,
    dashboard: DashboardConfig,
    instance_id: String,
    shared_ports: Vec<u16>,
    shared_gateway_port: Option<Option<u16>>,
    listeners: StdMutex<HashMap<String, ActiveListener>>,
    listener_errors: StdMutex<HashMap<String, String>>,
    stop: tokio::sync::watch::Sender<bool>,
    active_listeners_json: StdMutex<Vec<Value>>,
}

/// Run the daemon until SIGINT/SIGTERM.
///
/// # Errors
///
/// Returns an error when setup/binding fails fatally.
pub(crate) async fn run_daemon(options: DaemonOptions) -> Result<()> {
    let (rpx_dir, registry_dir) = resolve_dirs(&options);
    std::fs::create_dir_all(&rpx_dir)?;
    std::fs::create_dir_all(&registry_dir)?;
    let machine = match load_machine_config(&rpx_dir) {
        Ok(config) => config,
        Err(error) => bail!("{error}"),
    };
    let daemon_cfg = machine.daemon.clone();
    let dashboard_cfg = if std::env::var("RPX_DISABLE_DASHBOARD").as_deref() == Ok("1") {
        DashboardConfig::Disabled
    } else {
        machine.dashboard.clone()
    };
    let http_port = options.http_port.unwrap_or(daemon_cfg.http_port);
    let https_port = options.https_port.unwrap_or(daemon_cfg.https_port);
    let hostname = options.hostname.clone().unwrap_or_else(|| "0.0.0.0".to_owned());
    let listen_port_start = options
        .listen_port_start
        .or(daemon_cfg.listen_port_start)
        .unwrap_or(crate::runtime::DEFAULT_PORT_SCAN_START);
    let on_demand = !options.no_on_demand;

    let ssl_dir = crate::tls::ssl_dir();
    let runtime = Runtime::new(
        rpx_dir.clone(),
        registry_dir.clone(),
        ssl_dir.clone(),
        hostname.clone(),
        http_port,
        https_port,
        listen_port_start,
        daemon_cfg.startup_timeout_ms,
        options.verbose,
        on_demand,
    )?;
    let ctx = Arc::new(ProxyContext { runtime: Arc::clone(&runtime), ssl_dir: ssl_dir.clone() });
    let instance_id = rpx_core::registry::generate_service_uid();
    let (stop_tx, mut stop_rx) = tokio::sync::watch::channel(false);

    // Shared gateway listeners.
    let mut shared_ports = Vec::new();
    let mut shared_gateway_port: Option<Option<u16>> = Some(None);
    if https_port > 0 {
        match TcpListener::bind((hostname.as_str(), https_port)).await {
            Ok(listener) => {
                let resolver = Arc::new(DynamicSniResolver::new(runtime.ca.clone()));
                match server_config_with_resolver(resolver) {
                    Ok(config) => {
                        let ctx_clone = Arc::clone(&ctx);
                        tokio::spawn(async move {
                            let _ = serve_https_with_config(listener, ctx_clone, RouteMode::SharedHost, config).await;
                        });
                        shared_ports.push(https_port);
                        shared_gateway_port = Some(Some(https_port));
                        runtime.log(format!("shared HTTPS gateway listening on {hostname}:{https_port}"));
                    }
                    Err(error) => runtime.log(format!("warning: failed TLS setup for shared HTTPS: {error}")),
                }
            }
            Err(error) => runtime.log(format!(
                "warning: could not bind shared HTTPS on :{https_port} ({error}); dedicated listeners are unaffected"
            )),
        }
    }
    if http_port > 0 {
        match TcpListener::bind((hostname.as_str(), http_port)).await {
            Ok(listener) => {
                let ctx_clone = Arc::clone(&ctx);
                let mode = if https_port > 0 {
                    RouteMode::RedirectHttps { port: https_port }
                } else {
                    RouteMode::SharedHost
                };
                tokio::spawn(async move {
                    let _ = serve_http(listener, ctx_clone, mode).await;
                });
                shared_ports.push(http_port);
                if shared_gateway_port.is_none() || shared_gateway_port == Some(None) {
                    shared_gateway_port = Some(Some(http_port));
                }
                runtime.log(format!("shared HTTP gateway listening on {hostname}:{http_port}"));
            }
            Err(error) => runtime.log(format!(
                "warning: could not bind shared HTTP on :{http_port} ({error}); dedicated listeners are unaffected"
            )),
        }
    }

    // Dashboard management listener.
    let mut dashboard_task: Option<tokio::task::JoinHandle<()>> = None;
    let mut dashboard_urls: Vec<String> = Vec::new();
    if let DashboardConfig::Enabled(dashboard_options) = &dashboard_cfg
        && let ManagementSetting::Enabled(management) = &dashboard_options.management
        && management.enabled
    {
        let bind_host = if management.host == "auto" || management.host == "0.0.0.0" {
            "0.0.0.0".to_owned()
        } else {
            management.host.clone()
        };
        match TcpListener::bind((bind_host.as_str(), management.port)).await {
            Ok(listener) => {
                let urls =
                    management_urls(&bind_host, management.port, management.allow_hosts.as_deref());
                dashboard_urls.clone_from(&urls);
                let runtime_clone = Arc::clone(&runtime);
                let site_path = dashboard_options.site_path.clone();
                let task = tokio::spawn(async move {
                    serve_dashboard(listener, runtime_clone, site_path).await;
                });
                dashboard_task = Some(task);
                let publication = DashboardPublication {
                    version: 1,
                    updated_at: now_iso(),
                    daemon_instance_id: instance_id.clone(),
                    site_path: dashboard_options.site_path.clone(),
                    project_views: None,
                    project_open: None,
                    management: PublishedManagement {
                        protocol: "http".to_owned(),
                        host: bind_host,
                        port: management.port,
                        urls,
                    },
                    ca: PublishedCa { url: "/ca.crt".to_owned() },
                };
                write_json_atomic(&dashboard_path(&rpx_dir), &publication)?;
                runtime.log(format!("dashboard console listening on :{}", management.port));
            }
            Err(error) => runtime.log(format!(
                "warning: could not bind dashboard management port :{} ({error})",
                management.port
            )),
        }
    }

    // pid, state, ephemeral claims, cluster SNI compatibility files.
    let pid = std::process::id();
    std::fs::write(rpx_dir.join("daemon.pid"), format!("{pid}\n"))?;
    let state = DaemonState {
        instance_id: instance_id.clone(),
        pid,
        version: Some(env!("CARGO_PKG_VERSION").to_owned()),
        build_id: None,
        on_demand,
        shared_ports: Some(shared_ports.clone()),
        shared_gateway_port,
        startup_timeout_ms: Some(daemon_cfg.startup_timeout_ms),
        listen_port_start: Some(listen_port_start),
        created_at: now_iso(),
    };
    write_json_atomic(&daemon_state_path(&rpx_dir), &state)?;
    let claims = EphemeralClaims {
        version: 1,
        daemon_instance_id: instance_id.clone(),
        updated_at: now_iso(),
        claims: Vec::new(),
    };
    write_json_atomic(&ephemeral_claims_path(&rpx_dir), &claims)?;
    let sni = ClusterSni { sni: Vec::new(), dev: None, default_tls: None, max_tls_contexts: None };
    let _ = write_json_atomic(&cluster_sni_path(&rpx_dir), &sni);

    let inner = Arc::new(DaemonInner {
        runtime: Arc::clone(&runtime),
        ctx: Arc::clone(&ctx),
        options: options.clone(),
        machine_daemon: daemon_cfg.clone(),
        dashboard: dashboard_cfg,
        instance_id: instance_id.clone(),
        shared_ports,
        shared_gateway_port,
        listeners: StdMutex::new(HashMap::new()),
        listener_errors: StdMutex::new(HashMap::new()),
        stop: stop_tx.clone(),
        active_listeners_json: StdMutex::new(Vec::new()),
    });

    runtime.log(format!("rpx daemon started pid={pid} instance={instance_id}"));
    reconcile_hosts(&runtime, true);

    let mut control_tick = tokio::time::interval(Duration::from_millis(50));
    let mut reconcile_tick = tokio::time::interval(Duration::from_millis(250));
    let mut idle_tick = tokio::time::interval(Duration::from_secs(1));
    control_tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    reconcile_tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);

    loop {
        tokio::select! {
            _ = control_tick.tick() => {
                process_control_requests(&inner).await;
            }
            _ = reconcile_tick.tick() => {
                reconcile_listeners(&inner).await;
                reconcile_hosts(&inner.runtime, false);
            }
            _ = idle_tick.tick() => {
                inner.runtime.reap_idle_services().await;
            }
            () = wait_for_shutdown_signal() => {
                break;
            }
            changed = stop_rx.changed() => {
                if changed.is_err() || *stop_rx.borrow() {
                    break;
                }
            }
        }
    }

    let _ = stop_tx.send(true);
    inner.runtime.log("shutting down rpx daemon");
    // Stop dedicated listeners.
    {
        let mut listeners =
            inner.listeners.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        for (_, listener) in listeners.drain() {
            listener.task.abort();
        }
    }
    if let Some(task) = dashboard_task {
        task.abort();
    }
    inner.runtime.stop_all().await;
    // Remove ephemeral records owned by this daemon.
    if let Ok(records) = inner.runtime.records() {
        for record in records {
            if record.persistence == "ephemeral" {
                let _ = remove_registry_record(&inner.runtime.registry_dir, &record.uid);
            }
        }
    }
    reconcile_hosts(&inner.runtime, false);
    let _ = std::fs::remove_file(rpx_dir.join("daemon.pid"));
    let _ = std::fs::remove_file(daemon_state_path(&rpx_dir));
    let _ = std::fs::remove_file(dashboard_path(&rpx_dir));
    let _ = std::fs::remove_file(ephemeral_claims_path(&rpx_dir));
    if let Some(path) = inner.ctx.ssl_dir.parent() {
        let _ = path;
    }
    Ok(())
}

async fn wait_for_shutdown_signal() {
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

fn management_urls(host: &str, port: u16, allow_hosts: Option<&[String]>) -> Vec<String> {
    let mut urls = Vec::new();
    if host == "0.0.0.0" || host == "auto" {
        urls.push(format!("http://localhost:{port}"));
        if let Some(lan) = detect_lan_ip() {
            let url = format!("http://{lan}:{port}");
            if !urls.contains(&url) {
                urls.push(url);
            }
        }
    } else if host == "127.0.0.1" || host == "::1" {
        urls.push(format!("http://localhost:{port}"));
        let ip_url = if host == "::1" {
            format!("http://[::1]:{port}")
        } else {
            format!("http://127.0.0.1:{port}")
        };
        if !urls.contains(&ip_url) {
            urls.push(ip_url);
        }
    } else {
        urls.push(format!("http://{host}:{port}"));
    }
    if let Some(hosts) = allow_hosts {
        for allowed in hosts {
            let url = format!("http://{allowed}:{port}");
            if !urls.contains(&url) {
                urls.push(url);
            }
        }
    }
    urls
}

fn detect_lan_ip() -> Option<String> {
    let socket = std::net::UdpSocket::bind("0.0.0.0:0").ok()?;
    socket.connect("8.8.8.8:80").ok()?;
    socket.local_addr().ok().map(|addr| addr.ip().to_string())
}

fn reconcile_hosts(runtime: &Runtime, _startup: bool) {
    let Ok(records) = runtime.records() else {
        return;
    };
    let hosts: Vec<String> = records
        .iter()
        .filter_map(|record| record.to.clone())
        .filter(|host| !host.is_empty())
        .collect();
    let path = Path::new("/etc/hosts");
    let Ok(content) = std::fs::read_to_string(path) else {
        return;
    };
    let pid_alive = |pid: u32| is_pid_alive(pid);
    let desired =
        rpx_core::hosts::apply_rpx_hosts(&content, &hosts, std::process::id(), &pid_alive);
    if desired != content {
        if let Ok(mut file) = std::fs::OpenOptions::new().write(true).truncate(true).open(path) {
            use std::io::Write as _;
            if file.write_all(desired.as_bytes()).is_ok() {
                runtime.log("updated /etc/hosts for rpx host routes");
            }
        }
    }
}

async fn reconcile_listeners(inner: &Arc<DaemonInner>) {
    let records = inner.runtime.records().unwrap_or_default();
    let mut desired_keys: HashSet<String> = HashSet::new();
    for record in &records {
        let Some(listen_cfg) = (match &record.listen {
            Some(ListenValue::Listener(listener)) => Some(listener),
            _ => None,
        }) else {
            continue;
        };
        desired_keys.insert(record.uid.clone());
        let protocol = listen_cfg.protocol.clone().unwrap_or_else(|| "https".to_owned());
        if protocol != "http" && protocol != "https" {
            record_listener_error(
                inner,
                &record.uid,
                format!("invalid listener protocol {protocol:?}"),
            );
            continue;
        }
        let address = listen_cfg
            .resolved_address
            .clone()
            .or_else(|| listen_cfg.address.clone())
            .filter(|value| value != "auto")
            .unwrap_or_else(|| "127.0.0.1".to_owned());
        let port = match listen_port_for(inner, record, listen_cfg).await {
            Some(port) => port,
            None => {
                record_listener_error(
                    inner,
                    &record.uid,
                    "unable to allocate dedicated listener port".to_owned(),
                );
                continue;
            }
        };
        // Persist resolved listener target for disk compatibility and selectors.
        if listen_cfg.resolved_address.as_deref() != Some(address.as_str())
            || listen_cfg.resolved_port != Some(port)
        {
            persist_resolved_listener(inner, record, &address, port);
        }
        let already = {
            let listeners =
                inner.listeners.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
            listeners.get(&record.uid).is_some_and(|active| {
                active.protocol == protocol
                    && active.address == address
                    && active.port == port
                    && !active.task.is_finished()
            })
        };
        if already {
            continue;
        }
        // Abort stale listener first.
        {
            let mut listeners =
                inner.listeners.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
            if let Some(old) = listeners.remove(&record.uid) {
                old.task.abort();
            }
        }
        let listener = match TcpListener::bind((address.as_str(), port)).await {
            Ok(listener) => listener,
            Err(error) => {
                record_listener_error(
                    inner,
                    &record.uid,
                    format!("bind {protocol}://{address}:{port}: {error}"),
                );
                continue;
            }
        };
        let mode = RouteMode::Dedicated { uid: record.uid.clone() };
        let ctx = Arc::clone(&inner.ctx);
        let uid = record.uid.clone();
        let task = if protocol == "http" {
            tokio::spawn(async move {
                let _ = serve_http(listener, ctx, mode).await;
            })
        } else {
            let mut hosts = vec![address.clone(), "localhost".to_owned(), "127.0.0.1".to_owned()];
            if let Some(to) = &record.to {
                hosts.push(to.clone());
            }
            let pair = match inner.runtime.ca.issue_leaf(&hosts) {
                Ok(pair) => pair,
                Err(error) => {
                    record_listener_error(
                        inner,
                        &record.uid,
                        format!("issue certificate: {error}"),
                    );
                    continue;
                }
            };
            tokio::spawn(async move {
                let _ = serve_https(listener, ctx, mode, pair.cert, pair.key).await;
            })
        };
        {
            let mut listeners =
                inner.listeners.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
            listeners.insert(
                record.uid.clone(),
                ActiveListener { protocol: protocol.clone(), address: address.clone(), port, task },
            );
        }
        inner
            .listener_errors
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .remove(&record.uid);
        inner.runtime.log(format!("listener {protocol}://{address}:{port} → {uid}"));
    }
    // Remove listeners for deleted/changed records.
    {
        let mut listeners =
            inner.listeners.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        let stale: Vec<String> =
            listeners.keys().filter(|uid| !desired_keys.contains(*uid)).cloned().collect();
        for uid in stale {
            if let Some(listener) = listeners.remove(&uid) {
                listener.task.abort();
            }
        }
    }
    // Publish listener snapshot JSON for status.
    let snapshot: Vec<Value> = {
        let listeners = inner.listeners.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        listeners
            .iter()
            .map(|(uid, listener)| {
                json!({
                    "uid": uid,
                    "target": {
                        "protocol": listener.protocol,
                        "address": listener.address,
                        "port": listener.port,
                        "resolvedAddress": listener.address,
                        "resolvedPort": listener.port,
                    }
                })
            })
            .collect()
    };
    *inner.active_listeners_json.lock().unwrap_or_else(std::sync::PoisonError::into_inner) =
        snapshot;
}

async fn listen_port_for(
    inner: &Arc<DaemonInner>,
    record: &PersistentServiceRecord,
    listen_cfg: &rpx_core::registry::ListenerConfig,
) -> Option<u16> {
    match &listen_cfg.port {
        Some(Value::Number(number)) => {
            number.as_u64().and_then(|port| u16::try_from(port).ok()).filter(|port| *port > 0)
        }
        Some(Value::String(value)) if value == "upstream" => {
            record.upstream_port.or(listen_cfg.resolved_port)
        }
        _ => {
            if let Some(port) = listen_cfg.resolved_port {
                return Some(port);
            }
            // Prefer existing bound port from active listener.
            if let Some(port) = inner
                .listeners
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .get(&record.uid)
                .map(|listener| listener.port)
            {
                return Some(port);
            }
            let start = inner.runtime.listen_port_start;
            for offset in 0..500u16 {
                let port = start.saturating_add(offset).max(1024);
                if TcpListener::bind(("127.0.0.1", port)).await.is_ok()
                    && TcpListener::bind((
                        listen_cfg.address.as_deref().unwrap_or("127.0.0.1"),
                        port,
                    ))
                    .await
                    .is_ok()
                {
                    return Some(port);
                }
            }
            None
        }
    }
}

fn persist_resolved_listener(
    inner: &Arc<DaemonInner>,
    record: &PersistentServiceRecord,
    address: &str,
    port: u16,
) {
    let mut updated = record.clone();
    if let Some(ListenValue::Listener(listen_cfg)) = &mut updated.listen {
        listen_cfg.resolved_address = Some(address.to_owned());
        listen_cfg.resolved_port = Some(port);
    }
    let _ = write_registry_record(&inner.runtime.registry_dir, &updated);
}

fn record_listener_error(inner: &Arc<DaemonInner>, uid: &str, message: String) {
    let mut errors =
        inner.listener_errors.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    if errors.get(uid).is_none_or(|previous| previous != &message) {
        inner.runtime.log(format!("listener {uid}: {message}"));
        errors.insert(uid.to_owned(), message);
    }
}

async fn process_control_requests(inner: &Arc<DaemonInner>) {
    let rpx_dir = &inner.runtime.rpx_dir;
    for path in pending_request_files(rpx_dir) {
        let raw = match std::fs::read_to_string(&path) {
            Ok(raw) => raw,
            Err(_) => continue,
        };
        let request: ControlRequest = match serde_json::from_str(&raw) {
            Ok(request) => request,
            Err(_) => {
                quarantine_request(&path);
                continue;
            }
        };
        if request.version != 2 {
            quarantine_request(&path);
            continue;
        }
        if request.daemon_instance_id != inner.instance_id {
            // Request targeted a previous daemon instance.
            let _ = std::fs::remove_file(&path);
            continue;
        }
        let execution_path = match control_path(rpx_dir, &request.request_id, "execution") {
            Ok(path) => path,
            Err(_) => {
                quarantine_request(&path);
                continue;
            }
        };
        if execution_path.exists() {
            let _ = std::fs::remove_file(&path);
            continue;
        }
        let execution = ControlExecution {
            version: 1,
            request: request.clone(),
            phase: "claimed".to_owned(),
            created_at: now_iso(),
        };
        if write_json_atomic(&execution_path, &execution).is_err() {
            continue;
        }
        let result = handle_control_request(inner, &request).await;
        if let Ok(result_path) = control_path(rpx_dir, &request.request_id, "result") {
            let _ = write_json_atomic(&result_path, &result);
        }
        let _ = std::fs::remove_file(&path);
        let _ = std::fs::remove_file(&execution_path);
    }
}

async fn handle_control_request(
    inner: &Arc<DaemonInner>,
    request: &ControlRequest,
) -> ControlResult {
    let fingerprint = request_fingerprint(request).unwrap_or_default();
    let base = |outcome: &str| ControlResult {
        version: 2,
        request_id: request.request_id.clone(),
        daemon_instance_id: request.daemon_instance_id.clone(),
        action: request.action.clone(),
        request_fingerprint: fingerprint.clone(),
        outcome: outcome.to_owned(),
        created_at: now_iso(),
        service: None,
        status: None,
        resource: None,
        error: None,
    };
    let reject = |code: &str, message: String| {
        let mut result = base("rejected");
        result.error = Some(rpx_core::state::ControlError { code: code.to_owned(), message });
        result
    };
    match request.action.as_str() {
        "status" => {
            let mut result = base("applied");
            result.status = Some(build_runtime_status(inner).await);
            result
        }
        "process-resources" => {
            let target = request.target.as_ref();
            let uid = target.and_then(|target| target.get("uid")).and_then(Value::as_str);
            let pid =
                if target.and_then(|t| t.get("kind")).and_then(Value::as_str) == Some("daemon") {
                    Some(std::process::id())
                } else if let Some(uid) = uid {
                    let records = inner.runtime.records().unwrap_or_default();
                    records.iter().find(|record| record.uid == uid).and_then(|record| record.pid)
                } else {
                    None
                };
            let Some(pid) = pid else {
                return reject(
                    "target-unavailable",
                    "process resource target is unavailable".to_owned(),
                );
            };
            let mut result = base("applied");
            result.resource = Some(process_resource_dto(pid));
            result
        }
        "status-reconcile" | "reconcile" => {
            reconcile_listeners(inner).await;
            base("applied")
        }
        "start" | "stop" | "restart" | "detach" => {
            let Some(uid) = request.uid.as_deref() else {
                return reject("invalid-request", "lifecycle request requires uid".to_owned());
            };
            let records = inner.runtime.records().unwrap_or_default();
            let Some(record) = records.iter().find(|record| record.uid == uid).cloned() else {
                return reject("service-not-found", format!("service {uid} not found"));
            };
            if let Some(generation) = request.generation
                && generation != record.generation
            {
                return reject(
                    "generation-mismatch",
                    format!(
                        "service {} generation changed (requested {generation}, current {})",
                        record.uid, record.generation
                    ),
                );
            }
            let outcome: Result<()> = match request.action.as_str() {
                "start" => inner.runtime.ensure_started(&record).await.map(|_| ()),
                "stop" | "detach" => inner.runtime.stop_service(uid).await.map(|_| ()),
                "restart" => match inner.runtime.stop_service(uid).await {
                    Ok(_) => inner.runtime.ensure_started(&record).await.map(|_| ()),
                    Err(error) => Err(error),
                },
                _ => Ok(()),
            };
            match outcome {
                Ok(()) => {
                    if matches!(request.action.as_str(), "start" | "restart") {
                        reconcile_listeners(inner).await;
                    }
                    let mut result = base("applied");
                    let records = inner.runtime.records().unwrap_or_default();
                    if let Some(updated) = records.iter().find(|item| item.uid == uid) {
                        let statuses = inner.runtime.statuses().await;
                        let status = statuses.iter().find(|status| status.uid == uid);
                        result.service = Some(service_json(updated, status));
                    }
                    result
                }
                Err(error) => reject("lifecycle-failed", error.to_string()),
            }
        }
        "create-ephemeral" => {
            let Some(definition) = request.definition.as_ref() else {
                return reject(
                    "invalid-request",
                    "create-ephemeral requires definition".to_owned(),
                );
            };
            match create_ephemeral_record(inner, definition).await {
                Ok(record) => {
                    let mut result = base("applied");
                    let statuses = inner.runtime.statuses().await;
                    let status = statuses.iter().find(|status| status.uid == record.uid);
                    result.service = Some(service_json(&record, status));
                    result
                }
                Err(error) => reject("ephemeral-failed", error.to_string()),
            }
        }
        other => reject("unsupported-action", format!("unsupported control action {other:?}")),
    }
}

async fn create_ephemeral_record(
    inner: &Arc<DaemonInner>,
    definition: &Value,
) -> Result<PersistentServiceRecord> {
    let uid = rpx_core::registry::generate_service_uid();
    let cwd = definition
        .get("cwd")
        .and_then(Value::as_str)
        .context("definition.cwd is required")?
        .to_owned();
    let command: Vec<String> = definition
        .get("command")
        .and_then(Value::as_array)
        .map(|items| items.iter().filter_map(Value::as_str).map(str::to_owned).collect())
        .unwrap_or_default();
    if command.is_empty() {
        bail!("definition.command is required");
    }
    let mut record = PersistentServiceRecord::new_managed(uid, cwd, command, now_iso());
    "ephemeral".clone_into(&mut record.persistence);
    if let Some(to) = definition.get("to").and_then(Value::as_str) {
        record.to = Some(to.to_owned());
    }
    if let Some(id) = definition.get("id").and_then(Value::as_str) {
        record.id = Some(id.to_owned());
    }
    if let Some(port) =
        definition.get("upstreamPort").and_then(Value::as_u64).and_then(|p| u16::try_from(p).ok())
    {
        record.upstream_port = Some(port);
    }
    if let Some(listen) = definition.get("listen") {
        record.listen = serde_json::from_value(listen.clone()).ok();
    }
    write_registry_record(&inner.runtime.registry_dir, &record)?;
    inner.runtime.ensure_started(&record).await?;
    Ok(record)
}

fn process_resource_dto(pid: u32) -> Value {
    let rss_bytes = std::fs::read_to_string(format!("/proc/{pid}/status"))
        .ok()
        .and_then(|status| {
            status
                .lines()
                .find(|line| line.starts_with("VmRSS:"))
                .and_then(|line| line.split_whitespace().nth(1))
                .and_then(|kb| kb.parse::<u64>().ok())
                .map(|kb| kb * 1024)
        })
        .unwrap_or(0);
    let sampled_at = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |duration| duration.as_millis() as u64);
    json!({
        "rootPid": pid,
        "cpuPercent": 0.0,
        "rssBytes": rss_bytes,
        "processCount": 1,
        "sampledAt": sampled_at,
        "sampleWindowMs": 100,
    })
}

async fn build_runtime_status(inner: &Arc<DaemonInner>) -> Value {
    let records = inner.runtime.records().unwrap_or_default();
    let statuses = inner.runtime.statuses().await;
    let services: Vec<Value> = records
        .iter()
        .map(|record| service_json(record, statuses.iter().find(|status| status.uid == record.uid)))
        .collect();
    let listeners = inner
        .active_listeners_json
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .clone();
    json!({
        "sites": [],
        "listeners": listeners,
        "services": services,
        "sharedPorts": inner.shared_ports,
    })
}

async fn serve_dashboard(listener: TcpListener, runtime: Arc<Runtime>, site_path: String) {
    loop {
        let Ok((stream, _)) = listener.accept().await else {
            tokio::time::sleep(Duration::from_millis(50)).await;
            continue;
        };
        let runtime = Arc::clone(&runtime);
        let site_path = site_path.clone();
        tokio::spawn(async move {
            let io = TokioIo::new(stream);
            let service = service_fn(move |request| {
                let runtime = Arc::clone(&runtime);
                let site_path = site_path.clone();
                async move {
                    Ok::<_, std::convert::Infallible>(
                        dashboard_route(request, Arc::clone(&runtime), &site_path).await,
                    )
                }
            });
            let _ = server_http1::Builder::new().serve_connection(io, service).await;
        });
    }
}

async fn dashboard_route(
    request: Request<Incoming>,
    runtime: Arc<Runtime>,
    site_path: &str,
) -> Response<RespBody> {
    let method = request.method().clone();
    let raw_path = request.uri().path().to_owned();
    let path = raw_path
        .strip_prefix(site_path)
        .filter(|rest| rest.is_empty() || rest.starts_with('/'))
        .unwrap_or(&raw_path);
    let path = if path.is_empty() { "/" } else { path };
    match (method.clone(), path) {
        (Method::GET, "/") => {
            let statuses = runtime.statuses().await;
            let records = runtime.records().unwrap_or_default();
            use std::fmt::Write as _;
            let rows = records.iter().fold(String::new(), |mut output, record| {
                let status = statuses.iter().find(|status| status.uid == record.uid);
                let state = status.map_or("stopped", |status| status.state.as_str());
                let pid = status.and_then(|status| status.pid).map_or_else(|| "-".to_owned(), |pid| pid.to_string());
                let host = record.to.as_deref().unwrap_or("-");
                let uid = &record.uid;
                let _ = write!(
                    output,
                    "<tr><td><code>{uid}</code></td><td>{host}</td><td>{state}</td><td>{pid}</td><td><button onclick=\"act('{uid}','start')\">Start</button> <button onclick=\"act('{uid}','stop')\">Stop</button> <button onclick=\"act('{uid}','restart')\">Restart</button></td></tr>"
                );
                output
            });
            let page = format!(
                "<!doctype html><html><head><meta charset=\"utf-8\"><title>rpx dashboard</title><style>body{{font-family:system-ui;margin:2rem;background:#0b1020;color:#e6edf3}}table{{border-collapse:collapse;width:100%}}td,th{{border-bottom:1px solid #30363d;padding:.5rem;text-align:left}}button{{margin-right:.25rem}}</style></head><body><h1>rpx dashboard</h1><p><a href=\"/ca.crt\">Download CA certificate</a> · <a href=\"/trust\">Trust instructions</a> · <a href=\"/api/status\">Status JSON</a></p><table><thead><tr><th>uid</th><th>host</th><th>state</th><th>pid</th><th>actions</th></tr></thead><tbody>{rows}</tbody></table><script>async function act(uid, action){{ await fetch('/api/services/'+uid+'/'+action,{{method:'POST'}}); location.reload() }}</script></body></html>"
            );
            html_response(StatusCode::OK, page)
        }
        (Method::GET, "/api/status") => {
            let statuses = runtime.statuses().await;
            let records = runtime.records().unwrap_or_default();
            let services: Vec<Value> = records
                .iter()
                .map(|record| {
                    service_json(record, statuses.iter().find(|status| status.uid == record.uid))
                })
                .collect();
            json_response(
                StatusCode::OK,
                &json!({ "running": true, "pid": std::process::id(), "services": services }),
            )
        }
        (Method::GET, "/api/services") => {
            let statuses = runtime.statuses().await;
            let records = runtime.records().unwrap_or_default();
            let services: Vec<Value> = records
                .iter()
                .map(|record| {
                    service_json(record, statuses.iter().find(|status| status.uid == record.uid))
                })
                .collect();
            json_response(StatusCode::OK, &json!({ "services": services }))
        }
        (Method::POST, _) if path.starts_with("/api/services/") => {
            let rest = &path["/api/services/".len()..];
            let Some((uid, action)) = rest.rsplit_once('/') else {
                return text_response(StatusCode::NOT_FOUND, "not found\n".to_owned());
            };
            let records = runtime.records().unwrap_or_default();
            let Some(record) = records.iter().find(|record| record.uid == uid).cloned() else {
                return text_response(StatusCode::NOT_FOUND, "service not found\n".to_owned());
            };
            let outcome = match action {
                "start" => runtime.ensure_started(&record).await.map(|_| ()),
                "stop" => runtime.stop_service(uid).await.map(|_| ()),
                "restart" => match runtime.stop_service(uid).await {
                    Ok(_) => runtime.ensure_started(&record).await.map(|_| ()),
                    Err(error) => Err(error),
                },
                _ => {
                    return text_response(StatusCode::BAD_REQUEST, "unknown action\n".to_owned());
                }
            };
            match outcome {
                Ok(()) => json_response(
                    StatusCode::OK,
                    &json!({ "ok": true, "uid": uid, "action": action }),
                ),
                Err(error) => json_response(
                    StatusCode::INTERNAL_SERVER_ERROR,
                    &json!({ "ok": false, "error": error.to_string() }),
                ),
            }
        }
        (Method::GET, "/ca.crt") => {
            let mut response = Response::new(full_body(runtime.ca.cert_pem().to_owned()));
            response.headers_mut().insert(
                http::header::CONTENT_TYPE,
                http::HeaderValue::from_static("application/x-x509-ca-cert"),
            );
            response
        }
        (Method::GET, "/trust") => {
            let ca_path = rpx_core::state::root_ca_cert_path(&crate::tls::ssl_dir());
            let body = format!(
                "rpx local CA\n\nCertificate: {}\n\nTrust on macOS:\nsudo security add-trusted-cert -d -r trustRoot -k /Library/Keychains/System.keychain {}\n\nTrust on Linux (Debian/Ubuntu):\nsudo cp {} /usr/local/share/ca-certificates/rpx-root-ca.crt && sudo update-ca-certificates\n\nTrust in Node.js: export NODE_EXTRA_CA_CERTS={}\n",
                ca_path.display(),
                ca_path.display(),
                ca_path.display(),
                ca_path.display()
            );
            text_response(StatusCode::OK, body)
        }
        _ => text_response(StatusCode::NOT_FOUND, "not found\n".to_owned()),
    }
}

/// Helper used by `daemon:stop` tests.
#[allow(dead_code)]
async fn _terminate(child: &mut tokio::process::Child) {
    terminate_child(child).await;
}

#[cfg(test)]
mod tests {
    use super::*;
    use rpx_core::state::write_json_atomic;
    use tempfile::TempDir;

    #[test]
    fn resolve_dirs_and_pid_helpers() {
        let options = DaemonOptions {
            rpx_dir: Some(PathBuf::from("/tmp/rpx-state")),
            registry_dir: None,
            ..DaemonOptions::default()
        };
        let (rpx, registry) = resolve_dirs(&options);
        assert_eq!(rpx, Path::new("/tmp/rpx-state"));
        assert_eq!(registry, Path::new("/tmp/rpx-state/registry.d"));
        let options = DaemonOptions {
            rpx_dir: Some(PathBuf::from("/a")),
            registry_dir: Some(PathBuf::from("/b")),
            ..DaemonOptions::default()
        };
        assert_eq!(resolve_dirs(&options), (PathBuf::from("/a"), PathBuf::from("/b")));

        let dir = TempDir::new().expect("tempdir");
        assert_eq!(read_daemon_pid(dir.path()), None);
        assert!(!is_daemon_running(dir.path()));
        std::fs::write(dir.path().join("daemon.pid"), " 123 \n").expect("write");
        assert_eq!(read_daemon_pid(dir.path()), Some(123));
        std::fs::write(dir.path().join("daemon.pid"), "bad").expect("write");
        assert_eq!(read_daemon_pid(dir.path()), None);
        std::fs::write(dir.path().join("daemon.pid"), format!("{}\n", std::process::id()))
            .expect("write");
        assert!(is_daemon_running(dir.path()));
    }

    #[tokio::test]
    async fn wait_for_daemon_state_times_out_and_matches_pid() {
        let dir = TempDir::new().expect("tempdir");
        assert!(wait_for_daemon_state(dir.path(), 42, Duration::from_millis(30)).await.is_none());
        write_json_atomic(
            &daemon_state_path(dir.path()),
            &DaemonState {
                instance_id: "inst".to_owned(),
                pid: 42,
                version: None,
                build_id: None,
                on_demand: true,
                shared_ports: None,
                shared_gateway_port: None,
                startup_timeout_ms: None,
                listen_port_start: None,
                created_at: "now".to_owned(),
            },
        )
        .expect("write");
        let state =
            wait_for_daemon_state(dir.path(), 42, Duration::from_millis(30)).await.expect("state");
        assert_eq!(state.instance_id, "inst");
        assert!(wait_for_daemon_state(dir.path(), 43, Duration::from_millis(30)).await.is_none());
    }

    #[test]
    fn management_urls_cover_loopback_ipv6_custom_and_allow_hosts() {
        assert_eq!(
            management_urls("127.0.0.1", 7777, None),
            ["http://localhost:7777", "http://127.0.0.1:7777"]
        );
        assert_eq!(
            management_urls("::1", 7777, None),
            ["http://localhost:7777", "http://[::1]:7777"]
        );
        assert_eq!(
            management_urls("192.168.1.5", 7777, Some(&["allowed.test".to_owned()])),
            ["http://192.168.1.5:7777", "http://allowed.test:7777"]
        );
        let urls = management_urls("auto", 7777, Some(&["localhost".to_owned()]));
        assert_eq!(urls[0], "http://localhost:7777");
        assert_eq!(urls.iter().filter(|url| *url == "http://localhost:7777").count(), 1);
    }

    #[test]
    fn process_resource_dto_samples_current_process_and_handles_missing_pid() {
        let dto = process_resource_dto(std::process::id());
        assert_eq!(dto["rootPid"], std::process::id());
        assert_eq!(dto["cpuPercent"], 0.0);
        assert_eq!(dto["processCount"], 1);
        assert_eq!(dto["sampleWindowMs"], 100);
        assert!(dto["sampledAt"].as_u64().expect("sampledAt") > 0);
        assert!(dto.get("rssBytes").is_some());
        let missing = process_resource_dto(999_999_999);
        assert_eq!(missing["rootPid"], 999_999_999);
        assert_eq!(missing["rssBytes"], 0);
    }

    #[tokio::test]
    async fn stop_daemon_handles_missing_dead_pid_and_force_kill() {
        let dir = TempDir::new().expect("tempdir");
        let missing = stop_daemon(dir.path(), 100, false).await.expect("missing");
        assert!(!missing.stopped);
        assert!(missing.pid.is_none());

        std::fs::write(dir.path().join("daemon.pid"), "999999999\n").expect("pid");
        std::fs::write(daemon_state_path(dir.path()), "{}").expect("state");
        std::fs::write(dashboard_path(dir.path()), "{}").expect("dashboard");
        let stale = stop_daemon(dir.path(), 100, false).await.expect("stale");
        assert!(!stale.stopped);
        assert_eq!(stale.pid, Some(999_999_999));
        assert!(!daemon_state_path(dir.path()).exists());
        assert!(!dashboard_path(dir.path()).exists());
        assert!(!dir.path().join("daemon.pid").exists());

        let mut child = tokio::process::Command::new("sh")
            .args(["-c", "trap '' TERM; while true; do sleep 1; done"])
            .spawn()
            .expect("spawn");
        let pid = child.id().expect("pid");
        std::fs::write(dir.path().join("daemon.pid"), format!("{pid}\n")).expect("pid");
        let result = stop_daemon(dir.path(), 120, true).await.expect("stop");
        assert!(result.stopped);
        assert!(result.forced);
        let _ = child.wait().await;
        assert!(!is_pid_alive(pid));
    }
}
