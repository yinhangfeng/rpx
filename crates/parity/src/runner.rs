//! Executes one case against one side (TypeScript baseline or Rust binary).

use std::collections::BTreeMap;
use std::fmt::Write as _;
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::mpsc;
use std::thread;
use std::time::{Duration, Instant};

use anyhow::{Context, Result, bail};
use serde::{Deserialize, Serialize};

use crate::model::{Case, CliStep, FileSpec, HttpSpec, Step};
use crate::normalize::Normalizer;

/// Which implementation a run exercises.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Side {
    /// TypeScript baseline executed with bun.
    Ts,
    /// Rust binary under test.
    Rust,
}

impl Side {
    /// Directory label used inside the work root.
    #[must_use]
    pub(crate) const fn label(self) -> &'static str {
        match self {
            Self::Ts => "ts",
            Self::Rust => "rust",
        }
    }
}

/// How to invoke a side.
pub(crate) struct SideInvocation {
    /// Program to execute.
    pub(crate) program: PathBuf,
    /// Arguments inserted before the case arguments.
    pub(crate) prefix: Vec<String>,
}

/// One observation captured from a step.
#[derive(Clone, Debug, Deserialize, Serialize)]
pub(crate) struct Observation {
    /// Step label.
    pub(crate) step: String,
    /// Step kind.
    pub(crate) kind: String,
    /// Process exit code.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) exit: Option<i32>,
    /// Captured stdout.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub(crate) stdout: String,
    /// Captured stderr.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub(crate) stderr: String,
    /// HTTP status code.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) status: Option<u16>,
    /// Selected response headers.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub(crate) headers: Vec<(String, String)>,
    /// Response body (normalized).
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub(crate) body: String,
    /// Whether `body` is JSON and must be compared structurally.
    pub(crate) body_is_json: bool,
    /// Captured files.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub(crate) files: Vec<FileObservation>,
}

/// One captured file.
#[derive(Clone, Debug, Deserialize, Serialize)]
pub(crate) struct FileObservation {
    /// Path relative to the snapshot root.
    pub(crate) path: String,
    /// Normalized text content, or a placeholder for binary files.
    pub(crate) content: String,
}

/// A sandboxed run environment.
pub(crate) struct Sandbox {
    /// Which side this sandbox belongs to.
    pub(crate) side: Side,
    /// Root of the sandbox.
    pub(crate) root: PathBuf,
    /// Isolated HOME.
    pub(crate) home: PathBuf,
    /// Fixture project directory (the working directory of CLI steps).
    pub(crate) project: PathBuf,
    /// rpx state directory (`$HOME/.stacks/rpx`).
    pub(crate) state: PathBuf,
    /// Named ports.
    pub(crate) ports: BTreeMap<String, u16>,
    /// Inclusive allocation window used by the runtime.
    pub(crate) alloc_range: (u16, u16),
}

impl Sandbox {
    /// Create the directory layout for one side (or for a shared run).
    pub(crate) fn create(
        work_root: &Path,
        side: Side,
        label: &str,
        ports: BTreeMap<String, u16>,
        alloc_range: (u16, u16),
    ) -> Result<Self> {
        let root = work_root.join(label);
        let home = root.join("home");
        let project = root.join("project");
        let state = home.join(".stacks").join("rpx");
        for dir in [&home, &project, &state] {
            std::fs::create_dir_all(dir)
                .with_context(|| format!("create sandbox dir {}", dir.display()))?;
        }
        Ok(Self { side, root, home, project, state, ports, alloc_range })
    }

    /// Variables available to `${...}` substitution.
    fn vars(&self) -> BTreeMap<String, String> {
        let mut vars = BTreeMap::new();
        vars.insert("home".to_owned(), self.home.to_string_lossy().into_owned());
        vars.insert("state".to_owned(), self.state.to_string_lossy().into_owned());
        vars.insert("project".to_owned(), self.project.to_string_lossy().into_owned());
        vars.insert("work".to_owned(), self.root.to_string_lossy().into_owned());
        vars.insert("alloc_start".to_owned(), self.alloc_range.0.to_string());
        for (name, port) in &self.ports {
            vars.insert(name.clone(), port.to_string());
        }
        vars
    }

