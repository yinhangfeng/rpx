//! The management listener's `/open` entry: register a config site, then 302.
//!
//! The baseline keeps this project small on purpose — it never starts the
//! service, never waits for a port and never takes part in the auto-start
//! budget: the redirect lands on the site's own listener, where the existing
//! implicit wake path does the actual booting.

use std::path::{Path, PathBuf};
use std::sync::Arc;

use http::{Method, StatusCode};
use rpx_core::config_resolve::{
    ConfigResolveReport, ConfigSiteDefinition, ResolvedConfigSite, describe_config_sites,
    resolve_config_definitions,
};
use serde_json::json;

use crate::http_util::{RespBody, full_body, json_response};

/// Path the entry answers on.
pub(crate) const PROJECT_OPEN_PATH: &str = "/open";

/// Cacheable definitions of one project config (`config:resolve` input).
#[derive(Debug, Clone)]
pub(crate) struct Definitions {
    /// Absolute config path the definitions came from.
    pub(crate) config_path: String,
    /// Sites in config order.
    pub(crate) sites: Vec<ConfigSiteDefinition>,
}

/// A failure the baseline maps to one status code and a `{ ok, reason }` body.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct OpenFailure {
    /// One of the baseline's `ProjectViewErrorCode` values.
    pub(crate) code: &'static str,
    /// Optional human-readable message for the 400s that carry one.
    pub(crate) message: Option<String>,
}

impl OpenFailure {
    pub(crate) fn new(code: &'static str) -> Self {
        Self { code, message: None }
    }

    pub(crate) fn with_message(code: &'static str, message: impl Into<String>) -> Self {
        Self { code, message: Some(message.into()) }
    }

    /// Status the baseline answers for this code.
    pub(crate) fn status(&self) -> StatusCode {
        match self.code {
            "invalid-request" | "invalid-config" => StatusCode::BAD_REQUEST,
            "expired" => StatusCode::GONE,
            "unknown-service" => StatusCode::NOT_FOUND,
            "outside-project" => StatusCode::FORBIDDEN,
            "busy" => StatusCode::CONFLICT,
            "timeout" => StatusCode::GATEWAY_TIMEOUT,
            "failed" | "invalid-output" => StatusCode::BAD_GATEWAY,
            _ => StatusCode::SERVICE_UNAVAILABLE,
        }
    }
}

/// Everything `/open` needs from the daemon, injectable for tests.
pub(crate) trait OpenBackend: Send + Sync {
    /// Load the project config into cacheable definitions.
    fn load(&self, config: &Path) -> Result<Definitions, OpenFailure>;
    /// Resolve those definitions against the current registry.
    fn resolve(&self, definitions: &Definitions) -> Result<ConfigResolveReport, OpenFailure>;
    /// Write one config site's persistent definition without starting it.
    fn register(
        &self,
        config: &Path,
        reference: &str,
        scope_root: &Path,
    ) -> Result<(), OpenFailure>;
    /// Public and loopback URLs of a registered uid.
    fn urls(&self, uid: &str) -> (Option<String>, Option<String>);
}

/// `normalizeOpenTarget`: `Err` means refused, `Ok(None)` the site root.
pub(crate) fn normalize_open_target(value: Option<&str>) -> Result<Option<String>, OpenFailure> {
    let Some(value) = value else {
        return Ok(None);
    };
    if value.is_empty() {
        return Ok(None);
    }
    if value.chars().any(|ch| ch <= '\u{1f}' || ch == '\u{7f}') {
        return Err(OpenFailure::new("invalid-request"));
    }
    if !value.starts_with('/') || value.starts_with("//") || value.starts_with("/\\") {
        return Err(OpenFailure::new("invalid-request"));
    }
    Ok(Some(value.to_owned()))
}

/// Canonical absolute path, or `invalid-request` for anything that cannot be
/// a file path at all.
fn absolute_argument(value: &str) -> Result<PathBuf, OpenFailure> {
    if !Path::new(value).is_absolute()
        || value.len() > 4096
        || value.chars().any(|ch| ch <= '\u{1f}' || ('\u{7f}'..='\u{9f}').contains(&ch))
    {
        return Err(OpenFailure::new("invalid-request"));
    }
    Ok(PathBuf::from(value))
}

