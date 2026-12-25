//! Differential parity harness: TypeScript baseline vs Rust implementation.
//!
//! Every case runs twice in an isolated sandbox — once with the pinned
//! TypeScript baseline, once with the Rust binary — and the normalized
//! observations are compared. Golden files are always produced from the
//! baseline (`--update`), never from the Rust side.

// The harness is a dev tool: long orchestration functions and option structs
// are clearer than splitting them into artificial fragments.
#![allow(clippy::too_many_lines, clippy::struct_excessive_bools)]

mod diff;
mod lock;
mod map;
mod model;
mod normalize;
mod runner;

use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};

use anyhow::{Context, Result, bail};
use serde::Serialize;
use serde_json::{Value, json};

use crate::lock::BaselineLock;
use crate::model::{Case, CaseFile};
use crate::runner::{Sandbox, Side, SideInvocation};

fn main() {
    if let Err(error) = run() {
        eprintln!("parity: {error:#}");
        std::process::exit(1);
    }
}

/// Parsed command line.
struct Options {
    root: PathBuf,
    baseline: PathBuf,
    filters: Vec<String>,
    list: bool,
    update: bool,
    golden: bool,
    self_check: bool,
    verify_lock_only: bool,
    check_map_only: bool,
    write_lock: bool,
    report_only: bool,
    keep_work: bool,
    report: PathBuf,
    /// Upstream commit to pin in the lock (`--lock-commit`), kept across
    /// regenerations when not given explicitly.
    lock_commit: Option<String>,
    /// Upstream tag to pin in the lock (`--lock-tag`).
    lock_tag: Option<String>,
}

fn run() -> Result<()> {
    let options = parse_args()?;
    // Fixture children outlive a failed run inside their process group; a
    // later run that reuses the same work tree must not inherit their ports.
    runner::kill_processes_referencing(&options.root.join("target/parity/work"));
    let lock_path = options.root.join("tests/parity/baseline.lock.json");
    if options.write_lock {
        return write_lock(&options, &lock_path);
    }
    let lock = BaselineLock::load(&lock_path)?;
    let summary = validate_map(&options)?;
    if options.check_map_only {
        println!(
            "ts-test-map: {} files ({}), baseline {} v{}",
            summary.total,
            format_counts(&summary.counts),
            lock.package,
            lock.version
        );
        return Ok(());
    }
    lock.verify(&options.baseline)?;
    let provenance = match (&lock.tag, &lock.commit) {
        (Some(tag), Some(commit)) => format!(", {tag} @ {}", &commit[..commit.len().min(7)]),
        (Some(tag), None) => format!(", {tag}"),
        (None, Some(commit)) => format!(", commit {}", &commit[..commit.len().min(7)]),
        (None, None) => String::new(),
    };
    println!(
        "baseline ok: {} v{} ({} pinned files{provenance}) at {}",
        lock.package,
        lock.version,
        lock.files.len(),
        options.baseline.display()
    );
    if options.verify_lock_only {
        return Ok(());
    }
    let cases = load_cases(&options.root)?;
    let selected: Vec<&Case> = cases
        .iter()
        .filter(|case| {
            options.filters.is_empty()
                || options.filters.iter().any(|filter| case.id.contains(filter))
        })
        .collect();
    if selected.is_empty() {
        bail!("no case matched filters {:?}", options.filters);
    }
    if options.list {
        for case in &selected {
            println!("{:<44} {:<12} {}", case.id, case.matrix, case.title);
            if let Some(description) = &case.description {
                println!("    {description}");
            }
            if !case.ts_evidence.is_empty() {
                println!("    evidence: {}", case.ts_evidence.join(", "));
            }
        }
        return Ok(());
    }
    let ts = SideInvocation {
        program: which("bun").context("bun is required to run the TypeScript baseline")?,
        prefix: vec![
            options.baseline.join("packages/rpx/bin/cli.ts").to_string_lossy().into_owned(),
        ],
    };
    let rust = SideInvocation { program: rust_binary(&options.root)?, prefix: Vec::new() };

    if options.self_check {
        return self_check(&options, &selected, &ts, &rust);
    }
    if options.update {
        for case in &selected {
            let golden = run_side_case(&options, case, &ts, &rust, Side::Ts)?;
            write_golden(&options.root, case, &golden)?;
            println!("updated golden: {}", case.id);
        }
        return Ok(());
    }

    let mut results = Vec::new();
    for case in &selected {
        results.push(run_differential(&options, case, &ts, &rust)?);
    }
    report(&options, &results, &summary)
}

