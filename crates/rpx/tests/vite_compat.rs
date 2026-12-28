#![allow(
    clippy::expect_used,
    clippy::unwrap_used,
    clippy::too_many_lines,
    clippy::too_many_arguments,
    clippy::needless_pass_by_value,
    clippy::similar_names,
    clippy::uninlined_format_args,
    clippy::manual_assert_eq,
    clippy::bool_comparison,
    clippy::needless_raw_string_hashes
)]
mod common;

use std::path::Path;
use std::process::Command;
use std::time::{Duration, Instant};

use common::{TempEnv, free_port, http_request, https_request, wait_port};
use serde_json::{Value, json};

struct DaemonCleanup<'a> {
    env: &'a TempEnv,
}

impl Drop for DaemonCleanup<'_> {
    fn drop(&mut self) {
        if self.env.rpx_dir().join("daemon.pid").is_file() {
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

fn start_daemon(env: &TempEnv, dashboard_port: u16) {
    write_machine_config(env, dashboard_port);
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
    assert!(
        String::from_utf8_lossy(&output.stdout).contains("rpx daemon started"),
        "{}",
        String::from_utf8_lossy(&output.stdout)
    );
    assert!(wait_port(dashboard_port, Duration::from_secs(5)));
}

fn dashboard_status(dashboard_port: u16, id: &str) -> Value {
    let response = http_request(
        dashboard_port,
        "GET /status.json HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
    );
    assert_eq!(response.status, 200);
    let status = response.json();
    status["services"]
        .as_array()
        .expect("services")
        .iter()
        .find(|service| service["id"] == id)
        .cloned()
        .unwrap_or_else(|| panic!("service {id} missing from {status}"))
}

fn write_vite_like_server(path: &Path) {
    std::fs::write(
        path,
        r#"import http.server, sys
port = int(sys.argv[1])
class Handler(http.server.BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass
    def do_GET(self):
        if self.path.startswith('/@vite/client'):
            body = b'const wsToken = "fixed-port-token";\n'
            content_type = 'text/javascript'
        else:
            body = b'<!doctype html><script type="module" src="/@vite/client"></script><div id="app">VITE_FIXED_PORT_OK</div>'
            content_type = 'text/html'
        self.send_response(200)
        self.send_header('Content-Type', content_type)
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)
http.server.ThreadingHTTPServer(('127.0.0.1', port), Handler).serve_forever()
"#,
    )
    .expect("write vite-like server");
}

/// Regression for a Vite-style dev server that ignores `PORT`/`RPX_PORT` and binds
/// its own fixed port. The runtime must discover the actual HTTP listener and
/// proxy HTTPS + static/module requests through the dedicated listener, and
/// stopping/restarting must re-discover the port.
#[test]
fn fixed_port_vite_like_dev_server_is_reachable_and_restartable() {
    let env = TempEnv::new();
    let dashboard_port = free_port();
    let listener_port = free_port();
    let upstream_port = free_port();
    start_daemon(&env, dashboard_port);
    let _cleanup = DaemonCleanup { env: &env };

    let script = env.root().join("vite-like.py");
    write_vite_like_server(&script);
    let upstream_text = upstream_port.to_string();
    let listener_text = listener_port.to_string();
    let script_text = script.to_string_lossy().into_owned();
    let started = env.run_json(&[
        "start",
        "--id",
        "vite-like",
        "--listen-port",
        &listener_text,
        "--json",
        "--",
        "python3",
        &script_text,
        &upstream_text,
    ]);
    assert_eq!(started["ok"], true, "{started}");
    assert_eq!(started["publicUrl"], format!("https://127.0.0.1:{listener_port}"), "{started}");
    // The dedicated listener binds loopback, so there is no second local URL.
    assert_eq!(started["localUrl"], Value::Null, "{started}");

    let status = dashboard_status(dashboard_port, "vite-like");
    assert_eq!(status["state"], "running", "{status}");
    // The TS DTO exposes the child's ports as the `ports` map (keyed by the
    // route's `portEnv`); `resolvedPort` belongs to the listener entry only.
    assert_eq!(status["ports"]["PORT"], json!(upstream_port), "{status}");
    // `hostOf` prefers the listener's public host over the uid.
    assert_eq!(status["host"], json!(format!("127.0.0.1:{listener_port}")), "{status}");
    let ca = env.ssl_dir().join("rpx-root-ca.crt");
    let request = "GET / HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n";
    let response = https_request(listener_port, "127.0.0.1", &ca, request).expect("https site");
    assert_eq!(response.status, 200);
    assert!(response.text().contains("VITE_FIXED_PORT_OK"), "{}", response.text());
    let client = https_request(
        listener_port,
        "127.0.0.1",
        &ca,
        "GET /@vite/client HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n",
    )
    .expect("vite client");
    assert_eq!(client.status, 200);
    assert!(client.text().contains("fixed-port-token"));

    let stopped = env.run_json(&["stop", "vite-like", "--json"]);
    // Manage verbs echo the pre-action view, like the baseline.
    assert_eq!(stopped["state"], "running", "{stopped}");
    let restarted = env.run_json(&["restart", "vite-like", "--json"]);
    assert_eq!(restarted["ok"], true, "{restarted}");
    assert_eq!(restarted["publicUrl"], format!("https://127.0.0.1:{listener_port}"), "{restarted}");
    assert_eq!(restarted["localUrl"], Value::Null, "{restarted}");
    let status = dashboard_status(dashboard_port, "vite-like");
    assert_eq!(status["state"], "running", "{status}");
    // The TS DTO exposes the child's ports as the `ports` map (keyed by the
    // route's `portEnv`); `resolvedPort` belongs to the listener entry only.
    assert_eq!(status["ports"]["PORT"], json!(upstream_port), "{status}");
    let response =
        https_request(listener_port, "127.0.0.1", &ca, request).expect("https site restart");
    assert_eq!(response.status, 200);
    assert!(response.text().contains("VITE_FIXED_PORT_OK"));
}

fn run_in_project(env: &TempEnv, project: &Path, args: &[&str]) -> Value {
    let output =
        env.command().current_dir(project).args(args).output().expect("run rpx in vite project");
    assert!(
        output.status.success(),
        "rpx {args:?} failed\nstdout:\n{}\nstderr:\n{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    serde_json::from_slice(&output.stdout).unwrap_or_else(|error| {
        panic!(
            "invalid JSON from rpx {args:?}: {error}\n{}",
            String::from_utf8_lossy(&output.stdout)
        )
    })
}

fn wait_site_ok(port: u16, ca: &Path, needle: &str, timeout: Duration) -> String {
    let deadline = Instant::now() + timeout;
    let mut last = String::new();
    while Instant::now() < deadline {
        if let Ok(response) = https_request(
            port,
            "127.0.0.1",
            ca,
            "GET / HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n",
        ) && response.status == 200
            && response.text().contains(needle)
        {
            return response.text();
        }
        last = format!("{last} (waiting for {needle})");
        std::thread::sleep(Duration::from_millis(100));
    }
    panic!("site on {port} did not serve {needle} within timeout: {last}");
}

struct RestoreFile {
    path: std::path::PathBuf,
    contents: Vec<u8>,
}

impl Drop for RestoreFile {
    fn drop(&mut self) {
        let _ = std::fs::write(&self.path, &self.contents);
    }
}

/// Full real-Vite regression. Kept behind `#[ignore]` because it installs Vite
/// and runs a build; the CI `vite-e2e` job and `just vite-e2e` execute it.
/// Set `RPX_VITE_PROJECT` to test an external project, otherwise the checked-in
/// fixture under `tests/fixtures/vite-project` is used.
#[test]
#[ignore = "runs npm ci + a full Vite dev/build/preview cycle; use `just vite-e2e`"]
fn vite_real_project_config_start_hmr_stop_restart_build_preview() {
    let project = std::env::var_os("RPX_VITE_PROJECT").map_or_else(
        || {
            std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))
                .join("../../tests/fixtures/vite-project")
        },
        std::path::PathBuf::from,
    );
    if !project.join("node_modules/.bin/vite").exists() {
        let install = Command::new("npm")
            .args(["ci", "--no-audit", "--no-fund"])
            .current_dir(&project)
            .status()
            .expect("run npm ci for the Vite fixture");
        assert!(install.success(), "npm ci failed in {project:?}");
    }
    assert!(project.join("node_modules/.bin/vite").exists(), "Vite not installed in {project:?}");
    let env = TempEnv::new();
    let dashboard_port = free_port();
    start_daemon(&env, dashboard_port);
    let _cleanup = DaemonCleanup { env: &env };
    let ca = env.ssl_dir().join("rpx-root-ca.crt");
    let vite_port = free_port();
    let vite_listener_start = free_port();
    let config_path = env.root().join("vite.config.yaml");
    std::fs::write(
        &config_path,
        format!(
            "sites:\n  - ref: vite\n    id: vite-real\n    cwd: {cwd}\n    command: [npm, run, dev, --, --host, 127.0.0.1, --port, \"{vite_port}\"]\n    listen:\n      protocol: https\n      address: 127.0.0.1\n      port: auto\n    listenPortStart: {vite_listener_start}\n",
            cwd = serde_json::to_string(&project.to_string_lossy()).expect("cwd json"),
        ),
    )
    .expect("write config");
    let started = run_in_project(
        &env,
        &project,
        &["start", "--config", config_path.to_str().expect("config"), "--ref", "vite", "--json"],
    );
    let row = &started[0];
    assert_eq!(row["ok"], true, "{started}");
    let local_url = row["publicUrl"]
        .as_str()
        .or_else(|| row["localUrl"].as_str())
        .unwrap_or_else(|| panic!("publicUrl/localUrl missing: {started}"));
    let listener_port: u16 = local_url
        .rsplit(':')
        .next()
        .and_then(|port| port.parse().ok())
        .unwrap_or_else(|| panic!("parse listener port from {local_url}"));
    let status = dashboard_status(dashboard_port, "vite-real");
    assert_eq!(status["state"], "running", "{status}");
    assert_eq!(status["ports"]["PORT"], json!(vite_port), "{status}");
    assert!(
        wait_site_ok(listener_port, &ca, "/@vite/client", Duration::from_secs(15))
            .contains("/src/main.js")
    );
    let client = https_request(
        listener_port,
        "127.0.0.1",
        &ca,
        "GET /@vite/client HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n",
    )
    .expect("vite client");
    assert_eq!(client.status, 200);
    let client_js = client.text();
    let token_start = client_js.find("const wsToken = \"").expect("wsToken") + 16;
    let token_end = client_js[token_start..].find('"').expect("token end") + token_start;
    let ws_url =
        format!("wss://127.0.0.1:{listener_port}/?token={}", &client_js[token_start..token_end]);
    let main_js = https_request(
        listener_port,
        "127.0.0.1",
        &ca,
        "GET /src/main.js HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n",
    )
    .expect("main js");
    assert_eq!(main_js.status, 200);
    assert!(main_js.text().contains("vite-e2e-main"));

    let main_path = project.join("src/main.js");
    let _restore = RestoreFile {
        path: main_path.clone(),
        contents: std::fs::read(&main_path).expect("read main.js"),
    };
    let hmr_script = r#"