    /// Resolve a sandbox-relative fixture path.
    fn resolve(&self, path: &str) -> Result<PathBuf> {
        let (prefix, rest) = path.split_once('/').with_context(|| {
            format!("fixture path `{path}` needs a `state/` or `project/` prefix")
        })?;
        let base = match prefix {
            "state" => &self.state,
            "project" => &self.project,
            "home" => &self.home,
            "work" => &self.root,
            other => bail!("unknown fixture prefix `{other}` in `{path}`"),
        };
        Ok(base.join(rest))
    }

    /// Write one fixture file.
    fn write_file(&self, spec: &FileSpec, vars: &BTreeMap<String, String>) -> Result<()> {
        let target = self.resolve(&spec.path)?;
        if let Some(parent) = target.parent() {
            std::fs::create_dir_all(parent)
                .with_context(|| format!("create {}", parent.display()))?;
        }
        std::fs::write(&target, substitute(&spec.content, vars))
            .with_context(|| format!("write {}", target.display()))?;
        if let Some(mtime_ms) = spec.mtime_ms {
            let modified = std::time::UNIX_EPOCH + Duration::from_millis(mtime_ms);
            std::fs::OpenOptions::new()
                .write(true)
                .open(&target)
                .and_then(|file| file.set_modified(modified))
                .with_context(|| format!("set mtime on {}", target.display()))?;
        }
        Ok(())
    }

    /// Normalizer matching this sandbox.
    fn normalizer(&self) -> Normalizer {
        let named: Vec<(u16, String)> =
            self.ports.iter().map(|(name, port)| (*port, name.clone())).collect();
        Normalizer::new(
            &self.root,
            &self.home,
            &self.state,
            &self.project,
            &named,
            self.alloc_range,
        )
    }
}

/// Substitute `${name}` variables.
#[must_use]
pub(crate) fn substitute(text: &str, vars: &BTreeMap<String, String>) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(start) = rest.find("${") {
        out.push_str(&rest[..start]);
        let Some(end) = rest[start..].find('}') else {
            out.push_str(&rest[start..]);
            return out;
        };
        let name = &rest[start + 2..start + end];
        if let Some(value) = vars.get(name) {
            out.push_str(value);
        } else {
            out.push_str("${");
            out.push_str(name);
            out.push('}');
        }
        rest = &rest[start + end + 1..];
    }
    out.push_str(rest);
    out
}

/// Both implementations, addressed by name, plus the one whose run this is.
///
/// A `shared-state` case runs the *same* step list twice against one sandbox:
/// once with `primary = Ts` (baseline) and once with `primary = Rust`
/// (candidate). Steps may pin themselves to `ts` or `rust` so a single run
/// contains both cross-read directions — `TS reads what Rust wrote` and
/// `Rust reads what TS wrote` — instead of a symmetric difference that would let
/// two matching reader bugs cancel out.
pub(crate) struct Sides<'a> {
    /// TypeScript baseline invocation.
    pub(crate) ts: &'a SideInvocation,
    /// Rust candidate invocation.
    pub(crate) rust: &'a SideInvocation,
    /// Implementation that owns this run.
    pub(crate) primary: Side,
}

impl Sides<'_> {
    /// Implementation a step runs on.
    fn resolve(&self, as_side: Option<&str>, label: &str) -> Result<&SideInvocation> {
        match as_side {
            None | Some("primary") => Ok(match self.primary {
                Side::Ts => self.ts,
                Side::Rust => self.rust,
            }),
            Some("other") => Ok(match self.primary {
                Side::Ts => self.rust,
                Side::Rust => self.ts,
            }),
            Some("ts") => Ok(self.ts),
            Some("rust") => Ok(self.rust),
            Some(other) => bail!("step `{label}` has unknown side `{other}`"),
        }
    }
}

