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

use std::time::Duration;

use common::{
    ChildGuard, TempEnv, free_port, http_request, https_request, parse_response, wait_port,
};
use serde_json::json;

fn get(port: u16, host: &str, path: &str) -> common::HttpResponse {
    http_request(port, &format!("GET {path} HTTP/1.1\r\nHost: {host}\r\nConnection: close\r\n\r\n"))
}

fn get_https(port: u16, ca: &std::path::Path, host: &str, path: &str) -> common::HttpResponse {
    https_request(
        port,
        host,
        ca,
        &format!("GET {path} HTTP/1.1\r\nHost: {host}\r\nConnection: close\r\n\r\n"),
    )
    .expect("https request")
}

#[test]
fn gateway_serves_http_redirects_https_static_proxy_auth_redirect_acme_and_tls() {
    let env = TempEnv::new();
    let sites_dir = env.root().join("sites.d");
    std::fs::create_dir_all(&sites_dir).expect("sites dir");
    let site = env.root().join("site");
    std::fs::create_dir_all(site.join("assets")).expect("site dir");
    std::fs::write(site.join("index.html"), "home page").expect("index");
    std::fs::create_dir_all(site.join("about")).expect("about dir");
    std::fs::write(site.join("about/index.html"), "about page").expect("about");
    std::fs::write(site.join("assets/app.txt"), "asset").expect("asset");
    let acme = env.root().join("acme");
    std::fs::create_dir_all(&acme).expect("acme dir");
    // Baseline contract: the webroot maps to `/.well-known/acme-challenge/`,
    // so the token file is flat: `<webroot>/<token>`.
    std::fs::write(acme.join("token123"), "challenge-token").expect("challenge");

    let site_str = site.to_str().expect("site path");
    let acme_str = acme.to_str().expect("acme path");
    std::fs::write(
        sites_dir.join("00-app.json"),
        json!({
            "onDemandTls": {"enabled": true, "allowedSuffixes": [" Test ", "test", "localhost"]},
            "acmeChallengeWebroot": acme_str,
            "originGuard": {"header": "X-RPX-Token", "value": "secret", "hosts": ["Guarded.Test"]},
            "proxies": [
                {"id": "site", "to": "app.test", "path": "/", "static": {"dir": site_str}, "cleanUrls": true},
                {"id": "guarded", "to": "guarded.test", "path": "/", "static": site_str},
                {"id": "auth", "to": "auth.test", "path": "/", "static": site_str,
                 "auth": {"realm": "Team", "users": [{"username": "u", "password": "p"}]}},
                {"id": "redir", "to": "redir.test", "path": "/old",
                 "redirect": {"to": "example.test", "status": 302, "preservePath": true}},
                {"id": "reserved", "to": "app.test", "path": "/__rpx__", "static": site_str}
            ]
        })
        .to_string(),
    )
    .expect("fragment");
    std::fs::write(sites_dir.join("01-broken.json"), "{not json").expect("broken");
    std::fs::write(
        sites_dir.join("02-duplicate.json"),
        json!({"proxies": [
            {"id": "site", "to": "dup.test", "path": "/", "static": site_str},
            {"id": "other", "to": "dup.test", "path": "/", "static": site_str}
        ]})
        .to_string(),
    )
    .expect("duplicate");

    let http_port = free_port();
    let https_port = free_port();
    let mut command = env.command();
    command.args([
        "gateway",
        "--sites-dir",
        sites_dir.to_str().expect("sites"),
        "--http-port",
        &http_port.to_string(),
        "--https-port",
        &https_port.to_string(),
    ]);
    let _guard = ChildGuard::spawn(command);
    assert!(wait_port(http_port, Duration::from_secs(5)));
    assert!(wait_port(https_port, Duration::from_secs(5)));
    let ca = env.ssl_dir().join("rpx-root-ca.crt");
    assert!(ca.is_file(), "shared CA should be created");

    let redirect = get(http_port, "app.test", "/hello?x=1");
    assert_eq!(redirect.status, 308);
    assert_eq!(
        redirect.header("location").expect("location"),
        format!("https://app.test:{https_port}/hello?x=1")
    );
    let challenge = get(http_port, "app.test", "/.well-known/acme-challenge/token123");
    assert_eq!(challenge.status, 200);
    assert_eq!(challenge.text(), "challenge-token");
    assert_eq!(get(http_port, "app.test", "/.well-known/acme-challenge/missing").status, 404);

    let home = get_https(https_port, &ca, "app.test", "/");
    assert_eq!(home.status, 200);
    assert_eq!(home.text(), "home page");
    assert_eq!(get_https(https_port, &ca, "app.test", "/about").text(), "about page");
    let clean_redirect = get_https(https_port, &ca, "app.test", "/about.html");
    assert_eq!(clean_redirect.status, 301);
    assert_eq!(clean_redirect.header("location"), Some("/about"));
    assert_eq!(get_https(https_port, &ca, "app.test", "/assets/app.txt").text(), "asset");
    assert_eq!(get_https(https_port, &ca, "app.test", "/missing.txt").status, 404);
    assert_eq!(get_https(https_port, &ca, "app.test", "/__rpx__/api/status").status, 404);
    assert_eq!(get_https(https_port, &ca, "unknown.test", "/").status, 404);
    // Duplicate id in the later fragment is skipped; the remaining distinct route loads.
    assert_eq!(get_https(https_port, &ca, "dup.test", "/").status, 200);

    let guarded = get_https(https_port, &ca, "guarded.test", "/");
    assert_eq!(guarded.status, 403);
    let guarded_ok = https_request(
        https_port,
        "guarded.test",
        &ca,
        "GET / HTTP/1.1\r\nHost: guarded.test\r\nX-RPX-Token: secret\r\nConnection: close\r\n\r\n",
    )
    .expect("guarded");
    assert_eq!(guarded_ok.status, 200);

    let unauthorized = get_https(https_port, &ca, "auth.test", "/");
    assert_eq!(unauthorized.status, 401);
    assert_eq!(
        unauthorized.header("www-authenticate"),
        Some("Basic realm=\"Team\", charset=\"UTF-8\"")
    );
    let basic = base64::Engine::encode(&base64::engine::general_purpose::STANDARD, "u:p");
    let authorized = https_request(
        https_port,
        "auth.test",
        &ca,
        &format!(
            "GET / HTTP/1.1\r\nHost: auth.test\r\nAuthorization: Basic {basic}\r\nConnection: close\r\n\r\n"
        ),
    )
    .expect("auth");
    assert_eq!(authorized.status, 200);
    let wrong = https_request(
        https_port,
        "auth.test",
        &ca,
        "GET / HTTP/1.1\r\nHost: auth.test\r\nAuthorization: Basic dTp3cm9uZw==\r\nConnection: close\r\n\r\n",
    )
    .expect("auth");
    assert_eq!(wrong.status, 401);

    let redirected = get_https(https_port, &ca, "redir.test", "/old/path?q=1");
    assert_eq!(redirected.status, 302);
    assert_eq!(
        redirected.header("location").expect("location"),
        "https://example.test/old/path?q=1"
    );

    // On-demand TLS issues for routed hosts and configured suffixes, but rejects other SNI.
    assert!(get_https(https_port, &ca, "anything.test", "/").status == 404);
    assert!(
        https_request(
            https_port,
            "not-allowed.example",
            &ca,
            "GET / HTTP/1.1\r\nHost: not-allowed.example\r\nConnection: close\r\n\r\n"
        )
        .is_err()
    );
}

