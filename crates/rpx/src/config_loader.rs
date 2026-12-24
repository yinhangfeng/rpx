//! Project config discovery, YAML parsing and Node-based TypeScript compatibility.

use std::path::{Component, Path, PathBuf};
use std::process::Command;

use anyhow::{Context, Result, bail};
use rpx_core::config::{NormalizedConfigSite, normalize_project_config, parse_project_config};
use rpx_core::machine_config::MachineConfig;

const TS_LOADER_SCRIPT: &str = r#"
import { register } from "node:module";
import { pathToFileURL } from "node:url";
const hook = `export async function resolve(specifier, context, nextResolve) {
  if (specifier === "@vuact/rpx") {
    return {
      url: "data:text/javascript," + encodeURIComponent("export const defineConfig = (config) => config; export default { defineConfig };"),
      shortCircuit: true,
    };
  }
  try {
    return await nextResolve(specifier, context);
  } catch (error) {
    if (specifier.startsWith(".") || specifier.startsWith("/")) {
      for (const ext of [".ts", ".mts", ".js", ".mjs", ".cts", ".cjs"]) {
        try { return await nextResolve(specifier + ext, context); } catch {}
      }
    }
    throw error;
  }
}`;
register("data:text/javascript," + encodeURIComponent(hook));
const mod = await import(pathToFileURL(process.argv[1]).href);
const value = mod.default === undefined ? mod : mod.default;
function assertJson(input, label = "config") {
  if (input === null || typeof input === "string" || typeof input === "boolean" || typeof input === "number") return;
  if (Array.isArray(input)) {
    input.forEach((item, index) => assertJson(item, label + "[" + index + "]"));
    return;
  }
  if (typeof input === "object") {
    for (const [key, item] of Object.entries(input)) {
      if (item === undefined) continue;
      if (typeof item === "function" || typeof item === "symbol" || typeof item === "bigint") {
        throw new Error(label + "." + key + " is not JSON-serializable");
      }
      assertJson(item, label + "." + key);
    }
    return;
  }
  throw new Error(label + " is not JSON-serializable");
}
assertJson(value);
process.stdout.write(JSON.stringify(value));
"#;

/// Resolved project configuration ready for config resolution commands.
#[derive(Debug)]
pub(crate) struct LoadedProjectConfig {
    /// Absolute config path that was loaded.
    pub(crate) path: PathBuf,
    /// Normalized sites in config order.
    pub(crate) sites: Vec<NormalizedConfigSite>,
}

// NOTE: `rpx-core::config` keeps an equivalent private `normalize_lexical`.
// It is not `pub` yet; once the core exposes a shared helper this local copy
// should be removed and replaced with that implementation.
fn normalize_lexical(path: &Path) -> PathBuf {
    let mut result = PathBuf::new();
    for component in path.components() {
        match component {
            Component::Prefix(prefix) => result.push(prefix.as_os_str()),
            Component::RootDir => result.push(component.as_os_str()),
            Component::CurDir => {}
            Component::ParentDir => {
                if result.parent().is_some() {
                    result.pop();
                }
            }
            Component::Normal(part) => result.push(part),
        }
    }
    result
}

/// Make `path` absolute against `cwd` without requiring it to exist.
#[must_use]
pub(crate) fn absolute_path(cwd: &Path, path: &Path) -> PathBuf {
    if path.is_absolute() { normalize_lexical(path) } else { normalize_lexical(&cwd.join(path)) }
}