/// Run every step of a case inside its sandbox.
pub(crate) fn run_case(
    case: &Case,
    sandbox: &Sandbox,
    sides: &Sides<'_>,
) -> Result<Vec<Observation>> {
    let vars = sandbox.vars();
    for spec in &case.files {
        sandbox.write_file(spec, &vars)?;
    }
    let normalizer = sandbox.normalizer();
    let mut observations = Vec::new();
    for (index, step) in case.steps.iter().enumerate() {
        let label =
            step.name.clone().unwrap_or_else(|| format!("{}.{}", index + 1, step_kind(step)));
        let invocation = sides.resolve(step.as_side.as_deref(), &label)?;
        let observation = if let Some(cli) = &step.cli {
            run_cli(sandbox, invocation, cli, &label, &vars, &normalizer)?
        } else if let Some(http) = &step.http {
            run_http(sandbox, http, &label, &vars, &normalizer)?
        } else if let Some(wait) = &step.wait_http {
            run_wait_http(sandbox, wait, &label, &vars, &normalizer)?
        } else if let Some(ms) = step.sleep_ms {
            thread::sleep(Duration::from_millis(ms));
            Observation::empty(&label, "sleep")
        } else if let Some(snapshot) = &step.snapshot {
            run_snapshot(sandbox, &snapshot.path, &snapshot.exclude, &label, &normalizer)?
        } else if let Some(spec) = &step.write {
            sandbox.write_file(spec, &vars)?;
            Observation::empty(&label, "write")
        } else if let Some(script) = &step.script {
            run_script(sandbox, script, &label, &vars, &normalizer)?
        } else {
            bail!("step `{label}` on the {} side does not declare an action", sandbox.side.label());
        };
        observations.push(observation);
    }
    Ok(observations)
}

impl Observation {
    fn empty(step: &str, kind: &str) -> Self {
        Self {
            step: step.to_owned(),
            kind: kind.to_owned(),
            exit: None,
            stdout: String::new(),
            stderr: String::new(),
            status: None,
            headers: Vec::new(),
            body: String::new(),
            body_is_json: false,
            files: Vec::new(),
        }
    }
}

fn step_kind(step: &Step) -> &'static str {
    if step.cli.is_some() {
        "cli"
    } else if step.http.is_some() {
        "http"
    } else if step.wait_http.is_some() {
        "wait_http"
    } else if step.sleep_ms.is_some() {
        "sleep"
    } else if step.snapshot.is_some() {
        "snapshot"
    } else if step.script.is_some() {
        "script"
    } else {
        "write"
    }
}

fn run_cli(
    sandbox: &Sandbox,
    invocation: &SideInvocation,
    cli: &CliStep,
    label: &str,
    vars: &BTreeMap<String, String>,
    normalizer: &Normalizer,
) -> Result<Observation> {
    let args: Vec<String> = cli.args().iter().map(|arg| substitute(arg, vars)).collect();
    let mut env: BTreeMap<String, String> = BTreeMap::new();
    for (key, value) in cli.env() {
        env.insert(key.clone(), substitute(value, vars));
    }
    let timeout = Duration::from_millis(cli.timeout_ms().unwrap_or(60_000));
    let output = run_process(
        &invocation.program,
        &invocation.prefix,
        &args,
        &sandbox.project,
        &sandbox.home,
        &env,
        timeout,
    )?;
    let allow_failure = matches!(cli, CliStep::Detailed(detailed) if detailed.allow_failure);
    if !allow_failure && output.exit != Some(0) {
        bail!(
            "`{} {}` exited with {:?}\nstdout:\n{}\nstderr:\n{}",
            invocation.program.display(),
            args.join(" "),
            output.exit,
            output.stdout,
            output.stderr
        );
    }
    // Canonicalize before tokenizing: replacing dynamic values first would make
    // the payload unparsable and the two sides would then disagree on key
    // order and indentation instead of on content.
    let stdout = if serde_json::from_str::<serde_json::Value>(&output.stdout).is_ok() {
        normalizer.text(&canonical_json(&output.stdout))
    } else {
        normalizer.text(&output.stdout)
    };
    Ok(Observation {
        step: label.to_owned(),
        kind: "cli".to_owned(),
        exit: output.exit,
        stdout,
        stderr: normalizer.text(&output.stderr),
        status: None,
        headers: Vec::new(),
        body: String::new(),
        body_is_json: false,
        files: Vec::new(),
    })
}

