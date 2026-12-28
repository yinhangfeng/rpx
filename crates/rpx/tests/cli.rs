#![allow(
    clippy::expect_used,
    clippy::unwrap_used,
    clippy::too_many_lines,
    clippy::too_many_arguments,
    clippy::needless_pass_by_value,
    clippy::similar_names,
    clippy::used_underscore_binding,
    clippy::uninlined_format_args,
    clippy::assert_is_empty,
    clippy::manual_assert_eq,
    clippy::bool_comparison,
    clippy::needless_raw_string_hashes,
    clippy::while_let_loop
)]
mod common;

use common::{TempEnv, free_port};
use serde_json::Value;

#[test]
fn version_and_skill_commands() {
    let env = TempEnv::new();
    let version = env.run_ok(&["version"]);
    assert_eq!(String::from_utf8_lossy(&version.stdout).trim(), env!("CARGO_PKG_VERSION"));
    let skill = env.run_ok(&["skill"]);
    let text = String::from_utf8_lossy(&skill.stdout);
    assert!(text.contains("rpx.config.yaml"));
    assert!(text.contains("# rpx"));
}

#[test]
fn config_resolve_discovers_yaml_and_emits_report_with_registered_match() {
    let env = TempEnv::new();
    let app = env.root().join("app");
    std::fs::create_dir(&app).expect("app");
    std::fs::write(
        env.root().join("rpx.config.yaml"),
        "sites:\n  - ref: web\n    cwd: ./app\n    command: node server.js\n    to: web.test\n  - cwd: ./app\n    command: echo free\n",
    )
    .expect("config");
    let env_uid = "a".repeat(32);
    std::fs::create_dir_all(env.registry_dir()).expect("registry dir");
    std::fs::write(
        env.registry_dir().join(format!("{env_uid}.json")),
        serde_json::json!({
            "uid": env_uid,
            "kind": "static",
            "persistence": "persistent",
            "from": "127.0.0.1:4000",
            "to": "web.test",
            "generation": 1,
            "createdAt": "2026-01-01T00:00:00.000Z"
        })
        .to_string(),
    )
    .expect("registry");
    let report = env.run_json(&["config:resolve", "--json"]);
    assert_eq!(report["schemaVersion"], 1);
    assert_eq!(report["sites"].as_array().expect("sites").len(), 2);
    assert_eq!(report["sites"][0]["ref"], "web");
    assert_eq!(report["sites"][0]["uid"], env_uid);
    assert_eq!(report["sites"][0]["persistence"], "persistent");
    assert_eq!(report["sites"][0]["registered"], true);
    assert_eq!(report["sites"][1]["persistence"], "ephemeral");
    assert!(report["sites"][1].get("uid").is_none() || report["sites"][1]["uid"].is_null());
    let plain = env.run_ok(&["config:resolve"]);
    let text = String::from_utf8_lossy(&plain.stdout);
    assert!(text.contains("web"));
    assert!(text.contains("registered aaaaaaaa"));
    let selected = env.run_json(&["config:resolve", "--ref", "web", "--json"]);
    assert_eq!(selected["sites"].as_array().expect("sites").len(), 1);
    let error = env.run_fail(&["config:resolve", "--ref", "missing"]);
    assert!(error.contains("unknown config ref"));
}

#[test]
fn config_resolve_reports_invalid_ambiguous_and_missing_configs() {
    let env = TempEnv::new();
    let error = env.run_fail(&["config:resolve"]);
    assert!(error.contains("no rpx config found"));
    std::fs::write(env.root().join("rpx.config.yaml"), "sites: []\n").expect("yaml");
    std::fs::write(env.root().join("rpx.config.ts"), "export default { sites: [] }\n").expect("ts");
    let error = env.run_fail(&["config:resolve"]);
    assert!(error.contains("both rpx.config.yaml and rpx.config.ts exist"));
    let custom = env.root().join("custom.yaml");
    std::fs::write(&custom, "sites:\n  - cwd: ./app\n    command: \"true\"\n").expect("custom");
    std::fs::create_dir(env.root().join("app")).expect("app");
    let report = env.run_json(&["config:resolve", "custom.yaml", "--json"]);
    assert_eq!(report["sites"].as_array().expect("sites").len(), 1);
    let error = env.run_fail(&["config:resolve", "nope.yaml"]);
    assert!(error.contains("config file not found"));
    std::fs::write(&custom, "sites: [\n").expect("bad");
    let error = env.run_fail(&["config:resolve", "custom.yaml"]);
    assert!(error.contains("failed to parse YAML"));
}

