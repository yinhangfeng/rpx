//! Project-local compatibility files: config discovery, `package.json#rpx`
//! and `rpx.site.json`.

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::state::StateError;

/// Primary YAML project config filename.
pub const PRIMARY_YAML_CONFIG: &str = "rpx.config.yaml";
/// Secondary YAML project config filename.
pub const SECONDARY_YAML_CONFIG: &str = "rpx.config.yml";
/// Legacy TypeScript project config filename.
pub const TS_CONFIG: &str = "rpx.config.ts";
/// Project site manifest filename.
pub const SITE_MANIFEST: &str = "rpx.site.json";

/// Selected config source kind.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum ConfigSourceKind {
    /// `rpx.config.yaml`
    Yaml,
    /// `rpx.config.yml`
    Yml,
    /// `rpx.config.ts` via system Node
    Ts,
}

/// Discovered project config path.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DiscoveredConfig {
    /// Selected file path.
    pub path: PathBuf,
    /// Selected source kind.
    pub kind: ConfigSourceKind,
}

/// Config discovery errors.
#[derive(Debug, thiserror::Error)]
pub enum ProjectError {
    /// Invalid explicit path.
    #[error("project: {0}")]
    Invalid(String),
    /// Both YAML and TS configs exist and no explicit path selected one.
    #[error("project: both {yaml} and {ts} exist in {dir}; keep only one or pass --config")]
    Ambiguous {
        /// Directory containing the conflict.
        dir: String,
        /// YAML filename.
        yaml: String,
        /// TS filename.
        ts: String,
    },
    /// Filesystem failure.
    #[error("project: {0}")]
    Io(String),
    /// JSON failure.
    #[error("project: {0}")]
    Json(String),
}

/// Discover the project configuration in `dir`.
///
/// Order: explicit path (caller handles before this call), `rpx.config.yaml`,
/// `rpx.config.yml`, `rpx.config.ts`. YAML and TS together is an error unless
/// an explicit path was provided.
///
/// # Errors
///
/// Returns an error when YAML and TS coexist or files cannot be inspected.
pub fn discover_project_config(dir: &Path) -> Result<Option<DiscoveredConfig>, ProjectError> {
    let yaml_path = dir.join(PRIMARY_YAML_CONFIG);
    let alternative_yaml_path = dir.join(SECONDARY_YAML_CONFIG);
    let ts_path = dir.join(TS_CONFIG);
    let yaml_exists = file_exists(&yaml_path)?;
    let alternative_exists = file_exists(&alternative_yaml_path)?;
    let ts_exists = file_exists(&ts_path)?;
    if (yaml_exists || alternative_exists) && ts_exists {
        let yaml_name = if yaml_exists { PRIMARY_YAML_CONFIG } else { SECONDARY_YAML_CONFIG };
        return Err(ProjectError::Ambiguous {
            dir: dir.display().to_string(),
            yaml: yaml_name.to_owned(),
            ts: TS_CONFIG.to_owned(),
        });
    }
    if yaml_exists {
        return Ok(Some(DiscoveredConfig { path: yaml_path, kind: ConfigSourceKind::Yaml }));
    }
    if alternative_exists {
        return Ok(Some(DiscoveredConfig {
            path: alternative_yaml_path,
            kind: ConfigSourceKind::Yml,
        }));
    }
    if ts_exists {
        return Ok(Some(DiscoveredConfig { path: ts_path, kind: ConfigSourceKind::Ts }));
    }
    Ok(None)
}

fn file_exists(path: &Path) -> Result<bool, ProjectError> {
    match std::fs::metadata(path) {
        Ok(metadata) => Ok(metadata.is_file()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(ProjectError::Io(error.to_string())),
    }
}

/// Kind of an explicit config path by extension.
///
/// # Errors
///
/// Returns an error for unsupported extensions.
pub fn config_kind_for_path(path: &Path) -> Result<ConfigSourceKind, ProjectError> {
    match path.extension().and_then(|ext| ext.to_str()) {
        Some("yaml") => Ok(ConfigSourceKind::Yaml),
        Some("yml") => Ok(ConfigSourceKind::Yml),
        Some("ts") => Ok(ConfigSourceKind::Ts),
        other => Err(ProjectError::Invalid(format!(
            "unsupported config extension: {}",
            other.unwrap_or("(none)")
        ))),
    }
}

/// Embedded `rpx` key in a project `package.json`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub struct PackageJsonRpx {
    /// Optional site manifest path.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub site_config: Option<String>,
    /// Arbitrary legacy fields preserved verbatim.
    #[serde(flatten)]
    pub extra: serde_json::Map<String, Value>,
}

/// Read the `rpx` key from `<cwd>/package.json` if present.
///
/// # Errors
///
/// Returns an error when `package.json` is malformed JSON.
pub fn read_package_json_rpx(cwd: &Path) -> Result<Option<Value>, ProjectError> {
    let path = cwd.join("package.json");
    let raw = match std::fs::read_to_string(&path) {
        Ok(raw) => raw,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(ProjectError::Io(error.to_string())),
    };
    let value: Value =
        serde_json::from_str(&raw).map_err(|error| ProjectError::Json(error.to_string()))?;
    Ok(value.get("rpx").cloned().filter(|value| !value.is_null()))
}

/// Path of the project site manifest.
#[must_use]
pub fn site_manifest_path(cwd: &Path) -> PathBuf {
    cwd.join(SITE_MANIFEST)
}

