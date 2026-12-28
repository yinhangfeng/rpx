//! Dashboard UI rendering aligned with the TS baseline (`dashboard-page.ts`,
//! `site-splash.ts`): the self-contained global/site panel HTML, the
//! starting/failed/auto-start-paused splash placeholders, and the trust/CA
//! instructions page.
//!
//! Every dynamic value interpolated into markup goes through HTML escaping;
//! the bootstrap JSON embedded in the inline script is neutralized so it
//! cannot close the `<script>` tag. The pages have no external assets, so the
//! console works offline.

use std::fmt::Write as _;

use http::StatusCode;
use rpx_core::registry::{ListenValue, Persistence, PersistentServiceRecord, RecordKind};
use serde_json::Value;

use crate::http_util::{RespBody, escape_html, html_response};
use crate::runtime::ServiceStatus;

// ---------------------------------------------------------------------------
// Page templates
// ---------------------------------------------------------------------------
//
// The pages rpx serves are fixed server-rendered templates, so the port does not
// re-derive them: every asset under `templates/` is copied byte for byte out of
// the pinned TS baseline by `tests/parity/tools/extract-templates.mjs`, embedded
// with `include_str!`, and only its `{{name}}` placeholders are filled in.
//
// `tests/parity` compares the rendered responses byte for byte, so re-wrapping a
// line, reordering an attribute, or "fixing" the formatting here is a failure and
// not a cosmetic change. Re-run the extractor instead of editing an asset.

/// Provenance header the extractor writes above every asset; it is metadata for
/// reviewers, never part of the response.
const TEMPLATE_HEADER: &str =
    "<!--\n  Generated from the pinned TS baseline; do not edit by hand.\n";

const DASHBOARD_HTML: &str = include_str!("../templates/dashboard.html");
const DASHBOARD_GLOBAL: &str = include_str!("../templates/dashboard-global.html");
const DASHBOARD_GLOBAL_VERSION: &str = include_str!("../templates/dashboard-global-version.html");
const DASHBOARD_SITE_HEADER: &str = include_str!("../templates/dashboard-site-header.html");
const DASHBOARD_SITE_VERSION: &str = include_str!("../templates/dashboard-site-version.html");
const DASHBOARD_SITE_HOME_LINK: &str = include_str!("../templates/dashboard-site-home-link.html");
const DASHBOARD_BOOT_BANNER: &str = include_str!("../templates/dashboard-boot-banner.html");
const DASHBOARD_STYLE: &str = include_str!("../templates/dashboard.css");
const DASHBOARD_APP_SCRIPT: &str = include_str!("../templates/dashboard.js");
const DASHBOARD_GLYPH: &str = include_str!("../templates/dashboard-icon.svg");
const TRUST_HTML: &str = include_str!("../templates/trust.html");
const TRUST_BODY: &str = include_str!("../templates/trust-body.html");
const TRUST_CONSOLE: &str = include_str!("../templates/trust-console.html");
const TRUST_CONSOLE_LINK: &str = include_str!("../templates/trust-console-link.html");
const SPLASH_PAGE: &str = include_str!("../templates/splash-page.html");
const SPLASH_REFRESH: &str = include_str!("../templates/splash-refresh.html");
const SPLASH_STYLE: &str = include_str!("../templates/splash.css");
const SPLASH_STARTING: &str = include_str!("../templates/splash-starting.html");
const SPLASH_STARTING_LOG: &str = include_str!("../templates/splash-starting-log.html");
const SPLASH_FAILED: &str = include_str!("../templates/splash-failed.html");
const SPLASH_FAILED_LOG: &str = include_str!("../templates/splash-failed-log.html");
const SPLASH_FAILED_EMPTY: &str = include_str!("../templates/splash-failed-empty.html");
const SPLASH_PAUSED: &str = include_str!("../templates/splash-autostart-paused.html");

/// An asset's bytes, without the extractor's provenance header.
pub(crate) fn template_body(asset: &'static str) -> &'static str {
    let rest = asset
        .strip_prefix(TEMPLATE_HEADER)
        .unwrap_or_else(|| panic!("template asset is missing its provenance header"));
    let end = rest
        .find("-->\n")
        .unwrap_or_else(|| panic!("template asset has an unterminated provenance header"));
    &rest[end + 4..]
}

/// Substitute `{{name}}` placeholders in a single left-to-right pass.
///
/// Substituted values are appended to the output and never re-scanned, so a
/// template that embeds CSS, JS or bootstrap JSON cannot have that content
/// mistaken for a placeholder. An unknown or unterminated placeholder panics:
/// the templates come from the baseline, so a mismatch is a port bug that must
/// stop the build rather than render wrong bytes.
pub(crate) fn fill_template(asset: &'static str, vars: &[(&str, &str)]) -> String {
    let body = template_body(asset);
    let mut out = String::with_capacity(body.len() + 256);
    let mut rest = body;
    while let Some(start) = rest.find("{{") {
        out.push_str(&rest[..start]);
        let after = &rest[start + 2..];
        let end = after
            .find("}}")
            .unwrap_or_else(|| panic!("template asset has an unterminated placeholder"));
        let name = &after[..end];
        let value = vars.iter().find(|(key, _)| *key == name).map_or_else(
            || panic!("no value supplied for template placeholder {{{{{name}}}}}"),
            |(_, value)| *value,
        );
        out.push_str(value);
        rest = &after[end + 2..];
    }
    out.push_str(rest);
    out
}

/// Percent-encode the baseline glyph into a `data:image/svg+xml` URI.
///
/// The baseline calls `encodeURIComponent`, whose unreserved set is
/// `A-Za-z0-9-_.!~*'()` — the punctuation matters: escaping `(` or `)` produces a
/// favicon URL the baseline never emits.
#[must_use]
pub(crate) fn dashboard_icon() -> String {
    let glyph = template_body(DASHBOARD_GLYPH);
    let mut encoded = String::with_capacity(glyph.len());
    for byte in glyph.bytes() {
        match byte {
            b'A'..=b'Z'
            | b'a'..=b'z'
            | b'0'..=b'9'
            | b'-'
            | b'_'
            | b'.'
            | b'!'
            | b'~'
            | b'*'
            | b'\''
            | b'('
            | b')' => {
                encoded.push(byte as char);
            }
            _ => {
                let _ = write!(encoded, "%{byte:02X}");
            }
        }
    }
    format!("data:image/svg+xml,{encoded}")
}

/// Render options for the panel HTML (baseline `RenderDashboardOptions`).
pub(crate) struct RenderOptions<'a> {
    /// `site` (single service panel) or `global` (console table).
    pub scope: &'a str,
    /// Initial bootstrap data; the page keeps itself fresh via fetch/SSE.
    pub bootstrap: Value,
    /// Reserved site prefix (site scope only).
    pub site_path: &'a str,
    /// Boot (interstitial) mode, site scope only.
    pub boot: bool,
    /// Loopback management URL, linked as "Home" on a normal site panel.
    pub management_url: Option<&'a str>,
    /// Daemon version rendered in the site header.
    pub daemon_version: Option<&'a str>,
}

