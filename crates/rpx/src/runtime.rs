//! Service process supervisor and runtime state.
use std::io::Write as _;
#[cfg(unix)]
use std::os::unix::fs::{OpenOptionsExt as _, PermissionsExt as _};

use std::collections::{BTreeMap, HashMap, HashSet};
use std::future::Future;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex as StdMutex, PoisonError};
use std::time::{Duration, Instant, SystemTime};
use time;

use anyhow::{Context, Result, bail};
use rpx_core::machine_config::MachineConfig;
use rpx_core::registry::{
    ListenValue, ListenerProtocol, PathRewriteConfig, Persistence, PersistentServiceRecord,
    RecordKind,
};
use serde_json::{Value, json};
use tokio::io::AsyncWriteExt as _;
use tokio::io::{AsyncBufReadExt as _, AsyncReadExt as _};
use tokio::process::{Child, Command};
use tokio::sync::Mutex;

use crate::config_loader::{ConfigSource, FsConfigSource};
use crate::port_discovery::{
    DiscoveredPort, UpstreamKind, discover_child_http_ports_detailed, discover_child_listen_ports,
};
use crate::registry_store::{FsRegistryStore, RegistryStore, now_iso};
use crate::tls::LocalCa;
use crate::upstream::{
    UpstreamCandidate, candidates_for, is_decisive, is_decisive_kind, select_upstream_port,
};

/// Default start of auto-allocated upstream ports.
pub(crate) const DEFAULT_PORT_SCAN_START: u16 = 3000;

/// How long a booting site keeps looking for a better upstream.
const UPSTREAM_UPGRADE_WINDOW: Duration = Duration::from_secs(60);
/// Poll interval of the post-ready upstream watcher.
const UPSTREAM_WATCH_INTERVAL: Duration = Duration::from_secs(3);
/// How long a start waits for a pinned port to become owned by its child.
const PIN_OWNERSHIP_TIMEOUT: Duration = Duration::from_secs(60);
/// Candidate set settle window before readiness is allowed to proceed.
const UPSTREAM_SETTLE_WINDOW: Duration = Duration::from_millis(1_500);

/// Process launch description consumed by the supervisor seam.
pub(crate) struct ServiceLaunch {
    /// Program and arguments.
    pub command: Vec<String>,
    /// Working directory.
    pub cwd: String,
    /// Fully resolved environment variables.
    pub env: HashMap<String, String>,
    /// Environment keys to remove from the inherited environment.
    pub unset_env: Vec<String>,
    /// Service uid.
    pub uid: String,
}

/// Process lifecycle seam for managed services.
pub(crate) trait Supervisor: Send + Sync {
    /// Spawn a managed service process.
    ///
    /// # Errors
    ///
    /// Returns an error when the process cannot be spawned.
    fn spawn(&self, launch: &ServiceLaunch) -> Result<Child>;
    /// Terminate a managed process (and its process tree/group).
    fn terminate<'a>(
        &'a self,
        child: &'a mut Child,
    ) -> Pin<Box<dyn Future<Output = ()> + Send + 'a>>;
}

/// Default OS process supervisor.
#[derive(Debug, Clone, Copy, Default)]
pub(crate) struct TokioSupervisor;

impl Supervisor for TokioSupervisor {
    fn spawn(&self, launch: &ServiceLaunch) -> Result<Child> {
        #[cfg(unix)]
        let drop_privileges =
            crate::file_owner::spawn_privileges().map_err(|message| anyhow::anyhow!(message))?;
        #[cfg(not(unix))]
        let drop_privileges: Option<(u32, u32)> = None;
        let command = &launch.command;
        let argv: Vec<std::ffi::OsString> = if command.len() == 1 && command[0].contains(' ') {
            vec!["sh".into(), "-c".into(), command[0].clone().into()]
        } else {
            command.iter().map(std::ffi::OsString::from).collect()
        };
        let mut process = if let Some((uid, gid)) = drop_privileges {
            let executable =
                std::env::current_exe().context("resolve rpx executable for privilege drop")?;
            let mut cmd = Command::new(executable);
            cmd.arg(crate::file_owner::PRIVDROP_LAUNCH_ARG)
                .arg(uid.to_string())
                .arg(gid.to_string())
                .arg("--")
                .args(&argv);
            cmd
        } else {
            let mut cmd = Command::new(&argv[0]);
            cmd.args(&argv[1..]);
            cmd
        };
        process
            .current_dir(&launch.cwd)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .kill_on_drop(false);
        for key in &launch.unset_env {
            process.env_remove(key);
        }
        for (key, value) in &launch.env {
            process.env(key, value);
        }
        #[cfg(unix)]
        {
            use std::os::unix::process::CommandExt as _;
            process.as_std_mut().process_group(0);
        }
        process.spawn().with_context(|| {
            format!("failed to spawn service {} ({})", launch.uid, command.join(" "))
        })
    }

    fn terminate<'a>(
        &'a self,
        child: &'a mut Child,
    ) -> Pin<Box<dyn Future<Output = ()> + Send + 'a>> {
        Box::pin(async move {
            terminate_child(child).await;
        })
    }
}

/// Injectable runtime dependencies.
pub(crate) struct RuntimeDependencies {
    /// Registry persistence seam.
    pub registry: Arc<dyn RegistryStore>,
    /// Configuration loader seam.
    pub config: Arc<dyn ConfigSource>,
    /// Process lifecycle seam.
    pub supervisor: Arc<dyn Supervisor>,
}

impl RuntimeDependencies {
    /// Default filesystem-backed dependencies.
    #[must_use]
    pub(crate) fn filesystem(registry_dir: &Path) -> Self {
        Self {
            registry: Arc::new(FsRegistryStore::new(registry_dir.to_path_buf())),
            config: Arc::new(FsConfigSource),
            supervisor: Arc::new(TokioSupervisor),
        }
    }
}

/// Shared daemon runtime.
#[allow(dead_code)]
pub(crate) struct Runtime {
    /// State directory.
    pub rpx_dir: PathBuf,
    /// Registry directory.
    pub registry_dir: PathBuf,
    /// Shared TLS directory.
    pub ssl_dir: PathBuf,
    /// Bind host for shared gateway.
    pub hostname: String,
    /// Shared HTTP port (0 disabled).
    pub http_port: u16,
    /// Shared HTTPS port (0 disabled).
    pub https_port: u16,
    /// Starting port for allocation.
    pub listen_port_start: u16,
    /// Max service startup readiness wait in ms.
    pub startup_timeout_ms: u64,
    /// Verbose logging.
    pub verbose: bool,
    /// On-demand service mode.
    pub on_demand: bool,
    services: Mutex<HashMap<String, RunningService>>,
    /// Dashboard-only upstream candidates and the remembered auto choice.
    ///
    /// Kept out of `RunningService`/`ServiceStatus` on purpose: the file-control
    /// status schema is strict and predates this feature.
    upstreams: Mutex<HashMap<String, UpstreamState>>,
    /// Serializes runtime-record writes (`from`/`pid`/pin) inside the daemon.
    record_write_lock: StdMutex<()>,
    connections: Mutex<HashMap<String, Arc<AtomicU64>>>,
    /// Open WebSocket tunnels per service (TS `activeWebSockets`).
    websockets: Mutex<HashMap<String, Arc<AtomicU64>>>,
    last_activity: Mutex<HashMap<String, Arc<StdMutex<Instant>>>>,
    /// `sleepingSinceAt` values the daemon has seen for each service.
    ///
    /// The baseline patches the *disk* record when a site publishes (dropping the
    /// key) but keeps reading its in-memory entry, so the console still shows
    /// "sleeping since" for a service that is now running. Mirroring that view
    /// keeps the panel's Registration block identical while the on-disk record
    /// stays byte-identical to the baseline's.
    sleeping_stamps: StdMutex<HashMap<String, String>>,
    /// Epoch-ms companion of `last_activity`: the page shows the absolute stamp
    /// (`activity.lastAccess`), which a monotonic `Instant` cannot produce.
    last_access_ms: Mutex<HashMap<String, u64>>,
    /// UIDs with an in-flight startup; guards against duplicate spawns.
    starting: Mutex<HashSet<String>>,
    /// Pids of children that were spawned but have not reached ready yet.
    ///
    /// The baseline's supervisor tracks a site from the moment it spawns, so a
    /// `starting` site already reports a pid and the panel can sample its
    /// resources. `services` only holds published entries, so this fills the
    /// window between spawn and ready.
    spawning_pids: Mutex<HashMap<String, u32>>,
    /// Last failed on-demand boot per uid, cleared by a successful start.
    boot_failures: Mutex<HashMap<String, String>>,
    port_cursor: AtomicUsize,
    /// Monotonic boot identifier for upstream watchers.
    run_seq: AtomicU64,
    round_robin: AtomicUsize,
    /// Load-balancer pools keyed by service + `from` + config.
    upstream_pools: StdMutex<HashMap<String, Arc<crate::load_balance::UpstreamPool>>>,
    /// macOS local development DNS responder.
    dns_server: StdMutex<Option<Arc<crate::dns::DnsServer>>>,
    /// Serializes dashboard dependency edits (TS registry transaction seam).
    dependency_edits: Mutex<()>,
    /// Cached registry snapshot, invalidated by directory mtime / short TTL.
    records_cache: StdMutex<Option<RecordsCache>>,
    /// Cached machine config, invalidated by `config.json` mtime.
    machine_config_cache: StdMutex<Option<MachineConfigCache>>,
    /// Shared local CA.
    pub ca: LocalCa,
    /// URLs the dashboard management listener is reachable on, in baseline
    /// order (`localhost` first for loopback binds).
    ///
    /// The site panel links Home to the console, and the link depends on how the
    /// panel was reached: a loopback panel points at the `localhost` console URL
    /// so the browser never touches the dev CA, a LAN panel keeps the LAN URL.
    management_urls: StdMutex<Vec<String>>,
    /// Daemon log sink.
    pub log: Arc<LogSink>,
    /// Registry persistence seam.
    pub(crate) registry: Arc<dyn RegistryStore>,
    config: Arc<dyn ConfigSource>,
    supervisor: Arc<dyn Supervisor>,
}

/// How long a registry snapshot is reused before re-reading the directory.
const RECORDS_CACHE_TTL: Duration = Duration::from_secs(2);

struct RecordsCache {
    dir_mtime: Option<SystemTime>,
    loaded_at: Instant,
    records: Arc<Vec<PersistentServiceRecord>>,
}

struct MachineConfigCache {
    file_mtime: Option<SystemTime>,
    config: MachineConfig,
    warned_error: Option<String>,
}

fn poison_inner<T>(error: PoisonError<T>) -> T {
    error.into_inner()
}

#[allow(dead_code)]
struct RunningService {
    child: Child,
    port: u16,
    /// Ports handed to the child, keyed by the env var they were exported as.
    ports: Vec<(String, u16)>,
    started_at: Instant,
    active: Arc<AtomicU64>,
    log_tasks: Vec<tokio::task::JoinHandle<()>>,
    /// Identifies this boot; watchers from an older boot must not publish.
    run_id: u64,
    /// Post-ready upstream observer, aborted on stop.
    watch_task: Option<tokio::task::JoinHandle<()>>,
}

/// Runtime upstream view for one running service.
#[derive(Debug, Clone, Default)]
struct UpstreamState {
    candidates: Vec<UpstreamCandidate>,
    selected: Option<u16>,
    /// Current dashboard pin, mirrored in memory so the watcher and action
    /// handler do not depend on a cached registry read.
    pinned: Option<u16>,
    /// Last automatic choice; prevents a degraded re-scan from drifting to the
    /// lowest auxiliary port.
    auto_selected: Option<u16>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum PinOwnership {
    Owned,
    Foreign,
    Pending,
}

/// Why a dashboard upstream pin was rejected.
#[derive(Debug)]
pub(crate) enum PinUpstreamError {
    /// No service with this uid is registered.
    Unknown,
    /// The definition or the live process cannot satisfy the pin.
    Rejected(String),
}

impl std::fmt::Display for PinUpstreamError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Unknown => formatter.write_str("unknown service uid"),
            Self::Rejected(message) => formatter.write_str(message),
        }
    }
}

impl std::error::Error for PinUpstreamError {}

/// Public lifecycle state reported for a service.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum ServiceState {
    /// Process is running.
    Running,
    /// Static route active without a managed process.
    Active,
    /// Managed process stopped but the record is retained.
    Sleeping,
    /// Managed process is currently booting on demand.
    Starting,
    /// Managed process failed to boot on demand.
    Failed,
    /// Not started / no process.
    Stopped,
}

impl ServiceState {
    /// Stable JSON spelling.
    #[must_use]
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            Self::Running => "running",
            Self::Active => "active",
            Self::Sleeping => "sleeping",
            Self::Starting => "starting",
            Self::Failed => "failed",
            Self::Stopped => "stopped",
        }
    }
}

impl std::str::FromStr for ServiceState {
    type Err = String;

    /// Parse from a JSON spelling; unknown values fall back to `Stopped`.
    fn from_str(value: &str) -> Result<Self, Self::Err> {
        Ok(match value {
            "running" => Self::Running,
            "active" => Self::Active,
            "sleeping" => Self::Sleeping,
            "starting" => Self::Starting,
            "failed" => Self::Failed,
            _ => Self::Stopped,
        })
    }
}

/// Implicit-start gate returned when the `maxAutoStartServices` cap is reached.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct AutoStartGate {
    /// Configured concurrent implicit-start cap.
    pub limit: u64,
    /// Services currently running or booting.
    pub running: usize,
}

/// Error returned when an implicit proxy-triggered start is refused by the
/// `maxAutoStartServices` cap. Explicit starts (`rpx start`, dashboard action,
/// control start) bypass the gate.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct AutoStartLimitReached {
    /// Configured cap.
    pub limit: u64,
    /// Running plus booting services at refusal time.
    pub running: usize,
}

impl std::fmt::Display for AutoStartLimitReached {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            f,
            "auto-start paused: {}/{} services are already running — start this service manually",
            self.running, self.limit
        )
    }
}

impl std::error::Error for AutoStartLimitReached {}

/// Pure gate decision: `None` when the cap is disabled or not reached.
fn evaluate_gate(limit: u64, running: usize, starting: usize) -> Option<AutoStartGate> {
    if limit == 0 {
        return None;
    }
    let total = running + starting;
    if u64::try_from(total).unwrap_or(u64::MAX) >= limit {
        Some(AutoStartGate { limit, running: total })
    } else {
        None
    }
}

