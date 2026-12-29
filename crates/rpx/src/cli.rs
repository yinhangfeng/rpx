//! rpx command-line interface (clap parsing, command dispatch, output formatting).

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::str::FromStr;
use std::time::Duration;

use anyhow::{Context, Result, bail};
use clap::{Args, Parser, Subcommand};
use rpx_core::config::CwdKeyValue;
use rpx_core::config_resolve::{build_config_resolve_report, select_config_sites};
use rpx_core::registry::{
    ListenValue, ListenerConfig, ListenerProtocol, Persistence, PersistentServiceRecord,
    RecordKind, RegistryError, ServiceType, generate_service_uid, record_matches_selector,
    select_record,
};
use rpx_core::state::{
    ControlAction, ControlOutcome, ControlRequest, DashboardPublication, ProcessResourceTarget,
};
use serde_json::{Value, json};

use crate::{gateway, runtime};

use crate::config_loader::{ConfigSource, FsConfigSource, absolute_path};
use crate::control::{
    cleanup_control_files, new_request_id, read_daemon_state, wait_control_result,
    write_control_request,
};
use crate::daemon::{
    DaemonOptions, ensure_daemon_running, ensure_linux_user_daemon, is_daemon_running,
    read_daemon_pid, run_daemon, stop_daemon,
};
use crate::registry_store::{
    acquire_registry_lock, default_rpx_dir, is_pid_alive, now_iso, read_registry_identities,
    read_registry_records, registry_dir_for, remove_registry_record, write_registry_record,
};

const SKILL_MARKDOWN: &str = include_str!("../skills/rpx/SKILL.md");

#[derive(Debug, Parser)]
#[command(
    name = "rpx",
    version,
    about = "rpx — local reverse proxy, daemon and development gateway"
)]
struct Cli {
    #[command(subcommand)]
    command: Command,
}

#[derive(Debug, Subcommand)]
enum Command {
    /// Resolve config sites to service identities without changing the registry
    #[command(name = "config:resolve")]
    ConfigResolve(ConfigResolveArgs),
    /// Create and start a service, or start an existing selector
    #[command(name = "start")]
    Start(ServiceCreateArgs),
    /// Register a persistent service definition
    #[command(name = "register")]
    Register(ServiceCreateArgs),
    /// Stop a service selected by uid, id, hostname, port or cwd
    #[command(name = "stop")]
    Stop(ManageArgs),
    /// Restart a service selected by uid, id, hostname, port or cwd
    #[command(name = "restart")]
    Restart(ManageArgs),
    /// Follow a service's log output
    #[command(name = "logs")]
    Logs(LogsArgs),
    /// Remove a service definition
    #[command(name = "unregister")]
    Unregister(ManageArgs),
    /// List services, or show one selected by uid, id, hostname, port or cwd
    #[command(name = "sites")]
    Sites(SitesArgs),
    /// Read live daemon and service state as JSON; never upgrades or starts the daemon
    #[command(name = "inspect")]
    Inspect(InspectArgs),
    /// Show process-tree CPU and memory for the daemon or one service
    #[command(name = "ps")]
    Ps(PsArgs),
    /// Serve every app fragment under a sites.d directory on :80/:443
    #[command(name = "gateway")]
    Gateway(GatewayArgs),
    /// Start the rpx daemon as a background process
    #[command(name = "daemon:start")]
    DaemonStart(DaemonStartArgs),
    /// Stop the running rpx daemon
    #[command(name = "daemon:stop")]
    DaemonStop(DaemonStopArgs),
    /// Stop and start the rpx daemon
    #[command(name = "daemon:restart")]
    DaemonRestart(DaemonRestartArgs),
    /// Print daemon state and currently registered hosts
    #[command(name = "daemon:status")]
    DaemonStatus(DaemonStatusArgs),
    /// Remove stale macOS DNS overrides
    #[command(name = "dns:reconcile")]
    DnsReconcile(DnsReconcileArgs),
    /// Print dashboard console URLs
    #[command(name = "dashboard")]
    Dashboard(DashboardArgs),
    /// Print instructions for AI coding agents to use rpx
    #[command(name = "skill")]
    Skill,
    /// Show the CLI version
    #[command(name = "version")]
    Version,
}

#[derive(Debug, Parser)]
struct ConfigResolveArgs {
    /// Explicit config path (relative to the current directory)
    path: Option<PathBuf>,
    /// Resolve only the named site refs (repeatable, dependencies included)
    #[arg(long = "ref")]
    refs: Vec<String>,
    /// Override the rpx state dir
    #[arg(long = "rpx-dir")]
    rpx_dir: Option<PathBuf>,
    /// Override the registry dir
    #[arg(long = "registry-dir")]
    registry_dir: Option<PathBuf>,
    /// Emit the stable resolve JSON envelope (schemaVersion 1)
    #[arg(long)]
    json: bool,
}

#[derive(Debug, Args, Clone, Default)]
struct SelectorOptions {
    /// Full uid or unique hexadecimal prefix
    #[arg(long)]
    uid: Option<String>,
    /// Explicit service alias
    #[arg(long)]
    id: Option<String>,
    /// Public hostname
    #[arg(long)]
    to: Option<String>,
    /// Public listener port
    #[arg(long = "listen-port")]
    listen_port: Option<String>,
    /// Canonical service working directory
    #[arg(long)]
    cwd: Option<PathBuf>,
    /// Exact cwd identity; bare claims the cwd
    #[arg(long = "cwd-key", num_args = 0..=1, default_missing_value = "")]
    cwd_key: Option<String>,
    /// Override the rpx state dir
    #[arg(long = "rpx-dir")]
    rpx_dir: Option<PathBuf>,
    /// Override the registry dir
    #[arg(long = "registry-dir")]
    registry_dir: Option<PathBuf>,
    /// Enable verbose logging
    #[arg(long)]
    verbose: bool,
}

#[derive(Debug, Args)]
#[allow(clippy::struct_excessive_bools)]
struct ServiceCreateArgs {
    /// Existing service selector
    selector: Option<String>,
    #[command(flatten)]
    common: SelectorOptions,
    /// Create or update using the highest-priority identity
    #[arg(long)]
    force: bool,
    /// Read all managed service parameters from a config batch
    #[arg(long)]
    config: Option<PathBuf>,
    /// Limit --config to the named site refs (repeatable)
    #[arg(long = "ref")]
    refs: Vec<String>,
    /// Static route upstream (register only)
    #[arg(long = "from")]
    from: Option<String>,
    /// Managed service type: web or api
    #[arg(long = "service-type")]
    service_type: Option<String>,
    /// Dedicated listener protocol: http or https
    #[arg(long = "listen-protocol")]
    listen_protocol: Option<String>,
    /// Dedicated listener address
    #[arg(long = "listen-address")]
    listen_address: Option<String>,
    /// Start automatic listener allocation at this port
    #[arg(long = "listen-port-start")]
    listen_port_start: Option<u16>,
    /// Process environment KEY=VALUE (repeatable)
    #[arg(long = "env")]
    env: Vec<String>,
    /// Dependency selector, optionally alias=selector (repeatable)
    #[arg(long = "depends-on")]
    depends_on: Vec<String>,
    /// Idle timeout: ms, s, m, h; default 15m; 0 disables
    #[arg(long = "idle-timeout")]
    idle_timeout: Option<String>,
    /// Fixed upstream port
    #[arg(long = "upstream-port")]
    upstream_port: Option<u16>,
    /// Remove registration when cwd disappears
    #[arg(long = "check-cwd")]
    check_cwd: bool,
    /// Inherit daemon cwd-check default
    #[arg(long = "no-check-cwd")]
    no_check_cwd: bool,
    /// Static route clean URLs
    #[arg(long = "clean-urls")]
    clean_urls: bool,
    /// Static route Origin rewriting
    #[arg(long = "change-origin")]
    change_origin: bool,
    /// Do not spawn the daemon for registration
    #[arg(long = "skip-spawn")]
    skip_spawn: bool,
    /// Require definitions and dependencies to remain inside this project root
    #[arg(long = "scope-root")]
    scope_root: Option<PathBuf>,
    /// Emit machine-readable JSON
    #[arg(long)]
    json: bool,
    /// Service command argv (after `--`)
    #[arg(last = true, allow_hyphen_values = true)]
    command: Vec<String>,
}

#[derive(Debug, Args)]
struct ManageArgs {
    selector: Option<String>,
    #[command(flatten)]
    common: SelectorOptions,
    /// Require the service to remain inside this project root
    #[arg(long = "scope-root")]
    scope_root: Option<PathBuf>,
    /// Emit machine-readable JSON
    #[arg(long)]
    json: bool,
}

#[derive(Debug, Args)]
struct LogsArgs {
    selector: Option<String>,
    #[command(flatten)]
    common: SelectorOptions,
    /// Follow log output after the last 15 lines
    #[arg(short, long)]
    follow: bool,
    /// Show the last N log lines
    #[arg(long)]
    lines: Option<usize>,
}

#[derive(Debug, Args)]
struct SitesArgs {
    selector: Option<String>,
    #[command(flatten)]
    common: SelectorOptions,
    /// Show starting/running managed and active static services
    #[arg(long)]
    running: bool,
    /// Show full uids
    #[arg(long)]
    long: bool,
    /// Emit normalized service records with full uids
    #[arg(long)]
    json: bool,
}

#[derive(Debug, Args)]
struct InspectArgs {
    selector: Option<String>,
    #[command(flatten)]
    common: SelectorOptions,
    /// Emit the stable inspect JSON envelope (schemaVersion 1)
    #[arg(long)]
    json: bool,
}

#[derive(Debug, Args)]
struct PsArgs {
    selector: Option<String>,
    #[command(flatten)]
    common: SelectorOptions,
    /// Emit machine-readable JSON
    #[arg(long)]
    json: bool,
}

#[derive(Debug, Args)]
struct GatewayArgs {
    /// Directory of per-app `<slug>.json` fragments
    #[arg(long = "sites-dir")]
    sites_dir: Option<PathBuf>,
    /// Fallback directory of real PEM certs when no fragment names one
    #[arg(long = "certs-dir")]
    certs_dir: Option<PathBuf>,
    /// Serve plain HTTP on the http port only
    #[arg(long = "no-https")]
    no_https: bool,
    /// Shared HTTP port (default 80)
    #[arg(long = "http-port")]
    http_port: Option<u16>,
    /// Shared HTTPS port (default 443)
    #[arg(long = "https-port")]
    https_port: Option<u16>,
    /// LAN production mode: directory for a local Root CA and its leaf
    #[arg(long = "local-ca-dir")]
    local_ca_dir: Option<PathBuf>,
    /// Comma-separated LAN hostnames the local leaf must cover
    #[arg(long = "local-ca-hosts")]
    local_ca_hosts: Option<String>,
    /// Comma-separated IP addresses the local leaf must cover
    #[arg(long = "local-ca-ips")]
    local_ca_ips: Option<String>,
    /// Directory holding the local Root CA when it differs from --local-ca-dir
    #[arg(long = "local-ca-root-dir")]
    local_ca_root_dir: Option<PathBuf>,
    /// Local leaf validity in days (default 825)
    #[arg(long = "local-ca-validity-days")]
    local_ca_validity_days: Option<i64>,
    /// Re-mint the local leaf when fewer days than this remain (default 30)
    #[arg(long = "local-ca-renew-before-days")]
    local_ca_renew_before_days: Option<i64>,
    /// Install the local Root CA into the system trust store (needs root)
    #[arg(long = "install-trust")]
    install_trust: bool,
    /// Maximum number of SNI certificate contexts retained
    #[arg(long = "max-tls-contexts")]
    max_tls_contexts: Option<usize>,
    /// Verbose logging
    #[arg(long)]
    verbose: bool,
}

#[derive(Debug, Args, Clone, Default)]
struct DaemonCommonArgs {
    /// Override the rpx state dir
    #[arg(long = "rpx-dir")]
    rpx_dir: Option<PathBuf>,
    /// Override the registry dir
    #[arg(long = "registry-dir")]
    registry_dir: Option<PathBuf>,
    /// Enable verbose logging
    #[arg(long)]
    verbose: bool,
}

#[derive(Debug, Args)]
struct DaemonStartArgs {
    #[command(flatten)]
    common: DaemonCommonArgs,
    /// Shared HTTPS gateway port
    #[arg(long = "https-port")]
    https_port: Option<u16>,
    /// Shared HTTP redirect/ACME port
    #[arg(long = "http-port")]
    http_port: Option<u16>,
    /// Bind address (default 0.0.0.0)
    #[arg(long)]
    hostname: Option<String>,
    /// Default starting port for automatic dedicated listeners
    #[arg(long = "listen-port-start")]
    listen_port_start: Option<u16>,
    /// Directory of real PEM certs for per-domain SNI
    #[arg(long = "certs-dir")]
    certs_dir: Option<PathBuf>,
    /// Run attached to this terminal
    #[arg(long)]
    foreground: bool,
    /// Legacy plain-proxy mode: no service control channel
    #[arg(long = "no-on-demand")]
    no_on_demand: bool,
    /// Serve HTTPS through N worker processes (requires --no-on-demand)
    #[arg(long)]
    workers: Option<usize>,
    /// Internal: run as a cluster worker process
    #[arg(long, hide = true)]
    worker: bool,
}

#[derive(Debug, Args)]
struct DaemonStopArgs {
    #[command(flatten)]
    common: DaemonCommonArgs,
    /// Max ms to wait for graceful shutdown
    #[arg(long)]
    timeout: Option<u64>,
    /// Do not escalate to SIGKILL after timeout
    #[arg(long = "no-force")]
    no_force: bool,
}

#[derive(Debug, Args)]
struct DaemonRestartArgs {
    #[command(flatten)]
    common: DaemonCommonArgs,
}

#[derive(Debug, Args)]
struct DaemonStatusArgs {
    #[command(flatten)]
    common: DaemonCommonArgs,
    /// Emit machine-readable JSON
    #[arg(long)]
    json: bool,
}

#[derive(Debug, Args)]
struct DnsReconcileArgs {
    #[command(flatten)]
    common: DaemonCommonArgs,
}

#[derive(Debug, Args)]
struct DashboardArgs {
    #[command(flatten)]
    common: DaemonCommonArgs,
    /// Open the management console in the default browser
    #[arg(long)]
    open: bool,
    /// Print the /config page URL with this file as its path query parameter
    #[arg(long)]
    config: Option<PathBuf>,
    /// Explicit checkout root for project scope and relative paths
    #[arg(long = "project-root")]
    project_root: Option<PathBuf>,
    /// Return the compact project page without global navigation
    #[arg(long)]
    embed: bool,
    /// Emit machine-readable JSON
    #[arg(long)]
    json: bool,
}

/// Run the CLI entry point.
///
/// # Errors
///
/// Returns an error when a command fails.
pub fn run() -> Result<()> {
    let cli = Cli::parse();
    match cli.command {
        Command::ConfigResolve(args) => run_config_resolve(&args),
        Command::Start(args) => run_define("start", &args),
        Command::Register(args) => run_define("register", &args),
        Command::Stop(args) => run_manage("stop", &args),
        Command::Restart(args) => run_manage("restart", &args),
        Command::Logs(args) => run_logs(&args),
        Command::Unregister(args) => run_manage("unregister", &args),
        Command::Sites(args) => run_sites(&args),
        Command::Inspect(args) => run_inspect(&args),
        Command::Ps(args) => run_ps(&args),
        Command::Gateway(args) => gateway::run_gateway_command(
            args.sites_dir,
            args.certs_dir,
            args.no_https,
            args.http_port,
            args.https_port,
            gateway::LocalCaOptions {
                dir: args.local_ca_dir,
                hosts: split_list(args.local_ca_hosts.as_deref()),
                ips: split_list(args.local_ca_ips.as_deref()),
                install_trust: args.install_trust,
                root_ca_dir: args.local_ca_root_dir,
                validity_days: args.local_ca_validity_days,
                renew_before_days: args.local_ca_renew_before_days,
            },
            args.max_tls_contexts,
            verbose_enabled(args.verbose),
        )
        .map_err(|error| anyhow::anyhow!("Failed to start rpx gateway: {error}")),
        Command::DaemonStart(args) => run_daemon_start(&args),
        Command::DaemonStop(args) => run_daemon_stop(&args),
        Command::DaemonRestart(args) => run_daemon_restart(&args),
        Command::DaemonStatus(args) => run_daemon_status(&args),
        Command::DnsReconcile(args) => {
            run_dns_reconcile(&args);
            Ok(())
        }
        Command::Dashboard(args) => run_dashboard(&args),
        Command::Skill => {
            print!("{SKILL_MARKDOWN}");
            Ok(())
        }
        Command::Version => {
            println!("{}", env!("CARGO_PKG_VERSION"));
            Ok(())
        }
    }
}

fn split_list(raw: Option<&str>) -> Vec<String> {
    raw.map(|value| {
        value.split(',').map(str::trim).filter(|item| !item.is_empty()).map(str::to_owned).collect()
    })
    .unwrap_or_default()
}

fn paths_for(rpx_dir: Option<&PathBuf>, registry_dir: Option<&PathBuf>) -> (PathBuf, PathBuf) {
    let rpx = rpx_dir.cloned().unwrap_or_else(default_rpx_dir);
    let registry = registry_dir.unwrap_or(&registry_dir_for(&rpx)).clone();
    (rpx, registry)
}

fn run_config_resolve(args: &ConfigResolveArgs) -> Result<()> {
    let cwd = std::env::current_dir().context("failed to determine current directory")?;
    let path = match &args.path {
        Some(path) => {
            let absolute = absolute_path(&cwd, path);
            if !absolute.is_file() {
                bail!("config file not found: {}", absolute.display());
            }
            absolute
        }
        None => FsConfigSource.discover_project_config(&cwd)?,
    };
    let loaded = FsConfigSource.load_project_config(&path)?;
    let sites = select_config_sites(&loaded.sites, &args.refs)?;

    let (_rpx_dir, registry_dir) = paths_for(args.rpx_dir.as_ref(), args.registry_dir.as_ref());
    let records = read_registry_identities(&registry_dir)?;

    let config_path_string = loaded.path.to_string_lossy().into_owned();
    let report = build_config_resolve_report(&config_path_string, &sites, &records);
    if args.json {
        println!(
            "{}",
            serde_json::to_string_pretty(&report)
                .context("failed to serialize config resolve report")?
        );
        return Ok(());
    }
    if report.sites.is_empty() {
        println!("config defines no services");
        return Ok(());
    }
    for site in &report.sites {
        let label = site.ref_name.as_deref().or(site.id.as_deref()).unwrap_or(site.cwd.as_str());
        let identity = match &site.uid {
            Some(uid) => format!("registered {}", uid.get(..8).unwrap_or(uid)),
            None => "not registered".to_owned(),
        };
        println!("{label}  {}  {}  {identity}", site.cwd, site.persistence);
    }
    Ok(())
}

fn parse_duration_ms(value: &str) -> Result<u64> {
    if value == "0" {
        return Ok(0);
    }
    let split =
        value.find(|character: char| !character.is_ascii_digit()).context("invalid duration")?;
    let amount: u64 = value[..split].parse().context("invalid duration")?;
    let unit = &value[split..];
    let multiplier = match unit {
        "ms" => 1,
        "s" => 1_000,
        "m" => 60_000,
        "h" => 3_600_000,
        _ => bail!("invalid duration: {value}"),
    };
    amount.checked_mul(multiplier).with_context(|| format!("invalid duration: {value}"))
}