/// Escape a bootstrap JSON literal for embedding in a `<script>` block: `<`
/// and `>` are neutralized so the JSON cannot close the script tag; the
/// U+2028 / U+2029 separators are escaped as well (baseline
/// `safeBootstrapJson`).
fn safe_bootstrap_json(value: &Value) -> String {
    let raw = serde_json::to_string(value).unwrap_or_else(|_| "null".to_owned());
    raw.replace('<', "\\u003c")
        .replace('>', "\\u003e")
        .replace('\u{2028}', "\\u2028")
        .replace('\u{2029}', "\\u2029")
}

/// Build the self-contained panel HTML for either scope (baseline
/// `renderDashboardHtml`).
#[must_use]
#[allow(clippy::needless_pass_by_value)]
pub(crate) fn render_dashboard_html(options: RenderOptions<'_>) -> String {
    let boot_mode = options.boot && options.scope == "site";
    let status_literal = if options.scope == "global" {
        "/status.json".to_owned()
    } else {
        format!("{}/status.json", options.site_path)
    };

    let bootstrap_record = options.bootstrap.as_object().cloned().unwrap_or_default();
    let management_url = options.management_url.map(str::to_owned).or_else(|| {
        bootstrap_record
            .get("managementUrl")
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty())
            .map(str::to_owned)
    });
    let daemon_version = options.daemon_version.map(str::to_owned).or_else(|| {
        bootstrap_record
            .get("daemonVersion")
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty())
            .map(str::to_owned)
    });

    let mut bootstrap = serde_json::Map::new();
    for (key, value) in bootstrap_record {
        bootstrap.insert(key, value);
    }
    bootstrap.insert("scope".to_owned(), Value::String(options.scope.to_owned()));
    bootstrap.insert("sitePath".to_owned(), Value::String(options.site_path.to_owned()));
    bootstrap.insert("boot".to_owned(), Value::Bool(boot_mode));

    let boot_banner =
        if boot_mode { template_body(DASHBOARD_BOOT_BANNER).to_owned() } else { String::new() };

    let site_home_link = match (management_url.as_deref(), options.scope, boot_mode) {
        (Some(url), "site", false) => {
            fill_template(DASHBOARD_SITE_HOME_LINK, &[("url", &escape_html(url))])
        }
        _ => String::new(),
    };
    let version_span = daemon_version
        .as_deref()
        .map(|version| fill_template(DASHBOARD_SITE_VERSION, &[("version", &escape_html(version))]))
        .unwrap_or_default();
    let site_header =
        if options.scope == "site" && !(site_home_link.is_empty() && version_span.is_empty()) {
            fill_template(
                DASHBOARD_SITE_HEADER,
                &[("home_link", &site_home_link), ("version_span", &version_span)],
            )
        } else {
            String::new()
        };

    let global_version = options
        .bootstrap
        .pointer("/status/daemon/version")
        .and_then(Value::as_str)
        .filter(|version| !version.is_empty())
        .map(|version| {
            fill_template(DASHBOARD_GLOBAL_VERSION, &[("version", &escape_html(version))])
        })
        .unwrap_or_default();
    let section = if options.scope == "global" {
        fill_template(DASHBOARD_GLOBAL, &[("daemon_version_span", &global_version)])
    } else {
        format!("{site_header}{boot_banner}<div id=\"detail-container\"></div>")
    };

    let title = if boot_mode { "Starting service" } else { "rpx dashboard" };
    let boot_class = if boot_mode { " class=\"boot-mode\"" } else { "" };
    let bootstrap_json = safe_bootstrap_json(&Value::Object(bootstrap));
    fill_template(
        DASHBOARD_HTML,
        &[
            ("icon", &dashboard_icon()),
            ("title", title),
            ("style", template_body(DASHBOARD_STYLE)),
            ("boot_class", boot_class),
            ("section", &section),
            ("status_literal", &escape_html(&status_literal)),
            ("bootstrap", &bootstrap_json),
            ("script", template_body(DASHBOARD_APP_SCRIPT)),
        ],
    )
}

/// Render the trust instructions page (baseline `renderTrustPage`).
#[must_use]
pub(crate) fn render_trust_page(ca_url: &str, management_urls: &[String]) -> String {
    let console_block = if management_urls.is_empty() {
        String::new()
    } else {
        let links = management_urls
            .iter()
            .map(|url| fill_template(TRUST_CONSOLE_LINK, &[("url", &escape_html(url))]))
            .collect::<Vec<_>>()
            .join(" ");
        fill_template(TRUST_CONSOLE, &[("links", &links)])
    };
    let body = fill_template(
        TRUST_BODY,
        &[("console_block", &console_block), ("ca_url", &escape_html(ca_url))],
    );
    fill_template(TRUST_HTML, &[("style", template_body(DASHBOARD_STYLE)), ("body", &body)])
}

// ---------------------------------------------------------------------------
// Splash placeholders (baseline `site-splash.ts`)
// ---------------------------------------------------------------------------

fn splash_page(title: &str, body: &str, refresh_seconds: u64) -> String {
    let refresh = if refresh_seconds > 0 {
        fill_template(SPLASH_REFRESH, &[("seconds", &refresh_seconds.to_string())])
    } else {
        String::new()
    };
    fill_template(
        SPLASH_PAGE,
        &[
            ("refresh_meta", &refresh),
            ("title", &escape_html(title)),
            ("style", template_body(SPLASH_STYLE)),
            ("body", body),
        ],
    )
}