/// Public status view for one service.
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ServiceStatus {
    /// Service uid.
    pub uid: String,
    /// Public state (`running`, `active`, `sleeping`, `stopped`).
    pub state: ServiceState,
    /// Process id.
    pub pid: Option<u32>,
    /// Allocated upstream port.
    pub port: Option<u16>,
    /// Ports exported to the child, keyed by env var (baseline `site.ports`).
    pub ports: Vec<(String, u16)>,
    /// Dashboard-only upstream candidates (strict control schema must not see
    /// them, hence `skip`).
    #[serde(skip)]
    pub upstreams: Vec<UpstreamCandidate>,
    /// Active proxied HTTP connections.
    pub active_connections: u64,
    /// Open proxied WebSocket tunnels.
    pub active_websockets: u64,
    /// Uptime seconds.
    pub uptime_seconds: u64,
    /// Milliseconds since the last request touched this service.
    pub idle_ms: u64,
    /// Wall-clock epoch milliseconds of that same touch (TS `activity.lastAccess`).
    ///
    /// Serialized out of `/status.json` on purpose: the baseline reports it inside
    /// the per-site DTO the panel inlines, which is built separately.
    #[serde(skip)]
    pub last_access_ms: u64,
    /// Last boot failure message, when state is `failed`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

static CONSOLE_SINK: std::sync::OnceLock<Arc<LogSink>> = std::sync::OnceLock::new();

/// Route all daemon console output into this sink (baseline console tee).
pub(crate) fn install_console_sink(sink: Arc<LogSink>) {
    let _ = CONSOLE_SINK.set(sink);
}

/// Timestamped console error/warning line. Baseline tags `[warn]`/`[error]`
/// by method; stderr lines are classified by their usual `warning:` prefix.
pub(crate) fn write_console_error(text: &str) {
    let tag = if text.trim_start().starts_with("warning") { "[warn]" } else { "[error]" };
    if let Some(sink) = CONSOLE_SINK.get() {
        sink.write_line(&format!("{} {tag} {text}", now_iso()));
    }
    eprintln!("{text}");
}

/// Append-only log sink with 3-generation 5 MiB rotation.
pub(crate) struct LogSink {
    path: PathBuf,
    lock: StdMutex<()>,
    max_bytes: u64,
    keep: usize,
    enabled: bool,
}

const MAX_LOG_BYTES: u64 = 5 * 1024 * 1024;
const DEFAULT_LOG_KEEP: usize = 2;

impl LogSink {
    /// Create a log sink at `path`, honouring `RPX_DAEMON_LOG*`.
    #[must_use]
    pub(crate) fn new(path: PathBuf) -> Self {
        let enabled = std::env::var("RPX_DAEMON_LOG").ok().as_deref() != Some("0");
        let max_bytes = env_positive_u64("RPX_DAEMON_LOG_MAX_BYTES").unwrap_or(MAX_LOG_BYTES);
        let keep = env_positive_u64("RPX_DAEMON_LOG_KEEP")
            .and_then(|keep| usize::try_from(keep).ok())
            .unwrap_or(DEFAULT_LOG_KEEP)
            .max(1);
        Self { path, lock: StdMutex::new(()), max_bytes, keep, enabled }
    }

    #[cfg(test)]
    fn with_limits(path: PathBuf, max_bytes: u64, keep: usize) -> Self {
        Self { path, lock: StdMutex::new(()), max_bytes, keep: keep.max(1), enabled: true }
    }

    /// Append a line, rotating after crossing the cap (baseline `daemon-log`).
    pub(crate) fn write_line(&self, line: &str) {
        if !self.enabled {
            return;
        }
        let _guard = self.lock.lock().unwrap_or_else(PoisonError::into_inner);
        if let Some(parent) = self.path.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        let size = std::fs::metadata(&self.path).map_or(0, |meta| meta.len());
        let written = line.len() as u64 + 1;
        // Baseline rotates right before a write that would cross the cap, so an
        // oversized message still lands intact at the start of a fresh file.
        if size.saturating_add(written) > self.max_bytes {
            self.rotate();
        }
        let mut options = std::fs::OpenOptions::new();
        options.create(true).append(true);
        #[cfg(unix)]
        {
            options.mode(0o600);
        }
        let Ok(mut file) = options.open(&self.path) else {
            return;
        };
        #[cfg(unix)]
        {
            let _ = std::fs::set_permissions(&self.path, std::fs::Permissions::from_mode(0o600));
        }
        crate::file_owner::chown_to_invoking_user(&self.path);
        let _ = writeln!(file, "{line}");
    }

    fn rotate(&self) {
        if let Some(name) = self.path.file_name().and_then(|name| name.to_str()) {
            let parent = self.path.parent().unwrap_or_else(|| Path::new("."));
            for generation in (1..=self.keep).rev() {
                let source = if generation == 1 {
                    self.path.clone()
                } else {
                    parent.join(format!("{name}.{}", generation - 1))
                };
                let target = parent.join(format!("{name}.{generation}"));
                let _ = std::fs::rename(source, target);
            }
        }
        // Reopen an empty active generation, like the baseline's `openLogFile`.
        let _ = std::fs::OpenOptions::new().create(true).append(true).open(&self.path);
    }
}

fn env_positive_u64(name: &str) -> Option<u64> {
    std::env::var(name).ok()?.trim().parse::<u64>().ok().filter(|value| *value > 0)
}

impl Runtime {
    /// Create a runtime, ensuring the shared CA exists.
    ///
    /// # Errors
    ///
    /// Returns an error when the CA cannot be loaded or generated.
    #[allow(clippy::too_many_arguments, clippy::similar_names)]
    pub(crate) fn new(
        rpx_dir: PathBuf,
        registry_dir: PathBuf,
        ssl_dir: PathBuf,
        hostname: String,
        http_listen_port: u16,
        https_listen_port: u16,
        listen_port_start: u16,
        startup_timeout_ms: u64,
        verbose: bool,
        on_demand: bool,
    ) -> Result<Arc<Self>> {
        let dependencies = RuntimeDependencies::filesystem(&registry_dir);
        Self::with_dependencies(
            rpx_dir,
            registry_dir,
            ssl_dir,
            hostname,
            http_listen_port,
            https_listen_port,
            listen_port_start,
            startup_timeout_ms,
            verbose,
            on_demand,
            dependencies,
        )
    }

    /// Create a runtime with injected registry/config/supervisor seams.
    ///
    /// # Errors
    ///
    /// Returns an error when the CA cannot be loaded or generated.
    #[allow(clippy::too_many_arguments, clippy::similar_names)]
    pub(crate) fn with_dependencies(
        rpx_dir: PathBuf,
        registry_dir: PathBuf,
        ssl_dir: PathBuf,
        hostname: String,
        http_listen_port: u16,
        https_listen_port: u16,
        listen_port_start: u16,
        startup_timeout_ms: u64,
        verbose: bool,
        on_demand: bool,
        dependencies: RuntimeDependencies,
    ) -> Result<Arc<Self>> {
        std::fs::create_dir_all(&rpx_dir)
            .with_context(|| format!("failed to create {}", rpx_dir.display()))?;
        std::fs::create_dir_all(&registry_dir)
            .with_context(|| format!("failed to create {}", registry_dir.display()))?;
        let ca = crate::tls::load_or_create_shared_ca(&ssl_dir, &rpx_dir)?;
        let ca_cert = rpx_core::state::root_ca_cert_path(&ssl_dir);
        if !crate::tls::cert_is_trusted(&ca_cert) && crate::tls::ensure_root_ca_trusted(&ca_cert) {
            // Trust repair succeeded (the baseline installs the Root CA on first
            // run); hosts keep serving with the same CA so no leaf rotation.
        }
        let log = Arc::new(LogSink::new(rpx_dir.join("daemon.log")));
        Ok(Arc::new(Self {
            rpx_dir,
            registry_dir,
            ssl_dir,
            hostname,
            http_port: http_listen_port,
            https_port: https_listen_port,
            listen_port_start: if listen_port_start == 0 {
                DEFAULT_PORT_SCAN_START
            } else {
                listen_port_start
            },
            startup_timeout_ms,
            verbose,
            on_demand,
            services: Mutex::new(HashMap::new()),
            upstreams: Mutex::new(HashMap::new()),
            record_write_lock: StdMutex::new(()),
            connections: Mutex::new(HashMap::new()),
            websockets: Mutex::new(HashMap::new()),
            sleeping_stamps: StdMutex::new(HashMap::new()),
            last_activity: Mutex::new(HashMap::new()),
            last_access_ms: Mutex::new(HashMap::new()),
            starting: Mutex::new(HashSet::new()),
            spawning_pids: Mutex::new(HashMap::new()),
            boot_failures: Mutex::new(HashMap::new()),
            dependency_edits: Mutex::new(()),
            port_cursor: AtomicUsize::new(0),
            run_seq: AtomicU64::new(1),
            round_robin: AtomicUsize::new(0),
            upstream_pools: StdMutex::new(HashMap::new()),
            dns_server: StdMutex::new(None),
            records_cache: StdMutex::new(None),
            machine_config_cache: StdMutex::new(None),
            management_urls: StdMutex::new(Vec::new()),
            ca,
            log,
            registry: dependencies.registry,
            config: dependencies.config,
            supervisor: dependencies.supervisor,
        }))
    }

    /// Pid for a service, including one that is still starting.
    ///
    /// A published service reports its pid from `services`; a site that has been
    /// spawned but is not ready yet only exists in `spawning_pids`. The panel
    /// samples resources through this so a `starting` site shows a live sample
    /// instead of `-` (the baseline's supervisor tracks the entry from spawn).
    pub(crate) async fn live_pid(&self, uid: &str) -> Option<u32> {
        if let Some(running) = self.services.lock().await.get(uid) {
            return running.child.id();
        }
        self.spawning_pids.lock().await.get(uid).copied()
    }

    /// Record the management listener's URLs once it is bound.
    pub(crate) fn set_management_urls(&self, urls: Vec<String>) {
        *self.management_urls.lock().unwrap_or_else(PoisonError::into_inner) = urls;
    }

    /// Management listener URLs in baseline order.
    #[must_use]
    pub(crate) fn management_urls(&self) -> Vec<String> {
        self.management_urls.lock().unwrap_or_else(PoisonError::into_inner).clone()
    }

    /// The console URL a panel reached over `host` should link back to.
    ///
    /// Mirrors the baseline: a loopback panel links to the `localhost` console
    /// URL when the listener has one, otherwise to the first URL; falls back to
    /// the first URL for any other host.
    #[must_use]
    pub(crate) fn management_url_for(&self, host: &str) -> Option<String> {
        let urls = self.management_urls();
        let local = || urls.iter().find(|url| url.starts_with("http://localhost:")).cloned();
        if crate::net::is_loopback_bind(host) {
            local().or_else(|| urls.first().cloned())
        } else {
            urls.first().cloned()
        }
    }

    /// Log a daemon message with UTC timestamp.
    pub(crate) fn log(&self, message: impl AsRef<str>) {
        let text = format!("[info] {}", message.as_ref());
        self.log.write_line(&format!("{} {text}", now_iso()));
        println!("{text}");
    }

    /// Load registry records, cached by registry directory mtime with a short
    /// TTL so writes from other processes appear promptly.
    ///
    /// # Errors
    ///
    /// Returns an error when the registry directory cannot be read (non-NotFound
    /// I/O or parse failures are propagated rather than masked).
    pub(crate) fn records(&self) -> Result<Arc<Vec<PersistentServiceRecord>>> {
        let dir_mtime = match std::fs::metadata(&self.registry_dir) {
            Ok(meta) => meta.modified().ok(),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
            Err(error) => {
                return Err(error).with_context(|| {
                    format!("failed to read registry directory {}", self.registry_dir.display())
                });
            }
        };
        {
            let cache = self.records_cache.lock().unwrap_or_else(poison_inner);
            if let Some(cached) = &*cache
                && cached.dir_mtime == dir_mtime
                && cached.loaded_at.elapsed() < RECORDS_CACHE_TTL
            {
                return Ok(Arc::clone(&cached.records));
            }
        }
        let mut records = self.registry.read_records()?;
        {
            // Learn every stamp the disk still carries, then fill in the ones a
            // publish has since dropped — the baseline's in-memory view keeps them.
            let mut stamps = self.sleeping_stamps.lock().unwrap_or_else(poison_inner);
            for record in &mut records {
                if let Some(stamp) = &record.sleeping_since_at {
                    stamps.insert(record.uid.clone(), stamp.clone());
                } else if let Some(stamp) = stamps.get(&record.uid).cloned() {
                    record.sleeping_since_at = Some(stamp);
                }
            }
        }
        let records = Arc::new(records);
        let mut cache = self.records_cache.lock().unwrap_or_else(poison_inner);
        *cache = Some(RecordsCache {
            dir_mtime,
            loaded_at: Instant::now(),
            records: Arc::clone(&records),
        });
        Ok(records)
    }

    /// Read registry records, falling back to an empty snapshot with a warning
    /// when the read fails.
    fn records_or_default(&self) -> Arc<Vec<PersistentServiceRecord>> {
        match self.records() {
            Ok(records) => records,
            Err(error) => {
                crate::daemon_error!("warning: failed to read registry records: {error}");
                Arc::new(Vec::new())
            }
        }
    }

    /// Drop the cached registry snapshot so the next read re-scans the disk.
    fn invalidate_records_cache(&self) {
        let mut cache = self.records_cache.lock().unwrap_or_else(poison_inner);
        *cache = None;
    }

    /// Serialize dashboard dependency edits so concurrent POSTs do not lose
    /// updates or bump the generation twice from the same snapshot.
    pub(crate) async fn lock_dependency_edits(&self) -> tokio::sync::MutexGuard<'_, ()> {
        self.dependency_edits.lock().await
    }

    /// Read the registry directly from disk, bypassing the short-lived snapshot
    /// cache so a transactional dashboard edit always sees its own prior write.
    pub(crate) fn fresh_records(&self) -> Result<Vec<PersistentServiceRecord>> {
        self.registry.read_records()
    }

    /// Persist a registry record and invalidate the in-memory snapshot.
    ///
    /// # Errors
    ///
    /// Returns an error when the registry backend cannot write the record.
    pub(crate) fn write_record(&self, record: &PersistentServiceRecord) -> Result<()> {
        self.registry.write_record(record)?;
        self.invalidate_records_cache();
        Ok(())
    }

    /// Remove a registry record and invalidate the in-memory snapshot.
    ///
    /// # Errors
    ///
    /// Returns an error when the registry backend cannot remove the record.
    pub(crate) fn remove_record(&self, uid: &str) -> Result<()> {
        self.registry.remove_record(uid)?;
        self.invalidate_records_cache();
        Ok(())
    }

    /// Load the cached machine-level config (`<rpxDir>/config.json`).
    ///
    /// A missing file yields defaults; a malformed or unreadable file yields
    /// defaults after a warning that is repeated only when the error changes.
    pub(crate) fn machine_config(&self) -> MachineConfig {
        let file = self.rpx_dir.join("config.json");
        let file_mtime = std::fs::metadata(&file).and_then(|meta| meta.modified()).ok();
        {
            let cache = self.machine_config_cache.lock().unwrap_or_else(poison_inner);
            if let Some(cached) = &*cache
                && cached.file_mtime == file_mtime
            {
                return cached.config.clone();
            }
        }
        match self.config.load_machine_config(&self.rpx_dir) {
            Ok(config) => {
                let mut cache = self.machine_config_cache.lock().unwrap_or_else(poison_inner);
                *cache = Some(MachineConfigCache {
                    file_mtime,
                    config: config.clone(),
                    warned_error: None,
                });
                config
            }
            Err(error) => {
                let message = error.to_string();
                let warned_before = self
                    .machine_config_cache
                    .lock()
                    .unwrap_or_else(poison_inner)
                    .as_ref()
                    .and_then(|cached| cached.warned_error.as_deref())
                    == Some(message.as_str());
                if !warned_before {
                    crate::daemon_error!(
                        "warning: failed to load machine config ({}): {message}; using defaults",
                        file.display()
                    );
                }
                let mut cache = self.machine_config_cache.lock().unwrap_or_else(poison_inner);
                *cache = Some(MachineConfigCache {
                    file_mtime,
                    config: MachineConfig::default(),
                    warned_error: Some(message),
                });
                MachineConfig::default()
            }
        }
    }

    /// Next round-robin index.
    /// Return (and memoize) the load-balancer pool for one registry record.
    pub(crate) fn upstream_pool(
        &self,
        record: &PersistentServiceRecord,
    ) -> Option<Arc<crate::load_balance::UpstreamPool>> {
        let key = format!("{}|{:?}|{:?}", record.uid, record.from, record.load_balancer);
        if let Ok(pools) = self.upstream_pools.lock()
            && let Some(pool) = pools.get(&key)
        {
            return Some(Arc::clone(pool));
        }
        let pool = Arc::new(crate::load_balance::UpstreamPool::new(
            record.from.as_ref(),
            record.load_balancer.as_ref(),
        )?);
        if let Ok(mut pools) = self.upstream_pools.lock() {
            return Some(Arc::clone(pools.entry(key).or_insert(pool)));
        }
        Some(pool)
    }

    /// Reconcile the macOS development DNS responder and resolver files with
    /// the current registry hosts when the shared gateway is available. No-op
    /// on other platforms (the baseline only installs resolver files on macOS).
    #[cfg(target_os = "macos")]
    pub(crate) async fn sync_development_dns(&self, enabled: bool) {
        {
            use std::sync::PoisonError;
            let Ok(records) = self.records() else {
                return;
            };
            let hosts: Vec<String> = if enabled {
                records.iter().filter_map(|record| record.to.clone()).collect()
            } else {
                Vec::new()
            };
            let domains = crate::dns::managed_domains(&hosts);
            let state_path = rpx_core::state::dns_state_path(&self.rpx_dir);
            let previous = std::fs::read_to_string(&state_path)
                .ok()
                .and_then(|raw| serde_json::from_str::<rpx_core::state::DnsState>(&raw).ok());
            if domains.is_empty() {
                if let Ok(mut server) = self.dns_server.lock() {
                    *server = None;
                }
                crate::dns::teardown(&self.rpx_dir, self.verbose);
                return;
            }
            // Never hold the std MutexGuard across an await: clone the Arc out,
            // then update the domain set (or install a freshly started server)
            // after the lock has been released.
            let existing = self.dns_server.lock().unwrap_or_else(PoisonError::into_inner).clone();
            if let Some(server) = existing {
                server.set_domains(&domains).await;
            } else {
                match crate::dns::DnsServer::start(
                    domains.clone(),
                    crate::dns::default_port(),
                    self.verbose,
                )
                .await
                {
                    Ok(server) => {
                        *self.dns_server.lock().unwrap_or_else(PoisonError::into_inner) =
                            Some(Arc::new(server));
                    }
                    Err(error) => {
                        self.log(format!("failed to start development DNS: {error}"));
                        return;
                    }
                }
            }
            let basenames = crate::dns::resolver_basenames(&domains);
            let changed = previous
                .as_ref()
                .is_none_or(|state| state.domains != domains || state.resolvers != basenames);
            if !changed {
                return;
            }
            if let Some(state) = &previous {
                for stale in state.resolvers.iter().filter(|name| !basenames.contains(name)) {
                    let path = Path::new("/etc/resolver").join(stale);
                    if let Ok(content) = std::fs::read_to_string(&path)
                        && rpx_core::resolver::content_looks_like_rpx_resolver(&content)
                    {
                        let _ = std::process::Command::new("sudo")
                            .args(["-n", "rm", "-f"])
                            .arg(&path)
                            .status();
                    }
                }
            }
            if crate::dns::install_resolvers(&basenames, self.verbose) {
                let _ =
                    crate::dns::save_state(&self.rpx_dir, &domains, &basenames, std::process::id());
            }
        }
    }

    /// Spawn active health probes that are due for every registry pool.
    pub(crate) fn spawn_upstream_health_probes(&self) {
        let Ok(records) = self.records() else {
            return;
        };
        let now = Instant::now();
        for record in records.iter() {
            let Some(pool) = self.upstream_pool(record) else {
                continue;
            };
            for url in pool.due_probes(now) {
                let path = pool.probe_path().to_owned();
                let timeout = pool.probe_timeout();
                let pool = Arc::clone(&pool);
                tokio::spawn(async move {
                    probe_upstream_url(&pool, &url, &path, timeout).await;
                });
            }
        }
    }

    pub(crate) fn next_round_robin(&self, len: usize) -> usize {
        if len == 0 {
            return 0;
        }
        self.round_robin.fetch_add(1, Ordering::Relaxed) % len
    }

    /// Record that `uid` was touched just now, the way the baseline's
    /// `state.lastAccess = now()` does on every lifecycle-driving request.
    pub(crate) async fn touch_activity(&self, uid: &str) {
        {
            let mut activity = self.last_activity.lock().await;
            let entry = Arc::clone(
                activity
                    .entry(uid.to_owned())
                    .or_insert_with(|| Arc::new(StdMutex::new(Instant::now()))),
            );
            if let Ok(mut instant) = entry.lock() {
                *instant = Instant::now();
            }
        }
        self.stamp_last_access(uid).await;
    }

    /// The epoch-ms half of [`Self::touch_activity`].
    async fn stamp_last_access(&self, uid: &str) {
        let millis = SystemTime::now()
            .duration_since(SystemTime::UNIX_EPOCH)
            .map_or(0, |elapsed| u64::try_from(elapsed.as_millis()).unwrap_or(u64::MAX));
        let mut stamps = self.last_access_ms.lock().await;
        stamps.insert(uid.to_owned(), millis);
    }

    /// Track a request connection for a service; decrements on drop.
    pub(crate) async fn track_connection(self: &Arc<Self>, uid: &str) -> ConnectionGuard {
        let counter = {
            let mut connections = self.connections.lock().await;
            Arc::clone(
                connections.entry(uid.to_owned()).or_insert_with(|| Arc::new(AtomicU64::new(0))),
            )
        };
        let last_activity = {
            let mut activity = self.last_activity.lock().await;
            let entry = Arc::clone(
                activity
                    .entry(uid.to_owned())
                    .or_insert_with(|| Arc::new(StdMutex::new(Instant::now()))),
            );
            if let Ok(mut instant) = entry.lock() {
                *instant = Instant::now();
            }
            entry
        };
        counter.fetch_add(1, Ordering::Relaxed);
        self.stamp_last_access(uid).await;
        ConnectionGuard { counter, last_activity }
    }

    /// Track one open WebSocket tunnel; decrements on drop.
    pub(crate) async fn track_websocket(self: &Arc<Self>, uid: &str) -> WebSocketGuard {
        let counter = {
            let mut sockets = self.websockets.lock().await;
            Arc::clone(sockets.entry(uid.to_owned()).or_insert_with(|| Arc::new(AtomicU64::new(0))))
        };
        let last_activity = {
            let mut activity = self.last_activity.lock().await;
            let entry = Arc::clone(
                activity
                    .entry(uid.to_owned())
                    .or_insert_with(|| Arc::new(StdMutex::new(Instant::now()))),
            );
            if let Ok(mut instant) = entry.lock() {
                *instant = Instant::now();
            }
            entry
        };
        counter.fetch_add(1, Ordering::Relaxed);
        self.stamp_last_access(uid).await;
        WebSocketGuard { counter, last_activity }
    }

    /// Stop managed services whose idle timeout has elapsed with no activity.
    ///
    /// Also performs definition-level GC aligned with the TS supervisor:
    /// - `checkCwdOnIdle`: a managed record whose working directory no longer
    ///   exists is stopped and its definition removed.
    /// - `reapIdleDefinitions`: a sleeping persistent definition that has been
    ///   asleep longer than `reapIdleDefinitionsAfterMs` is removed.
    pub(crate) async fn reap_idle_services(&self) {
        let records = self.records_or_default();
        let config = self.machine_config();
        let now = Instant::now();

        // Definition GC: cwd-missing and long-idle sleeping registry entries.
        for record in records.iter() {
            if record.kind != RecordKind::Managed || record.uid.is_empty() {
                continue;
            }
            let active = self.services.lock().await.contains_key(&record.uid);
            if Self::definition_should_reap(record, &config, active, SystemTime::now()) {
                let _ = self.stop_service(&record.uid).await;
                if self.remove_record(&record.uid).is_ok() {
                    self.log(format!("reaped idle definition {}", record.uid));
                }
            }
        }

        let mut candidates = Vec::new();
        {
            let services = self.services.lock().await;
            let activity = self.last_activity.lock().await;
            for (uid, running) in services.iter() {
                if running.active.load(Ordering::Relaxed) > 0 {
                    continue;
                }
                let timeout_ms = records
                    .iter()
                    .find(|record| record.uid == *uid)
                    .and_then(|record| record.idle_timeout_ms)
                    .unwrap_or(rpx_core::config::DEFAULT_IDLE_TIMEOUT_MS);
                if timeout_ms == 0 {
                    continue;
                }
                let last = activity
                    .get(uid)
                    .and_then(|entry| entry.lock().ok().map(|instant| *instant))
                    .unwrap_or(running.started_at);
                if now.duration_since(last) >= Duration::from_millis(timeout_ms) {
                    candidates.push(uid.clone());
                }
            }
        }
        for uid in candidates {
            let _ = self.stop_service(&uid).await;
        }
        // Reap managed services whose process exited on its own.
        let mut exited = Vec::new();
        {
            let mut services = self.services.lock().await;
            let mut dead = Vec::new();
            for (uid, running) in services.iter_mut() {
                if let Ok(Some(_)) = running.child.try_wait() {
                    dead.push(uid.clone());
                }
            }
            for uid in dead {
                if let Some(running) = services.remove(&uid) {
                    for task in running.log_tasks {
                        task.abort();
                    }
                    exited.push(uid);
                }
            }
        }
        for uid in exited {
            self.forget_service_state(&uid).await;
            self.update_record_runtime(&uid, None, Some(now_iso()));
            self.log(format!("service {uid} exited; marked sleeping"));
        }
    }

    /// Whether a managed registry definition should be stopped and removed by
    /// the idle reaper: cwd missing (when enabled), or a sleeping persistent
    /// definition past the idle-definition window.
    fn definition_should_reap(
        record: &PersistentServiceRecord,
        config: &MachineConfig,
        active: bool,
        now: SystemTime,
    ) -> bool {
        let check_cwd = record.check_cwd_on_idle.unwrap_or(config.daemon.check_cwd_on_idle);
        if check_cwd {
            let Some(cwd) = record.cwd.as_deref() else {
                return false;
            };
            let exists = std::fs::metadata(cwd).is_ok_and(|meta| meta.is_dir());
            if !exists {
                // A still-running process keeps its definition; only a stopped
                // (or absent) entry is dropped, matching the TS supervisor.
                return !active;
            }
        }
        if !config.daemon.reap_idle_definitions {
            return false;
        }
        if record.persistence == Persistence::Ephemeral {
            return false;
        }
        if active {
            return false;
        }
        let Some(since) = record.sleeping_since_at.as_deref() else {
            return false;
        };
        let Ok(timestamp) =
            time::OffsetDateTime::parse(since, &time::format_description::well_known::Rfc3339)
        else {
            return false;
        };
        let slept_at = SystemTime::from(timestamp);
        let Ok(elapsed) = now.duration_since(slept_at) else {
            return false;
        };
        elapsed > Duration::from_millis(config.daemon.reap_idle_definitions_after_ms)
    }

    /// Whether a boot is in flight for this uid.
    ///
    /// The dashboard action rejects a second start/restart while one is running
    /// (`startingServices` in the baseline) instead of coalescing into it.
    pub(crate) async fn is_starting(&self, uid: &str) -> bool {
        self.starting.lock().await.contains(uid)
    }

    /// Current implicit-start gate, or `None` when the cap is disabled (0) or
    /// not reached. Counts services that are running or still booting, matching
    /// the TS `autoStartGate` contract.
    pub(crate) async fn auto_start_gate(&self) -> Option<AutoStartGate> {
        let limit = self.machine_config().daemon.max_auto_start_services;
        let running = self.services.lock().await.len();
        let starting = self.starting.lock().await.len();
        evaluate_gate(limit, running, starting)
    }

    /// List runtime status for every registered service.
    #[allow(clippy::too_many_lines)]
    pub(crate) async fn statuses(&self) -> Vec<ServiceStatus> {
        let records = self.records_or_default();
        let starting = self.starting.lock().await.clone();
        let failures = self.boot_failures.lock().await.clone();
        let services = self.services.lock().await;
        let connections = self.connections.lock().await;
        let sockets = self.websockets.lock().await;
        let activity = self.last_activity.lock().await;
        let last_access = self.last_access_ms.lock().await.clone();
        let mut statuses: Vec<ServiceStatus> = records
            .iter()
            .map(|record| {
                let active = connections
                    .get(&record.uid)
                    .map_or(0, |counter| counter.load(Ordering::Relaxed));
                let websockets =
                    sockets.get(&record.uid).map_or(0, |counter| counter.load(Ordering::Relaxed));
                // `idleMs` is the age of the last request, not of the process.
                let idle_ms = activity
                    .get(&record.uid)
                    .and_then(|instant| instant.lock().ok().map(|at| at.elapsed()))
                    .map_or(0, |elapsed| u64::try_from(elapsed.as_millis()).unwrap_or(u64::MAX));
                let last_access_ms = last_access.get(&record.uid).copied().unwrap_or(0);
                if let Some(running) = services.get(&record.uid) {
                    ServiceStatus {
                        uid: record.uid.clone(),
                        state: ServiceState::Running,
                        pid: running.child.id(),
                        port: Some(running.port),
                        ports: running.ports.clone(),
                        upstreams: Vec::new(),
                        active_connections: active,
                        active_websockets: websockets,
                        uptime_seconds: running.started_at.elapsed().as_secs(),
                        idle_ms,
                        last_access_ms,
                        error: None,
                    }
                } else if starting.contains(&record.uid) {
                    ServiceStatus {
                        uid: record.uid.clone(),
                        state: ServiceState::Starting,
                        pid: None,
                        port: None,
                        ports: Vec::new(),
                        upstreams: Vec::new(),
                        active_connections: active,
                        active_websockets: websockets,
                        uptime_seconds: 0,
                        idle_ms,
                        last_access_ms,
                        error: None,
                    }
                } else if let Some(error) = failures.get(&record.uid) {
                    ServiceStatus {
                        uid: record.uid.clone(),
                        state: ServiceState::Failed,
                        pid: None,
                        port: None,
                        ports: Vec::new(),
                        upstreams: Vec::new(),
                        active_connections: active,
                        active_websockets: websockets,
                        uptime_seconds: 0,
                        idle_ms,
                        last_access_ms,
                        error: Some(error.clone()),
                    }
                } else {
                    let state = if record.kind == RecordKind::Static {
                        ServiceState::Active
                    } else if record.persistence == Persistence::Persistent
                        || record.sleeping_since_at.is_some()
                    {
                        ServiceState::Sleeping
                    } else {
                        ServiceState::Stopped
                    };
                    ServiceStatus {
                        uid: record.uid.clone(),
                        state,
                        pid: None,
                        port: None,
                        ports: Vec::new(),
                        upstreams: Vec::new(),
                        active_connections: active,
                        active_websockets: websockets,
                        uptime_seconds: 0,
                        idle_ms,
                        last_access_ms,
                        error: None,
                    }
                }
            })
            .collect();
        {
            let upstreams = self.upstreams.lock().await;
            for status in &mut statuses {
                if let Some(state) = upstreams.get(&status.uid) {
                    status.upstreams.clone_from(&state.candidates);
                }
            }
        }
        statuses
    }

    /// Stop a service process and mark its record sleeping.
    pub(crate) async fn stop_service(&self, uid: &str) -> Result<bool> {
        let running = self.services.lock().await.remove(uid);
        let Some(mut running) = running else {
            return Ok(false);
        };
        self.supervisor.terminate(&mut running.child).await;
        if let Some(task) = running.watch_task.take() {
            task.abort();
        }
        for task in running.log_tasks {
            task.abort();
        }
        // A deliberate stop keeps the dashboard candidate list, like the
        // baseline's sleeping `SiteState`; only the process-scoped counters go.
        self.connections.lock().await.remove(uid);
        self.websockets.lock().await.remove(uid);
        self.last_activity.lock().await.remove(uid);
        self.clear_boot_failure(uid).await;
        self.mutate_runtime_record(uid, |record| {
            record.pid = None;
            record.from = None;
            record.sleeping_since_at = Some(now_iso());
        });
        self.log(format!("stopped service {uid}"));
        Ok(true)
    }

    /// Drop per-uid connection counters and activity timestamps from the maps.
    async fn forget_service_state(&self, uid: &str) {
        self.connections.lock().await.remove(uid);
        self.websockets.lock().await.remove(uid);
        self.last_activity.lock().await.remove(uid);
        self.upstreams.lock().await.remove(uid);
    }

    /// Stop every running service.
    pub(crate) async fn stop_all(self: &Arc<Self>) {
        let uids: Vec<String> = self.services.lock().await.keys().cloned().collect();
        let mut tasks = Vec::with_capacity(uids.len());
        for uid in uids {
            let runtime = Arc::clone(self);
            tasks.push(tokio::spawn(async move {
                let _ = runtime.stop_service(&uid).await;
            }));
        }
        for task in tasks {
            let _ = task.await;
        }
    }

    /// Fold a just-published child back into its durable record: `pid`, plus —
    /// for managed services — the loopback `from` address the daemon routes to.
    fn publish_record_runtime(
        &self,
        uid: &str,
        pid: Option<u32>,
        port: u16,
        managed: bool,
        path_rewrites: Option<Vec<PathRewriteConfig>>,
    ) {
        self.mutate_runtime_record(uid, |record| {
            record.pid = pid;
            record.sleeping_since_at = None;
            if managed {
                record.from = Some(serde_json::json!(format!("127.0.0.1:{port}")));
            }
            if path_rewrites.is_some() {
                record.path_rewrites = path_rewrites;
            }
        });
    }

    /// Apply a partial runtime update to the freshest registry record.
    ///
    /// The baseline's `updateRuntime` merges fields rather than replacing a
    /// stale snapshot, and a partial update that omits `pinnedUpstreamPort`
    /// keeps it. Re-reading under one lock gives the same behavior without
    /// adding a generation CAS to the storage trait.
    fn mutate_runtime_record(
        &self,
        uid: &str,
        mutate: impl FnOnce(&mut PersistentServiceRecord),
    ) -> bool {
        let _guard = self.record_write_lock.lock().unwrap_or_else(PoisonError::into_inner);
        let Ok(records) = self.registry.read_records() else {
            return false;
        };
        let Some(mut record) = records.into_iter().find(|record| record.uid == uid) else {
            return false;
        };
        mutate(&mut record);
        if self.registry.write_record(&record).is_ok() {
            self.invalidate_records_cache();
            true
        } else {
            false
        }
    }

    /// Stamp `sleepingSinceAt` on every managed definition that has none.
    ///
    /// The TS daemon does this once at startup when on-demand is enabled
    /// (`daemon.ts:798-802`): a definition that has never run still counts as
    /// sleeping from now, which is what makes idle-definition reaping and the
    /// console's "sleeping since" view agree with the baseline.
    pub(crate) fn stamp_sleeping_since_for_managed(&self, now: &str) {
        let records = self.records_or_default();
        for record in records.iter() {
            if record.kind != RecordKind::Managed || record.sleeping_since_at.is_some() {
                continue;
            }
            self.update_record_runtime(&record.uid, record.pid, Some(now.to_owned()));
        }
    }

    fn update_record_runtime(
        &self,
        uid: &str,
        pid: Option<u32>,
        sleeping_since_at: Option<String>,
    ) {
        self.mutate_runtime_record(uid, |record| {
            record.pid = pid;
            record.sleeping_since_at = sleeping_since_at;
        });
    }

    /// Ensure the record's process is running and return its upstream port.
    ///
    /// A short per-uid reservation prevents duplicate spawns of the same
    /// service; the readiness probe runs outside any held lock so slow starts
    /// do not serialize other services.
    ///
    /// # Errors
    ///
    /// Returns an error when spawning or readiness waiting fails.
    pub(crate) async fn ensure_started(
        self: &Arc<Self>,
        record: &PersistentServiceRecord,
    ) -> Result<u16> {
        if record.kind == RecordKind::Static {
            return Ok(record.upstream_port.unwrap_or(0));
        }
        if let Some(port) = self.living_port(&record.uid).await {
            return Ok(port);
        }
        let reserved = {
            let mut starting = self.starting.lock().await;
            if starting.contains(&record.uid) {
                false
            } else {
                starting.insert(record.uid.clone());
                true
            }
        };
        if !reserved {
            return self.wait_for_inflight_start(&record.uid).await;
        }
        // The baseline stamps `lastAccess` when the site's state is created, i.e.
        // as the boot starts; a panel opened mid-boot shows the boot time, not 0.
        self.touch_activity(&record.uid).await;
        let outcome = self.spawn_service(record).await;
        self.starting.lock().await.remove(&record.uid);
        self.finish_boot_attempt(&record.uid, &outcome).await;
        outcome
    }

    /// Start a service without launching its dependencies (used by the
    /// dependency bring-up tasks so the future stays finite and `Send`).
    async fn ensure_started_basic(
        self: &Arc<Self>,
        record: &PersistentServiceRecord,
    ) -> Result<u16> {
        if record.kind == RecordKind::Static {
            return Ok(record.upstream_port.unwrap_or(0));
        }
        if let Some(port) = self.living_port(&record.uid).await {
            return Ok(port);
        }
        let reserved = {
            let mut starting = self.starting.lock().await;
            if starting.contains(&record.uid) {
                false
            } else {
                starting.insert(record.uid.clone());
                true
            }
        };
        if !reserved {
            return self.wait_for_inflight_start(&record.uid).await;
        }
        let outcome = self.spawn_service_core(record).await;
        self.starting.lock().await.remove(&record.uid);
        self.finish_boot_attempt(&record.uid, &outcome).await;
        outcome
    }

    /// Spawn dependency bring-up tasks (best effort) and start the service.
    async fn spawn_service(self: &Arc<Self>, record: &PersistentServiceRecord) -> Result<u16> {
        if let Some(port) = self.living_port(&record.uid).await {
            return Ok(port);
        }
        let records = self.records_or_default();
        let latest = records
            .iter()
            .find(|item| item.uid == record.uid)
            .cloned()
            .unwrap_or_else(|| record.clone());
        for dep_uid in crate::dependency::dependency_uids(&latest, &records) {
            let Some(dep_record) = records.iter().find(|item| item.uid == dep_uid).cloned() else {
                continue;
            };
            let runtime = Arc::clone(self);
            tokio::spawn(async move {
                if let Err(error) = runtime.ensure_started_basic(&dep_record).await {
                    runtime.log(format!("dependency {dep_uid} failed to start: {error}"));
                }
            });
        }
        self.spawn_service_core(record).await
    }

    async fn finish_boot_attempt(&self, uid: &str, outcome: &Result<u16>) {
        let mut failures = self.boot_failures.lock().await;
        match outcome {
            Ok(_) => {
                failures.remove(uid);
            }
            Err(error) => {
                failures.insert(uid.to_owned(), error.to_string());
            }
        }
    }

    /// Clear a recorded boot failure (used before retrying a failed site).
    pub(crate) async fn clear_boot_failure(&self, uid: &str) {
        self.boot_failures.lock().await.remove(uid);
    }

    /// Wait for another in-flight starter to register the service.
    async fn wait_for_inflight_start(&self, uid: &str) -> Result<u16> {
        let timeout = Duration::from_millis(self.startup_timeout_ms.max(1000));
        let deadline = Instant::now() + timeout;
        loop {
            if let Some(port) = self.living_port(uid).await {
                return Ok(port);
            }
            if Instant::now() >= deadline {
                bail!("service {uid} did not become ready within {}ms", timeout.as_millis());
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    }

    #[allow(clippy::too_many_lines)]
    async fn spawn_service_core(self: &Arc<Self>, record: &PersistentServiceRecord) -> Result<u16> {
        if let Some(port) = self.living_port(&record.uid).await {
            return Ok(port);
        }
        // Refresh record from disk to pick up env/command updates.
        let latest = self
            .records()
            .ok()
            .and_then(|records| records.iter().find(|item| item.uid == record.uid).cloned())
            .unwrap_or_else(|| record.clone());
        let Some(command) = latest.command.as_ref().filter(|command| !command.is_empty()) else {
            bail!("service {} has no command", latest.uid);
        };
        let Some(cwd) = latest.cwd.as_deref().filter(|cwd| !cwd.is_empty()) else {
            bail!("service {} has no cwd", latest.uid);
        };
        if !Path::new(cwd).is_dir() {
            bail!("service {} cwd does not exist: {cwd}", latest.uid);
        }
        let fixed_upstream = latest.upstream_port;
        let self_registers = latest.self_registers.unwrap_or(false);
        let routes = record_route_plan(&latest);
        // The baseline only guesses the upstream from the process tree when the
        // definition comes from the registry, pins no port, does not register
        // its own routes, and describes exactly one route.
        let discovers_upstream = fixed_upstream.is_none() && !self_registers && routes.len() == 1;
        let mut ports: Vec<(String, u16)> = Vec::new();
        if !self_registers && !discovers_upstream {
            for route in &routes {
                if ports.iter().any(|(name, _)| *name == route.port_env) {
                    continue;
                }
                let port = match fixed_upstream {
                    Some(port) => port,
                    None => self.pick_port(route.default_port).await?,
                };
                ports.push((route.port_env.clone(), port));
            }
        }
        let injected_port = ports.first().map(|(_, port)| *port);
        // The baseline gates readiness on every route whose `readyGate` is true,
        // defaulting to the host default (`/`) route; only when no route opts in
        // does it wait for every injected port (`makeGateProbe`).
        let mut gate_ports: Vec<u16> = routes
            .iter()
            .filter(|route| route.ready_gate.unwrap_or(route.path == "/"))
            .filter_map(|route| {
                ports.iter().find(|(name, _)| *name == route.port_env).map(|(_, port)| *port)
            })
            .collect();
        if gate_ports.is_empty() {
            gate_ports.extend(ports.iter().map(|(_, port)| *port));
        }
        let records = self.records_or_default();
        let mut env = HashMap::new();
        for (name, port) in &ports {
            env.insert(name.clone(), port.to_string());
        }
        let host =
            latest.to.clone().or_else(|| latest.id.clone()).unwrap_or_else(|| latest.uid.clone());
        env.insert("RPX_SITE_HOST".to_owned(), host.clone());
        env.insert("RPX_SITE_URL".to_owned(), format!("https://{host}"));
        let mut unset_env = Vec::new();
        if let Some(extra) = &latest.env {
            let mut pre_rendered = BTreeMap::new();
            for (key, value) in extra {
                pre_rendered
                    .insert(key.clone(), render_env_template(value, &latest, injected_port));
            }
            let rendered =
                crate::dependency::render_dependency_env(&latest, &records, &pre_rendered)?;
            for (key, value) in rendered.env {
                env.insert(key, value);
            }
            unset_env = rendered.unset;
        }
        let launch = ServiceLaunch {
            command: command.clone(),
            cwd: cwd.to_owned(),
            env,
            unset_env,
            uid: latest.uid.clone(),
        };
        let mut child = self.supervisor.spawn(&launch)?;
        let pid = child.id();
        if let Some(pid) = pid {
            self.spawning_pids.lock().await.insert(latest.uid.clone(), pid);
        }
        let site_log = self.rpx_dir.join("sites").join(format!("{}.log", latest.uid));
        if let Some(parent) = site_log.parent() {
            let _ = std::fs::create_dir_all(parent);
            crate::file_owner::chown_to_invoking_user(parent);
        }
        crate::file_owner::chown_to_invoking_user(&site_log);
        let mut log_tasks = Vec::new();
        if let Some(stdout) = child.stdout.take() {
            log_tasks.push(spawn_log_reader(stdout, site_log.clone()));
        }
        if let Some(stderr) = child.stderr.take() {
            log_tasks.push(spawn_log_reader(stderr, site_log.clone()));
        }
        let active = Arc::new(AtomicU64::new(0));
        let timeout = Duration::from_millis(self.startup_timeout_ms.max(1000));
        let deadline = Instant::now() + timeout;
        // Registry-launched commands often choose their own fixed port (Vite
        // defaults to 5173 and ignores PORT). Discover the real HTTP listener
        // from the process tree instead of trusting the port we handed out.
        let mut ready_port: Option<u16> = None;
        let mut discovery_failure: Option<String> = None;
        let mut last_discovery_error: Option<String> = None;
        // `pinnedUpstreamPort` only applies to a single discovered backend;
        // fixed ports and self-registering sites have nothing to pin.
        let mut pinned = latest
            .pinned_upstream_port
            .filter(|_| latest.persistence == Persistence::Persistent)
            .filter(|_| latest.is_pinable_definition());
        let service_type = latest.service_type.clone();
        let mut discovered: Vec<DiscoveredPort> = Vec::new();
        let mut settle_deadline = Instant::now() + UPSTREAM_SETTLE_WINDOW;
        let pin_deadline = (Instant::now() + PIN_OWNERSHIP_TIMEOUT).min(deadline);
        let mut previous_key: Option<String> = None;
        let mut pin_owned = false;
        loop {
            if let Ok(Some(status)) = child.try_wait() {
                self.spawning_pids.lock().await.remove(&latest.uid);
                // Drain the pipes before reading the log: the child is gone, so
                // the readers hit EOF and flush what it wrote. Aborting them here
                // would leave `sites/<uid>.log` empty, and the panel's Logs region
                // (which replays that file) would show nothing for a crash.
                for task in log_tasks.drain(..) {
                    let _ = tokio::time::timeout(Duration::from_millis(1_000), task).await;
                }
                let tail = tail_file(&site_log, 20);
                // Baseline wording: the browser/API client sees this text.
                let _ = tail;
                let code = match status.code() {
                    Some(code) => format!(" with code {code}"),
                    None => String::new(),
                };
                bail!("process exited{code} before becoming ready");
            }
            if discovers_upstream {
                let Some(child_pid) = pid else {
                    discovery_failure = Some("spawned process has no pid".to_owned());
                    break;
                };
                if let Some(pin) = pinned {
                    let ownership = self.pin_ownership(child_pid, pin).await;
                    match ownership {
                        PinOwnership::Owned => pin_owned = true,
                        PinOwnership::Foreign => {
                            self.clear_pinned_upstream(&latest.uid, Some(pin)).await;
                            pinned = None;
                            pin_owned = false;
                            previous_key = None;
                            settle_deadline = Instant::now() + UPSTREAM_SETTLE_WINDOW;
                            continue;
                        }
                        PinOwnership::Pending if Instant::now() >= pin_deadline => {
                            self.clear_pinned_upstream(&latest.uid, Some(pin)).await;
                            pinned = None;
                            pin_owned = false;
                            previous_key = None;
                            settle_deadline = Instant::now() + UPSTREAM_SETTLE_WINDOW;
                            continue;
                        }
                        PinOwnership::Pending => {
                            // Never publish another port while the pinned one is
                            // unverified; it may still be binding.
                            previous_key = None;
                            tokio::time::sleep(Duration::from_millis(50)).await;
                            continue;
                        }
                    }
                }
                match discover_child_http_ports_detailed(child_pid).await {
                    Ok(found) => {
                        let key = found
                            .iter()
                            .map(|item| {
                                format!(
                                    "{}:{}:{}",
                                    item.port,
                                    item.kind.as_str(),
                                    if item.probed { "c" } else { "u" }
                                )
                            })
                            .collect::<Vec<_>>()
                            .join(",");
                        let confirmed: Vec<DiscoveredPort> =
                            found.iter().filter(|item| item.probed).cloned().collect();
                        let stable =
                            !confirmed.is_empty() && previous_key.as_deref() == Some(key.as_str());
                        previous_key = Some(key);
                        let decisive = is_decisive(&confirmed, service_type.as_ref());
                        if stable && (pin_owned || decisive || Instant::now() >= settle_deadline) {
                            discovered = confirmed;
                            ready_port = pinned.or_else(|| {
                                select_upstream_port(&discovered, service_type.as_ref(), None)
                            });
                            break;
                        }
                    }
                    Err(error) => {
                        last_discovery_error = Some(error.to_string());
                    }
                }
            } else if !gate_ports.is_empty() {
                let mut all_ready = true;
                for gate in &gate_ports {
                    if !dial_ready(*gate).await {
                        all_ready = false;
                        break;
                    }
                }
                if all_ready {
                    ready_port = injected_port;
                    break;
                }
            }
            if Instant::now() >= deadline {
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        // A pinned raw/TCP upstream never enters `confirmed`, so the settle
        // condition above can only be reached after the startup timeout. The
        // baseline still publishes it once ownership was proven.
        if ready_port.is_none()
            && pin_owned
            && let Some(pin) = pinned
        {
            ready_port = Some(pin);
        }
        let Some(mut port) = ready_port else {
            self.supervisor.terminate(&mut child).await;
            self.spawning_pids.lock().await.remove(&latest.uid);
            for task in log_tasks.drain(..) {
                let _ = tokio::time::timeout(Duration::from_millis(1_000), task).await;
            }
            let tail = tail_file(&site_log, 20);
            let tail = if tail.is_empty() { String::new() } else { format!(":\n{tail}") };
            let _ = tail;
            if let Some(error) = discovery_failure {
                bail!("upstream discovery failed: {error}");
            }
            if discovers_upstream {
                let seconds = timeout.as_millis().div_ceil(1000);
                let detail =
                    last_discovery_error.map_or_else(String::new, |error| format!(" ({error})"));
                bail!("did not discover an HTTP listener within {seconds}s{detail}");
            }
            let injected = injected_port.map_or_else(|| "none".to_owned(), |port| port.to_string());
            bail!("did not listen on port {injected} within {}ms", timeout.as_millis());
        };
        // Reading 2 of the port contract: the discovered port answers on the one
        // route the definition declares (`state.ports.set(routes[0].portEnv, …)`).
        let ports = if ports.is_empty() {
            routes.first().map(|route| vec![(route.port_env.clone(), port)]).unwrap_or_default()
        } else {
            ports
        };
        if injected_port.is_some_and(|injected| port != injected) {
            self.log(format!(
                "service {} discovered upstream port {port} (injected {injected_port:?})",
                latest.uid
            ));
        }
        let path_rewrites = build_path_rewrites(&routes, &ports);
        // A pin can be applied while the child is still starting. It is written
        // to the registry (after an ownership check) but this loop captured the
        // old value, so fold in the freshest pin before publishing.
        let current_pin = self.registry_pin(&latest.uid);
        if current_pin != pinned {
            match current_pin {
                Some(pin) => {
                    if let Some(child_pid) = pid
                        && self.pin_ownership(child_pid, pin).await == PinOwnership::Owned
                    {
                        pinned = Some(pin);
                        port = pin;
                    } else {
                        self.clear_pinned_upstream(&latest.uid, Some(pin)).await;
                        pinned = None;
                    }
                }
                None => {
                    pinned = None;
                }
            }
        }
        // Dashboard-only view. A fixed-route managed service still shows the
        // port it uses, but it is not editable (registration reports the fixed
        // `upstreamPort`). Discovered services keep every classified candidate.
        let upstream_state = if latest.kind == RecordKind::Managed {
            match candidates_for(&discovered, service_type.as_ref(), pinned, None) {
                Some((selected, candidates, auto_selected)) if selected == port => {
                    UpstreamState { candidates, selected: Some(selected), auto_selected, pinned }
                }
                _ => UpstreamState {
                    candidates: vec![UpstreamCandidate {
                        port,
                        kind: UpstreamKind::Other,
                        selected: true,
                        pinned: false,
                    }],
                    selected: Some(port),
                    auto_selected: None,
                    pinned,
                },
            }
        } else {
            UpstreamState::default()
        };
        let run_id = self.run_seq.fetch_add(1, Ordering::Relaxed);
        self.spawning_pids.lock().await.remove(&latest.uid);
        {
            let mut services = self.services.lock().await;
            services.insert(
                latest.uid.clone(),
                RunningService {
                    child,
                    port,
                    ports,
                    started_at: Instant::now(),
                    active: Arc::clone(&active),
                    log_tasks,
                    run_id,
                    watch_task: None,
                },
            );
        }
        if latest.kind == RecordKind::Managed {
            self.upstreams.lock().await.insert(latest.uid.clone(), upstream_state);
        }
        {
            let mut connections = self.connections.lock().await;
            connections.insert(latest.uid.clone(), active);
        }
        // `idleMs` / `activity.lastAccess` count from the last request *or the
        // start*, whichever is later (TS `site-supervisor` seeds its activity
        // stamp when the process comes up). Without this seed a service that has
        // not been proxied yet reports `0` instead of "just started".
        {
            let mut activity = self.last_activity.lock().await;
            activity
                .entry(latest.uid.clone())
                .or_insert_with(|| Arc::new(StdMutex::new(Instant::now())));
        }
        self.stamp_last_access(&latest.uid).await;
        // The baseline's `publishRuntime` folds the live child back into the
        // durable record: `from` becomes the loopback upstream and `pid` the live
        // process, so the next boot (or a CLI read) sees the same route.
        self.publish_record_runtime(
            &latest.uid,
            pid,
            port,
            latest.kind == RecordKind::Managed,
            path_rewrites,
        );
        if discovers_upstream {
            let watch_task =
                self.spawn_upstream_watcher(latest.uid.clone(), run_id, service_type.clone());
            let mut services = self.services.lock().await;
            if let Some(running) = services.get_mut(&latest.uid)
                && running.run_id == run_id
            {
                running.watch_task = Some(watch_task);
            } else {
                watch_task.abort();
            }
        }
        self.log(format!("started service {} pid={pid:?} port={port}", latest.uid));
        Ok(port)
    }

    #[allow(clippy::too_many_lines)]
    fn spawn_upstream_watcher(
        self: &Arc<Self>,
        uid: String,
        run_id: u64,
        service_type: Option<rpx_core::registry::ServiceType>,
    ) -> tokio::task::JoinHandle<()> {
        let runtime = Arc::clone(self);
        tokio::spawn(async move {
            tokio::time::sleep(UPSTREAM_WATCH_INTERVAL).await;
            if !runtime.upstream_run_is_current(&uid, run_id).await {
                return;
            }
            let watched_pin =
                runtime.upstreams.lock().await.get(&uid).and_then(|state| state.pinned);
            if let Some(pin) = watched_pin {
                let Some(pid) = runtime.live_pid(&uid).await else {
                    return;
                };
                let ownership = runtime.pin_ownership(pid, pin).await;
                if !runtime.upstream_run_is_current(&uid, run_id).await {
                    return;
                }
                if !runtime.upstream_is_pinned(&uid, Some(pin)).await {
                    return;
                }
                match ownership {
                    PinOwnership::Owned => {
                        let discovered =
                            discover_child_http_ports_detailed(pid).await.unwrap_or_default();
                        if !runtime.upstream_run_is_current(&uid, run_id).await
                            || !runtime.upstream_is_pinned(&uid, Some(pin)).await
                        {
                            return;
                        }
                        let confirmed: Vec<DiscoveredPort> =
                            discovered.into_iter().filter(|item| item.probed).collect();
                        if !confirmed.is_empty() {
                            runtime.refresh_upstream_candidates(&uid, &confirmed, Some(pin)).await;
                        }
                    }
                    PinOwnership::Foreign => {
                        if !runtime.clear_pinned_upstream(&uid, Some(pin)).await {
                            return;
                        }
                        if !runtime.upstream_run_is_current(&uid, run_id).await {
                            return;
                        }
                        let discovered =
                            discover_child_http_ports_detailed(pid).await.unwrap_or_default();
                        if !runtime.upstream_run_is_current(&uid, run_id).await
                            || !runtime.upstream_is_pinned(&uid, None).await
                        {
                            return;
                        }
                        let confirmed: Vec<DiscoveredPort> =
                            discovered.into_iter().filter(|item| item.probed).collect();
                        if confirmed.is_empty() {
                            runtime.fail_live_service(
                                &uid,
                                &format!(
                                    "pinned upstream {pin} is no longer owned and no HTTP listener was found"
                                ),
                            ).await;
                            return;
                        }
                        runtime.apply_upstreams(&uid, &confirmed, service_type.as_ref()).await;
                    }
                    PinOwnership::Pending => {}
                }
                return;
            }
            // Real clock: the baseline bounds this loop with `Date.now()`, not
            // the injected supervisor clock.
            let deadline = Instant::now() + UPSTREAM_UPGRADE_WINDOW;
            while Instant::now() < deadline {
                tokio::time::sleep(UPSTREAM_WATCH_INTERVAL).await;
                if !runtime.upstream_run_is_current(&uid, run_id).await {
                    return;
                }
                if runtime
                    .upstreams
                    .lock()
                    .await
                    .get(&uid)
                    .is_some_and(|state| state.pinned.is_some())
                {
                    return;
                }
                let Some(pid) = runtime.live_pid(&uid).await else {
                    return;
                };
                let discovered = discover_child_http_ports_detailed(pid).await.unwrap_or_default();
                if !runtime.upstream_run_is_current(&uid, run_id).await {
                    return;
                }
                if runtime
                    .upstreams
                    .lock()
                    .await
                    .get(&uid)
                    .is_some_and(|state| state.pinned.is_some())
                {
                    return;
                }
                let confirmed: Vec<DiscoveredPort> =
                    discovered.into_iter().filter(|item| item.probed).collect();
                if confirmed.is_empty() {
                    continue;
                }
                let selected =
                    runtime.upstreams.lock().await.get(&uid).and_then(|state| state.selected);
                let selected_kind = selected.and_then(|port| {
                    confirmed.iter().find(|item| item.port == port).map(|item| item.kind)
                });
                if selected_kind.is_some_and(|kind| is_decisive_kind(kind, service_type.as_ref())) {
                    runtime.refresh_upstream_candidates(&uid, &confirmed, None).await;
                    return;
                }
                if is_decisive(&confirmed, service_type.as_ref()) {
                    let previous =
                        runtime.upstreams.lock().await.get(&uid).and_then(|state| state.selected);
                    runtime.apply_upstreams(&uid, &confirmed, service_type.as_ref()).await;
                    let applied =
                        runtime.upstreams.lock().await.get(&uid).and_then(|state| state.selected);
                    if applied.is_some() && applied != previous {
                        runtime.log(format!(
                            "upstream {applied:?} replaces {previous:?} for {uid} (app appeared after boot)"
                        ));
                    }
                    return;
                }
                runtime.refresh_upstream_candidates(&uid, &confirmed, None).await;
            }
        })
    }

    /// Fail a ready service after its process lost the pinned upstream: kill
    /// the child, keep the candidate list for the panel, and leave a `failed`
    /// status with the error so the next request shows the failure splash.
    async fn fail_live_service(&self, uid: &str, error: &str) {
        let running = self.services.lock().await.remove(uid);
        if let Some(mut running) = running {
            self.supervisor.terminate(&mut running.child).await;
            running.watch_task.take();
            for task in running.log_tasks {
                task.abort();
            }
        }
        self.boot_failures.lock().await.insert(uid.to_owned(), error.to_owned());
        self.update_record_runtime(uid, None, Some(now_iso()));
        self.log(format!("site {uid} failed — {error}"));
    }

    async fn upstream_is_pinned(&self, uid: &str, pin: Option<u16>) -> bool {
        self.upstreams.lock().await.get(uid).is_some_and(|state| state.pinned == pin)
    }

    async fn upstream_run_is_current(&self, uid: &str, run_id: u64) -> bool {
        let mut services = self.services.lock().await;
        match services.get_mut(uid) {
            Some(running) if running.run_id == run_id => {
                matches!(running.child.try_wait(), Ok(None))
            }
            _ => false,
        }
    }

    /// Positive ownership proof for a dashboard pin.
    async fn pin_ownership(&self, pid: u32, pin: u16) -> PinOwnership {
        let Ok(owned) = discover_child_listen_ports(pid).await else {
            return PinOwnership::Pending;
        };
        if owned.contains(&pin) {
            return PinOwnership::Owned;
        }
        if !dial_ready(pin).await {
            return PinOwnership::Pending;
        }
        // The child may have bound the port between the scan and the
        // connectivity probe; confirm with a fresh scan before calling it
        // foreign.
        match discover_child_listen_ports(pid).await {
            Ok(again) if again.contains(&pin) => PinOwnership::Owned,
            Ok(_) => PinOwnership::Foreign,
            Err(_) => PinOwnership::Pending,
        }
    }

    fn registry_pin(&self, uid: &str) -> Option<u16> {
        self.registry
            .read_records()
            .ok()?
            .into_iter()
            .find(|record| record.uid == uid)
            .filter(|record| record.persistence == Persistence::Persistent)
            .filter(PersistentServiceRecord::is_pinable_definition)
            .and_then(|record| record.pinned_upstream_port)
    }

    /// Persist a pin clear and drop it from the runtime view. During startup
    /// there is no `UpstreamState` yet, so the registry is the only copy.
    async fn clear_pinned_upstream(&self, uid: &str, expected_pin: Option<u16>) -> bool {
        let mut cleared = false;
        {
            let mut upstreams = self.upstreams.lock().await;
            if let Some(state) = upstreams.get_mut(uid)
                && let Some(pin) = state.pinned
                && expected_pin.is_none_or(|expected| expected == pin)
            {
                state.pinned = None;
                for candidate in &mut state.candidates {
                    candidate.pinned = false;
                }
                cleared = true;
            }
        }
        let mut record_cleared = false;
        let written = self.mutate_runtime_record(uid, |record| {
            if record.pinned_upstream_port.is_some()
                && expected_pin.is_none_or(|expected| record.pinned_upstream_port == Some(expected))
            {
                record.pinned_upstream_port = None;
                record_cleared = true;
            }
        });
        written && (cleared || record_cleared)
    }

    /// Keep the candidate list current without moving the selected port.
    async fn refresh_upstream_candidates(
        &self,
        uid: &str,
        discovered: &[DiscoveredPort],
        pinned: Option<u16>,
    ) {
        let mut upstreams = self.upstreams.lock().await;
        let Some(state) = upstreams.get_mut(uid) else {
            return;
        };
        let Some(selected) = state.selected else {
            return;
        };
        if !discovered.iter().any(|item| item.port == selected) {
            return;
        }
        state.candidates = discovered
            .iter()
            .map(|item| UpstreamCandidate {
                port: item.port,
                kind: item.kind,
                selected: item.port == selected,
                pinned: pinned == Some(item.port),
            })
            .collect();
    }

    /// Switch the default route to the newly selected candidate.
    async fn apply_upstreams(
        &self,
        uid: &str,
        discovered: &[DiscoveredPort],
        service_type: Option<&rpx_core::registry::ServiceType>,
    ) {
        let applied = {
            let mut upstreams = self.upstreams.lock().await;
            let Some(state) = upstreams.get_mut(uid) else {
                return;
            };
            let effective_pin = state.pinned;
            let Some((port, candidates, auto_selected)) =
                candidates_for(discovered, service_type, effective_pin, state.auto_selected)
            else {
                return;
            };
            state.candidates = candidates;
            state.selected = Some(port);
            state.auto_selected = auto_selected;
            port
        };
        self.publish_upstream_port(uid, applied).await;
    }

    /// Point the live route at `port` and fold it into the durable record.
    async fn publish_upstream_port(&self, uid: &str, port: u16) {
        let run = {
            let mut services = self.services.lock().await;
            let Some(running) = services.get_mut(uid) else {
                return;
            };
            running.port = port;
            if let Some((_, injected)) = running.ports.first_mut() {
                *injected = port;
            }
            (running.child.id(), running.ports.clone())
        };
        if let (Some(pid), _) = run {
            self.publish_record_runtime(uid, Some(pid), port, true, None);
        }
    }

    /// Pin a discovered single-backend service to one of its ports, or clear the
    /// pin with `None` and return to automatic selection.
    ///
    /// # Errors
    ///
    /// Returns [`PinUpstreamError::Unknown`] for an unknown uid and
    /// [`PinUpstreamError::Rejected`] for a definition/live-process violation.
    #[allow(clippy::too_many_lines)]
    pub(crate) async fn pin_upstream(
        &self,
        uid: &str,
        port: Option<u16>,
    ) -> Result<(), PinUpstreamError> {
        let record = self
            .registry
            .read_records()
            .ok()
            .and_then(|records| records.into_iter().find(|record| record.uid == uid))
            .ok_or(PinUpstreamError::Unknown)?;
        if record.kind != RecordKind::Managed
            || record.persistence == Persistence::Ephemeral
            || record.generation == 0
        {
            return Err(PinUpstreamError::Rejected(
                "upstream selection requires a persistent managed service".to_owned(),
            ));
        }
        if record.upstream_port.is_some() {
            return Err(PinUpstreamError::Rejected(
                "upstream port is fixed by the service definition".to_owned(),
            ));
        }
        // A missing `routes` array is the implicit default `/` route in the
        // runtime plan, so it is one routable backend, not zero.
        let route_count = record.routes.as_ref().map_or(1, Vec::len);
        if record.self_registers == Some(true) || route_count == 0 {
            return Err(PinUpstreamError::Rejected(
                "service has no routable backend to select an upstream for".to_owned(),
            ));
        }
        if route_count > 1 {
            return Err(PinUpstreamError::Rejected(
                "upstream selection is only available for single-backend services".to_owned(),
            ));
        }
        let live_pid = {
            let services = self.services.lock().await;
            services.get(uid).and_then(|running| running.child.id())
        };
        let live_pid = match live_pid {
            Some(pid) => Some(pid),
            None => self.spawning_pids.lock().await.get(uid).copied(),
        };
        if let (Some(pid), Some(port)) = (live_pid, port) {
            let owned = discover_child_listen_ports(pid).await.map_err(|_| {
                PinUpstreamError::Rejected(format!("cannot verify ownership of port {port}"))
            })?;
            if !owned.contains(&port) {
                let list = owned.iter().map(u16::to_string).collect::<Vec<_>>().join(", ");
                return Err(PinUpstreamError::Rejected(format!(
                    "port {port} is not owned by this service (listening: {})",
                    if list.is_empty() { "none".to_owned() } else { list }
                )));
            }
        }
        self.mutate_runtime_record(uid, |record| {
            record.pinned_upstream_port = port;
            if let (Some(port), Some(pid)) = (port, live_pid) {
                record.from = Some(serde_json::json!(format!("127.0.0.1:{port}")));
                record.pid = Some(pid);
                record.sleeping_since_at = None;
            }
        });
        let persisted = self.registry.read_records().is_ok_and(|records| {
            records
                .iter()
                .find(|record| record.uid == uid)
                .is_some_and(|record| record.pinned_upstream_port == port)
        });
        if !persisted {
            return Err(PinUpstreamError::Rejected(
                "failed to persist upstream selection".to_owned(),
            ));
        }
        {
            let mut upstreams = self.upstreams.lock().await;
            if let Some(state) = upstreams.get_mut(uid) {
                state.pinned = port;
                match port {
                    Some(port) => {
                        if !state.candidates.iter().any(|candidate| candidate.port == port) {
                            state.candidates.push(UpstreamCandidate {
                                port,
                                kind: UpstreamKind::Other,
                                selected: false,
                                pinned: false,
                            });
                        }
                        for candidate in &mut state.candidates {
                            candidate.selected = candidate.port == port;
                            candidate.pinned = candidate.port == port;
                        }
                        state.selected = Some(port);
                    }
                    None => {
                        for candidate in &mut state.candidates {
                            candidate.pinned = false;
                        }
                    }
                }
            }
        }
        if port.is_none() && live_pid.is_some() {
            let mut confirmed = Vec::new();
            if let Some(pid) = live_pid {
                confirmed = discover_child_http_ports_detailed(pid)
                    .await
                    .unwrap_or_default()
                    .into_iter()
                    .filter(|candidate| candidate.probed)
                    .collect();
            }
            if !confirmed.is_empty() {
                self.apply_upstreams(uid, &confirmed, record.service_type.as_ref()).await;
            }
        }
        if let Some(port) = port
            && live_pid.is_some()
        {
            let mut services = self.services.lock().await;
            if let Some(running) = services.get_mut(uid) {
                running.port = port;
                if let Some((_, injected)) = running.ports.first_mut() {
                    *injected = port;
                }
            }
            drop(services);
        }
        self.stamp_last_access(uid).await;
        Ok(())
    }

    async fn living_port(&self, uid: &str) -> Option<u16> {
        let dead = {
            let mut services = self.services.lock().await;
            match services.get_mut(uid) {
                Some(running) => match running.child.try_wait() {
                    Ok(Some(_)) => {
                        services.remove(uid);
                        true
                    }
                    _ => return Some(running.port),
                },
                None => return None,
            }
        };
        if dead {
            self.forget_service_state(uid).await;
        }
        None
    }

    /// Resolve upstream port for a record, starting managed processes if needed.
    pub(crate) async fn upstream_port(
        self: &Arc<Self>,
        record: &PersistentServiceRecord,
    ) -> Result<u16> {
        // A managed definition's `upstreamPort` pins the port but not the boot:
        // the child still has to be started on demand (baseline `driveReadiness`
        // runs for every managed site, discovered or pinned).
        if let Some(port) = record.upstream_port.filter(|_| record.kind == RecordKind::Static) {
            return Ok(port);
        }
        if record.kind == RecordKind::Managed {
            if let Some(port) = self.living_port(&record.uid).await {
                return Ok(port);
            }
            if let Some(gate) = self.auto_start_gate().await {
                return Err(
                    AutoStartLimitReached { limit: gate.limit, running: gate.running }.into()
                );
            }
            return self.ensure_started(record).await;
        }
        let Some(from) = record
            .from
            .as_ref()
            .and_then(|value| crate::http_util::upstream_candidates(value).into_iter().next())
        else {
            bail!("service {} has no upstream", record.uid);
        };
        parse_upstream_port(&from)
            .ok_or_else(|| anyhow::anyhow!("invalid upstream address {from:?}"))
    }

    /// Scan upward from a route's `defaultPort` for a bindable port, the way
    /// the baseline's `pickPort` does before it hands a port to a child.
    async fn pick_port(&self, base: u16) -> Result<u16> {
        let base = if base < 1024 { 3000 } else { base };
        for offset in 0..200u16 {
            let Some(candidate) = base.checked_add(offset) else {
                break;
            };
            if tokio::net::TcpListener::bind(("127.0.0.1", candidate)).await.is_ok() {
                return Ok(candidate);
            }
        }
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await?;
        Ok(listener.local_addr()?.port())
    }
}

/// Build the baseline's `pathRewrites` for a multi-backend site: every route
/// other than the host default becomes a `from` prefix pointing at its own port.
fn build_path_rewrites(
    routes: &[RoutePortPlan],
    ports: &[(String, u16)],
) -> Option<Vec<PathRewriteConfig>> {
    let default_index = routes.iter().position(|route| route.path == "/").unwrap_or(0);
    let mut rewrites = Vec::new();
    for (index, route) in routes.iter().enumerate() {
        if index == default_index {
            continue;
        }
        let Some((_, port)) = ports.iter().find(|(name, _)| *name == route.port_env) else {
            continue;
        };
        rewrites.push(PathRewriteConfig {
            from: Some(route.path.clone()),
            to: Some(format!("127.0.0.1:{port}")),
            strip_prefix: Some(route.strip_prefix),
            extra: serde_json::Map::new(),
        });
    }
    (!rewrites.is_empty()).then_some(rewrites)
}

/// One route template reduced to what spawning needs: the env name its port is
/// exported as and the port to start scanning from.
#[derive(Debug, Clone)]
struct RoutePortPlan {
    port_env: String,
    default_port: u16,
    path: String,
    ready_gate: Option<bool>,
    strip_prefix: bool,
}

fn record_route_plan(record: &PersistentServiceRecord) -> Vec<RoutePortPlan> {
    let fallback = record.upstream_port.unwrap_or(3000);
    match record.routes.as_deref() {
        Some(routes) if !routes.is_empty() => routes
            .iter()
            .map(|route| RoutePortPlan {
                port_env: route.get("portEnv").and_then(Value::as_str).unwrap_or("PORT").to_owned(),
                default_port: route
                    .get("defaultPort")
                    .and_then(Value::as_u64)
                    .and_then(|value| u16::try_from(value).ok())
                    .unwrap_or(fallback),
                path: crate::gateway::normalize_path_prefix(
                    route.get("path").and_then(Value::as_str),
                ),
                ready_gate: route.get("readyGate").and_then(Value::as_bool),
                strip_prefix: route.get("stripPrefix").and_then(Value::as_bool).unwrap_or(false),
            })
            .collect(),
        _ => vec![RoutePortPlan {
            port_env: "PORT".to_owned(),
            default_port: fallback,
            path: "/".to_owned(),
            ready_gate: None,
            strip_prefix: false,
        }],
    }
}

/// Pick the upstream port from child HTTP listeners.
///
/// A single listener is authoritative; several listeners are ambiguous even if
/// one of them happens to be the port we injected, so the baseline asks for an
/// explicit `--upstream-port` instead of guessing.
fn render_env_template(
    value: &str,
    record: &PersistentServiceRecord,
    allocated_port: Option<u16>,
) -> String {
    let mut out = value.to_owned();
    if let Some(port) = allocated_port {
        out = out
            .replace("${upstreamPort}", &port.to_string())
            .replace("{{upstreamPort}}", &port.to_string());
    }
    out = out.replace("${uid}", &record.uid).replace("{{uid}}", &record.uid);
    if let Some(cwd) = record.cwd.as_deref() {
        out = out.replace("${cwd}", cwd).replace("{{cwd}}", cwd);
    }
    out
}

fn parse_upstream_port(from: &str) -> Option<u16> {
    let trimmed = from.trim();
    if trimmed.chars().all(|ch| ch.is_ascii_digit()) {
        return trimmed.parse::<u16>().ok();
    }
    let authority = trimmed
        .strip_prefix("http://")
        .or_else(|| trimmed.strip_prefix("https://"))
        .unwrap_or(trimmed)
        .split('/')
        .next()
        .unwrap_or(trimmed);
    authority.rsplit_once(':')?.1.parse::<u16>().ok()
}

/// Copy a managed process stream into its site log.
///
/// The baseline hands the child the log file descriptor itself, so the file
/// holds the process's own bytes — no `[out]`/`[err]` prefixes, no framing. The
/// panel's Logs region renders that file verbatim, so a prefix here is a visible
/// difference on every crashed service.
fn spawn_log_reader(
    stream: impl tokio::io::AsyncRead + Unpin + Send + 'static,
    path: PathBuf,
) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        let mut reader = tokio::io::BufReader::new(stream);
        let mut line = String::new();
        loop {
            line.clear();
            match reader.read_line(&mut line).await {
                Ok(0) | Err(_) => break,
                Ok(_) => {
                    if let Some(parent) = path.parent() {
                        let _ = tokio::fs::create_dir_all(parent).await;
                    }
                    if let Ok(mut file) =
                        tokio::fs::OpenOptions::new().create(true).append(true).open(&path).await
                    {
                        let _ = file.write_all(line.as_bytes()).await;
                    }
                }
            }
        }
    })
}

/// Read last `lines` lines of a file.
#[must_use]
pub(crate) fn tail_file(path: &Path, lines: usize) -> String {
    let Ok(content) = std::fs::read_to_string(path) else {
        return String::new();
    };
    let all: Vec<&str> = content.lines().collect();
    let start = all.len().saturating_sub(lines);
    all[start..].join("\n")
}

/// Terminate a child process group gracefully then forcefully.
///
/// On Unix the whole process group is signaled; on Windows `taskkill /T /F`
/// tears down the entire process tree before waiting for the handle.
/// Probe a port the child was told to use.
///
/// The dial is capped: a blackholed address (firewall drop instead of RST) would
/// otherwise hang the readiness loop past its deadline, turning a 3s startup
/// timeout into minutes.
async fn dial_ready(port: u16) -> bool {
    matches!(
        tokio::time::timeout(
            Duration::from_millis(250),
            tokio::net::TcpStream::connect(("127.0.0.1", port)),
        )
        .await,
        Ok(Ok(_))
    )
}

pub(crate) async fn terminate_child(child: &mut Child) {
    if let Ok(Some(_)) = child.try_wait() {
        return;
    }
    let pid = child.id();
    #[cfg(unix)]
    if let Some(pid) = pid
        && let Ok(pid) = i32::try_from(pid)
    {
        // Spawned services are process-group leaders (`process_group(0)`), so
        // signal the whole group directly instead of shelling out to `kill`.
        let _ = nix::sys::signal::killpg(
            nix::unistd::Pid::from_raw(pid),
            nix::sys::signal::Signal::SIGTERM,
        );
    }
    #[cfg(windows)]
    if let Some(pid) = pid {
        let _ = std::process::Command::new("taskkill")
            .args(["/T", "/F", "/PID"])
            .arg(pid.to_string())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status();
    }
    if tokio::time::timeout(Duration::from_secs(3), child.wait()).await.is_ok() {
        return;
    }
    #[cfg(unix)]
    if let Some(pid) = pid
        && let Ok(pid) = i32::try_from(pid)
    {
        let _ = nix::sys::signal::killpg(
            nix::unistd::Pid::from_raw(pid),
            nix::sys::signal::Signal::SIGKILL,
        );
    }
    // Never wait unboundedly: if group signaling failed, shutdown would
    // otherwise hang forever and skip ephemeral-record cleanup.
    let _ = tokio::time::timeout(Duration::from_secs(3), child.wait()).await;
}

/// Connection guard decrementing the active connection counter.
pub(crate) struct ConnectionGuard {
    counter: Arc<AtomicU64>,
    last_activity: Arc<StdMutex<Instant>>,
}

impl Drop for ConnectionGuard {
    fn drop(&mut self) {
        self.counter.fetch_sub(1, Ordering::Relaxed);
        if let Ok(mut instant) = self.last_activity.lock() {
            *instant = Instant::now();
        }
    }
}

/// WebSocket guard decrementing the open-tunnel counter.
pub(crate) struct WebSocketGuard {
    counter: Arc<AtomicU64>,
    last_activity: Arc<StdMutex<Instant>>,
}

impl Drop for WebSocketGuard {
    fn drop(&mut self) {
        self.counter.fetch_sub(1, Ordering::Relaxed);
        if let Ok(mut instant) = self.last_activity.lock() {
            *instant = Instant::now();
        }
    }
}

/// Build a JSON record update helper for the dashboard.
#[must_use]
fn format_http_url(protocol: &str, host: &str, port: u16) -> String {
    let host = host.trim().trim_start_matches('[').trim_end_matches(']');
    if host.contains(':') {
        format!("{protocol}://[{host}]:{port}")
    } else {
        format!("{protocol}://{host}:{port}")
    }
}

/// Resolve the public and local URLs for a service record using the same
/// rules as the dashboard and CLI output.
#[must_use]
pub(crate) fn record_urls(record: &PersistentServiceRecord) -> (Option<String>, Option<String>) {
    (public_url_for_record(record), local_url_for_record(record))
}

/// Port of the baseline `publicUrlForEntry`: hostname routes ride the shared
/// gateway over https, listener-only services are reachable on the address they
/// actually resolved. Both `resolvedAddress` and `resolvedPort` must be known —
/// the configured-but-unbound `address` is deliberately not a fallback.
pub(crate) fn public_url_for_record(record: &PersistentServiceRecord) -> Option<String> {
    if let Some(host) = record.to.as_deref().filter(|host| !host.is_empty()) {
        return Some(format!("https://{host}"));
    }
    let Some(ListenValue::Listener(listener)) = &record.listen else {
        return None;
    };
    let address = listener.resolved_address.as_deref().filter(|value| !value.is_empty())?;
    let port = listener.resolved_port?;
    let protocol = listener.protocol.as_ref().map_or("https", ListenerProtocol::as_str);
    Some(format_http_url(protocol, address, port))
}

/// Port of the baseline `localUrlForEntry`: a loopback listener *is* its own
/// local URL, so nothing is published twice; `port: 'upstream'` listeners
/// point at the child's own socket and publish nothing.
pub(crate) fn local_url_for_record(record: &PersistentServiceRecord) -> Option<String> {
    if record.to.as_deref().is_some_and(|host| !host.is_empty()) {
        return None;
    }
    let Some(ListenValue::Listener(listener)) = &record.listen else {
        return None;
    };
    if matches!(&listener.port, Some(Value::String(value)) if value == "upstream") {
        return None;
    }
    let address = listener.resolved_address.as_deref().filter(|value| !value.is_empty())?;
    let port = listener.resolved_port?;
    if crate::net::is_loopback_bind(address) {
        return None;
    }
    if let Some(local) = listener.local_address.as_deref().filter(|value| !value.is_empty()) {
        return Some(if local == "::1" {
            format!("http://[::1]:{port}")
        } else {
            format!("http://localhost:{port}")
        });
    }
    if crate::net::is_wildcard_bind(address) {
        let protocol = listener.protocol.as_ref().map_or("https", ListenerProtocol::as_str);
        return Some(format_http_url(protocol, "localhost", port));
    }
    None
}

fn dependency_state(record: &PersistentServiceRecord) -> &'static str {
    if record.kind == RecordKind::Static {
        "active"
    } else if record.persistence == Persistence::Ephemeral && record.pid.is_some() {
        "running"
    } else {
        "sleeping"
    }
}