/// Validate a service alias against the TS baseline id contract.
fn validate_service_id(id: &str) -> Result<()> {
    let bytes = id.as_bytes();
    let valid = !bytes.is_empty()
        && bytes.len() <= 128
        && bytes
            .iter()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-'));
    if valid {
        Ok(())
    } else {
        bail!("invalid id");
    }
}

fn normalize_hostname(raw: &str) -> Result<String> {
    let host = raw.trim().trim_end_matches('.').to_ascii_lowercase();
    if host.is_empty() || host.len() > 253 {
        bail!("invalid hostname: {raw:?}");
    }
    for label in host.split('.') {
        if label.is_empty()
            || label.len() > 63
            || !label.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
            || label.starts_with('-')
            || label.ends_with('-')
        {
            bail!("invalid hostname: {raw:?}");
        }
    }
    Ok(host)
}

fn canonical_cwd(raw: &Path) -> Result<String> {
    let absolute = absolute_path(&std::env::current_dir()?, raw);
    let canonical = std::fs::canonicalize(&absolute)
        .with_context(|| format!("working directory does not exist: {}", absolute.display()))?;
    Ok(canonical.to_string_lossy().into_owned())
}

fn listener_from_args(args: &ServiceCreateArgs) -> Result<Option<ListenValue>> {
    if args.common.to.is_some() {
        if args.common.listen_port.is_some()
            || args.listen_address.is_some()
            || args.listen_protocol.is_some()
            || args.listen_port_start.is_some()
        {
            bail!("cannot set both --to and listener options");
        }
        return Ok(None);
    }
    if args.listen_port_start.is_some() && args.common.listen_port.is_some() {
        bail!("cannot set both --listen-port and --listen-port-start");
    }
    let protocol = args.listen_protocol.clone().unwrap_or_else(|| "https".to_owned());
    if protocol != "http" && protocol != "https" {
        bail!("invalid listener protocol");
    }
    let port_value = match args.common.listen_port.as_deref() {
        None | Some("auto") => Value::String("auto".to_owned()),
        Some("upstream") => Value::String("upstream".to_owned()),
        Some(value) => {
            let port: u16 =
                value.parse().with_context(|| format!("invalid listener port: {value}"))?;
            if port == 0 {
                bail!("invalid listener port: {value}");
            }
            json!(port)
        }
    };
    let address = args.listen_address.clone().unwrap_or_else(|| {
        if port_value == json!("upstream") { "auto".to_owned() } else { "127.0.0.1".to_owned() }
    });
    Ok(Some(ListenValue::Listener(ListenerConfig {
        protocol: Some(
            ListenerProtocol::from_str(&protocol)
                .unwrap_or_else(|_| ListenerProtocol::Other(protocol.clone())),
        ),
        address: Some(address),
        port: Some(port_value),
        ..ListenerConfig::default()
    })))
}

fn ensure_shared_gateway_available(state: &rpx_core::state::DaemonState) -> Result<()> {
    let available = match state.shared_gateway_port {
        Some(Some(_)) => true,
        Some(None) => false,
        None => state
            .shared_ports
            .as_ref()
            .is_some_and(|ports| ports.contains(&443) || ports.contains(&80)),
    };
    if !available {
        bail!(
            "shared gateway unavailable: --to hostname routes require the daemon's shared 80/443 listener, but it is disabled or failed to bind. Remove --to for IP:port access, or enable a shared port in <rpxDir>/config.json (\"daemon\": {{\"httpsPort\": 443}})"
        );
    }
    Ok(())
}

fn notify_daemon_reconcile(rpx_dir: &Path) {
    let Some(state) = read_daemon_state(rpx_dir).filter(|state| is_pid_alive(state.pid)) else {
        return;
    };
    let request = make_control(&state, "reconcile", None, None);
    let _ = send_control(rpx_dir, &state, &request, Duration::from_secs(3));
}

fn send_control(
    rpx_dir: &Path,
    _rpx_state: &rpx_core::state::DaemonState,
    request: &ControlRequest,
    timeout: Duration,
) -> Result<rpx_core::state::ControlResult> {
    write_control_request(rpx_dir, request)?;
    let result = block_on(wait_control_result(rpx_dir, request, timeout));
    cleanup_control_files(rpx_dir, &request.request_id);
    let result = result?;
    if result.outcome != ControlOutcome::Applied {
        if let Some(error) = &result.error {
            bail!("{}: {}", error.code, error.message);
        }
        bail!("daemon rejected control request {}", request.action);
    }
    Ok(result)
}

fn make_control(
    state: &rpx_core::state::DaemonState,
    action: &str,
    uid: Option<&str>,
    generation: Option<u64>,
) -> ControlRequest {
    ControlRequest {
        version: 2,
        request_id: new_request_id(),
        daemon_instance_id: state.instance_id.clone(),
        action: ControlAction::from_str(action)
            .unwrap_or_else(|_| ControlAction::Other(action.to_owned())),
        target: None,
        uid: uid.map(str::to_owned),
        generation,
        definition: None,
        created_at: now_iso(),
    }
}

fn record_from_site(
    site: &rpx_core::config::NormalizedConfigSite,
    existing: Option<&PersistentServiceRecord>,
) -> PersistentServiceRecord {
    let input = &site.input;
    let uid = existing.map_or_else(generate_service_uid, |record| record.uid.clone());
    let generation = existing.map_or(1, |record| record.generation + 1);
    let created_at = existing.map_or_else(now_iso, |record| record.created_at.clone());
    let mut record = PersistentServiceRecord::new_managed(
        uid,
        input.cwd.clone(),
        input.command.clone(),
        created_at,
    );
    record.generation = generation;
    record.id.clone_from(&input.id);
    record.to.clone_from(&input.to);
    record.cwd_key.clone_from(&input.cwd_key);
    record.service_type = Some(
        ServiceType::from_str(&input.service_type)
            .unwrap_or_else(|_| ServiceType::Other(input.service_type.clone())),
    );
    record.env.clone_from(&input.env);
    record.idle_timeout_ms = Some(input.idle_timeout_ms);
    record.check_cwd_on_idle = input.check_cwd_on_idle;
    record.upstream_port = input.upstream_port;
    record.routes.clone_from(&input.routes);
    record.self_registers = input.self_registers;
    record.listen_port_start = input.listen_port_start;
    if let Some(listen) = &input.listen {
        record.listen = Some(ListenValue::Listener(ListenerConfig {
            protocol: Some(
                ListenerProtocol::from_str(listen.protocol.as_str())
                    .unwrap_or_else(|_| ListenerProtocol::Other(listen.protocol.clone())),
            ),
            address: Some(listen.address.clone()),
            port: listen.port.as_ref().map(|port| match port {
                rpx_core::config::ListenPort::Number(number) => json!(number),
                rpx_core::config::ListenPort::Keyword(keyword) => json!(keyword),
            }),
            resolved_address: listen.resolved_address.clone(),
            resolved_port: listen.resolved_port,
            local_address: None,
        }));
    }
    if !site.depends_on.is_empty() {
        record.depends_on_selector = Some(
            site.depends_on
                .iter()
                .map(|selector| {
                    if let Some((alias, target)) = selector.split_once('=') {
                        json!({ "alias": alias, "selector": target })
                    } else {
                        json!({ "selector": selector })
                    }
                })
                .collect(),
        );
    }
    // A dashboard pin is a runtime overlay: re-applying the same config keeps
    // it, but a replacement that can no longer carry a single-backend pin must
    // drop it.
    record.pinned_upstream_port = existing
        .and_then(|current| current.pinned_upstream_port)
        .filter(|_| record.is_pinable_definition());
    record
}

fn cli_env_map(entries: &[String]) -> Result<Option<BTreeMap<String, String>>> {
    let mut env: Option<BTreeMap<String, String>> = None;
    for entry in entries {
        let Some((key, value)) = entry.split_once('=') else {
            bail!("invalid --env; expected KEY=VALUE");
        };
        if key.is_empty() {
            bail!("invalid --env; expected KEY=VALUE");
        }
        env.get_or_insert_with(BTreeMap::new).insert(key.to_owned(), value.to_owned());
    }
    Ok(env)
}

fn normalize_cli_dependencies(
    entries: &[String],
    base_cwd: &Path,
) -> Result<Vec<crate::dependency::DependencyValue>> {
    let mut values = Vec::new();
    for entry in entries {
        if entry.is_empty() {
            bail!("--depends-on requires a non-empty selector");
        }
        let mut value = crate::dependency::normalize_dependency_value(entry, base_cwd)?;
        if let crate::dependency::SelectorKind::Config { path, .. } = &mut value.selector
            && !Path::new(path.as_str()).is_absolute()
        {
            *path =
                absolute_path(base_cwd, Path::new(path.as_str())).to_string_lossy().into_owned();
        }
        values.push(value);
    }
    Ok(values)
}

fn apply_record_dependencies(
    record: &mut PersistentServiceRecord,
    values: &[crate::dependency::DependencyValue],
    virtual_records: &mut Vec<PersistentServiceRecord>,
) -> Result<()> {
    record.depends_on = None;
    record.depends_on_selector = None;
    if let Some(position) = virtual_records.iter().position(|item| item.uid == record.uid) {
        virtual_records[position] = record.clone();
    } else {
        virtual_records.push(record.clone());
    }
    let mut aliases = std::collections::HashSet::new();
    let mut seen_edges = std::collections::HashSet::new();
    let mut edges = Vec::new();
    let mut dangling = Vec::new();
    for value in values {
        match &value.selector {
            crate::dependency::SelectorKind::Ref(_)
            | crate::dependency::SelectorKind::Config { .. } => {
                bail!(
                    "ref: and config: dependency selectors are only valid inside --config batches"
                );
            }
            _ => {}
        }
        if let Some(alias) = &value.alias
            && !aliases.insert(alias.clone())
        {
            bail!("duplicate dependency alias {alias:?}");
        }
        match crate::dependency::resolve_dependency_selector(virtual_records, &value.selector) {
            crate::dependency::SelectorResolution::Match(target) => {
                if target.uid == record.uid {
                    bail!("invalid self dependency on {}", record.uid);
                }
                let target_uid = target.uid.clone();
                let edge_key = (value.alias.clone(), target_uid.clone());
                if seen_edges.insert(edge_key) {
                    let mut edge = serde_json::Map::new();
                    edge.insert("uid".to_owned(), Value::String(target_uid));
                    if let Some(alias) = &value.alias {
                        edge.insert("alias".to_owned(), Value::String(alias.clone()));
                    }
                    edges.push(Value::Object(edge));
                }
            }
            crate::dependency::SelectorResolution::Ambiguous(count) => {
                bail!(
                    "dependency selector {:?} matches {count} services; use a unique selector",
                    value.raw
                );
            }
            crate::dependency::SelectorResolution::NotFound => {
                if matches!(
                    value.selector,
                    crate::dependency::SelectorKind::Uid(_)
                        | crate::dependency::SelectorKind::Port(_)
                ) {
                    bail!(
                        "dependency selector {:?} could not be resolved (uid/port selectors must reference an existing service)",
                        value.raw
                    );
                }
                let mut entry = serde_json::Map::new();
                entry.insert("selector".to_owned(), Value::String(value.raw.clone()));
                if let Some(alias) = &value.alias {
                    entry.insert("alias".to_owned(), Value::String(alias.clone()));
                }
                dangling.push(Value::Object(entry));
            }
        }
    }
    if !edges.is_empty() {
        record.depends_on = Some(edges);
    }
    if !dangling.is_empty() {
        record.depends_on_selector = Some(dangling);
    }
    if let Some(position) = virtual_records.iter().position(|item| item.uid == record.uid) {
        virtual_records[position] = record.clone();
    }
    Ok(())
}

const MAX_CONFIG_IMPORT_DEPTH: usize = 5;

fn canonical_config_path(path: &Path) -> Result<PathBuf> {
    std::fs::canonicalize(path).map_err(|error| {
        if error.kind() == std::io::ErrorKind::NotFound {
            anyhow::anyhow!("config dependency file not found: {}", path.display())
        } else {
            anyhow::anyhow!("failed to resolve config dependency file {}: {error}", path.display())
        }
    })
}

struct ConfigExpander {
    expanded: Vec<rpx_core::config::NormalizedConfigSite>,
    ref_owners: BTreeMap<String, PathBuf>,
    added: std::collections::HashSet<(PathBuf, usize)>,
}

impl ConfigExpander {
    fn add_file(
        &mut self,
        sites: &[rpx_core::config::NormalizedConfigSite],
        file_path: &Path,
        chain: &[PathBuf],
    ) -> Result<()> {
        if chain.len() > MAX_CONFIG_IMPORT_DEPTH {
            let display = chain
                .iter()
                .map(|path| path.display().to_string())
                .collect::<Vec<_>>()
                .join(" -> ");
            bail!("config import nested deeper than {MAX_CONFIG_IMPORT_DEPTH} files: {display}");
        }
        let file_dir = file_path.parent().unwrap_or_else(|| Path::new("/"));
        for site in sites {
            let file_site_key = (file_path.to_path_buf(), site.index);
            if !self.added.insert(file_site_key) {
                continue;
            }
            if let Some(ref_name) = &site.ref_name {
                if let Some(owner) = self.ref_owners.get(ref_name) {
                    if owner != file_path {
                        bail!(
                            "config ref {ref_name:?} is declared by both {} and {}; rename one of them",
                            owner.display(),
                            file_path.display()
                        );
                    }
                } else {
                    self.ref_owners.insert(ref_name.clone(), file_path.to_path_buf());
                }
            }
            let mut depends_on = Vec::new();
            for raw in &site.depends_on {
                let value = crate::dependency::normalize_dependency_value(raw, file_dir)?;
                let text = if let crate::dependency::SelectorKind::Config { path, ref_name } =
                    &value.selector
                {
                    let candidate = absolute_path(file_dir, Path::new(path));
                    let target_path = canonical_config_path(&candidate)?;
                    if chain.contains(&target_path) {
                        let mut display_chain = chain.to_vec();
                        display_chain.push(target_path.clone());
                        let display = display_chain
                            .iter()
                            .map(|path| path.display().to_string())
                            .collect::<Vec<_>>()
                            .join(" -> ");
                        bail!("config import cycle: {display}");
                    }
                    let loaded = FsConfigSource.load_project_config(&target_path)?;
                    let selected =
                        select_config_sites(&loaded.sites, std::slice::from_ref(ref_name))
                            .map_err(|error| {
                                anyhow::anyhow!(
                                    "config ref not found: {}#{} ({error})",
                                    target_path.display(),
                                    ref_name
                                )
                            })?;
                    let mut next_chain = chain.to_vec();
                    next_chain.push(target_path.clone());
                    self.add_file(&selected, &target_path, &next_chain)?;
                    value.alias.as_ref().map_or_else(
                        || format!("ref:{ref_name}"),
                        |alias| format!("{alias}=ref:{ref_name}"),
                    )
                } else {
                    let selector = crate::dependency::serialize_selector(&value.selector);
                    value
                        .alias
                        .as_ref()
                        .map_or_else(|| selector.clone(), |alias| format!("{alias}={selector}"))
                };
                depends_on.push(text);
            }
            let mut copy = site.clone();
            copy.index = self.expanded.len();
            copy.depends_on = depends_on;
            self.expanded.push(copy);
        }
        Ok(())
    }
}

fn expand_config_refs(
    root_path: &Path,
    root_sites: &[rpx_core::config::NormalizedConfigSite],
) -> Result<Vec<rpx_core::config::NormalizedConfigSite>> {
    let canonical_root = canonical_config_path(root_path)?;
    let mut expander = ConfigExpander {
        expanded: Vec::new(),
        ref_owners: BTreeMap::new(),
        added: std::collections::HashSet::new(),
    };
    expander.add_file(root_sites, &canonical_root, std::slice::from_ref(&canonical_root))?;
    Ok(expander.expanded)
}

fn config_site_has_identity(input: &rpx_core::config::NormalizedServiceInput) -> bool {
    if input.id.as_deref().is_some_and(|value| !value.is_empty())
        || input.to.as_deref().is_some_and(|value| !value.is_empty())
    {
        return true;
    }
    if input.cwd_key.is_set() && !input.cwd.is_empty() {
        return true;
    }
    input.listen.as_ref().is_some_and(|listen| {
        listen.resolved_address.as_deref().is_some_and(|value| !value.is_empty())
            && listen.resolved_port.is_some()
    })
}

/// Normalized listener port for locator comparison: resolved numeric port wins,
/// otherwise the requested numeric port, otherwise a symbolic keyword verbatim.
enum LocatorPort {
    Num(u16),
    Keyword(String),
}

fn record_listener_port(listener: &ListenerConfig) -> Option<LocatorPort> {
    if let Some(port) = listener.resolved_port {
        return Some(LocatorPort::Num(port));
    }
    let value = listener.port.as_ref()?;
    if let Some(number) = value.as_u64().and_then(|n| u16::try_from(n).ok()) {
        Some(LocatorPort::Num(number))
    } else {
        value.as_str().map(str::to_owned).map(LocatorPort::Keyword)
    }
}

fn input_listener_port(listen: &rpx_core::config::ListenerTarget) -> Option<LocatorPort> {
    if let Some(port) = listen.resolved_port {
        return Some(LocatorPort::Num(port));
    }
    listen.port.as_ref().map(|port| match port {
        rpx_core::config::ListenPort::Number(number) => LocatorPort::Num(*number),
        rpx_core::config::ListenPort::Keyword(keyword) => LocatorPort::Keyword(keyword.clone()),
    })
}

fn locator_port_matches(
    record: &ListenerConfig,
    listen: &rpx_core::config::ListenerTarget,
) -> bool {
    match (record_listener_port(record), input_listener_port(listen)) {
        (Some(LocatorPort::Num(a)), Some(LocatorPort::Num(b))) => a == b,
        (Some(LocatorPort::Keyword(a)), Some(LocatorPort::Keyword(b))) => a == b,
        (None, None) => true,
        _ => false,
    }
}

/// Match a stored record against a config definition's listener locator,
/// mirroring the TS baseline `locatorMatches`: resolved address/port fall back
/// to the requested address/port so legacy records and not-yet-started
/// definitions still compare.
fn listener_matches_input(
    record: &PersistentServiceRecord,
    listen: &rpx_core::config::ListenerTarget,
) -> bool {
    let Some(ListenValue::Listener(record_listener)) = &record.listen else {
        return false;
    };
    let record_protocol =
        record_listener.protocol.as_ref().map_or("https", ListenerProtocol::as_str);
    if record_protocol != listen.protocol {
        return false;
    }
    let record_address =
        record_listener.resolved_address.as_deref().or(record_listener.address.as_deref());
    let input_address = listen.resolved_address.as_deref().unwrap_or(&listen.address);
    if record_address != Some(input_address) {
        return false;
    }
    locator_port_matches(record_listener, listen)
}

fn find_config_target(
    records: &[PersistentServiceRecord],
    site: &rpx_core::config::NormalizedConfigSite,
) -> Option<usize> {
    let input = &site.input;
    if let Some(id) = input.id.as_deref() {
        return records.iter().position(|record| record.id.as_deref() == Some(id));
    }
    if let Some(to) = input.to.as_deref() {
        return records.iter().position(|record| record.to.as_deref() == Some(to));
    }
    let listener_locatable = input.listen.as_ref().is_some_and(|listen| {
        let address = listen.resolved_address.as_deref().unwrap_or(&listen.address);
        !address.is_empty() && (listen.resolved_port.is_some() || listen.port.is_some())
    });
    if let Some(listen) = input.listen.as_ref()
        && listener_locatable
    {
        return records.iter().position(|record| listener_matches_input(record, listen));
    }
    if input.cwd_key.is_set() && !input.cwd.is_empty() {
        return records.iter().position(|record| {
            record.cwd_key == input.cwd_key && record.cwd.as_deref() == Some(input.cwd.as_str())
        });
    }
    None
}