fn run_script(
    sandbox: &Sandbox,
    script: &[String],
    label: &str,
    vars: &BTreeMap<String, String>,
    normalizer: &Normalizer,
) -> Result<Observation> {
    let words: Vec<String> = script.iter().map(|arg| substitute(arg, vars)).collect();
    let (program, args) = words.split_first().context("script step needs a program")?;
    let output = run_process(
        Path::new(program),
        &[],
        args,
        &sandbox.project,
        &sandbox.home,
        &BTreeMap::new(),
        Duration::from_secs(30),
    )?;
    if output.exit != Some(0) {
        bail!(
            "script `{}` exited with {:?}\nstdout:\n{}\nstderr:\n{}",
            words.join(" "),
            output.exit,
            output.stdout,
            output.stderr
        );
    }
    Ok(Observation {
        step: label.to_owned(),
        kind: "script".to_owned(),
        exit: output.exit,
        stdout: normalizer.text(&output.stdout),
        stderr: normalizer.text(&output.stderr),
        status: None,
        headers: Vec::new(),
        body: String::new(),
        body_is_json: false,
        files: Vec::new(),
    })
}

fn run_http(
    sandbox: &Sandbox,
    spec: &HttpSpec,
    label: &str,
    vars: &BTreeMap<String, String>,
    normalizer: &Normalizer,
) -> Result<Observation> {
    let url = substitute(&spec.url, vars);
    let headers: BTreeMap<String, String> =
        spec.headers.iter().map(|(key, value)| (key.clone(), substitute(value, vars))).collect();
    let body = spec.body.as_deref().map(|value| substitute(value, vars));
    let response = match http_request(&url, &spec.method, &headers, body.as_deref()) {
        Ok(response) => response,
        Err(error) if spec.allow_connect_error => {
            let _ = sandbox;
            return Ok(Observation {
                step: label.to_owned(),
                kind: "http".to_owned(),
                exit: None,
                stdout: String::new(),
                stderr: format!("<NO_CONNECTION: {}>", connection_reason(&error)),
                status: None,
                headers: Vec::new(),
                body: String::new(),
                body_is_json: false,
                files: Vec::new(),
            });
        }
        Err(error) => return Err(error).with_context(|| format!("HTTP {} {url}", spec.method)),
    };
    let is_json = response
        .headers
        .iter()
        .any(|(name, value)| name == "content-type" && value.contains("application/json"));
    let text = if spec.include_body {
        String::from_utf8_lossy(&response.body).into_owned()
    } else {
        String::new()
    };
    // `content-length` is the byte count of the *raw* body, but the body itself
    // is compared after normalisation replaces ports, uids, durations and even
    // the package version. Its value therefore encodes incidental text lengths
    // rather than a contract, so it is never compared: the body comparison is
    // strictly stronger than the length.
    let headers: Vec<(String, String)> =
        response.headers.into_iter().filter(|(name, _)| name != "content-length").collect();
    let body_text =
        if is_json { normalizer.text(&canonical_json(&text)) } else { normalizer.text(&text) };
    let _ = sandbox;
    Ok(Observation {
        step: label.to_owned(),
        kind: "http".to_owned(),
        exit: None,
        stdout: String::new(),
        stderr: String::new(),
        status: Some(response.status),
        headers,
        body: body_text,
        body_is_json: is_json,
        files: Vec::new(),
    })
}

fn run_wait_http(
    sandbox: &Sandbox,
    spec: &crate::model::WaitHttp,
    label: &str,
    vars: &BTreeMap<String, String>,
    normalizer: &Normalizer,
) -> Result<Observation> {
    let url = substitute(&spec.url, vars);
    let deadline = Instant::now() + Duration::from_millis(spec.timeout_ms);
    loop {
        match http_request(&url, "GET", &BTreeMap::new(), None) {
            Ok(response) => {
                // A readiness probe: the body is asserted by a dedicated `http`
                // step, so one case cannot fail twice for the same contract.
                let _ = (sandbox, normalizer);
                return Ok(Observation {
                    step: label.to_owned(),
                    kind: "wait_http".to_owned(),
                    exit: None,
                    stdout: String::new(),
                    stderr: String::new(),
                    status: Some(response.status),
                    headers: Vec::new(),
                    body: String::new(),
                    body_is_json: false,
                    files: Vec::new(),
                });
            }
            Err(error) => {
                if Instant::now() >= deadline {
                    return Err(error).with_context(|| {
                        format!("`{url}` never answered within {}ms", spec.timeout_ms)
                    });
                }
                thread::sleep(Duration::from_millis(spec.interval_ms));
            }
        }
    }
}