/// Read `rpx.site.json` if present.
///
/// # Errors
///
/// Returns an error on I/O or invalid JSON.
pub fn read_site_manifest(cwd: &Path) -> Result<Option<Value>, StateError> {
    let path = site_manifest_path(cwd);
    let raw = match std::fs::read_to_string(&path) {
        Ok(raw) => raw,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(StateError::Io(error.to_string())),
    };
    serde_json::from_str(&raw)
        .map(Some)
        .map_err(|error| StateError::Json(format!("{}: {error}", path.display())))
}

/// Write `rpx.site.json` atomically.
///
/// # Errors
///
/// Returns an error when the file cannot be written.
pub fn write_site_manifest(cwd: &Path, value: &Value) -> Result<(), StateError> {
    crate::state::write_json_atomic(&site_manifest_path(cwd), value)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn discovery_order_and_ambiguity() {
        let dir = tempfile::tempdir().expect("tempdir");
        assert_eq!(discover_project_config(dir.path()).expect("none"), None);
        std::fs::write(dir.path().join(TS_CONFIG), "export default {}").expect("write");
        let found = discover_project_config(dir.path()).expect("found").expect("some");
        assert_eq!(found.kind, ConfigSourceKind::Ts);
        std::fs::write(dir.path().join(PRIMARY_YAML_CONFIG), "sites: []\n").expect("write");
        let error = discover_project_config(dir.path()).expect_err("ambiguous");
        assert!(matches!(error, ProjectError::Ambiguous { .. }));
        let found = DiscoveredConfig {
            path: dir.path().join(PRIMARY_YAML_CONFIG),
            kind: config_kind_for_path(Path::new("x/rpx.config.yaml")).expect("kind"),
        };
        assert_eq!(found.kind, ConfigSourceKind::Yaml);
        assert!(config_kind_for_path(Path::new("x/rpx.config.js")).is_err());
    }

    #[test]
    fn package_json_and_site_manifest_helpers() {
        let dir = tempfile::tempdir().expect("tempdir");
        assert_eq!(read_package_json_rpx(dir.path()).expect("missing"), None);
        std::fs::write(
            dir.path().join("package.json"),
            r#"{"name":"demo","rpx":{"to":"demo.test"}}"#,
        )
        .expect("write");
        let rpx = read_package_json_rpx(dir.path()).expect("read").expect("some");
        assert_eq!(rpx["to"], "demo.test");

        assert_eq!(read_site_manifest(dir.path()).expect("missing"), None);
        write_site_manifest(dir.path(), &serde_json::json!({"version": 1, "uid": "demo"}))
            .expect("write");
        let manifest = read_site_manifest(dir.path()).expect("read").expect("some");
        assert_eq!(manifest["uid"], "demo");
    }

    #[test]
    fn discovery_order_yml_and_ambiguous_yaml_with_ts() {
        let dir = tempfile::tempdir().expect("tempdir");
        std::fs::write(dir.path().join(SECONDARY_YAML_CONFIG), "sites: []\n").expect("write");
        let found = discover_project_config(dir.path()).expect("found").expect("some");
        assert_eq!(found.kind, ConfigSourceKind::Yml);
        assert_eq!(found.path.file_name().and_then(|name| name.to_str()), Some("rpx.config.yml"));
        std::fs::write(dir.path().join(TS_CONFIG), "export default {}").expect("write");
        let error = discover_project_config(dir.path()).expect_err("ambiguous");
        assert!(error.to_string().contains("rpx.config.yml and rpx.config.ts"));
        std::fs::write(dir.path().join(PRIMARY_YAML_CONFIG), "sites: []\n").expect("write");
        let error = discover_project_config(dir.path()).expect_err("ambiguous");
        assert!(error.to_string().contains("rpx.config.yaml and rpx.config.ts"));
    }

    #[test]
    fn directories_and_explicit_extensions_are_handled() {
        let dir = tempfile::tempdir().expect("tempdir");
        std::fs::create_dir(dir.path().join(PRIMARY_YAML_CONFIG)).expect("mkdir");
        assert_eq!(discover_project_config(dir.path()).expect("none"), None);
        assert_eq!(
            config_kind_for_path(Path::new("rpx.config.yml")).expect("yml"),
            ConfigSourceKind::Yml
        );
        assert_eq!(
            config_kind_for_path(Path::new("rpx.config.ts")).expect("ts"),
            ConfigSourceKind::Ts
        );
        assert!(config_kind_for_path(Path::new("rpx.config")).is_err());
        assert!(config_kind_for_path(Path::new("rpx.config.json")).is_err());
    }

    #[test]
    fn package_json_rpx_nulls_and_malformed_json() {
        let dir = tempfile::tempdir().expect("tempdir");
        std::fs::write(dir.path().join("package.json"), r#"{"name":"demo","rpx":null}"#)
            .expect("write");
        assert_eq!(read_package_json_rpx(dir.path()).expect("ok"), None);
        std::fs::write(dir.path().join("package.json"), "{bad").expect("write");
        let error = read_package_json_rpx(dir.path()).expect_err("malformed");
        assert!(error.to_string().contains("project:"));
    }

    #[test]
    fn site_manifest_errors_include_path_and_write_creates_file() {
        let dir = tempfile::tempdir().expect("tempdir");
        std::fs::write(site_manifest_path(dir.path()), "{bad").expect("write");
        let error = read_site_manifest(dir.path()).expect_err("malformed");
        assert!(error.to_string().contains("rpx.site.json"));
        write_site_manifest(dir.path(), &serde_json::json!({"to": "demo.test"})).expect("write");
        let manifest = read_site_manifest(dir.path()).expect("read").expect("some");
        assert_eq!(manifest["to"], "demo.test");
    }
}