fn splash_response(
    status: StatusCode,
    body: String,
    retry_after: Option<&str>,
    security_headers: bool,
) -> http::Response<RespBody> {
    let mut response = html_response(status, body);
    response
        .headers_mut()
        .insert(http::header::CACHE_CONTROL, http::HeaderValue::from_static("no-store"));
    if security_headers {
        response.headers_mut().insert(
            http::header::CONTENT_SECURITY_POLICY,
            http::HeaderValue::from_static("default-src 'none'; style-src 'unsafe-inline'"),
        );
        response.headers_mut().insert(
            http::header::X_CONTENT_TYPE_OPTIONS,
            http::HeaderValue::from_static("nosniff"),
        );
        response
            .headers_mut()
            .insert(http::header::X_FRAME_OPTIONS, http::HeaderValue::from_static("SAMEORIGIN"));
        response
            .headers_mut()
            .insert(http::header::REFERRER_POLICY, http::HeaderValue::from_static("no-referrer"));
    }
    if let Some(retry_after) = retry_after {
        let header = http::HeaderValue::from_str(retry_after)
            .unwrap_or_else(|_| http::HeaderValue::from_static("0"));
        response.headers_mut().insert(http::header::RETRY_AFTER, header);
    }
    response
}

/// "Starting…" splash: HTTP 503 + `Retry-After`, auto-refreshes until the site
/// routes go live. Shows the tail of the boot log when present.
#[must_use]
pub(crate) fn render_starting_page(
    host: &str,
    since_ms: u64,
    log_tail: Option<&str>,
) -> http::Response<RespBody> {
    // Baseline `Math.round(sinceMs / 1000)` rounds half up, hence the +500.
    let seconds = std::cmp::max(1, since_ms.saturating_add(500) / 1000);
    let clean_log = log_tail.map(strip_ansi_escapes::strip_str);
    let log_block = clean_log
        .as_deref()
        .filter(|tail| !tail.is_empty())
        .map(|tail| fill_template(SPLASH_STARTING_LOG, &[("log_tail", &escape_html(tail))]))
        .unwrap_or_default();
    let body = fill_template(
        SPLASH_STARTING,
        &[
            ("host", &escape_html(host)),
            ("seconds", &seconds.to_string()),
            ("log_block", &log_block),
        ],
    );
    splash_response(
        StatusCode::SERVICE_UNAVAILABLE,
        splash_page(&format!("Starting {host}"), &body, 2),
        Some("2"),
        true,
    )
}

/// Failure splash: HTTP 502, shows the log tail with no auto-refresh so a tab
/// left open cannot cause an infinite restart crash loop.
#[must_use]
pub(crate) fn render_failed_page(
    host: &str,
    error: &str,
    log_tail: &str,
) -> http::Response<RespBody> {
    let clean_log = strip_ansi_escapes::strip_str(log_tail);
    let log_block = if clean_log.is_empty() {
        template_body(SPLASH_FAILED_EMPTY).to_owned()
    } else {
        fill_template(SPLASH_FAILED_LOG, &[("log_tail", &escape_html(&clean_log))])
    };
    let body = fill_template(
        SPLASH_FAILED,
        &[("host", &escape_html(host)), ("error", &escape_html(error)), ("log_block", &log_block)],
    );
    splash_response(
        StatusCode::BAD_GATEWAY,
        splash_page(&format!("{host} failed"), &body, 0),
        None,
        true,
    )
}

/// "Auto-start paused" splash: HTTP 503, no auto-refresh. Shown once the machine
/// already runs the configured maximum number of services.
#[must_use]
pub(crate) fn render_auto_start_paused_page(
    host: &str,
    limit: u64,
    running: usize,
) -> http::Response<RespBody> {
    let body = fill_template(
        SPLASH_PAUSED,
        &[
            ("host", &escape_html(host)),
            ("running", &running.to_string()),
            ("limit", &limit.to_string()),
        ],
    );
    splash_response(
        StatusCode::SERVICE_UNAVAILABLE,
        splash_page(&format!("{host} is not running"), &body, 0),
        None,
        false,
    )
}

// ---------------------------------------------------------------------------
// TS-shaped site DTO augmentation
// ---------------------------------------------------------------------------

/// Record keys in the order the baseline's in-memory entry lists them.
///
/// `serde_json` writes a struct in declaration order, which is the *on-disk*
/// order and not the baseline's: the panel's Registration block and its
/// `data-sig` are `JSON.stringify` of that object, so a different key order is a
/// different signature and a visibly different dump. Keys outside this list keep
/// their relative order after the listed ones.
/// Field order of the baseline's in-memory registry entry.
///
/// `publishRuntime` spreads the on-disk record and then appends `pid`, `from`
/// and `pathRewrites`, so those runtime fields come last for managed entries.
/// Static entries keep their registration order, where `from` is declared
/// before the route options.
const MANAGED_KEY_ORDER: &[&str] = &[
    "id",
    "to",
    "cwd",
    "cwdKey",
    "command",
    "serviceType",
    "env",
    "idleTimeoutMs",
    "checkCwdOnIdle",
    "upstreamPort",
    "pinnedUpstreamPort",
    "routes",
    "selfRegisters",
    "listen",
    "listenPortStart",
    "dependsOn",
    "dependsOnSelector",
    "uid",
    "kind",
    "persistence",
    "generation",
    "createdAt",
    "sleepingSinceAt",
    "pid",
    "from",
    "pathRewrites",
];

const STATIC_KEY_ORDER: &[&str] = &[
    "id",
    "to",
    "cwd",
    "cwdKey",
    "from",
    "path",
    "pathRewrites",
    "cleanUrls",
    "changeOrigin",
    "imgx",
    "static",
    "auth",
    "loadBalancer",
    "listen",
    "pid",
    "uid",
    "kind",
    "persistence",
    "generation",
    "createdAt",
];

/// Serialize the record with the baseline's key order.
fn ordered_registration(record: &PersistentServiceRecord) -> Value {
    let value = serde_json::to_value(record).unwrap_or_else(|_| serde_json::json!({}));
    let Value::Object(fields) = value else {
        return value;
    };
    let order =
        if record.kind == RecordKind::Static { STATIC_KEY_ORDER } else { MANAGED_KEY_ORDER };
    let mut ordered = serde_json::Map::with_capacity(fields.len());
    for key in order {
        if let Some(value) = fields.get(*key) {
            ordered.insert((*key).to_owned(), value.clone());
        }
    }
    for (key, value) in fields {
        if !order.contains(&key.as_str()) {
            ordered.insert(key, value);
        }
    }
    Value::Object(ordered)
}