#[test]
fn management_verbs_on_an_empty_registry_report_the_baseline_type_error() {
    let env = TempEnv::new();
    for verb in ["start", "stop", "restart"] {
        let error = env.run_fail(&[verb, "--json"]);
        assert!(
            error.contains("undefined is not an object (evaluating 'service.uid')"),
            "{verb}: {error}"
        );
    }
    let error = env.run_fail(&["logs"]);
    assert!(
        error.contains("undefined is not an object (evaluating 'service.uid')"),
        "logs: {error}"
    );
}

#[test]
fn register_managed_service_validates_inputs_and_records_fields() {
    let env = TempEnv::new();
    std::fs::create_dir(env.root().join("app")).expect("app");
    let output = env.run_ok(&[
        "register",
        "--skip-spawn",
        "--json",
        "--id",
        "web",
        "--cwd",
        "app",
        "--to",
        "App.Test",
        "--service-type",
        "api",
        "--env",
        "A=1",
        "--env",
        "B=x=y",
        "--idle-timeout",
        "5s",
        "--check-cwd",
        "--depends-on",
        "api=id:api",
        "--",
        "node",
        "server.js",
    ]);
    let value: Value = serde_json::from_slice(&output.stdout).expect("json");
    assert_eq!(value["ok"], true);
    assert_eq!(value["verb"], "register");
    assert_eq!(value["action"], "registered");
    assert_eq!(value["id"], "web");
    // `--skip-spawn` never asks the runtime, so there is no live projection:
    // the baseline publishes null url/state rather than guessing from config.
    assert_eq!(value["publicUrl"], Value::Null);
    assert_eq!(value["localUrl"], Value::Null);
    assert_eq!(value["state"], Value::Null);
    assert_eq!(value["skipSpawn"], true);
    let uid = value["uid"].as_str().expect("uid").to_owned();

    // The `sites` projection carries only the 18 published keys; the rest is
    // read back from the persisted record.
    let sites = env.run_json(&["sites", "--json"]);
    let service = sites.as_array().expect("array").first().expect("row").clone();
    assert_eq!(service["uid"], uid);
    assert_eq!(service["id"], "web");
    assert_eq!(service["to"], "app.test");
    assert_eq!(service["idleTimeoutMs"], 5000);
    assert_eq!(service["kind"], "managed");
    assert_eq!(service["persistence"], "persistent");
    assert_eq!(service["dependsOnSelector"][0]["alias"], "api");
    assert_eq!(service["dependsOnSelector"][0]["selector"], "id:api");
    for dropped in ["env", "serviceType", "command", "generation", "from"] {
        assert!(service.get(dropped).is_none(), "projection must drop {dropped}: {service}");
    }

    let record = env.record(&uid);
    assert_eq!(record["serviceType"], "api");
    assert_eq!(record["env"]["A"], "1");
    assert_eq!(record["env"]["B"], "x=y");
    assert_eq!(record["checkCwdOnIdle"], true);
    assert_eq!(record["generation"], 1);
    assert_eq!(record["command"], serde_json::json!(["node", "server.js"]));
    assert_eq!(record["to"], "app.test");

    for args in [
        vec!["register", "--skip-spawn", "--service-type", "bad", "--", "true"],
        vec!["register", "--skip-spawn", "--idle-timeout", "5d", "--", "true"],
        vec!["register", "--skip-spawn", "--env", "NO_EQUALS", "--", "true"],
        vec!["register", "--skip-spawn", "--to", "bad host", "--", "true"],
        vec!["register", "--skip-spawn", "--listen-protocol", "ftp", "--", "true"],
        vec!["register", "--skip-spawn", "--check-cwd", "--no-check-cwd", "--", "true"],
        vec!["register", "--skip-spawn"],
    ] {
        let error = env.run_fail(&args);
        assert!(!error.is_empty(), "{args:?}");
    }
}