/// Discover the project config file when no explicit path was supplied.
///
/// YAML takes precedence over `rpx.config.ts`; if both exist we refuse to guess
/// because an older TS binary would read the other file.
pub(crate) fn discover_config_path(cwd: &Path) -> Result<PathBuf> {
    let yaml_path = cwd.join("rpx.config.yaml");
    let yml_path = cwd.join("rpx.config.yml");
    let ts_path = cwd.join("rpx.config.ts");

    let long_config_present = yaml_path.is_file();
    let short_config_present = yml_path.is_file();
    let ts_present = ts_path.is_file();

    if (long_config_present || short_config_present) && ts_present {
        let yaml_name = if long_config_present { "rpx.config.yaml" } else { "rpx.config.yml" };
        bail!(
            "both {yaml_name} and rpx.config.ts exist in {}; pass an explicit config path to choose one",
            cwd.display()
        );
    }
    if long_config_present {
        return Ok(yaml_path);
    }
    if short_config_present {
        return Ok(yml_path);
    }
    if ts_present {
        return Ok(ts_path);
    }
    bail!(
        "no rpx config found in {} (looked for rpx.config.yaml, rpx.config.yml, rpx.config.ts)",
        cwd.display()
    );
}

fn parse_yaml_config(path: &Path) -> Result<serde_json::Value> {
    let text = std::fs::read_to_string(path)
        .with_context(|| format!("failed to read config file {}", path.display()))?;
    let yaml: serde_yaml::Value = serde_yaml::from_str(&text)
        .with_context(|| format!("failed to parse YAML config {}", path.display()))?;
    serde_json::to_value(yaml)
        .with_context(|| format!("failed to convert YAML config {} to JSON values", path.display()))
}

fn parse_ts_config(path: &Path) -> Result<serde_json::Value> {
    let node = std::env::var_os("RPX_NODE").unwrap_or_else(|| "node".into());
    let output = Command::new(&node)
        .args([
            "--no-warnings",
            "--experimental-strip-types",
            "--input-type=module",
            "--eval",
            TS_LOADER_SCRIPT,
        ])
        .arg(path)
        .output()
        .with_context(|| {
            format!(
                "failed to start Node.js for {} config compatibility; install Node.js >= 22.6 or migrate to rpx.config.yaml",
                path.display()
            )
        })?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        let detail = stderr.trim();
        bail!(
            "failed to load {} via Node.js{}",
            path.display(),
            if detail.is_empty() { String::new() } else { format!(": {detail}") }
        );
    }
    let stdout = String::from_utf8(output.stdout)
        .with_context(|| format!("Node.js returned non-UTF-8 output for {}", path.display()))?;
    if stdout.trim().is_empty() {
        bail!("{} did not export a default config object", path.display());
    }
    serde_json::from_str(&stdout)
        .with_context(|| format!("Node.js returned invalid JSON for {}", path.display()))
}

fn parse_config_value(path: &Path) -> Result<serde_json::Value> {
    let extension = path
        .extension()
        .and_then(|extension| extension.to_str())
        .unwrap_or_default()
        .to_ascii_lowercase();
    match extension.as_str() {
        "yaml" | "yml" => parse_yaml_config(path),
        "ts" | "mts" | "cts" | "js" | "mjs" | "cjs" => parse_ts_config(path),
        _ => bail!(
            "unsupported rpx config extension for {} (use .yaml, .yml, or .ts)",
            path.display()
        ),
    }
}

/// Load, parse and normalize a project config file.
pub(crate) fn load_project_config(path: &Path) -> Result<LoadedProjectConfig> {
    if !path.is_file() {
        bail!("config file not found: {}", path.display());
    }
    let value = parse_config_value(path)?;
    // The baseline surfaces the validator message verbatim; the path is already
    // in the message that identifies the config the caller asked about.
    let config = parse_project_config(&value)?;
    let cwd_base = path.parent().unwrap_or_else(|| Path::new("."));
    let realpath = |target: &Path| {
        std::fs::canonicalize(target)
            .map_err(|error| error.to_string())
            .map(|canonical| absolute_path(Path::new("/"), &canonical))
    };
    let sites = normalize_project_config(&config, cwd_base, &realpath)
        .with_context(|| format!("failed to normalize project config {}", path.display()))?;
    Ok(LoadedProjectConfig { path: path.to_path_buf(), sites })
}