/// `resolveProjectConfigPath`: a missing file is still describable when its
/// directory exists (a config may be generated later); a missing parent is not.
pub(crate) fn resolve_config_path(value: &str) -> Result<PathBuf, OpenFailure> {
    let path = absolute_argument(value)?;
    match std::fs::canonicalize(&path) {
        Ok(canonical) => {
            let metadata =
                std::fs::metadata(&canonical).map_err(|_| OpenFailure::new("invalid-config"))?;
            if !metadata.is_file() {
                return Err(OpenFailure::new("invalid-config"));
            }
            Ok(canonical)
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            let parent = path.parent().ok_or_else(|| OpenFailure::new("invalid-config"))?;
            let canonical_parent =
                std::fs::canonicalize(parent).map_err(|_| OpenFailure::new("invalid-config"))?;
            let name = path.file_name().ok_or_else(|| OpenFailure::new("invalid-config"))?;
            Ok(canonical_parent.join(name))
        }
        Err(_) => Err(OpenFailure::new("invalid-config")),
    }
}

/// `inProjectRoot`: lexical containment, with `root` itself allowed.
pub(crate) fn in_project_root(root: &Path, candidate: &Path) -> bool {
    candidate.starts_with(root)
}

/// Run git in `directory` with a hard timeout; `None` on any failure.
pub(crate) fn git_output(directory: &Path, args: &[&str]) -> Option<String> {
    let mut child = std::process::Command::new("git")
        .arg("-C")
        .arg(directory)
        .args(args)
        .env("GIT_OPTIONAL_LOCKS", "0")
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null())
        .spawn()
        .ok()?;
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(2);
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                if !status.success() {
                    return None;
                }
                let output = child.wait_with_output().ok()?;
                if output.stdout.len() > 8192 {
                    return None;
                }
                return Some(String::from_utf8_lossy(&output.stdout).trim().to_owned());
            }
            Ok(None) if std::time::Instant::now() < deadline => {
                std::thread::sleep(std::time::Duration::from_millis(10));
            }
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
        }
    }
}

/// `describeProjectConfig` root: the explicit directory, else the git top level
/// of the config's directory, else that directory.
pub(crate) fn describe_root(config: &Path, explicit: Option<&str>) -> Result<PathBuf, OpenFailure> {
    if let Some(value) = explicit {
        if !Path::new(value).is_absolute() {
            return Err(OpenFailure::new("invalid-request"));
        }
        let canonical =
            std::fs::canonicalize(value).map_err(|_| OpenFailure::new("outside-project"))?;
        let metadata =
            std::fs::metadata(&canonical).map_err(|_| OpenFailure::new("outside-project"))?;
        if !metadata.is_dir() || !in_project_root(&canonical, config) {
            return Err(OpenFailure::new("outside-project"));
        }
        return Ok(canonical);
    }
    let directory = config.parent().unwrap_or_else(|| Path::new("/"));
    let discovered = git_output(directory, &["rev-parse", "--show-toplevel"])
        .filter(|value| Path::new(value).is_absolute());
    let candidate = discovered.map_or_else(|| directory.to_path_buf(), PathBuf::from);
    let canonical =
        std::fs::canonicalize(&candidate).map_err(|_| OpenFailure::new("unavailable"))?;
    if !in_project_root(&canonical, config) {
        return Err(OpenFailure::new("outside-project"));
    }
    Ok(canonical)
}

fn is_loopback_host(host: &str) -> bool {
    let bare = host.trim_start_matches('[').trim_end_matches(']');
    let bare = bare.split(':').next().unwrap_or(bare);
    matches!(bare, "localhost" | "::1")
        || bare.parse::<std::net::IpAddr>().is_ok_and(|address| address.is_loopback())
}