fn validate_map(options: &Options) -> Result<map::Summary> {
    let map_path = options.root.join("tests/parity/ts-test-map.toml");
    let parsed = map::TestMap::load(&map_path)?;
    parsed.validate(&options.baseline.join("packages/rpx/test"))
}

fn format_counts(counts: &BTreeMap<String, usize>) -> String {
    counts.iter().map(|(key, value)| format!("{key}={value}")).collect::<Vec<_>>().join(", ")
}

fn parse_args() -> Result<Options> {
    let root = match std::env::var("RPX_PARITY_ROOT") {
        Ok(value) => PathBuf::from(value),
        Err(_) => Path::new(env!("CARGO_MANIFEST_DIR"))
            .parent()
            .and_then(Path::parent)
            .context("resolve repository root from CARGO_MANIFEST_DIR")?
            .to_path_buf(),
    };
    let mut options = Options {
        baseline: PathBuf::new(),
        root: root.clone(),
        filters: Vec::new(),
        list: false,
        update: false,
        golden: false,
        self_check: false,
        verify_lock_only: false,
        check_map_only: false,
        write_lock: false,
        report_only: false,
        keep_work: false,
        report: root.join("target/parity/report.json"),
        lock_commit: None,
        lock_tag: None,
    };
    let mut baseline_arg: Option<PathBuf> = None;
    let mut args = std::env::args().skip(1);
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--filter" => options.filters.push(args.next().context("--filter needs a value")?),
            "--baseline" => {
                baseline_arg =
                    Some(PathBuf::from(args.next().context("--baseline needs a value")?));
            }
            "--cases" => {
                let _ = args.next();
                bail!("--cases is not supported yet; cases live in tests/parity/cases/");
            }
            "--report" => {
                options.report = PathBuf::from(args.next().context("--report needs a value")?);
            }
            "--list" => options.list = true,
            "--update" => options.update = true,
            "--golden" => options.golden = true,
            "--self-check" => options.self_check = true,
            "--verify-lock" => options.verify_lock_only = true,
            "--check-map" => options.check_map_only = true,
            "--write-lock" => options.write_lock = true,
            "--report-only" => options.report_only = true,
            "--keep-work" => options.keep_work = true,
            "--lock-commit" => {
                options.lock_commit = Some(args.next().context("--lock-commit needs a value")?);
            }
            "--lock-tag" => {
                options.lock_tag = Some(args.next().context("--lock-tag needs a value")?);
            }
            "--help" | "-h" => {
                print_help();
                std::process::exit(0);
            }
            other => bail!("unknown argument `{other}` (try --help)"),
        }
    }
    if options.write_lock && !options.filters.is_empty() {
        bail!("--write-lock does not take --filter");
    }
    if (options.lock_commit.is_some() || options.lock_tag.is_some()) && !options.write_lock {
        bail!("--lock-commit/--lock-tag only apply to --write-lock");
    }
    if options.update && options.golden {
        bail!("--update writes goldens from the baseline; --golden reads them. Pick one.");
    }
    options.baseline = match baseline_arg {
        Some(path) => path,
        None => match std::env::var("RPX_TS_BASELINE") {
            Ok(value) => PathBuf::from(value),
            Err(_) => root.join("../rpx-main-baseline"),
        },
    };
    Ok(options)
}