#[test]
fn register_force_and_conflicts_update_generation_and_unregister_removes() {
    let env = TempEnv::new();
    std::fs::create_dir(env.root().join("app")).expect("app");
    let first = env.run_json(&[
        "register",
        "--skip-spawn",
        "--json",
        "--id",
        "web",
        "--cwd",
        "app",
        "--listen-port",
        "9001",
        "--",
        "sleep",
        "10",
    ]);
    let uid = first["uid"].as_str().expect("uid").to_owned();
    let sites = env.run_json(&["sites", "--json"]);
    let first_row = sites.as_array().expect("array").first().expect("row").clone();
    assert_eq!(env.record(&uid)["generation"], 1);
    assert_eq!(first_row["uid"], uid.as_str());
    let error = env.run_fail(&[
        "register",
        "--skip-spawn",
        "--id",
        "web",
        "--cwd",
        "app",
        "--",
        "sleep",
        "20",
    ]);
    assert!(error.contains("conflicts with existing registration"));
    let updated = env.run_json(&[
        "register",
        "--skip-spawn",
        "--json",
        "--force",
        "--id",
        "web",
        "--cwd",
        "app",
        "--",
        "sleep",
        "20",
    ]);
    assert_eq!(updated["uid"], uid);
    let sites = env.run_json(&["sites", "--json"]);
    let updated_row = sites.as_array().expect("array").first().expect("row").clone();
    assert_eq!(updated_row["uid"], uid);
    // `generation`/`command` are registry fields, not part of the projection.
    let record = env.record(&uid);
    assert_eq!(record["generation"], 2);
    assert_eq!(record["command"], serde_json::json!(["sleep", "20"]));

    let sites = env.run_json(&["sites", "--json"]);
    assert_eq!(sites.as_array().expect("array").len(), 1);
    assert_eq!(sites[0]["uid"], uid);
    let selected = env.run_json(&["sites", "--id", "web", "--json"]);
    assert_eq!(selected["uid"], uid);
    let by_cwd = env.run_json(&["sites", "--cwd", "app", "--json"]);
    assert_eq!(by_cwd["uid"], uid);

    let removed = env.run_json(&["unregister", "--id", "web", "--json"]);
    assert_eq!(removed["ok"], true);
    assert_eq!(removed["uid"], uid);
    assert_eq!(env.run_json(&["sites", "--json"]).as_array().expect("array").len(), 0);
    let error = env.run_fail(&["sites", "--id", "web"]);
    assert!(error.contains("no service"));
}

#[test]
fn register_static_from_and_listener_options() {
    let env = TempEnv::new();
    std::fs::create_dir(env.root().join("app")).expect("app");
    let output = env.run_json(&[
        "register",
        "--skip-spawn",
        "--json",
        "--cwd",
        "app",
        "--from",
        "http://127.0.0.1:9000",
        "--to",
        "static.test",
        "--clean-urls",
        "--change-origin",
    ]);
    // Without a live runtime there is no public URL to publish.
    assert_eq!(output["state"], Value::Null);
    assert_eq!(output["publicUrl"], Value::Null);
    let sites = env.run_json(&["sites", "--json"]);
    let service = sites.as_array().expect("array").first().expect("row");
    assert_eq!(service["kind"], "static");
    assert_eq!(service["to"], "static.test");
    assert_eq!(service["upstream"], Value::Null, "upstream needs a live runtime");
    let record = env.record(service["uid"].as_str().expect("uid"));
    assert_eq!(record["from"], "http://127.0.0.1:9000");
    assert_eq!(record["cleanUrls"], true);
    assert_eq!(record["changeOrigin"], true);
    let error = env.run_fail(&[
        "register",
        "--skip-spawn",
        "--to",
        "app.test",
        "--listen-port",
        "9002",
        "--",
        "true",
    ]);
    assert!(error.contains("cannot set both"));
    let error = env.run_fail(&[
        "register",
        "--skip-spawn",
        "--listen-port-start",
        "8200",
        "--listen-port",
        "9002",
        "--",
        "true",
    ]);
    assert!(error.contains("cannot set both --listen-port and --listen-port-start"));
}