/// Fill `pid` from a child that exists but is not published yet.
///
/// The baseline's supervisor reports a site's pid from the moment it spawns, so
/// a panel opened while the service boots already shows the process. `site_dto`
/// only knows published statuses, so the caller supplies the live pid.
pub(crate) fn inject_live_pid(dto: &mut Value, pid: Option<u32>) {
    let Some(pid) = pid else { return };
    if dto.get("pid").is_none_or(Value::is_null)
        && let Some(object) = dto.as_object_mut()
    {
        object.insert("pid".to_owned(), serde_json::json!(pid));
    }
}

/// The host a record answers on: its route host, else the host of its public URL.
fn host_of(record: &PersistentServiceRecord, public_url: Option<&str>) -> Option<String> {
    record.to.clone().filter(|host| !host.is_empty()).or_else(|| {
        public_url
            .and_then(|url| url.split_once("://").map(|(_, rest)| rest))
            .map(|rest| rest.split('/').next().unwrap_or(rest).to_owned())
    })
}

/// Parsed `port` query parameter of a `pin-upstream` action.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum PinPortQuery {
    /// Pin this concrete port.
    Port(u16),
    /// Clear the pin and return to discovery (`port=auto`).
    Auto,
}

/// Parse `pin-upstream?port=<n|auto>`.
///
/// A missing value is invalid on purpose: an accidental request must not clear
/// a pin. Returns `None` for an invalid parameter.
pub(crate) fn parse_pin_port_query(query: Option<&str>) -> Option<PinPortQuery> {
    let value = url::form_urlencoded::parse(query?.as_bytes())
        .find(|(key, _)| key == "port")
        .map(|(_, value)| value)?;
    if value == "auto" {
        return Some(PinPortQuery::Auto);
    }
    if value.is_empty() || !value.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    value.parse::<u16>().ok().filter(|port| *port >= 1).map(PinPortQuery::Port)
}

/// One dependency target, in the baseline's `DashboardRelationshipTarget` shape.
///
/// Field order matters: the panel's dependency rows are rendered from this object
/// and the page bytes are compared against the baseline (`relationshipTarget`).
fn relationship_target(
    record: &PersistentServiceRecord,
    statuses: &[ServiceStatus],
    alias: Option<&str>,
) -> Value {
    let (public_url, _) = crate::runtime::record_urls(record);
    let mut object = serde_json::Map::new();
    object.insert("uid".to_owned(), serde_json::json!(record.uid));
    if let Some(id) = &record.id {
        object.insert("id".to_owned(), serde_json::json!(id));
    }
    object.insert(
        "host".to_owned(),
        host_of(record, public_url.as_deref()).unwrap_or_else(|| record.uid.clone()).into(),
    );
    object.insert("state".to_owned(), relationship_state(record, statuses).into());
    if let Some(url) = &public_url {
        object.insert("siteUrl".to_owned(), serde_json::json!(url));
        object.insert(
            "dashboardUrl".to_owned(),
            serde_json::json!(format!("{}/__rpx__/", url.trim_end_matches('/'))),
        );
    }
    if let Some(alias) = alias {
        object.insert("alias".to_owned(), serde_json::json!(alias));
    }
    if let Some(cwd) = &record.cwd {
        object.insert("cwd".to_owned(), serde_json::json!(cwd));
    }
    match &record.cwd_key {
        rpx_core::config::CwdKeyValue::Unset => {}
        rpx_core::config::CwdKeyValue::Null => {
            object.insert("cwdKey".to_owned(), Value::Null);
        }
        rpx_core::config::CwdKeyValue::Named(key) => {
            object.insert("cwdKey".to_owned(), serde_json::json!(key));
        }
    }
    Value::Object(object)
}

/// The dashboard state of a target record: its supervisor state when tracked,
/// otherwise the resting state implied by its kind.
fn relationship_state(record: &PersistentServiceRecord, statuses: &[ServiceStatus]) -> String {
    statuses.iter().find(|status| status.uid == record.uid).map_or_else(
        || {
            if record.kind == RecordKind::Static {
                "active".to_owned()
            } else {
                "sleeping".to_owned()
            }
        },
        |status| {
            let state = status.state.as_str();
            if state == "ready" { "running".to_owned() } else { state.to_owned() }
        },
    )
}

/// The baseline's `relationships` object: what this service depends on, who
/// depends on it, and which selectors failed to resolve.
///
/// The panel builds its dependency rows from `relationships.dependencies`
/// (`dashboard.js`), so a bare array here silently degrades the page to "No
/// dependencies" even though the registry is correct.
fn relationships_projection(
    record: &PersistentServiceRecord,
    records: &[PersistentServiceRecord],
    statuses: &[ServiceStatus],
) -> Option<Value> {
    let mut dependencies = Vec::new();
    let mut unresolved = Vec::new();
    let edges = crate::runtime::dependency_projection(record, records);
    for edge in edges.as_array().into_iter().flatten() {
        let alias = edge.get("alias").and_then(Value::as_str);
        if let Some(uid) = edge.get("uid").and_then(Value::as_str) {
            if let Some(target) = records.iter().find(|candidate| candidate.uid == uid) {
                dependencies.push(relationship_target(target, statuses, alias));
            }
            continue;
        }
        let selector = edge.get("selector").and_then(Value::as_str).unwrap_or_default();
        let mut object = serde_json::Map::new();
        object.insert("selector".to_owned(), serde_json::json!(selector));
        if let Some(alias) = alias {
            object.insert("alias".to_owned(), serde_json::json!(alias));
        }
        let ambiguous = crate::dependency::raw_selector_is_ambiguous(records, selector);
        object.insert(
            "state".to_owned(),
            serde_json::json!(if ambiguous { "ambiguous" } else { "missing" }),
        );
        unresolved.push(Value::Object(object));
    }
    let mut used_by = Vec::new();
    for other in records.iter().filter(|other| other.uid != record.uid) {
        let other_edges = crate::runtime::dependency_projection(other, records);
        let Some(edge) = other_edges
            .as_array()
            .into_iter()
            .flatten()
            .find(|edge| edge.get("uid").and_then(Value::as_str) == Some(record.uid.as_str()))
        else {
            continue;
        };
        let alias = edge.get("alias").and_then(Value::as_str);
        used_by.push(relationship_target(other, statuses, alias));
    }
    if dependencies.is_empty() && used_by.is_empty() && unresolved.is_empty() {
        return None;
    }
    Some(serde_json::json!({
        "dependencies": dependencies,
        "usedBy": used_by,
        "unresolvedDependencies": unresolved,
    }))
}

