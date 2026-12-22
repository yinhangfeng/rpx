//! Project config discovery, YAML parsing and Node-based TypeScript compatibility.

use std::path::{Component, Path, PathBuf};
use std::process::Command;

use anyhow::{Context, Result, bail};
use rpx_core::config::{NormalizedConfigSite, normalize_project_config, parse_project_config};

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
pub(crate) struct LoadedProjectConfig {
    /// Absolute config path that was loaded.
    pub(crate) path: PathBuf,
    /// Normalized sites in config order.
    pub(crate) sites: Vec<NormalizedConfigSite>,
}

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
    let config =
        parse_project_config(&value).map_err(|error| anyhow::Error::msg(error.to_string()))?;
    let cwd_base = path.parent().unwrap_or_else(|| Path::new("."));
    let realpath = |target: &Path| {
        std::fs::canonicalize(target)
            .map_err(|error| error.to_string())
            .map(|canonical| absolute_path(Path::new("/"), &canonical))
    };
    let sites = normalize_project_config(&config, cwd_base, &realpath)
        .map_err(|error| anyhow::Error::msg(error.to_string()))?;
    Ok(LoadedProjectConfig { path: path.to_path_buf(), sites })
}