fn run_snapshot(
    sandbox: &Sandbox,
    which: &str,
    exclude: &[String],
    label: &str,
    normalizer: &Normalizer,
) -> Result<Observation> {
    let root = match which {
        "state" => sandbox.state.clone(),
        "project" => sandbox.project.clone(),
        "home" => sandbox.home.clone(),
        "work" => sandbox.root.clone(),
        other => bail!("unknown snapshot root `{other}`"),
    };
    let mut files = Vec::new();
    collect_files(&root, &root, exclude, normalizer, &mut files)?;
    // Sort on the normalized path first and the content second: normalized paths
    // collapse identifiers (`<UID>.json`), and directory order is arbitrary, so
    // the content tiebreak is what keeps a snapshot of `registry.d` stable.
    files.sort_by(|left, right| {
        left.path.cmp(&right.path).then_with(|| left.content.cmp(&right.content))
    });
    Ok(Observation {
        step: label.to_owned(),
        kind: "snapshot".to_owned(),
        exit: None,
        stdout: String::new(),
        stderr: String::new(),
        status: None,
        headers: Vec::new(),
        body: String::new(),
        body_is_json: false,
        files,
    })
}

/// Files and directories that are either random or platform specific.
const DEFAULT_EXCLUDES: &[&str] = &["ssl", "ca", ".git", "node_modules", "daemon.log"];

fn collect_files(
    root: &Path,
    dir: &Path,
    exclude: &[String],
    normalizer: &Normalizer,
    out: &mut Vec<FileObservation>,
) -> Result<()> {
    let entries = std::fs::read_dir(dir).with_context(|| format!("read {}", dir.display()))?;
    for entry in entries {
        let entry = entry.with_context(|| format!("read entry in {}", dir.display()))?;
        let path = entry.path();
        let file_name = entry.file_name().to_string_lossy().into_owned();
        let excluded = DEFAULT_EXCLUDES
            .iter()
            .any(|pattern| file_name == *pattern || file_name.ends_with(&format!(".{pattern}")))
            || exclude.iter().any(|pattern| &file_name == pattern || file_name.ends_with(pattern));
        if excluded {
            continue;
        }
        let metadata = entry.metadata().with_context(|| format!("stat {}", path.display()))?;
        if metadata.is_dir() {
            collect_files(root, &path, exclude, normalizer, out)?;
            continue;
        }
        if !metadata.is_file() {
            continue;
        }
        let relative = path.strip_prefix(root).map_or_else(
            |_| path.to_string_lossy().into_owned(),
            |value| value.to_string_lossy().replace('\\', "/"),
        );
        // Registry files are named after the (random) uid, so the name is
        // normalized the same way the id inside the file is.
        let relative = normalizer.file(&relative);
        let bytes = std::fs::read(&path).with_context(|| format!("read {}", path.display()))?;
        let content = match String::from_utf8(bytes) {
            // JSON files are compared by structure: key order carries no meaning
            // and each writer picks its own.
            Ok(text) => {
                let canonical = if serde_json::from_str::<serde_json::Value>(&text).is_ok() {
                    canonical_json(&text)
                } else {
                    text
                };
                normalizer.file(&canonical)
            }
            Err(_) => "<BINARY>".to_owned(),
        };
        out.push(FileObservation { path: relative, content });
    }
    Ok(())
}

/// Canonicalize JSON text so key order does not dominate the comparison while
/// values, types and nesting still must match exactly.
fn canonical_json(text: &str) -> String {
    match serde_json::from_str::<serde_json::Value>(text) {
        Ok(value) => match serde_json::to_string_pretty(&sort_keys(value)) {
            Ok(rendered) => rendered,
            Err(_) => text.to_owned(),
        },
        Err(_) => text.to_owned(),
    }
}