#[test]
fn register_config_batch_selects_refs_and_updates_existing_records() {
    let env = TempEnv::new();
    std::fs::create_dir_all(env.root().join("a")).expect("dirs");
    std::fs::create_dir_all(env.root().join("b")).expect("dirs");
    let config = env.root().join("batch.yaml");
    std::fs::write(
        &config,
        "sites:\n  - ref: a\n    id: a-id\n    cwd: ./a\n    command: echo a\n    dependsOn: [ref:b]\n  - ref: b\n    id: b-id\n    cwd: ./b\n    command: echo b\n  - ref: c\n    id: c-id\n    cwd: ./a\n    command: echo c\n    to: c.test\n",
    )
    .expect("config");
    let output = env.run_json(&[
        "register",
        "--skip-spawn",
        "--json",
        "--config",
        "batch.yaml",
        "--ref",
        "a",
    ]);
    let services = output.as_array().expect("services");
    assert_eq!(services.len(), 2);
    assert_eq!(services[0]["verb"], "register");
    assert_eq!(services[0]["action"], "registered");
    assert_eq!(services[0]["skipSpawn"], true);
    let sites = env.run_json(&["sites", "--json"]);
    let sites = sites.as_array().expect("sites");
    assert_eq!(sites.len(), 2);
    let a = sites
        .iter()
        .find(|row| row["cwd"].as_str().is_some_and(|cwd| cwd.ends_with("/a")))
        .expect("a");
    let a_record = env.record(a["uid"].as_str().expect("uid"));
    assert_eq!(a_record["command"], serde_json::json!(["sh", "-c", "echo a"]));
    assert_eq!(a["dependsOnSelector"][0]["selector"], "ref:b");
    let conflict = env.run_fail(&[
        "register",
        "--skip-spawn",
        "--json",
        "--config",
        "batch.yaml",
        "--ref",
        "a",
    ]);
    assert!(conflict.contains("config managed site conflict on existing definition"), "{conflict}");
    let again = env.run_json(&[
        "register",
        "--skip-spawn",
        "--force",
        "--json",
        "--config",
        "batch.yaml",
        "--ref",
        "a",
    ]);
    let again_rows = again.as_array().expect("again rows");
    assert_eq!(again_rows[0]["ok"], true);
    let all_sites = env.run_json(&["sites", "--json"]);
    let all = all_sites.as_array().expect("all");
    assert_eq!(all.len(), 2, "no duplicates on re-register");
    for row in all {
        let record = env.record(row["uid"].as_str().expect("uid"));
        assert_eq!(record["generation"], 2, "{row}");
    }
}

#[test]
fn register_config_cli_overlay_only_targets_explicit_ref() {
    let env = TempEnv::new();
    std::fs::create_dir_all(env.root().join("a")).expect("dirs");
    std::fs::create_dir_all(env.root().join("b")).expect("dirs");
    std::fs::write(
        env.root().join("batch.yaml"),
        "sites:\n  - ref: db\n    id: db-id\n    cwd: ./b\n    command: echo db\n  - ref: web\n    id: web-id\n    cwd: ./a\n    command: echo web\n    dependsOn: [ref:db]\n",
    )
    .expect("config");
    let output = env.run_json(&[
        "register",
        "--skip-spawn",
        "--json",
        "--config",
        "batch.yaml",
        "--ref",
        "web",
        "--env",
        "EXTRA=1",
    ]);
    let services = output.as_array().expect("services");
    assert_eq!(services.len(), 2);
    let sites = env.run_json(&["sites", "--json"]);
    let sites = sites.as_array().expect("sites");
    let web = sites.iter().find(|service| service["id"] == "web-id").expect("web");
    let db = sites.iter().find(|service| service["id"] == "db-id").expect("db");
    assert_eq!(env.record(web["uid"].as_str().expect("uid"))["env"]["EXTRA"], "1");
    assert!(
        env.record(db["uid"].as_str().expect("uid"))["env"].get("EXTRA").is_none(),
        "CLI env must not leak into transitive local-ref dependencies: {db}"
    );
    let error = env.run_fail(&[
        "register",
        "--skip-spawn",
        "--config",
        "batch.yaml",
        "--ref",
        "web",
        "--ref",
        "db",
        "--depends-on",
        "db=ref:db",
        "--force",
    ]);
    assert!(error.contains("requires a single --ref"), "{error}");
}

