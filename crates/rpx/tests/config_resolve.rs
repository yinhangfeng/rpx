use std::fs;
use std::path::Path;
use std::process::{Command, Output};

use serde_json::Value;
use tempfile::TempDir;

#[expect(clippy::expect_used, reason = "测试辅助函数：准备数据失败即 panic")]
fn rpx(args: &[&str], cwd: &Path) -> Output {
    Command::new(env!("CARGO_BIN_EXE_rpx")).args(args).current_dir(cwd).output().expect("rpx runs")
}

#[expect(clippy::expect_used, reason = "测试辅助函数：解析失败即 panic")]
fn stdout_json(output: &Output) -> Value {
    assert!(output.status.success(), "rpx failed: {}", String::from_utf8_lossy(&output.stderr));
    serde_json::from_slice(&output.stdout).expect("stdout is JSON")
}

#[expect(clippy::expect_used, reason = "测试辅助函数：准备数据失败即 panic")]
fn write(path: &Path, text: &str) {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).expect("mkdirs");
    }
    fs::write(path, text).expect("write file");
}

#[test]
fn resolves_yaml_config_with_discovery_and_json_envelope() {
    let root = TempDir::new().expect("tempdir");
    fs::create_dir_all(root.path().join("apps/api")).expect("mkdir");
    fs::create_dir_all(root.path().join("apps/web")).expect("mkdir");
    write(
        &root.path().join("rpx.config.yaml"),
        r"
sites:
  - ref: api
    dir: ./apps/api
    command: pnpm dev --filter api
  - ref: web
    dir: ./apps/web
    command: [pnpm, dev, --filter, web]
    to: Web.LocalHost.
    dependsOn:
      - ref:api
",
    );
    let state = root.path().join("state");
    let output =
        rpx(&["config:resolve", "--json", "--rpx-dir", state.to_str().expect("path")], root.path());
    let report = stdout_json(&output);
    let canonical_root = root.path().canonicalize().expect("canonical root");
    assert_eq!(report["schemaVersion"], 1);
    assert_eq!(
        report["configPath"],
        canonical_root.join("rpx.config.yaml").to_str().expect("path")
    );
    let sites = report["sites"].as_array().expect("sites array");
    assert_eq!(sites.len(), 2);
    assert_eq!(sites[0]["index"], 0);
    assert_eq!(sites[0]["ref"], "api");
    assert_eq!(sites[0]["id"], Value::Null);
    assert_eq!(sites[0]["to"], Value::Null);
    assert_eq!(sites[0]["cwd"], canonical_root.join("apps/api").to_str().expect("path"));
    assert_eq!(sites[0]["cwdKey"], Value::Null);
    assert_eq!(sites[0]["persistence"], "ephemeral");
    assert_eq!(sites[0]["dependsOn"], serde_json::json!([]));
    assert_eq!(sites[0]["uid"], Value::Null);
    assert_eq!(sites[0]["registered"], false);

    assert_eq!(sites[1]["ref"], "web");
    assert_eq!(sites[1]["to"], "web.localhost");
    assert_eq!(sites[1]["persistence"], "persistent");
    assert_eq!(sites[1]["dependsOn"], serde_json::json!(["ref:api"]));
}

#[test]
fn selects_requested_refs_with_their_config_dependencies() {
    let root = TempDir::new().expect("tempdir");
    write(
        &root.path().join("rpx.config.yaml"),
        r#"
sites:
  - ref: db
    cwd: ./db
    command: "true"
  - ref: api
    cwd: ./api
    command: "true"
    dependsOn: ["ref:db"]
  - ref: web
    cwd: ./web
    command: "true"
    dependsOn: ["ref:api"]
  - ref: other
    cwd: ./other
    command: "true"
"#,
    );
    let output = rpx(&["config:resolve", "--json", "--ref", "web"], root.path());
    let report = stdout_json(&output);
    let refs: Vec<&str> = report["sites"]
        .as_array()
        .expect("sites")
        .iter()
        .map(|site| site["ref"].as_str().expect("ref"))
        .collect();
    assert_eq!(refs, ["db", "api", "web"]);

    let missing = rpx(&["config:resolve", "--ref", "nope"], root.path());
    assert!(!missing.status.success());
    let stderr = String::from_utf8_lossy(&missing.stderr);
    assert!(stderr.contains("unknown config ref \"nope\""), "{stderr}");
    assert!(stderr.contains("available: db, api, web, other"), "{stderr}");
}