fn common_headers(response: &mut http::Response<RespBody>) {
    let headers = response.headers_mut();
    headers.insert(http::header::CACHE_CONTROL, http::HeaderValue::from_static("no-store"));
    headers.insert(http::header::REFERRER_POLICY, http::HeaderValue::from_static("no-referrer"));
    headers.insert(
        http::HeaderName::from_static("x-content-type-options"),
        http::HeaderValue::from_static("nosniff"),
    );
}

fn open_json(status: StatusCode, value: &serde_json::Value) -> http::Response<RespBody> {
    let mut response = json_response(status, value);
    common_headers(&mut response);
    response
}

fn failure_response(failure: &OpenFailure) -> http::Response<RespBody> {
    let mut body = serde_json::Map::new();
    body.insert("ok".to_owned(), json!(false));
    body.insert("reason".to_owned(), json!(failure.code));
    if let Some(message) = &failure.message {
        body.insert("message".to_owned(), json!(message));
    }
    open_json(failure.status(), &serde_json::Value::Object(body))
}

/// Query pairs, rejecting unknown and repeated keys exactly like the baseline.
fn validate_query(
    query: &[(String, String)],
) -> Result<std::collections::HashMap<String, String>, OpenFailure> {
    let mut values = std::collections::HashMap::new();
    for (key, value) in query {
        if !matches!(key.as_str(), "path" | "ref" | "root" | "target" | "local") {
            return Err(OpenFailure::new("invalid-request"));
        }
        if values.insert(key.clone(), value.clone()).is_some() {
            return Err(OpenFailure::new("invalid-request"));
        }
    }
    Ok(values)
}

fn parse_query(query: Option<&str>) -> Vec<(String, String)> {
    let Some(query) = query else {
        return Vec::new();
    };
    query
        .split('&')
        .filter(|pair| !pair.is_empty())
        .map(|pair| {
            let (key, value) = pair.split_once('=').unwrap_or((pair, ""));
            (percent_decode(key), percent_decode(value))
        })
        .collect()
}