/// Configuration source seam used by the runtime and CLI/config commands.
pub(crate) trait ConfigSource: Send + Sync {
    /// Load machine-level config, falling back to defaults when missing.
    ///
    /// # Errors
    ///
    /// Returns an error for malformed or unreadable config files.
    fn load_machine_config(&self, rpx_dir: &Path) -> Result<MachineConfig>;
    /// Discover the project config file in `cwd`.
    ///
    /// # Errors
    ///
    /// Returns an error when config files are missing or ambiguous.
    fn discover_project_config(&self, cwd: &Path) -> Result<PathBuf>;
    /// Load and normalize a project config file.
    ///
    /// # Errors
    ///
    /// Returns an error when parsing or normalization fails.
    fn load_project_config(&self, path: &Path) -> Result<LoadedProjectConfig>;
}

/// Filesystem-backed configuration source.
#[derive(Debug, Clone, Copy, Default)]
pub(crate) struct FsConfigSource;

impl ConfigSource for FsConfigSource {
    fn load_machine_config(&self, rpx_dir: &Path) -> Result<MachineConfig> {
        rpx_storage::machine_config::load_machine_config(rpx_dir).map_err(anyhow::Error::new)
    }

    fn discover_project_config(&self, cwd: &Path) -> Result<PathBuf> {
        discover_config_path(cwd)
    }