/// Every *other* registered managed service, named the way the CLI would name it.
///
/// The panel's dependency editor lists these as one-click additions, so the list —
/// its order, its labels and the selector syntax — is part of the page contract
/// (baseline `dependencyCandidatesFor`).
fn dependency_candidates(
    owner: &PersistentServiceRecord,
    records: &[PersistentServiceRecord],
    statuses: &[ServiceStatus],
) -> Option<Value> {
    let managed = |record: &PersistentServiceRecord| {
        record.kind == RecordKind::Managed && record.persistence == Persistence::Persistent
    };
    if !managed(owner) {
        return None;
    }
    let mut candidates = records
        .iter()
        .filter(|entry| {
            !entry.uid.is_empty()
                && entry.uid != owner.uid
                && managed(entry)
                && (entry.cwd_key.named().is_some() || entry.id.is_some())
        })
        .map(|entry| {
            let cwd_key = entry.cwd_key.named().map(str::to_owned);
            let label = entry
                .id
                .clone()
                .or_else(|| cwd_key.clone())
                .unwrap_or_else(|| entry.uid.chars().take(8).collect());
            let selector = match (cwd_key.as_deref(), entry.cwd.as_deref(), entry.id.as_deref()) {
                (Some(key), Some(cwd), _) => {
                    crate::dependency::serialize_selector(&crate::dependency::SelectorKind::Cwd {
                        path: cwd.to_owned(),
                        key: Some(key.to_owned()),
                    })
                }
                (_, _, Some(id)) => format!("id:{id}"),
                _ => entry.uid.clone(),
            };
            let state = statuses
                .iter()
                .find(|status| status.uid == entry.uid)
                .map_or("sleeping", |status| status.state.as_str());
            let mut candidate = serde_json::Map::new();
            candidate.insert("uid".to_owned(), serde_json::json!(entry.uid));
            candidate.insert("label".to_owned(), serde_json::json!(label));
            candidate.insert("selector".to_owned(), serde_json::json!(selector));
            if let Some(cwd) = &entry.cwd {
                candidate.insert("cwd".to_owned(), serde_json::json!(cwd));
            }
            candidate.insert("state".to_owned(), serde_json::json!(state));
            Value::Object(candidate)
        })
        .collect::<Vec<_>>();
    if candidates.is_empty() {
        return None;
    }
    // Sorted by label, the way the baseline orders the picker.
    candidates.sort_by(|left, right| {
        let label =
            |value: &Value| value.get("label").and_then(Value::as_str).unwrap_or("").to_owned();
        label(left).cmp(&label(right))
    });
    Some(Value::Array(candidates))
}

