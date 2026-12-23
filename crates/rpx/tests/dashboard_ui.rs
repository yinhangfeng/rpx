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
//! Dashboard UI / panel / splash / trust-CA alignment tests against the TS
//! baseline. These are HTTP integration tests: the daemon is started against a
//! throwaway HOME and assertions cover page structure, key CSS, the inline
//! action script and the panel/management API contract.
mod common;

use std::time::Duration;

use common::{TempEnv, free_port, http_request, wait_port};
use serde_json::{Value, json};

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
                "maxAutoStartServices": 2
            }
        })
        .to_string(),
    )
    .expect("config");
}

fn start_daemon(env: &TempEnv) {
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
    let text = String::from_utf8_lossy(&output.stdout);
    assert!(text.contains("rpx daemon started"), "{text}");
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

fn register_service(env: &TempEnv, id: &str, upstream_port: u16) -> String {
    let record = env.run_json(&[
        "register",
        "--skip-spawn",
        "--json",
        "--id",
        id,
        "--cwd",
        "app",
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
    record["uid"].as_str().expect("uid").to_owned()
}

#[test]
fn global_dashboard_panel_matches_baseline_structure_and_contract() {
    let env = TempEnv::new();
    let dashboard_port = free_port();
    write_machine_config(&env, dashboard_port);
    std::fs::create_dir_all(env.root().join("app")).expect("app");
    let upstream_port = free_port();
    let uid = register_service(&env, "panel-global", upstream_port);

    start_daemon(&env);
    assert!(wait_port(dashboard_port, Duration::from_secs(5)));

    // Global panel HTML: baseline skeleton, inline assets, bootstrap data.
    let panel = get(dashboard_port, "/");
    assert_eq!(panel.status, 200);
    assert_eq!(panel.header("content-type"), Some("text/html; charset=utf-8"));
    let body = panel.text();
    assert!(body.starts_with("<!doctype html>"));
    assert!(body.contains("id=\"services-table\""));
    assert!(body.contains("id=\"services-body\""));
    assert!(body.contains("window.__RPX__ = "));
    // The bootstrap must carry the *whole* global status envelope: the page
    // paints `#global-status-meta` and the resource slot from it before its
    // first poll, so a narrower object renders an empty port list (TS parity).
    let bootstrap = body
        .split_once("window.__RPX__ = ")
        .and_then(|(_, rest)| rest.split_once("</script>"))
        .map(|(json, _)| json.trim())
        .expect("bootstrap payload");
    let bootstrap: Value = serde_json::from_str(bootstrap).expect("bootstrap json");
    assert_eq!(bootstrap["status"]["dashboard"]["sitePath"], json!("/__rpx__"));
    // The key has to be present even when this daemon runs without a shared
    // gateway (`httpPort: 0`): the page reads it unconditionally.
    assert!(
        bootstrap["status"]["sharedPorts"].is_array(),
        "bootstrap status must publish `sharedPorts`: {}",
        bootstrap["status"]
    );
    assert!(bootstrap["status"]["daemon"]["instanceId"].is_string());
    // The panel ships its own CSS/JS; no external script or stylesheet fetch.
    assert!(!body.contains("<script src=\"http"));
    assert!(!body.contains("<link rel=\"stylesheet\""));
    // Baseline column headings present.
    for heading in ["Uptime", "Idle", "HTTP/WS", "Actions", "Registered"] {
        assert!(body.contains(heading), "missing column heading {heading}");
    }

    // Global status JSON: TS-shaped DTO with activity + capabilities.
    let status = get(dashboard_port, "/status.json");
    assert_eq!(status.status, 200);
    let status_json = status.json();
    let services = status_json["services"].as_array().expect("services array");
    assert!(!services.is_empty());
    let service = services.iter().find(|item| item["uid"] == uid).expect("registered service");
    let capabilities = service["capabilities"].as_object().expect("capabilities");
    for key in ["canStart", "canRestart", "canStop", "canTailLogs"] {
        assert!(capabilities.contains_key(key), "missing capability {key}");
    }
    let activity = service["activity"].as_object().expect("activity");
    assert!(activity.contains_key("activeHttp"));
    assert!(activity.contains_key("activeWebSockets"));

    // Per-site TS-compat management route exposes the same DTO.
    let site_status = get(dashboard_port, &format!("/api/sites/{uid}/status.json"));
    assert_eq!(site_status.status, 200);
    let site_dto = site_status.json();
    assert_eq!(site_dto["uid"], json!(uid));
    assert!(site_dto["host"].is_string());
    assert!(site_dto["kind"].is_string());
    assert!(site_dto["persistence"].is_string());
    assert!(site_dto["capabilities"].is_object());

    // Trust instructions cover every baseline platform and escape console URLs.
    let trust = get(dashboard_port, "/trust");
    assert_eq!(trust.status, 200);
    let trust_body = trust.text();
    for section in ["iOS", "Android", "macOS", "Linux", "Windows"] {
        assert!(trust_body.contains(&format!("<h2>{section}</h2>")), "missing {section}");
    }
    assert!(trust_body.contains("href=\"/ca.crt\""));

    // CA certificate downloads as PEM.
    let ca = get(dashboard_port, "/ca.crt");
    assert_eq!(ca.status, 200);
    assert!(ca.text().contains("-----BEGIN CERTIFICATE-----"));

    env.run_ok(&["daemon:stop"]);
}

fn seed_record(env: &TempEnv, uid: &str, value: serde_json::Value) {
    std::fs::create_dir_all(env.registry_dir()).expect("registry dir");
    std::fs::write(env.registry_dir().join(format!("{uid}.json")), value.to_string())
        .expect("seed record");
}

#[test]
fn site_panel_routes_follow_ts_contract_and_method_guards() {
    let env = TempEnv::new();
    let dashboard_port = free_port();
    write_machine_config(&env, dashboard_port);
    let static_root = env.root().join("site");
    std::fs::create_dir_all(&static_root).expect("site dir");
    std::fs::write(static_root.join("index.html"), "static home").expect("home");
    let panel_listen_port = free_port();
    let uid = "2".repeat(32);
    seed_record(
        &env,
        &uid,
        json!({
            "uid": uid,
            "kind": "static",
            "persistence": "persistent",
            "id": "panel-site",
            "cwd": static_root,
            "path": "/",
            "static": {"dir": static_root},
            "listen": {"protocol": "http", "address": "127.0.0.1", "port": panel_listen_port},
            "generation": 1,
            "createdAt": "2026-01-01T00:00:00.000Z"
        }),
    );

    start_daemon(&env);
    assert!(wait_port(dashboard_port, Duration::from_secs(5)));
    assert!(wait_port(panel_listen_port, Duration::from_secs(5)));

    // Per-site panel shell on the dashboard prefix, served by the proxy listener.
    let panel = get(panel_listen_port, "/__rpx__/");
    assert_eq!(panel.status, 200);
    let panel_body = panel.text();
    assert!(panel_body.contains("id=\"detail-container\""));
    // Legacy probe marker retained as an invisible comment.
    assert!(panel_body.contains("rpx · "));

    // Per-site status DTO.
    let status = get(panel_listen_port, "/__rpx__/status.json");
    assert_eq!(status.status, 200);
    let dto = status.json();
    assert_eq!(dto["uid"], json!(uid));
    assert!(dto["host"].is_string());
    assert!(dto["capabilities"].is_object());

    // Process resources: no live process for a sleeping record → 409.
    let resources = get(panel_listen_port, "/__rpx__/resources.json");
    assert_eq!(resources.status, 409);

    // GET /deps stays 405 ("POST required"); POST without the CSRF header 403.
    let deps = get(panel_listen_port, "/__rpx__/deps");
    assert_eq!(deps.status, 405);
    let deps_post = post(panel_listen_port, "/__rpx__/deps");
    assert_eq!(deps_post.status, 403);

    // Lifecycle action guards: wrong method, missing CSRF header, unknown verb.
    let action_get = get(panel_listen_port, "/__rpx__/action/start");
    assert_eq!(action_get.status, 405);
    let action_post = post(panel_listen_port, "/__rpx__/action/start");
    assert_eq!(action_post.status, 403);
    let unknown = post(panel_listen_port, "/__rpx__/action/bogus");
    assert_eq!(unknown.status, 404);

    env.run_ok(&["daemon:stop"]);
}

fn post_json(port: u16, path: &str, action_header: bool, body: &str) -> common::HttpResponse {
    let header = if action_header { "X-RPX-Action: 1\r\n" } else { "" };
    http_request(
        port,
        &format!(
            "POST {path} HTTP/1.1\r\nHost: localhost\r\n{header}Content-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        ),
    )
}

#[test]
fn dependency_post_edits_persist_across_console_and_site_panel() {
    let env = TempEnv::new();
    let dashboard_port = free_port();
    write_machine_config(&env, dashboard_port);
    std::fs::create_dir_all(env.root().join("app")).expect("app");
    let up1 = free_port();
    let up2 = free_port();
    let target_uid = register_service(&env, "dep-target", up1);
    let uid = register_service(&env, "dep-consumer", up2);

    // A managed record with a dedicated listener exposes the site-scoped panel
    // route `/__rpx__/deps` through the proxy listener.
    let panel_uid = "3".repeat(32);
    let panel_listen_port = free_port();
    let panel_upstream = free_port();
    seed_record(
        &env,
        &panel_uid,
        json!({
            "uid": panel_uid,
            "kind": "managed",
            "persistence": "persistent",
            "id": "dep-panel",
            "cwd": env.root().join("app"),
            "path": "/",
            "command": ["python3", "-m", "http.server", panel_upstream.to_string()],
            "upstream_port": panel_upstream,
            "listen": {"protocol": "https", "address": "127.0.0.1", "port": panel_listen_port},
            "generation": 1,
            "createdAt": "2026-01-01T00:00:00.000Z"
        }),
    );

    start_daemon(&env);
    assert!(wait_port(dashboard_port, Duration::from_secs(5)));
    assert!(wait_port(panel_listen_port, Duration::from_secs(5)));

    let route = format!("/api/sites/{uid}/deps");
    let no_header =
        post_json(dashboard_port, &route, false, r#"{"alias":"api","selector":"id:dep-target"}"#);
    assert_eq!(no_header.status, 403);
    assert!(no_header.text().contains("missing x-rpx-action header"));

    let bad_alias = post_json(
        dashboard_port,
        &route,
        true,
        r#"{"alias":"bad alias","selector":"id:dep-target"}"#,
    );
    assert_eq!(bad_alias.status, 400);
    assert_eq!(bad_alias.json()["error"], "invalid dependency alias");

    let config_sel =
        post_json(dashboard_port, &route, true, r#"{"alias":"api","selector":"config:foo#bar"}"#);
    assert_eq!(config_sel.status, 400);
    assert!(config_sel.text().contains("config: imports are registered with the CLI"));

    let missing_uid = post_json(
        dashboard_port,
        &route,
        true,
        r#"{"alias":"api","selector":"00000000000000000000000000000000"}"#,
    );
    assert_eq!(missing_uid.status, 400);
    assert!(missing_uid.text().contains("could not be resolved"));

    let added =
        post_json(dashboard_port, &route, true, r#"{"alias":"api","selector":"id:dep-target"}"#);
    assert_eq!(added.status, 200, "{}", added.text());
    assert_eq!(added.json(), json!({"ok": true, "changed": true}));
    let record_path = env.registry_dir().join(format!("{uid}.json"));
    let stored: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string(&record_path).expect("record"))
            .expect("record json");
    assert_eq!(stored["generation"], 2);
    assert_eq!(stored["dependsOn"], json!([{"uid": target_uid, "alias": "api"}]));
    assert_eq!(stored["dependsOnSelector"], json!([]));

    // Re-saving the same edge is a no-op and must not bump generation.
    let repeat =
        post_json(dashboard_port, &route, true, r#"{"alias":"api","selector":"id:dep-target"}"#);
    assert_eq!(repeat.status, 200);
    assert_eq!(repeat.json(), json!({"ok": true, "changed": false}));
    let stored: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string(&record_path).expect("record"))
            .expect("record json");
    assert_eq!(stored["generation"], 2);

    // Removing the alias clears the edge and bumps generation again.
    let removed = post_json(dashboard_port, &route, true, r#"{"alias":"api","selector":""}"#);
    assert_eq!(removed.status, 200, "{}", removed.text());
    assert_eq!(removed.json(), json!({"ok": true, "changed": true}));
    let stored: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string(&record_path).expect("record"))
            .expect("record json");
    assert_eq!(stored["generation"], 3);
    assert_eq!(stored["dependsOn"], json!([]));

    // Site-scoped panel route performs the same edit for its own uid.
    let panel_body = r#"{"alias":"api","selector":"id:dep-target"}"#;
    let panel_add = common::https_request(
        panel_listen_port,
        "localhost",
        &env.ssl_dir().join("rpx-root-ca.crt"),
        &format!(
            "POST /__rpx__/deps HTTP/1.1\r\nHost: localhost\r\nX-RPX-Action: 1\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{panel_body}",
            panel_body.len()
        ),
    )
    .expect("panel deps POST");
    assert_eq!(panel_add.status, 200, "{}", panel_add.text());
    assert_eq!(panel_add.json(), json!({"ok": true, "changed": true}));
    let panel_record_path = env.registry_dir().join(format!("{panel_uid}.json"));
    let panel_stored: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string(&panel_record_path).expect("record"))
            .expect("record json");
    assert_eq!(panel_stored["generation"], 2);
    assert_eq!(panel_stored["dependsOn"], json!([{"uid": target_uid, "alias": "api"}]));

    env.run_ok(&["daemon:stop"]);
}

#[test]
fn on_demand_web_service_serves_boot_panel_and_starting_splash_then_app() {
    let env = TempEnv::new();
    let dashboard_port = free_port();
    write_machine_config(&env, dashboard_port);
    let app_dir = env.root().join("slow-app");
    std::fs::create_dir_all(&app_dir).expect("app dir");
    let upstream_port = free_port();
    let script = app_dir.join("server.py");
    std::fs::write(
        &script,
        format!(
            "import time\nfrom http.server import BaseHTTPRequestHandler, HTTPServer\n\ntime.sleep(1.2)\n\nclass H(BaseHTTPRequestHandler):\n    def do_GET(self):\n        body = b'slow-app-ok'\n        self.send_response(200)\n        self.send_header('Content-Type', 'text/plain')\n        self.send_header('Content-Length', str(len(body)))\n        self.end_headers()\n        self.wfile.write(body)\n    def log_message(self, *args):\n        pass\n\nHTTPServer(('127.0.0.1', {upstream_port}), H).serve_forever()\n"
        ),
    )
    .expect("script");
    let listen_port = free_port();
    let registered = env.run_json(&[
        "register",
        "--skip-spawn",
        "--json",
        "--id",
        "slow-web",
        "--cwd",
        app_dir.to_str().expect("cwd"),
        "--listen-port",
        &listen_port.to_string(),
        "--listen-protocol",
        "https",
        "--",
        "python3",
        script.to_str().expect("script"),
    ]);
    let splash_uid = registered["uid"].as_str().expect("uid").to_owned();
    start_daemon(&env);
    assert!(wait_port(dashboard_port, Duration::from_secs(5)));
    assert!(wait_port(listen_port, Duration::from_secs(5)));
    let ca_cert = env.ssl_dir().join("rpx-root-ca.crt");

    // Browser navigation (Accept: text/html) gets the 200 boot-mode panel with
    // the original path as returnTo while the background boot is running.
    let boot = common::https_request(
        listen_port,
        "localhost",
        &ca_cert,
        "GET /hello?x=1 HTTP/1.1\r\nHost: localhost\r\nAccept: text/html\r\nConnection: close\r\n\r\n",
    )
    .expect("boot panel");
    assert_eq!(boot.status, 200, "{}", boot.text());
    let boot_body = boot.text();
    assert!(boot_body.contains("id=\"boot-banner\""), "{boot_body}");
    assert!(boot_body.contains("\"returnTo\":\"/hello?x=1\""), "{boot_body}");

    // A non-HTML request during the same boot gets the 503 starting splash.
    let starting = common::https_request(
        listen_port,
        "localhost",
        &ca_cert,
        "GET /hello HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
    )
    .expect("starting splash");
    assert_eq!(starting.status, 503);
    assert_eq!(starting.header("retry-after"), Some("2"));
    // `site.host` falls back to the uid for a listener-only definition.
    assert!(starting.text().contains(&format!("Starting {splash_uid}")), "{}", starting.text());

    // Status endpoint reports the booting state for polling panels.
    let poll = common::https_request(
        listen_port,
        "localhost",
        &ca_cert,
        "GET /__rpx__/status.json HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
    )
    .expect("status");
    assert_eq!(poll.status, 200);
    let state = poll.json()["state"].as_str().unwrap_or("").to_owned();
    assert!(state == "starting" || state == "running", "unexpected state {state}");

    // Once the child port is discovered the request proxies to the app.
    let deadline = std::time::Instant::now() + Duration::from_secs(8);
    let mut served = false;
    while std::time::Instant::now() < deadline {
        if let Ok(response) = common::https_request(
            listen_port,
            "localhost",
            &ca_cert,
            "GET /hello HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
        ) && response.status == 200
            && response.text() == "slow-app-ok"
        {
            served = true;
            break;
        }
        std::thread::sleep(Duration::from_millis(150));
    }
    assert!(served, "on-demand managed service did not become reachable");
    let status = common::https_request(
        listen_port,
        "localhost",
        &ca_cert,
        "GET /__rpx__/status.json HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
    )
    .expect("status")
    .json();
    assert_eq!(status["state"], "running");
    assert_eq!(status["ports"]["PORT"], json!(upstream_port), "{status}");
    let uid = status["uid"].as_str().expect("uid").to_owned();
    let resource_now = common::https_request(
        listen_port,
        "localhost",
        &ca_cert,
        "GET /__rpx__/resources.json HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
    )
    .expect("resources");
    assert_eq!(resource_now.status, 200);
    assert!(resource_now.json().get("rootPid").is_some());

    // Dashboard lifecycle actions: stop -> sleeping, start -> running,
    // restart -> running again; resources returns 409 while stopped.
    let action = |verb: &str| -> common::HttpResponse {
        common::https_request(
            listen_port,
            "localhost",
            &ca_cert,
            &format!(
                "POST /__rpx__/action/{verb} HTTP/1.1\r\nHost: localhost\r\nX-RPX-Action: 1\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
            ),
        )
        .expect("action")
    };
    let stopped = action("stop");
    assert_eq!(stopped.status, 200, "{}", stopped.text());
    assert_eq!(stopped.json(), json!({"ok": true}));
    let stopped_status = common::https_request(
        listen_port,
        "localhost",
        &ca_cert,
        "GET /__rpx__/status.json HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
    )
    .expect("status")
    .json();
    assert_eq!(stopped_status["uid"], json!(uid));
    assert_eq!(stopped_status["state"], "sleeping");
    assert_eq!(stopped_status["pid"], serde_json::Value::Null);
    let stopped_resources = common::https_request(
        listen_port,
        "localhost",
        &ca_cert,
        "GET /__rpx__/resources.json HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
    )
    .expect("resources");
    assert_eq!(stopped_resources.status, 409);

    let started = action("start");
    assert_eq!(started.status, 200, "{}", started.text());
    let restarted = action("restart");
    assert_eq!(restarted.status, 200, "{}", restarted.text());
    let running_status = common::https_request(
        listen_port,
        "localhost",
        &ca_cert,
        "GET /__rpx__/status.json HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
    )
    .expect("status")
    .json();
    assert_eq!(running_status["state"], "running");
    assert_eq!(running_status["ports"]["PORT"], json!(upstream_port), "{running_status}");

    env.run_ok(&["daemon:stop"]);
}

#[test]
fn failed_on_demand_boot_renders_failed_splash_and_boot_panel_error() {
    let env = TempEnv::new();
    let dashboard_port = free_port();
    write_machine_config(&env, dashboard_port);
    let app_dir = env.root().join("bad-app");
    std::fs::create_dir_all(&app_dir).expect("app dir");
    let script = app_dir.join("bad.py");
    std::fs::write(
        &script,
        "import sys, time\nprint('booting bad app', flush=True)\ntime.sleep(0.2)\nprint('boom-dev-server', file=sys.stderr, flush=True)\nsys.exit(3)\n",
    )
    .expect("script");
    let listen_port = free_port();
    env.run_json(&[
        "register",
        "--skip-spawn",
        "--json",
        "--id",
        "bad-web",
        "--cwd",
        app_dir.to_str().expect("cwd"),
        "--listen-port",
        &listen_port.to_string(),
        "--listen-protocol",
        "https",
        "--",
        "python3",
        script.to_str().expect("script"),
    ]);
    start_daemon(&env);
    assert!(wait_port(dashboard_port, Duration::from_secs(5)));
    assert!(wait_port(listen_port, Duration::from_secs(5)));
    let ca_cert = env.ssl_dir().join("rpx-root-ca.crt");

    // First request kicks off the async boot.
    let first = common::https_request(
        listen_port,
        "localhost",
        &ca_cert,
        "GET / HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
    )
    .expect("first");
    assert_eq!(first.status, 503);

    // Wait for the failure to be recorded in the status DTO.
    let deadline = std::time::Instant::now() + Duration::from_secs(8);
    let mut failed_status = None;
    while std::time::Instant::now() < deadline {
        let status = common::https_request(
            listen_port,
            "localhost",
            &ca_cert,
            "GET /__rpx__/status.json HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
        )
        .expect("status")
        .json();
        if status["state"] == "failed" {
            failed_status = Some(status);
            break;
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    let failed_status = failed_status.expect("failed state not reported");
    assert!(
        failed_status["error"]
            .as_str()
            .is_some_and(|error| error.contains("exited") || !error.is_empty()),
        "missing failure error: {failed_status}"
    );

    // A non-HTML request gets the 502 failure splash with the captured log tail.
    let failed = common::https_request(
        listen_port,
        "localhost",
        &ca_cert,
        "GET / HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
    )
    .expect("failed splash");
    assert_eq!(failed.status, 502, "{}", failed.text());
    let failed_body = failed.text();
    assert!(failed_body.contains("failed to start"), "{failed_body}");
    // Baseline `bindDedicated` passes `logTail: ''`, so the splash says the log
    // was not surfaced rather than echoing stderr.
    assert!(failed_body.contains("No output was captured."), "{failed_body}");

    // Wait for the retry to fail again, then request the HTML boot panel: it
    // carries the failed state and error in its bootstrap data.
    let deadline = std::time::Instant::now() + Duration::from_secs(8);
    let mut boot_panel = None;
    while std::time::Instant::now() < deadline {
        let response = common::https_request(
            listen_port,
            "localhost",
            &ca_cert,
            "GET / HTTP/1.1\r\nHost: localhost\r\nAccept: text/html\r\nConnection: close\r\n\r\n",
        )
        .expect("boot panel");
        let body = response.text();
        if body.contains("id=\"boot-banner\"") && body.contains("\"state\":\"failed\"") {
            boot_panel = Some(body);
            break;
        }
        std::thread::sleep(Duration::from_millis(150));
    }
    let boot_panel = boot_panel.expect("failed boot panel not rendered");
    // The panel carries the failure in its bootstrap DTO and streams the log
    // over `/log`; the baseline wording is what the user sees here.
    assert!(
        boot_panel.contains("process exited with code 3 before becoming ready"),
        "{boot_panel}"
    );

    env.run_ok(&["daemon:stop"]);
}