    fn load_project_config(&self, path: &Path) -> Result<LoadedProjectConfig> {
        load_project_config(path)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    fn write(path: &Path, content: &str) {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).expect("mkdir");
        }
        std::fs::write(path, content).expect("write");
    }

    #[test]
    fn absolute_path_normalizes_lexically_without_filesystem() {
        assert_eq!(absolute_path(Path::new("/a/b"), Path::new("../c/./d")), Path::new("/a/c/d"));
        assert_eq!(absolute_path(Path::new("/a/b"), Path::new("/x/y/../z")), Path::new("/x/z"));
        assert_eq!(absolute_path(Path::new("/a/b"), Path::new("../../../../x")), Path::new("/x"));
        assert_eq!(absolute_path(Path::new("/a/b"), Path::new(".")), Path::new("/a/b"));
    }

    #[test]
    fn discover_refuses_yaml_with_ts_and_reports_missing() {
        let dir = TempDir::new().expect("tempdir");
        let missing = discover_config_path(dir.path()).expect_err("missing");
        assert!(missing.to_string().contains("no rpx config found"));
        write(&dir.path().join("rpx.config.ts"), "export default {}");
        assert_eq!(discover_config_path(dir.path()).expect("ts"), dir.path().join("rpx.config.ts"));
        write(&dir.path().join("rpx.config.yml"), "sites: []\n");
        let error = discover_config_path(dir.path()).expect_err("ambiguous");
        assert!(error.to_string().contains("rpx.config.yml and rpx.config.ts"));
        write(&dir.path().join("rpx.config.yaml"), "sites: []\n");
        let error = discover_config_path(dir.path()).expect_err("ambiguous long");
        assert!(error.to_string().contains("rpx.config.yaml and rpx.config.ts"));
        std::fs::remove_file(dir.path().join("rpx.config.ts")).expect("rm");
        assert_eq!(
            discover_config_path(dir.path()).expect("yaml wins"),
            dir.path().join("rpx.config.yaml")
        );
    }

    #[test]
    fn yaml_loading_normalizes_sites_and_resolves_realpaths() {
        let dir = TempDir::new().expect("tempdir");
        std::fs::create_dir(dir.path().join("app")).expect("app");
        let path = dir.path().join("rpx.config.yaml");
        write(
            &path,
            "sites:\n  - cwd: ./app\n    command: echo hi\n    to: App.Test\n  - cwdKey: dev\n    dir: app\n    command: [node, app.js]\n",
        );
        let loaded = load_project_config(&path).expect("load");
        assert_eq!(loaded.path, path);
        assert_eq!(loaded.sites.len(), 2);
        assert_eq!(loaded.sites[0].input.to.as_deref(), Some("app.test"));
        assert_eq!(loaded.sites[0].input.command, ["sh", "-c", "echo hi"]);
        assert_eq!(
            loaded.sites[1].input.cwd_key,
            rpx_core::config::CwdKeyValue::Named("dev".to_owned())
        );
        let canonical = std::fs::canonicalize(dir.path().join("app")).expect("canonical");
        assert_eq!(loaded.sites[1].input.cwd, canonical.to_string_lossy());
    }

    #[test]
    fn loading_reports_missing_malformed_and_unsupported_configs() {
        let dir = TempDir::new().expect("tempdir");
        assert!(load_project_config(&dir.path().join("missing.yaml")).is_err());
        write(&dir.path().join("bad.yaml"), "sites: [");
        let error = load_project_config(&dir.path().join("bad.yaml")).expect_err("syntax");
        assert!(error.to_string().contains("failed to parse YAML"));
        write(&dir.path().join("shape.yaml"), "sites: 1\n");
        assert!(load_project_config(&dir.path().join("shape.yaml")).is_err());
        write(&dir.path().join("empty.yaml"), "");
        assert!(load_project_config(&dir.path().join("empty.yaml")).is_err());
        write(&dir.path().join("config.json"), "{}");
        let error = load_project_config(&dir.path().join("config.json")).expect_err("extension");
        assert!(error.to_string().contains("unsupported rpx config extension"));
    }

    fn node_available() -> bool {
        let output = Command::new(std::env::var_os("RPX_NODE").unwrap_or_else(|| "node".into()))
            .arg("--version")
            .output();
        let Ok(output) = output else { return false };
        if !output.status.success() {
            return false;
        }
        let version = String::from_utf8_lossy(&output.stdout);
        let mut parts = version.trim().trim_start_matches('v').split('.');
        let major: u32 = parts.next().and_then(|v| v.parse().ok()).unwrap_or(0);
        let minor: u32 = parts.next().and_then(|v| v.parse().ok()).unwrap_or(0);
        major > 22 || (major == 22 && minor >= 6)
    }

    #[test]
    fn node_typescript_compatibility_handles_define_config_imports_and_errors() {
        if !node_available() {
            crate::daemon_error!(
                "skipping Node TS compatibility test: Node.js >= 22.6 is unavailable"
            );
            return;
        }
        let dir = TempDir::new().expect("tempdir");
        std::fs::create_dir(dir.path().join("app")).expect("app");
        write(
            &dir.path().join("base.ts"),
            "export const app = { cwd: './app', command: ['node', 'server.js'] } as const;\n",
        );
        let path = dir.path().join("rpx.config.ts");
        write(
            &path,
            "import { defineConfig } from '@vuact/rpx';\nimport { app } from './base';\nexport default defineConfig({ sites: [{ ...app, to: 'ts.test' }, { ref: 'api', cwd: './app', command: 'echo ok', dependsOn: ['uid:abc'] }] });\n",
        );
        let loaded = load_project_config(&path).expect("ts config");
        assert_eq!(loaded.sites.len(), 2);
        assert_eq!(loaded.sites[0].input.to.as_deref(), Some("ts.test"));
        assert_eq!(loaded.sites[1].ref_name.as_deref(), Some("api"));
        assert_eq!(loaded.sites[1].depends_on, ["uid:abc"]);

        let bad = dir.path().join("bad.ts");
        write(&bad, "export default { sites: [{ cwd: './app', command: () => 'x' }] };\n");
        let error = load_project_config(&bad).expect_err("function");
        assert!(error.to_string().contains("not JSON-serializable"));
        let empty = dir.path().join("empty.ts");
        write(&empty, "export default 42;\n");
        assert!(load_project_config(&empty).is_err());
    }
}