#[test]
fn gateway_http_only_serves_directly_and_reloads_fragments() {
    let env = TempEnv::new();
    let sites_dir = env.root().join("sites.d");
    std::fs::create_dir_all(&sites_dir).expect("sites");
    let site = env.root().join("site");
    std::fs::create_dir_all(&site).expect("site");
    std::fs::write(site.join("index.html"), "hello reload").expect("index");
    let port = free_port();
    let mut command = env.command();
    command.args([
        "gateway",
        "--sites-dir",
        sites_dir.to_str().expect("sites"),
        "--no-https",
        "--http-port",
        &port.to_string(),
        "--https-port",
        "0",
    ]);
    let _guard = ChildGuard::spawn(command);
    assert!(wait_port(port, Duration::from_secs(5)));
    let missing = get(port, "reload.test", "/");
    assert_eq!(missing.status, 404);
    assert!(missing.text().contains("no route"));

    let fragment = json!({"proxies": [
        {"id": "reload", "to": "reload.test", "path": "/", "static": site.to_str().expect("site")},
        {"id": "go", "to": "reload.test", "path": "/go", "redirect": "/"}
    ]});
    std::fs::write(sites_dir.join("reload.json"), fragment.to_string()).expect("fragment");
    let mut loaded = None;
    for _ in 0..60 {
        let response = get(port, "reload.test", "/");
        if response.status == 200 {
            loaded = Some(response);
            break;
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    let loaded = loaded.expect("fragment should reload within 2s refresh");
    assert_eq!(loaded.text(), "hello reload");
    let redirect = get(port, "reload.test", "/go?x=1");
    assert_eq!(redirect.status, 301);
    assert_eq!(redirect.header("location").expect("location"), "/");

    // HEAD returns headers without a body; POST is rejected for static routes.
    let head =
        http_request(port, "HEAD / HTTP/1.1\r\nHost: reload.test\r\nConnection: close\r\n\r\n");
    assert_eq!(head.status, 200);
    assert!(head.body.is_empty());
    assert_eq!(head.header("content-length"), Some("12"));
    let etag = loaded.header("etag").expect("static etag").to_owned();
    let range = http_request(
        port,
        "GET / HTTP/1.1\r\nHost: reload.test\r\nRange: bytes=0-4\r\nConnection: close\r\n\r\n",
    );
    assert_eq!(range.status, 206);
    assert_eq!(range.header("content-range"), Some("bytes 0-4/12"));
    assert_eq!(range.text(), "hello");
    let not_modified = http_request(
        port,
        &format!(
            "GET / HTTP/1.1\r\nHost: reload.test\r\nIf-None-Match: {etag}\r\nConnection: close\r\n\r\n"
        ),
    );
    assert_eq!(not_modified.status, 304);
    assert!(not_modified.body.is_empty());
    let post = http_request(
        port,
        "POST / HTTP/1.1\r\nHost: reload.test\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
    );
    assert_eq!(post.status, 405);
    assert_eq!(post.header("allow"), Some("GET, HEAD"));
}

#[test]
fn parse_response_handles_chunked_and_bad_requests() {
    let response = parse_response(
        b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nhello\r\n6\r\n world\r\n0\r\n\r\n",
    );
    assert_eq!(response.status, 200);
    assert_eq!(response.text(), "hello world");
    let env = TempEnv::new();
    let prompt = env.run_ok(&["--help"]);
    assert!(String::from_utf8_lossy(&prompt.stdout).contains("gateway"));
}

struct UpstreamGuard {
    stop: std::sync::Arc<std::sync::atomic::AtomicBool>,
    handle: Option<std::thread::JoinHandle<()>>,
}

impl Drop for UpstreamGuard {
    fn drop(&mut self) {
        self.stop.store(true, std::sync::atomic::Ordering::SeqCst);
        if let Some(handle) = self.handle.take() {
            let _ = handle.join();
        }
    }
}

fn spawn_upstream(body: &'static str) -> (u16, UpstreamGuard) {
    use std::io::{Read, Write};
    let listener = std::net::TcpListener::bind(("127.0.0.1", 0)).expect("bind upstream");
    let port = listener.local_addr().expect("addr").port();
    listener.set_nonblocking(true).expect("nonblocking");
    let stop = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    let flag = std::sync::Arc::clone(&stop);
    let handle = std::thread::spawn(move || {
        while !flag.load(std::sync::atomic::Ordering::SeqCst) {
            match listener.accept() {
                Ok((mut stream, _)) => {
                    stream.set_nonblocking(false).ok();
                    let mut buffer = [0u8; 2048];
                    let _ = stream.read(&mut buffer);
                    let response = format!(
                        "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.len()
                    );
                    let _ = stream.write_all(response.as_bytes());
                }
                Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                    std::thread::sleep(Duration::from_millis(10));
                }
                Err(_) => break,
            }
        }
    });
    (port, UpstreamGuard { stop, handle: Some(handle) })
}

#[test]
fn gateway_load_balances_from_arrays_and_drops_unhealthy_upstreams() {
    let env = TempEnv::new();
    let sites_dir = env.root().join("sites.d");
    std::fs::create_dir_all(&sites_dir).expect("sites dir");
    let (port_a, guard_a) = spawn_upstream("A");
    let (port_b, _guard_b) = spawn_upstream("B");
    std::fs::write(
        sites_dir.join("lb.json"),
        json!({"proxies": [{
            "id": "lb",
            "to": "lb.test",
            "path": "/",
            "from": [format!("http://127.0.0.1:{port_a}"), format!("http://127.0.0.1:{port_b}")],
            "loadBalancer": {
                "strategy": "round-robin",
                "healthCheck": {
                    "enabled": true,
                    "path": "/",
                    "interval": 150,
                    "timeout": 100,
                    "healthyThreshold": 1,
                    "unhealthyThreshold": 1
                }
            }
        }]})
        .to_string(),
    )
    .expect("fragment");
    let http_port = free_port();
    let mut command = env.command();
    command.args([
        "gateway",
        "--sites-dir",
        sites_dir.to_str().expect("sites"),
        "--http-port",
        &http_port.to_string(),
        "--no-https",
    ]);
    let _guard = ChildGuard::spawn(command);
    assert!(wait_port(http_port, Duration::from_secs(5)));

    let bodies: Vec<String> = (0..4).map(|_| get(http_port, "lb.test", "/").text()).collect();
    assert_eq!(bodies, vec!["A", "B", "A", "B"]);

    drop(guard_a);
    std::thread::sleep(Duration::from_millis(500));
    for _ in 0..4 {
        assert_eq!(get(http_port, "lb.test", "/").text(), "B");
    }
}