fn edge_projection(
    alias: Option<&str>,
    target: Option<&PersistentServiceRecord>,
    selector: Option<&str>,
) -> Value {
    let mut object = serde_json::Map::new();
    object.insert(
        "alias".to_owned(),
        alias.map_or(Value::Null, |value| Value::String(value.to_owned())),
    );
    object.insert(
        "uid".to_owned(),
        target.map_or(Value::Null, |record| Value::String(record.uid.clone())),
    );
    object.insert(
        "state".to_owned(),
        Value::String(target.map_or("pending", dependency_state).to_owned()),
    );
    object.insert(
        "cwd".to_owned(),
        target.and_then(|record| record.cwd.clone()).map_or(Value::Null, Value::String),
    );
    object.insert(
        "cwdKey".to_owned(),
        target
            .and_then(|record| record.cwd_key.marker().flatten().map(str::to_owned))
            .map_or(Value::Null, Value::String),
    );
    if let Some(selector) = selector {
        object.insert("selector".to_owned(), Value::String(selector.to_owned()));
    }
    Value::Object(object)
}

/// Project a record's dependency edges/selectors for JSON output.
#[must_use]
pub(crate) fn dependency_projection(
    record: &PersistentServiceRecord,
    records: &[PersistentServiceRecord],
) -> Value {
    let mut entries = Vec::new();
    if let Some(edges) = &record.depends_on {
        for edge in edges {
            let Some(object) = edge.as_object() else { continue };
            let Some(uid) = object.get("uid").and_then(Value::as_str) else { continue };
            let alias = object.get("alias").and_then(Value::as_str);
            let target = records.iter().find(|candidate| candidate.uid == uid);
            entries.push(edge_projection(alias, target, None));
        }
    }
    if let Some(selectors) = &record.depends_on_selector {
        let edge_aliases: HashSet<&str> = record
            .depends_on
            .as_ref()
            .into_iter()
            .flatten()
            .filter_map(|edge| edge.get("alias").and_then(Value::as_str))
            .collect();
        for entry in selectors {
            let (alias, selector) = if let Some(object) = entry.as_object() {
                (
                    object.get("alias").and_then(Value::as_str),
                    object.get("selector").and_then(Value::as_str).unwrap_or(""),
                )
            } else if let Some(selector) = entry.as_str() {
                (None, selector)
            } else {
                continue;
            };
            if let Some(ref_name) = selector.strip_prefix("ref:")
                && edge_aliases.contains(alias.unwrap_or(ref_name))
            {
                continue;
            }
            let target = crate::dependency::resolve_raw_selector(records, selector);
            entries.push(edge_projection(alias, target, Some(selector)));
        }
    }
    Value::Array(entries)
}