fn print_help() {
    println!(
        "parity [options]\n\n  \
         --filter <text>   only run cases whose id contains <text> (repeatable)\n  \
         --list            list selected cases\n  \
         --update          regenerate goldens from the TypeScript baseline\n  \
         --golden          compare Rust against the stored goldens (no bun needed)\n  \
         --self-check      prove the comparator detects deliberate mutations\n  \
         --check-map       validate tests/parity/ts-test-map.toml only\n  \
         --verify-lock     validate tests/parity/baseline.lock.json only\n  \
         --baseline <dir>  baseline checkout (default ../rpx-main-baseline, or RPX_TS_BASELINE)\n  \
         --report <path>   JSON report path (default target/parity/report.json)\n  \
         --report-only     write the report but exit 0 even when cases differ\n  \
         --keep-work       keep sandboxes under target/parity/work\n  \
         --lock-commit <sha>  upstream commit to pin with --write-lock\n  \
         --lock-tag <tag>     upstream tag to pin with --write-lock"
    );
}

fn which(program: &str) -> Option<PathBuf> {
    let path = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&path) {
        let candidate = dir.join(program);
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    None
}

fn rust_binary(root: &Path) -> Result<PathBuf> {
    if let Some(explicit) = std::env::var_os("RPX_BIN") {
        return Ok(PathBuf::from(explicit));
    }
    let candidate = root.join("target/debug/rpx");
    if candidate.is_file() {
        return Ok(candidate);
    }
    println!("building target/debug/rpx");
    let status = std::process::Command::new("cargo")
        .current_dir(root)
        .args(["build", "-p", "rpx-cli", "--bin", "rpx"])
        .status()
        .context("run cargo build")?;
    if !status.success() {
        bail!("cargo build -p rpx-cli --bin rpx failed");
    }
    if !candidate.is_file() {
        bail!("expected {} after build", candidate.display());
    }
    Ok(candidate)
}

fn load_cases(root: &Path) -> Result<Vec<Case>> {
    let dir = root.join("tests/parity/cases");
    let entries = std::fs::read_dir(&dir).with_context(|| format!("read {}", dir.display()))?;
    let mut cases = Vec::new();
    let mut paths: Vec<PathBuf> = Vec::new();
    for entry in entries {
        let path = entry.context("read case dir entry")?.path();
        if path.extension().and_then(std::ffi::OsStr::to_str) == Some("toml") {
            paths.push(path);
        }
    }
    paths.sort();
    for path in paths {
        let text =
            std::fs::read_to_string(&path).with_context(|| format!("read {}", path.display()))?;
        let file: CaseFile =
            toml::from_str(&text).with_context(|| format!("parse {}", path.display()))?;
        cases.extend(file.cases);
    }
    let mut ids = BTreeSet::new();
    for case in &cases {
        if !ids.insert(case.id.clone()) {
            bail!("duplicate case id `{}`", case.id);
        }
    }
    Ok(cases)
}

/// Observations captured from one side.
type Observations = Vec<runner::Observation>;

/// Run one case once, with `side` as the implementation that owns the run.
fn run_side_case(
    options: &Options,
    case: &Case,
    ts: &SideInvocation,
    rust: &SideInvocation,
    side: Side,
) -> Result<Observations> {
    let ports = allocate_ports(case)?;
    let alloc_range = (runner::free_port_in(33_000, 38_000)?, 0);
    let alloc_range = (alloc_range.0, alloc_range.0 + 150);
    let work = options.root.join("target/parity/work").join(&case.id);
    if work.exists() {
        // A failed earlier run can leave a fixture child behind in the same
        // recycled work path; kill it before its port is handed out again.
        runner::kill_processes_referencing(&work);
        let _ = std::fs::remove_dir_all(&work);
    }
    // Shared-state cases give one sandbox to both implementations so a step can
    // hand a record written by one side to the other; isolated cases keep the
    // per-side layout.
    let label = if case.is_shared_state() { "shared" } else { side.label() };
    let sandbox = Sandbox::create(&work, side, label, ports, alloc_range)?;
    let sides = runner::Sides { ts, rust, primary: side };
    let outcome = runner::run_case(case, &sandbox, &sides);
    let observations = match outcome {
        Ok(value) => value,
        Err(error) => {
            runner::cleanup(&sandbox, true);
            return Err(error)
                .with_context(|| format!("case `{}` on the {} side", case.id, side.label()));
        }
    };
    runner::cleanup(&sandbox, options.keep_work);
    Ok(observations)
}

