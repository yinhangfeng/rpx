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

use std::time::{Duration, Instant};

use common::{TempEnv, free_port, http_request, wait_port};
use serde_json::{Value, json};

struct DaemonCleanup<'a> {
    env: &'a TempEnv,
}

impl Drop for DaemonCleanup<'_> {
    fn drop(&mut self) {
        let is_alive = self.env.rpx_dir().join("daemon.pid").is_file();
        if is_alive {
            let _ = self.env.run(&["daemon:stop", "--timeout", "3000"]);
        }
    }
}

fn write_machine_config(env: &TempEnv, dashboard_port: u16) {
    std::fs::create_dir_all(env.rpx_dir()).expect("rpx dir");
    std::fs::write(
        env.rpx_dir().join("config.json"),
        json!({
            "dashboard": {
                "sitePath": "/__rpx__",
                "management": {
                    "enabled": true,
                    "host": "127.0.0.1",
                    "port": dashboard_port,
                    "allowHosts": ["console.test"]
                },
                "tailLines": 50
            },
            "daemon": {
                "httpPort": 0,
                "httpsPort": 0,
                "startupTimeoutMs": 3000,
                "checkCwdOnIdle": false,
                "reapIdleDefinitions": false,
                "reapIdleDefinitionsAfterMs": 60000,
                "maxAutoStartServices": 2
            }
        })
        .to_string(),
    )
    .expect("config");
}

fn start_daemon(env: &TempEnv) -> Value {
    let output = env.run_ok(&[
        "daemon:start",
        "--http-port",
        "0",
        "--https-port",
        "0",
        "--hostname",
        "127.0.0.1",
    ]);
    let text = String::from_utf8_lossy(&output.stdout);
    assert!(text.contains("rpx daemon started"), "{text}");
    let rpx_dir = env.rpx_dir();
    serde_json::from_str(
        &std::fs::read_to_string(rpx_dir.join("daemon.state.json")).expect("daemon state"),
    )
    .expect("state json")
}

