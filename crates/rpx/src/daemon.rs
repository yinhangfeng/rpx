//! Daemon lifecycle, control-plane requests, dedicated listeners and dashboard.

#[cfg(target_os = "linux")]
use std::collections::VecDeque;
use std::collections::{HashMap, HashSet};
use std::io::Write as _;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, Mutex as StdMutex, PoisonError};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use crate::config_loader::{ConfigSource, FsConfigSource};
use anyhow::{Context, Result, bail};
use http::{Method, Request, Response, StatusCode};
use http_body_util::BodyExt as _;
use hyper::body::Incoming;
use hyper::server::conn::http1 as server_http1;
use hyper::service::service_fn;
use rpx_core::machine_config::{DashboardConfig, ManagementConfig, ManagementSetting};
use rpx_core::registry::{ListenValue, ListenerProtocol, Persistence, PersistentServiceRecord};
use rpx_core::state::{
    ClusterSni, ControlAction, ControlExecution, ControlOutcome, ControlRequest, ControlResult,
    DaemonState, DashboardPublication, EphemeralClaims, EphemeralDefinition, PublishedCa,
    PublishedManagement, cluster_sni_path, control_path, daemon_state_path, dashboard_path,
    ephemeral_claims_path,
};
use rpx_storage::state::write_json_atomic;
use serde_json::{Value, json};
use tokio::net::TcpListener;
use tokio::process::Command as TokioCommand;
use tokio::sync::watch;

use crate::control::{pending_request_files, quarantine_request, request_fingerprint};
use crate::proxy::{
    ProxyContext, RespBody, RouteMode, full_body, html_response, json_response, serve_http,
    serve_https, serve_https_with_config, text_response,
};
use crate::registry_store::{default_rpx_dir, is_pid_alive, now_iso, registry_dir_for};
use crate::runtime::{Runtime, service_json_with_records, terminate_child};
use crate::tls::{DynamicSniResolver, SingleCertResolver, server_config_with_resolver};

/// Options for running the daemon.
#[derive(Debug, Clone, Default)]
#[allow(dead_code)]
#[allow(clippy::struct_excessive_bools)]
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
    /// Worker-process count for the shared HTTPS listener.
    pub workers: Option<usize>,
    /// Internal cluster-worker mode.
    pub worker: bool,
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

/// Acquire the `daemon.pid` single-instance lock atomically (`O_EXCL`).
///
/// If the file already exists, its owner pid is checked: a live owner means
/// another daemon is running and starts an error; a dead (or unreadable)
/// owner is treated as stale and the lock is retried once.
///
/// # Errors
///
/// Returns an error when the lock cannot be created or another live daemon
/// owns it.
pub(crate) fn acquire_daemon_pid_file(rpx_dir: &Path) -> Result<u32> {
    use std::fs::OpenOptions;
    let path = rpx_dir.join("daemon.pid");
    let pid = std::process::id();
    let mut file = match OpenOptions::new().write(true).create_new(true).open(&path) {
        Ok(file) => file,
        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
            match read_daemon_pid(rpx_dir) {
                Some(owner) if is_pid_alive(owner) => {
                    bail!("rpx daemon already running (pid {owner})");
                }
                _ => {
                    let _ = std::fs::remove_file(&path);
                    OpenOptions::new()
                        .write(true)
                        .create_new(true)
                        .open(&path)
                        .with_context(|| format!("failed to create {}", path.display()))?
                }
            }
        }
        Err(error) => {
            return Err(error).with_context(|| format!("failed to open {}", path.display()));
        }
    };
    file.write_all(format!("{pid}\n").as_bytes())
        .with_context(|| format!("failed to write {}", path.display()))?;
    Ok(pid)
}

/// Guard that removes the `daemon.pid` file on drop, but only when it still
/// belongs to the process that created it.
struct DaemonPidGuard {
    path: PathBuf,
    owner_pid: u32,
    released: bool,
}

impl DaemonPidGuard {
    /// Mark the lock as intentionally released; the drop guard no longer
    /// removes the file.
    fn release(&mut self) {
        self.released = true;
    }
}