#[test]
fn resolves_against_registry_records() {
    let root = TempDir::new().expect("tempdir");
    write(
        &root.path().join("rpx.config.yaml"),
        r#"
sites:
  - id: web-id
    cwd: ./apps/web
    command: "true"
  - to: web.test
    cwd: ./apps/other
    command: "true"
"#,
    );
    let registry = root.path().join("registry.d");
    let uid_a = "a".repeat(32);
    let uid_b = "b".repeat(32);
    // Only records that pass the baseline validator are read: managed records
    // need a command and cwd, and every record needs kind/persistence/
    // createdAt/generation.
    write(
        &registry.join(format!("{uid_a}.json")),
        &serde_json::json!({
            "uid": uid_a,
            "kind": "managed",
            "persistence": "persistent",
            "id": "web-id",
            "cwd": "/elsewhere",
            "command": ["true"],
            "generation": 1,
            "createdAt": "2026-01-01T00:00:00.000Z"
        })
        .to_string(),
    );
    write(
        &registry.join(format!("{uid_b}.json")),
        &serde_json::json!({
            "uid": uid_b,
            "kind": "static",
            "persistence": "persistent",
            "from": "127.0.0.1:4000",
            "to": "web.test",
            "generation": 1,
            "createdAt": "2026-01-01T00:00:00.000Z"
        })
        .to_string(),
    );
    // Mismatched filename/payload uid is ignored.
    write(
        &registry.join(format!("{}.json", "c".repeat(32))),
        &serde_json::json!({
            "uid": "d".repeat(32),
            "kind": "static",
            "persistence": "persistent",
            "from": "127.0.0.1:4000",
            "to": "web.test",
            "generation": 1,
            "createdAt": "2026-01-01T00:00:00.000Z"
        })
        .to_string(),
    );
    let output = rpx(
        &["config:resolve", "--json", "--registry-dir", registry.to_str().expect("path")],
        root.path(),
    );
    let report = stdout_json(&output);
    let sites = report["sites"].as_array().expect("sites");
    assert_eq!(sites[0]["uid"], uid_a);
    assert_eq!(sites[0]["registered"], true);
    assert_eq!(sites[1]["uid"], uid_b);
    assert_eq!(sites[1]["registered"], true);
}

#[test]
fn yaml_and_ts_conflict_requires_explicit_path() {
    let root = TempDir::new().expect("tempdir");
    write(&root.path().join("rpx.config.yaml"), "sites: []\n");
    write(&root.path().join("rpx.config.ts"), "export default { sites: [] }\n");
    let output = rpx(&["config:resolve"], root.path());
    assert!(!output.status.success());
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(stderr.contains("both rpx.config.yaml and rpx.config.ts exist"), "{stderr}");

    let explicit = rpx(&["config:resolve", "--json", "rpx.config.yaml"], root.path());
    let report = stdout_json(&explicit);
    assert_eq!(report["schemaVersion"], 1);
}

#[test]
fn ts_config_uses_system_node_and_define_config_shim() {
    let node_available = Command::new("node").arg("--version").output().is_ok();
    if !node_available {
        return;
    }
    let root = TempDir::new().expect("tempdir");
    fs::create_dir_all(root.path().join("apps/web")).expect("mkdir");
    write(
        &root.path().join("sites.ts"),
        r"
export const sites = [
  { ref: 'ts-web', id: 'ts-web', dir: './apps/web', command: 'pnpm dev', dependsOn: ['ref:api'] },
  { ref: 'api', dir: './apps/api', command: ['pnpm', 'dev'] },
]
",
    );
    write(
        &root.path().join("rpx.config.ts"),
        r"
import { defineConfig } from '@vuact/rpx'
import { sites } from './sites'
export default defineConfig({ sites })
",
    );
    let output =
        rpx(&["config:resolve", "--json", "rpx.config.ts", "--ref", "ts-web"], root.path());
    let report = stdout_json(&output);
    assert_eq!(report["configPath"], root.path().join("rpx.config.ts").to_str().expect("path"));
    let sites = report["sites"].as_array().expect("sites");
    assert_eq!(sites.len(), 2);
    assert_eq!(sites[0]["id"], "ts-web");
    assert_eq!(sites[0]["cwd"], root.path().join("apps/web").to_str().expect("path"));
    assert_eq!(sites[1]["ref"], "api");
}

#[test]
fn ts_config_rejects_non_serializable_values() {
    let node_available = Command::new("node").arg("--version").output().is_ok();
    if !node_available {
        return;
    }
    let root = TempDir::new().expect("tempdir");
    write(&root.path().join("rpx.config.ts"), "export default { sites: [], extra: () => 1 }\n");
    let output = rpx(&["config:resolve", "rpx.config.ts"], root.path());
    assert!(!output.status.success());
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(stderr.contains("not JSON-serializable"), "{stderr}");
}

#[test]
fn reports_missing_config_and_invalid_structure() {
    let root = TempDir::new().expect("tempdir");
    let missing = rpx(&["config:resolve"], root.path());
    assert!(!missing.status.success());
    let stderr = String::from_utf8_lossy(&missing.stderr);
    assert!(stderr.contains("no rpx config found"), "{stderr}");

    write(&root.path().join("rpx.config.yaml"), "onDemand: {}\n");
    let invalid = rpx(&["config:resolve"], root.path());
    assert!(!invalid.status.success());
    let stderr = String::from_utf8_lossy(&invalid.stderr);
    assert!(stderr.contains("removed onDemand"), "{stderr}");
}

#[test]
fn plain_output_is_human_readable() {
    let root = TempDir::new().expect("tempdir");
    write(
        &root.path().join("rpx.config.yaml"),
        "sites:\n  - ref: api\n    cwd: ./api\n    command: 'true'\n",
    );
    let output = rpx(&["config:resolve"], root.path());
    assert!(output.status.success());
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(stdout.starts_with("api  "), "{stdout}");
    assert!(stdout.contains("ephemeral  not registered"), "{stdout}");
}