/// Build the TS `SiteStatusDto` view for one record, layered on top of the
/// runtime's record projection so the panel script can read `activity` and
/// `capabilities` the same way it does against the TS baseline.
#[must_use]
#[allow(clippy::too_many_lines)] // one field per baseline `buildSiteStatus` line
pub(crate) fn site_dto(
    record: &PersistentServiceRecord,
    status: Option<&ServiceStatus>,
    statuses: &[ServiceStatus],
    records: &[PersistentServiceRecord],
    wake_blocked: Option<(u64, usize)>,
) -> Value {
    // Mirrors the baseline's `buildSiteStatus`: a fixed key order, optional
    // fields only when they exist, and the durable record echoed as
    // `registration` so the panel can show what was registered.
    let (public_url, local_url) = crate::runtime::record_urls(record);
    let host = host_of(record, public_url.as_deref());
    let kind = record.kind.as_str().to_owned();
    let managed = kind != "static";
    let raw_state = status.map_or_else(
        || if managed { "sleeping".to_owned() } else { "active".to_owned() },
        |status| status.state.as_str().to_owned(),
    );
    let state = if raw_state == "ready" { "running".to_owned() } else { raw_state };
    let running = matches!(state.as_str(), "running" | "starting");
    // `pathRewrites` only enters the in-memory entry once `publishRuntime` ran,
    // i.e. at ready — a site that is still booting or already failed has none.
    let published = state.as_str() == "running";
    let active_connections = status.map_or(0, |status| status.active_connections);
    let active_websockets = status.map_or(0, |status| status.active_websockets);

    let mut object = serde_json::Map::new();
    object.insert("uid".to_owned(), serde_json::json!(record.uid));
    object.insert(
        "host".to_owned(),
        host.map_or_else(|| serde_json::json!(record.uid), Value::String),
    );
    object.insert("kind".to_owned(), serde_json::json!(kind));
    object.insert("persistence".to_owned(), serde_json::json!(record.persistence.as_str()));
    object.insert("state".to_owned(), serde_json::json!(state));
    object.insert(
        "pid".to_owned(),
        status.and_then(|status| status.pid).map_or(Value::Null, |pid| serde_json::json!(pid)),
    );
    object.insert(
        "activity".to_owned(),
        serde_json::json!({
            "activeHttp": active_connections,
            "activeWebSockets": active_websockets,
            "lastAccess": status.map_or(0, |status| status.last_access_ms),
        }),
    );
    object.insert(
        "capabilities".to_owned(),
        serde_json::json!({
            "canStart": managed && !running,
            "canRestart": managed && running,
            "canStop": managed && running,
            "canTailLogs": managed,
        }),
    );
    if let Some(id) = &record.id {
        object.insert("id".to_owned(), serde_json::json!(id));
    }
    // Optional URL fields in `buildSiteStatus` order: public, local, then the
    // panel link under the site's own origin.
    if let Some(url) = &public_url {
        object.insert("publicUrl".to_owned(), serde_json::json!(url));
    }
    if let Some(url) = &local_url {
        object.insert("localUrl".to_owned(), serde_json::json!(url));
    }
    if let Some(url) = &public_url {
        object.insert(
            "dashboardUrl".to_owned(),
            serde_json::json!(format!("{}/__rpx__/", url.trim_end_matches('/'))),
        );
    }
    if let Some((limit, running)) = wake_blocked {
        object.insert(
            "wakeBlocked".to_owned(),
            serde_json::json!({
                "reason": "auto-start-limit",
                "limit": limit,
                "running": running,
            }),
        );
    }
    if record.persistence == Persistence::Persistent {
        let mut registration = ordered_registration(record);
        if let Some(map) = registration.as_object_mut() {
            map.remove("source");
            // The baseline keeps `pathRewrites` in its in-memory entry (defaulted
            // to `[]` by `publishRuntime`) even though the on-disk record omits
            // the key, so a booted service echoes it as an empty list.
            if managed && published && !map.contains_key("pathRewrites") {
                map.insert("pathRewrites".to_owned(), serde_json::json!([]));
            }
        }
        object.insert("registration".to_owned(), registration);
    }
    // Timing fields sit directly after `registration`, before the record
    // projection — the baseline builds its DTO in exactly this order.
    if let Some(status) = status {
        // The baseline only knows `uptimeMs`/`idleMs` for sites its supervisor
        // tracks: a record that was never booted has no snapshot at all, so a
        // resting managed service reports no timing fields.
        if !matches!(state.as_str(), "sleeping" | "stopped" | "active") {
            let uptime_ms = status.uptime_seconds.saturating_mul(1_000);
            object.insert("uptimeMs".to_owned(), serde_json::json!(uptime_ms));
            object.insert("idleMs".to_owned(), serde_json::json!(status.idle_ms));
        }
        if let Some(error) = &status.error {
            object.insert("error".to_owned(), serde_json::json!(error));
        }
    }
    if let Some(idle) = record.idle_timeout_ms {
        object.insert("idleTimeoutMs".to_owned(), serde_json::json!(idle));
    }
    if let Some(upstream) = record
        .from
        .as_ref()
        .and_then(|value| crate::http_util::upstream_candidates(value).into_iter().next())
    {
        object.insert("upstream".to_owned(), serde_json::json!(upstream));
    }
    if let Some(port) = record.upstream_port {
        object.insert("upstreamPort".to_owned(), serde_json::json!(port));
    }
    if let Some(status) = status.filter(|status| !status.ports.is_empty()) {
        let ports = status
            .ports
            .iter()
            .map(|(name, port)| (name.clone(), serde_json::json!(port)))
            .collect::<serde_json::Map<String, Value>>();
        object.insert("ports".to_owned(), Value::Object(ports));
    }
    if let Some(status) = status.filter(|status| !status.upstreams.is_empty()) {
        object.insert(
            "upstreams".to_owned(),
            serde_json::to_value(&status.upstreams).unwrap_or(Value::Null),
        );
    }
    if let Some(rewrites) = record.path_rewrites.as_ref().filter(|list| !list.is_empty()) {
        object.insert(
            "pathRewrites".to_owned(),
            serde_json::to_value(rewrites).unwrap_or(Value::Null),
        );
    }
    if let Some(command) = &record.command {
        object.insert("command".to_owned(), serde_json::json!(command));
    }
    if let Some(cwd) = &record.cwd {
        object.insert("cwd".to_owned(), serde_json::json!(cwd));
    }
    // The baseline echoes `cwdKey` whenever the entry carries the key at all,
    // including an explicit `null`.
    match &record.cwd_key {
        rpx_core::config::CwdKeyValue::Unset => {}
        rpx_core::config::CwdKeyValue::Null => {
            object.insert("cwdKey".to_owned(), Value::Null);
        }
        rpx_core::config::CwdKeyValue::Named(key) => {
            object.insert("cwdKey".to_owned(), serde_json::json!(key));
        }
    }
    if let Some(env) = &record.env {
        object.insert("env".to_owned(), serde_json::json!(env));
    }
    object.insert("createdAt".to_owned(), serde_json::json!(record.created_at));
    object.insert("generation".to_owned(), serde_json::json!(record.generation));
    if let Some(listen) = &record.listen {
        let listener = match listen {
            ListenValue::Listener(listener) => serde_json::to_value(listener),
            ListenValue::Disabled(disabled) => serde_json::to_value(disabled),
        }
        .unwrap_or(Value::Null);
        object.insert("listener".to_owned(), listener);
    }
    // `siteDtoForEntry` appends these three after the whole base DTO, so they
    // trail `listener` rather than sitting next to the record's own fields.
    if let Some(relationships) = relationships_projection(record, records, statuses) {
        object.insert("relationships".to_owned(), relationships);
    }
    if let Some(candidates) = dependency_candidates(record, records, statuses) {
        object.insert("dependencyCandidates".to_owned(), candidates);
    }
    Value::Object(object)
}

#[cfg(test)]
mod tests {
    use super::*;
    use http_body_util::BodyExt as _;
    use serde_json::json;

    fn managed_record(uid: &str) -> PersistentServiceRecord {
        let mut record = PersistentServiceRecord::new_managed(
            uid.to_owned(),
            "/tmp".to_owned(),
            vec!["true".to_owned()],
            "test".to_owned(),
        );
        record.to = Some("demo.localhost".to_owned());
        record
    }

    #[test]
    fn pin_port_query_accepts_a_port_or_auto_and_rejects_missing_values() {
        assert_eq!(parse_pin_port_query(Some("port=5173")), Some(PinPortQuery::Port(5173)));
        assert_eq!(parse_pin_port_query(Some("x=1&port=auto")), Some(PinPortQuery::Auto));
        assert_eq!(parse_pin_port_query(Some("port=65535")), Some(PinPortQuery::Port(65535)));
        assert_eq!(
            parse_pin_port_query(Some("port=%36%35%35%33%35")),
            Some(PinPortQuery::Port(65535))
        );
        assert_eq!(parse_pin_port_query(Some("port=0")), None);
        assert_eq!(parse_pin_port_query(Some("port=65536")), None);
        assert_eq!(parse_pin_port_query(Some("port=1.5")), None);
        assert_eq!(parse_pin_port_query(Some("port=")), None);
        assert_eq!(parse_pin_port_query(Some("other=1")), None);
        assert_eq!(parse_pin_port_query(None), None);
    }