fn sort_keys(value: serde_json::Value) -> serde_json::Value {
    match value {
        serde_json::Value::Object(map) => {
            let mut sorted = serde_json::Map::new();
            let mut keys: Vec<String> = map.keys().cloned().collect();
            keys.sort();
            for key in keys {
                if let Some(item) = map.get(&key) {
                    sorted.insert(key.clone(), sort_keys(item.clone()));
                }
            }
            serde_json::Value::Object(sorted)
        }
        serde_json::Value::Array(items) => {
            serde_json::Value::Array(items.into_iter().map(sort_keys).collect())
        }
        other => other,
    }
}

/// Outcome of one process execution.
struct ProcessOutput {
    exit: Option<i32>,
    stdout: String,
    stderr: String,
}

fn run_process(
    program: &Path,
    prefix: &[String],
    args: &[String],
    cwd: &Path,
    home: &Path,
    extra_env: &BTreeMap<String, String>,
    timeout: Duration,
) -> Result<ProcessOutput> {
    let mut command = Command::new(program);
    command.args(prefix).args(args).current_dir(cwd);
    command.env_clear();
    if let Some(path) = std::env::var_os("PATH") {
        command.env("PATH", path);
    }
    command
        .env("HOME", home)
        .env("TMPDIR", home.join("tmp"))
        .env("LANG", "C.UTF-8")
        .env("LC_ALL", "C.UTF-8")
        .env("NO_COLOR", "1")
        .env("CLICOLOR", "0")
        .env("TERM", "dumb")
        .env("CI", "1");
    std::fs::create_dir_all(home.join("tmp")).ok();
    for (key, value) in extra_env {
        command.env(key, value);
    }
    command.stdout(Stdio::piped()).stderr(Stdio::piped()).stdin(Stdio::null());
    let mut child = command.spawn().with_context(|| format!("spawn {}", program.display()))?;
    let stdout = child.stdout.take().context("capture stdout")?;
    let stderr = child.stderr.take().context("capture stderr")?;
    let (tx_out, rx_out) = mpsc::channel();
    let (tx_err, rx_err) = mpsc::channel();
    thread::spawn(move || {
        let mut buffer = Vec::new();
        let mut reader = stdout;
        let _ = reader.read_to_end(&mut buffer);
        let _ = tx_out.send(buffer);
    });
    thread::spawn(move || {
        let mut buffer = Vec::new();
        let mut reader = stderr;
        let _ = reader.read_to_end(&mut buffer);
        let _ = tx_err.send(buffer);
    });
    let deadline = Instant::now() + timeout;
    let exit = loop {
        if let Some(status) = child.try_wait().context("poll child")? {
            break status.code();
        }
        if Instant::now() >= deadline {
            let _ = child.kill();
            let _ = child.wait();
            bail!("{} timed out after {}ms", program.display(), timeout.as_millis());
        }
        thread::sleep(Duration::from_millis(20));
    };
    let out = rx_out.recv_timeout(Duration::from_secs(5)).unwrap_or_default();
    let err = rx_err.recv_timeout(Duration::from_secs(5)).unwrap_or_default();
    Ok(ProcessOutput {
        exit,
        stdout: String::from_utf8_lossy(&out).into_owned(),
        stderr: String::from_utf8_lossy(&err).into_owned(),
    })
}

/// Minimal HTTP response captured by the harness.
struct HttpResponse {
    status: u16,
    headers: Vec<(String, String)>,
    body: Vec<u8>,
}