struct ConfigBatchItem {
    site: rpx_core::config::NormalizedConfigSite,
    uid: Option<String>,
    persistent: bool,
}

struct ConfigBatchPlan {
    items: Vec<ConfigBatchItem>,
    start_order: Vec<usize>,
    written: Vec<PersistentServiceRecord>,
}

pub(crate) fn assert_config_dependency_acyclic(records: &[PersistentServiceRecord]) -> Result<()> {
    fn visit(
        uid: &str,
        records: &[PersistentServiceRecord],
        marks: &mut BTreeMap<String, u8>,
        trail: &mut Vec<String>,
    ) -> Result<()> {
        match marks.get(uid).copied() {
            Some(2) => return Ok(()),
            Some(1) => {
                let mut cycle = trail.clone();
                cycle.push(uid.to_owned());
                bail!("dependency cycle detected: {}", cycle.join(" -> "));
            }
            _ => {}
        }
        marks.insert(uid.to_owned(), 1);
        trail.push(uid.to_owned());
        let record = records.iter().find(|record| record.uid == uid);
        if let Some(record) = record {
            for dependency in crate::dependency::dependency_uids(record, records) {
                if records.iter().any(|candidate| candidate.uid == dependency) {
                    visit(&dependency, records, marks, trail)?;
                }
            }
        }
        trail.pop();
        marks.insert(uid.to_owned(), 2);
        Ok(())
    }
    let mut marks = BTreeMap::new();
    for record in records {
        let mut trail = Vec::new();
        visit(&record.uid, records, &mut marks, &mut trail)?;
    }
    Ok(())
}

fn config_start_order(
    items: &[ConfigBatchItem],
    records: &[PersistentServiceRecord],
) -> Result<Vec<usize>> {
    let mut by_uid = BTreeMap::new();
    for (index, item) in items.iter().enumerate() {
        if let Some(uid) = &item.uid {
            by_uid.insert(uid.clone(), index);
        }
    }
    let mut indegree = vec![0usize; items.len()];
    let mut dependents: Vec<Vec<usize>> = vec![Vec::new(); items.len()];
    for (index, item) in items.iter().enumerate() {
        let Some(uid) = &item.uid else { continue };
        let Some(record) = records.iter().find(|record| record.uid == *uid) else { continue };
        let mut seen_sources = std::collections::HashSet::new();
        for dependency in crate::dependency::dependency_uids(record, records) {
            if let Some(source) = by_uid.get(&dependency).copied()
                && source != index
                && seen_sources.insert(source)
            {
                dependents[source].push(index);
                indegree[index] += 1;
            }
        }
    }
    let mut ready: std::collections::BTreeSet<usize> = indegree
        .iter()
        .enumerate()
        .filter_map(|(index, degree)| (*degree == 0).then_some(index))
        .collect();
    let mut order = Vec::new();
    while let Some(next) = ready.pop_first() {
        order.push(next);
        for dependent in &dependents[next] {
            indegree[*dependent] -= 1;
            if indegree[*dependent] == 0 {
                ready.insert(*dependent);
            }
        }
    }
    if order.len() != items.len() {
        bail!("dependency cycle detected in config batch");
    }
    Ok(order)
}

#[allow(clippy::too_many_lines)]
fn plan_config_batch(
    sites: &[rpx_core::config::NormalizedConfigSite],
    current_records: &[PersistentServiceRecord],
    force: bool,
    verb: &str,
) -> Result<ConfigBatchPlan> {
    if sites.is_empty() {
        bail!("config contains no service items");
    }
    let mut refs = BTreeMap::new();
    for (index, site) in sites.iter().enumerate() {
        if let Some(ref_name) = &site.ref_name {
            if !crate::dependency::is_valid_alias(ref_name) || ref_name == "dep" {
                bail!("invalid config managed site ref {ref_name:?}");
            }
            if refs.insert(ref_name.clone(), index).is_some() {
                bail!("duplicate config managed site ref {ref_name:?}");
            }
        }
    }
    let mut used_uids: std::collections::HashSet<String> =
        current_records.iter().map(|record| record.uid.clone()).collect();
    let mut virtual_records = current_records.to_vec();
    let mut items = Vec::new();
    for site in sites {
        if !config_site_has_identity(&site.input) {
            if verb == "register" {
                bail!("persistent identity required for config register");
            }
            if !site.depends_on.is_empty() {
                bail!("identity-free config sites cannot declare dependencies");
            }
            items.push(ConfigBatchItem { site: site.clone(), uid: None, persistent: false });
            continue;
        }
        let existing =
            find_config_target(current_records, site).map(|index| current_records[index].clone());
        if existing.is_some() && !force {
            bail!("config managed site conflict on existing definition");
        }
        let uid = if let Some(record) = &existing {
            record.uid.clone()
        } else {
            let mut generated = generate_service_uid();
            while used_uids.contains(&generated) {
                generated = generate_service_uid();
            }
            used_uids.insert(generated.clone());
            generated
        };
        if items.iter().any(|item: &ConfigBatchItem| item.uid.as_deref() == Some(uid.as_str())) {
            bail!("config batch resolves multiple sites to uid {uid}");
        }
        let mut record = record_from_site(site, existing.as_ref());
        record.uid.clone_from(&uid);
        record.depends_on = None;
        record.depends_on_selector = None;
        if let Some(position) = virtual_records.iter().position(|item| item.uid == uid) {
            virtual_records[position] = record.clone();
        } else {
            virtual_records.push(record);
        }
        items.push(ConfigBatchItem { site: site.clone(), uid: Some(uid), persistent: true });
    }
    for item in &items {
        let Some(uid) = item.uid.as_deref() else { continue };
        let Some(record) = virtual_records.iter().find(|record| record.uid == uid).cloned() else {
            continue;
        };
        if let Some(other) =
            virtual_records.iter().find(|other| other.uid != uid && other.conflicts_with(&record))
        {
            bail!("config managed site conflict on uid {uid} with existing service {}", other.uid);
        }
    }
    for index in 0..items.len() {
        if !items[index].persistent {
            continue;
        }
        let uid = items[index].uid.clone().unwrap_or_default();
        let site = items[index].site.clone();
        let mut aliases = std::collections::HashSet::new();
        let mut seen_edges = std::collections::HashSet::new();
        let mut edges = Vec::new();
        let mut dangling = Vec::new();
        for raw in &site.depends_on {
            let value = crate::dependency::parse_dependency_value(raw)?;
            match &value.selector {
                crate::dependency::SelectorKind::Ref(ref_name) => {
                    let Some(&target_index) = refs.get(ref_name) else {
                        bail!("config ref dependency target is not selected: {raw:?}");
                    };
                    let target = &items[target_index];
                    let Some(target_uid) = target.uid.clone().filter(|_| target.persistent) else {
                        bail!(
                            "config ref dependency must target a persistent config site: {raw:?}"
                        );
                    };
                    let alias = value.alias.clone().unwrap_or_else(|| ref_name.clone());
                    if !aliases.insert(alias.clone()) {
                        bail!("duplicate dependency alias {alias:?}");
                    }
                    if target_uid == uid {
                        bail!("invalid self dependency on {uid}");
                    }
                    if seen_edges.insert((Some(alias.clone()), target_uid.clone())) {
                        edges.push(json!({ "alias": alias, "uid": target_uid }));
                    }
                    let mut selector_entry = serde_json::Map::new();
                    selector_entry
                        .insert("selector".to_owned(), Value::String(format!("ref:{ref_name}")));
                    if let Some(alias) = &value.alias {
                        selector_entry.insert("alias".to_owned(), Value::String(alias.clone()));
                    }
                    dangling.push(Value::Object(selector_entry));
                }
                crate::dependency::SelectorKind::Config { .. } => {
                    bail!("config dependency selector was not expanded: {raw:?}");
                }
                _ => {
                    if let Some(alias) = &value.alias
                        && !aliases.insert(alias.clone())
                    {
                        bail!("duplicate dependency alias {alias:?}");
                    }
                    match crate::dependency::resolve_dependency_selector(
                        &virtual_records,
                        &value.selector,
                    ) {
                        crate::dependency::SelectorResolution::Match(target) => {
                            if target.uid == uid {
                                bail!("invalid self dependency on {uid}");
                            }
                            if seen_edges.insert((value.alias.clone(), target.uid.clone())) {
                                let mut edge = serde_json::Map::new();
                                edge.insert("uid".to_owned(), Value::String(target.uid.clone()));
                                if let Some(alias) = &value.alias {
                                    edge.insert("alias".to_owned(), Value::String(alias.clone()));
                                }
                                edges.push(Value::Object(edge));
                            }
                        }
                        crate::dependency::SelectorResolution::Ambiguous(count) => {
                            bail!(
                                "dependency selector {:?} matches {count} services; use a unique selector",
                                value.raw
                            );
                        }
                        crate::dependency::SelectorResolution::NotFound => {
                            if matches!(
                                value.selector,
                                crate::dependency::SelectorKind::Uid(_)
                                    | crate::dependency::SelectorKind::Port(_)
                            ) {
                                bail!(
                                    "dependency selector {:?} could not be resolved (uid/port selectors must reference an existing service)",
                                    crate::dependency::serialize_selector(&value.selector)
                                );
                            }
                            let mut entry = serde_json::Map::new();
                            entry.insert(
                                "selector".to_owned(),
                                Value::String(crate::dependency::serialize_selector(
                                    &value.selector,
                                )),
                            );
                            if let Some(alias) = &value.alias {
                                entry.insert("alias".to_owned(), Value::String(alias.clone()));
                            }
                            dangling.push(Value::Object(entry));
                        }
                    }
                }
            }
        }
        if let Some(record) = virtual_records.iter_mut().find(|record| record.uid == uid) {
            record.depends_on = (!edges.is_empty()).then_some(edges);
            record.depends_on_selector = (!dangling.is_empty()).then_some(dangling);
        }
    }
    assert_config_dependency_acyclic(&virtual_records)?;
    let start_order = config_start_order(&items, &virtual_records)?;
    let written: Vec<PersistentServiceRecord> = items
        .iter()
        .filter_map(|item| {
            let uid = item.uid.as_deref()?;
            virtual_records.iter().find(|record| record.uid == uid).cloned()
        })
        .collect();
    Ok(ConfigBatchPlan { items, start_order, written })
}

fn ephemeral_definition(
    input: &rpx_core::config::NormalizedServiceInput,
) -> Result<rpx_core::state::EphemeralDefinition> {
    let mut value = serde_json::to_value(input)?;
    let Some(object) = value.as_object_mut() else {
        bail!("failed to serialize ephemeral service definition");
    };
    let cwd = object.remove("cwd").and_then(|value| value.as_str().map(str::to_owned));
    let command = object.remove("command").and_then(|value| serde_json::from_value(value).ok());
    let to = object.remove("to").and_then(|value| value.as_str().map(str::to_owned));
    let id = object.remove("id").and_then(|value| value.as_str().map(str::to_owned));
    let upstream_port = object
        .remove("upstreamPort")
        .and_then(|value| value.as_u64())
        .and_then(|value| u16::try_from(value).ok());
    let listen = object.remove("listen");
    Ok(rpx_core::state::EphemeralDefinition {
        cwd,
        command,
        to,
        id,
        upstream_port,
        listen,
        extra: object.clone(),
    })
}

