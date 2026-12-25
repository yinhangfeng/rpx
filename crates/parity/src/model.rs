//! Declarative case model for the parity harness.
//!
//! A case is one isolated scenario executed twice: once against the TypeScript
//! baseline and once against the Rust binary. Both runs receive the same
//! fixture files, the same relative layout and the same named ports, so their
//! observable output can be compared after normalization.

use std::collections::BTreeMap;

use serde::Deserialize;

/// One case file (`tests/parity/cases/*.toml`).
#[derive(Debug, Deserialize)]
pub(crate) struct CaseFile {
    /// Cases declared in the file.
    #[serde(rename = "case", default)]
    pub(crate) cases: Vec<Case>,
}

/// A single differential scenario.
#[derive(Debug, Deserialize)]
pub(crate) struct Case {
    /// Stable id, also the golden file name.
    pub(crate) id: String,
    /// Alignment matrix row this case proves (for example `RUNTIME-01`).
    pub(crate) matrix: String,
    /// Human readable title.
    pub(crate) title: String,
    /// Baseline files/lines that define the expected behaviour.
    #[serde(default)]
    pub(crate) ts_evidence: Vec<String>,
    /// Why this case exists.
    #[serde(default)]
    pub(crate) description: Option<String>,
    /// Named ports allocated for both sides and exposed as `${name}`.
    #[serde(default)]
    pub(crate) ports: Vec<PortDecl>,
    /// Fixture files written before the first step.
    #[serde(default)]
    pub(crate) files: Vec<FileSpec>,
    /// Ordered steps executed against each side.
    #[serde(default)]
    pub(crate) steps: Vec<Step>,
    /// Include this case in `--self-check` mutation coverage.
    #[serde(default)]
    pub(crate) self_check: bool,
    /// Approved divergence id (`tests/parity/divergences.json`) this case is
    /// allowed to differ on. Never a silent allow-list: the entry needs an
    /// owner, a reason and a test, and the diff is still written out.
    #[serde(default)]
    pub(crate) divergence: Option<String>,
    /// Execution mode. `isolated` (default) gives each side its own sandbox, so
    /// a run only ever exercises one implementation. `shared-state` gives one
    /// sandbox to both implementations inside the same run, which turns the
    /// comparison into a cross-read: the baseline run is `TS write → Rust read`
    /// and the candidate run is `Rust write → TS read`.
    #[serde(default)]
    pub(crate) mode: Option<String>,
}

impl Case {
    /// Whether this case runs both implementations against one shared state dir.
    #[must_use]
    pub(crate) fn is_shared_state(&self) -> bool {
        self.mode.as_deref() == Some("shared-state")
    }
}

/// A named port that both sides use and the normalizer tokenizes.
#[derive(Debug, Deserialize)]
pub(crate) struct PortDecl {
    /// Variable name referenced as `${name}`.
    pub(crate) name: String,
}

/// File written into a sandbox before the steps run.
#[derive(Debug, Deserialize)]
pub(crate) struct FileSpec {
    /// Sandbox-relative path; `state/`, `project/`, `home/` or `work/` prefix.
    pub(crate) path: String,
    /// File body, with `${var}` substitution applied.
    pub(crate) content: String,
    /// Fixed modification time in UNIX milliseconds, so static validators match
    /// across the two sandboxes.
    #[serde(default)]
    pub(crate) mtime_ms: Option<u64>,
}

/// One executed step.
#[derive(Debug, Deserialize)]
pub(crate) struct Step {
    /// Optional label used in reports.
    #[serde(default)]
    pub(crate) name: Option<String>,
    /// Run the CLI.
    #[serde(default)]
    pub(crate) cli: Option<CliStep>,
    /// Perform one HTTP request.
    #[serde(default)]
    pub(crate) http: Option<HttpSpec>,
    /// Poll an HTTP endpoint until it answers.
    #[serde(default)]
    pub(crate) wait_http: Option<WaitHttp>,
    /// Sleep for a fixed duration.
    #[serde(default)]
    pub(crate) sleep_ms: Option<u64>,
    /// Capture a directory tree.
    #[serde(default)]
    pub(crate) snapshot: Option<Snapshot>,
    /// Write a file mid-case.
    #[serde(default)]
    pub(crate) write: Option<FileSpec>,
    /// Run a helper program from the side's project directory (not the CLI).
    #[serde(default)]
    pub(crate) script: Option<Vec<String>>,
    /// Which implementation runs this step inside a `shared-state` case:
    /// `primary` (the side whose run this is) or `other` (the opposite one).
    /// `isolated` cases always use `primary`.
    #[serde(default)]
    pub(crate) as_side: Option<String>,
}