async fn probe_upstream_url(
    pool: &crate::load_balance::UpstreamPool,
    url: &str,
    path: &str,
    timeout: Duration,
) {
    let probe = async {
        let (_, host, port) = crate::http_util::parse_upstream_origin(url)?;
        let mut stream = tokio::net::TcpStream::connect((host.as_str(), port)).await?;
        let request =
            format!("GET {path} HTTP/1.1\r\nHost: {host}:{port}\r\nConnection: close\r\n\r\n");
        stream.write_all(request.as_bytes()).await?;
        let mut byte = [0u8; 1];
        let read = stream.read(&mut byte).await?;
        anyhow::ensure!(read > 0, "upstream closed without a response");
        Ok::<(), anyhow::Error>(())
    };
    match tokio::time::timeout(timeout, probe).await {
        Ok(Ok(())) => pool.mark_success(url),
        _ => pool.mark_failure(url),
    }
}

#[cfg(test)]
pub(crate) fn service_json(
    record: &PersistentServiceRecord,
    status: Option<&ServiceStatus>,
) -> Value {
    service_json_with_records(record, status, &[])
}

pub(crate) fn service_json_with_records(
    record: &PersistentServiceRecord,
    status: Option<&ServiceStatus>,
    records: &[PersistentServiceRecord],
) -> Value {
    let mut value = serde_json::to_value(record).unwrap_or_else(|_| json!({}));
    let (public_url, local_url) = record_urls(record);
    if let Some(object) = value.as_object_mut() {
        // `pinnedUpstreamPort` is a dashboard-only runtime overlay; the file
        // control `ServiceView` schema predates it and older CLIs reject
        // unknown fields, so it must not leak into control results.
        object.remove("pinnedUpstreamPort");
        object.insert("publicUrl".to_owned(), public_url.map_or(Value::Null, Value::String));
        object.insert("localUrl".to_owned(), local_url.map_or(Value::Null, Value::String));
        object.insert("dependsOn".to_owned(), dependency_projection(record, records));
        object.insert(
            "envResolved".to_owned(),
            if records.is_empty() {
                Value::Null
            } else {
                crate::dependency::project_dependency_env(record, records).unwrap_or(Value::Null)
            },
        );
        if let Some(status) = status {
            object.insert("state".to_owned(), Value::String(status.state.as_str().to_owned()));
            object.insert("pid".to_owned(), status.pid.map_or(Value::Null, |pid| json!(pid)));
            object.insert("activeConnections".to_owned(), json!(status.active_connections));
            if let Some(port) = status.port {
                object.insert("resolvedPort".to_owned(), json!(port));
            }
            if let Some(error) = &status.error {
                object.insert("error".to_owned(), Value::String(error.clone()));
            }
        }
    }
    value
}