impl Drop for DaemonPidGuard {
    fn drop(&mut self) {
        if self.released {
            return;
        }
        let still_owner = std::fs::read_to_string(&self.path)
            .ok()
            .and_then(|raw| raw.trim().parse::<u32>().ok())
            .is_some_and(|pid| pid == self.owner_pid);
        if still_owner {
            let _ = std::fs::remove_file(&self.path);
        }
    }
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

/// Start or reuse the Linux `systemd --user` unit. Mirrors the baseline's
/// `startOrReuseLinuxUserDaemon`: an already-running direct daemon wins, a
/// missing unit is installed and enabled, and an idle outdated unit-managed
/// daemon is replaced through systemd rather than killed behind its back.
pub(crate) async fn ensure_linux_user_daemon(
    rpx_dir: &Path,
    startup_timeout: Duration,
) -> Result<(DaemonState, bool)> {
    let cli_version = env!("CARGO_PKG_VERSION");
    let cli_build_id = local_build_id(cli_version);
    if let Some(pid) = read_daemon_pid(rpx_dir)
        && is_pid_alive(pid)
    {
        let state = wait_for_daemon_state(rpx_dir, pid, startup_timeout)
            .await
            .context("rpx daemon is running but did not publish daemon.state")?;
        if daemon_reusable(&state, cli_version, cli_build_id) {
            return Ok((state, false));
        }
        // Only a unit-managed daemon can be replaced through systemd; a detached
        // daemon keeps its own lifecycle (see ensure_daemon_running).
        let unit = crate::systemd_status::read_user_daemon_status();
        if let Some(error) = &unit.error {
            crate::daemon_error!(
                "[rpx daemon] upgrade skipped: systemd status unavailable: {error}"
            );
            return Ok((state, false));
        }
        if !crate::systemd_status::is_managed(&unit, state.pid) {
            return Ok((state, false));
        }
        if !daemon_is_idle(rpx_dir, &state).await {
            return Ok((state, false));
        }
        let restarted =
            crate::systemd_status::ensure_and_restart_user_daemon().map_err(anyhow::Error::msg)?;
        let replacement_pid =
            restarted.main_pid.context("rpx-daemon.service did not leave an active main PID")?;
        if restarted.active_state.as_deref() != Some("active") {
            bail!("restarting rpx-daemon.service did not leave the unit active");
        }
        let replacement = wait_for_daemon_state(rpx_dir, replacement_pid, startup_timeout)
            .await
            .context("rpx-daemon.service did not publish daemon.state")?;
        validate_replacement_daemon(&state, &replacement, cli_version, cli_build_id)?;
        return Ok((replacement, true));
    }
    let status = crate::systemd_status::ensure_user_daemon().map_err(anyhow::Error::msg)?;
    let pid = status.main_pid.context("rpx-daemon.service did not leave an active main PID")?;
    if status.active_state.as_deref() != Some("active") {
        bail!("starting rpx-daemon.service did not leave the unit active");
    }
    let state = wait_for_daemon_state(rpx_dir, pid, startup_timeout)
        .await
        .context("rpx-daemon.service did not publish daemon.state")?;
    Ok((state, true))
}

/// Ensure a background daemon is running, spawning the current executable in
/// foreground mode if needed. Returns the daemon state and whether it was
/// freshly spawned.
///
/// # Errors
///
/// Returns an error when the daemon fails to start or does not become ready.
#[allow(clippy::too_many_lines)]
pub(crate) async fn ensure_daemon_running(
    rpx_dir: &Path,
    registry_dir: &Path,
    extra_args: &[String],
    startup_timeout: Duration,
) -> Result<(DaemonState, bool)> {
    let cli_version = env!("CARGO_PKG_VERSION");
    let cli_build_id = local_build_id(cli_version);
    let mut previous: Option<DaemonState> = None;
    if let Some(pid) = read_daemon_pid(rpx_dir)
        && is_pid_alive(pid)
    {
        let Some(state) =
            crate::control::read_daemon_state(rpx_dir).filter(|state| state.pid == pid)
        else {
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
        };
        if daemon_reusable(&state, cli_version, cli_build_id) {
            return Ok((state, false));
        }
        // Everything below can interrupt work: only replace an idle daemon
        // whose runtime status we could actually read (TS `maybeUpgradeIdleDaemon`).
        if !daemon_is_idle(rpx_dir, &state).await {
            return Ok((state, false));
        }
        stop_daemon(rpx_dir, 10_000, true).await?;
        previous = Some(state);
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
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt as _;
        // Detach the background daemon from the spawning terminal's foreground
        // process group so Ctrl+C / terminal close cannot tear it down.
        command.process_group(0);
    }
    for arg in extra_args {
        command.arg(arg);
    }
    let mut child = command.spawn().context("spawn rpx daemon")?;
    let pid = child.id();
    let deadline = tokio::time::Instant::now() + startup_timeout;
    loop {
        if let Some(state) = wait_for_daemon_state(rpx_dir, pid, Duration::from_millis(100)).await {
            if let Some(previous) = &previous {
                validate_replacement_daemon(previous, &state, cli_version, cli_build_id)?;
            }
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

fn daemon_reusable(state: &DaemonState, cli_version: &str, cli_build_id: Option<&str>) -> bool {
    let disposition = compare_daemon_version(state.version.as_deref(), cli_version);
    let local_build_changed = disposition == DaemonVersionDisposition::Current
        && cli_build_id.is_some()
        && state.build_id.as_deref() != cli_build_id;
    !local_build_changed
        && matches!(
            disposition,
            DaemonVersionDisposition::Current | DaemonVersionDisposition::Newer
        )
}

fn validate_replacement_daemon(
    previous: &DaemonState,
    replacement: &DaemonState,
    cli_version: &str,
    cli_build_id: Option<&str>,
) -> Result<()> {
    if replacement.pid == previous.pid || replacement.instance_id == previous.instance_id {
        bail!("daemon upgrade failed: replacement daemon identity did not change");
    }
    let disposition = compare_daemon_version(replacement.version.as_deref(), cli_version);
    if matches!(
        disposition,
        DaemonVersionDisposition::Legacy
            | DaemonVersionDisposition::Outdated
            | DaemonVersionDisposition::InvalidCli
    ) {
        bail!(
            "daemon upgrade failed: replacement version {} is older than CLI {cli_version}",
            replacement.version.as_deref().unwrap_or("legacy")
        );
    }
    if let Some(build_id) = cli_build_id
        && replacement.build_id.as_deref() != Some(build_id)
    {
        bail!(
            "daemon upgrade failed: replacement build ID {} does not match CLI build ID {build_id}",
            replacement.build_id.as_deref().unwrap_or("release")
        );
    }
    Ok(())
}

/// Probe runtime status before interrupting an outdated daemon. Returns `false`
/// when the daemon is busy or status is unavailable, matching
/// `maybeUpgradeIdleDaemon`'s skip rules.
async fn daemon_is_idle(rpx_dir: &Path, state: &DaemonState) -> bool {
    match request_daemon_status(rpx_dir, state).await {
        Ok(status) => !status_has_busy_services(&status),
        Err(error) => {
            crate::daemon_error!("[rpx daemon] upgrade skipped: status unavailable: {error}");
            false
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum DaemonVersionDisposition {
    Current,
    Newer,
    Legacy,
    Outdated,
    InvalidCli,
}

fn compare_daemon_version(
    daemon_version: Option<&str>,
    cli_version: &str,
) -> DaemonVersionDisposition {
    let Ok(cli) = semver::Version::parse(cli_version) else {
        return DaemonVersionDisposition::InvalidCli;
    };
    let Some(raw) = daemon_version else {
        return DaemonVersionDisposition::Legacy;
    };
    let Ok(daemon) = semver::Version::parse(raw) else {
        return DaemonVersionDisposition::Legacy;
    };
    match daemon.cmp(&cli) {
        std::cmp::Ordering::Equal => DaemonVersionDisposition::Current,
        std::cmp::Ordering::Less => DaemonVersionDisposition::Outdated,
        std::cmp::Ordering::Greater => DaemonVersionDisposition::Newer,
    }
}

/// Local dev builds carry `+local.<12 hex>` in the version; release builds do not.
fn local_build_id(version: &str) -> Option<&str> {
    let (_, build) = version.split_once("+local.")?;
    (build.len() == 12 && build.bytes().all(|byte| byte.is_ascii_hexdigit())).then_some(build)
}

fn status_has_busy_services(status: &Value) -> bool {
    let busy = |state: Option<&str>| matches!(state, Some("running" | "starting"));
    let sites_busy = status.get("sites").and_then(Value::as_array).is_some_and(|sites| {
        sites.iter().any(|site| busy(site.get("state").and_then(Value::as_str)))
    });
    let services_busy = status.get("services").and_then(Value::as_array).is_some_and(|services| {
        services.iter().any(|service| {
            service.get("kind").and_then(Value::as_str) == Some("managed")
                && busy(service.get("state").and_then(Value::as_str))
        })
    });
    sites_busy || services_busy
}

async fn request_daemon_status(rpx_dir: &Path, state: &DaemonState) -> Result<Value> {
    let request = ControlRequest {
        version: 2,
        request_id: crate::control::new_request_id(),
        daemon_instance_id: state.instance_id.clone(),
        action: ControlAction::Status,
        target: None,
        uid: None,
        generation: None,
        definition: None,
        created_at: now_iso(),
    };
    crate::control::write_control_request(rpx_dir, &request)?;
    let result =
        crate::control::wait_control_result(rpx_dir, &request, Duration::from_secs(3)).await;
    crate::control::cleanup_control_files(rpx_dir, &request.request_id);
    let result = result?;
    if result.outcome != ControlOutcome::Applied {
        bail!("daemon rejected status request");
    }
    result.status.context("daemon status response had no status body")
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
        .stdout(Stdio::null())
        .stderr(Stdio::null())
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
            // The daemon removes these on its way out, but the process can be
            // reaped a moment before the file unlinks complete. Once the pid is
            // gone the files are stale, so make `daemon:stop` return only after
            // the observable state is clean.
            let _ = std::fs::remove_file(rpx_dir.join("daemon.pid"));
            let _ = std::fs::remove_file(daemon_state_path(rpx_dir));
            let _ = std::fs::remove_file(dashboard_path(rpx_dir));
            return Ok(StopResult { stopped: true, pid: Some(pid), forced: false });
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    let mut forced = false;
    if force_after_timeout {
        let _ = std::process::Command::new("kill")
            .arg("-KILL")
            .arg(pid.to_string())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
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
    local_address: Option<String>,
    task: tokio::task::JoinHandle<()>,
    alias_task: Option<tokio::task::JoinHandle<()>>,
}

impl ActiveListener {
    fn abort(self) {
        self.task.abort();
        if let Some(task) = self.alias_task {
            task.abort();
        }
    }
}

#[allow(dead_code)]
struct DaemonInner {
    runtime: Arc<Runtime>,
    ctx: Arc<ProxyContext>,
    options: DaemonOptions,
    machine_daemon: rpx_core::machine_config::DaemonMachineConfig,
    dashboard: DashboardConfig,
    instance_id: String,
    started_at: Instant,
    shared_ports: Vec<u16>,
    /// Wire-compatible `Some(port) / Some(null) / null` shared gateway state.
    #[allow(clippy::option_option)]
    shared_gateway_port: Option<Option<u16>>,
    listeners: StdMutex<HashMap<String, ActiveListener>>,
    /// Insertion order of `listeners`.
    ///
    /// The baseline publishes dedicated listeners in the order their handles
    /// entered the registry Map, so a `HashMap` iteration order would make
    /// `/status.json` change between runs of the same binary.
    listener_order: StdMutex<Vec<String>>,
    reconcile_lock: tokio::sync::Mutex<()>,
    listener_errors: StdMutex<HashMap<String, String>>,
    stop: watch::Sender<bool>,
    active_listeners_json: StdMutex<Vec<Value>>,
    /// macOS development DNS responder shared by the registry sync loop.
    #[cfg(target_os = "macos")]
    dns: tokio::sync::Mutex<Option<crate::dns::DnsServer>>,
}

/// Run the daemon until SIGINT/SIGTERM.
///
/// # Errors
///
/// Returns an error when setup/binding fails fatally.
#[allow(clippy::too_many_lines, clippy::similar_names)]
pub(crate) async fn run_daemon(options: DaemonOptions) -> Result<()> {
    crate::http_util::validate_max_body_size()?;
    if options.worker {
        return run_cluster_worker(options).await;
    }
    let (rpx_dir, registry_dir) = resolve_dirs(&options);
    std::fs::create_dir_all(&rpx_dir)?;
    std::fs::create_dir_all(&registry_dir)?;
    let machine = match FsConfigSource.load_machine_config(&rpx_dir) {
        Ok(config) => config,
        Err(error) => bail!("{error}"),
    };
    let pid = acquire_daemon_pid_file(&rpx_dir)?;
    let mut pid_guard =
        DaemonPidGuard { path: rpx_dir.join("daemon.pid"), owner_pid: pid, released: false };
    let daemon_cfg = machine.daemon.clone();
    let dashboard_cfg = if std::env::var("RPX_DISABLE_DASHBOARD").as_deref() == Ok("1") {
        DashboardConfig::Disabled
    } else {
        machine.dashboard.clone()
    };
    let shared_http_port = options.http_port.unwrap_or(daemon_cfg.http_port);
    let shared_https_port = options.https_port.unwrap_or(daemon_cfg.https_port);
    let hostname = options.hostname.clone().unwrap_or_else(|| "0.0.0.0".to_owned());
    let listen_port_start = options
        .listen_port_start
        .or(daemon_cfg.listen_port_start)
        .unwrap_or(crate::runtime::DEFAULT_PORT_SCAN_START);
    let on_demand = !options.no_on_demand;
    let workers = options.workers.unwrap_or(1);
    if workers == 0 {
        bail!("invalid workers: 0");
    }
    let cluster = workers > 1;
    if cluster && shared_https_port == 0 {
        bail!(
            "rpx daemon: https: false is not supported with workers > 1 (the cluster shares the HTTPS port only); run a single process"
        );
    }
    if cluster && on_demand {
        bail!("rpx daemon: on-demand process management requires workers=1");
    }

    let ssl_dir = crate::tls::ssl_dir();
    let runtime = Runtime::new(
        rpx_dir.clone(),
        registry_dir.clone(),
        ssl_dir.clone(),
        hostname.clone(),
        shared_http_port,
        shared_https_port,
        listen_port_start,
        daemon_cfg.startup_timeout_ms,
        options.verbose,
        on_demand,
    )?;
    crate::runtime::install_console_sink(Arc::clone(&runtime.log));
    let ctx = Arc::new(ProxyContext::new(
        Arc::clone(&runtime),
        ssl_dir.clone(),
        Arc::new(crate::http_util::DefaultUpstreamConnector),
    ));
    // The daemon instance id is a UUID in the baseline; keep the same shape so
    // state files, controls and the console agree on its format.
    let instance_id = uuid_from_hex(&rpx_core::registry::generate_service_uid());
    let (stop_tx, mut stop_rx) = watch::channel(false);

    // Shared gateway listeners.
    let mut shared_ports = Vec::new();
    let mut shared_gateway_port: Option<Option<u16>> = Some(None);
    if shared_https_port > 0 && !cluster {
        let reuse = crate::net::should_reuse_port();
        match crate::net::bind_tcp(&hostname, shared_https_port, reuse) {
            Ok(listener) => {
                let resolver = Arc::new(DynamicSniResolver::new_with_certs_dir(
                    runtime.ca.clone(),
                    options.certs_dir.as_deref(),
                ));
                match server_config_with_resolver(resolver) {
                    Ok(config) => {
                        let ctx_clone = Arc::clone(&ctx);
                        tokio::spawn(async move {
                            let _ = serve_https_with_config(listener, ctx_clone, RouteMode::SharedHost, config).await;
                        });
                        shared_ports.push(shared_https_port);
                        shared_gateway_port = Some(Some(shared_https_port));
                        runtime.log(format!("shared HTTPS gateway listening on {hostname}:{shared_https_port}"));
                    }
                    Err(error) => crate::daemon_error!("warning: failed TLS setup for shared HTTPS: {error}"),
                }
            }
            Err(error) => runtime.log(format!(
                "warning: could not bind shared HTTPS on :{shared_https_port} ({error}); dedicated listeners are unaffected"
            )),
        }
    }
    if cluster {
        shared_ports.push(shared_https_port);
        shared_gateway_port = Some(Some(shared_https_port));
        runtime.log(format!(
            "shared HTTPS gateway :{shared_https_port} served by {workers} worker processes"
        ));
    }
    if shared_http_port > 0 {
        let reuse = crate::net::should_reuse_port();
        let mode = RouteMode::RedirectHttps;
        match crate::net::bind_tcp(&hostname, shared_http_port, reuse) {
            Ok(listener) => {
                let ctx_clone = Arc::clone(&ctx);
                tokio::spawn(async move {
                    let _ = serve_http(listener, ctx_clone, mode).await;
                });
                shared_ports.push(shared_http_port);
                runtime.log(format!("shared HTTP gateway listening on {hostname}:{shared_http_port}"));
            }
            Err(error) => runtime.log(format!(
                "warning: could not bind shared HTTP on :{shared_http_port} ({error}); dedicated listeners are unaffected"
            )),
        }
    }

    let inner = Arc::new(DaemonInner {
        runtime: Arc::clone(&runtime),
        ctx: Arc::clone(&ctx),
        options: options.clone(),
        machine_daemon: daemon_cfg.clone(),
        dashboard: dashboard_cfg,
        instance_id: instance_id.clone(),
        started_at: Instant::now(),
        shared_ports: shared_ports.clone(),
        shared_gateway_port,
        listeners: StdMutex::new(HashMap::new()),
        listener_order: StdMutex::new(Vec::new()),
        reconcile_lock: tokio::sync::Mutex::new(()),
        listener_errors: StdMutex::new(HashMap::new()),
        stop: stop_tx.clone(),
        active_listeners_json: StdMutex::new(Vec::new()),
        #[cfg(target_os = "macos")]
        dns: tokio::sync::Mutex::new(None),
    });
    #[cfg(target_os = "macos")]
    start_dns_supervisor(Arc::clone(&inner));

    // Dashboard management listener(s): `auto` binds the machine's LAN
    // address with HTTPS and adds a plain-HTTP loopback alias on the same
    // port; wildcard fallback or an explicit wildcard stays HTTPS-only.
    let mut dashboard_tasks: Vec<tokio::task::JoinHandle<()>> = Vec::new();
    let mut dashboard_urls: Vec<String> = Vec::new();
    if let DashboardConfig::Enabled(dashboard_options) = &inner.dashboard
        && let ManagementSetting::Enabled(management) = &dashboard_options.management
        && management.enabled
    {
        match start_management_listener(&inner, management, dashboard_options.site_path.clone())
            .await
        {
            Ok(started) => {
                dashboard_urls.clone_from(&started.urls);
                dashboard_tasks = started.tasks;
                let publication = DashboardPublication {
                    version: 1,
                    updated_at: now_iso(),
                    daemon_instance_id: instance_id.clone(),
                    site_path: dashboard_options.site_path.clone(),
                    project_views: runtime.on_demand.then(|| {
                        json!({ "schemaVersion": 2, "path": crate::project_view::PROJECT_VIEW_PATH })
                    }),
                    project_open: runtime.on_demand.then(|| {
                        json!({ "schemaVersion": 1, "path": crate::project_open::PROJECT_OPEN_PATH })
                    }),
                    management: PublishedManagement {
                        protocol: started.protocol,
                        host: started.host,
                        port: started.port,
                        urls: started.urls,
                    },
                    ca: PublishedCa { url: "/ca.crt".to_owned() },
                };
                write_json_atomic(&dashboard_path(&rpx_dir), &publication)?;
                runtime.log(format!(
                    "dashboard console listening on :{} ({})",
                    started.port,
                    dashboard_urls.join(", ")
                ));
            }
            Err(error) => runtime.log(format!(
                "warning: could not bind dashboard management port :{} ({error})",
                management.port
            )),
        }
    }

    // state, ephemeral claims, cluster SNI compatibility files. The pid file
    // was already acquired atomically above; `pid_guard` cleans it on failure.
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

    let gateway_available = !shared_ports.is_empty();

    runtime.log(format!("rpx daemon started pid={pid} instance={instance_id}"));
    if on_demand {
        // Definitions that were written while no daemon was running carry no
        // sleep timestamp yet; stamp them before the first reconcile so the
        // console and the idle reaper see the same "sleeping since" the
        // baseline would publish (TS `daemon.ts:798`).
        runtime.stamp_sleeping_since_for_managed(&now_iso());
    }
    reconcile_hosts(&runtime, true, gateway_available);
    let worker_supervisor = if cluster {
        Some(tokio::spawn(supervise_cluster_workers(
            options.clone(),
            rpx_dir.clone(),
            registry_dir.clone(),
            hostname.clone(),
            shared_https_port,
            workers,
            stop_rx.clone(),
        )))
    } else {
        None
    };

    let mut control_tick = tokio::time::interval(Duration::from_millis(50));
    let mut reconcile_tick = tokio::time::interval(Duration::from_millis(250));
    let mut idle_tick = tokio::time::interval(Duration::from_secs(1));
    control_tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    reconcile_tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);

    let mut shutdown_signal = Box::pin(wait_for_shutdown_signal());
    loop {
        tokio::select! {
            _ = control_tick.tick() => {
                process_control_requests(&inner).await;
            }
            _ = reconcile_tick.tick() => {
                reconcile_listeners(&inner).await;
                reconcile_hosts(&inner.runtime, false, !inner.shared_ports.is_empty());
            }
            _ = idle_tick.tick() => {
                inner.runtime.reap_idle_services().await;
                inner.runtime.spawn_upstream_health_probes();
                #[cfg(target_os = "macos")]
                inner.runtime.sync_development_dns().await;
            }
            () = &mut shutdown_signal => {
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
    #[cfg(target_os = "macos")]
    crate::dns::teardown(&inner.runtime.rpx_dir, inner.runtime.verbose);
    if let Some(handle) = worker_supervisor {
        let _ = handle.await;
    }
    inner.runtime.log("shutting down rpx daemon");
    // Stop dedicated listeners.
    {
        let mut listeners = inner.listeners.lock().unwrap_or_else(PoisonError::into_inner);
        for (_, listener) in listeners.drain() {
            listener.abort();
        }
        inner.listener_order.lock().unwrap_or_else(PoisonError::into_inner).clear();
    }
    for task in dashboard_tasks {
        task.abort();
    }
    inner.runtime.stop_all().await;
    // Remove ephemeral records owned by this daemon.
    if let Ok(records) = inner.runtime.records() {
        for record in records.iter() {
            if record.persistence == Persistence::Ephemeral {
                let _ = inner.runtime.remove_record(&record.uid);
            }
        }
    }
    reconcile_hosts(&inner.runtime, false, !inner.shared_ports.is_empty());
    let _ = std::fs::remove_file(rpx_dir.join("daemon.pid"));
    pid_guard.release();
    let _ = std::fs::remove_file(daemon_state_path(&rpx_dir));
    let _ = std::fs::remove_file(dashboard_path(&rpx_dir));
    let _ = std::fs::remove_file(ephemeral_claims_path(&rpx_dir));
    if let Some(path) = inner.ctx.ssl_dir.parent() {
        let _ = path;
    }
    Ok(())
}

fn cluster_worker_command(
    options: &DaemonOptions,
    rpx_dir: &Path,
    registry_dir: &Path,
    hostname: &str,
    https_port: u16,
) -> TokioCommand {
    let executable = std::env::current_exe().unwrap_or_else(|_| PathBuf::from("rpx"));
    let mut command = TokioCommand::new(executable);
    command
        .arg("daemon:start")
        .arg("--foreground")
        .arg("--worker")
        .arg("--rpx-dir")
        .arg(rpx_dir)
        .arg("--registry-dir")
        .arg(registry_dir)
        .arg("--https-port")
        .arg(https_port.to_string())
        .arg("--hostname")
        .arg(hostname)
        .arg("--no-on-demand");
    if let Some(certs_dir) = &options.certs_dir {
        command.arg("--certs-dir").arg(certs_dir);
    }
    if options.verbose {
        command.arg("--verbose");
    }
    command
        .stdin(Stdio::null())
        .stdout(Stdio::inherit())
        .stderr(Stdio::inherit())
        .kill_on_drop(true);
    command
}

fn spawn_cluster_worker(
    options: &DaemonOptions,
    rpx_dir: &Path,
    registry_dir: &Path,
    hostname: &str,
    https_port: u16,
) -> Option<tokio::process::Child> {
    match cluster_worker_command(options, rpx_dir, registry_dir, hostname, https_port).spawn() {
        Ok(child) => Some(child),
        Err(error) => {
            crate::daemon_error!("[rpx daemon] failed to spawn HTTPS worker: {error}");
            None
        }
    }
}

async fn supervise_cluster_workers(
    options: DaemonOptions,
    rpx_dir: PathBuf,
    registry_dir: PathBuf,
    hostname: String,
    https_port: u16,
    workers: usize,
    mut stop: watch::Receiver<bool>,
) {
    let mut children: Vec<tokio::process::Child> = Vec::new();
    for _ in 0..workers {
        if let Some(child) =
            spawn_cluster_worker(&options, &rpx_dir, &registry_dir, &hostname, https_port)
        {
            children.push(child);
        }
    }
    let mut ticker = tokio::time::interval(Duration::from_secs(1));
    ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    loop {
        tokio::select! {
            changed = stop.changed() => {
                if changed.is_err() || *stop.borrow() {
                    break;
                }
            }
            _ = ticker.tick() => {
                let mut index = 0;
                while index < children.len() {
                    match children[index].try_wait() {
                        Ok(Some(status)) => {
                            crate::daemon_error!("[rpx daemon] HTTPS worker exited ({status}); respawning");
                            children.remove(index);
                        }
                        Ok(None) => index += 1,
                        Err(_) => {
                            children.remove(index);
                        }
                    }
                }
                while children.len() < workers {
                    match spawn_cluster_worker(&options, &rpx_dir, &registry_dir, &hostname, https_port) {
                        Some(child) => children.push(child),
                        None => break,
                    }
                }
            }
        }
    }
    for child in &mut children {
        let _ = child.kill().await;
    }
}

/// Keep the local development DNS responder and `/etc/resolver` state in sync
/// with `to` domains in the registry (baseline `syncDevelopmentDnsFromRegistry`).
#[cfg(target_os = "macos")]
fn start_dns_supervisor(inner: Arc<DaemonInner>) {
    let stop = inner.stop.subscribe();
    tokio::spawn(async move {
        let mut stop = stop;
        let mut last: Option<Vec<String>> = None;
        loop {
            let domains = if matches!(inner.shared_gateway_port, Some(Some(_))) {
                let records = inner.runtime.records().unwrap_or_default();
                let hosts: Vec<String> =
                    records.iter().filter_map(|record| record.to.clone()).collect();
                crate::dns::managed_domains(&hosts)
            } else {
                Vec::new()
            };
            if last.as_ref() != Some(&domains) && sync_dns_domains(&inner, &domains).await {
                last = Some(domains);
            }
            tokio::select! {
                () = tokio::time::sleep(Duration::from_secs(2)) => {}
                _ = stop.changed() => break,
            }
            if *stop.borrow() {
                break;
            }
        }
    });
}

#[cfg(target_os = "macos")]
async fn sync_dns_domains(inner: &Arc<DaemonInner>, domains: &[String]) -> bool {
    let verbose = inner.runtime.verbose;
    let mut guard = inner.dns.lock().await;
    if domains.is_empty() {
        *guard = None;
        crate::dns::teardown(&inner.runtime.rpx_dir, verbose);
        return true;
    }
    if let Some(server) = guard.as_ref() {
        server.set_domains(domains).await;
    } else {
        match crate::dns::DnsServer::start(domains.to_vec(), crate::dns::default_port(), verbose)
            .await
        {
            Ok(server) => *guard = Some(server),
            Err(error) => {
                crate::daemon_error!("[rpx dns] cannot start responder: {error}");
                return false;
            }
        }
    }
    let basenames = crate::dns::resolver_basenames(domains);
    if crate::dns::install_resolvers(&basenames, verbose) {
        let _ =
            crate::dns::save_state(&inner.runtime.rpx_dir, domains, &basenames, std::process::id());
    }
    true
}

async fn run_cluster_worker(options: DaemonOptions) -> Result<()> {
    let (rpx_dir, registry_dir) = resolve_dirs(&options);
    std::fs::create_dir_all(&rpx_dir)?;
    std::fs::create_dir_all(&registry_dir)?;
    let machine = match FsConfigSource.load_machine_config(&rpx_dir) {
        Ok(config) => config,
        Err(error) => bail!("{error}"),
    };
    let daemon_cfg = machine.daemon.clone();
    let hostname = options.hostname.clone().unwrap_or_else(|| "0.0.0.0".to_owned());
    let https_port = options.https_port.unwrap_or(daemon_cfg.https_port);
    if https_port == 0 {
        bail!("cluster worker requires a shared HTTPS port");
    }
    let listen_port_start = options
        .listen_port_start
        .or(daemon_cfg.listen_port_start)
        .unwrap_or(crate::runtime::DEFAULT_PORT_SCAN_START);
    let ssl_dir = crate::tls::ssl_dir();
    let runtime = Runtime::new(
        rpx_dir.clone(),
        registry_dir.clone(),
        ssl_dir.clone(),
        hostname.clone(),
        options.http_port.unwrap_or(daemon_cfg.http_port),
        https_port,
        listen_port_start,
        daemon_cfg.startup_timeout_ms,
        options.verbose,
        false,
    )?;
    crate::runtime::install_console_sink(Arc::clone(&runtime.log));
    let ctx = Arc::new(ProxyContext::new(
        Arc::clone(&runtime),
        ssl_dir.clone(),
        Arc::new(crate::http_util::DefaultUpstreamConnector),
    ));
    let listener = crate::net::bind_tcp(&hostname, https_port, true)?;
    let resolver = Arc::new(DynamicSniResolver::new_with_certs_dir(
        runtime.ca.clone(),
        options.certs_dir.as_deref(),
    ));
    let config = server_config_with_resolver(resolver)?;
    runtime.log(format!("worker pid={} serving shared HTTPS :{https_port}", std::process::id()));
    tokio::select! {
        result = serve_https_with_config(listener, ctx, RouteMode::SharedHost, config) => {
            result?;
        }
        () = wait_for_shutdown_signal() => {}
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

fn management_url_host(host: &str) -> String {
    let bare = host.trim().trim_start_matches('[').trim_end_matches(']');
    if bare == "127.0.0.1" || bare == "::1" || bare.eq_ignore_ascii_case("localhost") {
        "localhost".to_owned()
    } else if bare.contains(':') {
        format!("[{bare}]")
    } else {
        bare.to_owned()
    }
}

/// Resolve the management bind target.
///
/// Returns `(bind_host, display_host, tls)`. The `bind_host` is what the
/// socket actually binds; `display_host` is the spelling published in
/// `dashboard.json` and URLs (an explicit `localhost` stays `localhost` even
/// though the socket binds `127.0.0.1`). Mirrors TS `resolveManagementBind`.
fn resolve_management_bind(host: &str) -> (String, String, bool) {
    let requested = host.trim().to_ascii_lowercase();
    if requested == "auto" {
        let listen_host = crate::net::select_lan_ipv4().unwrap_or_else(|| "0.0.0.0".to_owned());
        return (listen_host.clone(), listen_host, true);
    }
    if crate::net::is_loopback_bind(&requested) {
        let bind_host = if requested.eq_ignore_ascii_case("localhost") {
            "127.0.0.1".to_owned()
        } else {
            requested.trim_start_matches('[').trim_end_matches(']').to_owned()
        };
        return (bind_host, requested, false);
    }
    if crate::net::is_wildcard_bind(&requested) {
        return ("0.0.0.0".to_owned(), "0.0.0.0".to_owned(), true);
    }
    let bind_host = requested.trim_start_matches('[').trim_end_matches(']').to_owned();
    (bind_host.clone(), bind_host, true)
}

/// Format a 32-hex id as a UUID (`8-4-4-4-12`), the baseline's instance id shape.
fn uuid_from_hex(hex: &str) -> String {
    if hex.len() != 32 || !hex.chars().all(|ch| ch.is_ascii_hexdigit()) {
        return hex.to_owned();
    }
    format!("{}-{}-{}-{}-{}", &hex[0..8], &hex[8..12], &hex[12..16], &hex[16..20], &hex[20..32])
}

fn management_urls_for(
    listen_host: &str,
    display_host: &str,
    port: u16,
    tls: bool,
    loopback_alias_bound: bool,
    local_ips: &[String],
) -> Vec<String> {
    let mut urls: Vec<String> = Vec::new();
    let mut push = |url: String| {
        if !urls.contains(&url) {
            urls.push(url);
        }
    };
    let scheme = if tls { "https" } else { "http" };
    if crate::net::is_wildcard_bind(listen_host) {
        let preferred = crate::net::select_lan_ipv4().or_else(|| local_ips.first().cloned());
        if let Some(ip) = preferred {
            push(format!("{scheme}://{}:{port}", management_url_host(&ip)));
        }
        for ip in local_ips {
            push(format!("{scheme}://{}:{port}", management_url_host(ip)));
        }
        push(format!("{scheme}://127.0.0.1:{port}"));
    } else if crate::net::is_loopback_bind(listen_host) {
        push(format!("http://{}:{port}", management_url_host(display_host)));
    } else {
        push(format!("{scheme}://{}:{port}", management_url_host(display_host)));
        if loopback_alias_bound {
            push(format!("http://localhost:{port}"));
        }
    }
    // `allowHosts` are guard-only extra names: per TS `startManagementListener`
    // (dashboard-server.ts:590-596) they are never published into the URL list.
    urls
}

#[allow(dead_code)]
fn management_urls(host: &str, port: u16) -> Vec<String> {
    let (listen_host, display_host, tls) = resolve_management_bind(host);
    management_urls_for(&listen_host, &display_host, port, tls, false, &[])
}

struct DashboardState {
    daemon: Arc<DaemonInner>,
    runtime: Arc<Runtime>,
    site_path: String,
    /// The resolved bind host for this management listener; added to the
    /// permitted Host set alongside `allow_hosts` (TS `extraHosts`).
    listen_host: String,
    allow_hosts: Vec<String>,
    /// Published management URLs, mirrored for the `/trust` page.
    management_urls: StdMutex<Vec<String>>,
    /// `/config` project models (definitions + ephemeral bindings).
    project_models: Arc<crate::project_view::ModelCache>,
}

struct ManagementStarted {
    tasks: Vec<tokio::task::JoinHandle<()>>,
    urls: Vec<String>,
    host: String,
    port: u16,
    protocol: String,
}

/// Start the dashboard/management listener.
///
/// Scope note: the TS baseline also serves `/.well-known/acme-challenge/<token>`
/// from the configured ACME webroot and redirects :80 traffic to :443 on the
/// shared gateway listener. That routing lives in the proxy/gateway layer
/// (`proxy.rs`/`gateway.rs`), not this management listener; it is intentionally
/// not wired here and is tracked alongside the proxy refactor.
#[allow(clippy::too_many_lines)]
async fn start_management_listener(
    inner: &Arc<DaemonInner>,
    management: &ManagementConfig,
    site_path: String,
) -> Result<ManagementStarted> {
    let runtime = &inner.runtime;
    let requested_host = management.host.trim().to_owned();
    let (listen_host, display_host, tls) = resolve_management_bind(&requested_host);
    let wildcard_bind = crate::net::is_wildcard_bind(&listen_host);
    let loopback_alias = tls && !wildcard_bind;

    let mut bound: Option<(TcpListener, u16)> = None;
    let mut last_error = None;
    for attempt in 0..100u32 {
        let port_u32 = u32::from(management.port) + attempt;
        let Ok(port) = u16::try_from(port_u32) else {
            break;
        };
        match TcpListener::bind((listen_host.as_str(), port)).await {
            Ok(listener) => {
                bound = Some((listener, port));
                break;
            }
            Err(error) if error.kind() == std::io::ErrorKind::AddrInUse => {
                last_error = Some(error);
            }
            Err(error) => {
                return Err(error)
                    .with_context(|| format!("bind dashboard management on {listen_host}:{port}"));
            }
        }
    }
    let Some((listener, port)) = bound else {
        bail!(
            "no free dashboard management port starting at {} ({})",
            management.port,
            last_error.map(|error| error.to_string()).unwrap_or_default()
        );
    };
    if port != management.port {
        runtime.log(format!(
            "dashboard management port {} was unavailable; using {port}",
            management.port
        ));
    }

    let local_ips = crate::net::local_machine_ips();
    let allow_hosts = management.allow_hosts.clone().unwrap_or_default();
    let state = Arc::new(DashboardState {
        daemon: Arc::clone(inner),
        runtime: Arc::clone(runtime),
        site_path,
        listen_host: listen_host.clone(),
        allow_hosts: allow_hosts.clone(),
        management_urls: StdMutex::new(Vec::new()),
        project_models: Arc::new(crate::project_view::ModelCache::default()),
    });

    let acceptor = if tls {
        let mut hosts = vec![
            "localhost".to_owned(),
            "rpx-dashboard.localhost".to_owned(),
            "127.0.0.1".to_owned(),
            "::1".to_owned(),
        ];
        if wildcard_bind {
            hosts.extend(local_ips.iter().cloned());
        } else {
            hosts.push(listen_host.clone());
        }
        hosts.extend(allow_hosts.iter().cloned());
        let mut unique_hosts = Vec::with_capacity(hosts.len());
        for host in hosts {
            if !unique_hosts.iter().any(|existing: &String| existing.eq_ignore_ascii_case(&host)) {
                unique_hosts.push(host);
            }
        }
        let pair = runtime.ca.issue_leaf(&unique_hosts).context("issue dashboard certificate")?;
        let resolver = SingleCertResolver::new(&pair.cert, &pair.key)?;
        let config = server_config_with_resolver(Arc::new(resolver))?;
        Some(tokio_rustls::TlsAcceptor::from(config))
    } else {
        None
    };

    let mut tasks = Vec::new();
    if let Some(acceptor) = acceptor {
        let state_clone = Arc::clone(&state);
        tasks.push(tokio::spawn(async move {
            serve_dashboard_tls(listener, state_clone, acceptor).await;
        }));
    } else {
        let state_clone = Arc::clone(&state);
        tasks.push(tokio::spawn(async move {
            serve_dashboard_http(listener, state_clone).await;
        }));
    }

    let mut loopback_alias_bound = false;
    if loopback_alias {
        match TcpListener::bind(("127.0.0.1", port)).await {
            Ok(alias) => {
                loopback_alias_bound = true;
                let state_clone = Arc::clone(&state);
                tasks.push(tokio::spawn(async move {
                    serve_dashboard_http(alias, state_clone).await;
                }));
            }
            // TS `startManagementListener` only tolerates EADDRINUSE /
            // EADDRNOTAVAIL for the loopback alias; any other bind error aborts
            // the whole listener (primary socket stopped, error surfaced).
            Err(error) if alias_error_tolerable(&error) => {
                runtime.log(format!(
                    "warning: dashboard loopback HTTP alias on :{port} unavailable ({error}); HTTPS listener stays active"
                ));
            }
            Err(error) => {
                for task in tasks {
                    task.abort();
                }
                return Err(error)
                    .with_context(|| format!("bind dashboard loopback alias on 127.0.0.1:{port}"));
            }
        }
    }

    let urls = management_urls_for(
        &listen_host,
        &display_host,
        port,
        tls,
        loopback_alias_bound,
        &local_ips,
    );
    (*state.management_urls.lock().unwrap_or_else(PoisonError::into_inner)).clone_from(&urls);
    // The site panel links Home to the console, so the runtime needs the same
    // URLs the trust page renders.
    runtime.set_management_urls(urls.clone());
    Ok(ManagementStarted {
        tasks,
        urls,
        host: display_host,
        port,
        protocol: if tls { "https" } else { "http" }.to_owned(),
    })
}

/// Name of the atomic takeover marker created inside a stale cross-process lock.
const HOSTS_TAKEOVER_DIR_NAME: &str = ".takeover";

/// Cross-process advisory lock guarding the shared `/etc/hosts` rewrite.
struct HostsFileLock {
    dir: PathBuf,
    owner_pid: u32,
}

/// Acquire the hosts rewrite lock, taking over a stale owner after checking
/// its pid. The lock directory lives in the system temp dir.
fn acquire_hosts_lock(timeout: Duration) -> Result<HostsFileLock> {
    let lock_dir = std::env::temp_dir().join("rpx-hosts.lock");
    let owner_path = lock_dir.join("owner.pid");
    let takeover_path = lock_dir.join(HOSTS_TAKEOVER_DIR_NAME);
    let deadline = Instant::now() + timeout;
    loop {
        match std::fs::create_dir(&lock_dir) {
            Ok(()) => {
                let pid = std::process::id();
                let mut file =
                    std::fs::File::create(&owner_path).context("create hosts lock owner file")?;
                file.write_all(format!("{pid}\n").as_bytes())
                    .context("write hosts lock owner pid")?;
                return Ok(HostsFileLock { dir: lock_dir, owner_pid: pid });
            }
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
                let owner = std::fs::read_to_string(&owner_path)
                    .ok()
                    .and_then(|raw| raw.trim().parse::<u32>().ok());
                let stale = owner.is_none_or(|pid| !is_pid_alive(pid));
                if stale {
                    match std::fs::create_dir(&takeover_path) {
                        Ok(()) => {
                            let still_stale = std::fs::read_to_string(&owner_path)
                                .ok()
                                .and_then(|raw| raw.trim().parse::<u32>().ok())
                                .is_none_or(|pid| !is_pid_alive(pid));
                            if still_stale {
                                let _ = std::fs::remove_dir_all(&lock_dir);
                            } else {
                                let _ = std::fs::remove_dir_all(&takeover_path);
                            }
                            continue;
                        }
                        Err(takeover_err)
                            if takeover_err.kind() == std::io::ErrorKind::AlreadyExists =>
                        {
                            std::thread::sleep(Duration::from_millis(10));
                            continue;
                        }
                        Err(takeover_err)
                            if takeover_err.kind() == std::io::ErrorKind::NotFound =>
                        {
                            continue;
                        }
                        Err(takeover_err) => {
                            return Err(takeover_err).context("claim hosts lock takeover marker");
                        }
                    }
                }
                if Instant::now() >= deadline {
                    bail!("timed out waiting for hosts lock {}", lock_dir.display());
                }
                std::thread::sleep(Duration::from_millis(25));
            }
            Err(error) => return Err(error).context("acquire hosts lock"),
        }
    }
}

impl Drop for HostsFileLock {
    fn drop(&mut self) {
        let owner_path = self.dir.join("owner.pid");
        let still_owner = std::fs::read_to_string(&owner_path)
            .ok()
            .and_then(|raw| raw.trim().parse::<u32>().ok())
            .is_some_and(|pid| pid == self.owner_pid);
        if still_owner {
            let _ = std::fs::remove_dir_all(&self.dir);
        }
    }
}

/// Write `content` to `path` via a same-directory temporary file followed by an
/// atomic rename, preserving the original file permissions. The original file
/// is never truncated before the new content is in place.
fn atomic_write_hosts(path: &Path, content: &str) -> Result<()> {
    let parent = path.parent().context("hosts file has no parent directory")?;
    let existing_mode = std::fs::metadata(path).ok().map(|metadata| metadata.permissions());
    let tmp = parent.join(format!(".hosts.rpx-tmp-{}", std::process::id()));
    let result: Result<()> = (|| {
        let mut file = std::fs::File::create(&tmp).context("create temporary hosts file")?;
        file.write_all(content.as_bytes()).context("write temporary hosts file")?;
        let _ = file.sync_all();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = existing_mode.as_ref().map_or(0o644, |perms| perms.mode() & 0o777);
            std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(mode))
                .context("set temporary hosts file permissions")?;
        }
        std::fs::rename(&tmp, path).context("rename temporary hosts file into place")?;
        Ok(())
    })();
    if result.is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
    result
}

fn reconcile_hosts(runtime: &Runtime, startup: bool, gateway_available: bool) {
    let Ok(records) = runtime.records() else {
        return;
    };
    let hosts: Vec<String> = records
        .iter()
        .filter_map(|record| record.to.clone())
        .filter(|host| !host.is_empty())
        .collect();
    if !gateway_available {
        if startup && !hosts.is_empty() {
            runtime.log(format!(
                "warning: {} hostname route(s) will not respond because the shared HTTP/HTTPS gateway is disabled; enable daemon.httpPort/httpsPort or use a dedicated listener",
                hosts.len()
            ));
        }
        return;
    }
    let path = Path::new("/etc/hosts");
    let Ok(content) = std::fs::read_to_string(path) else {
        return;
    };
    let pid_alive = |pid: u32| is_pid_alive(pid);
    let desired =
        rpx_core::hosts::apply_rpx_hosts(&content, &hosts, std::process::id(), &pid_alive);
    if desired == content {
        return;
    }
    let _lock = match acquire_hosts_lock(Duration::from_millis(250)) {
        Ok(lock) => lock,
        Err(error) => {
            crate::daemon_error!("warning: could not acquire hosts lock: {error}");
            return;
        }
    };
    // Re-read and recompute under the lock so concurrent edits to `/etc/hosts`
    // are not clobbered by the snapshot taken before locking.
    let Ok(latest) = std::fs::read_to_string(path) else {
        return;
    };
    let desired = rpx_core::hosts::apply_rpx_hosts(&latest, &hosts, std::process::id(), &pid_alive);
    if desired == latest {
        return;
    }
    match atomic_write_hosts(path, &desired) {
        Ok(()) => runtime.log("updated /etc/hosts for rpx host routes"),
        Err(error) => {
            // The reconcile loop retries every 250 ms; do not flood the daemon
            // log when `/etc/hosts` is not writable.
            static LAST_WARNING: StdMutex<Option<(String, Instant)>> = StdMutex::new(None);
            let message = error.to_string();
            let mut last = LAST_WARNING.lock().unwrap_or_else(PoisonError::into_inner);
            let repeat = last.as_ref().is_some_and(|(previous, at)| {
                *previous == message && at.elapsed() < Duration::from_secs(60)
            });
            if !repeat {
                crate::daemon_error!("warning: failed to update /etc/hosts: {message}");
                *last = Some((message, Instant::now()));
            }
        }
    }
}

#[allow(clippy::too_many_lines)]
async fn reconcile_listeners(inner: &Arc<DaemonInner>) {
    let _reconcile = inner.reconcile_lock.lock().await;
    let records = inner.runtime.records().unwrap_or_default();
    let mut desired_keys: HashSet<String> = HashSet::new();
    for record in records.iter() {
        let Some(listen_cfg) = (match &record.listen {
            Some(ListenValue::Listener(listener)) => Some(listener),
            _ => None,
        }) else {
            continue;
        };
        desired_keys.insert(record.uid.clone());
        let protocol = listen_cfg.protocol.clone().unwrap_or(ListenerProtocol::Https);
        if !matches!(protocol, ListenerProtocol::Http | ListenerProtocol::Https) {
            record_listener_error(
                inner,
                &record.uid,
                format!("invalid listener protocol {:?}", protocol.as_str()),
            );
            continue;
        }
        let configured_address = listen_cfg
            .address
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .unwrap_or("127.0.0.1");
        let mut address = None;
        if configured_address == "auto" {
            // Reuse a recorded LAN address only while it is still assigned to
            // this machine; loopback/wildcard resolutions from older builds are
            // stale for `auto`.
            if let Some(stored) = listen_cfg.resolved_address.as_deref()
                && !crate::net::is_loopback_bind(stored)
                && !crate::net::is_wildcard_bind(stored)
                && std::net::TcpListener::bind((stored, 0)).is_ok()
            {
                address = Some(stored.to_owned());
            }
        } else {
            address.clone_from(&listen_cfg.resolved_address);
        }
        let address = if let Some(address) = address.filter(|value| !value.is_empty()) {
            address
        } else if configured_address == "auto" {
            if let Some(address) = crate::net::select_lan_ipv4() {
                address
            } else {
                record_listener_error(
                    inner,
                    &record.uid,
                    "address \"auto\" could not determine a LAN IPv4; specify a listener address"
                        .to_owned(),
                );
                continue;
            }
        } else {
            configured_address.to_owned()
        };
        let is_upstream_port =
            matches!(&listen_cfg.port, Some(Value::String(value)) if value == "upstream");
        let wants_alias = !is_upstream_port
            && !crate::net::is_loopback_bind(&address)
            && !crate::net::is_wildcard_bind(&address);
        let alias_address =
            if wants_alias { if address.contains(':') { "::1" } else { "127.0.0.1" } } else { "" };
        let Some(port) = listen_port_for(inner, record, listen_cfg, &address, wants_alias).await
        else {
            record_listener_error(
                inner,
                &record.uid,
                "unable to allocate dedicated listener port".to_owned(),
            );
            continue;
        };
        let already = {
            let listeners = inner.listeners.lock().unwrap_or_else(PoisonError::into_inner);
            listeners
                .get(&record.uid)
                .filter(|active| {
                    active.protocol == protocol.as_str()
                        && active.address == address
                        && active.port == port
                        && !active.task.is_finished()
                })
                .map(|active| active.local_address.clone())
        };
        if let Some(actual_local) = already {
            // Sync `localAddress` on disk with the alias that actually bound.
            if listen_cfg.local_address != actual_local {
                persist_resolved_listener(inner, record, &address, port, actual_local.as_deref());
            }
            continue;
        }
        // Abort stale listener first.
        {
            let mut listeners = inner.listeners.lock().unwrap_or_else(PoisonError::into_inner);
            if let Some(old) = listeners.remove(&record.uid) {
                inner
                    .listener_order
                    .lock()
                    .unwrap_or_else(PoisonError::into_inner)
                    .retain(|uid| uid != &record.uid);
                old.abort();
            }
        }
        let listener = match TcpListener::bind((address.as_str(), port)).await {
            Ok(listener) => listener,
            Err(error) => {
                record_listener_error(
                    inner,
                    &record.uid,
                    format!("bind {}://{address}:{port}: {error}", protocol.as_str()),
                );
                continue;
            }
        };
        let mut alias_task = None;
        let mut bound_alias = None;
        if wants_alias {
            match TcpListener::bind((alias_address, port)).await {
                Ok(alias_listener) => {
                    let alias_ctx = Arc::clone(&inner.ctx);
                    let alias_mode = RouteMode::Dedicated { uid: record.uid.clone() };
                    alias_task = Some(tokio::spawn(async move {
                        let _ = serve_http(alias_listener, alias_ctx, alias_mode).await;
                    }));
                    bound_alias = Some(alias_address.to_owned());
                }
                Err(error) => {
                    inner.runtime.log(format!(
                        "warning: listener {uid} loopback alias http://localhost:{port} unavailable ({error}); continuing with primary bind only",
                        uid = record.uid
                    ));
                }
            }
        }
        // Persist resolved listener target for disk compatibility and selectors.
        if listen_cfg.resolved_address.as_deref() != Some(address.as_str())
            || listen_cfg.resolved_port != Some(port)
            || listen_cfg.local_address != bound_alias
        {
            persist_resolved_listener(inner, record, &address, port, bound_alias.as_deref());
        }
        let mode = RouteMode::Dedicated { uid: record.uid.clone() };
        let ctx = Arc::clone(&inner.ctx);
        let uid = record.uid.clone();
        let task = if protocol == ListenerProtocol::Http {
            tokio::spawn(async move {
                let _ = serve_http(listener, ctx, mode).await;
            })
        } else {
            let mut hosts = vec![address.clone(), "localhost".to_owned(), "127.0.0.1".to_owned()];
            if alias_address != "127.0.0.1" {
                hosts.push("::1".to_owned());
            }
            if let Some(to) = &record.to {
                hosts.push(to.clone());
            }
            let pair = match inner.runtime.ca.issue_leaf(&hosts) {
                Ok(pair) => pair,
                Err(error) => {
                    if let Some(alias_task) = alias_task {
                        alias_task.abort();
                    }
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
            let mut listeners = inner.listeners.lock().unwrap_or_else(PoisonError::into_inner);
            let replaced = listeners.insert(
                record.uid.clone(),
                ActiveListener {
                    protocol: protocol.as_str().to_owned(),
                    address: address.clone(),
                    port,
                    local_address: bound_alias.clone(),
                    task,
                    alias_task,
                },
            );
            drop(listeners);
            if replaced.is_none() {
                inner
                    .listener_order
                    .lock()
                    .unwrap_or_else(PoisonError::into_inner)
                    .push(record.uid.clone());
            }
        }
        inner.listener_errors.lock().unwrap_or_else(PoisonError::into_inner).remove(&record.uid);
        let alias_suffix = bound_alias
            .as_deref()
            .map_or_else(String::new, |alias| format!(" + http://localhost:{port} ({alias})"));
        inner.runtime.log(format!(
            "listener {}://{address}:{port} → {uid}{alias_suffix}",
            protocol.as_str()
        ));
    }
    // Remove listeners for deleted/changed records.
    {
        let mut listeners = inner.listeners.lock().unwrap_or_else(PoisonError::into_inner);
        let stale: Vec<String> =
            listeners.keys().filter(|uid| !desired_keys.contains(*uid)).cloned().collect();
        for uid in stale {
            if let Some(listener) = listeners.remove(&uid) {
                listener.abort();
            }
        }
        inner
            .listener_order
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .retain(|uid| listeners.contains_key(uid));
    }
    // Publish listener snapshot JSON for status.
    let snapshot: Vec<Value> = {
        let listeners = inner.listeners.lock().unwrap_or_else(PoisonError::into_inner);
        let order = inner.listener_order.lock().unwrap_or_else(PoisonError::into_inner).clone();
        order
            .iter()
            .filter_map(|uid| listeners.get(uid).map(|listener| (uid, listener)))
            .map(|(uid, listener)| {
                {
                    // Optional keys are omitted, not nulled: the baseline's
                    // listener snapshots only carry what actually bound.
                    let mut target = json!({
                        "protocol": listener.protocol,
                        "address": listener.address,
                        "port": listener.port,
                        "resolvedAddress": listener.address,
                        "resolvedPort": listener.port,
                    });
                    if let Some(local) = &listener.local_address
                        && let Some(object) = target.as_object_mut()
                    {
                        object.insert("localAddress".to_owned(), json!(local));
                    }
                    json!({ "uid": uid, "target": target })
                }
            })
            .collect()
    };
    *inner.active_listeners_json.lock().unwrap_or_else(PoisonError::into_inner) = snapshot;
}

async fn listener_ports_bindable(address: &str, port: u16, alias: Option<&str>) -> bool {
    if TcpListener::bind((address, port)).await.is_err() {
        return false;
    }
    if let Some(alias) = alias
        && TcpListener::bind((alias, port)).await.is_err()
    {
        return false;
    }
    true
}

async fn listen_port_for(
    inner: &Arc<DaemonInner>,
    record: &PersistentServiceRecord,
    listen_cfg: &rpx_core::registry::ListenerConfig,
    address: &str,
    wants_alias: bool,
) -> Option<u16> {
    match &listen_cfg.port {
        Some(Value::Number(number)) => {
            number.as_u64().and_then(|port| u16::try_from(port).ok()).filter(|port| *port > 0)
        }
        Some(Value::String(value)) if value == "upstream" => {
            record.upstream_port.or(listen_cfg.resolved_port)
        }
        _ => {
            let alias = if wants_alias {
                Some(if address.contains(':') { "::1" } else { "127.0.0.1" })
            } else {
                None
            };
            // Keep an already-running listener's port without probing the
            // socket it currently owns.
            if let Some(port) = inner
                .listeners
                .lock()
                .unwrap_or_else(PoisonError::into_inner)
                .get(&record.uid)
                .filter(|listener| !listener.task.is_finished() && listener.address == address)
                .map(|listener| listener.port)
            {
                return Some(port);
            }
            // A persisted auto port is only reusable while both the primary
            // and loopback alias can still bind it.
            if let Some(port) = listen_cfg.resolved_port
                && listener_ports_bindable(address, port, alias).await
            {
                return Some(port);
            }
            let start = inner.runtime.listen_port_start;
            // Ports another record has *claimed* (explicitly configured or
            // already resolved) are off limits even when they happen to be free
            // right now: handing one out makes the other service fail to bind a
            // moment later. The baseline allocates the same way (`site-supervisor`
            // skips listeners the registry already names).
            let claimed = claimed_listen_ports(inner, &record.uid);
            for offset in 0..500u16 {
                let port = start.saturating_add(offset).max(1024);
                if claimed.contains(&port) {
                    continue;
                }
                if listener_ports_bindable(address, port, alias).await {
                    return Some(port);
                }
            }
            None
        }
    }
}

/// Every dedicated-listener port another record already names.
fn claimed_listen_ports(inner: &Arc<DaemonInner>, uid: &str) -> HashSet<u16> {
    let mut claimed = HashSet::new();
    let records = inner.runtime.records().unwrap_or_default();
    for other in records.iter().filter(|other| other.uid != uid) {
        let Some(ListenValue::Listener(listen)) = &other.listen else {
            continue;
        };
        if let Some(Value::Number(number)) = &listen.port
            && let Some(port) = number.as_u64().and_then(|port| u16::try_from(port).ok())
        {
            claimed.insert(port);
        }
        if let Some(port) = listen.resolved_port {
            claimed.insert(port);
        }
    }
    claimed
}

fn persist_resolved_listener(
    inner: &Arc<DaemonInner>,
    record: &PersistentServiceRecord,
    address: &str,
    port: u16,
    local_address: Option<&str>,
) {
    let mut updated = record.clone();
    if let Some(ListenValue::Listener(listen_cfg)) = &mut updated.listen {
        listen_cfg.resolved_address = Some(address.to_owned());
        listen_cfg.resolved_port = Some(port);
        listen_cfg.local_address = local_address.map(str::to_owned);
    }
    let _ = inner.runtime.write_record(&updated);
}

fn record_listener_error(inner: &Arc<DaemonInner>, uid: &str, message: String) {
    let mut errors = inner.listener_errors.lock().unwrap_or_else(PoisonError::into_inner);
    if errors.get(uid).is_none_or(|previous| previous != &message) {
        inner.runtime.log(format!("listener {uid}: {message}"));
        errors.insert(uid.to_owned(), message);
    }
}

/// Maximum age of an execution marker before it is considered stale, even if
/// it references the current daemon instance.
const CONTROL_EXECUTION_TIMEOUT: Duration = Duration::from_secs(120);

/// Whether an existing execution marker belongs to an in-flight request of the
/// current daemon, or is stale and safe to reclaim.
enum ExecutionState {
    /// Still being processed by this daemon; leave it for this round.
    InFlight,
    /// Left by a previous instance, a crashed process, or past the timeout;
    /// the marker should be cleared and the request reprocessed.
    Stale,
}

/// Parse the age of an execution marker from its RFC 3339 timestamp.
fn execution_age(created_at: &str) -> Option<Duration> {
    let parsed =
        time::OffsetDateTime::parse(created_at, &time::format_description::well_known::Rfc3339)
            .ok()?;
    let now = time::OffsetDateTime::now_utc();
    let age = now.unix_timestamp().saturating_sub(parsed.unix_timestamp());
    let age = u64::try_from(age).unwrap_or(0);
    Some(Duration::from_secs(age))
}

/// Classify an execution marker file tolerating old or partially-written files.
fn classify_execution(
    execution_path: &Path,
    instance_id: &str,
    request_id: &str,
) -> ExecutionState {
    let Ok(raw) = std::fs::read_to_string(execution_path) else {
        return ExecutionState::Stale;
    };
    let Ok(value) = serde_json::from_str::<Value>(&raw) else {
        return ExecutionState::Stale;
    };
    let request = value.get("request");
    let exec_instance =
        request.and_then(|entry| entry.get("daemonInstanceId")).and_then(Value::as_str);
    let exec_request = request.and_then(|entry| entry.get("requestId")).and_then(Value::as_str);
    if exec_instance != Some(instance_id) || exec_request != Some(request_id) {
        return ExecutionState::Stale;
    }
    let created_at = value.get("createdAt").and_then(Value::as_str);
    match created_at.and_then(execution_age) {
        Some(age) if age <= CONTROL_EXECUTION_TIMEOUT => ExecutionState::InFlight,
        _ => ExecutionState::Stale,
    }
}

async fn process_control_requests(inner: &Arc<DaemonInner>) {
    let rpx_dir = &inner.runtime.rpx_dir;
    for path in pending_request_files(rpx_dir) {
        let Ok(raw) = std::fs::read_to_string(&path) else {
            continue;
        };
        let Ok(request) = serde_json::from_str::<ControlRequest>(&raw) else {
            quarantine_request(&path);
            continue;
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
        let Ok(execution_path) = control_path(rpx_dir, &request.request_id, "execution") else {
            quarantine_request(&path);
            continue;
        };
        match classify_execution(&execution_path, &inner.instance_id, &request.request_id) {
            ExecutionState::InFlight => continue,
            ExecutionState::Stale => {
                let _ = std::fs::remove_file(&execution_path);
            }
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

#[allow(clippy::too_many_lines)]
async fn handle_control_request(
    inner: &Arc<DaemonInner>,
    request: &ControlRequest,
) -> ControlResult {
    let fingerprint = request_fingerprint(request).unwrap_or_default();
    let base = |outcome: ControlOutcome| ControlResult {
        version: 2,
        request_id: request.request_id.clone(),
        daemon_instance_id: request.daemon_instance_id.clone(),
        action: request.action.clone(),
        request_fingerprint: fingerprint.clone(),
        outcome,
        created_at: now_iso(),
        service: None,
        status: None,
        resource: None,
        error: None,
    };
    let reject = |code: &str, message: String| {
        let mut result = base(ControlOutcome::Rejected);
        result.error = Some(rpx_core::state::ControlError { code: code.to_owned(), message });
        result
    };
    match &request.action {
        ControlAction::Status => {
            let mut result = base(ControlOutcome::Applied);
            result.status = Some(build_runtime_status(inner).await);
            result
        }
        ControlAction::ProcessResources => {
            let target = request.target.as_ref();
            let uid = target.and_then(|target| target.uid.as_deref());
            let pid = if target.and_then(|t| t.kind.as_deref()) == Some("daemon") {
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
            let mut result = base(ControlOutcome::Applied);
            result.resource = Some(process_resource_dto(pid).await);
            result
        }
        ControlAction::StatusReconcile | ControlAction::Reconcile => {
            reconcile_listeners(inner).await;
            base(ControlOutcome::Applied)
        }
        ControlAction::Start
        | ControlAction::Stop
        | ControlAction::Restart
        | ControlAction::Detach => {
            let Some(uid) = request.uid.as_deref() else {
                return reject("invalid-request", "lifecycle request requires uid".to_owned());
            };
            if matches!(request.action, ControlAction::Start | ControlAction::Restart) {
                reconcile_listeners(inner).await;
            }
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
            let outcome: Result<()> = match request.action {
                ControlAction::Start => inner.runtime.ensure_started(&record).await.map(|_| ()),
                ControlAction::Stop | ControlAction::Detach => {
                    inner.runtime.stop_service(uid).await.map(|_| ())
                }
                ControlAction::Restart => match inner.runtime.stop_service(uid).await {
                    Ok(_) => inner.runtime.ensure_started(&record).await.map(|_| ()),
                    Err(error) => Err(error),
                },
                ControlAction::Status
                | ControlAction::ProcessResources
                | ControlAction::StatusReconcile
                | ControlAction::Reconcile
                | ControlAction::CreateEphemeral
                | ControlAction::Other(_) => Ok(()),
            };
            match outcome {
                Ok(()) => {
                    if matches!(request.action, ControlAction::Start | ControlAction::Restart) {
                        reconcile_listeners(inner).await;
                    }
                    let mut result = base(ControlOutcome::Applied);
                    let records = inner.runtime.records().unwrap_or_default();
                    if let Some(updated) = records.iter().find(|item| item.uid == uid) {
                        let statuses = inner.runtime.statuses().await;
                        let status = statuses.iter().find(|status| status.uid == uid);
                        result.service = Some(service_json_with_records(updated, status, &records));
                    }
                    result
                }
                Err(error) => reject("service-operation-failed", error.to_string()),
            }
        }
        ControlAction::CreateEphemeral => {
            let Some(definition) = request.definition.as_ref() else {
                return reject(
                    "invalid-request",
                    "create-ephemeral requires definition".to_owned(),
                );
            };
            match create_ephemeral_record(inner, definition).await {
                Ok(record) => {
                    let mut result = base(ControlOutcome::Applied);
                    let statuses = inner.runtime.statuses().await;
                    let status = statuses.iter().find(|status| status.uid == record.uid);
                    let records = inner.runtime.records().unwrap_or_default();
                    result.service = Some(service_json_with_records(&record, status, &records));
                    result
                }
                Err(error) => reject("ephemeral-failed", error.to_string()),
            }
        }
        ControlAction::Other(other) => {
            reject("unsupported-action", format!("unsupported control action {other:?}"))
        }
    }
}

async fn create_ephemeral_record(
    inner: &Arc<DaemonInner>,
    definition: &EphemeralDefinition,
) -> Result<PersistentServiceRecord> {
    let uid = rpx_core::registry::generate_service_uid();
    let cwd = definition.cwd.clone().context("definition.cwd is required")?;
    let command = definition.command.clone().unwrap_or_default();
    if command.is_empty() {
        bail!("definition.command is required");
    }
    let mut record = PersistentServiceRecord::new_managed(uid, cwd, command, now_iso());
    record.persistence = Persistence::Ephemeral;
    if let Some(to) = definition.to.clone() {
        record.to = Some(to);
    }
    if let Some(id) = definition.id.clone() {
        record.id = Some(id);
    }
    record.upstream_port = definition.upstream_port;
    if let Some(listen) = definition.listen.clone() {
        record.listen = serde_json::from_value(listen).ok();
    }
    if let Some(value) = definition.extra.get("cwdKey")
        && let Ok(cwd_key) = serde_json::from_value::<rpx_core::config::CwdKeyValue>(value.clone())
    {
        record.cwd_key = cwd_key;
    }
    if let Some(service_type) = definition.extra.get("serviceType").and_then(Value::as_str) {
        record.service_type =
            Some(std::str::FromStr::from_str(service_type).unwrap_or_else(|_| {
                rpx_core::registry::ServiceType::Other(service_type.to_owned())
            }));
    }
    if let Some(env) = definition.extra.get("env") {
        record.env = serde_json::from_value(env.clone()).ok();
    }
    if let Some(timeout) = definition.extra.get("idleTimeoutMs").and_then(Value::as_u64) {
        record.idle_timeout_ms = Some(timeout);
    }
    if let Some(check) = definition.extra.get("checkCwdOnIdle").and_then(Value::as_bool) {
        record.check_cwd_on_idle = Some(check);
    }
    if let Some(routes) = definition.extra.get("routes") {
        record.routes = serde_json::from_value(routes.clone()).ok();
    }
    if let Some(self_registers) = definition.extra.get("selfRegisters").and_then(Value::as_bool) {
        record.self_registers = Some(self_registers);
    }
    if let Some(start) = definition.extra.get("listenPortStart").and_then(Value::as_u64) {
        record.listen_port_start = u16::try_from(start).ok();
    }
    inner.runtime.write_record(&record)?;
    inner.runtime.ensure_started(&record).await?;
    Ok(record)
}

/// Linux user-space HZ used to convert scheduler jiffies into wall time.
#[cfg(target_os = "linux")]
const CLK_TCK: u32 = 100;

/// Read the child pids listed in `/proc/<pid>/children` on Linux.
#[cfg(target_os = "linux")]
fn proc_children(pid: u32) -> Vec<u32> {
    let mut children = Vec::new();
    let Ok(tasks) = std::fs::read_dir(format!("/proc/{pid}/task")) else {
        return children;
    };
    for task in tasks.flatten() {
        let path = task.path().join("children");
        if let Ok(raw) = std::fs::read_to_string(path) {
            children.extend(raw.split_whitespace().filter_map(|token| token.parse::<u32>().ok()));
        }
    }
    children
}

/// Root plus every recursive descendant, discovered through all thread groups
/// (pnpm-style native launchers spawn from a non-leader thread).
#[cfg(target_os = "linux")]
fn process_tree(root: u32) -> HashSet<u32> {
    let mut seen = HashSet::from([root]);
    let mut queue = VecDeque::from([root]);
    while let Some(pid) = queue.pop_front() {
        for child in proc_children(pid) {
            if seen.insert(child) {
                queue.push_back(child);
            }
        }
    }
    seen
}

#[cfg(target_os = "linux")]
#[derive(Debug, Clone, Copy)]
struct ProcSample {
    start_ticks: u64,
    cpu_ticks: u64,
    rss_pages: u64,
}

#[cfg(target_os = "linux")]
fn proc_stat(pid: u32) -> Option<(u64, u64)> {
    let raw = std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
    let fields: Vec<&str> = raw.rsplit_once(')')?.1.split_whitespace().collect();
    let utime = fields.get(11)?.parse::<u64>().ok()?;
    let stime = fields.get(12)?.parse::<u64>().ok()?;
    let start = fields.get(19)?.parse::<u64>().ok()?;
    Some((start, utime + stime))
}

#[cfg(target_os = "linux")]
fn proc_rss_pages(pid: u32) -> Option<u64> {
    let raw = std::fs::read_to_string(format!("/proc/{pid}/statm")).ok()?;
    raw.split_whitespace().nth(1)?.parse::<u64>().ok()
}

#[cfg(target_os = "linux")]
fn sample_tree(root: u32) -> Option<HashMap<u32, ProcSample>> {
    let pids = process_tree(root);
    let mut samples = HashMap::with_capacity(pids.len());
    for pid in pids {
        let Some((start_ticks, cpu_ticks)) = proc_stat(pid) else {
            continue;
        };
        let rss_pages = proc_rss_pages(pid).unwrap_or(0);
        samples.insert(pid, ProcSample { start_ticks, cpu_ticks, rss_pages });
    }
    samples.contains_key(&root).then_some(samples)
}

/// Sample the process tree over a 500 ms window (baseline
/// `sampleProcessTreeResources`): CPU is the sum of per-process tick deltas
/// (children created during the window start at zero), RSS is summed from
/// `statm`, and a reused root pid invalidates the sample.
#[allow(clippy::cast_precision_loss)]
#[cfg_attr(not(target_os = "linux"), allow(clippy::unused_async))]
pub(crate) async fn process_resource_dto(pid: u32) -> Value {
    #[cfg(target_os = "linux")]
    {
        let Some(first) = sample_tree(pid) else {
            return empty_resource_dto(pid);
        };
        let root_start = first.get(&pid).map(|sample| sample.start_ticks);
        let started = Instant::now();
        tokio::time::sleep(Duration::from_millis(500)).await;
        let elapsed = started.elapsed();
        let Some(second) = sample_tree(pid) else {
            return empty_resource_dto(pid);
        };
        if second.get(&pid).map(|sample| sample.start_ticks) != root_start {
            return empty_resource_dto(pid);
        }
        let mut cpu_ticks = 0u64;
        let mut rss_pages = 0u64;
        for (child, sample) in &second {
            let previous = first.get(child).map_or(0, |sample| sample.cpu_ticks);
            cpu_ticks = cpu_ticks.saturating_add(sample.cpu_ticks.saturating_sub(previous));
            rss_pages = rss_pages.saturating_add(sample.rss_pages);
        }
        let window_ms = u64::try_from(elapsed.as_millis()).unwrap_or(0).max(1);
        let cpu_percent =
            cpu_ticks as f64 / f64::from(CLK_TCK) / (window_ms as f64 / 1000.0) * 100.0;
        let sampled_at = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |duration| u64::try_from(duration.as_millis()).unwrap_or(u64::MAX));
        json!({
            "rootPid": pid,
            "cpuPercent": cpu_percent,
            "rssBytes": rss_pages.saturating_mul(PAGE_SIZE_BYTES),
            "processCount": second.len(),
            "sampledAt": sampled_at,
            "sampleWindowMs": window_ms,
        })
    }
    #[cfg(not(target_os = "linux"))]
    {
        empty_resource_dto(pid)
    }
}

fn empty_resource_dto(pid: u32) -> Value {
    json!({
        "rootPid": pid,
        "cpuPercent": 0.0,
        "rssBytes": 0,
        "processCount": 1,
        "sampledAt": SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |duration| u64::try_from(duration.as_millis()).unwrap_or(u64::MAX)),
        "sampleWindowMs": 500,
    })
}

#[cfg(target_os = "linux")]
const PAGE_SIZE_BYTES: u64 = 4096;

async fn build_runtime_status(inner: &Arc<DaemonInner>) -> Value {
    let records = inner.runtime.records().unwrap_or_default();
    let statuses = inner.runtime.statuses().await;
    let services: Vec<Value> = records
        .iter()
        .map(|record| {
            crate::dashboard::site_dto(
                record,
                statuses.iter().find(|status| status.uid == record.uid),
                &statuses,
                &records,
                None,
            )
        })
        .collect();
    let listeners =
        inner.active_listeners_json.lock().unwrap_or_else(PoisonError::into_inner).clone();
    json!({
        "sites": [],
        "listeners": listeners,
        "services": services,
        "sharedPorts": inner.shared_ports,
    })
}

async fn serve_dashboard_connection<S>(stream: S, state: Arc<DashboardState>)
where
    S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin + Send + 'static,
{
    let service = service_fn(move |request| {
        let state = Arc::clone(&state);
        async move { Ok::<_, std::convert::Infallible>(dashboard_route(request, &state).await) }
    });
    let mut builder = server_http1::Builder::new();
    let _ = crate::http_conn::serve_connection(
        &mut builder,
        stream,
        service,
        false,
        crate::http_conn::proxy_idle_timeout(),
    )
    .await;
}

async fn serve_dashboard_http(listener: TcpListener, state: Arc<DashboardState>) {
    loop {
        let Ok((stream, _)) = listener.accept().await else {
            tokio::time::sleep(Duration::from_millis(50)).await;
            continue;
        };
        let state = Arc::clone(&state);
        tokio::spawn(async move {
            serve_dashboard_connection(stream, state).await;
        });
    }
}

async fn serve_dashboard_tls(
    listener: TcpListener,
    state: Arc<DashboardState>,
    acceptor: tokio_rustls::TlsAcceptor,
) {
    loop {
        let Ok((stream, _)) = listener.accept().await else {
            tokio::time::sleep(Duration::from_millis(50)).await;
            continue;
        };
        let state = Arc::clone(&state);
        let acceptor = acceptor.clone();
        tokio::spawn(async move {
            let Ok(Ok(tls_stream)) =
                tokio::time::timeout(Duration::from_secs(10), acceptor.accept(stream)).await
            else {
                return;
            };
            serve_dashboard_connection(tls_stream, state).await;
        });
    }
}

/// Normalize a raw `Host` / `Origin` host: strip brackets, port, trailing dot
/// and lowercase for comparison.
fn normalize_host(raw: &str) -> String {
    let trimmed = raw.trim().trim_end_matches('.').to_ascii_lowercase();
    if let Some(rest) = trimmed.strip_prefix('[') {
        return rest.split(']').next().unwrap_or(&trimmed).to_owned();
    }
    // Bare IPv6 literals contain several colons; only split off a port when a
    // single colon separates a numeric tail.
    let colon_count = trimmed.chars().filter(|c| *c == ':').count();
    if colon_count > 1 {
        return trimmed;
    }
    trimmed
        .rsplit_once(':')
        .filter(|(_, port)| port.chars().all(|c| c.is_ascii_digit()))
        .map(|(host, _)| host.to_owned())
        .unwrap_or(trimmed)
}

/// How long the local-machine interface address set is reused before a
/// refresh. Interface addresses change rarely; a short TTL keeps this off the
/// hot path without caching forever (TS `localHostSet` uses 30s too).
const LOCAL_IP_CACHE_TTL: Duration = Duration::from_secs(30);

/// Freshness check for a TTL cache entry, exposed for direct unit testing.
fn cache_fresh(at: Instant, now: Instant, ttl: Duration) -> bool {
    now.duration_since(at) < ttl
}

/// Local-machine IP addresses, cached for a 30-second TTL behind a mutex
/// rather than a process-lifetime `OnceLock`.
fn local_ip_set() -> HashSet<std::net::IpAddr> {
    static CACHE: StdMutex<Option<(Instant, HashSet<std::net::IpAddr>)>> = StdMutex::new(None);
    let mut guard = CACHE.lock().unwrap_or_else(PoisonError::into_inner);
    let now = Instant::now();
    match &*guard {
        Some((at, set)) if cache_fresh(*at, now, LOCAL_IP_CACHE_TTL) => set.clone(),
        _ => {
            let set: HashSet<std::net::IpAddr> = crate::net::local_machine_ips()
                .iter()
                .filter_map(|ip| ip.parse::<std::net::IpAddr>().ok())
                .collect();
            *guard = Some((now, set.clone()));
            set
        }
    }
}

/// Whether a loopback-alias bind error is tolerable: only `AddrInUse` and
/// `AddrNotAvailable` are swallowed, matching TS `startManagementListener`.
fn alias_error_tolerable(error: &std::io::Error) -> bool {
    matches!(error.kind(), std::io::ErrorKind::AddrInUse | std::io::ErrorKind::AddrNotAvailable)
}

/// Whether a request host is permitted to reach the dashboard: loopback names
/// and addresses, the management listener's own resolved bind host, plus any
/// explicitly configured `allow_hosts` entry.
fn host_is_allowed(host: &str, listen_host: &str, allow_hosts: &[String]) -> bool {
    let host = normalize_host(host);
    if host.is_empty() {
        return false;
    }
    if host == "localhost" || host.ends_with(".localhost") {
        return true;
    }
    if let Ok(ip) = host.parse::<std::net::IpAddr>() {
        if ip.is_loopback() || ip.is_unspecified() {
            return true;
        }
        if local_ip_set().contains(&ip) {
            return true;
        }
    }
    if listen_host.eq_ignore_ascii_case(&host) {
        return true;
    }
    allow_hosts.iter().any(|allowed| allowed.eq_ignore_ascii_case(&host))
}

/// Extract the host portion of an Origin/Referer URL. Relative referrers and
/// unparsable values yield `None`.
fn origin_host(origin: &str) -> Option<String> {
    url::Url::parse(origin).ok()?.host_str().map(str::to_owned)
}

/// Dashboard anti-DNS-rebinding / CSRF guard applied to every request,
/// including `/ca.crt` and `/trust`. Returns a `403` response when the request
/// is rejected.
fn dashboard_guard(
    request: &Request<Incoming>,
    listen_host: &str,
    allow_hosts: &[String],
) -> Option<Response<RespBody>> {
    let host = request.headers().get(http::header::HOST).and_then(|value| value.to_str().ok());
    // A plain local client (raw TCP / curl) may omit the Host header; browsers
    // always send one, so a present-but-invalid Host is what we reject.
    let host_ok = host.is_none_or(|host| host_is_allowed(host, listen_host, allow_hosts));
    if !host_ok {
        return Some(text_response(StatusCode::FORBIDDEN, "forbidden: invalid Host\n".to_owned()));
    }
    if !request.method().is_safe() {
        let origin = request
            .headers()
            .get(http::header::ORIGIN)
            .or_else(|| request.headers().get(http::header::REFERER))
            .and_then(|value| value.to_str().ok());
        if let Some(origin) = origin {
            let origin_ok = origin_host(origin)
                .is_some_and(|host| host_is_allowed(&host, listen_host, allow_hosts));
            if !origin_ok {
                return Some(text_response(
                    StatusCode::FORBIDDEN,
                    "forbidden: invalid Origin\n".to_owned(),
                ));
            }
        }
    }
    None
}

/// 404 JSON body aligned with the TS dashboard middleware (`notFound`).
fn not_found_json(message: &str) -> Response<RespBody> {
    json_response(StatusCode::NOT_FOUND, &json!({ "error": message }))
}

/// `x-rpx-action` header required by mutating dashboard actions (TS `ACTION_HEADER`).
const ACTION_HEADER: &str = "x-rpx-action";

fn strip_dependency_alias(mut edges: Vec<Value>, alias: &str) -> Vec<Value> {
    edges.retain(|edge| edge.get("alias").and_then(Value::as_str) != Some(alias));
    edges
}

fn dependency_edges_equal(
    record: &PersistentServiceRecord,
    depends_on: &[Value],
    depends_on_selector: &[Value],
) -> bool {
    fn normalize(values: impl Iterator<Item = String>) -> Vec<String> {
        let mut values: Vec<String> = values.collect();
        values.sort();
        values.dedup();
        values
    }
    fn key(edge: &Value, field: &str) -> Option<String> {
        let value = edge.get(field).and_then(Value::as_str)?;
        let alias = edge.get("alias").and_then(Value::as_str).unwrap_or("");
        Some(format!("{value}\u{0}{alias}"))
    }
    let existing_edges =
        normalize(record.depends_on.iter().flatten().filter_map(|edge| key(edge, "uid")));
    let next_edges = normalize(depends_on.iter().filter_map(|edge| key(edge, "uid")));
    let existing_selectors = normalize(
        record.depends_on_selector.iter().flatten().filter_map(|edge| key(edge, "selector")),
    );
    let next_selectors =
        normalize(depends_on_selector.iter().filter_map(|edge| key(edge, "selector")));
    existing_edges == next_edges && existing_selectors == next_selectors
}

#[allow(clippy::too_many_lines)]
async fn apply_dashboard_dependency(
    runtime: &Arc<Runtime>,
    uid: &str,
    alias_input: &str,
    selector_input: &str,
) -> Result<bool, (StatusCode, String)> {
    use crate::dependency::{
        SelectorKind, SelectorResolution, is_valid_alias, normalize_dependency_value,
        parse_dependency_value, resolve_dependency_selector, serialize_selector,
    };

    let alias = alias_input.trim();
    if !is_valid_alias(alias) || alias == "dep" {
        return Err((StatusCode::BAD_REQUEST, "invalid dependency alias".to_owned()));
    }
    let selector = selector_input.trim();
    let parsed = if selector.is_empty() {
        None
    } else {
        let raw = format!("{alias}={selector}");
        let parsed = parse_dependency_value(&raw)
            .map_err(|error| (StatusCode::BAD_REQUEST, error.to_string()))?;
        match parsed.selector {
            SelectorKind::Config { .. } => {
                return Err((
                    StatusCode::BAD_REQUEST,
                    "config: imports are registered with the CLI; bind a cwd:/id:/host: selector here"
                        .to_owned(),
                ));
            }
            SelectorKind::Ref(_) => {
                return Err((
                    StatusCode::BAD_REQUEST,
                    "config dependency must be resolved by the config batch planner".to_owned(),
                ));
            }
            _ => {}
        }
        Some(parsed)
    };

    let _edit = runtime.lock_dependency_edits().await;
    let records = runtime
        .fresh_records()
        .map_err(|error| (StatusCode::INTERNAL_SERVER_ERROR, error.to_string()))?;
    let Some(original) = records.iter().find(|record| record.uid == uid) else {
        return Err((StatusCode::NOT_FOUND, "unknown service".to_owned()));
    };
    if !original.is_persistent_managed() {
        return Err((
            StatusCode::BAD_REQUEST,
            "only persistent managed services accept dependencies".to_owned(),
        ));
    }

    let mut depends_on =
        strip_dependency_alias(original.depends_on.clone().unwrap_or_default(), alias);
    let mut depends_on_selector =
        strip_dependency_alias(original.depends_on_selector.clone().unwrap_or_default(), alias);

    if parsed.is_some() {
        let base = original.cwd.as_deref().map_or_else(|| runtime.rpx_dir.clone(), PathBuf::from);
        let normalized = normalize_dependency_value(&format!("{alias}={selector}"), &base)
            .map_err(|error| (StatusCode::BAD_REQUEST, error.to_string()))?;
        let others: Vec<PersistentServiceRecord> =
            records.iter().filter(|record| record.uid != uid).cloned().collect();
        let selector_text = serialize_selector(&normalized.selector);
        match resolve_dependency_selector(&others, &normalized.selector) {
            SelectorResolution::Match(target) => {
                depends_on.push(json!({ "uid": target.uid, "alias": alias }));
            }
            SelectorResolution::Ambiguous(_) => {
                return Err((
                    StatusCode::BAD_REQUEST,
                    format!("dependency selector {selector_text:?} matches multiple services"),
                ));
            }
            SelectorResolution::NotFound => match &normalized.selector {
                SelectorKind::Uid(_) | SelectorKind::Port(_) => {
                    let kind = if matches!(normalized.selector, SelectorKind::Uid(_)) {
                        "uid"
                    } else {
                        "port"
                    };
                    return Err((
                        StatusCode::BAD_REQUEST,
                        format!(
                            "dependency selector {selector_text:?} could not be resolved ({kind} selectors must reference an existing service)"
                        ),
                    ));
                }
                _ => {
                    depends_on_selector.push(json!({ "selector": selector_text, "alias": alias }));
                }
            },
        }
    }

    if dependency_edges_equal(original, &depends_on, &depends_on_selector) {
        return Ok(false);
    }

    let mut prospective = original.clone();
    prospective.depends_on = Some(depends_on);
    prospective.depends_on_selector = Some(depends_on_selector);
    let mut candidates = records.clone();
    if let Some(slot) = candidates.iter_mut().find(|record| record.uid == uid) {
        *slot = prospective.clone();
    }
    crate::cli::assert_config_dependency_acyclic(&candidates)
        .map_err(|error| (StatusCode::BAD_REQUEST, error.to_string()))?;
    prospective.generation = original.generation.saturating_add(1);
    runtime
        .write_record(&prospective)
        .map_err(|error| (StatusCode::INTERNAL_SERVER_ERROR, error.to_string()))?;
    Ok(true)
}

/// Handle `POST …/deps` for either the global console (`/api/sites/<uid>/deps`)
/// or a site-scoped panel, matching TS `handleDependencyPost` and
/// `setDashboardDependency` (including the `x-rpx-action: 1` CSRF header).
pub(crate) async fn dependency_post_response(
    request: Request<Incoming>,
    runtime: &Arc<Runtime>,
    uid: &str,
) -> Response<RespBody> {
    if request.method() != Method::POST {
        return json_response(StatusCode::METHOD_NOT_ALLOWED, &json!({ "error": "POST required" }));
    }
    let action_header = request.headers().get(ACTION_HEADER).and_then(|value| value.to_str().ok());
    if action_header != Some("1") {
        return json_response(
            StatusCode::FORBIDDEN,
            &json!({ "error": format!("missing {ACTION_HEADER} header") }),
        );
    }
    let body = match request.into_body().collect().await {
        Ok(collected) => collected.to_bytes(),
        Err(error) => {
            return json_response(StatusCode::BAD_REQUEST, &json!({ "error": error.to_string() }));
        }
    };
    if body.len() > 256 * 1024 {
        return json_response(
            StatusCode::PAYLOAD_TOO_LARGE,
            &json!({ "error": "request body too large" }),
        );
    }
    let input: Value = serde_json::from_slice(&body).unwrap_or(Value::Null);
    let alias = input.get("alias").and_then(Value::as_str).unwrap_or("");
    let selector = input.get("selector").and_then(Value::as_str).unwrap_or("");
    match apply_dashboard_dependency(runtime, uid, alias, selector).await {
        Ok(changed) => json_response(StatusCode::OK, &json!({ "ok": true, "changed": changed })),
        Err((status, error)) => json_response(status, &json!({ "error": error })),
    }
}

/// Run a TS-compat `/api/sites/<uid>/action/<verb>` lifecycle action, mapping
/// status codes and error bodies per `dashboard-server.ts:530-543`.
async fn site_action_response(
    request: &Request<Incoming>,
    daemon: &Arc<DaemonInner>,
    runtime: &Arc<Runtime>,
    record: &PersistentServiceRecord,
    verb: &str,
) -> Response<RespBody> {
    if !matches!(verb, "start" | "stop" | "restart" | "pin-upstream") {
        return json_response(StatusCode::NOT_FOUND, &json!({ "error": "unknown action" }));
    }
    if request.method() != Method::POST {
        return json_response(StatusCode::METHOD_NOT_ALLOWED, &json!({ "error": "POST required" }));
    }
    let action_header = request.headers().get(ACTION_HEADER).and_then(|value| value.to_str().ok());
    if action_header != Some("1") {
        return json_response(
            StatusCode::FORBIDDEN,
            &json!({ "error": format!("missing {ACTION_HEADER} header") }),
        );
    }
    if verb == "pin-upstream" {
        let Some(pin) = crate::dashboard::parse_pin_port_query(request.uri().query()) else {
            return json_response(StatusCode::BAD_REQUEST, &json!({ "error": "invalid port" }));
        };
        if record.kind != rpx_core::registry::RecordKind::Managed {
            return json_response(
                StatusCode::BAD_REQUEST,
                &json!({ "error": "static service has no managed process" }),
            );
        }
        let port = match pin {
            crate::dashboard::PinPortQuery::Port(port) => Some(port),
            crate::dashboard::PinPortQuery::Auto => None,
        };
        return match runtime.pin_upstream(&record.uid, port).await {
            Ok(()) => json_response(StatusCode::OK, &json!({ "ok": true })),
            Err(crate::runtime::PinUpstreamError::Unknown) => {
                json_response(StatusCode::NOT_FOUND, &json!({ "error": "unknown service uid" }))
            }
            Err(error) => {
                json_response(StatusCode::BAD_REQUEST, &json!({ "error": error.to_string() }))
            }
        };
    }
    if record.kind != rpx_core::registry::RecordKind::Managed {
        return json_response(
            StatusCode::BAD_REQUEST,
            &json!({ "error": "static service has no managed process" }),
        );
    }
    if matches!(verb, "start" | "restart") {
        reconcile_listeners(daemon).await;
    }
    if verb != "stop" && runtime.is_starting(&record.uid).await {
        return json_response(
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
        _ => unreachable!(),
    };
    match outcome {
        Ok(()) => json_response(StatusCode::OK, &json!({ "ok": true })),
        Err(error) => {
            let message = error.to_string();
            let status = if message.to_ascii_lowercase().contains("in progress") {
                StatusCode::CONFLICT
            } else {
                StatusCode::INTERNAL_SERVER_ERROR
            };
            json_response(status, &json!({ "error": message }))
        }
    }
}

#[allow(clippy::too_many_lines)]
async fn dashboard_route(
    request: Request<Incoming>,
    state: &Arc<DashboardState>,
) -> Response<RespBody> {
    let runtime = Arc::clone(&state.runtime);
    let daemon = Arc::clone(&state.daemon);
    if let Some(forbidden) = dashboard_guard(&request, &state.listen_host, &state.allow_hosts) {
        return forbidden;
    }
    let method = request.method().clone();
    let raw_path = request.uri().path().to_owned();
    let path = raw_path
        .strip_prefix(&state.site_path)
        .filter(|rest| rest.is_empty() || rest.starts_with('/'))
        .unwrap_or(&raw_path);
    let path = if path.is_empty() { "/" } else { path };

    if path == crate::project_open::PROJECT_OPEN_PATH {
        let host = request
            .headers()
            .get(http::header::HOST)
            .and_then(|value| value.to_str().ok())
            .unwrap_or_default()
            .to_owned();
        let query = request.uri().query().map(str::to_owned);
        let method = method.clone();
        let path = path.to_owned();
        let backend = Arc::new(crate::project_open::DaemonOpenBackend {
            runtime: Arc::clone(&runtime),
            rpx_dir: runtime.rpx_dir.clone(),
            registry_dir: runtime.registry_dir.clone(),
            cli: Vec::new(),
        });
        // Registration shells out to the CLI, so keep it off the reactor.
        let outcome = tokio::task::spawn_blocking(move || {
            crate::project_open::project_open_response(
                &method,
                &host,
                &path,
                query.as_deref(),
                backend.as_ref(),
            )
        })
        .await
        .ok()
        .flatten();
        if let Some(response) = outcome {
            return response;
        }
    }

    if path == crate::project_view::PROJECT_VIEW_PATH
        || path.starts_with(&format!("{}/", crate::project_view::PROJECT_VIEW_PATH))
    {
        let method = method.clone();
        let path = path.to_owned();
        let query = request.uri().query().map(str::to_owned);
        let site_path = state.site_path.clone();
        let header = |request: &Request<Incoming>, name: &str| {
            request.headers().get(name).and_then(|value| value.to_str().ok()).map(str::to_owned)
        };
        let scheme = state
            .management_urls
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .first()
            .and_then(|url| url.split("://").next().map(str::to_owned))
            .unwrap_or_else(|| "https".to_owned());
        let action_headers = crate::project_view::ActionHeaders {
            action: header(&request, "x-rpx-action"),
            origin: header(&request, "origin"),
            request_origin: header(&request, "host").map(|host| format!("{scheme}://{host}")),
            content_type: header(&request, "content-type"),
        };
        let is_action = path
            .strip_prefix(crate::project_view::PROJECT_VIEW_PATH)
            .is_some_and(|suffix| suffix == "/action");
        let backend = Arc::new(crate::project_view::DaemonViewBackend {
            runtime: Arc::clone(&runtime),
            registry_dir: runtime.registry_dir.clone(),
            site_path: site_path.clone(),
        });
        let statuses = runtime.statuses().await;
        let records = runtime.records().unwrap_or_default();
        let services: Vec<Value> = records
            .iter()
            .map(|record| {
                crate::dashboard::site_dto(
                    record,
                    statuses.iter().find(|status| status.uid == record.uid),
                    &statuses,
                    &records,
                    None,
                )
            })
            .collect();
        let live = crate::project_view::LiveView { services, site_path: site_path.clone() };
        let models = Arc::clone(&state.project_models);
        if is_action {
            let (_, body) = request.into_parts();
            let limited = http_body_util::Limited::new(body, 64 * 1024);
            let body = limited
                .collect()
                .await
                .map(|collected| collected.to_bytes().to_vec())
                .unwrap_or_default();
            let outcome = tokio::task::spawn_blocking(move || {
                let deps = crate::project_view::PageDeps {
                    backend: backend.as_ref(),
                    site_path: &site_path,
                    live: &live,
                    models: &models,
                };
                crate::project_view::project_view_response(
                    &method,
                    &path,
                    query.as_deref(),
                    &body,
                    &action_headers,
                    &deps,
                )
            })
            .await
            .ok()
            .flatten();
            return outcome.unwrap_or_else(|| not_found_json("not found"));
        }
        let outcome = tokio::task::spawn_blocking(move || {
            let deps = crate::project_view::PageDeps {
                backend: backend.as_ref(),
                site_path: &site_path,
                live: &live,
                models: &models,
            };
            crate::project_view::project_view_response(
                &method,
                &path,
                query.as_deref(),
                &[],
                &action_headers,
                &deps,
            )
        })
        .await
        .ok()
        .flatten();
        if let Some(response) = outcome {
            return response;
        }
    }

    // Shared global status JSON used by `/api/status` and the TS-compat
    // `/status.json` route: the baseline's `buildGlobalStatus` envelope.
    let global_status = |statuses: &[crate::runtime::ServiceStatus],
                         records: &[PersistentServiceRecord]| {
        let services: Vec<Value> = records
            .iter()
            .map(|record| {
                crate::dashboard::site_dto(
                    record,
                    statuses.iter().find(|status| status.uid == record.uid),
                    statuses,
                    records,
                    None,
                )
            })
            .collect();
        let urls = state.management_urls.lock().unwrap_or_else(PoisonError::into_inner).clone();
        let tail_lines = match &runtime.machine_config().dashboard {
            DashboardConfig::Enabled(options) => options.tail_lines,
            DashboardConfig::Disabled => 40,
        };
        json!({
            "daemon": {
                "instanceId": daemon.instance_id,
                "version": env!("CARGO_PKG_VERSION"),
                "pid": std::process::id(),
                "hostname": state.listen_host,
                "uptimeMs": daemon.started_at.elapsed().as_millis(),
                "rpxDir": runtime.rpx_dir.to_string_lossy(),
            },
            "services": services,
            "listeners": daemon.active_listeners_json.lock()
                .unwrap_or_else(PoisonError::into_inner)
                .clone(),
            "sharedPorts": daemon.shared_ports,
            "dashboard": {
                "sitePath": state.site_path,
                "management": if urls.is_empty() { Value::Null } else { json!({ "urls": urls }) },
                "ca": { "url": "/ca.crt" },
                "tailLines": tail_lines,
            },
        })
    };
    match (method.clone(), path) {
        (Method::GET, "/") => {
            // The bootstrap embeds the *whole* global status envelope: the page
            // paints `services`, the shared-port list and the resource slot from
            // it before its first poll, so a narrower object renders an empty
            // `#global-status-meta` until the clock advances (TS parity).
            let statuses = runtime.statuses().await;
            let records = runtime.records().unwrap_or_default();
            let bootstrap = json!({ "status": global_status(&statuses, &records) });
            let page = crate::dashboard::render_dashboard_html(crate::dashboard::RenderOptions {
                scope: "global",
                bootstrap,
                site_path: &state.site_path,
                boot: false,
                management_url: None,
                daemon_version: None,
            });
            html_response(StatusCode::OK, page)
        }
        (Method::GET, "/api/status" | "/status.json") => {
            let statuses = runtime.statuses().await;
            let records = runtime.records().unwrap_or_default();
            crate::http_util::no_store(json_response(
                StatusCode::OK,
                &global_status(&statuses, &records),
            ))
        }
        (Method::GET, "/api/services") => {
            let statuses = runtime.statuses().await;
            let records = runtime.records().unwrap_or_default();
            let services: Vec<Value> = records
                .iter()
                .map(|record| {
                    crate::dashboard::site_dto(
                        record,
                        statuses.iter().find(|status| status.uid == record.uid),
                        &statuses,
                        &records,
                        None,
                    )
                })
                .collect();
            json_response(StatusCode::OK, &json!({ "services": services }))
        }
        (Method::GET, "/resources.json") => {
            // Global process-tree sample for the daemon itself.
            json_response(StatusCode::OK, &process_resource_dto(std::process::id()).await)
        }
        // TS-compat per-site panel routes: `/api/sites/<uid>/...`. The site
        // panel itself may be served by the proxy on another listener; this
        // management listener only answers its own control plane.
        _ if path.starts_with("/api/sites/") => {
            let rest = &path["/api/sites/".len()..];
            let Some((uid, tail)) = rest.split_once('/') else {
                return not_found_json("unknown service");
            };
            let records = runtime.records().unwrap_or_default();
            let Some(record) = records.iter().find(|item| item.uid == uid).cloned() else {
                // The baseline resolves an action against the supervisor, not the
                // registry, so an unknown uid is a failed operation (500 with the
                // uid), while reads answer 404 `unknown service`.
                if let Some(verb) = tail.strip_prefix("action/") {
                    if verb == "pin-upstream" {
                        if crate::dashboard::parse_pin_port_query(request.uri().query()).is_none() {
                            return json_response(
                                StatusCode::BAD_REQUEST,
                                &json!({ "error": "invalid port" }),
                            );
                        }
                        return json_response(
                            StatusCode::NOT_FOUND,
                            &json!({ "error": format!("unknown service uid: {uid}") }),
                        );
                    }
                    if matches!(verb, "start" | "stop" | "restart") {
                        return json_response(
                            StatusCode::INTERNAL_SERVER_ERROR,
                            &json!({"error": format!("unknown service uid: {uid}")}),
                        );
                    }
                }
                return not_found_json("unknown service");
            };
            match tail {
                "status.json" if method == Method::GET => {
                    let statuses = runtime.statuses().await;
                    let dto = crate::dashboard::site_dto(
                        &record,
                        statuses.iter().find(|status| status.uid == uid),
                        &statuses,
                        &records,
                        None,
                    );
                    json_response(StatusCode::OK, &dto)
                }
                "resources.json" if method == Method::GET => {
                    let statuses = runtime.statuses().await;
                    let Some(pid) = statuses
                        .iter()
                        .find(|status| status.uid == uid)
                        .and_then(|status| status.pid)
                    else {
                        return json_response(
                            StatusCode::CONFLICT,
                            &json!({"code": "target-unavailable", "error": "service has no live process"}),
                        );
                    };
                    json_response(StatusCode::OK, &process_resource_dto(pid).await)
                }
                "log" if method == Method::GET => {
                    if record.kind == rpx_core::registry::RecordKind::Static {
                        return json_response(
                            StatusCode::NOT_FOUND,
                            &json!({"error": "this service has no log"}),
                        );
                    }
                    let tail_lines = match &runtime.machine_config().dashboard {
                        DashboardConfig::Enabled(options) => options.tail_lines as usize,
                        DashboardConfig::Disabled => 200,
                    };
                    let log_path = runtime.rpx_dir.join("sites").join(format!("{uid}.log"));
                    crate::http_util::sse_log_response(log_path, tail_lines)
                }
                "deps" => dependency_post_response(request, &runtime, uid).await,
                _ => match tail.strip_prefix("action/") {
                    Some(verb) => {
                        site_action_response(&request, &daemon, &runtime, &record, verb).await
                    }
                    None => not_found_json("not found"),
                },
            }
        }
        (Method::POST, _) if path.starts_with("/api/services/") => {
            let rest = &path["/api/services/".len()..];
            let Some((uid, action)) = rest.rsplit_once('/') else {
                return text_response(StatusCode::NOT_FOUND, "not found\n".to_owned());
            };
            if matches!(action, "start" | "restart") {
                reconcile_listeners(&daemon).await;
            }
            let records = runtime.records().unwrap_or_default();
            let Some(record) = records.iter().find(|record| record.uid == uid).cloned() else {
                return text_response(StatusCode::NOT_FOUND, "service not found\n".to_owned());
            };
            if action == "pin-upstream" {
                let Some(pin) = crate::dashboard::parse_pin_port_query(request.uri().query())
                else {
                    return json_response(
                        StatusCode::BAD_REQUEST,
                        &json!({ "ok": false, "error": "invalid port" }),
                    );
                };
                let port = match pin {
                    crate::dashboard::PinPortQuery::Port(port) => Some(port),
                    crate::dashboard::PinPortQuery::Auto => None,
                };
                return match runtime.pin_upstream(uid, port).await {
                    Ok(()) => json_response(
                        StatusCode::OK,
                        &json!({ "ok": true, "uid": uid, "action": action }),
                    ),
                    Err(error) => json_response(
                        if matches!(error, crate::runtime::PinUpstreamError::Unknown) {
                            StatusCode::NOT_FOUND
                        } else {
                            StatusCode::BAD_REQUEST
                        },
                        &json!({ "ok": false, "error": error.to_string() }),
                    ),
                };
            }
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
                .headers_mut()
                .insert(http::header::CACHE_CONTROL, http::HeaderValue::from_static("no-store"));
            response
        }
        (Method::GET, "/trust") => {
            let management_urls =
                state.management_urls.lock().unwrap_or_else(PoisonError::into_inner).clone();
            html_response(
                StatusCode::OK,
                crate::dashboard::render_trust_page("/ca.crt", &management_urls),
            )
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
    use rpx_storage::state::write_json_atomic;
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
    fn management_urls_cover_loopback_ipv6_custom_but_omit_allow_hosts() {
        assert_eq!(management_urls("127.0.0.1", 7777), ["http://localhost:7777"]);
        assert_eq!(management_urls("::1", 7777), ["http://localhost:7777"]);
        // `allowHosts` are guard-only and must not appear in the published URL
        // list (TS dashboard-server.ts:590-596).
        assert_eq!(management_urls("192.168.1.5", 7777), ["https://192.168.1.5:7777"]);
        // An explicit `localhost` binds 127.0.0.1 but keeps `localhost` as the
        // published display host.
        assert_eq!(
            resolve_management_bind("localhost"),
            ("127.0.0.1".to_owned(), "localhost".to_owned(), false)
        );
        assert_eq!(
            resolve_management_bind("0.0.0.0"),
            ("0.0.0.0".to_owned(), "0.0.0.0".to_owned(), true)
        );
        let urls = management_urls_for(
            "192.168.1.5",
            "192.168.1.5",
            7777,
            true,
            true,
            &["192.168.1.5".to_owned()],
        );
        assert_eq!(urls, ["https://192.168.1.5:7777", "http://localhost:7777"]);
        let wildcard =
            management_urls_for("0.0.0.0", "0.0.0.0", 7777, true, false, &["10.0.0.5".to_owned()]);
        assert!(wildcard.contains(&"https://127.0.0.1:7777".to_owned()), "{wildcard:?}");
        assert!(!wildcard.iter().any(|url| url.starts_with("http://")), "{wildcard:?}");
    }

    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn process_resource_dto_samples_current_process_and_handles_missing_pid() {
        let dto = process_resource_dto(std::process::id()).await;
        assert_eq!(dto["rootPid"], std::process::id());
        assert!(dto["cpuPercent"].as_f64().expect("cpuPercent") >= 0.0);
        assert!(dto["processCount"].as_u64().expect("processCount") >= 1);
        assert!(dto["sampleWindowMs"].as_u64().expect("window") >= 500);
        assert!(dto["sampledAt"].as_u64().expect("sampledAt") > 0);
        assert!(dto["rssBytes"].as_u64().expect("rssBytes") > 0);
        let missing = process_resource_dto(999_999_999).await;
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

    #[test]
    fn dashboard_host_guard_allows_loopback_listen_host_and_configured_hosts() {
        let allowed = ["console.test".to_owned()];
        // The management listener's own resolved bind host is permitted even
        // when `allowHosts` is unset (TS `extraHosts`).
        let listen_host = "dashboard.localhost".to_owned();
        let allowed_cases = [
            "localhost",
            "LOCALHOST",
            "localhost.",
            "app.localhost",
            "127.0.0.1",
            "127.0.0.2",
            "127.0.0.1:7777",
            "::1",
            "[::1]",
            "[::1]:7777",
            "0.0.0.0",
            "console.test",
            "Console.Test",
            "dashboard.localhost",
        ];
        for host in allowed_cases {
            assert!(host_is_allowed(host, &listen_host, &allowed), "expected allowed: {host}");
        }
        let rejected = ["evil.com", "127.evil.com", "8.8.8.8", "console.test.evil.com", ""];
        for host in rejected {
            assert!(!host_is_allowed(host, &listen_host, &allowed), "expected rejected: {host}");
        }
    }

    #[test]
    fn explicit_listen_host_is_allowed_without_allow_hosts() {
        // No `allowHosts` configured; the resolved bind host still passes.
        assert!(host_is_allowed("console.test", "console.test", &[]));
        assert!(host_is_allowed("CONSOLE.test", "console.test", &[]));
        assert!(!host_is_allowed("other.test", "console.test", &[]));
    }

    #[test]
    fn local_ip_cache_ttl_freshness_expires_after_window() {
        let at = Instant::now();
        let ttl = Duration::from_secs(30);
        assert!(cache_fresh(at, at + Duration::from_secs(10), ttl));
        assert!(!cache_fresh(at, at + Duration::from_secs(31), ttl));
    }

    #[test]
    fn alias_error_tolerable_only_for_addr_in_use_or_unavailable() {
        let in_use = std::io::Error::from(std::io::ErrorKind::AddrInUse);
        let unavailable = std::io::Error::from(std::io::ErrorKind::AddrNotAvailable);
        let permission = std::io::Error::from(std::io::ErrorKind::PermissionDenied);
        assert!(alias_error_tolerable(&in_use));
        assert!(alias_error_tolerable(&unavailable));
        assert!(!alias_error_tolerable(&permission));
    }

    #[test]
    fn trust_page_escapes_console_urls_and_ca_link() {
        let page = crate::dashboard::render_trust_page(
            "/ca.crt",
            &["https://console.test/<script>alert(1)</script>".to_owned()],
        );
        assert!(!page.contains("<script>alert(1)</script>"));
        assert!(page.contains("&lt;script&gt;"));
        assert!(page.contains("href=\"/ca.crt\""));
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn process_tree_contains_the_root_and_its_children() {
        let tree = process_tree(std::process::id());
        assert!(tree.contains(&std::process::id()));
        assert!(process_tree(u32::MAX - 1).contains(&(u32::MAX - 1)));
    }

    #[test]
    fn execution_classification_accepts_current_rejects_stale_and_old() {
        let dir = TempDir::new().expect("tempdir");
        let path = dir.path().join("exec.execution.json");
        let mk = |instance: &str, request: &str, created: &str| {
            json!({
                "version": 1,
                "phase": "claimed",
                "createdAt": created,
                "request": {
                    "version": 2,
                    "requestId": request,
                    "daemonInstanceId": instance,
                    "action": "status",
                    "createdAt": "2026-01-01T00:00:00.000Z"
                }
            })
        };
        let now = now_iso();
        std::fs::write(&path, mk("inst", "req-1", &now).to_string()).expect("write");
        assert!(matches!(classify_execution(&path, "inst", "req-1"), ExecutionState::InFlight));

        std::fs::write(&path, mk("other", "req-1", &now).to_string()).expect("write");
        assert!(matches!(classify_execution(&path, "inst", "req-1"), ExecutionState::Stale));

        std::fs::write(&path, mk("inst", "req-2", &now).to_string()).expect("write");
        assert!(matches!(classify_execution(&path, "inst", "req-1"), ExecutionState::Stale));

        std::fs::write(&path, mk("inst", "req-1", "2000-01-01T00:00:00.000Z").to_string())
            .expect("write");
        assert!(matches!(classify_execution(&path, "inst", "req-1"), ExecutionState::Stale));

        std::fs::write(&path, "{bad").expect("write");
        assert!(matches!(classify_execution(&path, "inst", "req-1"), ExecutionState::Stale));
    }

    #[test]
    fn cluster_worker_command_carries_the_worker_contract() {
        let options = DaemonOptions {
            verbose: true,
            certs_dir: Some(PathBuf::from("/certs")),
            ..DaemonOptions::default()
        };
        let command = cluster_worker_command(
            &options,
            Path::new("/state"),
            Path::new("/registry"),
            "127.0.0.1",
            8443,
        );
        let args: Vec<String> =
            command.as_std().get_args().map(|arg| arg.to_string_lossy().into_owned()).collect();
        assert_eq!(args[0], "daemon:start");
        assert!(args.iter().any(|arg| arg == "--worker"));
        assert!(args.iter().any(|arg| arg == "--no-on-demand"));
        assert!(args.windows(2).any(|pair| pair == ["--https-port", "8443"]));
        assert!(args.windows(2).any(|pair| pair == ["--registry-dir", "/registry"]));
        assert!(args.windows(2).any(|pair| pair == ["--certs-dir", "/certs"]));
    }

    #[tokio::test]
    async fn cluster_workers_can_share_one_https_port() {
        let first = crate::net::bind_tcp("127.0.0.1", 0, true).expect("first");
        let port = first.local_addr().expect("addr").port();
        let second = crate::net::bind_tcp("127.0.0.1", port, true).expect("second");
        assert_eq!(second.local_addr().expect("addr").port(), port);
    }
    #[test]
    fn daemon_versions_and_busy_status_follow_the_baseline_upgrade_rules() {
        use DaemonVersionDisposition as D;
        assert_eq!(compare_daemon_version(Some("0.14.0-alpha.2"), "0.14.0-alpha.2"), D::Current);
        assert_eq!(compare_daemon_version(Some("0.14.0-alpha.1"), "0.14.0-alpha.2"), D::Outdated);
        assert_eq!(compare_daemon_version(Some("0.15.0"), "0.14.0-alpha.2"), D::Newer);
        assert_eq!(compare_daemon_version(None, "0.14.0"), D::Legacy);
        assert_eq!(compare_daemon_version(Some("not-semver"), "0.14.0"), D::Legacy);
        assert_eq!(compare_daemon_version(Some("0.14.0"), "not-semver"), D::InvalidCli);

        assert_eq!(local_build_id("0.14.0+local.abcdef123456"), Some("abcdef123456"));
        assert_eq!(local_build_id("0.14.0"), None);
        assert_eq!(local_build_id("0.14.0+local.nothex"), None);

        let idle = json!({"sites": [{"state": "sleeping"}, {"state": "failed"}], "services": []});
        assert!(!status_has_busy_services(&idle));
        let busy = json!({"sites": [], "services": [{"kind": "managed", "state": "starting"}]});
        assert!(status_has_busy_services(&busy));
        let ephemeral =
            json!({"sites": [], "services": [{"kind": "ephemeral", "state": "running"}]});
        assert!(!status_has_busy_services(&ephemeral));
    }

    #[test]
    fn systemd_upgrade_reuses_and_validates_replacements() {
        let state =
            |pid: u32, instance: &str, version: Option<&str>, build: Option<&str>| DaemonState {
                instance_id: instance.to_owned(),
                pid,
                version: version.map(str::to_owned),
                build_id: build.map(str::to_owned),
                on_demand: true,
                shared_ports: None,
                shared_gateway_port: None,
                startup_timeout_ms: None,
                listen_port_start: None,
                created_at: "2026-12-29T00:00:00.000Z".to_owned(),
            };
        let cli_version = "0.14.0";
        let current = state(10, "old", Some(cli_version), None);
        let newer = state(10, "old", Some("0.15.0"), None);
        let outdated = state(10, "old", Some("0.13.1"), None);
        let legacy = state(10, "old", None, None);
        let local = state(10, "old", Some("0.14.0+local.abcdef123456"), Some("abcdef123456"));
        let stale_local = state(10, "old", Some("0.14.0+local.abcdef123456"), Some("000000000000"));
        assert!(daemon_reusable(&current, cli_version, None));
        assert!(daemon_reusable(&newer, cli_version, None));
        assert!(!daemon_reusable(&outdated, cli_version, None));
        assert!(!daemon_reusable(&legacy, cli_version, None));
        assert!(daemon_reusable(&local, "0.14.0+local.abcdef123456", Some("abcdef123456")));
        assert!(!daemon_reusable(&stale_local, "0.14.0+local.abcdef123456", Some("abcdef123456")));

        let replacement = state(20, "new", Some(cli_version), None);
        assert!(validate_replacement_daemon(&outdated, &replacement, cli_version, None).is_ok());
        let same_pid = state(10, "new", Some(cli_version), None);
        assert!(validate_replacement_daemon(&outdated, &same_pid, cli_version, None).is_err());
        let same_instance = state(20, "old", Some(cli_version), None);
        assert!(validate_replacement_daemon(&outdated, &same_instance, cli_version, None).is_err());
        let replacement_outdated = state(20, "new", Some("0.13.1"), None);
        assert!(
            validate_replacement_daemon(&outdated, &replacement_outdated, cli_version, None)
                .is_err()
        );
        let replacement_bad_build =
            state(20, "new", Some("0.14.0+local.abcdef123456"), Some("000000000000"));
        assert!(
            validate_replacement_daemon(
                &local,
                &replacement_bad_build,
                "0.14.0+local.abcdef123456",
                Some("abcdef123456")
            )
            .is_err()
        );
    }
}