fn allocate_ports(case: &Case) -> Result<BTreeMap<String, u16>> {
    let mut ports = BTreeMap::new();
    let mut cursor = 20_000_u16;
    for decl in &case.ports {
        let port = runner::free_port_in(cursor, 25_000)?;
        cursor = port.saturating_add(1);
        ports.insert(decl.name.clone(), port);
    }
    Ok(ports)
}

#[derive(Serialize)]
struct Golden {
    case: String,
    matrix: String,
    generated_from: String,
    observations: Observations,
}

fn golden_path(root: &Path, case: &Case) -> PathBuf {
    root.join("tests/parity/golden").join(format!("{}.json", case.id))
}

fn write_golden(root: &Path, case: &Case, observations: &[runner::Observation]) -> Result<()> {
    let golden = Golden {
        case: case.id.clone(),
        matrix: case.matrix.clone(),
        generated_from: "typescript-baseline".to_owned(),
        observations: observations.to_vec(),
    };
    let path = golden_path(root, case);
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).with_context(|| format!("create {}", parent.display()))?;
    }
    let mut text = serde_json::to_string_pretty(&golden).context("serialize golden")?;
    text.push('\n');
    std::fs::write(&path, text).with_context(|| format!("write {}", path.display()))
}

fn read_golden(root: &Path, case: &Case) -> Result<Observations> {
    let path = golden_path(root, case);
    let text = std::fs::read_to_string(&path).with_context(|| {
        format!(
            "read {}; run `just parity-update` to generate goldens from the baseline",
            path.display()
        )
    })?;
    let value: Value =
        serde_json::from_str(&text).with_context(|| format!("parse {}", path.display()))?;
    let observations = value
        .get("observations")
        .cloned()
        .with_context(|| format!("{} has no observations array", path.display()))?;
    serde_json::from_value(observations).with_context(|| format!("decode {}", path.display()))
}

#[derive(Serialize)]
struct CaseResult {
    id: String,
    matrix: String,
    title: String,
    status: &'static str,
    detail: Vec<String>,
}

fn run_differential(
    options: &Options,
    case: &Case,
    ts: &SideInvocation,
    rust: &SideInvocation,
) -> Result<CaseResult> {
    let baseline: Value = if options.golden {
        serde_json::to_value(read_golden(&options.root, case)?).context("encode golden")?
    } else {
        let observed = run_side_case(options, case, ts, rust, Side::Ts)?;
        serde_json::to_value(observed).context("encode baseline")?
    };
    let candidate_observed = run_side_case(options, case, ts, rust, Side::Rust)?;
    let candidate = serde_json::to_value(&candidate_observed).context("encode candidate")?;
    let differences = diff::diff(&baseline, &candidate);
    let status = if differences.is_empty() {
        "pass"
    } else if case.divergence.is_some() {
        "diverged"
    } else {
        "fail"
    };
    if differences.is_empty() {
        println!("PASS {} [{}]", case.id, case.matrix);
    } else {
        write_failure(&options.root, case, &baseline, &candidate, &differences)?;
        match &case.divergence {
            Some(id) => println!("DIVERGES {} [{}] ({id})", case.id, case.matrix),
            None => println!("FAIL {} [{}]", case.id, case.matrix),
        }
        for line in differences.iter().take(12) {
            println!("  {line}");
        }
        if differences.len() > 12 {
            println!("  … {} more difference(s)", differences.len() - 12);
        }
    }
    Ok(CaseResult {
        id: case.id.clone(),
        matrix: case.matrix.clone(),
        title: case.title.clone(),
        status,
        detail: differences,
    })
}