/// Resolve listener config from a record.
#[must_use]
#[allow(dead_code)]
pub(crate) fn record_listener(
    record: &PersistentServiceRecord,
) -> Option<&rpx_core::registry::ListenerConfig> {
    match &record.listen {
        Some(ListenValue::Listener(listener)) => Some(listener),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::registry_store::write_registry_record;
    use rpx_core::registry::{ListenerProtocol, PersistentServiceRecord};
    use rpx_storage::state::write_json_atomic;
    use std::str::FromStr;
    use tempfile::TempDir;

    fn record(uid: &str, kind: &str, persistence: &str) -> PersistentServiceRecord {
        let mut record = PersistentServiceRecord::new_managed(
            uid.to_owned(),
            "/tmp".to_owned(),
            vec!["true".to_owned()],
            "test".to_owned(),
        );
        record.kind =
            RecordKind::from_str(kind).unwrap_or_else(|_| RecordKind::Other(kind.to_owned()));
        record.persistence = Persistence::from_str(persistence)
            .unwrap_or_else(|_| Persistence::Other(persistence.to_owned()));
        record.created_at = "2026-01-01T00:00:00.000Z".to_owned();
        if kind == "static" {
            // A static record has no command/cwd/serviceType and needs an
            // upstream plus a route target, exactly like the baseline validator.
            record.command = None;
            record.cwd = None;
            record.service_type = None;
            record.from = Some(serde_json::json!("127.0.0.1:4000"));
            record.to = Some("static.test".to_owned());
        }
        record
    }

    fn runtime(dir: &TempDir) -> Arc<Runtime> {
        // Each test process gets a PID-derived 40-port slot so nextest's
        // process-per-test parallelism cannot hand two tests the same port.
        static NEXT_PORT: AtomicUsize = AtomicUsize::new(0);
        let pid_slot = 40000u16 + u16::try_from(std::process::id() % 500).expect("slot") * 40;
        let start_port =
            pid_slot + u16::try_from(NEXT_PORT.fetch_add(20, Ordering::Relaxed)).expect("offset");
        let root = dir.path();
        Runtime::new(
            root.join("rpx"),
            root.join("registry"),
            root.join("ssl"),
            "127.0.0.1".to_owned(),
            8080,
            8443,
            start_port,
            3000,
            false,
            false,
        )
        .expect("runtime")
    }

    #[tokio::test]
    async fn fixed_port_boot_reports_timeout_instead_of_hanging() {
        let dir = TempDir::new().expect("tempdir");
        let runtime = runtime(&dir);
        let mut record = record(&"f".repeat(32), "managed", "persistent");
        // Reserve then release a port so nothing answers there.
        let reserved = std::net::TcpListener::bind("127.0.0.1:0").expect("bind");
        let port = reserved.local_addr().expect("addr").port();
        drop(reserved);
        record.upstream_port = Some(port);
        record.cwd = Some(dir.path().to_string_lossy().into_owned());
        record.command = Some(vec!["sleep".to_owned(), "30".to_owned()]);
        let started = Instant::now();
        let error = runtime.ensure_started(&record).await.expect_err("no listener");
        let elapsed = started.elapsed();
        // The readiness dial is capped, so the 3s startup timeout is honoured
        // even when the child exits without ever binding the port.
        assert!(elapsed < Duration::from_secs(15), "boot took {elapsed:?}");
        assert!(error.to_string().contains(&format!("did not listen on port {port}")), "{error}");
    }

    #[test]
    fn log_sink_rotates_two_generations_and_keeps_logs_private() {
        let dir = TempDir::new().expect("tempdir");
        let path = dir.path().join("nested").join("daemon.log");
        let sink = LogSink::with_limits(path.clone(), 32, 2);
        sink.write_line("first");
        assert!(std::fs::read_to_string(&path).expect("log").contains("first"));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt as _;
            let mode = std::fs::metadata(&path).expect("meta").permissions().mode();
            assert_eq!(mode & 0o777, 0o600);
        }
        for generation in 1..=4 {
            sink.write_line(&format!("rotation-{generation} padding"));
        }
        assert!(path.with_extension("log.1").is_file());
        assert!(path.with_extension("log.2").is_file());
        assert!(!path.with_extension("log.3").exists());
        sink.write_line("after rotation");
        assert!(std::fs::read_to_string(&path).expect("log").contains("after rotation"));
    }

    #[test]
    fn console_tee_writes_tagged_warning_lines() {
        let dir = TempDir::new().expect("tempdir");
        let path = dir.path().join("daemon.log");
        install_console_sink(Arc::new(LogSink::with_limits(path.clone(), 4096, 2)));
        write_console_error("warning: broken");
        let log = std::fs::read_to_string(&path).expect("log");
        assert!(log.contains("[warn] warning: broken"), "{log}");
    }

    #[test]
    fn disabled_log_sink_writes_nothing() {
        let dir = TempDir::new().expect("tempdir");
        let path = dir.path().join("daemon.log");
        let sink = LogSink { enabled: false, ..LogSink::with_limits(path.clone(), 1024, 2) };
        sink.write_line("hidden");
        assert!(!path.exists());
    }

    #[test]
    fn tail_file_handles_missing_and_window() {
        let dir = TempDir::new().expect("tempdir");
        assert_eq!(tail_file(&dir.path().join("missing"), 5), "");
        let path = dir.path().join("log");
        std::fs::write(&path, "1\n2\n3\n4\n").expect("write");
        assert_eq!(tail_file(&path, 2), "3\n4");
        assert_eq!(tail_file(&path, 0), "");
        assert_eq!(tail_file(&path, 20), "1\n2\n3\n4");
    }

    #[test]
    fn render_env_template_replaces_all_supported_tokens() {
        let mut record = record("u", "managed", "persistent");
        record.upstream_port = Some(4567);
        record.cwd = Some("/srv/app".to_owned());
        // The freshly allocated port wins over any stored `upstream_port`.
        assert_eq!(
            render_env_template(
                "p=${upstreamPort} q={{upstreamPort}} u=${uid} v={{uid}} c=${cwd} d={{cwd}} x=${unknown}",
                &record,
                Some(8080)
            ),
            "p=8080 q=8080 u=u v=u c=/srv/app d=/srv/app x=${unknown}"
        );
        record.upstream_port = None;
        record.cwd = None;
        // Without an allocated port the token stays untouched rather than
        // silently becoming 0.
        assert_eq!(
            render_env_template("${upstreamPort} ${cwd}", &record, None),
            "${upstreamPort} ${cwd}"
        );
    }

    #[test]
    fn parse_upstream_port_handles_schemes_paths_and_invalid_values() {
        assert_eq!(parse_upstream_port("3000"), Some(3000));
        assert_eq!(parse_upstream_port("http://localhost:3100/api"), Some(3100));
        assert_eq!(parse_upstream_port("https://127.0.0.1:443/"), Some(443));
        assert_eq!(parse_upstream_port("localhost:9001"), Some(9001));
        assert_eq!(parse_upstream_port("http://localhost"), None);
        assert_eq!(parse_upstream_port("bad"), None);
        assert_eq!(parse_upstream_port("localhost:99999"), None);
    }

    #[test]
    fn service_json_merges_status_without_mutating_base_record() {
        let record = record("uid", "managed", "persistent");
        let base = service_json(&record, None);
        assert_eq!(base["uid"], "uid");
        assert!(base.get("state").is_none());
        let status = ServiceStatus {
            uid: "uid".to_owned(),
            state: ServiceState::Running,
            pid: Some(42),
            port: Some(3100),
            active_connections: 2,
            active_websockets: 0,
            uptime_seconds: 9,
            idle_ms: 0,
            ports: vec![("PORT".to_owned(), 3100)],
            upstreams: Vec::new(),
            error: None,
            last_access_ms: 0,
        };
        let merged = service_json(&record, Some(&status));
        assert_eq!(merged["state"], "running");
        assert_eq!(merged["pid"], 42);
        assert_eq!(merged["activeConnections"], 2);
        assert_eq!(merged["resolvedPort"], 3100);
        let sleeping = ServiceStatus {
            uid: "uid".to_owned(),
            state: ServiceState::Sleeping,
            pid: None,
            port: None,
            active_connections: 0,
            active_websockets: 0,
            uptime_seconds: 0,
            idle_ms: 0,
            ports: Vec::new(),
            upstreams: Vec::new(),
            error: None,
            last_access_ms: 0,
        };
        let merged = service_json(&record, Some(&sleeping));
        assert!(merged["pid"].is_null());
        assert!(merged.get("resolvedPort").is_none());
        assert!(record_listener(&record).is_none());
    }

    #[test]
    fn round_robin_and_listener_helpers() {
        let dir = TempDir::new().expect("tempdir");
        let runtime = runtime(&dir);
        assert_eq!(runtime.next_round_robin(0), 0);
        assert_eq!(runtime.next_round_robin(3), 0);
        assert_eq!(runtime.next_round_robin(3), 1);
        assert_eq!(runtime.next_round_robin(3), 2);
        assert_eq!(runtime.next_round_robin(3), 0);
        let mut record = record("uid", "managed", "persistent");
        record.listen = Some(ListenValue::Listener(rpx_core::registry::ListenerConfig {
            protocol: Some(ListenerProtocol::Http),
            address: Some("127.0.0.1".to_owned()),
            resolved_address: Some("127.0.0.1".to_owned()),
            resolved_port: Some(9001),
            ..rpx_core::registry::ListenerConfig::default()
        }));
        let listener = record_listener(&record).expect("listener");
        assert_eq!(listener.resolved_port, Some(9001));
    }

    #[tokio::test]
    async fn track_connection_increments_and_decrements() {
        let dir = TempDir::new().expect("tempdir");
        let runtime = runtime(&dir);
        let guard = runtime.track_connection("u").await;
        assert_eq!(
            runtime.connections.lock().await.get("u").expect("counter").load(Ordering::Relaxed),
            1
        );
        let second = runtime.track_connection("u").await;
        assert_eq!(
            runtime.connections.lock().await.get("u").expect("counter").load(Ordering::Relaxed),
            2
        );
        drop(guard);
        drop(second);
        assert_eq!(
            runtime.connections.lock().await.get("u").expect("counter").load(Ordering::Relaxed),
            0
        );
    }

    #[tokio::test]
    async fn track_websocket_uses_its_own_counter() {
        let dir = TempDir::new().expect("tempdir");
        let runtime = runtime(&dir);
        let websocket = runtime.track_websocket("u").await;
        assert_eq!(
            runtime.websockets.lock().await.get("u").expect("counter").load(Ordering::Relaxed),
            1
        );
        assert!(
            runtime.connections.lock().await.get("u").is_none(),
            "a tunnel must not be counted as an HTTP request"
        );
        drop(websocket);
        assert_eq!(
            runtime.websockets.lock().await.get("u").expect("counter").load(Ordering::Relaxed),
            0
        );
    }

    #[tokio::test]
    async fn statuses_cover_static_persistent_and_ephemeral_records() {
        let dir = TempDir::new().expect("tempdir");
        let runtime = runtime(&dir);
        for record in [
            record("00000000000000000000000000000001", "static", "persistent"),
            record("00000000000000000000000000000002", "managed", "persistent"),
            record("00000000000000000000000000000003", "managed", "ephemeral"),
        ] {
            write_registry_record(&runtime.registry_dir, &record).expect("write");
        }
        let statuses = runtime.statuses().await;
        assert_eq!(statuses.len(), 3);
        let state = |uid: &str| statuses.iter().find(|s| s.uid == uid).expect("status").state;
        assert_eq!(state("00000000000000000000000000000001"), ServiceState::Active);
        assert_eq!(state("00000000000000000000000000000002"), ServiceState::Sleeping);
        assert_eq!(state("00000000000000000000000000000003"), ServiceState::Stopped);
    }

    #[tokio::test]
    async fn ensure_started_rejects_missing_command_cwd_and_bad_directory() {
        let dir = TempDir::new().expect("tempdir");
        let runtime = runtime(&dir);
        let mut record = record("u", "managed", "persistent");
        record.command = None;
        assert!(
            runtime
                .ensure_started(&record)
                .await
                .expect_err("command")
                .to_string()
                .contains("no command")
        );
        record.command = Some(vec!["sleep".to_owned(), "30".to_owned()]);
        record.cwd = None;
        assert!(
            runtime.ensure_started(&record).await.expect_err("cwd").to_string().contains("no cwd")
        );
        record.cwd = Some(dir.path().join("missing").to_string_lossy().into_owned());
        assert!(
            runtime
                .ensure_started(&record)
                .await
                .expect_err("dir")
                .to_string()
                .contains("does not exist")
        );
    }

    #[tokio::test]
    async fn ensure_started_reports_early_exit_with_output_tail() {
        let dir = TempDir::new().expect("tempdir");
        let runtime = runtime(&dir);
        let mut record = record("early", "managed", "persistent");
        record.cwd = Some(dir.path().to_string_lossy().into_owned());
        record.command = Some(vec!["sh -c 'echo boom >&2; exit 3'".to_owned()]);
        let reserved = std::net::TcpListener::bind("127.0.0.1:0").expect("bind");
        record.upstream_port = Some(reserved.local_addr().expect("addr").port());
        drop(reserved);
        let error = runtime.ensure_started(&record).await.expect_err("early exit");
        // Baseline wording (`site-supervisor.onProcessExit`).
        assert_eq!(error.to_string(), "process exited with code 3 before becoming ready");
        let sleep = tokio::time::sleep(Duration::from_millis(50));
        tokio::pin!(sleep);
        let mut tail = String::new();
        for _ in 0..10 {
            if tail.contains("boom") {
                break;
            }
            tokio::select! {
                () = &mut sleep => {},
                () = tokio::time::sleep(Duration::from_millis(20)) => {}
            }
            tail = tail_file(&runtime.rpx_dir.join("sites").join("early.log"), 20);
        }
        assert!(tail.contains("boom"), "tail was {tail:?}");
    }

    #[test]
    fn select_discovered_port_prefers_the_app_backend_over_an_auxiliary_listener() {
        let candidates = vec![
            DiscoveredPort { port: 3000, kind: UpstreamKind::Other, probed: true },
            DiscoveredPort { port: 5173, kind: UpstreamKind::Web, probed: true },
        ];
        assert_eq!(
            select_upstream_port(&candidates, Some(&rpx_core::registry::ServiceType::Web), None),
            Some(5173)
        );
        assert_eq!(
            select_upstream_port(&candidates, Some(&rpx_core::registry::ServiceType::Api), None),
            Some(3000)
        );
    }

    #[cfg(any(target_os = "linux", target_os = "macos"))]
    #[tokio::test]
    async fn ensure_started_discovers_fixed_child_port_when_port_env_is_ignored() {
        let dir = TempDir::new().expect("tempdir");
        let runtime = runtime(&dir);
        let reserved = std::net::TcpListener::bind("127.0.0.1:0").expect("bind");
        let child_port = reserved.local_addr().expect("addr").port();
        drop(reserved);
        let uid = "f".repeat(32);
        let mut record = record(&uid, "managed", "persistent");
        record.cwd = Some(dir.path().to_string_lossy().into_owned());
        record.command =
            Some(vec![format!("python3 -m http.server {child_port} --bind 127.0.0.1")]);
        write_registry_record(&runtime.registry_dir, &record).expect("write");
        let port = runtime.ensure_started(&record).await.expect("start");
        assert_eq!(port, child_port);
        assert_ne!(port, runtime.listen_port_start);
        let status = runtime.statuses().await.into_iter().find(|s| s.uid == uid).expect("status");
        assert_eq!(status.port, Some(child_port));
        assert!(runtime.stop_service(&uid).await.expect("stop"));
    }

    #[tokio::test]
    async fn managed_service_starts_serves_and_stops() {
        let dir = TempDir::new().expect("tempdir");
        let runtime = runtime(&dir);
        let web_uid = "a".repeat(32);
        let mut record = record(&web_uid, "managed", "persistent");
        record.cwd = Some(dir.path().to_string_lossy().into_owned());
        // A fixed upstream port is the only case where the child is told which
        // port to use; the discovered path leaves the choice to the child.
        let reserved = std::net::TcpListener::bind("127.0.0.1:0").expect("bind");
        let fixed_port = reserved.local_addr().expect("addr").port();
        drop(reserved);
        record.upstream_port = Some(fixed_port);
        record.command = Some(vec!["python3 -m http.server \"$PORT\" --bind 127.0.0.1".to_owned()]);
        write_registry_record(&runtime.registry_dir, &record).expect("write");
        let port = runtime.ensure_started(&record).await.expect("start");
        assert_eq!(port, fixed_port);
        assert_eq!(runtime.ensure_started(&record).await.expect("reuse"), port);
        assert_eq!(runtime.upstream_port(&record).await.expect("port"), port);
        let status =
            runtime.statuses().await.into_iter().find(|s| s.uid == web_uid).expect("status");
        assert_eq!(status.state, ServiceState::Running);
        assert_eq!(status.port, Some(port));
        assert!(status.pid.is_some());
        let record_on_disk = runtime
            .records()
            .expect("records")
            .iter()
            .find(|r| r.uid == web_uid)
            .cloned()
            .expect("rec");
        assert!(record_on_disk.pid.is_some());
        assert!(runtime.stop_service(&web_uid).await.expect("stop"));
        assert!(!runtime.stop_service(&web_uid).await.expect("stop again"));
        let record_on_disk = runtime
            .records()
            .expect("records")
            .iter()
            .find(|r| r.uid == web_uid)
            .cloned()
            .expect("rec");
        assert!(record_on_disk.pid.is_none());
        assert!(record_on_disk.sleeping_since_at.is_some());
    }

    #[tokio::test]
    async fn reap_idle_services_sleeps_after_timeout_and_reaps_exited_processes() {
        let dir = TempDir::new().expect("tempdir");
        let runtime = runtime(&dir);
        let idle_uid = "b".repeat(32);
        let mut record = record(&idle_uid, "managed", "persistent");
        record.cwd = Some(dir.path().to_string_lossy().into_owned());
        let reserved = std::net::TcpListener::bind("127.0.0.1:0").expect("bind");
        record.upstream_port = Some(reserved.local_addr().expect("addr").port());
        drop(reserved);
        record.command = Some(vec!["python3 -m http.server \"$PORT\" --bind 127.0.0.1".to_owned()]);
        record.idle_timeout_ms = Some(40);
        write_registry_record(&runtime.registry_dir, &record).expect("write");
        runtime.ensure_started(&record).await.expect("start");
        tokio::time::sleep(Duration::from_millis(80)).await;
        runtime.reap_idle_services().await;
        assert_eq!(
            runtime.statuses().await.into_iter().find(|s| s.uid == idle_uid).expect("status").state,
            ServiceState::Sleeping
        );
        let record = runtime
            .records()
            .expect("records")
            .iter()
            .find(|r| r.uid == idle_uid)
            .cloned()
            .expect("rec");
        assert!(record.sleeping_since_at.is_some());

        let mut oneshot = record.clone();
        oneshot.uid = "c".repeat(32);
        oneshot.idle_timeout_ms = Some(0);
        oneshot.command = Some(vec!["sleep 0.2".to_owned()]);
        write_registry_record(&runtime.registry_dir, &oneshot).expect("write");
        let _ = runtime.ensure_started(&oneshot).await;
        runtime.reap_idle_services().await;
    }

    #[tokio::test]
    async fn upstream_port_resolves_from_fixed_record_and_from_urls() {
        let dir = TempDir::new().expect("tempdir");
        let runtime = runtime(&dir);
        // A pinned `upstreamPort` is a static-route shortcut for static routes.
        // Managed definitions boot on demand instead (`driveReadiness`), which
        // the `runtime-fixed-upstream-async-boot` / `api-startup-failure-json`
        // parity cases exercise end to end.
        let mut record = record(&"d".repeat(32), "static", "persistent");
        record.upstream_port = Some(9001);
        assert_eq!(runtime.upstream_port(&record).await.expect("fixed"), 9001);
        record.upstream_port = None;
        record.kind = RecordKind::Other("proxy".to_owned());
        record.from = Some(serde_json::json!("http://127.0.0.1:9002/path"));
        assert_eq!(runtime.upstream_port(&record).await.expect("from"), 9002);
        record.from = Some(serde_json::json!("bad"));
        assert!(runtime.upstream_port(&record).await.is_err());
        record.from = None;
        assert!(runtime.upstream_port(&record).await.is_err());
        let mut static_record = record.clone();
        static_record.kind = RecordKind::Static;
        static_record.upstream_port = None;
    }

    #[test]
    fn runtime_uses_injected_registry_config_and_supervisor_seams() {
        use crate::config_loader::LoadedProjectConfig;

        struct FakeRegistry;
        impl RegistryStore for FakeRegistry {
            fn read_records(&self) -> Result<Vec<PersistentServiceRecord>> {
                Ok(Vec::new())
            }
            fn write_record(&self, _record: &PersistentServiceRecord) -> Result<()> {
                Ok(())
            }
            fn remove_record(&self, _uid: &str) -> Result<bool> {
                Ok(false)
            }
        }
        struct FakeConfig;
        impl ConfigSource for FakeConfig {
            fn load_machine_config(&self, _rpx_dir: &Path) -> Result<MachineConfig> {
                let mut config = MachineConfig::default();
                config.daemon.http_port = 45678;
                Ok(config)
            }
            fn discover_project_config(&self, _cwd: &Path) -> Result<PathBuf> {
                bail!("unused discover")
            }
            fn load_project_config(&self, _path: &Path) -> Result<LoadedProjectConfig> {
                bail!("unused load")
            }
        }
        struct FakeSupervisor;
        impl Supervisor for FakeSupervisor {
            fn spawn(&self, _launch: &ServiceLaunch) -> Result<Child> {
                bail!("unexpected spawn")
            }
            fn terminate<'a>(
                &'a self,
                _child: &'a mut Child,
            ) -> Pin<Box<dyn Future<Output = ()> + Send + 'a>> {
                Box::pin(async {})
            }
        }

        let dir = TempDir::new().expect("tempdir");
        let root = dir.path();
        let runtime = Runtime::with_dependencies(
            root.join("rpx"),
            root.join("registry"),
            root.join("ssl"),
            "127.0.0.1".to_owned(),
            0,
            0,
            41000,
            500,
            false,
            false,
            RuntimeDependencies {
                registry: Arc::new(FakeRegistry),
                config: Arc::new(FakeConfig),
                supervisor: Arc::new(FakeSupervisor),
            },
        )
        .expect("runtime");
        assert_eq!(runtime.machine_config().daemon.http_port, 45678);
        assert!(runtime.records().expect("records").is_empty());
    }

    fn write_machine_config(
        runtime: &Runtime,
        mutate: impl FnOnce(&mut serde_json::Map<String, Value>),
    ) {
        std::fs::create_dir_all(&runtime.rpx_dir).expect("rpx dir");
        let mut daemon = serde_json::Map::new();
        mutate(&mut daemon);
        let mut root = serde_json::Map::new();
        root.insert("daemon".to_owned(), Value::Object(daemon));
        write_json_atomic(&runtime.rpx_dir.join("config.json"), &Value::Object(root))
            .expect("config");
    }

    fn records_uids(runtime: &Runtime) -> Vec<String> {
        runtime.records().expect("records").iter().map(|record| record.uid.clone()).collect()
    }

    #[tokio::test]
    async fn reap_definition_removes_record_with_missing_cwd_when_enabled() {
        let dir = TempDir::new().expect("tempdir");
        let runtime = runtime(&dir);
        write_machine_config(&runtime, |daemon| {
            daemon.insert("checkCwdOnIdle".into(), json!(true));
            daemon.insert("reapIdleDefinitions".into(), json!(false));
            daemon.insert("maxAutoStartServices".into(), json!(0));
        });

        let mut kept = record(&"e".repeat(32), "managed", "persistent");
        kept.cwd = Some(dir.path().to_string_lossy().into_owned());
        write_registry_record(&runtime.registry_dir, &kept).expect("write");

        let mut gone = record(&"f".repeat(32), "managed", "persistent");
        gone.cwd = Some(dir.path().join("does-not-exist").to_string_lossy().into_owned());
        write_registry_record(&runtime.registry_dir, &gone).expect("write");

        runtime.reap_idle_services().await;
        let uids = records_uids(&runtime);
        assert!(uids.contains(&kept.uid));
        assert!(!uids.contains(&gone.uid));
    }

    #[tokio::test]
    async fn reap_definition_removes_long_sleeping_persistent_record() {
        let dir = TempDir::new().expect("tempdir");
        let runtime = runtime(&dir);
        write_machine_config(&runtime, |daemon| {
            daemon.insert("checkCwdOnIdle".into(), json!(false));
            daemon.insert("reapIdleDefinitions".into(), json!(true));
            daemon.insert("reapIdleDefinitionsAfterMs".into(), json!(60_000));
            daemon.insert("maxAutoStartServices".into(), json!(0));
        });

        let old_ts = (time::OffsetDateTime::now_utc() - time::Duration::hours(1))
            .format(&time::format_description::well_known::Rfc3339)
            .expect("format");
        let recent_ts = time::OffsetDateTime::now_utc()
            .format(&time::format_description::well_known::Rfc3339)
            .expect("format");

        let mut old = record(&"a".repeat(32), "managed", "persistent");
        old.sleeping_since_at = Some(old_ts.clone());
        write_registry_record(&runtime.registry_dir, &old).expect("write");

        let mut recent = record(&"b".repeat(32), "managed", "persistent");
        recent.sleeping_since_at = Some(recent_ts);
        write_registry_record(&runtime.registry_dir, &recent).expect("write");

        let mut ephemeral = record(&"c".repeat(32), "managed", "ephemeral");
        ephemeral.sleeping_since_at = Some(old_ts.clone());
        write_registry_record(&runtime.registry_dir, &ephemeral).expect("write");

        runtime.reap_idle_services().await;
        let uids = records_uids(&runtime);
        assert!(!uids.contains(&old.uid));
        assert!(uids.contains(&recent.uid));
        assert!(uids.contains(&ephemeral.uid));
    }

    #[test]
    fn auto_start_gate_disabled_or_below_cap_is_none_reached_when_full() {
        // 0 disables the cap.
        assert!(evaluate_gate(0, 4, 0).is_none());
        // Below the cap: running + starting below limit.
        assert!(evaluate_gate(2, 1, 0).is_none());
        // Reached: running alone at the limit.
        assert_eq!(evaluate_gate(2, 2, 0), Some(AutoStartGate { limit: 2, running: 2 }));
        // Reached when running + starting meet the limit.
        assert_eq!(evaluate_gate(2, 1, 1), Some(AutoStartGate { limit: 2, running: 2 }));
    }

    #[test]
    fn path_rewrites_follow_the_host_default_and_route_order() {
        let routes = vec![
            RoutePortPlan {
                port_env: "PORT_API".to_owned(),
                default_port: 3001,
                path: "/api".to_owned(),
                ready_gate: Some(true),
                strip_prefix: true,
            },
            RoutePortPlan {
                port_env: "PORT".to_owned(),
                default_port: 3000,
                path: "/".to_owned(),
                ready_gate: None,
                strip_prefix: false,
            },
            RoutePortPlan {
                port_env: "PORT_DOCS".to_owned(),
                default_port: 3002,
                path: "/docs".to_owned(),
                ready_gate: Some(false),
                strip_prefix: false,
            },
        ];
        let ports = vec![
            ("PORT_API".to_owned(), 4101),
            ("PORT".to_owned(), 4100),
            ("PORT_DOCS".to_owned(), 4102),
        ];
        let rewrites = build_path_rewrites(&routes, &ports).expect("rewrites");
        assert_eq!(rewrites.len(), 2);
        assert_eq!(rewrites[0].from.as_deref(), Some("/api"));
        assert_eq!(rewrites[0].to.as_deref(), Some("127.0.0.1:4101"));
        assert_eq!(rewrites[0].strip_prefix, Some(true));
        assert_eq!(rewrites[1].from.as_deref(), Some("/docs"));
        assert_eq!(rewrites[1].to.as_deref(), Some("127.0.0.1:4102"));
        assert_eq!(rewrites[1].strip_prefix, Some(false));
    }

    #[test]
    fn path_rewrites_are_absent_for_a_single_default_route() {
        let routes = vec![RoutePortPlan {
            port_env: "PORT".to_owned(),
            default_port: 3000,
            path: "/".to_owned(),
            ready_gate: None,
            strip_prefix: false,
        }];
        let ports = vec![("PORT".to_owned(), 4100)];
        assert!(build_path_rewrites(&routes, &ports).is_none());
    }

    #[tokio::test]
    async fn clear_pinned_upstream_works_before_runtime_state_exists() {
        let dir = TempDir::new().expect("tempdir");
        let runtime = runtime(&dir);
        let uid = "a".repeat(32);
        let mut record = record(&uid, "managed", "persistent");
        record.pinned_upstream_port = Some(4100);
        write_registry_record(&runtime.registry_dir, &record).expect("write");

        assert!(runtime.clear_pinned_upstream(&uid, Some(4100)).await);
        let records = runtime.records_or_default();
        let stored = records.iter().find(|item| item.uid == uid).expect("stored");
        assert_eq!(stored.pinned_upstream_port, None);
        assert!(!runtime.clear_pinned_upstream(&uid, Some(4100)).await);
    }

    #[tokio::test]
    async fn pin_upstream_persists_clears_and_enforces_definition_rules() {
        let dir = TempDir::new().expect("tempdir");
        let runtime = runtime(&dir);
        let uid = "9".repeat(32);
        assert!(matches!(
            runtime.pin_upstream(&uid, Some(4100)).await,
            Err(PinUpstreamError::Unknown)
        ));
        let mut record = record(&uid, "managed", "persistent");
        record.routes = Some(vec![serde_json::json!({"path": "/", "portEnv": "PORT"})]);
        write_registry_record(&runtime.registry_dir, &record).expect("write");

        runtime.pin_upstream(&uid, Some(4100)).await.expect("pin");
        let records = runtime.records_or_default();
        let stored = records.iter().find(|item| item.uid == uid).expect("stored");
        assert_eq!(stored.pinned_upstream_port, Some(4100));

        runtime.pin_upstream(&uid, None).await.expect("clear");
        let records = runtime.records_or_default();
        let stored = records.iter().find(|item| item.uid == uid).expect("stored");
        assert_eq!(stored.pinned_upstream_port, None);

        record.upstream_port = Some(4100);
        write_registry_record(&runtime.registry_dir, &record).expect("write fixed");
        assert!(matches!(
            runtime.pin_upstream(&uid, Some(4101)).await,
            Err(PinUpstreamError::Rejected(message)) if message.contains("fixed")
        ));

        record.upstream_port = None;
        record.routes = Some(vec![
            serde_json::json!({"path": "/", "portEnv": "PORT"}),
            serde_json::json!({"path": "/api", "portEnv": "API"}),
        ]);
        write_registry_record(&runtime.registry_dir, &record).expect("write multi");
        assert!(matches!(
            runtime.pin_upstream(&uid, Some(4101)).await,
            Err(PinUpstreamError::Rejected(message)) if message.contains("single-backend")
        ));

        record.routes = Some(vec![serde_json::json!({"path": "/", "portEnv": "PORT"})]);
        record.self_registers = Some(true);
        write_registry_record(&runtime.registry_dir, &record).expect("write self");
        assert!(matches!(
            runtime.pin_upstream(&uid, Some(4101)).await,
            Err(PinUpstreamError::Rejected(message)) if message.contains("routable")
        ));

        let mut plain = tests::record(&uid, "static", "persistent");
        plain.generation = 2;
        write_registry_record(&runtime.registry_dir, &plain).expect("write static");
        assert!(matches!(
            runtime.pin_upstream(&uid, Some(4101)).await,
            Err(PinUpstreamError::Rejected(message)) if message.contains("persistent managed")
        ));
    }

    #[tokio::test]
    async fn statuses_carry_dashboard_upstream_candidates() {
        let dir = TempDir::new().expect("tempdir");
        let runtime = runtime(&dir);
        let uid = "8".repeat(32);
        let record = record(&uid, "managed", "persistent");
        write_registry_record(&runtime.registry_dir, &record).expect("write");
        runtime.upstreams.lock().await.insert(
            uid.clone(),
            UpstreamState {
                candidates: vec![UpstreamCandidate {
                    port: 4100,
                    kind: UpstreamKind::Web,
                    selected: true,
                    pinned: false,
                }],
                selected: Some(4100),
                pinned: None,
                auto_selected: Some(4100),
            },
        );
        let statuses = runtime.statuses().await;
        let status = statuses.iter().find(|status| status.uid == uid).expect("status");
        assert_eq!(status.upstreams.len(), 1);
        assert_eq!(status.upstreams[0].port, 4100);
        assert_eq!(status.upstreams[0].kind, UpstreamKind::Web);
    }

    #[cfg(any(target_os = "linux", target_os = "macos"))]
    #[tokio::test]
    async fn discovered_upstreams_prefer_html_and_pin_switches_without_restart() {
        let dir = TempDir::new().expect("tempdir");
        let runtime = runtime(&dir);
        let uid = "7".repeat(32);
        let mut record = record(&uid, "managed", "persistent");
        record.cwd = Some(dir.path().to_string_lossy().into_owned());
        record.routes = Some(vec![serde_json::json!({"path": "/", "portEnv": "PORT"})]);
        let script = r#"
import http.server, json, threading

class Web(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        body = b"<html><body>web</body></html>"
        self.send_response(200)
        self.send_header("Content-Type", "text/html")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)
    def log_message(self, *args):
        pass

class Json(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        body = b'{"ok":true}'
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)
    def log_message(self, *args):
        pass

web = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Web)
api = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Json)
with open("ports.json", "w") as handle:
    json.dump({"web": web.server_address[1], "json": api.server_address[1]}, handle)