fn wait_until<F: FnMut() -> bool>(timeout: Duration, mut check: F) -> bool {
    let deadline = Instant::now() + timeout;
    while Instant::now() < deadline {
        if check() {
            return true;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    false
}

fn get(port: u16, path: &str) -> common::HttpResponse {
    http_request(
        port,
        &format!("GET {path} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n"),
    )
}

fn post(port: u16, path: &str) -> common::HttpResponse {
    http_request(
        port,
        &format!(
            "POST {path} HTTP/1.1\r\nHost: localhost\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
        ),
    )
}

fn control_exchange(
    env: &TempEnv,
    instance_id: &str,
    request_id: &str,
    action: &str,
    uid: Option<&str>,
    generation: Option<u64>,
    definition: Option<Value>,
    target: Option<Value>,
) -> Value {
    let dir = env.rpx_dir().join("control.d");
    std::fs::create_dir_all(&dir).expect("control dir");
    let request = json!({
        "version": 2,
        "requestId": request_id,
        "daemonInstanceId": instance_id,
        "action": action,
        "uid": uid,
        "generation": generation,
        "definition": definition,
        "target": target,
        "createdAt": "2026-01-01T00:00:00.000Z"
    });
    std::fs::write(dir.join(format!("{request_id}.request.json")), request.to_string())
        .expect("write request");
    let result_path = dir.join(format!("{request_id}.result.json"));
    assert!(
        wait_until(Duration::from_secs(5), || result_path.is_file()),
        "control result timeout for {action}"
    );
    let result: Value =
        serde_json::from_str(&std::fs::read_to_string(&result_path).expect("read result"))
            .expect("result json");
    let _ = std::fs::remove_file(&result_path);
    let _ = std::fs::remove_file(dir.join(format!("{request_id}.request.json")));
    result
}

/// Waits for a live `sites` row and returns its pid.
fn wait_service_pid(env: &TempEnv, uid: &str) -> u64 {
    let mut found = 0;
    assert!(
        wait_until(Duration::from_secs(8), || {
            let sites = env.run_json(&["sites", "--json"]);
            let pid = sites
                .as_array()
                .and_then(|rows| rows.iter().find(|row| row["uid"] == uid))
                .filter(|row| row["state"] == "running")
                .and_then(|row| row["pid"].as_u64());
            if let Some(pid) = pid {
                found = pid;
                return true;
            }
            false
        }),
        "service {uid} never reported running"
    );
    found
}

#[test]
fn daemon_lifecycle_dashboard_proxy_logs_ps_and_restart() {
    let env = TempEnv::new();
    let dashboard_port = free_port();
    write_machine_config(&env, dashboard_port);
    let app = env.root().join("app");
    std::fs::create_dir_all(&app).expect("app");
    std::fs::write(app.join("index.html"), "upstream page").expect("index");

    let upstream_port = free_port();
    let listen_port = free_port();
    let record = env.run_json(&[
        "register",
        "--skip-spawn",
        "--json",
        "--id",
        "web",
        "--cwd",
        "app",
        "--env",
        "RPX_TEST_FLAG=1",
        "--upstream-port",
        &upstream_port.to_string(),
        "--listen-protocol",
        "http",
        "--listen-address",
        "127.0.0.1",
        "--listen-port",
        &listen_port.to_string(),
        "--",
        "python3",
        "-m",
        "http.server",
        &upstream_port.to_string(),
        "--bind",
        "127.0.0.1",
    ]);
    let web_uid = record["uid"].as_str().expect("uid").to_owned();

    let state = start_daemon(&env);
    let _cleanup = DaemonCleanup { env: &env };
    let pid = state["pid"].as_u64().expect("pid");
    assert!(state["onDemand"].as_bool().expect("onDemand"));
    assert_eq!(state["sharedPorts"], json!([]));
    assert_eq!(state["sharedGatewayPort"], Value::Null);
    assert_eq!(state["listenPortStart"], json!(3000));
    assert!(wait_port(dashboard_port, Duration::from_secs(5)));

    let dashboard_json = env.run_json(&["dashboard", "--json"]);
    let urls = dashboard_json["management"]["urls"].as_array().expect("urls");
    assert!(urls.iter().any(|url| url == &json!(format!("http://localhost:{dashboard_port}"))));
    // `allowHosts` are guard-only and must not be published into the URL list.
    assert!(
        !urls.iter().any(|url| url == &json!(format!("http://console.test:{dashboard_port}"))),
        "{urls:?}"
    );
    assert_eq!(dashboard_json["sites"], json!([]));
    let plain_dashboard = env.run_ok(&["dashboard"]);
    assert!(String::from_utf8_lossy(&plain_dashboard.stdout).contains("CA download"));

    // A no-flag start would migrate to the user unit (baseline behavior); this
    // fixture keeps the direct daemon by pinning the bind host.
    let second_start = env.run_ok(&["daemon:start", "--hostname", "127.0.0.1"]);
    assert!(String::from_utf8_lossy(&second_start.stdout).contains("already running"));

    let status = env.run_json(&["daemon:status", "--json"]);
    assert_eq!(status["running"], true);
    assert_eq!(status["pid"], pid);
    assert_eq!(status["entries"].as_array().expect("entries").len(), 1);
    assert_eq!(status["entries"][0]["command"], Value::Null);
    assert_eq!(status["entries"][0]["env"], Value::Null);

    let inspect = env.run_json(&["inspect", "--json"]);
    assert_eq!(inspect["daemon"]["running"], true);
    assert_eq!(inspect["daemon"]["pid"], pid);
    assert_eq!(inspect["services"][0]["uid"], web_uid);

    let page = get(dashboard_port, "/");
    assert_eq!(page.status, 200);
    let html = page.text();
    assert!(html.contains("rpx dashboard"));
    assert!(html.contains(&web_uid));
    let prefixed = get(dashboard_port, "/__rpx__/api/status");
    assert_eq!(prefixed.status, 200);
    let api_status = prefixed.json();
    // The global status body is the TS `buildGlobalStatus` envelope: daemon
    // metadata lives under `daemon` (which has no `running` flag — a served
    // body *is* proof of a running daemon).
    assert_eq!(api_status["daemon"]["pid"], pid);
    assert!(api_status["daemon"]["instanceId"].as_str().is_some_and(|id| id.len() == 36));
    assert_eq!(api_status["daemon"]["hostname"], "127.0.0.1");
    assert!(api_status["daemon"]["rpxDir"].as_str().is_some());
    // `dashboard` mirrors the machine config the test wrote (`tailLines: 50`).
    assert_eq!(api_status["dashboard"]["tailLines"], 50);
    assert_eq!(api_status["dashboard"]["ca"]["url"], "/ca.crt");
    assert_eq!(api_status["services"][0]["state"], "sleeping");
    assert_eq!(get(dashboard_port, "/api/services").status, 200);
    let ca = get(dashboard_port, "/ca.crt");
    assert_eq!(ca.status, 200);
    assert_eq!(
        ca.text(),
        std::fs::read_to_string(env.ssl_dir().join("rpx-root-ca.crt")).expect("ca file")
    );
    assert!(get(dashboard_port, "/trust").text().contains("rpx local CA"));
    assert_eq!(get(dashboard_port, "/missing").status, 404);

    let started = env.run_json(&["start", "--id", "web", "--json"]);
    assert_eq!(started["ok"], true);
    // `start` echoes the state it saw before the control request, like the
    // baseline's manage path; the live state is only in `sites`.
    assert_eq!(started["state"], "sleeping", "{started}");
    assert_eq!(started["pid"], Value::Null, "{started}");
    let running_pid = wait_service_pid(&env, &web_uid);
    assert!(running_pid > 0);
    assert!(wait_port(listen_port, Duration::from_secs(3)));
    let proxied = get(listen_port, "/");
    assert_eq!(proxied.status, 200);
    assert!(proxied.text().contains("upstream page"));

    let running_sites = env.run_json(&["sites", "--running", "--json"]);
    assert_eq!(running_sites.as_array().expect("running").len(), 1);
    assert_eq!(running_sites[0]["uid"], web_uid);
    assert_eq!(running_sites[0]["publicUrl"], format!("http://127.0.0.1:{listen_port}"));
    // A loopback bind is already its own local URL, so nothing is published twice.
    assert_eq!(running_sites[0]["localUrl"], Value::Null);

    let daemon_ps = env.run_json(&["ps", "--json"]);
    assert_eq!(daemon_ps["rootPid"], pid);
    let service_ps = env.run_json(&["ps", "--id", "web", "--json"]);
    assert_eq!(service_ps["rootPid"], running_pid);
    let plain_ps = env.run_ok(&["ps", "--id", "web"]);
    assert!(String::from_utf8_lossy(&plain_ps.stdout).contains("pid="));

    let log_path = env.rpx_dir().join("sites").join(format!("{web_uid}.log"));
    assert!(
        wait_until(Duration::from_secs(3), || {
            std::fs::read_to_string(&log_path).is_ok_and(|log| log.contains("GET /"))
        }),
        "service log should capture upstream request"
    );
    let logs = env.run_ok(&["logs", "--id", "web", "--lines", "20"]);
    assert!(String::from_utf8_lossy(&logs.stdout).contains("GET /"));

    let stopped = env.run_json(&["stop", "--id", "web", "--json"]);
    // Manage verbs echo the pre-action view, exactly like the baseline.
    assert_eq!(stopped["state"], "running", "{stopped}");
    assert_eq!(stopped["pid"].as_u64(), Some(running_pid), "{stopped}");
    let restarted = env.run_json(&["restart", "--id", "web", "--json"]);
    assert_eq!(restarted["ok"], true, "{restarted}");
    let restarted_pid = wait_service_pid(&env, &web_uid);
    assert!(restarted_pid > 0 && restarted_pid != running_pid);
    assert!(wait_until(Duration::from_secs(3), || get(listen_port, "/").status == 200));

    let stopped_dashboard = post(dashboard_port, &format!("/api/services/{web_uid}/stop"));
    assert_eq!(stopped_dashboard.status, 200);
    assert_eq!(stopped_dashboard.json()["ok"], true);
    let started_dashboard = post(dashboard_port, &format!("/api/services/{web_uid}/start"));
    assert_eq!(started_dashboard.status, 200);
    assert_eq!(started_dashboard.json()["ok"], true);
    assert_eq!(post(dashboard_port, &format!("/api/services/{web_uid}/bogus")).status, 400);
    assert_eq!(post(dashboard_port, "/api/services/missing/start").status, 404);

    let old_pid = state["pid"].as_u64().expect("pid");
    let old_instance = state["instanceId"].as_str().expect("instance").to_owned();
    let restarted_daemon = env.run_ok(&["daemon:restart"]);
    assert!(String::from_utf8_lossy(&restarted_daemon.stdout).contains("restarted"));
    let new_state: Value = serde_json::from_str(
        &std::fs::read_to_string(env.rpx_dir().join("daemon.state.json")).expect("state"),
    )
    .expect("state json");
    assert_ne!(new_state["pid"], old_pid);
    assert_ne!(new_state["instanceId"], old_instance.as_str());
    assert!(wait_port(dashboard_port, Duration::from_secs(5)));
    assert_eq!(get(dashboard_port, "/api/status").status, 200);

    let stop_output = env.run_ok(&["daemon:stop", "--timeout", "2000"]);
    assert!(String::from_utf8_lossy(&stop_output.stdout).contains("stopped"));
    assert!(!env.rpx_dir().join("daemon.pid").exists());
    assert!(!env.rpx_dir().join("daemon.state.json").exists());
    assert!(!env.rpx_dir().join("dashboard.json").exists());
    assert!(!env.rpx_dir().join("ephemeral-claims.json").exists());
    assert!(env.run_fail(&["ps"]).contains("daemon is not running"));
}

#[test]
fn max_auto_start_cap_returns_503_until_a_service_stops() {
    let env = TempEnv::new();
    let dashboard_port = free_port();
    write_machine_config(&env, dashboard_port);
    // Allocate managed upstream ports in a test-local range so parallel daemon
    // tests do not race for the shared default `listenPortStart` (3000).
    let port_start = free_port();
    let config_path = env.rpx_dir().join("config.json");
    let mut config: Value =
        serde_json::from_str(&std::fs::read_to_string(&config_path).expect("config"))
            .expect("config json");
    config["daemon"]["listenPortStart"] = json!(port_start);
    std::fs::write(&config_path, config.to_string()).expect("write config");
    let app = env.root().join("app");
    std::fs::create_dir_all(&app).expect("app");
    std::fs::write(app.join("index.html"), "ok").expect("index");

    let mut services = Vec::new();
    for index in 0..3 {
        let listen_port = free_port();
        let record = env.run_json(&[
            "register",
            "--skip-spawn",
            "--json",
            "--id",
            &format!("app-{index}"),
            "--cwd",
            "app",
            "--listen-protocol",
            "http",
            "--listen-address",
            "127.0.0.1",
            "--listen-port",
            &listen_port.to_string(),
            "--upstream-port",
            &free_port().to_string(),
            "--",
            "sh",
            "-c",
            "python3 -m http.server \"$PORT\" --bind 127.0.0.1",
        ]);
        services.push((record["uid"].as_str().expect("uid").to_owned(), listen_port));
    }

    let _state = start_daemon(&env);
    let _cleanup = DaemonCleanup { env: &env };
    assert!(wait_port(dashboard_port, Duration::from_secs(5)));
    for (_, port) in &services {
        assert!(wait_port(*port, Duration::from_secs(5)));
    }

    for (index, (_, port)) in services[..2].iter().enumerate() {
        assert!(
            wait_until(Duration::from_secs(8), || get(*port, "/").status == 200),
            "service {index} should auto-start"
        );
    }
    let refused = get(services[2].1, "/");
    assert_eq!(refused.status, 503);
    assert_eq!(refused.header("cache-control"), Some("no-store"));
    // TS copy for the paused splash (`renderAutoStartPausedPage`).
    assert!(refused.text().contains("did not boot this site automatically"));

    let stopped = env.run_json(&["stop", "--id", "app-0", "--json"]);
    // `stop` echoes the state it saw before the control request.
    assert_eq!(stopped["state"], "running", "{stopped}");
    assert!(
        wait_until(Duration::from_secs(5), || {
            env.run_json(&["sites", "--json"]).as_array().is_some_and(|rows| {
                rows.iter().any(|row| row["id"] == "app-0" && row["state"] == "sleeping")
            })
        }),
        "app-0 should be sleeping after stop"
    );
    assert!(wait_until(Duration::from_secs(8), || get(services[2].1, "/").status == 200));
    env.run_ok(&["daemon:stop"]);
}

#[test]
fn daemon_idle_sleep_status_and_dashboard_json_offline_fallback() {
    let env = TempEnv::new();
    let dashboard_port = free_port();
    write_machine_config(&env, dashboard_port);
    std::fs::create_dir_all(env.root().join("app")).expect("app");
    let upstream_port = free_port();
    let record = env.run_json(&[
        "register",
        "--skip-spawn",
        "--json",
        "--id",
        "idle",
        "--cwd",
        "app",
        "--idle-timeout",
        "100ms",
        "--upstream-port",
        &upstream_port.to_string(),
        "--",
        "python3",
        "-m",
        "http.server",
        &upstream_port.to_string(),
        "--bind",
        "127.0.0.1",
    ]);
    let uid = record["uid"].as_str().expect("uid").to_owned();
    let _state = start_daemon(&env);
    let _cleanup = DaemonCleanup { env: &env };
    assert!(wait_port(dashboard_port, Duration::from_secs(5)));

    let started = env.run_json(&["start", "--id", "idle", "--json"]);
    assert_eq!(started["state"], "sleeping", "{started}");

    let slept = wait_until(Duration::from_secs(6), || {
        let sites = env.run_json(&["sites", "--json"]);
        sites
            .as_array()
            .and_then(|rows| rows.iter().find(|row| row["uid"] == uid))
            .is_some_and(|row| row["state"] == "sleeping")
    });
    assert!(slept, "idle service should sleep after idle timeout");

    let api = get(dashboard_port, "/__rpx__/api/services").json();
    let service = api["services"]
        .as_array()
        .expect("services")
        .iter()
        .find(|service| service["uid"] == uid)
        .expect("service");
    assert_eq!(service["state"], "sleeping");

    // Dashboard option `false` disables publication; CLI reports unavailable.
    env.run_ok(&["daemon:stop"]);
    drop(_cleanup);
    let original = std::fs::read_to_string(env.rpx_dir().join("config.json")).expect("config");
    let mut config: Value = serde_json::from_str(&original).expect("json");
    config["dashboard"] = Value::Bool(false);
    std::fs::write(env.rpx_dir().join("config.json"), config.to_string()).expect("config");
    let _state = start_daemon(&env);
    let _cleanup = DaemonCleanup { env: &env };
    // Nothing listens on the disabled management port.
    assert!(std::net::TcpStream::connect(("127.0.0.1", dashboard_port)).is_err());
    let error = env.run_fail(&["dashboard"]);
    assert!(error.contains("dashboard is not available"));
    env.run_ok(&["daemon:stop"]);
}

#[test]
fn daemon_control_protocol_v2_status_validation_quarantine_ephemeral_and_cleanup() {
    let env = TempEnv::new();
    let dashboard_port = free_port();
    write_machine_config(&env, dashboard_port);
    let app = env.root().join("app");
    std::fs::create_dir_all(&app).expect("app");
    std::fs::write(app.join("index.html"), "ephemeral").expect("index");
    let upstream_port = free_port();
    let listen_port = free_port();
    let record = env.run_json(&[
        "register",
        "--skip-spawn",
        "--json",
        "--id",
        "web",
        "--cwd",
        "app",
        "--upstream-port",
        &upstream_port.to_string(),
        "--listen-protocol",
        "http",
        "--listen-address",
        "127.0.0.1",
        "--listen-port",
        &listen_port.to_string(),
        "--",
        "python3",
        "-m",
        "http.server",
        &upstream_port.to_string(),
        "--bind",
        "127.0.0.1",
    ]);
    let web_uid = record["uid"].as_str().expect("uid").to_owned();
    let state = start_daemon(&env);
    let _cleanup = DaemonCleanup { env: &env };
    let instance = state["instanceId"].as_str().expect("instance").to_owned();
    let daemon_pid = state["pid"].as_u64().expect("pid");

    let status = control_exchange(
        &env,
        &instance,
        "00000000000000000000000000000001",
        "status",
        None,
        None,
        None,
        None,
    );
    assert_eq!(status["outcome"], "applied");
    assert_eq!(status["requestId"], "00000000000000000000000000000001");
    assert_eq!(status["daemonInstanceId"], instance);
    assert_eq!(status["action"], "status");
    assert_eq!(status["status"]["sharedPorts"], json!([]));
    assert_eq!(status["status"]["services"][0]["uid"], web_uid);
    assert!(status["requestFingerprint"].as_str().is_some_and(|fp| !fp.is_empty()));

    let resources = control_exchange(
        &env,
        &instance,
        "00000000000000000000000000000002",
        "process-resources",
        None,
        None,
        None,
        Some(json!({"kind": "daemon"})),
    );
    assert_eq!(resources["outcome"], "applied");
    assert_eq!(resources["resource"]["rootPid"], daemon_pid);
    let unavailable = control_exchange(
        &env,
        &instance,
        "00000000000000000000000000000003",
        "process-resources",
        None,
        None,
        None,
        Some(json!({"kind": "service", "uid": "f".repeat(32)})),
    );
    assert_eq!(unavailable["outcome"], "rejected");
    assert_eq!(unavailable["error"]["code"], "target-unavailable");

    let mismatch = control_exchange(
        &env,
        &instance,
        "00000000000000000000000000000004",
        "start",
        Some(&web_uid),
        Some(999),
        None,
        None,
    );
    assert_eq!(mismatch["outcome"], "rejected");
    assert_eq!(mismatch["error"]["code"], "generation-mismatch");

    let missing_uid = control_exchange(
        &env,
        &instance,
        "00000000000000000000000000000005",
        "stop",
        None,
        None,
        None,
        None,
    );
    assert_eq!(missing_uid["outcome"], "rejected");
    assert_eq!(missing_uid["error"]["code"], "invalid-request");

    let unknown_service = control_exchange(
        &env,
        &instance,
        "00000000000000000000000000000006",
        "start",
        Some(&"e".repeat(32)),
        Some(1),
        None,
        None,
    );
    assert_eq!(unknown_service["outcome"], "rejected");
    assert_eq!(unknown_service["error"]["code"], "service-not-found");

    let unsupported = control_exchange(
        &env,
        &instance,
        "00000000000000000000000000000007",
        "bogus-action",
        None,
        None,
        None,
        None,
    );
    assert_eq!(unsupported["outcome"], "rejected");
    assert_eq!(unsupported["error"]["code"], "unsupported-action");

    // Malformed JSON and old protocol versions are quarantined by the daemon.
    let control_dir = env.rpx_dir().join("control.d");
    std::fs::write(control_dir.join("bad.request.json"), "{oops").expect("bad request");
    assert!(
        wait_until(Duration::from_secs(3), || {
            control_dir.join("bad.request.malformed.json").is_file()
        }),
        "malformed request should be quarantined"
    );
    let old_version = json!({
        "version": 1,
        "requestId": "00000000000000000000000000000008",
        "daemonInstanceId": instance,
        "action": "status"
    });
    std::fs::write(control_dir.join("old.request.json"), old_version.to_string())
        .expect("old request");
    assert!(wait_until(Duration::from_secs(3), || {
        control_dir.join("old.request.malformed.json").is_file()
    }));

    // Requests for a previous daemon instance are dropped, and bad request ids quarantined.
    let previous = json!({
        "version": 2,
        "requestId": "00000000000000000000000000000009",
        "daemonInstanceId": "f".repeat(32),
        "action": "status",
        "createdAt": "2026-01-01T00:00:00.000Z"
    });
    std::fs::write(control_dir.join("previous.request.json"), previous.to_string())
        .expect("previous request");
    assert!(wait_until(Duration::from_secs(3), || {
        !control_dir.join("previous.request.json").exists()
    }));
    let traversal = json!({
        "version": 2,
        "requestId": "../bad",
        "daemonInstanceId": instance,
        "action": "status",
        "createdAt": "2026-01-01T00:00:00.000Z"
    });
    std::fs::write(control_dir.join("traversal.request.json"), traversal.to_string())
        .expect("traversal request");
    assert!(wait_until(Duration::from_secs(3), || {
        control_dir.join("traversal.request.malformed.json").is_file()
    }));

    // Ephemeral creation starts a service, is visible in status and registry, and is
    // deleted when the daemon shuts down.
    let ephemeral_port = free_port();
    let ephemeral_upstream = free_port();
    let created = control_exchange(
        &env,
        &instance,
        "0000000000000000000000000000000a",
        "create-ephemeral",
        None,
        None,
        Some(json!({
            "cwd": app,
            "command": ["python3", "-m", "http.server", ephemeral_upstream.to_string(), "--bind", "127.0.0.1"],
            "upstreamPort": ephemeral_upstream,
            "id": "eph",
            "listen": {"protocol": "http", "address": "127.0.0.1", "port": ephemeral_port}
        })),
        None,
    );
    assert_eq!(created["outcome"], "applied", "{created}");
    assert!(created["service"].get("listen").is_some(), "created listen missing: {created}");
    let ephemeral_uid = created["service"]["uid"].as_str().expect("uid").to_owned();
    assert_eq!(created["service"]["persistence"], "ephemeral");
    assert_eq!(created["service"]["id"], "eph");
    assert_eq!(created["service"]["state"], "running");
    let details = get(dashboard_port, "/__rpx__/api/services");
    assert_eq!(details.status, 200);
    assert!(wait_port(ephemeral_port, Duration::from_secs(3)));
    let ephemeral_ok = wait_until(Duration::from_secs(3), || {
        common::try_http_request(
            ephemeral_port,
            "GET / HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
        )
        .is_ok_and(|response| response.status == 200)
    });
    assert!(ephemeral_ok, "ephemeral listener should serve HTTP");
    assert!(env.registry_dir().join(format!("{ephemeral_uid}.json")).is_file());
    let ephemeral_status = control_exchange(
        &env,
        &instance,
        "0000000000000000000000000000000b",
        "status",
        None,
        None,
        None,
        None,
    );
    assert!(
        ephemeral_status["status"]["services"]
            .as_array()
            .expect("services")
            .iter()
            .any(|service| service["uid"] == ephemeral_uid && service["state"] == "running")
    );

    let stopped = control_exchange(
        &env,
        &instance,
        "0000000000000000000000000000000c",
        "stop",
        Some(&ephemeral_uid),
        None,
        None,
        None,
    );
    assert_eq!(stopped["outcome"], "applied");
    assert!(env.run_ok(&["daemon:stop", "--timeout", "2000"]).status.success());
    assert!(!env.registry_dir().join(format!("{ephemeral_uid}.json")).exists());
}

fn seed_record(env: &TempEnv, uid: &str, value: Value) {
    std::fs::create_dir_all(env.registry_dir()).expect("registry dir");
    std::fs::write(env.registry_dir().join(format!("{uid}.json")), value.to_string())
        .expect("seed record");
}

#[test]
fn daemon_dedicated_static_auth_dashboard_panel_and_https_listener() {
    let env = TempEnv::new();
    let dashboard_port = free_port();
    write_machine_config(&env, dashboard_port);
    let static_root = env.root().join("site");
    std::fs::create_dir_all(static_root.join("docs")).expect("site dirs");
    std::fs::write(static_root.join("index.html"), "static home").expect("home");
    std::fs::write(static_root.join("about.html"), "about html").expect("about");
    std::fs::write(static_root.join("docs/index.html"), "docs page").expect("docs");
    let now = "2026-01-01T00:00:00.000Z";
    let http_port = free_port();
    let http_uid = "1".repeat(32);
    seed_record(
        &env,
        &http_uid,
        json!({
            "uid": http_uid,
            "kind": "static",
            "persistence": "persistent",
            "id": "static-site",
            "cwd": static_root,
            "path": "/",
            "cleanUrls": true,
            "static": {"dir": static_root, "pathRewriteStyle": "flat"},
            "auth": {"realm": "Panel", "users": [{"username": "u", "password": "p"}]},
            "listen": {"protocol": "http", "address": "127.0.0.1", "port": http_port},
            "generation": 1,
            "createdAt": now
        }),
    );
    let https_port = free_port();
    let https_uid = "2".repeat(32);
    seed_record(
        &env,
        &https_uid,
        json!({
            "uid": https_uid,
            "kind": "static",
            "persistence": "persistent",
            "id": "tls-site",
            "cwd": static_root,
            "path": "/",
            "static": {"dir": static_root},
            "listen": {"protocol": "https", "address": "127.0.0.1", "port": https_port},
            "generation": 1,
            "createdAt": now
        }),
    );

    let _state = start_daemon(&env);
    let _cleanup = DaemonCleanup { env: &env };
    assert!(wait_port(dashboard_port, Duration::from_secs(5)));
    assert!(wait_port(http_port, Duration::from_secs(5)));
    assert!(wait_port(https_port, Duration::from_secs(5)));

    let unauth = get(http_port, "/");
    assert_eq!(unauth.status, 401);
    assert_eq!(unauth.header("www-authenticate"), Some("Basic realm=\"Panel\", charset=\"UTF-8\""));
    let auth_header = format!(
        "Basic {}",
        base64::Engine::encode(&base64::engine::general_purpose::STANDARD, "u:p")
    );
    let with_auth = |path: &str| {
        http_request(
            http_port,
            &format!(
                "GET {path} HTTP/1.1\r\nHost: localhost\r\nAuthorization: {auth_header}\r\nConnection: close\r\n\r\n"
            ),
        )
    };
    let home = with_auth("/");
    assert_eq!(home.text(), "static home");
    let etag = home.header("etag").expect("static etag").to_owned();
    let range = http_request(
        http_port,
        &format!(
            "GET / HTTP/1.1\r\nHost: localhost\r\nAuthorization: {auth_header}\r\nRange: bytes=0-5\r\nConnection: close\r\n\r\n"
        ),
    );
    assert_eq!(range.status, 206);
    assert_eq!(range.header("content-range"), Some("bytes 0-5/11"));
    assert_eq!(range.text(), "static");
    let not_modified = http_request(
        http_port,
        &format!(
            "GET / HTTP/1.1\r\nHost: localhost\r\nAuthorization: {auth_header}\r\nIf-None-Match: {etag}\r\nConnection: close\r\n\r\n"
        ),
    );
    assert_eq!(not_modified.status, 304);
    assert_eq!(with_auth("/docs").text(), "docs page");
    let clean_redirect = with_auth("/about.html");
    assert_eq!(clean_redirect.status, 301);
    assert_eq!(clean_redirect.header("location"), Some("/about"));
    assert_eq!(with_auth("/about").text(), "about html");
    let missing_redirect = with_auth("/missing.html");
    assert_eq!(missing_redirect.status, 301);
    assert_eq!(missing_redirect.header("location"), Some("/missing"));
    assert_eq!(with_auth("/..%2fCargo.toml").status, 404);

    // Reserved site panel bypasses static auth and exposes its JSON bootstrap.
    let panel = get(http_port, "/__rpx__");
    assert_eq!(panel.status, 200);
    // The panel ships its DTO as an inline bootstrap; there is no extra marker
    // comment in the response body (the baseline has none either).
    assert!(panel.text().contains("window.__RPX__ = "));
    let panel_json = get(http_port, "/__rpx__/api.json");
    assert_eq!(panel_json.status, 200);
    let panel_json = panel_json.json();
    assert_eq!(panel_json["service"]["uid"], http_uid);
    assert_eq!(panel_json["services"].as_array().expect("services").len(), 2);

    // Panel favicon is absorbed only with a same-panel image referrer.
    let favicon = get(http_port, "/__rpx__/favicon.ico");
    assert_eq!(favicon.status, 404);
    let absorbed = http_request(
        http_port,
        "GET /favicon.ico HTTP/1.1\r\nHost: localhost\r\nSec-Fetch-Dest: image\r\nReferer: http://localhost/__rpx__/\r\nConnection: close\r\n\r\n",
    );
    assert_eq!(absorbed.status, 204);
    assert_eq!(absorbed.header("cache-control"), Some("no-store"));
    assert_eq!(get(http_port, "/favicon.ico").status, 401);

    // Per-site TS-compat routes on the proxied panel.
    let site_status = get(http_port, "/__rpx__/status.json");
    assert_eq!(site_status.status, 200);
    assert_eq!(site_status.json()["uid"], http_uid);
    assert_eq!(get(http_port, "/__rpx__/resources.json").status, 409);
    assert_eq!(get(http_port, "/__rpx__/deps").status, 405);
    assert_eq!(get(http_port, "/__rpx__/log").status, 404);
    assert_eq!(get(http_port, "/__rpx__/action/start").status, 405);
    assert_eq!(post(http_port, "/__rpx__/action/start").status, 403);
    assert_eq!(post(http_port, "/__rpx__/action/bogus").status, 404);
    let static_action = http_request(
        http_port,
        "POST /__rpx__/action/start HTTP/1.1\r\nHost: localhost\r\nX-Rpx-Action: 1\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
    );
    assert_eq!(static_action.status, 400);

    let ca = env.ssl_dir().join("rpx-root-ca.crt");
    let tls = common::https_request(
        https_port,
        "localhost",
        &ca,
        "GET / HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
    )
    .expect("https static");
    assert_eq!(tls.status, 200);
    assert_eq!(tls.text(), "static home");
    // The single dedicated certificate is issued for localhost, not arbitrary SNI.
    assert!(
        common::https_request(
            https_port,
            "wrong.test",
            &ca,
            "GET / HTTP/1.1\r\nHost: wrong.test\r\nConnection: close\r\n\r\n"
        )
        .is_err()
    );

    let inspect = env.run_json(&["inspect", "--id", "static-site", "--json"]);
    assert_eq!(inspect["services"][0]["uid"], http_uid);
    assert_eq!(inspect["services"][0]["publicUrl"], format!("http://127.0.0.1:{http_port}"));
    // A listener already bound to loopback is its own URL; nothing to repeat.
    assert_eq!(inspect["services"][0]["localUrl"], Value::Null);
    env.run_ok(&["daemon:stop"]);
}

#[test]
fn daemon_proxy_rewrites_headers_and_tunnels_websocket() {
    use std::io::{Read as _, Write as _};
    use std::net::TcpStream;

    let env = TempEnv::new();
    let dashboard_port = free_port();
    write_machine_config(&env, dashboard_port);
    let scripts = env.root().join("scripts");
    std::fs::create_dir_all(&scripts).expect("scripts");
    let echo_script = scripts.join("echo.py");
    std::fs::write(
        &echo_script,
        r#"
import sys, json, socket
port = int(sys.argv[1])
srv = socket.socket()
srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
srv.bind(('127.0.0.1', port))
srv.listen(16)
while True:
    conn, _ = srv.accept()
    try:
        data = b''
        while b'\r\n\r\n' not in data:
            chunk = conn.recv(4096)
            if not chunk:
                break
            data += chunk
        if b'\r\n\r\n' not in data:
            continue
        head, rest = data.split(b'\r\n\r\n', 1)
        lines = head.split(b'\r\n')
        method, path, _ = lines[0].decode().split(' ', 2)
        headers = {}
        for line in lines[1:]:
            key, value = line.decode('latin1').split(':', 1)
            headers[key.strip().lower()] = value.strip()
        length = int(headers.get('content-length', '0'))
        body = rest
        while len(body) < length:
            chunk = conn.recv(4096)
            if not chunk:
                break
            body += chunk
        payload = json.dumps({"method": method, "path": path, "headers": headers, "body": body.decode()}).encode()
        response = b'HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ' + str(len(payload)).encode() + b'\r\nConnection: close\r\n\r\n' + payload
        conn.sendall(response)
    finally:
        conn.close()
"#,
    )
    .expect("echo script");
    let ws_script = scripts.join("ws.py");
    std::fs::write(
        &ws_script,
        r#"
import sys, socket, base64, hashlib
port = int(sys.argv[1])
srv = socket.socket()
srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
srv.bind(('127.0.0.1', port))
srv.listen(16)
while True:
    conn, _ = srv.accept()
    data = b''
    while b'\r\n\r\n' not in data:
        chunk = conn.recv(4096)
        if not chunk:
            break
        data += chunk
    if b'\r\n\r\n' not in data:
        conn.close()
        continue
    headers = {}
    for line in data.split(b'\r\n\r\n', 1)[0].split(b'\r\n')[1:]:
        key, value = line.decode('latin1').split(':', 1)
        headers[key.strip().lower()] = value.strip()
    key = headers.get('sec-websocket-key')
    if not key or 'websocket' not in headers.get('upgrade', '').lower():
        conn.close()
        continue
    accept = base64.b64encode(hashlib.sha1((key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').encode()).digest()).decode()
    conn.sendall(('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n').encode())
    while True:
        chunk = conn.recv(4096)
        if not chunk:
            break
        conn.sendall(b'ECHO:' + chunk)
    conn.close()
"#,
    )
    .expect("ws script");

    let echo_port = free_port();
    let ws_port = free_port();
    let http_listen = free_port();
    let ws_listen = free_port();
    let mut echo_command = std::process::Command::new("python3");
    echo_command
        .arg(&echo_script)
        .arg(echo_port.to_string())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null());
    let _echo_guard = common::ChildGuard::spawn(echo_command);
    let mut ws_command = std::process::Command::new("python3");
    ws_command
        .arg(&ws_script)
        .arg(ws_port.to_string())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null());
    let _ws_guard = common::ChildGuard::spawn(ws_command);
    assert!(wait_port(echo_port, Duration::from_secs(3)));
    assert!(wait_port(ws_port, Duration::from_secs(3)));

    let now = "2026-01-01T00:00:00.000Z";
    let http_uid = "3".repeat(32);
    seed_record(
        &env,
        &http_uid,
        json!({
            "uid": http_uid,
            "kind": "static",
            "persistence": "persistent",
            "from": format!("http://127.0.0.1:{echo_port}"),
            "path": "/",
            "pathRewrites": [{"from": "/api", "to": format!("http://127.0.0.1:{echo_port}"), "stripPrefix": true}],
            "changeOrigin": true,
            "listen": {"protocol": "http", "address": "127.0.0.1", "port": http_listen},
            "generation": 1,
            "createdAt": now
        }),
    );
    let ws_uid = "4".repeat(32);
    seed_record(
        &env,
        &ws_uid,
        json!({
            "uid": ws_uid,
            "kind": "static",
            "persistence": "persistent",
            "from": format!("http://127.0.0.1:{ws_port}"),
            "path": "/",
            "listen": {"protocol": "http", "address": "127.0.0.1", "port": ws_listen},
            "generation": 1,
            "createdAt": now
        }),
    );

    let _state = start_daemon(&env);
    let _cleanup = DaemonCleanup { env: &env };
    assert!(wait_port(dashboard_port, Duration::from_secs(5)));
    assert!(wait_port(http_listen, Duration::from_secs(5)));
    assert!(wait_port(ws_listen, Duration::from_secs(5)));

    let response = http_request(
        http_listen,
        "POST /api/users/42?q=1 HTTP/1.1\r\nHost: public.test\r\nOrigin: http://public.test\r\nX-Custom: yes\r\nX-Forwarded-For: 9.9.9.9\r\nX-Real-IP: 9.9.9.9\r\nX-Forwarded-Host: evil.test\r\nX-Forwarded-Proto: https\r\nContent-Length: 7\r\nConnection: close\r\n\r\npayload",
    );
    assert_eq!(response.status, 200);
    let echo = response.json();
    assert_eq!(echo["method"], "POST");
    assert_eq!(echo["path"], "/users/42?q=1");
    assert_eq!(echo["body"], "payload");
    assert_eq!(echo["headers"]["host"], format!("127.0.0.1:{echo_port}"));
    assert_eq!(echo["headers"]["x-custom"], "yes");
    assert_eq!(echo["headers"]["origin"], format!("http://127.0.0.1:{echo_port}"));
    assert_eq!(echo["headers"]["x-forwarded-proto"], "https");
    assert_eq!(echo["headers"]["x-real-ip"], "127.0.0.1");
    assert_eq!(echo["headers"]["x-forwarded-for"], "127.0.0.1");
    assert_eq!(echo["headers"]["x-forwarded-host"], "public.test");

    // Direct upstream proxy without rewrite keeps the request path.
    let plain_listen = free_port();
    let plain_uid = "5".repeat(32);
    seed_record(
        &env,
        &plain_uid,
        json!({
            "uid": plain_uid,
            "kind": "static",
            "persistence": "persistent",
            "from": format!("http://127.0.0.1:{echo_port}"),
            "path": "/",
            "listen": {"protocol": "http", "address": "127.0.0.1", "port": plain_listen},
            "generation": 1,
            "createdAt": now
        }),
    );
    assert!(wait_port(plain_listen, Duration::from_secs(3)));
    let plain = http_request(
        plain_listen,
        "GET /hello HTTP/1.1\r\nHost: public.test\r\nConnection: close\r\n\r\n",
    );
    assert_eq!(plain.status, 200);
    let echo = plain.json();
    assert_eq!(echo["path"], "/hello");
    assert_eq!(echo["headers"]["host"], format!("127.0.0.1:{echo_port}"));

    // WebSocket upgrade is forwarded and upgraded connections tunnel raw bytes.
    let mut stream = TcpStream::connect(("127.0.0.1", ws_listen)).expect("ws connect");
    stream.set_read_timeout(Some(Duration::from_secs(5))).expect("timeout");
    stream
        .write_all(
            b"GET /socket HTTP/1.1\r\nHost: public.test\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n",
        )
        .expect("ws request");
    let mut raw = Vec::new();
    let mut byte = [0u8; 1];
    while !raw.ends_with(b"\r\n\r\n") {
        stream.read_exact(&mut byte).expect("ws headers");
        raw.push(byte[0]);
    }
    let head = String::from_utf8_lossy(&raw);
    assert!(head.starts_with("HTTP/1.1 101"), "{head}");
    assert!(
        head.to_ascii_lowercase()
            .contains(&"Sec-Websocket-Accept: s3pPLMBiTxaQ9kYGzzhZRbK+xOo=".to_ascii_lowercase()),
        "ws headers: {head:?}"
    );
    stream.write_all(b"hello-ws").expect("ws send");
    let mut echoed = [0u8; 13];
    stream.read_exact(&mut echoed).expect("ws echo");
    assert_eq!(&echoed, b"ECHO:hello-ws");

    // A non-websocket upgrade to a plain HTTP route falls back to normal proxying.
    let not_upgraded = http_request(
        plain_listen,
        "GET /plain HTTP/1.1\r\nHost: public.test\r\nConnection: close\r\n\r\n",
    );
    assert_eq!(not_upgraded.status, 200);
    env.run_ok(&["daemon:stop"]);
}

#[test]
fn dashboard_rejects_foreign_host_and_cross_origin_posts() {
    let env = TempEnv::new();
    let dashboard_port = free_port();
    write_machine_config(&env, dashboard_port);
    let _state = start_daemon(&env);
    let _cleanup = DaemonCleanup { env: &env };
    assert!(wait_port(dashboard_port, Duration::from_secs(5)));

    let forbidden = http_request(
        dashboard_port,
        "GET /api/status HTTP/1.1\r\nHost: evil.test\r\nConnection: close\r\n\r\n",
    );
    assert_eq!(forbidden.status, 403);

    let allowed_by_config = http_request(
        dashboard_port,
        "GET /api/status HTTP/1.1\r\nHost: console.test\r\nConnection: close\r\n\r\n",
    );
    assert_eq!(allowed_by_config.status, 200);

    let cross_origin = http_request(
        dashboard_port,
        "POST /api/services/00000000000000000000000000000000/start HTTP/1.1\r\nHost: localhost\r\nOrigin: http://evil.test\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
    );
    assert_eq!(cross_origin.status, 403);

    let same_origin = http_request(
        dashboard_port,
        &format!(
            "POST /api/services/00000000000000000000000000000000/start HTTP/1.1\r\nHost: localhost\r\nOrigin: http://localhost:{dashboard_port}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
        ),
    );
    assert_ne!(same_origin.status, 403);
}

#[test]
fn dashboard_ts_compat_routes_status_resources_sites_actions_trust() {
    let env = TempEnv::new();
    let dashboard_port = free_port();
    write_machine_config(&env, dashboard_port);
    let root = env.root().join("site");
    std::fs::create_dir_all(&root).expect("site dir");
    std::fs::write(root.join("index.html"), "home").expect("home");
    let uid = "3".repeat(32);
    seed_record(
        &env,
        &uid,
        json!({
            "uid": uid,
            "kind": "static",
            "persistence": "persistent",
            "id": "compat",
            "cwd": root,
            "to": "compat.test",
            "static": {"dir": root},
            "generation": 1,
            "createdAt": "2026-01-01T00:00:00.000Z"
        }),
    );
    let _state = start_daemon(&env);
    let _cleanup = DaemonCleanup { env: &env };
    assert!(wait_port(dashboard_port, Duration::from_secs(5)));

    // Global TS-compat JSON routes.
    let status = get(dashboard_port, "/status.json").json();
    assert!(
        status["services"]
            .as_array()
            .expect("services")
            .iter()
            .any(|service| service["uid"] == uid)
    );
    let resources = get(dashboard_port, "/resources.json");
    assert_eq!(resources.status, 200);
    assert!(resources.json().get("rootPid").is_some());

    // Per-site compat routes.
    assert_eq!(get(dashboard_port, &format!("/api/sites/{uid}/status.json")).status, 200);
    let site = get(dashboard_port, &format!("/api/sites/{uid}/status.json")).json();
    assert_eq!(site["uid"], uid);
    let site_resources = get(dashboard_port, &format!("/api/sites/{uid}/resources.json"));
    assert_eq!(site_resources.status, 409);
    assert_eq!(site_resources.json()["code"], "target-unavailable");
    assert_eq!(get(dashboard_port, &format!("/api/sites/{uid}/log")).status, 404);

    // Unknown service → 404.
    let missing = "9".repeat(32);
    assert_eq!(get(dashboard_port, &format!("/api/sites/{missing}/status.json")).status, 404);
    assert_eq!(get(dashboard_port, &format!("/api/sites/{missing}/resources.json")).status, 404);

    // Action status codes aligned with dashboard-server.ts:530-543.
    assert_eq!(post(dashboard_port, &format!("/api/sites/{uid}/action/bogus")).status, 404);
    assert_eq!(get(dashboard_port, &format!("/api/sites/{uid}/action/start")).status, 405);
    let no_header = http_request(
        dashboard_port,
        &format!(
            "POST /api/sites/{uid}/action/start HTTP/1.1\r\nHost: localhost\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
        ),
    );
    assert_eq!(no_header.status, 403);
    // A static record has no process to start: the baseline answers 400, not ok.
    let static_start = http_request(
        dashboard_port,
        &format!(
            "POST /api/sites/{uid}/action/start HTTP/1.1\r\nHost: localhost\r\nX-Rpx-Action: 1\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
        ),
    );
    assert_eq!(static_start.status, 400);
    assert_eq!(static_start.json()["error"], "static service has no managed process");
    // An unknown uid fails inside the operation, so the answer carries the uid.
    let unknown_start = http_request(
        dashboard_port,
        &format!(
            "POST /api/sites/{missing}/action/start HTTP/1.1\r\nHost: localhost\r\nX-Rpx-Action: 1\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
        ),
    );
    assert_eq!(unknown_start.status, 500);
    assert_eq!(unknown_start.json()["error"], format!("unknown service uid: {missing}"));
    // The static log route answers JSON, not plain text.
    let no_log = get(dashboard_port, &format!("/api/sites/{uid}/log"));
    assert_eq!(no_log.status, 404);
    assert_eq!(no_log.json()["error"], "this service has no log");
    assert_eq!(no_log.header("cache-control"), Some("no-store"));

    // CA cert carries no-store; trust page is escaped HTML.
    let ca = get(dashboard_port, "/ca.crt");
    assert_eq!(ca.header("cache-control"), Some("no-store"));
    let trust = get(dashboard_port, "/trust");
    assert_eq!(trust.status, 200);
    let trust_html = trust.text();
    assert!(trust_html.contains("Trust the rpx local CA"));
    assert!(trust_html.contains("/ca.crt"));
}

#[test]
fn dashboard_explicit_localhost_host_stays_localhost_in_publication() {
    let env = TempEnv::new();
    let dashboard_port = free_port();
    std::fs::create_dir_all(env.rpx_dir()).expect("rpx dir");
    std::fs::write(
        env.rpx_dir().join("config.json"),
        json!({
            "dashboard": {
                "sitePath": "/__rpx__",
                "management": {
                    "enabled": true,
                    "host": "localhost",
                    "port": dashboard_port
                },
                "tailLines": 20
            },
            "daemon": { "httpPort": 0, "httpsPort": 0, "startupTimeoutMs": 3000 }
        })
        .to_string(),
    )
    .expect("config");
    let _state = start_daemon(&env);
    let _cleanup = DaemonCleanup { env: &env };
    assert!(wait_port(dashboard_port, Duration::from_secs(5)));

    let dashboard: Value = serde_json::from_str(
        &std::fs::read_to_string(env.rpx_dir().join("dashboard.json")).expect("dashboard"),
    )
    .expect("dashboard json");
    // The socket binds 127.0.0.1, but the published display host stays
    // `localhost` (TS resolveManagementBind).
    assert_eq!(dashboard["management"]["host"], "localhost");
    let urls = dashboard["management"]["urls"].as_array().expect("urls");
    assert!(
        urls.iter().any(|url| url == &json!(format!("http://localhost:{dashboard_port}"))),
        "{urls:?}"
    );
}

#[test]
fn shared_http_redirects_to_https_like_the_baseline() {
    let env = TempEnv::new();
    let dashboard_port = free_port();
    write_machine_config(&env, dashboard_port);
    let alpha_dir = env.root().join("alpha");
    let beta_dir = env.root().join("beta");
    std::fs::create_dir_all(&alpha_dir).expect("alpha dir");
    std::fs::create_dir_all(&beta_dir).expect("beta dir");
    std::fs::write(alpha_dir.join("index.html"), "alpha-upstream").expect("alpha index");
    std::fs::write(beta_dir.join("index.html"), "beta-upstream").expect("beta index");

    let alpha_port = free_port();
    let beta_port = free_port();
    let mut alpha_command = std::process::Command::new("python3");
    alpha_command.args(["-m", "http.server", &alpha_port.to_string(), "--bind", "127.0.0.1"]);
    alpha_command.current_dir(&alpha_dir);
    let _alpha_server = common::ChildGuard::spawn(alpha_command);
    let mut beta_command = std::process::Command::new("python3");
    beta_command.args(["-m", "http.server", &beta_port.to_string(), "--bind", "127.0.0.1"]);
    beta_command.current_dir(&beta_dir);
    let _beta_server = common::ChildGuard::spawn(beta_command);
    assert!(wait_port(alpha_port, Duration::from_secs(5)));
    assert!(wait_port(beta_port, Duration::from_secs(5)));

    env.run_ok(&[
        "register",
        "--skip-spawn",
        "--json",
        "--to",
        "alpha.test",
        "--cwd",
        alpha_dir.to_str().expect("alpha path"),
        "--from",
        &format!("http://127.0.0.1:{alpha_port}"),
    ]);
    env.run_ok(&[
        "register",
        "--skip-spawn",
        "--json",
        "--to",
        "beta.test",
        "--cwd",
        beta_dir.to_str().expect("beta path"),
        "--from",
        &format!("http://127.0.0.1:{beta_port}"),
    ]);

    let shared_http = free_port();
    let listen_start = free_port().to_string();
    let output = env.run_ok(&[
        "daemon:start",
        "--http-port",
        &shared_http.to_string(),
        "--https-port",
        "0",
        "--hostname",
        "127.0.0.1",
        "--listen-port-start",
        &listen_start,
    ]);
    assert!(String::from_utf8_lossy(&output.stdout).contains("rpx daemon started"));
    let _cleanup = DaemonCleanup { env: &env };
    assert!(wait_port(shared_http, Duration::from_secs(5)));

    // The baseline daemon's shared HTTP listener is redirect-only; hostname
    // routing happens on the HTTPS listener. The redirect drops any custom
    // https port because `handleHttpRedirect` builds `https://${host}`.
    for host in ["alpha.test", "beta.test", "missing.test"] {
        let response = http_request(
            shared_http,
            &format!("GET /path?q=1 HTTP/1.1\r\nHost: {host}\r\nConnection: close\r\n\r\n"),
        );
        assert_eq!(response.status, 301, "{host}");
        assert_eq!(response.header("location"), Some(format!("https://{host}/path?q=1").as_str()));
    }
}

#[test]
fn default_auto_dashboard_serves_http_https_and_auto_listener_loopback_alias() {
    let env = TempEnv::new();
    let app = env.root().join("app");
    std::fs::create_dir_all(&app).expect("app");
    std::fs::write(app.join("index.html"), "auto listener page").expect("index");
    let listener_start = free_port().to_string();
    let record = env.run_json(&[
        "register",
        "--skip-spawn",
        "--json",
        "--id",
        "web",
        "--cwd",
        "app",
        "--listen-address",
        "auto",
        "--listen-port-start",
        &listener_start,
        "--upstream-port",
        &free_port().to_string(),
        "--",
        "sh",
        "-c",
        "python3 -m http.server \"$PORT\" --bind 127.0.0.1",
    ]);
    let registered_sites = env.run_json(&["sites", "--json"]);
    let registered_web = registered_sites
        .as_array()
        .expect("sites")
        .iter()
        .find(|row| row["uid"] == record["uid"])
        .expect("registered web");
    assert_eq!(registered_web["listen"]["protocol"], "https");

    let output = env.run_ok(&[
        "daemon:start",
        "--http-port",
        "0",
        "--https-port",
        "0",
        "--hostname",
        "127.0.0.1",
        "--listen-port-start",
        &listener_start,
    ]);
    assert!(String::from_utf8_lossy(&output.stdout).contains("rpx daemon started"));
    let _cleanup = DaemonCleanup { env: &env };

    let dashboard_path = env.rpx_dir().join("dashboard.json");
    assert!(wait_until(Duration::from_secs(5), || dashboard_path.is_file()));
    let dashboard: Value =
        serde_json::from_str(&std::fs::read_to_string(&dashboard_path).expect("dashboard"))
            .expect("dashboard json");
    assert_eq!(dashboard["management"]["protocol"], "https");
    let management_host = dashboard["management"]["host"].as_str().expect("host").to_owned();
    let dashboard_port =
        u16::try_from(dashboard["management"]["port"].as_u64().expect("port")).expect("u16 port");
    let urls = dashboard["management"]["urls"].as_array().expect("urls");
    let https_url = if management_host == "0.0.0.0" {
        format!("https://127.0.0.1:{dashboard_port}")
    } else {
        format!("https://{management_host}:{dashboard_port}")
    };
    assert!(urls.iter().any(|url| url == &json!(https_url)), "{urls:?}");
    assert!(wait_port(dashboard_port, Duration::from_secs(5)));

    if management_host == "0.0.0.0" {
        // `auto` fallback when no LAN IP is available: wildcard TLS only.
        assert!(
            !urls.iter().any(|url| url.as_str().is_some_and(|url| url.starts_with("http://"))),
            "{urls:?}"
        );
        let plain = common::try_http_request(
            dashboard_port,
            "GET /api/status HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
        );
        assert!(plain.is_err(), "wildcard TLS listener must not serve plaintext HTTP");
        let https_status = common::https_request(
            dashboard_port,
            "localhost",
            &env.ssl_dir().join("rpx-root-ca.crt"),
            "GET /api/status HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
        )
        .expect("https dashboard");
        assert_eq!(https_status.status, 200);
    } else {
        assert!(
            urls.iter().any(|url| url == &json!(format!("http://localhost:{dashboard_port}"))),
            "{urls:?}"
        );
        assert!(
            !urls.iter().any(|url| url == &json!(format!("https://127.0.0.1:{dashboard_port}"))),
            "LAN listener must not advertise an unbundled loopback TLS URL: {urls:?}"
        );
        let http_status = http_request(
            dashboard_port,
            "GET /api/status HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
        );
        assert_eq!(http_status.status, 200);
        let https_status = common::https_request_to(
            &management_host,
            dashboard_port,
            &management_host,
            &env.ssl_dir().join("rpx-root-ca.crt"),
            &format!(
                "GET /api/status HTTP/1.1\r\nHost: {management_host}\r\nConnection: close\r\n\r\n"
            ),
        )
        .expect("https dashboard on LAN address");
        assert_eq!(https_status.status, 200);
        let lan_plain = common::try_http_request_to(
            &management_host,
            dashboard_port,
            &format!(
                "GET /api/status HTTP/1.1\r\nHost: {management_host}\r\nConnection: close\r\n\r\n"
            ),
        );
        assert!(lan_plain.is_err(), "LAN address must reject plaintext HTTP: {lan_plain:?}");
    }

    let started = env.run_json(&["start", "--id", "web", "--json"]);
    let local_url =
        started["localUrl"].as_str().unwrap_or_else(|| panic!("start output: {started}"));
    let public_url =
        started["publicUrl"].as_str().unwrap_or_else(|| panic!("start output: {started}"));
    assert!(local_url.starts_with("http://localhost:"), "{local_url}");
    assert!(public_url.starts_with("https://"), "{public_url}");
    let registered_sites = env.run_json(&["sites", "--json"]);
    let service = registered_sites
        .as_array()
        .expect("sites")
        .iter()
        .find(|row| row["uid"] == started["uid"])
        .expect("web row");
    let listener_port =
        u16::try_from(service["listen"]["resolvedPort"].as_u64().expect("resolved port"))
            .expect("u16 listener port");
    assert!(wait_port(listener_port, Duration::from_secs(5)));
    let site = http_request(
        listener_port,
        "GET / HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
    );
    assert_eq!(site.status, 200);
    assert!(site.text().contains("auto listener page"));
}

#[test]
fn default_auto_dashboard_certificate_covers_allow_hosts() {
    let env = TempEnv::new();
    let dashboard_port = free_port();
    std::fs::create_dir_all(env.rpx_dir()).expect("rpx dir");
    std::fs::write(
        env.rpx_dir().join("config.json"),
        json!({
            "dashboard": {
                "sitePath": "/__rpx__",
                "management": {
                    "enabled": true,
                    "host": "auto",
                    "port": dashboard_port,
                    "allowHosts": ["console.test"]
                },
                "tailLines": 20
            },
            "daemon": {
                "httpPort": 0,
                "httpsPort": 0,
                "startupTimeoutMs": 3000
            }
        })
        .to_string(),
    )
    .expect("config");
    let listen_start = free_port().to_string();
    let output = env.run_ok(&[
        "daemon:start",
        "--http-port",
        "0",
        "--https-port",
        "0",
        "--hostname",
        "127.0.0.1",
        "--listen-port-start",
        &listen_start,
    ]);
    assert!(String::from_utf8_lossy(&output.stdout).contains("rpx daemon started"));
    let _cleanup = DaemonCleanup { env: &env };
    let dashboard_path = env.rpx_dir().join("dashboard.json");
    assert!(wait_until(Duration::from_secs(5), || dashboard_path.is_file()));
    let dashboard: Value =
        serde_json::from_str(&std::fs::read_to_string(&dashboard_path).expect("dashboard"))
            .expect("dashboard json");
    let management_host = dashboard["management"]["host"].as_str().expect("host").to_owned();
    let port =
        u16::try_from(dashboard["management"]["port"].as_u64().expect("port")).expect("u16 port");
    let urls = dashboard["management"]["urls"].as_array().expect("urls");
    // `allowHosts` stays in the certificate SANs and Host guard, but is not
    // published as a management console URL.
    assert!(
        !urls.iter().any(|url| url == &json!(format!("https://console.test:{port}"))),
        "{urls:?}"
    );
    let connect_host =
        if management_host == "0.0.0.0" { "127.0.0.1" } else { management_host.as_str() };
    let response = common::https_request_to(
        connect_host,
        port,
        "console.test",
        &env.ssl_dir().join("rpx-root-ca.crt"),
        "GET /api/status HTTP/1.1\r\nHost: console.test\r\nConnection: close\r\n\r\n",
    )
    .expect("allowHosts certificate must validate");
    assert_eq!(response.status, 200);
}

#[test]
fn config_start_resolves_auto_listener_dependency_before_rendering_env() {
    let env = TempEnv::new();
    let dashboard_port = free_port();
    let listener_start = 28_000u16 + (free_port() % 100);
    write_machine_config(&env, dashboard_port);
    let api_dir = env.root().join("api");
    let web_dir = env.root().join("web");
    std::fs::create_dir_all(&api_dir).expect("api dir");
    std::fs::create_dir_all(&web_dir).expect("web dir");
    // Both sites pin their upstream port: only a fixed port is exported as
    // `PORT`, exactly like the baseline's route `portEnv` handling.
    let api_upstream = free_port();
    let web_upstream = free_port();
    std::fs::write(
        env.root().join("batch.yaml"),
        format!(
            "sites:\n  - ref: api\n    id: api-id\n    cwd: ./api\n    upstreamPort: {api_upstream}\n    command: 'python3 -m http.server \"$PORT\" --bind 127.0.0.1'\n    listen:\n      protocol: http\n      address: 127.0.0.1\n      port: auto\n  - ref: web\n    id: web-id\n    cwd: ./web\n    upstreamPort: {web_upstream}\n    command: 'printf \"%s\" \"$API_URL\" > child-env.txt; exec python3 -m http.server \"$PORT\" --bind 127.0.0.1'\n    dependsOn: [ref:api]\n    env:\n      API_URL: \"${{api.url}}\"\n"
        ),
    )
    .expect("config");
    let output = env.run_ok(&[
        "daemon:start",
        "--http-port",
        "0",
        "--https-port",
        "0",
        "--hostname",
        "127.0.0.1",
        "--listen-port-start",
        &listener_start.to_string(),
    ]);
    assert!(String::from_utf8_lossy(&output.stdout).contains("rpx daemon started"));
    let _cleanup = DaemonCleanup { env: &env };
    let started = env.run_json(&["start", "--config", "batch.yaml", "--ref", "web", "--json"]);
    let rows = started.as_array().expect("started rows");
    assert_eq!(rows.len(), 2, "{started}");
    let sites = env.run_json(&["sites", "--json"]);
    let services = sites.as_array().expect("services");
    let api = services.iter().find(|row| row["id"] == "api-id").expect("api");
    let web = services.iter().find(|row| row["id"] == "web-id").expect("web");
    let api_listener = api["listen"]["resolvedPort"].as_u64().expect("resolved api port");
    assert_eq!(api["state"], "running", "{api}");
    assert_eq!(web["state"], "running", "{web}");
    assert_eq!(
        web["envResolved"]["injected"]["API_URL"],
        format!("http://localhost:{api_listener}")
    );
    let child_env = std::fs::read_to_string(web_dir.join("child-env.txt")).expect("child env");
    assert_eq!(child_env, format!("http://localhost:{api_listener}"));
}

#[test]
fn auto_listener_reallocates_stale_persisted_port_on_restart() {
    let env = TempEnv::new();
    let dashboard_port = free_port();
    let listener_start = 29_000u16 + (free_port() % 100);
    write_machine_config(&env, dashboard_port);
    std::fs::create_dir_all(env.root().join("app")).expect("app dir");
    let listener_start_text = listener_start.to_string();
    let output = env.run_ok(&[
        "daemon:start",
        "--http-port",
        "0",
        "--https-port",
        "0",
        "--hostname",
        "127.0.0.1",
        "--listen-port-start",
        &listener_start_text,
    ]);
    assert!(String::from_utf8_lossy(&output.stdout).contains("rpx daemon started"));
    let record = env.run_json(&[
        "register",
        "--skip-spawn",
        "--json",
        "--id",
        "web",
        "--cwd",
        "app",
        "--listen-protocol",
        "http",
        "--listen-address",
        "127.0.0.1",
        "--listen-port-start",
        &listener_start_text,
        "--upstream-port",
        &free_port().to_string(),
        "--",
        "python3",
        "-m",
        "http.server",
        "$PORT",
        "--bind",
        "127.0.0.1",
    ]);
    let uid = record["uid"].as_str().expect("uid").to_owned();
    let record_path = env.registry_dir().join(format!("{uid}.json"));
    let read_port = || {
        std::fs::read_to_string(&record_path)
            .ok()
            .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
            .and_then(|value| value["listen"]["resolvedPort"].as_u64())
            .and_then(|port| u16::try_from(port).ok())
    };
    assert!(wait_until(Duration::from_secs(5), || read_port().is_some()));
    let stale_port = read_port().expect("resolved port");
    env.run_ok(&["daemon:stop", "--timeout", "3000"]);
    let _holder =
        std::net::TcpListener::bind(("127.0.0.1", stale_port)).expect("occupy stale port");
    let output = env.run_ok(&[
        "daemon:start",
        "--http-port",
        "0",
        "--https-port",
        "0",
        "--hostname",
        "127.0.0.1",
        "--listen-port-start",
        &listener_start_text,
    ]);
    assert!(String::from_utf8_lossy(&output.stdout).contains("rpx daemon started"));
    let _cleanup = DaemonCleanup { env: &env };
    assert!(wait_until(Duration::from_secs(5), || {
        read_port().is_some_and(|port| port != stale_port)
    }));
    let rebound = read_port().expect("rebound port");
    assert_ne!(rebound, stale_port);
    assert!(wait_port(rebound, Duration::from_secs(5)));
}

#[test]
fn dependency_templates_inject_url_and_remove_inherited_optional_variable() {
    let env = TempEnv::new();
    let dashboard_port = free_port();
    write_machine_config(&env, dashboard_port);
    let api_dir = env.root().join("api");
    let web_dir = env.root().join("web");
    std::fs::create_dir_all(&api_dir).expect("api dir");
    std::fs::create_dir_all(&web_dir).expect("web dir");

    let api_listener = free_port();
    let api_upstream = free_port();
    env.run_ok(&[
        "register",
        "--skip-spawn",
        "--id",
        "api",
        "--cwd",
        api_dir.to_str().expect("api path"),
        "--listen-protocol",
        "http",
        "--listen-address",
        "127.0.0.1",
        "--listen-port",
        &api_listener.to_string(),
        "--upstream-port",
        &api_upstream.to_string(),
        "--",
        "python3",
        "-m",
        "http.server",
        &api_upstream.to_string(),
        "--bind",
        "127.0.0.1",
    ]);

    let web_listener = free_port();
    let web_upstream = free_port();
    let web_command = format!(
        "printf '%s|%s' \"$API_URL\" \"${{DROP_ME-unset}}\" > child-env.txt; exec python3 -m http.server {web_upstream} --bind 127.0.0.1"
    );
    env.run_ok(&[
        "register",
        "--skip-spawn",
        "--id",
        "web",
        "--cwd",
        web_dir.to_str().expect("web path"),
        "--listen-protocol",
        "http",
        "--listen-address",
        "127.0.0.1",
        "--listen-port",
        &web_listener.to_string(),
        "--upstream-port",
        &web_upstream.to_string(),
        "--depends-on",
        "api=id:api",
        "--env",
        "API_URL=${api.url}",
        "--env",
        "DROP_ME=${missing.url?}",
        "--",
        "sh",
        "-c",
        &web_command,
    ]);

    let listen_start = free_port().to_string();
    let output = env
        .command()
        .env("DROP_ME", "leaked")
        .args([
            "daemon:start",
            "--http-port",
            "0",
            "--https-port",
            "0",
            "--hostname",
            "127.0.0.1",
            "--listen-port-start",
            &listen_start,
        ])
        .output()
        .expect("daemon start");
    assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
    let _cleanup = DaemonCleanup { env: &env };

    let started = env.run_json(&["start", "--id", "web", "--json"]);
    assert_eq!(started["state"], "sleeping", "{started}");
    assert!(
        wait_until(Duration::from_secs(5), || {
            env.run_json(&["sites", "--json"]).as_array().is_some_and(|rows| {
                rows.iter().any(|row| row["id"] == "web" && row["state"] == "running")
            })
        }),
        "web should reach running"
    );
    let sites = env.run_json(&["sites", "--json"]);
    let web_service =
        sites.as_array().expect("sites").iter().find(|row| row["id"] == "web").expect("web row");
    assert_eq!(
        web_service["envResolved"]["injected"]["API_URL"],
        format!("http://localhost:{api_listener}")
    );
    assert!(
        web_service["envResolved"]["unset"]
            .as_array()
            .expect("unset")
            .iter()
            .any(|key| key == "DROP_ME"),
        "{web_service}"
    );
    let env_path = web_dir.join("child-env.txt");
    assert!(wait_until(Duration::from_secs(5), || env_path.is_file()));
    let child_env = std::fs::read_to_string(&env_path).expect("child env");
    assert_eq!(child_env, format!("http://localhost:{api_listener}|unset"));
}