#[allow(clippy::too_many_lines)]
fn run_define(verb: &str, args: &ServiceCreateArgs) -> Result<()> {
    let cwd = std::env::current_dir()?;
    let (rpx_dir, registry_dir) =
        paths_for(args.common.rpx_dir.as_ref(), args.common.registry_dir.as_ref());
    if args.check_cwd && args.no_check_cwd {
        bail!("--check-cwd and --no-check-cwd are mutually exclusive");
    }
    // TS baseline define() validation (cli.ts:603-615).
    if let Some(id) = &args.common.id {
        validate_service_id(id)?;
    }
    if (args.clean_urls || args.change_origin) && args.from.is_none() {
        bail!("--clean-urls and --change-origin require static --from registration");
    }
    if args.from.is_some() {
        let managed_present = !args.env.is_empty()
            || args.idle_timeout.is_some()
            || args.upstream_port.is_some()
            || args.service_type.is_some()
            || args.check_cwd
            || args.no_check_cwd;
        if managed_present {
            bail!("managed process options are not valid for static registration");
        }
        if verb != "register" || !args.command.is_empty() || args.common.to.is_none() {
            bail!("static registration requires --from and --to without command argv");
        }
    }
    if !args.refs.is_empty() && args.config.is_none() {
        bail!("--ref requires --config");
    }
    if args.scope_root.is_some() && args.config.is_none() {
        bail!("--scope-root definitions require --config");
    }
    if let Some(config_path) = &args.config {
        if !args.depends_on.is_empty() && args.refs.is_empty() {
            bail!("--depends-on with --config requires an explicit --ref");
        }
        if verb == "start" && args.skip_spawn {
            bail!("start --config does not accept --skip-spawn");
        }
        let incompatible = [
            ("--uid", args.common.uid.is_some()),
            ("--id", args.common.id.is_some()),
            ("--to", args.common.to.is_some()),
            ("--listen-port", args.common.listen_port.is_some()),
            ("--cwd", args.common.cwd.is_some()),
            ("--cwd-key", args.common.cwd_key.is_some()),
            ("--from", args.from.is_some()),
            ("--service-type", args.service_type.is_some()),
            ("--listen-protocol", args.listen_protocol.is_some()),
            ("--listen-address", args.listen_address.is_some()),
            ("--listen-port-start", args.listen_port_start.is_some()),
            ("--upstream-port", args.upstream_port.is_some()),
            ("--idle-timeout", args.idle_timeout.is_some()),
            ("--check-cwd", args.check_cwd),
            ("--no-check-cwd", args.no_check_cwd),
            ("--clean-urls", args.clean_urls),
            ("--change-origin", args.change_origin),
            ("command", !args.command.is_empty()),
            ("selector", args.selector.is_some()),
        ];
        let names: Vec<&str> = incompatible
            .into_iter()
            .filter_map(|(name, present)| present.then_some(name))
            .collect();
        if !names.is_empty() {
            bail!("--config cannot be combined with {}", names.join(", "));
        }
        let path = absolute_path(&cwd, config_path);
        let loaded = FsConfigSource.load_project_config(&path)?;
        let root_path = loaded.path.clone();
        let mut root_sites = select_config_sites(&loaded.sites, &args.refs)?;
        let cli_env = cli_env_map(&args.env)?;
        let cli_deps = normalize_cli_dependencies(&args.depends_on, &cwd)?;
        if !cli_deps.is_empty() && args.refs.len() > 1 {
            bail!("--depends-on with --config requires a single --ref");
        }
        if cli_env.is_some() || !cli_deps.is_empty() {
            for site in &mut root_sites {
                // `select_config_sites` also pulls local ref dependencies of the
                // selected sites. CLI overlays belong only to explicitly named
                // refs, or to every site when no `--ref` was given.
                if !args.refs.is_empty()
                    && !site
                        .ref_name
                        .as_deref()
                        .is_some_and(|name| args.refs.iter().any(|selected| selected == name))
                {
                    continue;
                }
                if let Some(env) = &cli_env {
                    let map = site.input.env.get_or_insert_with(BTreeMap::new);
                    for (key, value) in env {
                        map.insert(key.clone(), value.clone());
                    }
                }
                for dependency in &cli_deps {
                    let selector = crate::dependency::serialize_selector(&dependency.selector);
                    let text = dependency
                        .alias
                        .as_ref()
                        .map_or_else(|| selector.clone(), |alias| format!("{alias}={selector}"));
                    site.depends_on.push(text);
                }
            }
        }
        let sites = expand_config_refs(&root_path, &root_sites)?;
        if let Some(root) = &args.scope_root {
            let base = root_path.parent().unwrap_or(Path::new("."));
            for site in &sites {
                let cwd = absolute_path(base, Path::new(&site.input.cwd));
                assert_project_scope(root, &cwd.to_string_lossy())?;
            }
        }
        let lock = acquire_registry_lock(&registry_dir, Duration::from_secs(5))?;
        let current_records = read_registry_records(&registry_dir)?;
        let plan = plan_config_batch(&sites, &current_records, args.force, verb)?;
        let previous: Vec<Option<PersistentServiceRecord>> = plan
            .written
            .iter()
            .map(|record| {
                current_records.iter().find(|candidate| candidate.uid == record.uid).cloned()
            })
            .collect();
        for (index, record) in plan.written.iter().enumerate() {
            if let Err(error) = write_registry_record(&registry_dir, record) {
                for (previous_index, old_record) in previous.iter().enumerate().take(index + 1) {
                    if let Some(old_record) = old_record {
                        let _ = write_registry_record(&registry_dir, old_record);
                    } else if let Some(new_record) = plan.written.get(previous_index) {
                        let _ = remove_registry_record(&registry_dir, &new_record.uid);
                    }
                }
                return Err(error);
            }
        }
        drop(lock);
        if verb == "register" {
            notify_daemon_reconcile(&rpx_dir);
        }
        let mut ephemeral_services: BTreeMap<usize, Value> = BTreeMap::new();
        if verb == "start" && !args.skip_spawn {
            let mut extra = Vec::new();
            if let Some(dir) = &args.common.rpx_dir {
                extra.extend(["--rpx-dir".to_owned(), dir.to_string_lossy().into_owned()]);
            }
            if let Some(dir) = &args.common.registry_dir {
                extra.extend(["--registry-dir".to_owned(), dir.to_string_lossy().into_owned()]);
            }
            let (state, _) = ensure_daemon_for_services(&rpx_dir, &registry_dir, &extra)?;
            if !state.on_demand {
                bail!(
                    "daemon does not support service control; restart it with `rpx daemon:stop && rpx daemon:start`"
                );
            }
            for index in &plan.start_order {
                let item = &plan.items[*index];
                let label = item
                    .site
                    .ref_name
                    .as_deref()
                    .or(item.site.input.id.as_deref())
                    .or(item.site.input.to.as_deref())
                    .unwrap_or("site");
                if item.persistent {
                    let uid = item.uid.as_deref().unwrap_or_default();
                    let Some(record) = plan.written.iter().find(|record| record.uid == uid) else {
                        continue;
                    };
                    if record.to.is_some() {
                        ensure_shared_gateway_available(&state)?;
                    }
                    let request =
                        make_control(&state, "start", Some(&record.uid), Some(record.generation));
                    let timeout =
                        Duration::from_millis(state.startup_timeout_ms.unwrap_or(120_000) + 5000);
                    if let Err(error) = send_control(&rpx_dir, &state, &request, timeout) {
                        if args.json {
                            let (code, message) = split_service_error(&format!("{error:#}"));
                            let row = failed_definition_row(
                                verb,
                                item.uid.as_deref(),
                                Some(label),
                                &code,
                                &message,
                            );
                            println!("{}", serde_json::to_string_pretty(&json!([row]))?);
                            std::process::exit(1);
                        }
                        return Err(error).with_context(|| {
                            format!("failed to start config site {label} ({uid})")
                        });
                    }
                } else {
                    let mut request = make_control(&state, "create-ephemeral", None, None);
                    request.definition = Some(ephemeral_definition(&item.site.input)?);
                    let timeout =
                        Duration::from_millis(state.startup_timeout_ms.unwrap_or(120_000) + 5000);
                    let result = match send_control(&rpx_dir, &state, &request, timeout) {
                        Ok(result) => result,
                        Err(error) => {
                            if args.json {
                                let (code, message) = split_service_error(&format!("{error:#}"));
                                let row = failed_definition_row(
                                    verb,
                                    item.uid.as_deref(),
                                    Some(label),
                                    &code,
                                    &message,
                                );
                                println!("{}", serde_json::to_string_pretty(&json!([row]))?);
                                std::process::exit(1);
                            }
                            return Err(error)
                                .with_context(|| format!("failed to start config site {label}"));
                        }
                    };
                    if let Some(service) = result.service {
                        ephemeral_services.insert(*index, service);
                    }
                }
            }
        }
        let statuses = if verb == "start" { live_statuses(&rpx_dir) } else { Vec::new() };
        let current = read_registry_records(&registry_dir).unwrap_or(plan.written.clone());
        let mut rows = Vec::new();
        let mut output_records = Vec::new();
        for (index, item) in plan.items.iter().enumerate() {
            if let Some(uid) = &item.uid {
                let record = current
                    .iter()
                    .find(|record| record.uid == *uid)
                    .cloned()
                    .or_else(|| plan.written.iter().find(|record| record.uid == *uid).cloned());
                if let Some(record) = record {
                    let action = if verb == "start" { "started" } else { "registered" };
                    let status = statuses.iter().find(|status| status.uid == record.uid);
                    let (public_url, local_url) =
                        if status.is_some() { view_urls(&record) } else { (None, None) };
                    rows.push(
                        CommandRow {
                            verb,
                            ok: true,
                            action: Some(action),
                            record: Some(&record),
                            changed: ChangedFields::Null,
                            public_url,
                            local_url,
                            skip_spawn: args.skip_spawn,
                            state: status.map(|status| status.state.as_str()),
                            pid: status.and_then(|status| status.pid),
                            code: None,
                            message: None,
                            omit_code: false,
                        }
                        .render(),
                    );
                    output_records.push(record);
                }
            } else if let Some(service) = ephemeral_services.get(&index) {
                rows.push(service.clone());
            }
        }
        if args.json {
            // Batch output is a bare array of row objects (TS baseline emitJson
            // of batchRows); failures emit their failed row before exit 1.
            println!("{}", serde_json::to_string_pretty(&json!(rows))?);
        } else {
            for record in &output_records {
                print_record_summary(record, verb == "start", false, true);
            }
        }
        return Ok(());
    }
    let records = read_registry_records(&registry_dir)?;
    // Only an explicit uid identifies the record being redefined: the baseline
    // mints a fresh uid for anything else, so a repeated `--id`/`--to` is a
    // claim conflict (resolved with `--force`) rather than a silent update.
    let selector_token = args
        .selector
        .as_deref()
        .filter(|token| rpx_core::registry::is_service_uid(token))
        .or(args.common.uid.as_deref());
    let existing = if let Some(token) = selector_token {
        if args.force || args.command.is_empty() {
            records
                .iter()
                .find(|record| select_record(std::slice::from_ref(record), token).is_ok())
                .cloned()
        } else {
            Some(select_record(&records, token)?.clone())
        }
    } else {
        None
    };

    if args.command.is_empty() && args.from.is_none() {
        // `start <selector>` runs an existing definition; `register` without a
        // definition has nothing to write.
        if verb != "start" {
            bail!("register requires a command after -- or --config");
        }
        warn_runtime_unavailable(&rpx_dir);
        let mut common = args.common.clone();
        if let Some(raw) = common.listen_port.as_deref() {
            common.listen_port = Some(management_listener_port(raw)?.to_string());
        }
        let existing = match resolve_selector(&records, args.selector.as_deref(), &common) {
            Ok(existing) => existing,
            // Empty registry: the baseline dereferences the undefined service
            // view in `manage`, so `start` reports the V8 TypeError text.
            Err(_) if records.is_empty() => {
                bail!("undefined is not an object (evaluating 'service.uid')")
            }
            Err(error) => return Err(error),
        };
        {
            let mut extra = Vec::new();
            if let Some(dir) = &args.common.rpx_dir {
                extra.extend(["--rpx-dir".to_owned(), dir.to_string_lossy().into_owned()]);
            }
            let (state, _) = ensure_daemon_for_services(&rpx_dir, &registry_dir, &extra)?;
            // The baseline only rejects a *new* `--to` definition when no shared
            // gateway is planned; starting an existing hostname route is allowed
            // even if that listener is disabled or failed to bind.
            // The baseline emits the state it saw *before* the control request.
            let before = live_statuses(&rpx_dir);
            let request =
                make_control(&state, "start", Some(&existing.uid), Some(existing.generation));
            let timeout = Duration::from_millis(state.startup_timeout_ms.unwrap_or(120_000) + 5000);
            if let Err(error) = send_control(&rpx_dir, &state, &request, timeout) {
                if args.json {
                    let (code, message) = split_service_error(&format!("{error:#}"));
                    let row = failed_definition_row(
                        verb,
                        Some(&existing.uid),
                        existing.id.as_deref(),
                        &code,
                        &message,
                    );
                    println!("{}", serde_json::to_string_pretty(&row)?);
                    std::process::exit(1);
                }
                return Err(error);
            }
            let updated = read_registry_records(&registry_dir)
                .ok()
                .and_then(|records| records.into_iter().find(|record| record.uid == existing.uid))
                .unwrap_or_else(|| existing.clone());
            if args.json {
                let status = before.iter().find(|status| status.uid == existing.uid);
                let (public_url, local_url) =
                    if status.is_some() { view_urls(&updated) } else { (None, None) };
                let row = CommandRow {
                    verb,
                    ok: true,
                    action: Some("started"),
                    record: Some(&updated),
                    changed: ChangedFields::Absent,
                    public_url,
                    local_url,
                    skip_spawn: false,
                    state: status.map(|status| status.state.as_str()),
                    pid: status.and_then(|status| status.pid),
                    code: None,
                    message: None,
                    omit_code: true,
                }
                .render();
                println!("{}", serde_json::to_string_pretty(&row)?);
            } else {
                print_record_summary(&updated, true, false, false);
            }
        }
        return Ok(());
    }

    let cwd_value = canonical_cwd(args.common.cwd.as_deref().unwrap_or(&cwd))?;
    let to = args.common.to.as_deref().map(normalize_hostname).transpose()?;
    let listen = listener_from_args(args)?;
    let service_type = args.service_type.clone().unwrap_or_else(|| "web".to_owned());
    if service_type != "web" && service_type != "api" {
        bail!("invalid --service-type {service_type:?}; expected web or api");
    }
    let env_map = cli_env_map(&args.env)?;
    let dependency_values = normalize_cli_dependencies(&args.depends_on, &cwd)?;
    let idle_timeout_ms = match args.idle_timeout.as_deref() {
        Some(value) => parse_duration_ms(value)?,
        None => rpx_core::config::DEFAULT_IDLE_TIMEOUT_MS,
    };
    let check_cwd_on_idle = if args.check_cwd {
        Some(true)
    } else if args.no_check_cwd {
        Some(false)
    } else {
        None
    };
    let cwd_key = match &args.common.cwd_key {
        None => CwdKeyValue::Unset,
        Some(marker) if marker.is_empty() => CwdKeyValue::Null,
        Some(marker) => CwdKeyValue::Named(
            rpx_core::config::normalize_cwd_key(&cwd_value, Some(Some(marker.as_str())))
                .unwrap_or_else(|| marker.clone()),
        ),
    };
    let id = args.common.id.clone();
    let uid = match &args.common.uid {
        Some(uid) => {
            if !rpx_core::registry::is_service_uid(uid) {
                bail!("invalid service uid: {uid}");
            }
            uid.clone()
        }
        None => existing.as_ref().map_or_else(generate_service_uid, |record| record.uid.clone()),
    };

    let mut record = existing.clone().unwrap_or_else(|| {
        PersistentServiceRecord::new_managed(
            uid.clone(),
            cwd_value.clone(),
            args.command.clone(),
            now_iso(),
        )
    });
    record.uid = uid;
    record.cwd = Some(cwd_value);
    record.cwd_key = cwd_key;
    record.command = if args.command.is_empty() { None } else { Some(args.command.clone()) };
    record.id = id;
    record.to = to;
    // Static registrations carry no service type in the baseline.
    record.service_type = args.from.is_none().then(|| {
        ServiceType::from_str(&service_type)
            .unwrap_or_else(|_| ServiceType::Other(service_type.clone()))
    });
    record.env = env_map;
    record.idle_timeout_ms = Some(idle_timeout_ms);
    record.check_cwd_on_idle = check_cwd_on_idle;
    record.upstream_port = args.upstream_port;
    record.listen_port_start = args.listen_port_start;
    if args.clean_urls {
        record.clean_urls = Some(true);
    }
    if args.change_origin {
        record.change_origin = Some(true);
    }
    if let Some(from) = &args.from {
        record.from = Some(Value::String(from.clone()));
        record.kind = RecordKind::Static;
        record.cwd = None;
        record.cwd_key = CwdKeyValue::Unset;
        record.idle_timeout_ms = None;
    }
    record.listen = listen;
    record.pid = None;
    record.sleeping_since_at = None;
    record.depends_on = None;
    record.depends_on_selector = None;
    if !record.is_pinable_definition() {
        record.pinned_upstream_port = None;
    }

    let lock = acquire_registry_lock(&registry_dir, Duration::from_secs(5))?;
    let current_records = read_registry_records(&registry_dir)?;
    let existing_idx = existing
        .as_ref()
        .and_then(|record| current_records.iter().position(|item| item.uid == record.uid));
    let mut conflict_idx = None;
    for (index, candidate) in current_records.iter().enumerate() {
        if Some(index) == existing_idx {
            continue;
        }
        if candidate.uid == record.uid || candidate.conflicts_with(&record) {
            if args.force || candidate.uid == record.uid {
                conflict_idx = Some(index);
                break;
            }
            if args.json {
                let mut row = serde_json::Map::new();
                row.insert("ok".to_owned(), json!(false));
                row.insert("verb".to_owned(), json!(verb));
                row.insert("uid".to_owned(), Value::Null);
                row.insert("id".to_owned(), record.id.clone().map_or(Value::Null, Value::String));
                row.insert("publicUrl".to_owned(), Value::Null);
                row.insert("localUrl".to_owned(), Value::Null);
                row.insert("state".to_owned(), Value::Null);
                row.insert("pid".to_owned(), Value::Null);
                if args.skip_spawn {
                    row.insert("skipSpawn".to_owned(), json!(true));
                }
                row.insert("changedFields".to_owned(), Value::Null);
                row.insert("code".to_owned(), json!("claim_conflict"));
                row.insert("message".to_owned(), json!("claim_conflict"));
                println!("{}", serde_json::to_string_pretty(&Value::Object(row))?);
                std::process::exit(1);
            }
            bail!(
                "service conflicts with existing registration {} (id={:?}, to={:?}); pass --force to update it",
                candidate.uid,
                candidate.id,
                candidate.to
            );
        }
    }
    // The record this definition replaces (if any), so the reported change set
    // is relative to the definition it overwrites.
    let mut previous = existing.clone();
    if let Some(index) = existing_idx {
        record.generation = current_records[index].generation + 1;
        record.created_at.clone_from(&current_records[index].created_at);
    } else if let Some(index) = conflict_idx {
        record.uid.clone_from(&current_records[index].uid);
        record.generation = current_records[index].generation + 1;
        record.created_at.clone_from(&current_records[index].created_at);
        previous = Some(current_records[index].clone());
    } else {
        record.generation = 1;
        record.created_at = now_iso();
    }
    if record.kind == RecordKind::Static && record.listen.is_none() && record.to.is_none() {
        record.listen = Some(ListenValue::Listener(ListenerConfig {
            protocol: Some(ListenerProtocol::Https),
            address: Some("127.0.0.1".to_owned()),
            port: Some(json!("auto")),
            ..ListenerConfig::default()
        }));
    }
    let mut virtual_records = current_records.clone();
    apply_record_dependencies(&mut record, &dependency_values, &mut virtual_records)?;
    write_registry_record(&registry_dir, &record)?;
    drop(lock);
    if verb == "register" {
        notify_daemon_reconcile(&rpx_dir);
    }
    let mut output_record = record.clone();
    let mut output_statuses = Vec::new();

    if verb == "start" || (record.to.is_some() && !args.skip_spawn) {
        let mut extra = Vec::new();
        if let Some(dir) = &args.common.rpx_dir {
            extra.extend(["--rpx-dir".to_owned(), dir.to_string_lossy().into_owned()]);
        }
        if let Some(dir) = &args.common.registry_dir {
            extra.extend(["--registry-dir".to_owned(), dir.to_string_lossy().into_owned()]);
        }
        let (state, _) = ensure_daemon_for_services(&rpx_dir, &registry_dir, &extra)?;
        if record.to.is_some() {
            ensure_shared_gateway_available(&state)?;
        }
        if verb == "start" {
            if !state.on_demand {
                bail!(
                    "daemon does not support service control; restart it with `rpx daemon:stop && rpx daemon:start`"
                );
            }
            let request = make_control(&state, "start", Some(&record.uid), Some(record.generation));
            let timeout = Duration::from_millis(state.startup_timeout_ms.unwrap_or(120_000) + 5000);
            if let Err(error) = send_control(&rpx_dir, &state, &request, timeout) {
                if args.json {
                    let (code, message) = split_service_error(&format!("{error:#}"));
                    let row = failed_definition_row(
                        verb,
                        Some(&record.uid),
                        record.id.as_deref(),
                        &code,
                        &message,
                    );
                    println!("{}", serde_json::to_string_pretty(&row)?);
                    std::process::exit(1);
                }
                return Err(error);
            }
            output_statuses = live_statuses(&rpx_dir);
            if let Some(updated) = read_registry_records(&registry_dir)
                .ok()
                .and_then(|records| records.into_iter().find(|item| item.uid == record.uid))
            {
                output_record = updated;
            }
        }
    }
    if args.json {
        let action = if verb == "register" { "registered" } else { "started" };
        let public_url = if args.skip_spawn { None } else { view_urls(&output_record).0 };
        let row = CommandRow {
            verb,
            ok: true,
            action: Some(action),
            record: Some(&output_record),
            changed: ChangedFields::Fields(changed_fields(previous.as_ref(), &output_record)),
            public_url,
            local_url: None,
            skip_spawn: args.skip_spawn,
            state: None,
            pid: None,
            code: None,
            message: None,
            omit_code: false,
        }
        .render();
        println!("{}", serde_json::to_string_pretty(&row)?);
        let _ = &output_statuses;
    } else {
        let changed = changed_fields(previous.as_ref(), &output_record);
        // Baseline prints the update diff before the action line; a fresh static
        // registration also reports `kind, id, to, from` because those fields are
        // normalized after the initial empty definition.
        if !changed.is_empty() {
            println!("changed fields: {}", changed.join(", "));
        }
        print_record_summary(&output_record, verb == "start", args.skip_spawn, true);
    }
    Ok(())
}

fn print_record_summary(
    record: &PersistentServiceRecord,
    started: bool,
    skip_spawn: bool,
    show_target: bool,
) {
    let uid = record.uid.get(..8).unwrap_or(&record.uid);
    let target = record.to.as_deref().map_or_else(
        || match &record.listen {
            Some(ListenValue::Listener(listener)) => format!(
                "{}://{}:{}",
                listener.protocol.as_ref().map_or("https", ListenerProtocol::as_str),
                listener
                    .resolved_address
                    .as_deref()
                    .unwrap_or(listener.address.as_deref().unwrap_or("127.0.0.1")),
                listener.resolved_port.map_or_else(
                    || match &listener.port {
                        Some(Value::String(value)) => value.clone(),
                        Some(Value::Number(value)) => value.to_string(),
                        _ => "auto".to_owned(),
                    },
                    |port| port.to_string()
                )
            ),
            _ => "-".to_owned(),
        },
        |host| format!("https://{host}"),
    );
    let state = if started { "started" } else { "registered" };
    let id = record.id.as_deref().map(|id| format!(" ({id})")).unwrap_or_default();
    let target = if skip_spawn || !show_target { String::new() } else { format!(" {target}") };
    let skipped = if skip_spawn { " (daemon spawn skipped)" } else { "" };
    println!("{state} {uid}{id}{target}{skipped}");
}

/// Why the live runtime projection is missing, or `None` when it is available.
fn runtime_unavailable(rpx_dir: &Path) -> Option<String> {
    let live =
        read_daemon_state(rpx_dir).is_some_and(|state| state.on_demand && is_pid_alive(state.pid));
    (!live).then(|| "daemon is offline or does not support service status".to_owned())
}

/// The baseline warns on stderr instead of dropping ephemeral services silently.
fn warn_runtime_unavailable(rpx_dir: &Path) {
    if let Some(reason) = runtime_unavailable(rpx_dir) {
        crate::daemon_error!("warning: runtime unavailable; ephemeral services omitted ({reason})");
    }
}

fn listener_protocol(listener: &ListenerConfig) -> &str {
    listener.protocol.as_ref().map_or("https", ListenerProtocol::as_str)
}

/// `publicUrl`/`localUrl` for a service view, following the baseline rules:
/// a hostname wins, a loopback listener has no separate local URL, and a
/// wildcard bind advertises `localhost`.
fn view_urls(record: &PersistentServiceRecord) -> (Option<String>, Option<String>) {
    if let Some(host) = record.to.as_deref().filter(|host| !host.is_empty()) {
        return (Some(format!("https://{host}")), None);
    }
    let Some(ListenValue::Listener(listener)) = &record.listen else {
        return (None, None);
    };
    let public = match (listener.resolved_address.as_deref(), listener.resolved_port) {
        (Some(address), Some(port)) if !address.is_empty() => {
            Some(format!("{}://{address}:{port}", listener_protocol(listener)))
        }
        _ => None,
    };
    let local = local_url(listener);
    (public, local)
}

fn local_url(listener: &ListenerConfig) -> Option<String> {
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
        return Some(format!("{}://localhost:{port}", listener_protocol(listener)));
    }
    None
}

/// Dependency edges resolved against the same snapshot, so a caller can see
/// which checkout an alias points at and whether that target still exists.
fn dependency_edges(
    record: &PersistentServiceRecord,
    records: &[PersistentServiceRecord],
    statuses: &[runtime::ServiceStatus],
) -> Value {
    let Some(edges) = record.depends_on.as_deref() else {
        return Value::Null;
    };
    let rows: Vec<Value> = edges
        .iter()
        .filter_map(|edge| {
            let uid = edge.get("uid")?.as_str()?;
            let target = records.iter().find(|item| item.uid == uid);
            let state = match target {
                None => json!("pending"),
                Some(target) => statuses
                    .iter()
                    .find(|status| status.uid == target.uid)
                    .map_or(Value::Null, |status| {
                        let value = status.state.as_str();
                        json!(if value == "ready" { "running" } else { value })
                    }),
            };
            Some(json!({
                "alias": edge.get("alias").cloned().unwrap_or(Value::Null),
                "uid": uid,
                "state": state,
                "cwd": target.and_then(|target| target.cwd.clone()).map_or(Value::Null, Value::String),
                "cwdKey": target
                    .and_then(|target| serde_json::to_value(&target.cwd_key).ok())
                    .unwrap_or(Value::Null),
            }))
        })
        .collect();
    if rows.is_empty() { Value::Null } else { Value::Array(rows) }
}