#[test]
fn register_keeps_multiple_aliases_to_same_dependency() {
    let env = TempEnv::new();
    std::fs::create_dir_all(env.root().join("api")).expect("api dir");
    std::fs::create_dir_all(env.root().join("web")).expect("web dir");
    let api_port = free_port();
    env.run_ok(&[
        "register",
        "--skip-spawn",
        "--id",
        "api",
        "--cwd",
        "api",
        "--listen-protocol",
        "http",
        "--listen-address",
        "127.0.0.1",
        "--listen-port",
        &api_port.to_string(),
        "--",
        "true",
    ]);
    let output = env.run_json(&[
        "register",
        "--skip-spawn",
        "--json",
        "--id",
        "web",
        "--cwd",
        "web",
        "--depends-on",
        "api=id:api",
        "--depends-on",
        "api2=id:api",
        "--env",
        "A=${api.url}",
        "--env",
        "B=${api2.url}",
        "--",
        "true",
    ]);
    let sites = env.run_json(&["sites", "--json"]);
    let service =
        sites.as_array().expect("array").iter().find(|row| row["id"] == "web").expect("web");
    let edges = service["dependsOn"].as_array().expect("dependsOn");
    assert_eq!(edges.len(), 2, "{service}");
    assert_eq!(edges[0]["alias"], "api");
    assert_eq!(edges[1]["alias"], "api2");
    let expected = format!("http://localhost:{api_port}");
    assert_eq!(service["envResolved"]["injected"]["A"], expected);
    assert_eq!(service["envResolved"]["injected"]["B"], expected);
    assert_eq!(output["id"], "web");
}

#[test]
fn logs_and_offline_inspection_commands() {
    let env = TempEnv::new();
    std::fs::create_dir(env.root().join("app")).expect("app");
    let record = env.run_json(&[
        "register",
        "--skip-spawn",
        "--json",
        "--id",
        "web",
        "--cwd",
        "app",
        "--",
        "true",
    ]);
    let uid = record["uid"].as_str().expect("uid").to_owned();
    let log_dir = env.rpx_dir().join("sites");
    std::fs::create_dir_all(&log_dir).expect("log dir");
    std::fs::write(log_dir.join(format!("{uid}.log")), "one\ntwo\nthree\n").expect("log");
    let logs = env.run_ok(&["logs", "--id", "web", "--lines", "2"]);
    assert_eq!(String::from_utf8_lossy(&logs.stdout), "two\nthree\n");
    // Without --lines the full log body is preserved verbatim.
    let full = env.run_ok(&["logs", "--id", "web"]);
    assert_eq!(String::from_utf8_lossy(&full.stdout), "one\ntwo\nthree\n");

    let inspect = env.run_json(&["inspect", "--json"]);
    assert_eq!(inspect["schemaVersion"], 1);
    assert_eq!(inspect["daemon"]["running"], false);
    assert_eq!(inspect["services"][0]["uid"], uid);
    assert_eq!(inspect["unavailable"], "daemon is offline or does not support service status");
    let one = env.run_json(&["inspect", "--id", "web", "--json"]);
    assert_eq!(one["services"][0]["uid"], uid);
    assert!(one["service"].is_null());
    let plain = env.run_ok(&["inspect"]);
    assert!(String::from_utf8_lossy(&plain.stdout).contains("rpx daemon: not running"));

    let status = env.run_json(&["daemon:status", "--json"]);
    assert_eq!(status["running"], false);
    assert_eq!(status["entries"][0]["command"], Value::Null);
    assert_eq!(status["entries"][0]["env"], Value::Null);
    assert!(env.run_fail(&["ps"]).contains("daemon is not running"));
    assert!(env.run_fail(&["dashboard"]).contains("dashboard is not available"));
    assert!(env.run_fail(&["stop", "--id", "web"]).contains("daemon is not running"));
}

