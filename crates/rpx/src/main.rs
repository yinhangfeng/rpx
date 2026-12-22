//! rpx command-line entrypoint.

use std::path::PathBuf;

use anyhow::{Context, Result, bail};
use clap::{Parser, Subcommand};

mod config_loader;
mod registry_store;

use config_loader::{absolute_path, discover_config_path, load_project_config};
use registry_store::{default_rpx_dir, read_registry_identities};
use rpx_core::config_resolve::{build_config_resolve_report, select_config_sites};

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

fn main() {
    if let Err(error) = run() {
        eprintln!("error: {error:#}");
        std::process::exit(1);
    }
}

fn run() -> Result<()> {
    let cli = Cli::parse();
    match cli.command {
        Command::ConfigResolve(args) => run_config_resolve(&args),
    }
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
        None => discover_config_path(&cwd)?,
    };
    let loaded = load_project_config(&path)?;
    let sites = select_config_sites(&loaded.sites, &args.refs)
        .map_err(|error| anyhow::Error::msg(error.to_string()))?;

    let rpx_dir = args.rpx_dir.clone().unwrap_or_else(default_rpx_dir);
    let registry_dir = args.registry_dir.clone().unwrap_or_else(|| rpx_dir.join("registry.d"));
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