threading.Thread(target=web.serve_forever, daemon=True).start()
threading.Thread(target=api.serve_forever, daemon=True).start()
threading.Event().wait()
"#;
        record.command = Some(vec!["python3".to_owned(), "-c".to_owned(), script.to_owned()]);
        write_registry_record(&runtime.registry_dir, &record).expect("write");
        let port = runtime.ensure_started(&record).await.expect("start");
        let ports: Value = serde_json::from_str(
            &std::fs::read_to_string(dir.path().join("ports.json")).expect("ports"),
        )
        .expect("json");
        let web = u16::try_from(ports["web"].as_u64().expect("web")).expect("u16");
        let api = u16::try_from(ports["json"].as_u64().expect("json")).expect("u16");
        assert_eq!(port, web);
        let candidates =
            runtime.upstreams.lock().await.get(&uid).expect("upstream state").candidates.clone();
        assert_eq!(candidates.len(), 2);
        assert!(candidates.iter().any(|item| item.port == web && item.selected));

        runtime.pin_upstream(&uid, Some(api)).await.expect("pin api");
        assert_eq!(runtime.upstream_port(&record).await.expect("living"), api);
        let candidates =
            runtime.upstreams.lock().await.get(&uid).expect("upstream state").candidates.clone();
        assert!(candidates.iter().any(|item| item.port == api && item.selected && item.pinned));

        runtime.pin_upstream(&uid, None).await.expect("auto");
        assert_eq!(runtime.upstream_port(&record).await.expect("living"), web);
        runtime.stop_service(&uid).await.expect("stop");
    }

    #[cfg(any(target_os = "linux", target_os = "macos"))]
    #[tokio::test]
    async fn watcher_upgrades_to_the_app_backend_after_boot() {
        let dir = TempDir::new().expect("tempdir");
        let runtime = runtime(&dir);
        let uid = "6".repeat(32);
        let mut record = record(&uid, "managed", "persistent");
        record.cwd = Some(dir.path().to_string_lossy().into_owned());
        let script = r#"
import http.server, json, threading, time

class Aux(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        body = b"aux"
        self.send_response(200)
        self.send_header("Content-Type", "text/plain")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)
    def log_message(self, *args):
        pass

class Web(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        body = b"<html><body>web</body></html>"
        self.send_response(200)
        self.send_header("Content-Type", "text/html")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)
    def log_message(self, *args):
        pass

aux = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Aux)
with open("ports.json", "w") as handle:
    json.dump({"aux": aux.server_address[1]}, handle)