#[test]
fn dns_reconcile_removes_state_when_daemon_is_stopped() {
    let env = TempEnv::new();
    std::fs::create_dir_all(env.rpx_dir()).expect("rpx dir");
    let path = env.rpx_dir().join("dns-state.json");
    std::fs::write(&path, serde_json::json!({"version": 1, "resolvers": ["a.test"], "domains": ["a.test"], "ownerPid": 1, "updatedAt": "now"}).to_string()).expect("state");
    let output = env.run_ok(&["dns:reconcile"]);
    assert!(String::from_utf8_lossy(&output.stdout).contains("DNS reconcile complete"));
    assert!(!path.exists());
}

#[test]
fn config_batch_expands_cross_file_refs_and_projects_dependency_env() {
    let env = TempEnv::new();
    std::fs::create_dir_all(env.root().join("a")).expect("a");
    std::fs::create_dir_all(env.root().join("b")).expect("b");
    std::fs::write(
        env.root().join("extra.yaml"),
        "sites:\n  - ref: db\n    id: db-id\n    cwd: ./a\n    command: echo db\n    listen:\n      protocol: http\n      address: 127.0.0.1\n      port: 3999\n",
    )
    .expect("extra");
    std::fs::write(
        env.root().join("root.yaml"),
        "sites:\n  - ref: web\n    id: web-id\n    cwd: ./b\n    command: echo web\n    env:\n      DB_URL: \"http://127.0.0.1:${db.port}\"\n      OPTIONAL_NOTE: \"${missing.url?}\"\n    dependsOn:\n      - config:extra.yaml#db\n",
    )
    .expect("root");
    let output = env.run_json(&[
        "register",
        "--skip-spawn",
        "--json",
        "--config",
        "root.yaml",
        "--ref",
        "web",
    ]);
    let services = output.as_array().expect("services");
    assert_eq!(services.len(), 2, "{output}");
    let sites = env.run_json(&["sites", "--json"]);
    let sites = sites.as_array().expect("sites");
    let web = sites.iter().find(|row| row["id"].as_str() == Some("web-id")).expect("web");
    let db = sites.iter().find(|row| row["id"].as_str() == Some("db-id")).expect("db");
    assert_eq!(web["dependsOn"].as_array().expect("dependsOn").len(), 1, "{web}");
    assert_eq!(web["dependsOn"][0]["alias"], "db");
    assert_eq!(web["dependsOn"][0]["uid"], db["uid"]);
    // `dependsOn` edges are resolved against the runtime view: a target that
    // exists but is not running publishes null, and only a missing target is
    // reported as `pending`.
    assert_eq!(web["dependsOn"][0]["state"], Value::Null);
    let web_record = env.record(web["uid"].as_str().expect("uid"));
    assert_eq!(web["envResolved"]["injected"]["DB_URL"], "http://127.0.0.1:3999");
    assert!(
        web["envResolved"]["unset"]
            .as_array()
            .expect("unset")
            .iter()
            .any(|key| key == "OPTIONAL_NOTE"),
        "{web_record}"
    );

    let error = env.run_fail(&[
        "register",
        "--skip-spawn",
        "--config",
        "root.yaml",
        "--ref",
        "web",
        "--id",
        "forbidden",
    ]);
    assert!(error.contains("--config cannot be combined"), "{error}");
}

#[test]
fn json_failure_emits_error_envelope_to_stdout_and_plain_failure_to_stderr() {
    let env = TempEnv::new();
    let out = env.run(&["register", "--json", "--to", "bad host", "--", "true"]);
    assert!(!out.status.success());
    let envelope: Value = serde_json::from_slice(&out.stdout).expect("envelope json");
    assert_eq!(envelope["ok"], false);
    assert_eq!(envelope["verb"], "register");
    assert_eq!(envelope["publicUrl"], Value::Null);
    assert_eq!(envelope["localUrl"], Value::Null);
    assert_eq!(envelope["code"], Value::Null);
    assert!(envelope["message"].as_str().is_some_and(|message| !message.is_empty()), "{envelope}");

    let plain = env.run(&["register", "--to", "bad host", "--", "true"]);
    assert!(!plain.status.success());
    assert!(plain.stdout.is_empty(), "non-json failure must stay on stderr");
    assert!(!plain.stderr.is_empty());
}