    #[test]
    fn site_dto_includes_candidates_after_ports_and_keeps_the_pin_in_registration() {
        let mut record = managed_record("9".repeat(32).as_str());
        record.generation = 2;
        record.routes = Some(vec![serde_json::json!({"path": "/", "portEnv": "PORT"})]);
        record.pinned_upstream_port = Some(4101);
        record.path_rewrites = Some(vec![rpx_core::registry::PathRewriteConfig {
            from: Some("/api".to_owned()),
            to: Some("127.0.0.1:4101".to_owned()),
            strip_prefix: Some(true),
            extra: serde_json::Map::new(),
        }]);
        let status = ServiceStatus {
            uid: record.uid.clone(),
            state: crate::runtime::ServiceState::Running,
            pid: Some(42),
            port: Some(4101),
            ports: vec![("PORT".to_owned(), 4101)],
            upstreams: vec![
                crate::upstream::UpstreamCandidate {
                    port: 4100,
                    kind: crate::port_discovery::UpstreamKind::Web,
                    selected: false,
                    pinned: false,
                },
                crate::upstream::UpstreamCandidate {
                    port: 4101,
                    kind: crate::port_discovery::UpstreamKind::Other,
                    selected: true,
                    pinned: true,
                },
            ],
            active_connections: 0,
            active_websockets: 0,
            uptime_seconds: 1,
            idle_ms: 0,
            last_access_ms: 0,
            error: None,
        };
        let dto = site_dto(
            &record,
            Some(&status),
            std::slice::from_ref(&status),
            std::slice::from_ref(&record),
            None,
        );
        let keys: Vec<&str> = dto.as_object().expect("object").keys().map(String::as_str).collect();
        let ports = keys.iter().position(|key| *key == "ports").expect("ports");
        let upstreams = keys.iter().position(|key| *key == "upstreams").expect("upstreams");
        let rewrites = keys.iter().position(|key| *key == "pathRewrites").expect("pathRewrites");
        assert!(ports < upstreams && upstreams < rewrites, "{keys:?}");
        assert_eq!(dto["upstreams"][1]["pinned"], true);
        assert_eq!(dto["registration"]["pinnedUpstreamPort"], 4101);
    }

    #[test]
    fn dashboard_html_is_self_contained_and_marks_bootstrap() {
        let page = render_dashboard_html(RenderOptions {
            scope: "global",
            bootstrap: json!({ "status": { "services": [], "daemon": { "version": "0.14.0-alpha.2" } } }),
            site_path: "/__rpx__",
            boot: false,
            management_url: None,
            daemon_version: None,
        });
        assert!(page.starts_with("<!doctype html>"));
        assert!(page.contains("id=\"services-table\""));
        assert!(!page.contains("id=\"detail-container\""));
        assert!(page.contains("window.__RPX__ = "));
        assert!(!page.contains("text/event-stream"));
        // The tall log pane height from the baseline stylesheet.
        assert!(page.contains("height: clamp(360px, 60vh, 800px)"));
    }

    #[test]
    fn site_panel_renders_detail_container_and_home_link() {
        let page = render_dashboard_html(RenderOptions {
            scope: "site",
            bootstrap: json!({ "status": { "uid": "x", "host": "demo.localhost" }, "managementUrl": "https://127.0.0.1:7777/", "daemonVersion": "0.14.0-alpha.2" }),
            site_path: "/__rpx__",
            boot: false,
            management_url: Some("https://127.0.0.1:7777/"),
            daemon_version: Some("0.14.0-alpha.2"),
        });
        assert!(page.contains("id=\"detail-container\""));
        assert!(page.contains("id=\"site-home-link\""));
        assert!(page.contains("rpx v0.14.0-alpha.2"));
        assert!(!page.contains("id=\"services-table\""));
    }

    /// The panel script is the baseline's own text, so the two sides ship
    /// byte-identical behaviour. A single extra escape (`\u2026` for `…`,
    /// `\\n` for `\n`) changes what the browser executes — the log tail stops
    /// splitting lines — and no page-level assertion would say why.
    #[test]
    fn app_script_uses_baseline_escapes() {
        let script = template_body(DASHBOARD_APP_SCRIPT);
        for expected in [
            r"replace(/.$/, '')",
            "text !== '…'",
            "showResult(result, '…')",
            r"endsWith('\n') ? event.data : event.data + '\n'",
            "'${alias.url}'",
        ] {
            assert!(
                script.contains(expected),
                "embedded script lost the baseline spelling: {expected}"
            );
        }
        for over_escaped in [r"\u2026", r"\${", r"'\\n'", r"replace(/\.$/, ''"] {
            assert!(
                !script.contains(over_escaped),
                "embedded script carries an extra escape: {over_escaped}"
            );
        }
    }

    /// Every asset must render with only the values the port supplies: a
    /// placeholder nobody fills (or a stale `{{` in the markup) would ship
    /// literally into the page.
    #[test]
    fn rendered_pages_have_no_leftover_placeholders() {
        let pages = [
            render_dashboard_html(RenderOptions {
                scope: "global",
                bootstrap: json!({ "status": { "services": [], "daemon": { "version": "1.0.0" } } }),
                site_path: "/__rpx__",
                boot: false,
                management_url: None,
                daemon_version: None,
            }),
            render_dashboard_html(RenderOptions {
                scope: "site",
                bootstrap: json!({ "status": {}, "managementUrl": "https://127.0.0.1:1/", "daemonVersion": "1.0.0" }),
                site_path: "/__rpx__",
                boot: false,
                management_url: Some("https://127.0.0.1:1/"),
                daemon_version: Some("1.0.0"),
            }),
            render_dashboard_html(RenderOptions {
                scope: "site",
                bootstrap: json!({ "status": {} }),
                site_path: "/__rpx__",
                boot: true,
                management_url: None,
                daemon_version: None,
            }),
            render_trust_page("/ca.crt", &[]),
            render_trust_page("/ca.crt", &["https://127.0.0.1:7777/".to_owned()]),
        ];
        for page in &pages {
            assert!(!page.contains("{{"), "unfilled placeholder in rendered page");
            assert!(!page.contains("Generated from the pinned TS baseline"));
        }
    }

    #[test]
    fn bootstrap_json_escapes_script_breakout() {
        let malicious = json!({ "status": { "note": "</script><script>alert(1)</script>" } });
        let encoded = safe_bootstrap_json(&malicious);
        assert!(!encoded.contains("</script>"));
        assert!(encoded.contains("\\u003c/script\\u003e"));
    }

    async fn body_string(mut response: http::Response<RespBody>) -> String {
        let bytes = response.body_mut().collect().await.expect("body").to_bytes();
        String::from_utf8_lossy(&bytes).into_owned()
    }