threading.Thread(target=aux.serve_forever, daemon=True).start()

def later():
    time.sleep(4)
    web = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Web)
    with open("ports.json", "w") as handle:
        json.dump({"aux": aux.server_address[1], "web": web.server_address[1]}, handle)
    web.serve_forever()

threading.Thread(target=later, daemon=True).start()
threading.Event().wait()
"#;
        record.command = Some(vec!["python3".to_owned(), "-c".to_owned(), script.to_owned()]);
        write_registry_record(&runtime.registry_dir, &record).expect("write");
        let port = runtime.ensure_started(&record).await.expect("start");
        let initial: Value = serde_json::from_str(
            &std::fs::read_to_string(dir.path().join("ports.json")).expect("ports"),
        )
        .expect("json");
        let aux = u16::try_from(initial["aux"].as_u64().expect("aux")).expect("u16");
        assert_eq!(port, aux);

        let deadline = Instant::now() + Duration::from_secs(12);
        let mut upgraded = None;
        while Instant::now() < deadline {
            let current = runtime.upstream_port(&record).await.expect("living");
            if current != aux {
                upgraded = Some(current);
                break;
            }
            tokio::time::sleep(Duration::from_millis(250)).await;
        }
        let upgraded = upgraded.unwrap_or_else(|| {
            let path = dir.path().join("ports.json");
            let text = std::fs::read_to_string(path).unwrap_or_default();
            panic!("watcher did not upgrade away from aux {aux}; ports={text}");
        });
        let final_ports: Value = serde_json::from_str(
            &std::fs::read_to_string(dir.path().join("ports.json")).expect("ports"),
        )
        .expect("json");
        assert_eq!(
            Some(upgraded),
            final_ports["web"].as_u64().and_then(|port| u16::try_from(port).ok())
        );
        runtime.stop_service(&uid).await.expect("stop");
    }

    #[tokio::test]
    async fn auto_start_gate_none_for_idle_runtime_with_default_cap() {
        let dir = TempDir::new().expect("tempdir");
        let runtime = runtime(&dir);
        assert!(runtime.auto_start_gate().await.is_none());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn terminate_child_kills_process_group_grandchildren() {
        use std::os::unix::process::CommandExt as _;

        let dir = TempDir::new().expect("tempdir");
        let pid_path = dir.path().join("grandchild.pid");
        let mut command = Command::new("sh");
        command
            .arg("-c")
            .arg("sleep 30 & echo $! > \"$1\"; wait")
            .arg("sh")
            .arg(&pid_path)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null());
        command.as_std_mut().process_group(0);
        let mut child = command.spawn().expect("spawn");

        let deadline = Instant::now() + Duration::from_secs(5);
        let grandchild = loop {
            if let Ok(text) = std::fs::read_to_string(&pid_path)
                && let Ok(pid) = text.trim().parse::<u32>()
            {
                break pid;
            }
            assert!(Instant::now() < deadline, "grandchild pid file not written");
            tokio::time::sleep(Duration::from_millis(25)).await;
        };
        assert!(crate::registry_store::is_pid_alive(grandchild));

        terminate_child(&mut child).await;

        let deadline = Instant::now() + Duration::from_secs(3);
        while crate::registry_store::is_pid_alive(grandchild) && Instant::now() < deadline {
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        assert!(!crate::registry_store::is_pid_alive(grandchild), "grandchild survived group kill");
    }
}