fn http_request(
    url: &str,
    method: &str,
    headers: &BTreeMap<String, String>,
    body: Option<&str>,
) -> Result<HttpResponse> {
    let rest = url
        .strip_prefix("http://")
        .with_context(|| format!("only plain http:// URLs are supported, got `{url}`"))?;
    let (authority, path) = match rest.find('/') {
        Some(index) => (&rest[..index], &rest[index..]),
        None => (rest, "/"),
    };
    let address =
        if authority.contains(':') { authority.to_owned() } else { format!("{authority}:80") };
    let mut stream =
        TcpStream::connect(&address).with_context(|| format!("connect to {address}"))?;
    stream.set_read_timeout(Some(Duration::from_secs(10))).ok();
    stream.set_write_timeout(Some(Duration::from_secs(10))).ok();
    let has = |wanted: &str| headers.keys().any(|name| name.eq_ignore_ascii_case(wanted));
    let mut request = format!("{method} {path} HTTP/1.1\r\n");
    if !has("host") {
        let _ = write!(request, "Host: {authority}\r\n");
    }
    if !has("connection") {
        request.push_str("Connection: close\r\n");
    }
    for (name, value) in headers {
        request.push_str(name);
        request.push_str(": ");
        request.push_str(value);
        request.push_str("\r\n");
    }
    if let Some(payload) = body {
        request.push_str("Content-Length: ");
        request.push_str(&payload.len().to_string());
        request.push_str("\r\n");
    }
    request.push_str("\r\n");
    if let Some(payload) = body {
        request.push_str(payload);
    }
    stream.write_all(request.as_bytes()).context("write request")?;
    // Read exactly Content-Length bytes when the response declares it. A
    // keep-alive upstream may hold the socket open after a complete body, so
    // waiting for EOF would false-timeout on a valid response.
    let mut raw = Vec::new();
    let mut mode: Option<ReadMode> = None;
    let mut head_seen = false;
    loop {
        let mut chunk = [0u8; 8192];
        match stream.read(&mut chunk) {
            Ok(0) => break,
            Ok(count) => {
                raw.extend_from_slice(&chunk[..count]);
                if mode.is_none()
                    && let Some(head_end) = raw.windows(4).position(|window| window == b"\r\n\r\n")
                {
                    head_seen = true;
                    let head = String::from_utf8_lossy(&raw[..head_end]);
                    let declared = head.lines().find_map(|line| {
                        let (name, value) = line.split_once(':')?;
                        name.eq_ignore_ascii_case("content-length")
                            .then(|| value.trim().parse::<usize>().ok())
                            .flatten()
                    });
                    if method.eq_ignore_ascii_case("HEAD") {
                        // HEAD declares the GET length but never sends a body.
                        mode = Some(ReadMode::Length(head_end + 4));
                    } else if let Some(length) = declared {
                        mode = Some(ReadMode::Length(head_end + 4 + length));
                    } else if head.lines().any(|line| {
                        line.split_once(':').is_some_and(|(name, value)| {
                            name.eq_ignore_ascii_case("transfer-encoding")
                                && value.trim().eq_ignore_ascii_case("chunked")
                        })
                    }) {
                        mode = Some(ReadMode::Chunked);
                    }
                }
                if head_seen && method.eq_ignore_ascii_case("HEAD") {
                    break;
                }
                match mode {
                    Some(ReadMode::Length(total)) if raw.len() >= total => break,
                    Some(ReadMode::Chunked) if raw.ends_with(b"0\r\n\r\n") => break,
                    _ => {}
                }
            }
            Err(error)
                if head_seen
                    && matches!(
                        error.kind(),
                        std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut
                    ) =>
            {
                // A few lifecycle responses are close-delimited but keep the
                // socket open. Once the headers are in, keep what arrived.
                break;
            }
            Err(error) => return Err(error).context("read response"),
        }
    }
    parse_response(&raw)
}

/// Stable classification of a connection failure so both sides stay comparable.
fn connection_reason(error: &anyhow::Error) -> &'static str {
    for cause in error.chain() {
        if let Some(io) = cause.downcast_ref::<std::io::Error>() {
            return match io.kind() {
                std::io::ErrorKind::ConnectionRefused => "refused",
                std::io::ErrorKind::TimedOut | std::io::ErrorKind::WouldBlock => "timeout",
                std::io::ErrorKind::ConnectionReset | std::io::ErrorKind::BrokenPipe => "reset",
                _ => "io",
            };
        }
    }
    "unknown"
}

enum ReadMode {
    Length(usize),
    Chunked,
}