#[test]
fn define_validations_align_with_ts_static_and_config_rules() {
    let env = TempEnv::new();
    std::fs::create_dir(env.root().join("app")).expect("app");
    let error =
        env.run_fail(&["register", "--skip-spawn", "--clean-urls", "--cwd", "app", "--", "true"]);
    assert!(error.contains("require static"), "{error}");

    let error = env.run_fail(&[
        "register",
        "--skip-spawn",
        "--from",
        "http://127.0.0.1:9000",
        "--env",
        "A=1",
        "--to",
        "x.test",
    ]);
    assert!(error.contains("managed process options"), "{error}");

    let error = env.run_fail(&["register", "--skip-spawn", "--from", "http://127.0.0.1:9000"]);
    assert!(error.contains("static registration requires"), "{error}");

    let error = env.run_fail(&["register", "--skip-spawn", "--ref", "web", "--", "true"]);
    assert!(error.contains("--ref requires --config"), "{error}");

    let error = env.run_fail(&["register", "--skip-spawn", "--id", "bad id", "--", "true"]);
    assert!(error.contains("invalid id"), "{error}");

    let error = env.run_fail(&["register", "--skip-spawn", "--scope-root", "./app", "--", "true"]);
    assert!(error.contains("--scope-root definitions require --config"), "{error}");
}

#[test]
fn unregister_rejects_ephemeral_services_and_dependents() {
    let env = TempEnv::new();
    std::fs::create_dir(env.root().join("api")).expect("api");
    std::fs::create_dir(env.root().join("web")).expect("web");
    env.run_ok(&["register", "--skip-spawn", "--id", "api", "--cwd", "api", "--", "true"]);
    env.run_ok(&[
        "register",
        "--skip-spawn",
        "--id",
        "web",
        "--cwd",
        "web",
        "--depends-on",
        "api=id:api",
        "--",
        "true",
    ]);
    let error = env.run_fail(&["unregister", "--id", "api"]);
    assert!(error.contains("referenced by"), "{error}");

    // An ephemeral registry record cannot be unregistered; `stop` is the path.
    let standalone = env.run_json(&[
        "register",
        "--skip-spawn",
        "--json",
        "--id",
        "standalone",
        "--cwd",
        "web",
        "--",
        "true",
    ]);
    let uid = standalone["uid"].as_str().expect("uid").to_owned();
    let record_path = env.registry_dir().join(format!("{uid}.json"));
    let mut record: Value =
        serde_json::from_slice(&std::fs::read(&record_path).expect("record")).expect("record json");
    record["persistence"] = Value::String("ephemeral".to_owned());
    std::fs::write(&record_path, serde_json::to_string(&record).expect("record json"))
        .expect("rewrite record");
    let error = env.run_fail(&["unregister", "--id", "standalone"]);
    assert!(error.contains("ephemeral service"), "{error}");
}

#[test]
fn sites_rejects_running_combined_with_selector() {
    let env = TempEnv::new();
    let error = env.run_fail(&["sites", "--running", "--id", "web"]);
    assert!(error.contains("--running cannot be combined with a selector"), "{error}");
}

#[test]
fn logs_missing_file_exits_one_with_message() {
    let env = TempEnv::new();
    std::fs::create_dir(env.root().join("app")).expect("app");
    env.run_ok(&["register", "--skip-spawn", "--id", "web", "--cwd", "app", "--", "true"]);
    let out = env.run(&["logs", "--id", "web"]);
    assert!(!out.status.success());
    let text = String::from_utf8_lossy(&out.stderr).into_owned();
    assert!(text.contains("no log for"), "{text}");
}
