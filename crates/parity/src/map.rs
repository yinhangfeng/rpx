//! Validation of `tests/parity/ts-test-map.toml`.
//!
//! Every baseline test file must be accounted for: ported (with the Rust test
//! or differential case that covers it), explicitly not applicable, or a todo
//! that names an owner and a reason. A silent gap is a hard failure.

use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;

use anyhow::{Context, Result, bail};
use serde::Deserialize;

/// Coverage status of one baseline test file.
#[derive(Debug, Clone, Copy, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub(crate) enum Status {
    /// Behaviour is covered on the Rust side.
    Ported,
    /// Still to be ported; requires an owner and a reason.
    Todo,
    /// Nothing to port (helper-only test, release tooling, ...); requires a reason.
    NotApplicable,
}

/// One mapped baseline test file.
#[derive(Debug, Deserialize)]
pub(crate) struct Entry {
    /// Baseline test file name.
    pub(crate) file: String,
    /// Coverage status.
    pub(crate) status: Status,
    /// Who owns the remaining work.
    #[serde(default)]
    pub(crate) owner: Option<String>,
    /// Alignment matrix rows this file exercises.
    #[serde(default)]
    pub(crate) matrix: Vec<String>,
    /// Rust test target, differential case or browser suite covering it.
    #[serde(default)]
    pub(crate) covered_by: Vec<String>,
    /// Why the file is still todo or not applicable.
    #[serde(default)]
    pub(crate) reason: Option<String>,
}

/// Parsed map file.
#[derive(Debug, Deserialize)]
pub(crate) struct TestMap {
    /// Mapped files.
    #[serde(rename = "test", default)]
    pub(crate) tests: Vec<Entry>,
}

/// Summary of the map.
#[derive(Debug)]
pub(crate) struct Summary {
    /// Total mapped files.
    pub(crate) total: usize,
    /// Count per status label.
    pub(crate) counts: BTreeMap<String, usize>,
}

impl TestMap {
    /// Parse the map.
    pub(crate) fn load(path: &Path) -> Result<Self> {
        let text =
            std::fs::read_to_string(path).with_context(|| format!("read {}", path.display()))?;
        toml::from_str(&text).with_context(|| format!("parse {}", path.display()))
    }

    /// Validate the map against the baseline test directory.
    pub(crate) fn validate(&self, baseline_test_dir: &Path) -> Result<Summary> {
        let mut present = BTreeSet::new();
        let entries = std::fs::read_dir(baseline_test_dir)
            .with_context(|| format!("read {}", baseline_test_dir.display()))?;
        for entry in entries {
            let entry = entry.with_context(|| "read baseline test entry")?;
            let name = entry.file_name().to_string_lossy().into_owned();
            if name.ends_with(".test.ts") {
                present.insert(name);
            }
        }
        if present.is_empty() {
            bail!("no *.test.ts found in {}", baseline_test_dir.display());
        }
        let mut seen = BTreeSet::new();
        let mut problems = Vec::new();
        let mut counts: BTreeMap<String, usize> = BTreeMap::new();
        for entry in &self.tests {
            if !seen.insert(entry.file.clone()) {
                problems.push(format!("{}: listed more than once", entry.file));
            }
            if !present.contains(&entry.file) {
                problems
                    .push(format!("{}: not present in the baseline test directory", entry.file));
            }
            let label = match entry.status {
                Status::Ported => "ported",
                Status::Todo => "todo",
                Status::NotApplicable => "not-applicable",
            };
            *counts.entry(label.to_owned()).or_insert(0) += 1;
            if entry.matrix.is_empty() && entry.status != Status::NotApplicable {
                problems.push(format!("{}: matrix must name at least one matrix row", entry.file));
            }
            match entry.status {
                Status::Ported => {
                    if entry.covered_by.is_empty() {
                        problems.push(format!(
                            "{}: ported entries must name the Rust test / case that covers them",
                            entry.file
                        ));
                    }
                }
                Status::Todo => {
                    if entry.owner.as_deref().unwrap_or("").trim().is_empty() {
                        problems.push(format!("{}: todo entries need an owner", entry.file));
                    }
                    if entry.reason.as_deref().unwrap_or("").trim().is_empty() {
                        problems.push(format!("{}: todo entries need a reason", entry.file));
                    }
                }
                Status::NotApplicable => {
                    if entry.reason.as_deref().unwrap_or("").trim().is_empty() {
                        problems
                            .push(format!("{}: not-applicable entries need a reason", entry.file));
                    }
                }
            }
        }
        for missing in present.difference(&seen) {
            problems.push(format!("{missing}: missing from ts-test-map.toml"));
        }
        if !problems.is_empty() {
            bail!(
                "ts-test-map.toml is incomplete ({} problem(s)):\n  {}",
                problems.len(),
                problems.join("\n  ")
            );
        }
        Ok(Summary { total: self.tests.len(), counts })
    }
}