/// CLI invocation, either bare arguments or a detailed form.
#[derive(Debug, Deserialize)]
#[serde(untagged)]
pub(crate) enum CliStep {
    /// `cli = ["sites", "--json"]`
    Args(Vec<String>),
    /// Table form with `env`/`allow_failure`/`timeout`.
    Detailed(DetailedCli),
}

/// Detailed CLI invocation.
#[derive(Debug, Deserialize)]
pub(crate) struct DetailedCli {
    /// Arguments passed after the binary name.
    pub(crate) args: Vec<String>,
    /// Extra environment variables.
    #[serde(default)]
    pub(crate) env: BTreeMap<String, String>,
    /// Do not fail the case on a non-zero exit.
    #[serde(default)]
    pub(crate) allow_failure: bool,
    /// Per-step timeout override.
    #[serde(default)]
    pub(crate) timeout_ms: Option<u64>,
}

impl CliStep {
    /// Arguments to pass to the binary.
    #[must_use]
    pub(crate) fn args(&self) -> &[String] {
        match self {
            Self::Args(args) => args,
            Self::Detailed(detailed) => &detailed.args,
        }
    }

    /// Extra environment variables.
    #[must_use]
    pub(crate) fn env(&self) -> &BTreeMap<String, String> {
        match self {
            Self::Args(_) => &EMPTY_ENV,
            Self::Detailed(detailed) => &detailed.env,
        }
    }

    /// Per-step timeout override.
    #[must_use]
    pub(crate) fn timeout_ms(&self) -> Option<u64> {
        match self {
            Self::Args(_) => None,
            Self::Detailed(detailed) => detailed.timeout_ms,
        }
    }
}

static EMPTY_ENV: BTreeMap<String, String> = BTreeMap::new();

/// One HTTP request.
#[derive(Debug, Deserialize)]
pub(crate) struct HttpSpec {
    /// Method, defaults to GET.
    #[serde(default = "default_method")]
    pub(crate) method: String,
    /// Absolute URL with `${var}` substitution.
    pub(crate) url: String,
    /// Request headers.
    #[serde(default)]
    pub(crate) headers: BTreeMap<String, String>,
    /// Optional request body.
    #[serde(default)]
    pub(crate) body: Option<String>,
    /// Compare the response body (disable for certificates and other random payloads).
    #[serde(default = "default_true")]
    pub(crate) include_body: bool,
    /// Record a refused/failed connection as `<NO_CONNECTION>` instead of failing the case.
    #[serde(default)]
    pub(crate) allow_connect_error: bool,
}

const fn default_true() -> bool {
    true
}

fn default_method() -> String {
    "GET".to_owned()
}

/// Poll an endpoint until it answers, or the timeout elapses.
#[derive(Debug, Deserialize)]
pub(crate) struct WaitHttp {
    /// URL to poll.
    pub(crate) url: String,
    /// Total budget.
    #[serde(default = "default_wait_timeout")]
    pub(crate) timeout_ms: u64,
    /// Delay between attempts.
    #[serde(default = "default_wait_interval")]
    pub(crate) interval_ms: u64,
}

const fn default_wait_timeout() -> u64 {
    15_000
}

const fn default_wait_interval() -> u64 {
    100
}

/// Capture a directory tree.
#[derive(Debug, Deserialize)]
pub(crate) struct Snapshot {
    /// `state`, `project` or `work`.
    pub(crate) path: String,
    /// Additional path fragments to skip.
    #[serde(default)]
    pub(crate) exclude: Vec<String>,
}