    #[tokio::test]
    async fn splash_pages_align_status_codes_and_headers() {
        let starting = render_starting_page("demo.localhost", 4_000, Some("listening on 3000"));
        assert_eq!(starting.status(), StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(starting.headers().get("retry-after").and_then(|v| v.to_str().ok()), Some("2"));
        assert_eq!(
            starting.headers().get("content-security-policy").and_then(|v| v.to_str().ok()),
            Some("default-src 'none'; style-src 'unsafe-inline'")
        );
        assert_eq!(
            starting.headers().get("x-content-type-options").and_then(|v| v.to_str().ok()),
            Some("nosniff")
        );
        let starting_body = body_string(starting).await;
        assert!(starting_body.contains("Starting demo.localhost…"));
        assert!(starting_body.contains("http-equiv=\"refresh\""));
        assert!(starting_body.contains("listening on 3000"));

        let ansi = render_starting_page("demo.localhost", 1_000, Some("\u{1b}[31mred\u{1b}[0m"));
        let ansi_body = body_string(ansi).await;
        assert!(ansi_body.contains("red"));
        assert!(!ansi_body.contains("\u{1b}["));

        let failed = render_failed_page("<b>evil</b>", "boom & <x>", "");
        assert_eq!(failed.status(), StatusCode::BAD_GATEWAY);
        assert_eq!(
            failed.headers().get("content-security-policy").and_then(|v| v.to_str().ok()),
            Some("default-src 'none'; style-src 'unsafe-inline'")
        );
        let failed_body = body_string(failed).await;
        assert!(!failed_body.contains("<b>evil</b>"));
        assert!(failed_body.contains("&lt;b&gt;evil&lt;/b&gt; failed to start"));
        assert!(failed_body.contains("boom &amp; &lt;x&gt;"));
        assert!(failed_body.contains("No output was captured."));

        let paused = render_auto_start_paused_page("demo.localhost", 5, 3);
        assert_eq!(paused.status(), StatusCode::SERVICE_UNAVAILABLE);
        assert!(paused.headers().get("content-security-policy").is_none());
        let paused_body = body_string(paused).await;
        assert!(paused_body.contains("3 of 5"));
        assert!(paused_body.contains("is not running"));
    }

    #[test]
    fn trust_page_covers_all_platforms_and_escapes_urls() {
        let page = render_trust_page("/ca.crt", &["https://console.test:7777".to_owned()]);
        for section in ["iOS", "Android", "macOS", "Linux", "Windows"] {
            assert!(page.contains(&format!("<h2>{section}</h2>")));
        }
        assert!(page.contains("href=\"/ca.crt\""));
        assert!(page.contains("https://console.test:7777"));
    }

    #[test]
    fn site_dto_exposes_activity_and_capabilities() {
        let uid = "a".repeat(32);
        let record = managed_record(&uid);
        let dto = site_dto(&record, None, &[], &[], None);
        let capabilities = dto["capabilities"].as_object().expect("capabilities");
        assert_eq!(capabilities["canStart"], json!(true));
        assert_eq!(capabilities["canRestart"], json!(false));
        assert_eq!(capabilities["canStop"], json!(false));
        assert_eq!(capabilities["canTailLogs"], json!(true));
        let activity = dto["activity"].as_object().expect("activity");
        assert_eq!(activity["activeHttp"], json!(0));
        assert_eq!(activity["activeWebSockets"], json!(0));
        assert_eq!(dto["host"], json!("demo.localhost"));
        assert_eq!(dto["kind"], json!("managed"));
    }

    #[test]
    fn site_dto_reports_relationships_in_the_baseline_shape() {
        // The panel reads `relationships.dependencies`; a bare array here would
        // render "No dependencies" for a service that has them.
        let owner_uid = "a".repeat(32);
        let dep_uid = "b".repeat(32);
        let user_uid = "c".repeat(32);
        let missing_selector = "id:gone".to_owned();

        let mut owner = managed_record(&owner_uid);
        owner.id = Some("app".to_owned());
        owner.depends_on = Some(vec![json!({ "uid": dep_uid, "alias": "api" })]);
        owner.depends_on_selector = Some(vec![json!(missing_selector.clone())]);

        let mut dependency = managed_record(&dep_uid);
        dependency.id = Some("api".to_owned());

        let mut user = managed_record(&user_uid);
        user.id = Some("web".to_owned());
        user.depends_on = Some(vec![json!({ "uid": owner_uid, "alias": "main" })]);

        let records = vec![owner.clone(), dependency, user];
        let dto = site_dto(&owner, None, &[], &records, None);
        let relationships = dto["relationships"].as_object().expect("relationships object");
        assert_eq!(
            relationships.keys().collect::<Vec<_>>(),
            ["dependencies", "usedBy", "unresolvedDependencies"]
        );

        let dependencies = relationships["dependencies"].as_array().expect("dependencies");
        assert_eq!(dependencies.len(), 1);
        let target = dependencies[0].as_object().expect("target");
        assert_eq!(
            target.keys().collect::<Vec<_>>(),
            ["uid", "id", "host", "state", "siteUrl", "dashboardUrl", "alias", "cwd"]
        );
        assert_eq!(target["id"], json!("api"));
        assert_eq!(target["state"], json!("sleeping"));
        assert_eq!(target["alias"], json!("api"));
        assert_eq!(target["dashboardUrl"], json!("https://demo.localhost/__rpx__/"));

        let used_by = relationships["usedBy"].as_array().expect("usedBy");
        assert_eq!(used_by.len(), 1);
        assert_eq!(used_by[0]["id"], json!("web"));
        assert_eq!(used_by[0]["alias"], json!("main"));

        let unresolved =
            relationships["unresolvedDependencies"].as_array().expect("unresolvedDependencies");
        assert_eq!(unresolved.len(), 1);
        assert_eq!(unresolved[0]["selector"], json!(missing_selector));
        assert_eq!(unresolved[0]["state"], json!("missing"));

        // A service with no edges in either direction omits the field entirely.
        let plain = managed_record(&"d".repeat(32));
        assert!(site_dto(&plain, None, &[], &[], None).get("relationships").is_none());
    }

    #[test]
    fn relationships_report_an_ambiguous_selector_as_ambiguous() {
        let owner_uid = "a".repeat(32);
        let mut owner = managed_record(&owner_uid);
        owner.depends_on_selector = Some(vec![json!("id:dup")]);
        let mut first = managed_record(&"b".repeat(32));
        first.id = Some("dup".to_owned());
        let mut second = managed_record(&"c".repeat(32));
        second.id = Some("dup".to_owned());

        let records = vec![owner.clone(), first, second];
        let dto = site_dto(&owner, None, &[], &records, None);
        assert_eq!(dto["relationships"]["unresolvedDependencies"][0]["state"], json!("ambiguous"));
    }
}