fn parse_response(raw: &[u8]) -> Result<HttpResponse> {
    let split = find_subslice(raw, b"\r\n\r\n").context("response has no header terminator")?;
    let head = String::from_utf8_lossy(&raw[..split]).into_owned();
    let mut payload = raw[split + 4..].to_vec();
    let mut lines = head.lines();
    let status_line = lines.next().context("response has no status line")?;
    let status = status_line
        .split_whitespace()
        .nth(1)
        .and_then(|value| value.parse::<u16>().ok())
        .with_context(|| format!("cannot parse status from `{status_line}`"))?;
    let mut headers = Vec::new();
    for line in lines {
        if let Some((name, value)) = line.split_once(':') {
            let name = name.trim().to_ascii_lowercase();
            if name == "date" {
                continue;
            }
            headers.push((name, value.trim().to_owned()));
        }
    }
    headers.sort();
    let chunked = headers
        .iter()
        .any(|(name, value)| name == "transfer-encoding" && value.contains("chunked"));
    if chunked {
        payload = dechunk(&payload)?;
    }
    Ok(HttpResponse { status, headers, body: payload })
}

fn dechunk(payload: &[u8]) -> Result<Vec<u8>> {
    let mut out = Vec::new();
    let mut index = 0;
    while let Some(line_end) = find_subslice(&payload[index..], b"\r\n") {
        let line = String::from_utf8_lossy(&payload[index..index + line_end]).into_owned();
        let size_text = line.split(';').next().unwrap_or("0").trim().to_owned();
        let size = usize::from_str_radix(&size_text, 16).context("chunk size")?;
        index += line_end + 2;
        if size == 0 {
            break;
        }
        let end = index.checked_add(size).context("chunk overflow")?;
        if end > payload.len() {
            bail!("truncated chunk");
        }
        out.extend_from_slice(&payload[index..end]);
        index = end + 2;
    }
    Ok(out)
}

fn find_subslice(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    haystack.windows(needle.len()).position(|window| window == needle)
}

/// Stop any process still attached to a sandbox, then remove its files.
pub(crate) fn cleanup(sandbox: &Sandbox, keep: bool) {
    if let Ok(pid) = std::fs::read_to_string(sandbox.state.join("daemon.pid"))
        && let Ok(pid) = pid.trim().parse::<i32>()
    {
        let _ = Command::new("kill").arg("-TERM").arg(pid.to_string()).status();
    }

    kill_processes_referencing(&sandbox.root);
    if !keep {
        let _ = std::fs::remove_dir_all(&sandbox.root);
    }
}

#[cfg(target_os = "linux")]
pub(crate) fn kill_processes_referencing(root: &Path) {
    let needle = root.to_string_lossy().into_owned();
    let Ok(entries) = std::fs::read_dir("/proc") else {
        return;
    };
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if name.parse::<u32>().is_err() {
            continue;
        }
        if name.parse::<u32>() == Ok(std::process::id()) {
            continue;
        }
        let cmdline = std::fs::read(entry.path().join("cmdline")).unwrap_or_default();
        let text = String::from_utf8_lossy(&cmdline).replace('\0', " ");
        let cwd = std::fs::read_link(entry.path().join("cwd"))
            .map(|path| path.to_string_lossy().into_owned())
            .unwrap_or_default();
        let environ = std::fs::read(entry.path().join("environ")).unwrap_or_default();
        let env = String::from_utf8_lossy(&environ);
        // Fixture children often run a relative script (`python3 serve.py`) from
        // a copied project dir, so neither the command line nor the cwd contains
        // the sandbox root. They do inherit the sandbox HOME.
        let inherited_home = env.contains(&format!("HOME={needle}/home\0"));
        let under_root = cwd == needle || cwd.starts_with(&format!("{needle}/"));
        if (text.contains(&needle) || under_root || inherited_home)
            && let Ok(pid) = name.parse::<i32>()
        {
            let _ = Command::new("kill").arg("-KILL").arg(pid.to_string()).status();
        }
    }
}

#[cfg(not(target_os = "linux"))]
pub(crate) fn kill_processes_referencing(_root: &Path) {}

/// Pick a free TCP port in `[low, high)`.
pub(crate) fn free_port_in(low: u16, high: u16) -> Result<u16> {
    for candidate in low..high {
        if let Ok(listener) = TcpListener::bind(("127.0.0.1", candidate)) {
            drop(listener);
            return Ok(candidate);
        }
    }
    bail!("no free port in {low}..{high}")
}
