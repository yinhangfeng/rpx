//! Filesystem and environment adapters for rpx.
//!
//! This crate sits between the pure domain types in `rpx-core` and the
//! on-disk layout: default directories, atomic JSON writes, optional JSON
//! reads, project-local compatibility files and machine-level config loading.

pub mod machine_config;
pub mod project;
pub mod state;

pub use machine_config::{MachineConfigError, load_machine_config};
pub use project::{
    ConfigSourceKind, DiscoveredConfig, PackageJsonRpx, ProjectError, config_kind_for_path,
    discover_project_config, read_package_json_rpx, read_site_manifest, site_manifest_path,
    write_site_manifest,
};
pub use state::{
    StorageError, default_rpx_dir, default_ssl_dir, read_json_optional, write_bytes_atomic,
    write_json_atomic,
};