/// `application/x-www-form-urlencoded` decoding (plus → space, `%XX` bytes).
pub(crate) fn percent_decode(value: &str) -> String {
    let bytes = value.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        match bytes[index] {
            b'+' => {
                out.push(b' ');
                index += 1;
            }
            b'%' if index + 2 < bytes.len() => {
                let hex = std::str::from_utf8(&bytes[index + 1..index + 3]).ok();
                if let Some(byte) = hex.and_then(|hex| u8::from_str_radix(hex, 16).ok()) {
                    out.push(byte);
                    index += 3;
                } else {
                    out.push(b'%');
                    index += 1;
                }
            }
            byte => {
                out.push(byte);
                index += 1;
            }
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn unknown_service(report: &ConfigResolveReport) -> http::Response<RespBody> {
    let available: Vec<String> =
        report.sites.iter().filter_map(|site| site.ref_name.clone()).collect();
    open_json(
        StatusCode::NOT_FOUND,
        &json!({ "ok": false, "reason": "unknown-service", "available": available }),
    )
}

/// Serve one `/open` request. `None` when the path is not this entry.
#[allow(clippy::too_many_lines)]
pub(crate) fn project_open_response(
    method: &Method,
    host: &str,
    path: &str,
    query: Option<&str>,
    backend: &dyn OpenBackend,
) -> Option<http::Response<RespBody>> {
    if path != PROJECT_OPEN_PATH {
        return None;
    }
    if method != Method::GET {
        let mut response = http::Response::new(full_body(String::new()));
        *response.status_mut() = StatusCode::METHOD_NOT_ALLOWED;
        response.headers_mut().insert(http::header::ALLOW, http::HeaderValue::from_static("GET"));
        common_headers(&mut response);
        return Some(response);
    }
    let pairs = parse_query(query);
    let values = match validate_query(&pairs) {
        Ok(values) => values,
        Err(failure) => return Some(failure_response(&failure)),
    };
    let (Some(config), Some(reference)) = (values.get("path"), values.get("ref")) else {
        return Some(failure_response(&OpenFailure::with_message(
            "invalid-request",
            "Provide an absolute configuration file path in path and a config ref in ref.",
        )));
    };
    let Ok(target) = normalize_open_target(values.get("target").map(String::as_str)) else {
        return Some(failure_response(&OpenFailure::with_message(
            "invalid-request",
            "target must be a site-relative path such as /orders?status=open.",
        )));
    };
    let config_path = match resolve_config_path(config) {
        Ok(path) => path,
        Err(failure) => return Some(failure_response(&failure)),
    };
    let scope_root = match describe_root(&config_path, values.get("root").map(String::as_str)) {
        Ok(root) => root,
        Err(failure) => return Some(failure_response(&failure)),
    };
    // `local` is validated where the baseline does it — after registration, so a
    // bad `local` on a config that cannot even be read reports the config error.
    let local_flag = match values.get("local").map(String::as_str) {
        None | Some("0" | "1") => values.get("local").map(String::as_str),
        Some(_) => {
            return Some(failure_response(&OpenFailure::with_message(
                "invalid-request",
                "local must be 0 or 1.",
            )));
        }
    };

    let definitions = match backend.load(&config_path) {
        Ok(definitions) => definitions,
        Err(failure) => return Some(failure_response(&failure)),
    };
    let mut report = match backend.resolve(&definitions) {
        Ok(report) => report,
        Err(failure) => return Some(failure_response(&failure)),
    };
    let find = |report: &ConfigResolveReport, reference: &str| -> Option<ResolvedConfigSite> {
        report.sites.iter().find(|site| site.ref_name.as_deref() == Some(reference)).cloned()
    };
    let Some(mut site) = find(&report, reference) else {
        return Some(unknown_service(&report));
    };
    if !site.registered {
        if site.persistence == "ephemeral" {
            return Some(failure_response(&OpenFailure::with_message(
                "invalid-request",
                "this config site has no persistent identity; add `id`, `to` or `cwdKey` so it can be registered",
            )));
        }
        if let Err(failure) = backend.register(&config_path, reference, &scope_root) {
            return Some(failure_response(&failure));
        }
        // Registration mints the uid; re-resolve instead of guessing it.
        let definitions = match backend.load(&config_path) {
            Ok(definitions) => definitions,
            Err(failure) => return Some(failure_response(&failure)),
        };
        report = match backend.resolve(&definitions) {
            Ok(report) => report,
            Err(failure) => return Some(failure_response(&failure)),
        };
        site = match find(&report, reference) {
            Some(site) => site,
            None => return Some(unknown_service(&report)),
        };
    }
    let Some(uid) = site.uid.clone() else {
        return Some(failure_response(&OpenFailure::with_message(
            "failed",
            "the config site has no persistent identity to register",
        )));
    };
    let prefer_local = match local_flag {
        Some("1") => true,
        Some("0") => false,
        _ => is_loopback_host(host),
    };
    let (public_url, local_url) = backend.urls(&uid);
    let base = if prefer_local { local_url } else { None }.or(public_url);
    let Some(base) = base else {
        return Some(failure_response(&OpenFailure::with_message(
            "failed",
            "the registered service has no public URL yet",
        )));
    };
    let location = match target {
        Some(target) => format!("{base}{target}"),
        None => format!("{base}/"),
    };
    let mut response = http::Response::new(full_body(String::new()));
    *response.status_mut() = StatusCode::FOUND;
    response.headers_mut().insert(
        http::header::LOCATION,
        http::HeaderValue::from_str(&location)
            .unwrap_or_else(|_| http::HeaderValue::from_static("/")),
    );
    common_headers(&mut response);
    Some(response)
}

/// Real backend: project config from disk, registry from the running daemon,
/// registration through the CLI so the daemon never runs project code or a
/// registry transaction on its event loop.
pub(crate) struct DaemonOpenBackend {
    pub(crate) runtime: Arc<crate::runtime::Runtime>,
    pub(crate) rpx_dir: PathBuf,
    pub(crate) registry_dir: PathBuf,
    pub(crate) cli: Vec<String>,
}

impl DaemonOpenBackend {
    /// Output budget for the `register` child process.
    const BUDGET: usize = 256 * 1024;

    /// Run the CLI with a hard budget, bounded output and a reason on failure.
    fn execute_register(
        &self,
        config: &Path,
        reference: &str,
        scope_root: &Path,
    ) -> Result<(), OpenFailure> {
        let program = self
            .cli
            .first()
            .cloned()
            .or_else(|| std::env::current_exe().ok().map(|path| path.display().to_string()))
            .ok_or_else(|| OpenFailure::new("unavailable"))?;
        let mut command = std::process::Command::new(program);
        command
            .args(&self.cli[1..])
            .arg("register")
            .arg("--config")
            .arg(config)
            .arg("--ref")
            .arg(reference)
            .arg("--force")
            .arg("--scope-root")
            .arg(scope_root)
            .arg("--rpx-dir")
            .arg(&self.rpx_dir)
            .arg("--registry-dir")
            .arg(&self.registry_dir)
            .arg("--json")
            .current_dir(scope_root)
            .env("NO_COLOR", "1")
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped());
        let mut child = command.spawn().map_err(|_| OpenFailure::new("unavailable"))?;
        let mut stdout = child.stdout.take().ok_or_else(|| OpenFailure::new("unavailable"))?;
        let mut stderr = child.stderr.take().ok_or_else(|| OpenFailure::new("unavailable"))?;
        let stdout_reader = std::thread::spawn(move || {
            use std::io::Read as _;
            let mut buffer = Vec::new();
            let _ = stdout.by_ref().take(Self::BUDGET as u64 + 1).read_to_end(&mut buffer);
            buffer
        });
        let stderr_reader = std::thread::spawn(move || {
            use std::io::Read as _;
            let mut buffer = Vec::new();
            let _ = stderr.by_ref().take(Self::BUDGET as u64 + 1).read_to_end(&mut buffer);
            buffer
        });
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(30);
        let status = loop {
            match child.try_wait() {
                Ok(Some(status)) => break status,
                Ok(None) if std::time::Instant::now() < deadline => {
                    std::thread::sleep(std::time::Duration::from_millis(20));
                }
                _ => {
                    let _ = child.kill();
                    let _ = child.wait();
                    let _ = stdout_reader.join();
                    let _ = stderr_reader.join();
                    return Err(OpenFailure::new("timeout"));
                }
            }
        };
        let stdout = stdout_reader.join().unwrap_or_default();
        let stderr = stderr_reader.join().unwrap_or_default();
        if stdout.len() > Self::BUDGET || stderr.len() > Self::BUDGET {
            return Err(OpenFailure::new("invalid-output"));
        }
        // The baseline parses the JSON before it looks at the exit code, so a
        // failed command that printed nothing lands on `invalid-output`.
        let value: serde_json::Value =
            serde_json::from_slice(&stdout).map_err(|_| OpenFailure::new("invalid-output"))?;
        if status.success() {
            return Ok(());
        }
        let outside = value
            .get("message")
            .and_then(serde_json::Value::as_str)
            .is_some_and(|message| message.contains("outside-project"));
        Err(OpenFailure::new(if outside { "outside-project" } else { "failed" }))
    }
}

impl OpenBackend for DaemonOpenBackend {
    fn load(&self, config: &Path) -> Result<Definitions, OpenFailure> {
        let loaded = crate::config_loader::load_project_config(config)
            .map_err(|_| OpenFailure::new("invalid-config"))?;
        let sites = describe_config_sites(&loaded.sites);
        if sites.len() > 256 {
            return Err(OpenFailure::new("invalid-output"));
        }
        Ok(Definitions { config_path: config.display().to_string(), sites })
    }

    fn resolve(&self, definitions: &Definitions) -> Result<ConfigResolveReport, OpenFailure> {
        let identities =
            crate::registry_store::read_registry_identities(&self.registry_dir).unwrap_or_default();
        Ok(ConfigResolveReport {
            schema_version: 1,
            config_path: definitions.config_path.clone(),
            sites: resolve_config_definitions(&definitions.sites, &identities),
        })
    }

    fn register(
        &self,
        config: &Path,
        reference: &str,
        scope_root: &Path,
    ) -> Result<(), OpenFailure> {
        self.execute_register(config, reference, scope_root)
    }

    fn urls(&self, uid: &str) -> (Option<String>, Option<String>) {
        let records = self.runtime.fresh_records().unwrap_or_default();
        records
            .iter()
            .find(|record| record.uid == uid)
            .map_or((None, None), crate::runtime::record_urls)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use http_body_util::BodyExt as _;

    struct Stub {
        sites: Vec<ResolvedConfigSite>,
        registered: std::sync::Mutex<bool>,
        register_reason: Option<&'static str>,
        public: Option<String>,
        local: Option<String>,
        loads: std::sync::Mutex<usize>,
        registrations: std::sync::Mutex<Vec<(String, String, String)>>,
    }

    impl Stub {
        fn new(sites: Vec<ResolvedConfigSite>) -> Self {
            Self {
                sites,
                registered: std::sync::Mutex::new(false),
                register_reason: None,
                public: None,
                local: None,
                loads: std::sync::Mutex::new(0),
                registrations: std::sync::Mutex::new(Vec::new()),
            }
        }
    }

    impl OpenBackend for Stub {
        fn load(&self, config: &Path) -> Result<Definitions, OpenFailure> {
            *self.loads.lock().unwrap() += 1;
            Ok(Definitions { config_path: config.display().to_string(), sites: Vec::new() })
        }

        fn resolve(&self, definitions: &Definitions) -> Result<ConfigResolveReport, OpenFailure> {
            let registered = *self.registered.lock().unwrap();
            let sites = self
                .sites
                .iter()
                .cloned()
                .map(|mut site| {
                    if registered {
                        site.registered = true;
                        site.uid = Some("a".repeat(32));
                    }
                    site
                })
                .collect();
            Ok(ConfigResolveReport {
                schema_version: 1,
                config_path: definitions.config_path.clone(),
                sites,
            })
        }

        fn register(
            &self,
            config: &Path,
            reference: &str,
            scope_root: &Path,
        ) -> Result<(), OpenFailure> {
            if let Some(reason) = self.register_reason {
                return Err(OpenFailure::new(reason));
            }
            self.registrations.lock().unwrap().push((
                config.display().to_string(),
                reference.to_owned(),
                scope_root.display().to_string(),
            ));
            *self.registered.lock().unwrap() = true;
            Ok(())
        }

        fn urls(&self, _uid: &str) -> (Option<String>, Option<String>) {
            (self.public.clone(), self.local.clone())
        }
    }

    fn site(reference: &str, registered: bool) -> ResolvedConfigSite {
        ResolvedConfigSite {
            index: 0,
            ref_name: Some(reference.to_owned()),
            id: Some(reference.to_owned()),
            to: Some("web.test".to_owned()),
            cwd: "/tmp/project".to_owned(),
            cwd_key: None,
            persistence: "persistent".to_owned(),
            depends_on: Vec::new(),
            uid: registered.then(|| "a".repeat(32)),
            registered,
        }
    }

    struct TestDir(PathBuf);

    impl TestDir {
        fn new(label: &str) -> Self {
            let path = std::env::temp_dir().join(format!(
                "{label}-{}-{:?}",
                std::process::id(),
                std::thread::current().id()
            ));
            std::fs::create_dir_all(&path).expect("temp dir");
            Self(path)
        }
    }

    impl Drop for TestDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn config_file() -> (TestDir, String) {
        let dir = TestDir::new("rpx-open");
        let path = dir.0.join("rpx.config.ts");
        std::fs::write(&path, "export default { sites: [] }\n").expect("config");
        (dir, path.display().to_string())
    }

    fn call(stub: &Stub, query: &str, host: &str) -> http::Response<RespBody> {
        project_open_response(&Method::GET, host, PROJECT_OPEN_PATH, Some(query), stub)
            .expect("response")
    }

    fn encode(value: &str) -> String {
        value
            .bytes()
            .map(|byte| match byte {
                b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                    (byte as char).to_string()
                }
                _ => format!("%{byte:02X}"),
            })
            .collect()
    }

    fn query(path: &str, target: Option<&str>) -> String {
        let mut query = format!("path={}&ref=web", encode(path));
        if let Some(target) = target {
            query.push_str("&target=");
            query.push_str(&encode(target));
        }
        query
    }

    async fn body_json(response: http::Response<RespBody>) -> serde_json::Value {
        let bytes = response.into_body().collect().await.expect("body").to_bytes();
        serde_json::from_slice(&bytes).expect("json body")
    }

    #[test]
    fn keeps_a_site_relative_target_and_refuses_escapes() {
        assert_eq!(
            normalize_open_target(Some("/orders?status=open#row-2")).unwrap(),
            Some("/orders?status=open#row-2".to_owned())
        );
        assert_eq!(normalize_open_target(None).unwrap(), None);
        assert_eq!(normalize_open_target(Some("")).unwrap(), None);
        for refused in
            ["//evil.test/path", "https://evil.test", "/\\evil.test", "orders", "/a\r\nx", "/a\0"]
        {
            assert!(normalize_open_target(Some(refused)).is_err(), "{refused}");
        }
    }

    #[test]
    fn ignores_other_paths_and_other_methods() {
        let stub = Stub::new(vec![site("web", false)]);
        assert!(project_open_response(&Method::GET, "127.0.0.1", "/config", None, &stub).is_none());
        assert!(
            project_open_response(&Method::GET, "127.0.0.1", "/open/extra", None, &stub).is_none()
        );
        let response = project_open_response(
            &Method::POST,
            "127.0.0.1",
            PROJECT_OPEN_PATH,
            Some("path=x"),
            &stub,
        )
        .expect("response");
        assert_eq!(response.status(), StatusCode::METHOD_NOT_ALLOWED);
        assert_eq!(response.headers()[http::header::ALLOW], "GET");
    }

    #[test]
    fn rejects_unknown_and_repeated_query_parameters() {
        let (_dir, config) = config_file();
        let stub = Stub::new(vec![site("web", false)]);
        let repeated = format!("{}&ref=web", query(&config, None));
        assert_eq!(call(&stub, &repeated, "127.0.0.1").status(), StatusCode::BAD_REQUEST);
        let unknown = format!("{}&embed=1", query(&config, None));
        assert_eq!(call(&stub, &unknown, "127.0.0.1").status(), StatusCode::BAD_REQUEST);
        assert_eq!(call(&stub, "ref=web", "127.0.0.1").status(), StatusCode::BAD_REQUEST);
    }

    #[test]
    fn prefers_the_loopback_listener_only_for_a_loopback_console() {
        let (_dir, config) = config_file();
        let mut stub = Stub::new(vec![site("web", true)]);
        stub.public = Some("https://10.0.0.2:8200".to_owned());
        stub.local = Some("http://localhost:8200".to_owned());
        let target = Some("/orders");
        let local = call(&stub, &query(&config, target), "localhost:7777");
        assert_eq!(local.status(), StatusCode::FOUND);
        assert_eq!(local.headers()[http::header::LOCATION], "http://localhost:8200/orders");
        let lan = call(&stub, &query(&config, target), "10.0.0.2:7777");
        assert_eq!(lan.headers()[http::header::LOCATION], "https://10.0.0.2:8200/orders");
        let forced_local = format!("{}&local=1", query(&config, target));
        assert_eq!(
            call(&stub, &forced_local, "10.0.0.2:7777").headers()[http::header::LOCATION],
            "http://localhost:8200/orders"
        );
        let forced_remote = format!("{}&local=0", query(&config, target));
        assert_eq!(
            call(&stub, &forced_remote, "localhost:7777").headers()[http::header::LOCATION],
            "https://10.0.0.2:8200/orders"
        );
        let bad_local = format!("{}&local=2", query(&config, target));
        assert_eq!(call(&stub, &bad_local, "localhost:7777").status(), StatusCode::BAD_REQUEST);
    }

    #[tokio::test]
    async fn reports_the_refs_the_config_offers() {
        let (_dir, config) = config_file();
        let stub = Stub::new(vec![site("api", false), site("web", false)]);
        let missing = format!("path={}&ref=missing", encode(&config));
        let response = call(&stub, &missing, "127.0.0.1");
        assert_eq!(response.status(), StatusCode::NOT_FOUND);
        let body = body_json(response).await;
        assert_eq!(body["reason"], "unknown-service");
        assert_eq!(body["available"], json!(["api", "web"]));
    }

    #[test]
    fn redirects_a_registered_site_with_the_requested_target() {
        let (_dir, config) = config_file();
        let mut stub = Stub::new(vec![site("web", true)]);
        stub.public = Some("https://web.test".to_owned());
        let response = call(&stub, &query(&config, Some("/orders?status=open#row-2")), "127.0.0.1");
        assert_eq!(response.status(), StatusCode::FOUND);
        assert_eq!(
            response.headers()[http::header::LOCATION],
            "https://web.test/orders?status=open#row-2"
        );
        assert_eq!(response.headers()[http::header::CACHE_CONTROL], "no-store");
        assert_eq!(response.headers()[http::header::REFERRER_POLICY], "no-referrer");
        assert!(stub.registrations.lock().unwrap().is_empty());
    }

    #[test]
    fn registers_an_unregistered_site_then_reads_the_new_uid() {
        let (dir, config) = config_file();
        let mut stub = Stub::new(vec![site("web", false)]);
        stub.public = Some("http://127.0.0.1:8443".to_owned());
        let response = call(&stub, &query(&config, Some("/app")), "127.0.0.1");
        assert_eq!(response.status(), StatusCode::FOUND);
        assert_eq!(response.headers()[http::header::LOCATION], "http://127.0.0.1:8443/app");
        assert_eq!(*stub.loads.lock().unwrap(), 2);
        let registrations = stub.registrations.lock().unwrap();
        assert_eq!(registrations.len(), 1);
        assert_eq!(registrations[0].0, std::fs::canonicalize(&config).expect("canonical config"));
        assert_eq!(registrations[0].1, "web");
        assert_eq!(
            registrations[0].2,
            std::fs::canonicalize(&dir.0).expect("canonical dir").display().to_string()
        );
    }

    #[tokio::test]
    async fn refuses_an_ephemeral_site_and_a_failed_registration() {
        let (_dir, config) = config_file();
        let mut ephemeral = site("web", false);
        ephemeral.persistence = "ephemeral".to_owned();
        let stub = Stub::new(vec![ephemeral]);
        let response = call(&stub, &query(&config, None), "127.0.0.1");
        assert_eq!(response.status(), StatusCode::BAD_REQUEST);
        assert!(stub.registrations.lock().unwrap().is_empty());

        let mut failing = Stub::new(vec![site("web", false)]);
        failing.register_reason = Some("timeout");
        let response = call(&failing, &query(&config, None), "127.0.0.1");
        assert_eq!(response.status(), StatusCode::GATEWAY_TIMEOUT);
        assert_eq!(body_json(response).await["reason"], "timeout");
    }

    #[tokio::test]
    async fn refuses_a_service_without_a_url() {
        let (_dir, config) = config_file();
        let stub = Stub::new(vec![site("web", true)]);
        let response = call(&stub, &query(&config, None), "127.0.0.1");
        assert_eq!(response.status(), StatusCode::BAD_GATEWAY);
        assert_eq!(body_json(response).await["reason"], "failed");
    }

    #[test]
    fn rejects_a_relative_config_path() {
        let stub = Stub::new(vec![site("web", false)]);
        let response =
            call(&stub, &format!("path={}&ref=web", encode("relative/rpx.config.ts")), "127.0.0.1");
        assert_eq!(response.status(), StatusCode::BAD_REQUEST);
    }
}