/// `listen` with the runtime-resolved fields stripped, for a service that has no
/// live projection.
fn projected_listen(record: &PersistentServiceRecord, live: bool) -> Value {
    match &record.listen {
        None => Value::Null,
        Some(ListenValue::Disabled(disabled)) => json!(disabled),
        Some(ListenValue::Listener(listener)) => {
            let mut value = serde_json::to_value(listener).unwrap_or(Value::Null);
            if !live && let Some(object) = value.as_object_mut() {
                object.remove("resolvedAddress");
                object.remove("resolvedPort");
                object.remove("localAddress");
            }
            value
        }
    }
}

/// One `sites --json` row: the durable record plus the daemon projection, with
/// the same field semantics as the baseline's `serviceRows`.
/// The baseline's `deps`/`pending`/`unbound` summary line.
fn format_dependency_row(row: &Value) -> String {
    let mut parts = Vec::new();
    let resolved: Vec<String> = row
        .get("dependsOn")
        .and_then(Value::as_array)
        .map(|edges| {
            edges
                .iter()
                .filter_map(|edge| {
                    let uid = edge.get("uid").and_then(Value::as_str)?;
                    let short = uid.get(..8).unwrap_or(uid);
                    let name = edge.get("alias").and_then(Value::as_str).unwrap_or(short);
                    let label = edge.get("cwdKey").and_then(Value::as_str).unwrap_or(short);
                    let state = edge.get("state").and_then(Value::as_str).unwrap_or("unknown");
                    let where_ = edge
                        .get("cwd")
                        .and_then(Value::as_str)
                        .map_or_else(String::new, |cwd| format!(" {cwd}"));
                    Some(format!("{name}\u{2192}{label}({state}{where_})"))
                })
                .collect()
        })
        .unwrap_or_default();
    if !resolved.is_empty() {
        parts.push(format!("deps={}", resolved.join(",")));
    }
    let pending: Vec<String> = row
        .get("dependsOnSelector")
        .and_then(Value::as_array)
        .map(|selectors| {
            selectors
                .iter()
                .filter_map(|entry| {
                    let selector = entry.get("selector").and_then(Value::as_str)?;
                    Some(match entry.get("alias").and_then(Value::as_str) {
                        Some(alias) => format!("{alias}={selector}"),
                        None => selector.to_owned(),
                    })
                })
                .collect()
        })
        .unwrap_or_default();
    if !pending.is_empty() {
        parts.push(format!("pending={}", pending.join(",")));
    }
    let unbound: Vec<String> = ["unset", "empty"]
        .into_iter()
        .flat_map(|key| {
            row.get("envResolved")
                .and_then(|value| value.get(key))
                .and_then(Value::as_array)
                .map(|items| {
                    items
                        .iter()
                        .filter_map(|item| item.as_str().map(str::to_owned))
                        .collect::<Vec<_>>()
                })
                .unwrap_or_default()
        })
        .collect();
    if !unbound.is_empty() {
        parts.push(format!("unbound={}", unbound.join(",")));
    }
    if parts.is_empty() { "deps=-".to_owned() } else { parts.join("  ") }
}

/// The way JavaScript stringifies a JSON value in a template literal.
fn js_display(value: &Value) -> String {
    match value {
        Value::Null => "-".to_owned(),
        Value::String(text) => text.clone(),
        Value::Bool(flag) => flag.to_string(),
        Value::Number(number) => number.to_string(),
        Value::Array(items) => items.iter().map(js_display).collect::<Vec<_>>().join(","),
        Value::Object(_) => "[object Object]".to_owned(),
    }
}

fn service_row(
    record: &PersistentServiceRecord,
    status: Option<&runtime::ServiceStatus>,
    records: &[PersistentServiceRecord],
    statuses: &[runtime::ServiceStatus],
) -> Value {
    let live = status.is_some();
    let (public_url, local_url) = if live { view_urls(record) } else { (None, None) };
    let state = status.map_or(Value::Null, |status| {
        let value = status.state.as_str();
        json!(if value == "ready" { "running" } else { value })
    });
    json!({
        "uid": record.uid,
        "id": record.id.clone().map_or(Value::Null, Value::String),
        "cwdKey": serde_json::to_value(&record.cwd_key).unwrap_or(Value::Null),
        "kind": record.kind,
        "persistence": record.persistence,
        "state": state,
        "cwd": record.cwd.clone().map_or(Value::Null, Value::String),
        "to": record.to.clone().map_or(Value::Null, Value::String),
        "listen": projected_listen(record, live),
        "dependsOn": dependency_edges(record, records, statuses),
        "dependsOnSelector": record.depends_on_selector.clone().map_or(Value::Null, Value::Array),
        "envResolved": if records.is_empty() {
            Value::Null
        } else {
            crate::dependency::project_dependency_env(record, records).unwrap_or(Value::Null)
        },
        "upstream": if live { record.from.clone().unwrap_or(Value::Null) } else { Value::Null },
        "publicUrl": public_url.map_or(Value::Null, Value::String),
        "localUrl": local_url.map_or(Value::Null, Value::String),
        "pid": if live {
            status.and_then(|status| status.pid).or(record.pid).map_or(Value::Null, |pid| json!(pid))
        } else {
            Value::Null
        },
        "idleTimeoutMs": record.idle_timeout_ms.map_or(Value::Null, |value| json!(value)),
        "activeConnections": status.map_or(Value::Null, |status| json!(status.active_connections)),
    })
}

/// The stable per-service record of the inspect contract: a subset of the
/// `sites --json` row so both commands can never disagree.
fn inspect_row(row: &Value) -> Value {
    let mut out = serde_json::Map::new();
    for key in [
        "uid",
        "id",
        "cwd",
        "cwdKey",
        "kind",
        "persistence",
        "state",
        "to",
        "publicUrl",
        "localUrl",
        "pid",
        "idleTimeoutMs",
        "activeConnections",
    ] {
        out.insert(key.to_owned(), row.get(key).cloned().unwrap_or(Value::Null));
    }
    Value::Object(out)
}

/// Fields the baseline diffs to decide whether a definition changed.
const CHANGED_FIELDS: [&str; 25] = [
    "kind",
    "serviceType",
    "id",
    "to",
    "from",
    "path",
    "pathRewrites",
    "cleanUrls",
    "changeOrigin",
    "imgx",
    "static",
    "auth",
    "loadBalancer",
    "cwd",
    "cwdKey",
    "command",
    "env",
    "idleTimeoutMs",
    "checkCwdOnIdle",
    "upstreamPort",
    "routes",
    "selfRegisters",
    "listen",
    "dependsOn",
    "dependsOnSelector",
];

/// One comparable definition field, with the baseline's normalization applied:
/// `from` is meaningless for managed records, `listen` drops the resolved
/// runtime fields, and dependency edges compare as sets.
fn comparable_field(record: &PersistentServiceRecord, field: &str) -> Option<Value> {
    let serialized = serde_json::to_value(record).ok()?;
    let mut value = serialized.get(field)?.clone();
    match field {
        "from" if record.kind == RecordKind::Managed => return None,
        "listen" => {
            if let Some(object) = value.as_object_mut() {
                object.remove("resolvedAddress");
                object.remove("resolvedPort");
                object.remove("localAddress");
            }
        }
        "dependsOn" => {
            if let Some(edges) = value.as_array_mut() {
                edges.sort_by_key(|edge| {
                    (
                        edge.get("uid").and_then(Value::as_str).unwrap_or_default().to_owned(),
                        edge.get("alias").and_then(Value::as_str).unwrap_or_default().to_owned(),
                    )
                });
            }
        }
        "dependsOnSelector" => {
            if let Some(selectors) = value.as_array_mut() {
                selectors.sort_by_key(|entry| {
                    (
                        entry
                            .get("selector")
                            .and_then(Value::as_str)
                            .unwrap_or_default()
                            .to_owned(),
                        entry.get("alias").and_then(Value::as_str).unwrap_or_default().to_owned(),
                    )
                });
            }
        }
        _ => {}
    }
    Some(value)
}

/// Definition fields that differ from `previous`. A missing key reads as
/// "unset", so a fresh definition reports exactly the fields it populated.
fn changed_fields(
    previous: Option<&PersistentServiceRecord>,
    current: &PersistentServiceRecord,
) -> Vec<String> {
    CHANGED_FIELDS
        .iter()
        .filter(|field| {
            comparable_field(current, field)
                != previous.and_then(|record| comparable_field(record, field))
        })
        .map(|field| (*field).to_owned())
        .collect()
}

/// The `CommandJson` envelope the baseline prints for start/register/stop/
/// restart/unregister, in both its success and in-band failure shapes.
/// `changedFields` has three shapes in the baseline: absent on manage rows,
/// `null` on batch rows, and an array on single definition rows.
enum ChangedFields {
    Absent,
    Null,
    Fields(Vec<String>),
}

struct CommandRow<'a> {
    verb: &'a str,
    ok: bool,
    action: Option<&'a str>,
    record: Option<&'a PersistentServiceRecord>,
    changed: ChangedFields,
    public_url: Option<String>,
    local_url: Option<String>,
    /// Only emitted when true, matching the baseline's `opts.skipSpawn || undefined`.
    skip_spawn: bool,
    state: Option<&'a str>,
    pid: Option<u32>,
    code: Option<&'a str>,
    message: Option<&'a str>,
    /// The baseline's `manage()` renders a shorter row without `code`/`message`.
    omit_code: bool,
}

impl CommandRow<'_> {
    fn render(&self) -> Value {
        let mut row = serde_json::Map::new();
        row.insert("ok".to_owned(), json!(self.ok));
        row.insert("verb".to_owned(), json!(self.verb));
        if let Some(action) = self.action {
            row.insert("action".to_owned(), json!(action));
        }
        row.insert("uid".to_owned(), self.record.map_or(Value::Null, |record| json!(record.uid)));
        row.insert(
            "id".to_owned(),
            self.record.and_then(|record| record.id.clone()).map_or(Value::Null, Value::String),
        );
        row.insert(
            "publicUrl".to_owned(),
            self.public_url.clone().map_or(Value::Null, Value::String),
        );
        row.insert(
            "localUrl".to_owned(),
            self.local_url.clone().map_or(Value::Null, Value::String),
        );
        row.insert("state".to_owned(), self.state.map_or(Value::Null, |state| json!(state)));
        row.insert("pid".to_owned(), self.pid.map_or(Value::Null, |pid| json!(pid)));
        if self.skip_spawn {
            row.insert("skipSpawn".to_owned(), json!(true));
        }
        match &self.changed {
            ChangedFields::Absent => {}
            ChangedFields::Null => {
                row.insert("changedFields".to_owned(), Value::Null);
            }
            ChangedFields::Fields(fields) => {
                row.insert("changedFields".to_owned(), json!(fields));
            }
        }
        if !self.omit_code {
            row.insert("code".to_owned(), self.code.map_or(Value::Null, |code| json!(code)));
        }
        if let Some(message) = self.message {
            row.insert("message".to_owned(), json!(message));
        }
        Value::Object(row)
    }
}

/// Split `code: message` out of a daemon rejection, as the baseline's
/// `rejectControl` records it (`{code, message}` inside the control result).
fn split_service_error(text: &str) -> (String, String) {
    match text.split_once(": ") {
        Some((code, message))
            if !code.is_empty() && code.chars().all(|ch| ch.is_ascii_lowercase() || ch == '-') =>
        {
            (code.to_owned(), message.to_owned())
        }
        _ => ("service-operation-failed".to_owned(), text.to_owned()),
    }
}

/// A failed definition row (`buildRow` with `ok: false`): the full envelope, not
/// the pre-dispatch one, and `changedFields` stays null.
fn failed_definition_row(
    verb: &str,
    uid: Option<&str>,
    id: Option<&str>,
    code: &str,
    message: &str,
) -> Value {
    json!({
        "ok": false,
        "verb": verb,
        "uid": uid,
        "id": id,
        "publicUrl": Value::Null,
        "localUrl": Value::Null,
        "state": Value::Null,
        "pid": Value::Null,
        "changedFields": Value::Null,
        "code": code,
        "message": message,
    })
}

fn service_label(record: &PersistentServiceRecord, records: &[PersistentServiceRecord]) -> String {
    let short = short_uid_for(&record.uid, records.iter().map(|item| item.uid.as_str()));
    match record.id.as_deref() {
        Some(id) => format!("{short} ({id})"),
        None => short,
    }
}

/// Collision-aware short uid over any uid set.
fn short_uid_for<'a>(uid: &str, others: impl Iterator<Item = &'a str>) -> String {
    let others: Vec<&str> = others.collect();
    let mut length = 8.min(uid.len());
    while length < uid.len() {
        let prefix = &uid[..length];
        if others.iter().any(|other| *other != uid && other.starts_with(prefix)) {
            length += 1;
        } else {
            break;
        }
    }
    uid[..length].to_owned()
}

/// CLI-facing selector resolution. The baseline prints its own conflict
/// message and candidate rows instead of the registry helper's error text.
fn select_for_cli<'a>(
    records: &'a [PersistentServiceRecord],
    selector: &str,
) -> Result<&'a PersistentServiceRecord> {
    match select_record(records, selector) {
        Ok(record) => Ok(record),
        Err(RegistryError::NotFound { .. } | RegistryError::SelectorEmpty) => {
            bail!("not_found: no service matches selector")
        }
        Err(RegistryError::Multiple { .. } | RegistryError::Ambiguous { .. }) => {
            let mut matched: Vec<&PersistentServiceRecord> =
                records.iter().filter(|record| record_matches_selector(record, selector)).collect();
            matched.sort_by(|left, right| left.uid.cmp(&right.uid));
            let rows = matched
                .iter()
                .map(|record| {
                    format!(
                        "  {}  id={}  cwd={}  to={}",
                        short_uid_for(&record.uid, records.iter().map(|other| other.uid.as_str())),
                        record.id.as_deref().unwrap_or("-"),
                        record.cwd.as_deref().unwrap_or("-"),
                        record.to.as_deref().unwrap_or("-")
                    )
                })
                .collect::<Vec<_>>()
                .join("\n");
            bail!("multiple services match\n{rows}")
        }
    }
}

#[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
fn management_listener_port(raw: &str) -> Result<u16> {
    // TS `managementSelector`: `listenerPort()` runs first, then the
    // management-only numeric check rejects `auto`/`upstream`.
    if matches!(raw, "auto" | "upstream") {
        bail!("management --listen-port requires a numeric port");
    }
    let Ok(value) = raw.parse::<f64>() else {
        bail!("invalid port: {raw}");
    };
    if !value.is_finite() || value.fract() != 0.0 || !(0.0..=65535.0).contains(&value) {
        bail!("invalid port: {raw}");
    }
    let port = value as u16;
    if port == 0 {
        bail!("invalid listener port: {raw}");
    }
    Ok(port)
}

fn resolve_selector(
    records: &[PersistentServiceRecord],
    token: Option<&str>,
    common: &SelectorOptions,
) -> Result<PersistentServiceRecord> {
    if let Some(token) = token {
        return Ok(select_for_cli(records, token)?.clone());
    }
    if let Some(uid) = &common.uid {
        return Ok(select_for_cli(records, uid)?.clone());
    }
    if let Some(id) = &common.id {
        return Ok(select_for_cli(records, id)?.clone());
    }
    if let Some(to) = &common.to {
        return Ok(select_for_cli(records, to)?.clone());
    }
    if let Some(port) = &common.listen_port {
        return Ok(select_for_cli(records, &format!(":{port}"))?.clone());
    }
    if let Some(cwd) = &common.cwd {
        let canonical = canonical_cwd(cwd)?;
        return Ok(select_for_cli(records, &canonical)?.clone());
    }
    if common.cwd_key.is_some() {
        let canonical = canonical_cwd(Path::new("."))?;
        return Ok(select_for_cli(records, &canonical)?.clone());
    }
    bail!("a service selector is required (uid, id, hostname, port, cwd, or positional token)")
}

#[allow(clippy::too_many_lines)]
/// Canonicalize a project root, following symlinks.
fn canonical_project_root(root: &Path) -> Result<PathBuf> {
    std::fs::canonicalize(root)
        .with_context(|| format!("cannot resolve project root {}", root.display()))
}

/// Require `cwd` to stay inside the canonical project root (TS
/// `assertProjectCwd`). A missing/nonexistent cwd is rejected rather than
/// silently treated as outside.
fn assert_project_scope(root: &Path, cwd: &str) -> Result<()> {
    let root = canonical_project_root(root)?;
    let cwd = canonical_project_root(Path::new(cwd))?;
    if cwd.starts_with(&root) {
        return Ok(());
    }
    bail!("scope violation: {} is outside the project root {}", cwd.display(), root.display())
}

#[allow(clippy::too_many_lines)]
fn run_manage(verb: &str, args: &ManageArgs) -> Result<()> {
    let (rpx_dir, registry_dir) =
        paths_for(args.common.rpx_dir.as_ref(), args.common.registry_dir.as_ref());
    let records = read_registry_records(&registry_dir)?;
    warn_runtime_unavailable(&rpx_dir);
    let mut common = args.common.clone();
    if let Some(raw) = common.listen_port.as_deref() {
        common.listen_port = Some(management_listener_port(raw)?.to_string());
    }
    let record = match resolve_selector(&records, args.selector.as_deref(), &common) {
        Ok(record) => record,
        // The baseline dereferences the undefined lookup result in `manage`, so
        // management commands against an empty registry (and `unregister` with
        // any unknown selector) report V8's TypeError text rather than the
        // selector helper's message. Keep the envelope byte-identical.
        Err(_error) if verb == "unregister" || records.is_empty() => {
            bail!("undefined is not an object (evaluating 'service.uid')")
        }
        Err(error) => return Err(error),
    };
    if matches!(verb, "stop" | "restart")
        && let Some(root) = &args.scope_root
    {
        let cwd = record.cwd.as_deref().context("service has no recorded cwd")?;
        assert_project_scope(root, cwd)?;
    }
    if verb != "unregister" && record.kind == RecordKind::Static {
        bail!("static service has no managed process");
    }
    match verb {
        "unregister" => {
            if record.persistence == Persistence::Ephemeral {
                bail!(
                    "ephemeral service {} is not registered; use stop",
                    service_label(&record, &records)
                );
            }
            // Reference scan BEFORE daemon detach: a failure here must leave the
            // running service intact rather than half-detached.
            let dependents: Vec<&PersistentServiceRecord> = records
                .iter()
                .filter(|owner| {
                    owner.uid != record.uid
                        && crate::dependency::dependency_uids(owner, &records).contains(&record.uid)
                })
                .collect();
            if !dependents.is_empty() {
                let labels: Vec<String> = dependents
                    .iter()
                    .map(|owner| owner.uid.get(..8).unwrap_or(&owner.uid).to_owned())
                    .collect();
                bail!(
                    "cannot unregister {}: referenced by {}",
                    service_label(&record, &records),
                    labels.join(", ")
                );
            }
            if is_daemon_running(&rpx_dir)
                && let Some(state) = read_daemon_state(&rpx_dir)
            {
                let request =
                    make_control(&state, "detach", Some(&record.uid), Some(record.generation));
                let timeout =
                    Duration::from_millis(state.startup_timeout_ms.unwrap_or(120_000) + 5000);
                let _ = send_control(&rpx_dir, &state, &request, timeout);
            }
            let lock = acquire_registry_lock(&registry_dir, Duration::from_secs(5))?;
            remove_registry_record(&registry_dir, &record.uid)?;
            drop(lock);
            if args.json {
                let row = CommandRow {
                    verb,
                    ok: true,
                    action: Some("unregistered"),
                    record: Some(&record),
                    changed: ChangedFields::Absent,
                    public_url: None,
                    local_url: None,
                    skip_spawn: false,
                    state: None,
                    pid: None,
                    code: None,
                    message: None,
                    omit_code: false,
                }
                .render();
                println!("{}", serde_json::to_string_pretty(&row)?);
            } else {
                println!("unregistered {}", service_label(&record, &records));
            }
            Ok(())
        }
        "stop" | "restart" => {
            let state = read_daemon_state(&rpx_dir)
                .filter(|state| is_pid_alive(state.pid))
                .context("rpx daemon is not running")?;
            if !state.on_demand {
                bail!(
                    "daemon does not support service control; restart it with `rpx daemon:stop && rpx daemon:start`"
                );
            }
            let before = live_statuses(&rpx_dir);
            let request = make_control(&state, verb, Some(&record.uid), Some(record.generation));
            let timeout = Duration::from_millis(state.startup_timeout_ms.unwrap_or(120_000) + 5000);
            let _ = send_control(&rpx_dir, &state, &request, timeout)?;
            let current_records =
                read_registry_records(&registry_dir).unwrap_or_else(|_| records.clone());
            let updated = current_records
                .iter()
                .find(|item| item.uid == record.uid)
                .cloned()
                .unwrap_or_else(|| record.clone());
            if args.json {
                let action = if verb == "stop" { "stopped" } else { "restarted" };
                let status = before.iter().find(|status| status.uid == record.uid);
                let (public_url, local_url) =
                    if status.is_some() { view_urls(&updated) } else { (None, None) };
                let row = CommandRow {
                    verb,
                    ok: true,
                    action: Some(action),
                    record: Some(&updated),
                    changed: ChangedFields::Absent,
                    public_url,
                    local_url,
                    skip_spawn: false,
                    state: status.map(|status| status.state.as_str()),
                    pid: status.and_then(|status| status.pid),
                    code: None,
                    message: None,
                    omit_code: true,
                }
                .render();
                println!("{}", serde_json::to_string_pretty(&row)?);
            } else {
                let verb_word = if verb == "stop" { "stopped" } else { "restarted" };
                println!(
                    "{verb_word} {}  {}",
                    updated.uid.get(..8).unwrap_or(&updated.uid),
                    updated.to.as_deref().unwrap_or("-")
                );
            }
            Ok(())
        }
        other => bail!("unsupported manage verb {other}"),
    }
}