const fs = require('fs');
const ws = new WebSocket(process.env.RPX_WS_URL, 'vite-hmr');
let connected = false;
const timer = setTimeout(() => { console.log('timeout', connected); process.exit(2); }, 8000);
ws.onopen = () => setTimeout(() => fs.appendFileSync(process.env.RPX_MAIN_JS, '\nconsole.log("hmr-probe");\n'), 300);
ws.onmessage = (event) => {
  const message = JSON.parse(event.data);
  if (message.type === 'connected') connected = true;
  if (message.type === 'update' || message.type === 'full-reload') {
    clearTimeout(timer);
    console.log('hmr-ok', connected, message.type);
    ws.close();
    process.exit(connected ? 0 : 1);
  }
};
ws.onerror = () => process.exit(3);
"#;
    let output = Command::new("node")
        .arg("-e")
        .arg(hmr_script)
        .env("RPX_WS_URL", &ws_url)
        .env("RPX_MAIN_JS", &main_path)
        .env("NODE_TLS_REJECT_UNAUTHORIZED", "0")
        .output()
        .expect("run node hmr client");
    assert!(
        output.status.success(),
        "HMR failed: stdout={} stderr={}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    assert!(
        String::from_utf8_lossy(&output.stdout).contains("hmr-ok true"),
        "{}",
        String::from_utf8_lossy(&output.stdout)
    );

    let stopped = run_in_project(&env, &project, &["stop", "vite-real", "--json"]);
    assert_eq!(stopped["ok"], true, "{stopped}");
    // The CLI row deliberately reports the state seen *before* the control
    // request (baseline parity); verify the actual daemon state separately.
    let stopped_status = dashboard_status(dashboard_port, "vite-real");
    assert_eq!(stopped_status["state"], "sleeping", "{stopped_status}");

    // A browser navigation while sleeping gets the boot-mode panel immediately
    // and wakes the real Vite child asynchronously; port discovery then makes
    // the app reachable without any explicit start.
    let wake = https_request(
        listener_port,
        "127.0.0.1",
        &ca,
        "GET / HTTP/1.1\r\nHost: 127.0.0.1\r\nAccept: text/html\r\nConnection: close\r\n\r\n",
    )
    .expect("wake boot panel");
    assert_eq!(wake.status, 200, "{}", wake.text());
    assert!(wake.text().contains("id=\"boot-banner\""), "{}", wake.text());
    wait_site_ok(listener_port, &ca, "/@vite/client", Duration::from_secs(15));
    let status = dashboard_status(dashboard_port, "vite-real");
    assert_eq!(status["state"], "running", "{status}");
    assert_eq!(status["ports"]["PORT"], json!(vite_port), "{status}");

    let restarted = run_in_project(&env, &project, &["restart", "vite-real", "--json"]);
    assert_eq!(restarted["ok"], true, "{restarted}");
    wait_site_ok(listener_port, &ca, "/@vite/client", Duration::from_secs(15));

    let build = Command::new("npm")
        .args(["run", "build"])
        .current_dir(&project)
        .output()
        .expect("npm run build");
    assert!(build.status.success(), "build failed: {}", String::from_utf8_lossy(&build.stderr));
    assert!(project.join("dist/index.html").is_file());
    let preview_port = free_port();
    let preview_listener = free_port();
    let preview_port_text = preview_port.to_string();
    let preview_listener_text = preview_listener.to_string();
    let preview = run_in_project(
        &env,
        &project,
        &[
            "start",
            "--id",
            "vite-preview",
            "--listen-port",
            &preview_listener_text,
            "--json",
            "--",
            "npm",
            "run",
            "preview",
            "--",
            "--host",
            "127.0.0.1",
            "--port",
            &preview_port_text,
        ],
    );
    assert_eq!(preview["ok"], true, "{preview}");
    let html = wait_site_ok(preview_listener, &ca, "Vite E2E", Duration::from_secs(15));
    assert!(html.contains("/assets/"), "{html}");
    run_in_project(&env, &project, &["stop", "vite-preview", "--json"]);
    run_in_project(&env, &project, &["stop", "vite-real", "--json"]);
}
