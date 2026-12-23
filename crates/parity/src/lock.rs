//! Baseline lock: pins the TypeScript sources the harness compares against.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use anyhow::{Context, Result, bail};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

/// Contents of `tests/parity/baseline.lock.json`.
#[derive(Debug, Deserialize, Serialize)]
pub(crate) struct BaselineLock {
    /// Baseline npm package name.
    pub(crate) package: String,
    /// Baseline package version.
    pub(crate) version: String,
    /// Upstream commit, when the baseline checkout exposes one.
    #[serde(default)]
    pub(crate) commit: Option<String>,
    /// Upstream tag or release the snapshot was taken from.
    #[serde(default)]
    pub(crate) tag: Option<String>,
    /// When the lock was generated (informational only).
    pub(crate) captured_at: String,
    /// Default baseline directory relative to the repository root.
    pub(crate) baseline_dir: String,
    /// SHA-256 of every pinned file, keyed by baseline-relative path.
    pub(crate) files: BTreeMap<String, String>,
}

impl BaselineLock {
    /// Load the lock from disk.
    pub(crate) fn load(path: &Path) -> Result<Self> {
        let text =
            std::fs::read_to_string(path).with_context(|| format!("read {}", path.display()))?;
        serde_json::from_str(&text).with_context(|| format!("parse {}", path.display()))
    }

    /// Verify every pinned file still matches, and that the version agrees.
    pub(crate) fn verify(&self, baseline: &Path) -> Result<()> {
        if !baseline.is_dir() {
            bail!(
                "baseline directory {} does not exist; pass --baseline or set RPX_TS_BASELINE",
                baseline.display()
            );
        }
        let mut problems = Vec::new();
        for (relative, expected) in &self.files {
            let path = baseline.join(relative);
            match std::fs::read(&path) {
                Ok(bytes) => {
                    let actual = hex_sha256(&bytes);
                    if &actual != expected {
                        problems.push(format!("{relative}: sha256 {actual} != pinned {expected}"));
                    }
                }
                Err(error) => problems.push(format!("{relative}: cannot read ({error})")),
            }
        }
        if !problems.is_empty() {
            bail!(
                "baseline drift detected in {} ({} file(s)):\n  {}\nRegenerate the lock only when the baseline upgrade is intended.",
                baseline.display(),
                problems.len(),
                problems.join("\n  ")
            );
        }
        let package_json = baseline.join("packages/rpx/package.json");
        let text = std::fs::read_to_string(&package_json)
            .with_context(|| format!("read {}", package_json.display()))?;
        let parsed: serde_json::Value = serde_json::from_str(&text)
            .with_context(|| format!("parse {}", package_json.display()))?;
        let version = parsed.get("version").and_then(serde_json::Value::as_str).unwrap_or_default();
        if version != self.version {
            bail!("baseline version {version} != pinned {} ({})", self.version, self.package);
        }
        Ok(())
    }
}

/// Lowercase hex SHA-256 of a byte slice.
#[must_use]
pub(crate) fn hex_sha256(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    digest.iter().fold(String::new(), |mut acc, byte| {
        use std::fmt::Write as _;
        let _ = write!(acc, "{byte:02x}");
        acc
    })
}

/// Collect the baseline files that must be pinned.
pub(crate) fn pinned_files(baseline: &Path) -> Result<Vec<PathBuf>> {
    let mut files = Vec::new();
    for directory in ["packages/rpx/src", "packages/rpx/bin", "packages/rpx/test"] {
        let root = baseline.join(directory);
        if !root.is_dir() {
            bail!("baseline is missing {}", root.display());
        }
        collect(&root, &mut files)?;
    }
    for extra in ["packages/rpx/package.json", "package.json", "bun.lock"] {
        let path = baseline.join(extra);
        if path.is_file() {
            files.push(path);
        }
    }
    files.sort();
    Ok(files)
}

fn collect(dir: &Path, out: &mut Vec<PathBuf>) -> Result<()> {
    let entries = std::fs::read_dir(dir).with_context(|| format!("read {}", dir.display()))?;
    for entry in entries {
        let entry = entry.with_context(|| format!("read entry in {}", dir.display()))?;
        let path = entry.path();
        let metadata = entry.metadata().with_context(|| format!("stat {}", path.display()))?;
        if metadata.is_dir() {
            collect(&path, out)?;
        } else if metadata.is_file() {
            let extension = path.extension().and_then(std::ffi::OsStr::to_str).unwrap_or("");
            if matches!(extension, "ts" | "tsx" | "css") {
                out.push(path);
            }
        }
    }
    Ok(())
}