fn write_failure(
    root: &Path,
    case: &Case,
    baseline: &Value,
    candidate: &Value,
    differences: &[String],
) -> Result<()> {
    let dir = root.join("target/parity/failures").join(&case.id);
    std::fs::create_dir_all(&dir).with_context(|| format!("create {}", dir.display()))?;
    std::fs::write(dir.join("baseline.json"), serde_json::to_string_pretty(baseline)?)
        .context("write baseline snapshot")?;
    std::fs::write(dir.join("candidate.json"), serde_json::to_string_pretty(candidate)?)
        .context("write candidate snapshot")?;
    std::fs::write(dir.join("diff.txt"), differences.join("\n")).context("write diff")?;
    Ok(())
}

fn report(options: &Options, results: &[CaseResult], map_summary: &map::Summary) -> Result<()> {
    let mut by_matrix: BTreeMap<String, (usize, usize)> = BTreeMap::new();
    for result in results {
        let entry = by_matrix.entry(result.matrix.clone()).or_insert((0, 0));
        if result.status == "pass" {
            entry.0 += 1;
        } else if result.status == "fail" {
            entry.1 += 1;
        }
    }
    let passed = results.iter().filter(|result| result.status == "pass").count();
    let diverged = results.iter().filter(|result| result.status == "diverged").count();
    println!("\nmatrix      pass fail");
    for (matrix, (pass, fail)) in &by_matrix {
        println!("{matrix:<11} {pass:>4} {fail:>4}");
    }
    println!(
        "\ncases: {}/{} passed{} · ts-test-map: {} files ({})",
        passed,
        results.len(),
        if diverged == 0 { String::new() } else { format!(" ({diverged} known divergence)") },
        map_summary.total,
        format_counts(&map_summary.counts)
    );
    let payload = json!({
        "baseline": options.baseline.to_string_lossy(),
        "cases": results,
        "matrices": by_matrix.iter().map(|(matrix, (pass, fail))| {
            (matrix.clone(), json!({"pass": pass, "fail": fail}))
        }).collect::<BTreeMap<_, _>>(),
        "ts_test_map": {
            "total": map_summary.total,
            "counts": map_summary.counts,
        },
    });
    if let Some(parent) = options.report.parent() {
        std::fs::create_dir_all(parent).with_context(|| format!("create {}", parent.display()))?;
    }
    std::fs::write(&options.report, serde_json::to_string_pretty(&payload)?)
        .with_context(|| format!("write {}", options.report.display()))?;
    let failing = results.iter().filter(|result| result.status == "fail").count();
    if failing > 0 && !options.report_only {
        bail!("{failing} of {} cases differ from the baseline", results.len());
    }
    Ok(())
}

/// Prove the comparison pipeline is not vacuously green.
fn self_check(
    options: &Options,
    selected: &[&Case],
    ts: &SideInvocation,
    rust: &SideInvocation,
) -> Result<()> {
    let mut checked = 0_usize;
    let flagged: Vec<&&Case> = selected.iter().filter(|case| case.self_check).collect();
    let pool: Vec<&&Case> = if flagged.is_empty() { selected.iter().collect() } else { flagged };
    for case in pool {
        let observed = run_side_case(options, case, ts, rust, Side::Ts)
            .with_context(|| format!("self-check needs a runnable baseline for `{}`", case.id))?;
        let baseline = serde_json::to_value(&observed).context("encode baseline")?;
        for mutation in ["exit", "stdout", "drop_observation"] {
            let mutated = mutate(&baseline, mutation);
            let differences = diff::diff(&baseline, &mutated);
            if differences.is_empty() {
                bail!(
                    "comparator did not notice the `{mutation}` mutation in case `{}` — the harness would be always green",
                    case.id
                );
            }
            println!("self-check ok: {} · {mutation}", case.id);
        }
        checked += 1;
        if checked >= 3 {
            break;
        }
    }
    if checked == 0 {
        bail!("no cases selected for self-check");
    }
    Ok(())
}