fn run_logs(args: &LogsArgs) -> Result<()> {
    let (rpx_dir, registry_dir) =
        paths_for(args.common.rpx_dir.as_ref(), args.common.registry_dir.as_ref());
    warn_runtime_unavailable(&rpx_dir);
    let records = read_registry_records(&registry_dir)?;
    let mut common = args.common.clone();
    if let Some(raw) = common.listen_port.as_deref() {
        common.listen_port = Some(management_listener_port(raw)?.to_string());
    }
    let record = match resolve_selector(&records, args.selector.as_deref(), &common) {
        Ok(record) => record,
        Err(_) if records.is_empty() => {
            bail!("undefined is not an object (evaluating 'service.uid')")
        }
        Err(error) => return Err(error),
    };
    let path = rpx_dir.join("sites").join(format!("{}.log", record.uid));
    if let Some(lines) = args.lines
        && lines == 0
    {
        bail!("--lines must be a positive integer");
    }
    if args.follow {
        let tail = args.lines.unwrap_or(15);
        let content = std::fs::read_to_string(&path).unwrap_or_default();
        let all: Vec<&str> = content.lines().collect();
        let start = all.len().saturating_sub(tail);
        for line in &all[start..] {
            println!("{line}");
        }
        let mut offset = content.len();
        loop {
            std::thread::sleep(Duration::from_millis(200));
            let Ok(new_content) = std::fs::read_to_string(&path) else {
                continue;
            };
            if new_content.len() > offset {
                // Guard against slicing inside a multi-byte UTF-8 character if the
                // log was rewritten or truncated between polls.
                let mut start = offset.min(new_content.len());
                while start > 0 && !new_content.is_char_boundary(start) {
                    start -= 1;
                }
                print!("{}", &new_content[start..]);
                offset = new_content.len();
            } else if new_content.len() < offset {
                offset = new_content.len();
            }
        }
    }
    let content = std::fs::read_to_string(&path).map_err(|_| {
        anyhow::anyhow!(
            "no log for {}; looked in {}",
            service_label(&record, &records),
            path.display()
        )
    })?;
    match args.lines {
        Some(n) => {
            let all: Vec<&str> = content.lines().collect();
            let start = all.len().saturating_sub(n);
            for line in &all[start..] {
                println!("{line}");
            }
        }
        None => print!("{content}"),
    }
    Ok(())
}

fn live_statuses(rpx_dir: &Path) -> Vec<runtime::ServiceStatus> {
    let Some(state) =
        read_daemon_state(rpx_dir).filter(|state| is_pid_alive(state.pid) && state.on_demand)
    else {
        return Vec::new();
    };
    let request = make_control(&state, "status", None, None);
    if write_control_request(rpx_dir, &request).is_err() {
        return Vec::new();
    }
    let result = block_on(wait_control_result(rpx_dir, &request, Duration::from_secs(2)));
    cleanup_control_files(rpx_dir, &request.request_id);
    let Ok(result) = result else {
        return Vec::new();
    };
    let Some(services) =
        result.status.as_ref().and_then(|status| status.get("services")).and_then(Value::as_array)
    else {
        return Vec::new();
    };
    services
        .iter()
        .filter_map(|service| {
            Some(runtime::ServiceStatus {
                uid: service.get("uid")?.as_str()?.to_owned(),
                state: runtime::ServiceState::from_str(
                    service.get("state").and_then(Value::as_str).unwrap_or("running"),
                )
                .unwrap_or(runtime::ServiceState::Stopped),
                pid: service
                    .get("pid")
                    .and_then(Value::as_u64)
                    .and_then(|pid| u32::try_from(pid).ok()),
                port: service
                    .get("resolvedPort")
                    .and_then(Value::as_u64)
                    .and_then(|port| u16::try_from(port).ok()),
                ports: Vec::new(),
                upstreams: Vec::new(),
                active_websockets: service
                    .get("activeWebSockets")
                    .and_then(Value::as_u64)
                    .unwrap_or(0),
                active_connections: service
                    .get("activeConnections")
                    .and_then(Value::as_u64)
                    .unwrap_or(0),
                uptime_seconds: 0,
                idle_ms: 0,
                last_access_ms: 0,
                error: service.get("error").and_then(Value::as_str).map(str::to_owned),
            })
        })
        .collect()
}

/// The baseline's collision-aware short uid.
fn short_uid(uid: &str, rows: &[Value]) -> String {
    let mut length = 8.min(uid.len());
    while length < uid.len() {
        let prefix = &uid[..length];
        if rows.iter().any(|row| {
            row.get("uid")
                .and_then(Value::as_str)
                .is_some_and(|other| other != uid && other.starts_with(prefix))
        }) {
            length += 1;
        } else {
            break;
        }
    }
    uid[..length].to_owned()
}

/// `printServiceRow` from the baseline, shared by `sites` and `inspect`.
fn print_service_row(row: &Value, rows: &[Value], long: bool) {
    let uid = row.get("uid").and_then(Value::as_str).unwrap_or("-");
    let short = if long { uid.to_owned() } else { short_uid(uid, rows) };
    let id = row.get("id").and_then(Value::as_str).unwrap_or("-");
    let cwd_key = row.get("cwdKey").and_then(Value::as_str).unwrap_or("-");
    let kind = row.get("kind").and_then(Value::as_str).unwrap_or("-");
    let persistence = row.get("persistence").and_then(Value::as_str).unwrap_or("-");
    let state = row.get("state").and_then(Value::as_str).unwrap_or("unavailable");
    let cwd = row.get("cwd").and_then(Value::as_str).unwrap_or("-");
    let url = row.get("publicUrl").and_then(Value::as_str).unwrap_or("-");
    let local = row.get("localUrl").and_then(Value::as_str).unwrap_or("-");
    let pid = row.get("pid").map_or_else(|| "-".to_owned(), js_display);
    let upstream = row.get("upstream").map_or_else(|| "-".to_owned(), js_display);
    let idle = match row.get("idleTimeoutMs") {
        Some(Value::Number(value)) if value.as_i64() == Some(0) => "off".to_owned(),
        Some(Value::Null) | None => "-".to_owned(),
        Some(value) => js_display(value),
    };
    let active = row.get("activeConnections").map_or_else(|| "-".to_owned(), js_display);
    println!("{short}  id={id}  cwd-key={cwd_key}  {kind}/{persistence}  {state}");
    println!(
        "  cwd={cwd}  url={url}  local={local}  pid={pid}  upstream={upstream}  idle={idle}  active={active}"
    );
    println!("  {}", format_dependency_row(row));
}

fn run_sites(args: &SitesArgs) -> Result<()> {
    let (rpx_dir, registry_dir) =
        paths_for(args.common.rpx_dir.as_ref(), args.common.registry_dir.as_ref());
    let selector_present = args.selector.is_some()
        || args.common.uid.is_some()
        || args.common.id.is_some()
        || args.common.to.is_some()
        || args.common.listen_port.is_some()
        || args.common.cwd.is_some()
        || args.common.cwd_key.is_some();
    if args.running && selector_present {
        bail!("--running cannot be combined with a selector");
    }
    let records = read_registry_records(&registry_dir)?;
    let statuses = live_statuses(&rpx_dir);
    warn_runtime_unavailable(&rpx_dir);
    let selected = if args.selector.is_some()
        || args.common.uid.is_some()
        || args.common.id.is_some()
        || args.common.to.is_some()
        || args.common.listen_port.is_some()
        || args.common.cwd.is_some()
        || args.common.cwd_key.is_some()
    {
        Some(resolve_selector(&records, args.selector.as_deref(), &args.common)?)
    } else {
        None
    };
    let list: Vec<&PersistentServiceRecord> =
        selected.as_ref().map_or_else(|| records.iter().collect(), |selected| vec![selected]);
    let mut list = list;
    list.sort_by(|left, right| left.uid.cmp(&right.uid));
    let rows: Vec<Value> = list
        .iter()
        .map(|record| {
            service_row(
                record,
                statuses.iter().find(|status| status.uid == record.uid),
                &records,
                &statuses,
            )
        })
        .filter(|row| {
            if !args.running {
                return true;
            }
            matches!(row.get("state").and_then(Value::as_str), Some("running" | "starting"))
        })
        .collect();
    if args.json {
        if selected.is_some() {
            println!("{}", serde_json::to_string_pretty(rows.first().unwrap_or(&Value::Null))?);
        } else {
            println!("{}", serde_json::to_string_pretty(&rows)?);
        }
        return Ok(());
    }
    if rows.is_empty() {
        println!("no services");
        return Ok(());
    }
    for row in &rows {
        print_service_row(row, &rows, args.long);
    }
    Ok(())
}

fn daemon_status_snapshot(rpx_dir: &Path, registry_dir: &Path, include_service: bool) -> Value {
    let pid = read_daemon_pid(rpx_dir);
    let running = pid.is_some_and(is_pid_alive);
    let entries: Vec<Value> = read_registry_records(registry_dir)
        .unwrap_or_default()
        .into_iter()
        .map(|mut record| {
            record.command = None;
            record.env = None;
            serde_json::to_value(record).unwrap_or(Value::Null)
        })
        .collect();
    let service = if include_service {
        crate::systemd_status::read_user_daemon_status()
    } else {
        crate::systemd_status::UserDaemonServiceStatus::unknown()
    };
    let mut snapshot = serde_json::Map::new();
    snapshot.insert("running".to_owned(), json!(running));
    snapshot.insert("pid".to_owned(), if running { json!(pid) } else { Value::Null });
    snapshot.insert("pidFile".to_owned(), json!(rpx_dir.join("daemon.pid")));
    snapshot.insert("rpxDir".to_owned(), json!(rpx_dir));
    snapshot.insert("registryDir".to_owned(), json!(registry_dir));
    // The baseline only surfaces the unit when it exists or systemd itself failed;
    // an ordinary "unit not installed" answer stays out of the report.
    if service.installed || service.error.is_some() {
        snapshot
            .insert("service".to_owned(), serde_json::to_value(&service).unwrap_or(Value::Null));
    }
    snapshot.insert("entries".to_owned(), json!(entries));
    Value::Object(snapshot)
}

fn run_inspect(args: &InspectArgs) -> Result<()> {
    let (rpx_dir, registry_dir) =
        paths_for(args.common.rpx_dir.as_ref(), args.common.registry_dir.as_ref());
    let records = read_registry_records(&registry_dir)?;
    let pid = read_daemon_pid(&rpx_dir);
    let running = pid.is_some_and(is_pid_alive);
    let state = read_daemon_state(&rpx_dir);
    let state_on_demand = state.as_ref().is_some_and(|state| state.on_demand);
    // Passthrough unavailable marker when the daemon is offline or does not
    // expose on-demand service status, matching the TS baseline inspect report.
    let unavailable = if running && state_on_demand {
        None
    } else {
        Some("daemon is offline or does not support service status".to_owned())
    };
    warn_runtime_unavailable(&rpx_dir);
    let statuses = live_statuses(&rpx_dir);
    let mut sorted_records = records.clone();
    sorted_records.sort_by(|left, right| left.uid.cmp(&right.uid));
    let all_rows: Vec<Value> = sorted_records
        .iter()
        .map(|record| {
            service_row(
                record,
                statuses.iter().find(|status| status.uid == record.uid),
                &records,
                &statuses,
            )
        })
        .collect();
    let all_services: Vec<Value> = all_rows.iter().map(inspect_row).collect();
    let selected =
        if args.selector.is_some() || args.common.uid.is_some() || args.common.id.is_some() {
            Some(resolve_selector(&records, args.selector.as_deref(), &args.common)?)
        } else {
            None
        };
    let services: Vec<Value> = match &selected {
        Some(selected) => all_services
            .into_iter()
            .filter(|row| row.get("uid").and_then(Value::as_str) == Some(selected.uid.as_str()))
            .collect(),
        None => all_services,
    };
    let text_rows: Vec<Value> = match &selected {
        Some(selected) => all_rows
            .into_iter()
            .filter(|row| row.get("uid").and_then(Value::as_str) == Some(selected.uid.as_str()))
            .collect(),
        None => all_rows,
    };
    let mut report = serde_json::Map::new();
    report.insert("schemaVersion".to_owned(), json!(1));
    report.insert(
        "daemon".to_owned(),
        json!({ "running": running, "pid": if running { pid } else { None } }),
    );
    report.insert("services".to_owned(), json!(services));
    if let Some(unavailable) = unavailable {
        report.insert("unavailable".to_owned(), json!(unavailable));
    }
    let report = Value::Object(report);
    if args.json {
        println!("{}", serde_json::to_string_pretty(&report)?);
    } else {
        if running {
            println!("rpx daemon: running (pid={})", pid.unwrap_or(0));
        } else {
            println!("rpx daemon: not running");
        }
        if text_rows.is_empty() {
            println!("no services");
        } else {
            for row in &text_rows {
                print_service_row(row, &text_rows, false);
            }
        }
    }
    Ok(())
}

/// The baseline's binary size formatting.
#[allow(clippy::cast_precision_loss)]
fn format_bytes(bytes: u64) -> String {
    const KIB: f64 = 1024.0;
    const MIB: f64 = 1024.0 * 1024.0;
    const GIB: f64 = 1024.0 * 1024.0 * 1024.0;
    let value = bytes as f64;
    if value >= GIB {
        format!("{:.2} GiB", value / GIB)
    } else if value >= MIB {
        format!("{:.1} MiB", value / MIB)
    } else if value >= KIB {
        format!("{:.1} KiB", value / KIB)
    } else {
        format!("{bytes} B")
    }
}

fn run_ps(args: &PsArgs) -> Result<()> {
    let (rpx_dir, registry_dir) =
        paths_for(args.common.rpx_dir.as_ref(), args.common.registry_dir.as_ref());
    let state = read_daemon_state(&rpx_dir)
        .filter(|state| state.on_demand && is_pid_alive(state.pid))
        .context("rpx daemon is not running or does not support process resources")?;
    let records = read_registry_records(&registry_dir)?;
    let mut label = "daemon".to_owned();
    let target = if let Some(selector) =
        args.selector.as_deref().or(args.common.uid.as_deref()).or(args.common.id.as_deref())
    {
        let record = select_record(&records, selector)?;
        label = record
            .id
            .clone()
            .unwrap_or_else(|| record.uid.get(..8).unwrap_or(&record.uid).to_owned());
        ProcessResourceTarget {
            kind: Some("service".to_owned()),
            uid: Some(record.uid.clone()),
            extra: serde_json::Map::new(),
        }
    } else {
        ProcessResourceTarget {
            kind: Some("daemon".to_owned()),
            uid: None,
            extra: serde_json::Map::new(),
        }
    };
    let mut request = make_control(&state, "process-resources", None, None);
    request.target = Some(target);
    let result = send_control(&rpx_dir, &state, &request, Duration::from_secs(3))?;
    let resource = result.resource.unwrap_or(Value::Null);
    if args.json {
        println!("{}", serde_json::to_string_pretty(&resource)?);
    } else {
        let pid = resource.get("rootPid").and_then(Value::as_u64).unwrap_or(0);
        let count = resource.get("processCount").and_then(Value::as_u64).unwrap_or(0);
        let cpu = resource.get("cpuPercent").and_then(Value::as_f64).unwrap_or(0.0);
        let rss = resource.get("rssBytes").and_then(Value::as_u64).unwrap_or(0);
        println!(
            "{label}  pid={pid}  children={}  cpu={cpu:.1}%  rss={}",
            count.saturating_sub(1),
            format_bytes(rss)
        );
    }
    Ok(())
}

/// The baseline turns verbose logging on by default; `RPX_VERBOSE=false` is
/// the only way to silence it, while the CLI flag always wins.
fn verbose_enabled(flag: bool) -> bool {
    flag || std::env::var("RPX_VERBOSE").as_deref() != Ok("false")
}

/// The baseline only delegates to the user unit when every daemon knob is at
/// its default: any custom dir/port/hostname/certs/worker/no-on-demand flag
/// keeps the direct process, and foreground always stays in this terminal.
fn linux_user_daemon_start_eligible(args: &DaemonStartArgs) -> bool {
    cfg!(target_os = "linux")
        && !args.foreground
        && std::env::var("RPX_DAEMON_FOREGROUND").as_deref() != Ok("1")
        && args.common.rpx_dir.is_none()
        && args.common.registry_dir.is_none()
        && args.https_port.is_none()
        && args.http_port.is_none()
        && args.hostname.is_none()
        && args.listen_port_start.is_none()
        && args.certs_dir.is_none()
        && args.workers.is_none()
        && !args.no_on_demand
}

fn linux_user_daemon_service_eligible(common: &DaemonCommonArgs) -> bool {
    cfg!(target_os = "linux") && common.rpx_dir.is_none() && common.registry_dir.is_none()
}

