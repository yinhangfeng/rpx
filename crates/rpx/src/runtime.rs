//! Service process supervisor and runtime state.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::{Duration, Instant};

use anyhow::{Context, Result, bail};
use rpx_core::registry::{ListenValue, PersistentServiceRecord};
use serde_json::{Value, json};
use tokio::io::AsyncBufReadExt as _;
use tokio::process::{Child, Command};
use tokio::sync::Mutex;

use crate::registry_store::{now_iso, read_registry_records, write_registry_record};
use crate::tls::LocalCa;

/// Default start of auto-allocated upstream ports.
pub(crate) const DEFAULT_PORT_SCAN_START: u16 = 3000;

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
    connections: Mutex<HashMap<String, Arc<AtomicU64>>>,
    last_activity: Mutex<HashMap<String, Arc<StdMutex<Instant>>>>,
    start_gate: Mutex<()>,
    port_cursor: AtomicUsize,
    round_robin: AtomicUsize,
    /// Shared local CA.
    pub ca: LocalCa,
    /// Daemon log sink.
    pub log: Arc<LogSink>,
}

#[allow(dead_code)]
struct RunningService {
    child: Child,
    port: u16,
    started_at: Instant,
    active: Arc<AtomicU64>,
    log_tasks: Vec<tokio::task::JoinHandle<()>>,
}

/// Public status view for one service.
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ServiceStatus {
    /// Service uid.
    pub uid: String,
    /// Public state (`running`, `sleeping`, `stopped`).
    pub state: String,
    /// Process id.
    pub pid: Option<u32>,
    /// Allocated upstream port.
    pub port: Option<u16>,
    /// Active proxied connections.
    pub active_connections: u64,
    /// Uptime seconds.
    pub uptime_seconds: u64,
}

/// Append-only log sink with 3-generation 5 MiB rotation.
pub(crate) struct LogSink {
    path: PathBuf,
    lock: StdMutex<()>,
}

const MAX_LOG_BYTES: u64 = 5 * 1024 * 1024;

impl LogSink {
    /// Create a log sink at `path`.
    #[must_use]
    pub(crate) fn new(path: PathBuf) -> Self {
        Self { path, lock: StdMutex::new(()) }
    }

    /// Append a line, rotating at 5 MiB.
    pub(crate) fn write_line(&self, line: &str) {
        let _guard = self.lock.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        if let Some(parent) = self.path.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        let size = std::fs::metadata(&self.path).map_or(0, |meta| meta.len());
        if size >= MAX_LOG_BYTES {
            let _ = std::fs::rename(
                self.path.with_extension("log.2"),
                self.path.with_extension("log.3"),
            );
            let _ = std::fs::rename(
                self.path.with_extension("log.1"),
                self.path.with_extension("log.2"),
            );
            let _ = std::fs::rename(&self.path, self.path.with_extension("log.1"));
        }
        use std::io::Write as _;
        if let Ok(mut file) = std::fs::OpenOptions::new().create(true).append(true).open(&self.path)
        {
            let _ = writeln!(file, "{line}");
        }
    }
}

impl Runtime {
    /// Create a runtime, ensuring the shared CA exists.
    ///
    /// # Errors
    ///
    /// Returns an error when the CA cannot be loaded or generated.
    pub(crate) fn new(
        rpx_dir: PathBuf,
        registry_dir: PathBuf,
        ssl_dir: PathBuf,
        hostname: String,
        http_port: u16,
        https_port: u16,
        listen_port_start: u16,
        startup_timeout_ms: u64,
        verbose: bool,
        on_demand: bool,
    ) -> Result<Arc<Self>> {
        std::fs::create_dir_all(&rpx_dir)
            .with_context(|| format!("failed to create {}", rpx_dir.display()))?;
        std::fs::create_dir_all(&registry_dir)
            .with_context(|| format!("failed to create {}", registry_dir.display()))?;
        let ca = crate::tls::load_or_create_shared_ca(&ssl_dir, &rpx_dir)?;
        let log = Arc::new(LogSink::new(rpx_dir.join("daemon.log")));
        Ok(Arc::new(Self {
            rpx_dir,
            registry_dir,
            ssl_dir,
            hostname,
            http_port,
            https_port,
            listen_port_start: if listen_port_start == 0 {
                DEFAULT_PORT_SCAN_START
            } else {
                listen_port_start
            },
            startup_timeout_ms,
            verbose,
            on_demand,
            services: Mutex::new(HashMap::new()),
            connections: Mutex::new(HashMap::new()),
            last_activity: Mutex::new(HashMap::new()),
            start_gate: Mutex::new(()),
            port_cursor: AtomicUsize::new(0),
            round_robin: AtomicUsize::new(0),
            ca,
            log,
        }))
    }