fn mutate(value: &Value, mutation: &str) -> Value {
    let mut clone = value.clone();
    let Some(observations) = clone.as_array_mut() else {
        return clone;
    };
    match mutation {
        "exit" => {
            if let Some(first) = observations.first_mut().and_then(Value::as_object_mut) {
                first.insert("exit".to_owned(), json!(99));
            }
        }
        "stdout" => {
            if let Some(first) = observations.first_mut().and_then(Value::as_object_mut) {
                let previous = first.get("stdout").and_then(Value::as_str).unwrap_or("").to_owned();
                first.insert("stdout".to_owned(), json!(format!("{previous}MUTATED")));
            }
        }
        "drop_observation" => {
            observations.pop();
        }
        _ => {}
    }
    clone
}
/// Regenerate `tests/parity/baseline.lock.json` from a baseline checkout.
fn write_lock(options: &Options, lock_path: &Path) -> Result<()> {
    let baseline = &options.baseline;
    let package_json = baseline.join("packages/rpx/package.json");
    let text = std::fs::read_to_string(&package_json)
        .with_context(|| format!("read {}", package_json.display()))?;
    let parsed: Value =
        serde_json::from_str(&text).with_context(|| format!("parse {}", package_json.display()))?;
    let package = parsed
        .get("name")
        .and_then(Value::as_str)
        .context("baseline package.json has no name")?
        .to_owned();
    let version = parsed
        .get("version")
        .and_then(Value::as_str)
        .context("baseline package.json has no version")?
        .to_owned();
    let mut files = BTreeMap::new();
    for path in lock::pinned_files(baseline)? {
        let relative = path
            .strip_prefix(baseline)
            .with_context(|| format!("{} is outside the baseline", path.display()))?
            .to_string_lossy()
            .replace('\\', "/");
        let bytes = std::fs::read(&path).with_context(|| format!("read {}", path.display()))?;
        files.insert(relative, lock::hex_sha256(&bytes));
    }
    // Keep whatever the previous lock already pinned unless the caller names a
    // new value, so regenerating hashes never silently drops provenance.
    let previous = BaselineLock::load(lock_path).ok();
    let commit = options
        .lock_commit
        .clone()
        .or_else(|| git_rev(baseline))
        .or_else(|| previous.as_ref().and_then(|lock| lock.commit.clone()));
    let tag =
        options.lock_tag.clone().or_else(|| previous.as_ref().and_then(|lock| lock.tag.clone()));
    let lock = BaselineLock {
        package,
        version,
        commit,
        tag,
        captured_at: "2026-12-23".to_owned(),
        baseline_dir: "../rpx-main-baseline".to_owned(),
        files,
    };
    let mut rendered = serde_json::to_string_pretty(&lock).context("serialize lock")?;
    rendered.push('\n');
    std::fs::write(lock_path, rendered)
        .with_context(|| format!("write {}", lock_path.display()))?;
    println!(
        "wrote {} ({} pinned files, {} v{})",
        lock_path.display(),
        lock.files.len(),
        lock.package,
        lock.version
    );
    Ok(())
}

/// Read the baseline commit when the checkout is a git repository.
fn git_rev(baseline: &Path) -> Option<String> {
    let output = std::process::Command::new("git")
        .arg("-C")
        .arg(baseline)
        .args(["rev-parse", "HEAD"])
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&output.stdout).trim().to_owned();
    if text.is_empty() { None } else { Some(text) }
}