/// Ensure a daemon for ordinary service commands. With no custom paths the
/// baseline prefers the user unit, so `rpx start` on a fresh machine installs
/// and starts `rpx-daemon.service` instead of detaching a second process.
fn ensure_daemon_for_services(
    rpx_dir: &Path,
    registry_dir: &Path,
    extra: &[String],
) -> Result<(rpx_core::state::DaemonState, bool)> {
    if cfg!(target_os = "linux")
        && extra.is_empty()
        && std::env::var("RPX_DAEMON_FOREGROUND").as_deref() != Ok("1")
    {
        return block_on(ensure_linux_user_daemon(rpx_dir, Duration::from_secs(15)));
    }
    block_on(ensure_daemon_running(rpx_dir, registry_dir, extra, Duration::from_secs(15)))
}

fn run_daemon_start(args: &DaemonStartArgs) -> Result<()> {
    let (rpx_dir, registry_dir) =
        paths_for(args.common.rpx_dir.as_ref(), args.common.registry_dir.as_ref());
    let options = DaemonOptions {
        rpx_dir: Some(rpx_dir.clone()),
        registry_dir: Some(registry_dir.clone()),
        hostname: args.hostname.clone(),
        http_port: args.http_port,
        https_port: args.https_port,
        listen_port_start: args.listen_port_start,
        foreground: args.foreground,
        no_on_demand: args.no_on_demand,
        workers: args
            .workers
            .or_else(|| std::env::var("RPX_WORKERS").ok().and_then(|raw| raw.trim().parse().ok())),
        worker: args.worker,
        verbose: verbose_enabled(args.common.verbose),
        certs_dir: args.certs_dir.clone(),
    };
    if args.foreground || std::env::var("RPX_DAEMON_FOREGROUND").as_deref() == Ok("1") {
        return block_on(run_daemon(options));
    }
    if linux_user_daemon_start_eligible(args) {
        // A direct daemon left over from an older invocation is migrated to the
        // unit before enabling it, matching `startExplicitLinuxUserDaemon`.
        let mut unit_managed = false;
        if let Some(pid) = read_daemon_pid(&rpx_dir)
            && is_pid_alive(pid)
        {
            let status = crate::systemd_status::read_user_daemon_status();
            if let Some(error) = status.error {
                bail!("{error}");
            }
            if crate::systemd_status::is_managed(&status, pid) {
                unit_managed = true;
            } else {
                let _ = block_on(stop_daemon(&rpx_dir, 5_000, true));
            }
        }
        if unit_managed {
            // `daemon:start` always rewrites the unit from this CLI (the
            // baseline `startExplicitLinuxUserDaemon` calls ensureUnit()
            // unconditionally), so path changes are applied before the idle
            // upgrade restart below.
            crate::systemd_status::ensure_user_daemon().map_err(anyhow::Error::msg)?;
        }
        let (state, _) = block_on(ensure_linux_user_daemon(&rpx_dir, Duration::from_secs(15)))?;
        println!(
            "rpx daemon active (pid={}) — service: rpx-daemon.service; logs: {}",
            state.pid,
            rpx_dir.join("daemon.log").display()
        );
        return Ok(());
    }
    let mut extra = Vec::new();
    if let Some(host) = &args.hostname {
        extra.extend(["--hostname".to_owned(), host.clone()]);
    }
    if let Some(port) = args.http_port {
        extra.extend(["--http-port".to_owned(), port.to_string()]);
    }
    if let Some(port) = args.https_port {
        extra.extend(["--https-port".to_owned(), port.to_string()]);
    }
    if let Some(port) = args.listen_port_start {
        extra.extend(["--listen-port-start".to_owned(), port.to_string()]);
    }
    if let Some(dir) = &args.certs_dir {
        extra.extend(["--certs-dir".to_owned(), dir.to_string_lossy().into_owned()]);
    }
    if args.no_on_demand {
        extra.push("--no-on-demand".to_owned());
    }
    if let Some(workers) = args.workers {
        extra.extend(["--workers".to_owned(), workers.to_string()]);
    }
    if args.common.verbose {
        extra.push("--verbose".to_owned());
    }
    let (state, started) =
        block_on(ensure_daemon_running(&rpx_dir, &registry_dir, &extra, Duration::from_secs(15)))?;
    if started {
        println!(
            "rpx daemon started (pid={}) — logs: {}; stop with `rpx daemon:stop`",
            state.pid,
            rpx_dir.join("daemon.log").display()
        );
    } else {
        println!("rpx daemon already running (pid={})", state.pid);
    }
    Ok(())
}

fn run_daemon_stop(args: &DaemonStopArgs) -> Result<()> {
    let (rpx_dir, _) = paths_for(args.common.rpx_dir.as_ref(), args.common.registry_dir.as_ref());
    if linux_user_daemon_service_eligible(&args.common) {
        let status = crate::systemd_status::read_user_daemon_status();
        if status.installed && status.active_state.as_deref() == Some("active") {
            if args.timeout.is_some() || args.no_force {
                bail!(
                    "--timeout and --no-force apply only to direct daemon processes, not rpx-daemon.service"
                );
            }
            crate::systemd_status::stop_user_daemon().map_err(anyhow::Error::msg)?;
            println!("rpx-daemon.service stopped and remains enabled for future user sessions");
            return Ok(());
        }
    }
    let timeout = args.timeout.unwrap_or(5000);
    let result = block_on(stop_daemon(&rpx_dir, timeout, !args.no_force))?;
    if result.stopped {
        println!(
            "rpx daemon pid={} stopped{}",
            result.pid.unwrap_or(0),
            if result.forced { " (SIGKILL)" } else { "" }
        );
    } else if let Some(pid) = result.pid {
        println!("rpx daemon pid={pid} was already gone (cleaned stale lock)");
    } else {
        println!("rpx daemon is not running");
    }
    Ok(())
}

fn wait_for_systemd_daemon_state(
    rpx_dir: &Path,
    status: &crate::systemd_status::UserDaemonServiceStatus,
    action: &str,
) -> Result<rpx_core::state::DaemonState> {
    let pid = status.main_pid.context("rpx-daemon.service did not leave an active main PID")?;
    if status.active_state.as_deref() != Some("active") {
        bail!("{action} rpx-daemon.service did not leave the unit active");
    }
    block_on(crate::daemon::wait_for_daemon_state(rpx_dir, pid, Duration::from_secs(15)))
        .context("rpx-daemon.service did not publish daemon.state")
}

fn run_daemon_restart(args: &DaemonRestartArgs) -> Result<()> {
    let (rpx_dir, registry_dir) =
        paths_for(args.common.rpx_dir.as_ref(), args.common.registry_dir.as_ref());
    if linux_user_daemon_service_eligible(&args.common) {
        let unit = crate::systemd_status::read_user_daemon_status();
        if unit.error.is_none() && unit.installed {
            let status = if unit.active_state.as_deref() == Some("active") {
                // Rewrite the unit before restarting so a path/CLI change is
                // applied while the daemon stays under systemd management.
                crate::systemd_status::ensure_and_restart_user_daemon()
                    .map_err(anyhow::Error::msg)?
            } else {
                // The unit exists but is inactive (e.g. after an older detached
                // upgrade): stop any detached daemon and start the unit again.
                let _ = block_on(stop_daemon(&rpx_dir, 5000, true))?;
                crate::systemd_status::ensure_user_daemon().map_err(anyhow::Error::msg)?
            };
            let state = wait_for_systemd_daemon_state(&rpx_dir, &status, "restarting")?;
            println!("rpx daemon restarted (pid={})", state.pid);
            return Ok(());
        }
    }
    let _ = block_on(stop_daemon(&rpx_dir, 5000, true))?;
    let mut extra = Vec::new();
    if args.common.verbose {
        extra.push("--verbose".to_owned());
    }
    let (state, _) =
        block_on(ensure_daemon_running(&rpx_dir, &registry_dir, &extra, Duration::from_secs(15)))?;
    println!("rpx daemon restarted (pid={})", state.pid);
    Ok(())
}

fn run_daemon_status(args: &DaemonStatusArgs) -> Result<()> {
    let (rpx_dir, registry_dir) =
        paths_for(args.common.rpx_dir.as_ref(), args.common.registry_dir.as_ref());
    let snapshot = daemon_status_snapshot(
        &rpx_dir,
        &registry_dir,
        linux_user_daemon_service_eligible(&args.common),
    );
    if args.json {
        println!("{}", serde_json::to_string_pretty(&snapshot)?);
        return Ok(());
    }
    let running = snapshot.get("running").and_then(Value::as_bool).unwrap_or(false);
    let pid = snapshot.get("pid").and_then(Value::as_u64);
    if running {
        println!("rpx daemon: running (pid={})", pid.unwrap_or(0));
        println!("pid file: {}", rpx_dir.join("daemon.pid").display());
        println!("log file: {}", rpx_dir.join("daemon.log").display());
    } else {
        println!("rpx daemon: not running");
        if let Some(stale) = read_daemon_pid(&rpx_dir) {
            println!("(stale pid file at {} → pid {stale})", rpx_dir.join("daemon.pid").display());
        }
    }
    if let Some(service) = snapshot.get("service") {
        if let Some(error) = service.get("error").and_then(Value::as_str) {
            println!("Linux user service: unavailable ({error})");
        } else {
            let name = service.get("name").and_then(Value::as_str).unwrap_or("-");
            let enabled = match service.get("enabled").and_then(Value::as_bool) {
                Some(true) => "true".to_owned(),
                Some(false) => "false".to_owned(),
                None => "unknown".to_owned(),
            };
            let active = service.get("activeState").and_then(Value::as_str).unwrap_or("unknown");
            let main_pid = service
                .get("mainPid")
                .and_then(Value::as_u64)
                .map_or_else(|| "-".to_owned(), |pid| pid.to_string());
            println!(
                "Linux user service: {name} enabled={enabled} active={active} mainPid={main_pid}"
            );
        }
    }
    println!("registry: {}", registry_dir.display());
    let records = read_registry_records(&registry_dir)?;
    if records.is_empty() {
        println!("no registered hosts");
    } else {
        println!("registered hosts ({}):", records.len());
        for record in records {
            let url = if let Some(host) = &record.to {
                format!("https://{host}")
            } else if let Some(ListenValue::Listener(listener)) = &record.listen
                && let Some(port) = listener.resolved_port
            {
                format!(
                    "{}://{}:{}",
                    listener.protocol.as_ref().map_or("https", ListenerProtocol::as_str),
                    listener.resolved_address.as_deref().unwrap_or("127.0.0.1"),
                    port
                )
            } else {
                "-".to_owned()
            };
            println!(
                "  {}  →  {}  (id={}{})",
                url,
                record.from.as_ref().map_or_else(|| "-".to_owned(), js_display),
                record.id.as_deref().unwrap_or("-"),
                record.pid.map_or_else(String::new, |pid| format!(", pid={pid}"))
            );
        }
    }
    Ok(())
}

fn run_dns_reconcile(args: &DnsReconcileArgs) {
    let (rpx_dir, _) = paths_for(args.common.rpx_dir.as_ref(), args.common.registry_dir.as_ref());
    if is_daemon_running(&rpx_dir) {
        println!("rpx daemon is running — DNS overrides are managed by the daemon");
        return;
    }
    crate::dns::teardown(&rpx_dir, false);
    crate::dns::remove_legacy_resolvers(false);
    println!("DNS reconcile complete");
}

fn run_dashboard(args: &DashboardArgs) -> Result<()> {
    let (rpx_dir, registry_dir) =
        paths_for(args.common.rpx_dir.as_ref(), args.common.registry_dir.as_ref());
    if let Some(config) = &args.config {
        let cwd = std::env::current_dir().context("failed to determine current directory")?;
        let prepared = prepare_project_dashboard(
            &rpx_dir,
            &absolute_path(&cwd, config),
            args.project_root.as_ref().map(|root| absolute_path(&cwd, root)).as_deref(),
            args.embed,
        )?;
        let url =
            prepared.pointer("/project/url").and_then(Value::as_str).unwrap_or_default().to_owned();
        if args.json {
            println!("{}", serde_json::to_string_pretty(&prepared)?);
        } else {
            println!("rpx project dashboard:\n  {url}");
        }
        if args.open {
            let command = if cfg!(target_os = "macos") { "open" } else { "xdg-open" };
            let _ = std::process::Command::new(command).arg(&url).spawn();
        }
        return Ok(());
    }
    if args.project_root.is_some() || args.embed {
        bail!("project dashboard options require --config");
    }
    let unavailable = "rpx dashboard is not available — start the daemon (`rpx daemon:start`) or check dashboard config";
    let Ok(raw) = std::fs::read_to_string(rpx_dir.join("dashboard.json")) else {
        bail!("{unavailable}");
    };
    let Ok(publication) = serde_json::from_str::<DashboardPublication>(&raw) else {
        bail!("{unavailable}");
    };
    if publication.management.urls.is_empty() {
        bail!("{unavailable}");
    }
    let records = read_registry_records(&registry_dir)?;
    let sites: Vec<Value> = records
        .iter()
        .filter_map(|record| {
            record.to.as_ref().map(|host| {
                json!({
                    "uid": record.uid,
                    "id": record.id,
                    "host": host,
                    "url": format!("https://{host}{}/", publication.site_path),
                })
            })
        })
        .collect();
    if args.json {
        println!(
            "{}",
            serde_json::to_string_pretty(&json!({
                "management": { "urls": publication.management.urls },
                "sites": sites,
            }))?
        );
        return Ok(());
    }
    println!("rpx dashboard console:");
    for url in &publication.management.urls {
        println!("  {url}");
    }
    if !sites.is_empty() {
        println!("\nsite panels ({}):", sites.len());
        for site in &sites {
            let url = site.get("url").and_then(Value::as_str).unwrap_or("-");
            let id = site.get("id").and_then(Value::as_str).filter(|id| !id.is_empty());
            println!("  {url}{}", id.map_or_else(String::new, |id| format!("  ({id})")));
        }
    }
    if let Some(url) = publication.management.urls.first() {
        println!();
        println!("{}", crate::qrcode::render_qr_terminal(url));
        println!("CA download: {url}/ca.crt · trust help: {url}/trust");
    }
    let local_url = publication
        .management
        .urls
        .iter()
        .find(|url| url.starts_with("http://localhost:") || url.starts_with("http://127.0.0.1:"))
        .or_else(|| publication.management.urls.first());
    if let Some(url) = local_url
        && args.open
    {
        let command = if cfg!(target_os = "macos") { "open" } else { "xdg-open" };
        let _ = std::process::Command::new(command).arg(url).spawn();
    }
    Ok(())
}