    /// Log a daemon message with UTC timestamp.
    pub(crate) fn log(&self, message: impl AsRef<str>) {
        let line = format!("[{}] {}", now_iso(), message.as_ref());
        if self.verbose {
            eprintln!("{line}");
        }
        self.log.write_line(&line);
    }

    /// Load registry records.
    ///
    /// # Errors
    ///
    /// Returns an error when the registry directory cannot be read.
    pub(crate) fn records(&self) -> Result<Vec<PersistentServiceRecord>> {
        read_registry_records(&self.registry_dir)
    }

    /// Next round-robin index.
    pub(crate) fn next_round_robin(&self, len: usize) -> usize {
        if len == 0 {
            return 0;
        }
        self.round_robin.fetch_add(1, Ordering::Relaxed) % len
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
        ConnectionGuard { counter, last_activity }
    }

    /// Stop managed services whose idle timeout has elapsed with no activity.
    pub(crate) async fn reap_idle_services(&self) {
        let records = self.records().unwrap_or_default();
        let now = Instant::now();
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
            self.update_record_runtime(&uid, None, Some(now_iso())).await;
            self.log(format!("service {uid} exited; marked sleeping"));
        }
    }

    /// List runtime status for every registered service.
    pub(crate) async fn statuses(&self) -> Vec<ServiceStatus> {
        let records = self.records().unwrap_or_default();
        let services = self.services.lock().await;
        let connections = self.connections.lock().await;
        records
            .iter()
            .map(|record| {
                let active = connections
                    .get(&record.uid)
                    .map_or(0, |counter| counter.load(Ordering::Relaxed));
                if let Some(running) = services.get(&record.uid) {
                    ServiceStatus {
                        uid: record.uid.clone(),
                        state: "running".to_owned(),
                        pid: running.child.id(),
                        port: Some(running.port),
                        active_connections: active,
                        uptime_seconds: running.started_at.elapsed().as_secs(),
                    }
                } else {
                    let state = if record.kind == "static" {
                        "active".to_owned()
                    } else if record.persistence == "persistent"
                        || record.sleeping_since_at.is_some()
                    {
                        "sleeping".to_owned()
                    } else {
                        "stopped".to_owned()
                    };
                    ServiceStatus {
                        uid: record.uid.clone(),
                        state,
                        pid: None,
                        port: None,
                        active_connections: active,
                        uptime_seconds: 0,
                    }
                }
            })
            .collect()
    }

    /// Stop a service process and mark its record sleeping.
    pub(crate) async fn stop_service(&self, uid: &str) -> Result<bool> {
        let running = self.services.lock().await.remove(uid);
        let Some(mut running) = running else {
            return Ok(false);
        };
        terminate_child(&mut running.child).await;
        for task in running.log_tasks {
            task.abort();
        }
        self.update_record_runtime(uid, None, Some(now_iso())).await;
        self.log(format!("stopped service {uid}"));
        Ok(true)
    }

    /// Stop every running service.
    pub(crate) async fn stop_all(&self) {
        let uids: Vec<String> = self.services.lock().await.keys().cloned().collect();
        for uid in uids {
            let _ = self.stop_service(&uid).await;
        }
    }

    async fn update_record_runtime(
        &self,
        uid: &str,
        pid: Option<u32>,
        sleeping_since_at: Option<String>,
    ) {
        let records = self.records().unwrap_or_default();
        let Some(mut record) = records.into_iter().find(|record| record.uid == uid) else {
            return;
        };
        record.pid = pid;
        record.sleeping_since_at = sleeping_since_at;
        let _ = write_registry_record(&self.registry_dir, &record);
    }

    /// Ensure the record's process is running and return its upstream port.
    ///
    /// # Errors
    ///
    /// Returns an error when spawning or readiness waiting fails.
    pub(crate) async fn ensure_started(&self, record: &PersistentServiceRecord) -> Result<u16> {
        if record.kind == "static" {
            return Ok(record.upstream_port.unwrap_or(0));
        }
        let _gate = self.start_gate.lock().await;
        if let Some(port) = self.living_port(&record.uid).await {
            return Ok(port);
        }
        // Refresh record from disk to pick up env/command updates.
        let latest = self
            .records()
            .ok()
            .and_then(|records| records.into_iter().find(|item| item.uid == record.uid))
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
        let port = self.allocate_port(latest.upstream_port).await?;
        let mut process = if command.len() == 1 && command[0].contains(' ') {
            let mut cmd = Command::new("sh");
            cmd.arg("-c").arg(&command[0]);
            cmd
        } else {
            let mut cmd = Command::new(&command[0]);
            cmd.args(&command[1..]);
            cmd
        };
        process
            .current_dir(cwd)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .env("PORT", port.to_string())
            .env("RPX_PORT", port.to_string())
            .env("RPX_SERVICE_UID", &latest.uid)
            .kill_on_drop(false);
        if let Some(env) = &latest.env {
            for (key, value) in env {
                process.env(key, render_env_template(value, &latest));
            }
        }
        #[cfg(unix)]
        {
            use std::os::unix::process::CommandExt as _;
            process.as_std_mut().process_group(0);
        }
        let mut child = process.spawn().with_context(|| {
            format!("failed to spawn service {} ({})", latest.uid, command.join(" "))
        })?;
        let pid = child.id();
        let site_log = self.rpx_dir.join("sites").join(format!("{}.log", latest.uid));
        if let Some(parent) = site_log.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        let mut log_tasks = Vec::new();
        if let Some(stdout) = child.stdout.take() {
            log_tasks.push(spawn_log_reader(stdout, site_log.clone(), "out"));
        }
        if let Some(stderr) = child.stderr.take() {
            log_tasks.push(spawn_log_reader(stderr, site_log.clone(), "err"));
        }
        let active = Arc::new(AtomicU64::new(0));
        let timeout = Duration::from_millis(self.startup_timeout_ms.max(1000));
        let deadline = Instant::now() + timeout;
        let mut ready = false;
        loop {
            if let Ok(Some(status)) = child.try_wait() {
                let tail = tail_file(&site_log, 20);
                for task in &log_tasks {
                    task.abort();
                }
                bail!(
                    "service {} exited before becoming ready ({status}){}",
                    latest.uid,
                    if tail.is_empty() { String::new() } else { format!(":\n{tail}") }
                );
            }
            if tokio::net::TcpStream::connect(("127.0.0.1", port)).await.is_ok() {
                ready = true;
                break;
            }
            if Instant::now() >= deadline {
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        if !ready {
            terminate_child(&mut child).await;
            for task in &log_tasks {
                task.abort();
            }
            let tail = tail_file(&site_log, 20);
            bail!(
                "service {} did not listen on port {port} within {}ms{}",
                latest.uid,
                timeout.as_millis(),
                if tail.is_empty() { String::new() } else { format!(":\n{tail}") }
            );
        }
        {
            let mut services = self.services.lock().await;
            services.insert(
                latest.uid.clone(),
                RunningService {
                    child,
                    port,
                    started_at: Instant::now(),
                    active: Arc::clone(&active),
                    log_tasks,
                },
            );
        }
        {
            let mut connections = self.connections.lock().await;
            connections.insert(latest.uid.clone(), active);
        }
        self.update_record_runtime(&latest.uid, pid, None).await;
        self.log(format!("started service {} pid={pid:?} port={port}", latest.uid));
        Ok(port)
    }

    async fn living_port(&self, uid: &str) -> Option<u16> {
        let mut services = self.services.lock().await;
        if let Some(running) = services.get_mut(uid) {
            match running.child.try_wait() {
                Ok(Some(_)) => {
                    services.remove(uid);
                    None
                }
                _ => Some(running.port),
            }
        } else {
            None
        }
    }

    /// Resolve upstream port for a record, starting managed processes if needed.
    pub(crate) async fn upstream_port(&self, record: &PersistentServiceRecord) -> Result<u16> {
        if let Some(port) = record.upstream_port {
            return Ok(port);
        }
        if record.kind == "managed" {
            return self.ensure_started(record).await;
        }
        let Some(from) = record.from.as_deref() else {
            bail!("service {} has no upstream", record.uid);
        };
        parse_upstream_port(from)
            .ok_or_else(|| anyhow::anyhow!("invalid upstream address {from:?}"))
    }

    async fn allocate_port(&self, fixed: Option<u16>) -> Result<u16> {
        if let Some(port) = fixed {
            return Ok(port);
        }
        let start = self.listen_port_start;
        for attempt in 0..200u16 {
            let offset = self.port_cursor.fetch_add(1, Ordering::Relaxed);
            let candidate = start.saturating_add((offset % 200) as u16).saturating_add(attempt);
            let port = if candidate < 1024 { DEFAULT_PORT_SCAN_START } else { candidate };
            if tokio::net::TcpListener::bind(("127.0.0.1", port)).await.is_ok() {
                return Ok(port);
            }
        }
        // Fallback: OS-assigned ephemeral port probe.
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await?;
        Ok(listener.local_addr()?.port())
    }
}

fn render_env_template(value: &str, record: &PersistentServiceRecord) -> String {
    let mut out = value.to_owned();
    if let Some(port) = record.upstream_port {
        out = out
            .replace("${upstreamPort}", &port.to_string())
            .replace("{{upstreamPort}}", &port.to_string());
    }
    if let Some(uid) = Some(record.uid.as_str()) {
        out = out.replace("${uid}", uid).replace("{{uid}}", uid);
    }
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

fn spawn_log_reader(
    stream: impl tokio::io::AsyncRead + Unpin + Send + 'static,
    path: PathBuf,
    kind: &'static str,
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
                    use tokio::io::AsyncWriteExt as _;
                    if let Ok(mut file) =
                        tokio::fs::OpenOptions::new().create(true).append(true).open(&path).await
                    {
                        let _ = file.write_all(format!("[{kind}] {line}").as_bytes()).await;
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
pub(crate) async fn terminate_child(child: &mut Child) {
    if let Ok(Some(_)) = child.try_wait() {
        return;
    }
    let pid = child.id();
    #[cfg(unix)]
    if let Some(pid) = pid {
        let _ = std::process::Command::new("kill")
            .arg("-TERM")
            .arg(format!("-{pid}"))
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status();
    }
    if tokio::time::timeout(Duration::from_secs(3), child.wait()).await.is_ok() {
        return;
    }
    #[cfg(unix)]
    if let Some(pid) = pid {
        let _ = std::process::Command::new("kill")
            .arg("-KILL")
            .arg(format!("-{pid}"))
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status();
    }
    let _ = child.wait().await;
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

/// Build a JSON record update helper for the dashboard.
#[must_use]
pub(crate) fn service_json(
    record: &PersistentServiceRecord,
    status: Option<&ServiceStatus>,
) -> Value {
    let mut value = serde_json::to_value(record).unwrap_or_else(|_| json!({}));
    if let Some(status) = status
        && let Some(object) = value.as_object_mut()
    {
        object.insert("state".to_owned(), Value::String(status.state.clone()));
        object.insert("pid".to_owned(), status.pid.map_or(Value::Null, |pid| json!(pid)));
        object.insert("activeConnections".to_owned(), json!(status.active_connections));
        if let Some(port) = status.port {
            object.insert("resolvedPort".to_owned(), json!(port));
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
    use rpx_core::registry::PersistentServiceRecord;
    use tempfile::TempDir;

    fn record(uid: &str, kind: &str, persistence: &str) -> PersistentServiceRecord {
        let mut record = PersistentServiceRecord::new_managed(
            uid.to_owned(),
            "/tmp".to_owned(),
            vec!["true".to_owned()],
            "test".to_owned(),
        );
        record.kind = kind.to_owned();
        record.persistence = persistence.to_owned();
        record
    }

    fn runtime(dir: &TempDir) -> Arc<Runtime> {
        static NEXT_PORT: AtomicUsize = AtomicUsize::new(40000);
        let start_port = u16::try_from(NEXT_PORT.fetch_add(20, Ordering::Relaxed)).expect("port");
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

    #[test]
    fn log_sink_rotates_three_generations_at_five_mebibytes() {
        let dir = TempDir::new().expect("tempdir");
        let path = dir.path().join("nested").join("daemon.log");
        let sink = LogSink::new(path.clone());
        sink.write_line("first");
        assert!(std::fs::read_to_string(&path).expect("log").contains("first"));
        std::fs::create_dir_all(path.parent().expect("parent")).expect("mkdir");
        for generation in 1..=3 {
            std::fs::OpenOptions::new()
                .create(true)
                .write(true)
                .truncate(true)
                .open(&path)
                .expect("create")
                .set_len(MAX_LOG_BYTES)
                .expect("sparse");
            sink.write_line(&format!("rotation-{generation}"));
        }
        assert!(path.with_extension("log.1").is_file());
        assert!(path.with_extension("log.2").is_file());
        assert!(path.with_extension("log.3").is_file());
        assert!(std::fs::read_to_string(&path).expect("log").contains("rotation-3"));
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
        assert_eq!(
            render_env_template(
                "p=${upstreamPort} q={{upstreamPort}} u=${uid} v={{uid}} c=${cwd} d={{cwd}} x=${unknown}",
                &record
            ),
            "p=4567 q=4567 u=u v=u c=/srv/app d=/srv/app x=${unknown}"
        );
        record.upstream_port = None;
        record.cwd = None;
        assert_eq!(
            render_env_template("${upstreamPort} ${cwd}", &record),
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
            state: "running".to_owned(),
            pid: Some(42),
            port: Some(3100),
            active_connections: 2,
            uptime_seconds: 9,
        };
        let merged = service_json(&record, Some(&status));
        assert_eq!(merged["state"], "running");
        assert_eq!(merged["pid"], 42);
        assert_eq!(merged["activeConnections"], 2);
        assert_eq!(merged["resolvedPort"], 3100);
        let sleeping = ServiceStatus {
            uid: "uid".to_owned(),
            state: "sleeping".to_owned(),
            pid: None,
            port: None,
            active_connections: 0,
            uptime_seconds: 0,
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
            protocol: Some("http".to_owned()),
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
        let state =
            |uid: &str| statuses.iter().find(|s| s.uid == uid).expect("status").state.clone();
        assert_eq!(state("00000000000000000000000000000001"), "active");
        assert_eq!(state("00000000000000000000000000000002"), "sleeping");
        assert_eq!(state("00000000000000000000000000000003"), "stopped");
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
        record.command = Some(vec!["true".to_owned()]);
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
        assert!(error.to_string().contains("exited before becoming ready"));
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

    #[tokio::test]
    async fn managed_service_starts_serves_and_stops() {
        let dir = TempDir::new().expect("tempdir");
        let runtime = runtime(&dir);
        let web_uid = "a".repeat(32);
        let mut record = record(&web_uid, "managed", "persistent");
        record.cwd = Some(dir.path().to_string_lossy().into_owned());
        record.command =
            Some(vec!["python3 -m http.server \"$RPX_PORT\" --bind 127.0.0.1".to_owned()]);
        write_registry_record(&runtime.registry_dir, &record).expect("write");
        let port = runtime.ensure_started(&record).await.expect("start");
        assert!(port >= 1024);
        assert_eq!(runtime.ensure_started(&record).await.expect("reuse"), port);
        assert_eq!(runtime.upstream_port(&record).await.expect("port"), port);
        let status =
            runtime.statuses().await.into_iter().find(|s| s.uid == web_uid).expect("status");
        assert_eq!(status.state, "running");
        assert_eq!(status.port, Some(port));
        assert!(status.pid.is_some());
        let record_on_disk = runtime
            .records()
            .expect("records")
            .into_iter()
            .find(|r| r.uid == web_uid)
            .expect("rec");
        assert!(record_on_disk.pid.is_some());
        assert!(runtime.stop_service(&web_uid).await.expect("stop"));
        assert!(!runtime.stop_service(&web_uid).await.expect("stop again"));
        let record_on_disk = runtime
            .records()
            .expect("records")
            .into_iter()
            .find(|r| r.uid == web_uid)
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
        record.command =
            Some(vec!["python3 -m http.server \"$RPX_PORT\" --bind 127.0.0.1".to_owned()]);
        record.idle_timeout_ms = Some(40);
        write_registry_record(&runtime.registry_dir, &record).expect("write");
        runtime.ensure_started(&record).await.expect("start");
        tokio::time::sleep(Duration::from_millis(80)).await;
        runtime.reap_idle_services().await;
        assert_eq!(
            runtime.statuses().await.into_iter().find(|s| s.uid == idle_uid).expect("status").state,
            "sleeping"
        );
        let record = runtime
            .records()
            .expect("records")
            .into_iter()
            .find(|r| r.uid == idle_uid)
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
        let mut record = record(&"d".repeat(32), "managed", "persistent");
        record.upstream_port = Some(9001);
        assert_eq!(runtime.upstream_port(&record).await.expect("fixed"), 9001);
        record.upstream_port = None;
        record.kind = "proxy".to_owned();
        record.from = Some("http://127.0.0.1:9002/path".to_owned());
        assert_eq!(runtime.upstream_port(&record).await.expect("from"), 9002);
        record.from = Some("bad".to_owned());
        assert!(runtime.upstream_port(&record).await.is_err());
        record.from = None;
        assert!(runtime.upstream_port(&record).await.is_err());
        let mut static_record = record.clone();
        static_record.kind = "static".to_owned();
        static_record.upstream_port = None;
    }
}