/// `prepareProjectDashboard`: the project page URL, without registering or
/// loading the project config.
fn prepare_project_dashboard(
    rpx_dir: &Path,
    config: &Path,
    root: Option<&Path>,
    embed: bool,
) -> Result<Value> {
    let raw = std::fs::read_to_string(rpx_dir.join("dashboard.json")).context("unavailable")?;
    let publication: Value = serde_json::from_str(&raw).context("unavailable")?;
    let state = read_daemon_state(rpx_dir).context("unavailable")?;
    if !state.on_demand
        || !is_pid_alive(state.pid)
        || publication.get("daemonInstanceId").and_then(Value::as_str)
            != Some(state.instance_id.as_str())
        || publication.pointer("/projectViews/schemaVersion").and_then(Value::as_u64) != Some(2)
        || publication.pointer("/projectViews/path").and_then(Value::as_str) != Some("/config")
    {
        bail!("unavailable");
    }
    let urls: Vec<String> = publication
        .pointer("/management/urls")
        .and_then(Value::as_array)
        .map(|urls| {
            urls.iter()
                .filter_map(Value::as_str)
                .filter(|url| {
                    url::Url::parse(url).is_ok_and(|parsed| {
                        matches!(parsed.scheme(), "http" | "https")
                            && parsed.username().is_empty()
                            && parsed.password().is_none()
                    })
                })
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_default();
    if urls.is_empty() {
        bail!("unavailable");
    }
    let config_path =
        crate::project_open::resolve_config_path(config.to_str().context("unavailable")?)
            .map_err(|_| anyhow::anyhow!("unavailable"))?;
    let descriptor = crate::project_view::Descriptor::describe(
        &config_path,
        root.and_then(|root| root.to_str()),
    )
    .map_err(|_| anyhow::anyhow!("unavailable"))?;
    let mut url = url::Url::parse(&urls[0]).context("unavailable")?;
    url.set_path("/config");
    {
        let mut query = url.query_pairs_mut();
        query.append_pair("path", &descriptor.config_path.to_string_lossy());
        if root.is_some() {
            query.append_pair("root", &descriptor.root.to_string_lossy());
        }
        if embed {
            query.append_pair("embed", "1");
        }
    }
    Ok(json!({
        "management": { "urls": urls },
        "project": {
            "url": url.as_str(),
            "expiresAt": Value::Null,
            "name": descriptor.name,
            "branch": descriptor.branch,
        },
    }))
}

fn block_on<F: Future>(future: F) -> F::Output {
    tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .unwrap_or_else(|error| panic!("tokio runtime: {error}"))
        .block_on(future)
}

#[cfg(test)]
mod tests {
    use super::*;
    use rpx_core::config::{NormalizedConfigSite, NormalizedServiceInput};
    use rpx_core::state::DaemonState;
    use tempfile::TempDir;

    fn default_daemon_start_args() -> DaemonStartArgs {
        DaemonStartArgs {
            common: DaemonCommonArgs { rpx_dir: None, registry_dir: None, verbose: false },
            https_port: None,
            http_port: None,
            hostname: None,
            listen_port_start: None,
            certs_dir: None,
            foreground: false,
            no_on_demand: false,
            workers: None,
            worker: false,
        }
    }

    #[test]
    fn daemon_start_uses_the_user_unit_only_with_default_knobs() {
        let plain = default_daemon_start_args();
        assert_eq!(linux_user_daemon_start_eligible(&plain), cfg!(target_os = "linux"));
        let mut cases = Vec::new();
        let mut args = default_daemon_start_args();
        args.hostname = Some("127.0.0.1".to_owned());
        cases.push(args);
        let mut args = default_daemon_start_args();
        args.http_port = Some(8080);
        cases.push(args);
        let mut args = default_daemon_start_args();
        args.https_port = Some(8443);
        cases.push(args);
        let mut args = default_daemon_start_args();
        args.listen_port_start = Some(4000);
        cases.push(args);
        let mut args = default_daemon_start_args();
        args.common.rpx_dir = Some(PathBuf::from("/tmp/rpx"));
        cases.push(args);
        let mut args = default_daemon_start_args();
        args.common.registry_dir = Some(PathBuf::from("/tmp/registry"));
        cases.push(args);
        let mut args = default_daemon_start_args();
        args.no_on_demand = true;
        cases.push(args);
        let mut args = default_daemon_start_args();
        args.workers = Some(2);
        cases.push(args);
        let mut args = default_daemon_start_args();
        args.foreground = true;
        cases.push(args);
        for args in cases {
            assert!(!linux_user_daemon_start_eligible(&args));
        }
    }

    fn create_args() -> ServiceCreateArgs {
        ServiceCreateArgs {
            selector: None,
            common: SelectorOptions::default(),
            force: false,
            config: None,
            refs: Vec::new(),
            from: None,
            service_type: None,
            listen_protocol: None,
            listen_address: None,
            listen_port_start: None,
            env: Vec::new(),
            depends_on: Vec::new(),
            idle_timeout: None,
            upstream_port: None,
            check_cwd: false,
            no_check_cwd: false,
            clean_urls: false,
            change_origin: false,
            skip_spawn: false,
            scope_root: None,
            json: false,
            command: Vec::new(),
        }
    }

    #[allow(clippy::option_option)]
    fn daemon_state(
        shared_gateway_port: Option<Option<u16>>,
        shared_ports: Option<Vec<u16>>,
    ) -> DaemonState {
        DaemonState {
            instance_id: "inst".to_owned(),
            pid: 1234,
            version: None,
            build_id: None,
            on_demand: true,
            shared_ports,
            shared_gateway_port,
            startup_timeout_ms: Some(5000),
            listen_port_start: Some(3000),
            created_at: "now".to_owned(),
        }
    }

    #[test]
    fn parse_duration_ms_accepts_units_and_rejects_bad_or_overflowing_values() {
        assert_eq!(parse_duration_ms("0").expect("zero"), 0);
        assert_eq!(parse_duration_ms("250ms").expect("ms"), 250);
        assert_eq!(parse_duration_ms("5s").expect("s"), 5000);
        assert_eq!(parse_duration_ms("2m").expect("m"), 120_000);
        assert_eq!(parse_duration_ms("1h").expect("h"), 3_600_000);
        for bad in ["", "5", "5d", "-1s", "1.5s", "abc", "18446744073709551615h"] {
            assert!(parse_duration_ms(bad).is_err(), "{bad:?}");
        }
    }

    #[test]
    fn normalize_hostname_normalizes_and_validates_labels() {
        assert_eq!(normalize_hostname("  App.Example.Test. ").expect("host"), "app.example.test");
        assert_eq!(normalize_hostname("127.0.0.1").expect("ip"), "127.0.0.1");
        assert_eq!(normalize_hostname("a-b.c").expect("dash"), "a-b.c");
        for bad in [
            "",
            ".",
            "bad host",
            "-leading.test",
            "trailing-.test",
            "under_score.test",
            "double..dot",
            "主机.test",
        ] {
            assert!(normalize_hostname(bad).is_err(), "{bad:?}");
        }
        let long_label = format!("{}.test", "a".repeat(64));
        assert!(normalize_hostname(&long_label).is_err());
        let long_host =
            format!("{}.{}.{}.{}", "a".repeat(63), "b".repeat(63), "c".repeat(63), "d".repeat(62));
        assert!(normalize_hostname(&long_host).is_err());
    }

    #[test]
    fn listener_from_args_handles_to_conflicts_ports_protocol_and_addresses() {
        let mut args = create_args();
        assert_eq!(
            listener_from_args(&args).expect("default"),
            Some(ListenValue::Listener(ListenerConfig {
                protocol: Some(ListenerProtocol::Https),
                address: Some("127.0.0.1".to_owned()),
                port: Some(json!("auto")),
                ..ListenerConfig::default()
            }))
        );

        args = create_args();
        args.common.listen_port = Some("8080".to_owned());
        args.listen_protocol = Some("http".to_owned());
        args.listen_address = Some("0.0.0.0".to_owned());
        let listener = listener_from_args(&args).expect("explicit").expect("some");
        let ListenValue::Listener(listener) = listener else { panic!("listener") };
        assert_eq!(listener.protocol.as_ref().map(ListenerProtocol::as_str), Some("http"));
        assert_eq!(listener.address.as_deref(), Some("0.0.0.0"));
        assert_eq!(listener.port, Some(json!(8080)));
        assert_eq!(listener.resolved_address, None);

        args = create_args();
        args.common.listen_port = Some("upstream".to_owned());
        let Some(ListenValue::Listener(listener)) = listener_from_args(&args).expect("upstream")
        else {
            panic!("listener");
        };
        assert_eq!(listener.port, Some(json!("upstream")));
        assert_eq!(listener.address.as_deref(), Some("auto"));
        assert_eq!(listener.protocol.as_ref().map(ListenerProtocol::as_str), Some("https"));

        args = create_args();
        args.common.to = Some("app.test".to_owned());
        assert_eq!(listener_from_args(&args).expect("to"), None);
        for mutate in [
            |args: &mut ServiceCreateArgs| args.common.listen_port = Some("8080".to_owned()),
            |args: &mut ServiceCreateArgs| args.listen_protocol = Some("http".to_owned()),
            |args: &mut ServiceCreateArgs| args.listen_address = Some("127.0.0.1".to_owned()),
            |args: &mut ServiceCreateArgs| args.listen_port_start = Some(4000),
        ] {
            let mut args = create_args();
            args.common.to = Some("app.test".to_owned());
            mutate(&mut args);
            assert!(listener_from_args(&args).is_err());
        }

        for (port, protocol, start) in [
            (Some("0"), None, None),
            (Some("abc"), None, None),
            (None, Some("ftp"), None),
            (Some("8080"), None, Some(4000)),
        ] {
            let mut args = create_args();
            args.common.listen_port = port.map(str::to_owned);
            args.listen_protocol = protocol.map(str::to_owned);
            args.listen_port_start = start;
            assert!(listener_from_args(&args).is_err());
        }
    }

    #[test]
    fn shared_gateway_availability_checks_new_and_legacy_state_fields() {
        assert!(ensure_shared_gateway_available(&daemon_state(Some(Some(443)), None)).is_ok());
        assert!(
            ensure_shared_gateway_available(&daemon_state(Some(None), Some(vec![80]))).is_err()
        );
        assert!(ensure_shared_gateway_available(&daemon_state(None, Some(vec![80]))).is_ok());
        assert!(ensure_shared_gateway_available(&daemon_state(None, Some(vec![443]))).is_ok());
        assert!(ensure_shared_gateway_available(&daemon_state(None, Some(vec![8080]))).is_err());
        assert!(ensure_shared_gateway_available(&daemon_state(None, None)).is_err());
        let message = ensure_shared_gateway_available(&daemon_state(Some(None), None))
            .expect_err("error")
            .to_string();
        assert!(message.contains("shared gateway unavailable"));
        assert!(message.contains("Remove --to"));
    }

    #[test]
    fn canonical_cwd_resolves_existing_directories_and_rejects_missing() {
        let dir = TempDir::new().expect("tempdir");
        let existing = std::fs::canonicalize(dir.path()).expect("canonical");
        assert_eq!(PathBuf::from(canonical_cwd(dir.path()).expect("cwd")), existing);
        let missing = dir.path().join("missing");
        assert!(
            canonical_cwd(&missing).expect_err("missing").to_string().contains("does not exist")
        );
    }

    fn sample_site(
        id: Option<&str>,
        to: Option<&str>,
        cwd_key: CwdKeyValue,
    ) -> NormalizedConfigSite {
        NormalizedConfigSite {
            index: 0,
            ref_name: Some("web".to_owned()),
            input: NormalizedServiceInput {
                id: id.map(str::to_owned),
                to: to.map(str::to_owned),
                cwd: "/work/web".to_owned(),
                cwd_key,
                command: vec!["node".to_owned(), "server.js".to_owned()],
                env: Some(BTreeMap::from([("KEY".to_owned(), "v".to_owned())])),
                idle_timeout_ms: 60_000,
                check_cwd_on_idle: Some(true),
                service_type: "api".to_owned(),
                upstream_port: Some(3000),
                listen: None,
                listen_port_start: Some(4000),
                self_registers: None,
                routes: None,
            },
            depends_on: vec!["alias=ref:api".to_owned(), "uid:abc".to_owned()],
        }
    }

    #[test]
    fn record_from_site_copies_fields_and_preserves_existing_identity() {
        let site = sample_site(Some("web"), Some("web.test"), CwdKeyValue::Named("dev".to_owned()));
        let mut existing = PersistentServiceRecord::new_managed(
            "a".repeat(32),
            "/old".to_owned(),
            vec!["old".to_owned()],
            "created".to_owned(),
        );
        existing.generation = 3;
        let record = record_from_site(&site, Some(&existing));
        assert_eq!(record.uid, "a".repeat(32));
        assert_eq!(record.generation, 4);
        assert_eq!(record.created_at, "created");
        assert_eq!(record.cwd.as_deref(), Some("/work/web"));
        assert_eq!(record.command, Some(vec!["node".to_owned(), "server.js".to_owned()]));
        assert_eq!(record.id.as_deref(), Some("web"));
        assert_eq!(record.to.as_deref(), Some("web.test"));
        assert_eq!(record.cwd_key, CwdKeyValue::Named("dev".to_owned()));
        assert_eq!(record.service_type.as_ref().map(ServiceType::as_str), Some("api"));
        assert_eq!(
            record.env.as_ref().and_then(|env| env.get("KEY")).map(String::as_str),
            Some("v")
        );
        assert_eq!(record.idle_timeout_ms, Some(60_000));
        assert_eq!(record.check_cwd_on_idle, Some(true));
        assert_eq!(record.upstream_port, Some(3000));
        assert_eq!(record.listen_port_start, Some(4000));
        assert_eq!(
            record.depends_on_selector,
            Some(vec![
                json!({"alias": "alias", "selector": "ref:api"}),
                json!({"selector": "uid:abc"}),
            ])
        );
        assert_eq!(record.persistence, Persistence::Persistent);
        let fresh = record_from_site(&site, None);
        assert_eq!(fresh.generation, 1);
        assert_ne!(fresh.uid, existing.uid);
    }

    #[test]
    fn record_from_site_keeps_or_drops_a_dashboard_pin_by_pinability() {
        let mut site = sample_site(None, Some("web.test"), CwdKeyValue::Null);
        site.input.upstream_port = None;
        let mut existing = PersistentServiceRecord::new_managed(
            "a".repeat(32),
            "/old".to_owned(),
            vec!["old".to_owned()],
            "created".to_owned(),
        );
        existing.pinned_upstream_port = Some(5174);
        let kept = record_from_site(&site, Some(&existing));
        assert_eq!(kept.pinned_upstream_port, Some(5174));

        site.input.upstream_port = Some(3000);
        let dropped = record_from_site(&site, Some(&existing));
        assert_eq!(dropped.pinned_upstream_port, None);

        site.input.upstream_port = None;
        site.input.routes =
            Some(vec![json!({ "portEnv": "WEB_PORT" }), json!({ "portEnv": "API_PORT" })]);
        let multi = record_from_site(&site, Some(&existing));
        assert_eq!(multi.pinned_upstream_port, None);
    }

    #[test]
    fn find_config_target_matches_id_hostname_and_cwd_key_cases() {
        let mut by_id = PersistentServiceRecord::new_managed(
            "a".repeat(32),
            "/x".to_owned(),
            vec!["x".to_owned()],
            "t".to_owned(),
        );
        by_id.id = Some("web".to_owned());
        let mut by_host = PersistentServiceRecord::new_managed(
            "b".repeat(32),
            "/x".to_owned(),
            vec!["x".to_owned()],
            "t".to_owned(),
        );
        by_host.to = Some("web.test".to_owned());
        let mut by_cwd = PersistentServiceRecord::new_managed(
            "c".repeat(32),
            "/work/web".to_owned(),
            vec!["x".to_owned()],
            "t".to_owned(),
        );
        by_cwd.cwd_key = CwdKeyValue::Null;
        let prioritized = vec![by_host.clone(), by_id.clone(), by_cwd.clone()];
        let both = sample_site(Some("web"), Some("web.test"), CwdKeyValue::Null);
        assert_eq!(
            find_config_target(&prioritized, &both),
            Some(1),
            "id has higher priority than hostname even when the host match appears first"
        );
        let host_only = sample_site(None, Some("nope.test"), CwdKeyValue::Null);
        assert_eq!(
            find_config_target(&[by_cwd.clone()], &host_only),
            None,
            "an unmatched higher-priority locator must not fall through to cwdKey"
        );
        let records = vec![by_id, by_host, by_cwd];
        let site = sample_site(Some("web"), Some("other.test"), CwdKeyValue::Unset);
        assert_eq!(find_config_target(&records, &site), Some(0));
        let site = sample_site(None, Some("web.test"), CwdKeyValue::Unset);
        assert_eq!(find_config_target(&records, &site), Some(1));
        let site = sample_site(None, None, CwdKeyValue::Null);
        assert_eq!(find_config_target(&records, &site), Some(2));
        let site = sample_site(None, None, CwdKeyValue::Unset);
        assert_eq!(find_config_target(&records, &site), None);
        let site = sample_site(None, Some("nope.test"), CwdKeyValue::Unset);
        assert_eq!(find_config_target(&records, &site), None);
    }

    #[test]
    fn find_config_target_matches_listener_without_resolved_fields() {
        let mut record = PersistentServiceRecord::new_managed(
            "d".repeat(32),
            "/x".to_owned(),
            vec!["x".to_owned()],
            "t".to_owned(),
        );
        record.listen = Some(ListenValue::Listener(ListenerConfig {
            protocol: Some(ListenerProtocol::Http),
            address: Some("127.0.0.1".to_owned()),
            port: Some(json!(3999)),
            resolved_address: None,
            resolved_port: None,
            local_address: None,
        }));
        let site = NormalizedConfigSite {
            index: 0,
            ref_name: Some("web".to_owned()),
            input: NormalizedServiceInput {
                id: None,
                to: None,
                cwd: "/x".to_owned(),
                cwd_key: CwdKeyValue::Unset,
                command: vec!["true".to_owned()],
                env: None,
                idle_timeout_ms: 60_000,
                check_cwd_on_idle: None,
                service_type: "web".to_owned(),
                upstream_port: None,
                listen: Some(rpx_core::config::ListenerTarget {
                    protocol: "http".to_owned(),
                    address: "127.0.0.1".to_owned(),
                    port: Some(rpx_core::config::ListenPort::Number(3999)),
                    resolved_address: None,
                    resolved_port: None,
                }),
                listen_port_start: None,
                self_registers: None,
                routes: None,
            },
            depends_on: vec![],
        };
        assert_eq!(find_config_target(&[record], &site), Some(0));
    }

    #[test]
    fn service_to_row_reports_states_and_urls() {
        let mut record = PersistentServiceRecord::new_managed(
            "a".repeat(32),
            "/app".to_owned(),
            vec!["true".to_owned()],
            "t".to_owned(),
        );
        record.to = Some("app.test".to_owned());
        record.listen = Some(ListenValue::Listener(ListenerConfig {
            protocol: Some(ListenerProtocol::Http),
            address: Some("127.0.0.1".to_owned()),
            port: Some(json!("auto")),
            resolved_address: Some("127.0.0.1".to_owned()),
            resolved_port: Some(8123),
            local_address: None,
        }));
        let rows = service_row(&record, None, std::slice::from_ref(&record), &[]);
        // No live projection: the baseline publishes null instead of a guess.
        assert_eq!(rows["state"], Value::Null);
        assert_eq!(rows["pid"], Value::Null);
        assert_eq!(rows["activeConnections"], Value::Null);
        assert_eq!(rows["publicUrl"], Value::Null);
        assert_eq!(rows["localUrl"], Value::Null);
        // Without a runtime the resolved listener fields are withheld.
        assert!(rows["listen"].get("resolvedPort").is_none());
        let status = runtime::ServiceStatus {
            uid: record.uid.clone(),
            state: runtime::ServiceState::Running,
            pid: Some(4321),
            port: Some(8123),
            active_connections: 2,
            active_websockets: 0,
            uptime_seconds: 10,
            idle_ms: 0,
            last_access_ms: 0,
            ports: vec![("PORT".to_owned(), 8123)],
            upstreams: Vec::new(),
            error: None,
        };
        let live = service_row(
            &record,
            Some(&status),
            std::slice::from_ref(&record),
            std::slice::from_ref(&status),
        );
        assert_eq!(live["state"], "running");
        assert_eq!(live["pid"], 4321);
        assert_eq!(live["activeConnections"], 2);
        assert_eq!(live["publicUrl"], "https://app.test");
        assert_eq!(live["localUrl"], Value::Null, "a hostname has no loopback URL");

        // A live loopback listener still exposes no separate local URL.
        let mut loopback = record.clone();
        loopback.to = None;
        let lone = service_row(&loopback, Some(&status), std::slice::from_ref(&loopback), &[]);
        assert_eq!(lone["publicUrl"], "http://127.0.0.1:8123");
        assert_eq!(lone["localUrl"], Value::Null);

        // A wildcard bind advertises localhost, which a browser can open.
        let mut wildcard = loopback.clone();
        if let Some(ListenValue::Listener(listener)) = wildcard.listen.as_mut() {
            listener.resolved_address = Some("0.0.0.0".to_owned());
        }
        let opened = service_row(&wildcard, Some(&status), std::slice::from_ref(&wildcard), &[]);
        assert_eq!(opened["localUrl"], "http://localhost:8123");
    }

    #[test]
    fn daemon_status_snapshot_reports_running_entries_without_secrets() {
        let dir = TempDir::new().expect("tempdir");
        let rpx_dir = dir.path().join("rpx");
        let registry = dir.path().join("registry.d");
        std::fs::create_dir_all(&registry).expect("registry");
        std::fs::create_dir_all(&rpx_dir).expect("rpx");
        std::fs::write(rpx_dir.join("daemon.pid"), "999999999\n").expect("pid");
        let mut record = PersistentServiceRecord::new_managed(
            "a".repeat(32),
            "/app".to_owned(),
            vec!["secret".to_owned()],
            "t".to_owned(),
        );
        record.env = Some(BTreeMap::from([("TOKEN".to_owned(), "value".to_owned())]));
        std::fs::write(
            registry.join(format!("{}.json", record.uid)),
            serde_json::to_string(&record).expect("json"),
        )
        .expect("record");
        let snapshot = daemon_status_snapshot(&rpx_dir, &registry, true);
        assert_eq!(snapshot["running"], false);
        assert_eq!(snapshot["pid"], Value::Null);
        assert_eq!(snapshot["rpxDir"], rpx_dir.to_string_lossy().as_ref());
        assert_eq!(snapshot["registryDir"], registry.to_string_lossy().as_ref());
        assert_eq!(snapshot["entries"][0]["command"], Value::Null);
        assert_eq!(snapshot["entries"][0]["env"], Value::Null);
        assert!(snapshot["pidFile"].as_str().is_some_and(|path| path.ends_with("daemon.pid")));
    }

    #[test]
    fn project_scope_only_accepts_descendants() {
        let dir = TempDir::new().expect("tempdir");
        let root = dir.path().join("project");
        let inside = root.join("packages/app");
        let outside = dir.path().join("other");
        std::fs::create_dir_all(&inside).expect("inside");
        std::fs::create_dir_all(&outside).expect("outside");
        assert_project_scope(&root, inside.to_str().expect("inside")).expect("inside allowed");
        assert_project_scope(&root, root.to_str().expect("root")).expect("root allowed");
        let error = assert_project_scope(&root, outside.to_str().expect("outside"))
            .expect_err("outside rejected");
        assert!(error.to_string().contains("scope violation"));
    }

    #[test]
    fn make_control_generates_v2_request_with_unique_ids() {
        let state = daemon_state(Some(Some(443)), Some(vec![443]));
        let first = make_control(&state, "start", Some("abc"), Some(2));
        let second = make_control(&state, "stop", None, None);
        assert_eq!(first.version, 2);
        assert_eq!(first.action, ControlAction::Start);
        assert_eq!(first.uid.as_deref(), Some("abc"));
        assert_eq!(first.generation, Some(2));
        assert_eq!(first.daemon_instance_id, "inst");
        assert_eq!(first.request_id.len(), 32);
        assert!(first.request_id.bytes().all(|b| b.is_ascii_hexdigit()));
        assert_ne!(first.request_id, second.request_id);
        assert!(first.definition.is_none());
        assert!(first.target.is_none());
        assert_ne!(first.created_at, "");
    }
}
