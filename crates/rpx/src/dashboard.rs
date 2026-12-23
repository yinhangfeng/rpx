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
use rpx_core::registry::{ListenValue, Persistence, PersistentServiceRecord};
use serde_json::Value;

use crate::http_util::{RespBody, escape_html, html_response};
use crate::runtime::ServiceStatus;

/// Brand SVG glyph (baseline `dashboard-icon.ts`). White outlines on the rpx
/// blue tile, kept inline so the panel has no favicon fetch.
const DASHBOARD_GLYPH: &str = "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 48 48\">\n  <rect width=\"48\" height=\"48\" rx=\"8\" fill=\"#2563EB\"/>\n  <g fill=\"#FFFFFF\" fill-rule=\"evenodd\" transform=\"translate(2 14)\">\n    <path d=\"M1 3H7.2C11 3 12.8 5 12.8 7.4C12.8 9.3 11.7 10.7 9.9 11.4L13.8 17H9.7L6.4 12H4.2V17H1Z M4.2 5.8V9.3H7C8.7 9.3 9.5 8.7 9.5 7.55C9.5 6.4 8.7 5.8 7 5.8Z\"/>\n    <path d=\"M15 3H21.5C25.6 3 27.5 5.2 27.5 7.75C27.5 10.5 25.5 12.5 21.4 12.5H18.3V17H15Z M18.3 5.8V9.7H21.1C23.1 9.7 24.1 9.1 24.1 7.75C24.1 6.4 23.1 5.8 21.1 5.8Z\"/>\n    <path d=\"M28.6 3H32.5L35.7 7.8L38.9 3H42.8L37.7 9.8L43.2 17H39.1L35.7 11.9L32.3 17H28.3L33.6 9.8Z\"/>\n  </g>\n</svg>";

/// Percent-encode the glyph into a `data:image/svg+xml` URI (baseline encodes
/// the same string via `encodeURIComponent`).
#[must_use]
pub(crate) fn dashboard_icon() -> String {
    let mut encoded = String::with_capacity(DASHBOARD_GLYPH.len());
    for byte in DASHBOARD_GLYPH.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                encoded.push(byte as char);
            }
            _ => {
                let _ = write!(encoded, "%{byte:02X}");
            }
        }
    }
    format!("data:image/svg+xml,{encoded}")
}

/// Inline panel stylesheet, verbatim from the TS baseline `STYLE`.
const DASHBOARD_STYLE: &str = r#"
  :root { color-scheme: dark }
  * { box-sizing: border-box }
  body {
    margin: 0; min-height: 100vh; padding: 1.25rem;
    font: 13px/1.5 ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif;
    background: #0b0c0f; color: #e7e9ee;
  }
  h1 { font-size: 1.05rem; margin: 0; font-weight: 600 }
  h2 { font-size: .85rem; margin: 1.25rem 0 .5rem; color: #9aa1ad; text-transform: uppercase; letter-spacing: .04em }
  a { color: #8ab4f8; text-decoration: none }
  code, pre {
    font: 12px/1.45 ui-monospace, SFMono-Regular, Menlo, monospace; color: #cbd2dc;
  }
  code { background: #16181d; padding: .1rem .35rem; border-radius: 4px }
  .meta { color: #9aa1ad; margin-top: .25rem }
  .daemon-version { font-weight: 500 }
  .site-header { display: inline-flex; align-items: center; gap: .75rem; margin: 0 0 12px }
  .site-home-link {
    display: inline-flex; align-items: center; min-height: 32px; padding: 0 12px;
    border: 1px solid #334155; border-radius: 8px; color: #cbd5e1; text-decoration: none;
  }
  .site-home-link:hover { border-color: #64748b; color: #f8fafc }
  .global-trust-link { margin-left: .5rem; font-size: .9em }
  .table-wrap { overflow-x: auto; border: 1px solid #23262d; border-radius: 8px }
  table { border-collapse: collapse; width: 100%; white-space: nowrap }
  th, td { text-align: left; padding: .45rem .7rem; border-bottom: 1px solid #1c1f26 }
  th { color: #9aa1ad; font-weight: 500; background: #101216; position: sticky; top: 0 }
  /* The Uptime/Idle columns tick on every poll. Under the default auto table
    layout a duration that gains a digit widens its column and shifts every
    column to its right, so the whole list jumps while the user is reading it.
    Fixed layout takes column widths from the colgroup and ignores content;
    tabular numerals keep the digits themselves from jittering. */
  #services-table { table-layout: fixed }
  #services-table th, #services-table td { overflow: hidden; text-overflow: ellipsis }
  #services-table .service-row-link, #services-table .cwd-path {
    overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  }
  #services-table .cwd-path { max-width: 100% }
  .num { font-variant-numeric: tabular-nums }
  tr.service-row a { display: block; color: inherit; text-decoration: none }
  tr.service-row:hover { background: #12151b }
  .row-actions { display: flex; align-items: center; gap: .3rem }
  /* Four controls (Start/Restart/Stop + Open + Local) do not fit on one line in
    a fixed-width column; wrapping keeps the last one clickable. */
  td.actions-cell { white-space: normal }
  td.actions-cell .open-service-button { margin-left: .3rem }
  .row-action { padding: .15rem .45rem; font-size: 11px; white-space: nowrap; border-radius: 5px }
  .open-service-button {
    display: inline-flex !important; align-items: center; padding: .2rem .55rem;
    border: 1px solid #323846; border-radius: 6px; color: #8ab4f8 !important;
  }
  .open-service-button:hover { border-color: #4a5264 }
  .open-service-button.local-link { color: #9aa1ad !important }
  .url-line { display: block }
  .url-line.local-url { color: #9aa1ad; font-size: .92em }
  .meta-local { margin-left: .5rem; color: #9aa1ad }
  /* Row-action feedback is a fixed overlay so it can never reflow the table. */
  .toast {
    position: fixed; right: 1.25rem; bottom: 1.25rem; z-index: 10;
    max-width: min(60ch, 90vw); padding: .6rem .9rem;
    background: #16181d; border: 1px solid #323846; border-radius: 8px;
    box-shadow: 0 8px 24px rgba(0, 0, 0, .45); color: #cbd2dc;
    overflow-wrap: anywhere;
  }
  .toast.error { border-color: #7f2d2d; color: #fca5a5 }
  .dot { display: inline-block; width: 9px; height: 9px; border-radius: 50%; margin-right: .4rem }
  .dot.running, .dot.active { background: #4ade80 }
  .dot.sleeping { background: #6b7280 }
  .dot.starting { background: #facc15 }
  .dot.failed { background: #f87171 }
  .detail { padding: 1rem; border: 1px solid #23262d; border-radius: 8px; background: #101216; max-width: 980px }
  .kv { display: grid; grid-template-columns: 130px 1fr; gap: .3rem .75rem; margin: .75rem 0 }
  .kv dt { color: #9aa1ad }
  .kv dd { margin: 0; overflow-wrap: anywhere }
  .back { margin: 0 0 .5rem }
  .open-link { margin-right: .5rem }
  .actions { display: flex; gap: .5rem; margin: .75rem 0 }
  button {
    background: #1d2230; color: #e7e9ee; border: 1px solid #323846; border-radius: 6px;
    padding: .35rem .8rem; font: inherit; cursor: pointer;
  }
  button:hover { border-color: #4a5264 }
  button:disabled { opacity: .4; cursor: default }
  .result { margin: .5rem 0; color: #9aa1ad; min-height: 1.2em }
  .result.error { color: #f87171 }
  pre.log {
    margin: .5rem 0 0; padding: .75rem; height: clamp(360px, 60vh, 800px); overflow: auto;
    background: #0a0b0e; border: 1px solid #23262d; border-radius: 8px; white-space: pre-wrap;
  }
  .env-table td:first-child { color: #8ab4f8 }
  .relationship-list { margin: .5rem 0; padding: 0; list-style: none }
  .relationship-row { display: flex; flex-wrap: wrap; align-items: center; gap: .4rem .65rem; padding: .4rem 0; border-bottom: 1px solid #1c1f26 }
  .relationship-row:last-child { border-bottom: 0 }
  /* .meta is a block caption elsewhere; inside a row it must sit on the
    same line as the code chips instead of dropping by its margin. */
  .relationship-row > .meta { margin-top: 0 }
  .relationship-state { display: inline-flex; align-items: center; color: #9aa1ad; font-size: .9em }
  .relationship-state .dot { margin-right: .35rem }
  .relationship-actions { display: inline-flex; gap: .5rem; margin-left: auto }
  .relationship-unavailable { color: #6b7280; cursor: not-allowed }
  .dependency-cwd { color: #9aa1ad; max-width: min(46ch, 60vw); overflow: hidden; text-overflow: ellipsis; white-space: nowrap }
  /* Dependency editor: alias | registered service | selector | Bind, with the
    selector taking the slack. Every control shares one themed look; the grid
    keeps the row from reflowing as option labels change length. */
  .deps-editor {
    display: grid; grid-template-columns: 10ch 22ch minmax(18ch, 1fr) auto auto;
    gap: .5rem; align-items: center; margin: 0; max-width: 980px;
  }
  .deps-editor input, .deps-editor select {
    width: 100%; min-width: 0; padding: .35rem .55rem;
    background: #0a0b0e; color: #e7e9ee; font: inherit;
    border: 1px solid #323846; border-radius: 6px;
  }
  .deps-editor input::placeholder { color: #6b7280 }
  .deps-editor input:focus, .deps-editor select:focus { outline: none; border-color: #4a5264 }
  .deps-editor button { white-space: nowrap }
  .deps-hint { margin: 0; font-size: .92em; color: #9aa1ad }
  .deps-editors-head { display: flex; flex-wrap: wrap; align-items: center; gap: .5rem .75rem; margin: .6rem 0 0 }
  .deps-editors-head button { padding: .25rem .6rem; font-size: .95em }
  [data-dep-rows] { display: grid; gap: .4rem; margin: .5rem 0 0 }
  @media (max-width: 720px) {
    .deps-editor { grid-template-columns: 1fr 1fr auto auto }
    .deps-editor [data-dep-selector] { grid-column: 1 / -1 }
    .deps-editor [data-dep-alias] { grid-column: 1 / 2 }
  }
  .hidden { display: none }
  /* Boot (interstitial) mode: the dashboard stands in for the app while it
    starts. A banner carries the boot state; incidental detail rows are hidden
    via [data-boot-hide], leaving state, actions and the live log. */
  .boot-banner {
    display: flex; align-items: center; gap: .75rem; max-width: 980px;
    margin: 0 0 1rem; padding: .9rem 1rem;
    border: 1px solid #23262d; border-radius: 8px; background: #101216;
  }
  .boot-banner p { margin: 0 }
  #boot-banner-sub { color: #9aa1ad; margin-top: .15rem }
  .boot-banner .spinner {
    width: 16px; height: 16px; flex: none; border-radius: 50%;
    border: 2px solid #3a3f4b; border-top-color: #8ab4f8;
    animation: spin .8s linear infinite;
  }
  .boot-banner .dot { width: 12px; height: 12px; flex: none; border-radius: 50%; background: #f87171 }
  .boot-banner.running .dot { background: #4ade80 }
  .boot-banner.sleeping .dot { background: #6b7280 }
  @keyframes spin { to { transform: rotate(360deg) } }
  body.boot-mode [data-boot-hide] { display: none }
"#;

include!("dashboard_script.rs");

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
#[allow(clippy::too_many_lines, clippy::needless_pass_by_value)]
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

    let boot_banner = if boot_mode {
        "<div id=\"boot-banner\" class=\"boot-banner starting\"><span class=\"spinner\" data-field=\"boot-icon\"></span><p><strong data-field=\"boot-title\">Starting…</strong><br><span id=\"boot-banner-sub\" data-field=\"boot-sub\"></span></p></div>".to_owned()
    } else {
        String::new()
    };

    let site_home_link = if options.scope == "site" && !boot_mode && management_url.is_some() {
        format!(
            "<a id=\"site-home-link\" class=\"site-home-link\" href=\"{}\">Home</a>",
            escape_html(&management_url.unwrap_or_default())
        )
    } else {
        String::new()
    };
    let version_span = daemon_version
        .map(|version| {
            format!(
                "<span id=\"site-daemon-version\" class=\"daemon-version\">rpx v{}</span>",
                escape_html(version.as_ref())
            )
        })
        .unwrap_or_default();
    let site_header = if options.scope == "site"
        && (!site_home_link.is_empty() || !version_span.is_empty())
    {
        format!(
            "<div id=\"site-header\" class=\"site-header\" aria-label=\"Dashboard navigation\">{site_home_link}{version_span}</div>"
        )
    } else {
        String::new()
    };

    let global_daemon_version = options
        .bootstrap
        .pointer("/status/daemon/version")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_owned();
    let global_section = if options.scope == "global" {
        let version_text = if global_daemon_version.is_empty() {
            String::new()
        } else {
            format!("rpx v{} · ", escape_html(&global_daemon_version))
        };
        format!(
            r#"
    <h1>rpx dashboard</h1>
    <p class="meta" id="global-meta"><span id="global-daemon-version" class="daemon-version">{version_text}</span><span id="global-status-meta"></span><span id="global-resources"> · -</span><a id="global-trust-link" class="global-trust-link" href="/trust">证书安装说明</a></p>
    <h2>Services</h2>
    <div class="table-wrap">
      <table id="services-table">
        <colgroup>
          <col style="width: 2.5rem">
          <col style="width: 11rem">
          <col style="width: 10rem">
          <col style="width: 16rem">
          <col style="width: 20rem">
          <col style="width: 5.5rem">
          <col style="width: 9rem">
          <col style="width: 5.5rem">
          <col style="width: 7.5rem">
          <col style="width: 7.5rem">
          <col style="width: 5rem">
          <col style="width: 12rem">
          <col style="width: 16rem">
        </colgroup>
        <thead><tr><th></th><th>ID</th><th>Host</th><th>Public URL</th><th>CWD</th><th>Kind</th><th>Upstream / port</th><th>PID</th><th>Uptime</th><th>Idle</th><th>HTTP/WS</th><th>Registered</th><th>Actions</th></tr></thead>
        <tbody id="services-body"></tbody>
      </table>
    </div>
    <div id="toast" class="toast" role="status" aria-live="polite" hidden></div>
    "#
        )
    } else {
        format!("{site_header}{boot_banner}<div id=\"detail-container\"></div>")
    };

    let title = if boot_mode { "Starting service" } else { "rpx dashboard" };
    let body_class = if boot_mode { " class=\"boot-mode\"" } else { "" };
    let icon = dashboard_icon();

    format!(
        r#"<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="icon" type="image/svg+xml" href="{icon}">
<title>{title}</title>
<style>{style}</style>
</head>
<body{body_class}>
{global_section}
<!-- status endpoint: {status_literal} -->
<script>
window.__RPX__ = {bootstrap_json}
</script>
<script>{app_script}</script>
</body>
</html>"#,
        style = DASHBOARD_STYLE,
        bootstrap_json = safe_bootstrap_json(&Value::Object(bootstrap)),
        app_script = DASHBOARD_APP_SCRIPT,
    )
}

/// Render the trust instructions page (baseline `renderTrustPage`).
#[must_use]
pub(crate) fn render_trust_page(ca_url: &str, management_urls: &[String]) -> String {
    let urls_html = if management_urls.is_empty() {
        String::new()
    } else {
        let links = management_urls
            .iter()
            .map(|url| format!("<a href=\"{}\">{}</a>", escape_html(url), escape_html(url)))
            .collect::<Vec<_>>()
            .join(" ");
        format!("<p class=\"meta\">Console: {links}</p>")
    };
    let ca_url_html = escape_html(ca_url);
    format!(
        r#"<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Trust rpx CA</title>
<style>{DASHBOARD_STYLE}</style>
</head>
<body>
  <main class="detail" style="max-width: 720px">
    <h1>Trust the rpx local CA</h1>
    {urls_html}
    <p>Download the certificate: <a href="{ca_url_html}">{ca_url_html}</a></p>
    <h2>iOS</h2>
    <p>Open the link in Safari, allow the profile download, then enable it under
    Settings → General → VPN &amp; Device Management. Finally turn on full trust
    under Settings → General → About → Certificate Trust Settings.</p>
    <h2>Android</h2>
    <p>Download the PEM, then Settings → Security → Encryption &amp; credentials
    → Install a certificate → CA certificate. Browsers on Android may still
    require per-app user-cert opt-in.</p>
    <h2>macOS</h2>
    <p>Open the file in Keychain Access, double-click the rpx certificate,
    expand Trust, set "When using this certificate" to Always Trust.</p>
    <h2>Linux</h2>
    <p>On Fedora/RHEL: <code>sudo cp rpx.crt /etc/pki/ca-trust/source/anchors/ &amp;&amp; sudo update-ca-trust extract</code>.
    On Debian/Ubuntu: copy to <code>/usr/local/share/ca-certificates/</code> and run <code>sudo update-ca-certificates</code>.</p>
    <h2>Windows</h2>
    <p><code>certutil -addstore -user Root rpx.crt</code>, or double-click the
    file → Install Certificate → Current User → Trusted Root Certification Authorities.</p>
  </main></body>
</html>"#
    )
}

// ---------------------------------------------------------------------------
// Splash placeholders (baseline `site-splash.ts`)
// ---------------------------------------------------------------------------

const SPLASH_STYLE: &str = r#"
  :root { color-scheme: light dark }
  * { box-sizing: border-box }
  body {
    margin: 0; min-height: 100vh; display: grid; place-items: center;
    font: 15px/1.5 ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif;
    background: #0b0c0f; color: #e7e9ee;
  }
  .card { width: min(92vw, 540px); padding: 2.25rem 2.5rem; }
  .row { display: flex; align-items: center; gap: .75rem; }
  h1 { font-size: 1.15rem; margin: 0; font-weight: 600; letter-spacing: -.01em }
  p { margin: .5rem 0 0; color: #9aa1ad }
  code { color: #cbd2dc; background: #16181d; padding: .1rem .4rem; border-radius: 5px }
  pre {
    margin: 1.25rem 0 0; padding: 1rem; max-height: 40vh; overflow: auto;
    background: #16181d; border: 1px solid #23262d; border-radius: 8px;
    font: 12px/1.45 ui-monospace, SFMono-Regular, Menlo, monospace; color: #aeb6c2;
    white-space: pre-wrap; word-break: break-word;
  }
  .spinner {
    width: 16px; height: 16px; border-radius: 50%;
    border: 2px solid #3a3f4b; border-top-color: #8ab4f8;
    animation: spin .8s linear infinite;
  }
  .dot { width: 10px; height: 10px; border-radius: 50%; background: #f87171 }
  @keyframes spin { to { transform: rotate(360deg) } }
"#;

fn splash_page(title: &str, body: &str, refresh_seconds: u64) -> String {
    let refresh = if refresh_seconds > 0 {
        format!("<meta http-equiv=\"refresh\" content=\"{refresh_seconds}\">")
    } else {
        String::new()
    };
    format!(
        r#"<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
{refresh}
<title>{title}</title>
<style>{style}</style>
</head>
<body><main class="card">{body}</main></body>
</html>"#,
        title = escape_html(title),
        style = SPLASH_STYLE,
    )
}

fn splash_response(
    status: StatusCode,
    body: String,
    retry_after: Option<&str>,
) -> http::Response<RespBody> {
    let mut response = html_response(status, body);
    response
        .headers_mut()
        .insert(http::header::CACHE_CONTROL, http::HeaderValue::from_static("no-store"));
    if let Some(retry_after) = retry_after {
        let header = http::HeaderValue::from_str(retry_after)
            .unwrap_or_else(|_| http::HeaderValue::from_static("0"));
        response.headers_mut().insert(http::header::RETRY_AFTER, header);
    }
    response
}

/// "Starting…" splash: HTTP 503 + `Retry-After`, auto-refreshes until the site
/// routes go live. Shows the tail of the boot log when present.
///
#[must_use]
pub(crate) fn render_starting_page(
    host: &str,
    since_ms: u64,
    log_tail: Option<&str>,
) -> http::Response<RespBody> {
    let seconds = std::cmp::max(1, since_ms.saturating_add(500) / 1000);
    let host_html = escape_html(host);
    let log_block = log_tail
        .filter(|tail| !tail.is_empty())
        .map(|tail| format!("<pre>{}</pre>", escape_html(tail)))
        .unwrap_or_default();
    let body = format!(
        r#"
    <div class="row"><div class="spinner"></div><h1>Starting {host_html}…</h1></div>
    <p>rpx is booting this site's dev server on demand. This page reloads itself —
    it'll switch to the app as soon as it's ready (usually a few seconds).</p>
    <p>Booting for {seconds}s.</p>
    {log_block}"#,
    );
    splash_response(
        StatusCode::SERVICE_UNAVAILABLE,
        splash_page(&format!("Starting {host}"), &body, 2),
        Some("2"),
    )
}

/// Failure splash: HTTP 502, shows the log tail and keeps a slow refresh.
#[must_use]
pub(crate) fn render_failed_page(
    host: &str,
    error: &str,
    log_tail: &str,
) -> http::Response<RespBody> {
    let log_block = if log_tail.is_empty() {
        "<p>No output was captured.</p>".to_owned()
    } else {
        format!("<pre>{}</pre>", escape_html(log_tail))
    };
    let host_html = escape_html(host);
    let body = format!(
        r#"
    <div class="row"><div class="dot"></div><h1>{host_html} failed to start</h1></div>
    <p>{error_html}</p>
    {log_block}
    <p>Fix the cause and reload — rpx retries the boot on the next request.</p>"#,
        error_html = escape_html(error),
    );
    splash_response(StatusCode::BAD_GATEWAY, splash_page(&format!("{host} failed"), &body, 5), None)
}

/// "Auto-start paused" splash: HTTP 503, no auto-refresh. Shown once the machine
/// already runs the configured maximum number of services.
#[must_use]
pub(crate) fn render_auto_start_paused_page(
    host: &str,
    limit: u64,
    running: usize,
) -> http::Response<RespBody> {
    let host_html = escape_html(host);
    let body = format!(
        r#"
    <div class="row"><div class="dot"></div><h1>{host_html} is not running</h1></div>
    <p>rpx did not boot this site automatically: {running} of {limit} allowed
    services are already running on this machine.</p>
    <p>Start it manually with <code>rpx start {host_html}</code>, or open the
    dashboard and press <strong>Start</strong>. Raise the limit with
    <code>daemon.maxAutoStartServices</code> in <code>~/.stacks/rpx/config.json</code>.</p>
    <!-- auto-start paused: {running}/{limit} -->"#,
    );
    splash_response(
        StatusCode::SERVICE_UNAVAILABLE,
        splash_page(&format!("{host} is not running"), &body, 0),
        None,
    )
}

// ---------------------------------------------------------------------------
// TS-shaped site DTO augmentation
// ---------------------------------------------------------------------------

/// Build the TS `SiteStatusDto` view for one record, layered on top of the
/// runtime's record projection so the panel script can read `activity` and
/// `capabilities` the same way it does against the TS baseline.
#[must_use]
#[allow(clippy::too_many_lines)] // one field per baseline `buildSiteStatus` line
/// Record keys in the order the baseline's in-memory entry lists them.
///
/// `serde_json` writes a struct in declaration order, which is the *on-disk*
/// order and not the baseline's: the panel's Registration block and its
/// `data-sig` are `JSON.stringify` of that object, so a different key order is a
/// different signature and a visibly different dump. Keys outside this list keep
/// their relative order after the listed ones.
const RECORD_KEY_ORDER: &[&str] = &[
    "id",
    "cwd",
    "command",
    "serviceType",
    "idleTimeoutMs",
    "listen",
    "uid",
    "kind",
    "persistence",
    "generation",
    "createdAt",
    "sleepingSinceAt",
    // Runtime fields the baseline appends when a site is published.
    "pid",
    "from",
    "pathRewrites",
];

/// Serialize the record with the baseline's key order.
fn ordered_registration(record: &PersistentServiceRecord) -> Value {
    let value = serde_json::to_value(record).unwrap_or_else(|_| serde_json::json!({}));
    let Value::Object(fields) = value else {
        return value;
    };
    let mut ordered = serde_json::Map::with_capacity(fields.len());
    for key in RECORD_KEY_ORDER {
        if let Some(value) = fields.get(*key) {
            ordered.insert((*key).to_owned(), value.clone());
        }
    }
    for (key, value) in fields {
        if !RECORD_KEY_ORDER.contains(&key.as_str()) {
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

pub(crate) fn site_dto(
    record: &PersistentServiceRecord,
    status: Option<&ServiceStatus>,
    records: &[PersistentServiceRecord],
) -> Value {
    // Mirrors the baseline's `buildSiteStatus`: a fixed key order, optional
    // fields only when they exist, and the durable record echoed as
    // `registration` so the panel can show what was registered.
    let (public_url, local_url) = crate::runtime::record_urls(record);
    let host = record.to.clone().filter(|host| !host.is_empty()).or_else(|| {
        public_url
            .as_deref()
            .and_then(|url| url.split_once("://").map(|(_, rest)| rest))
            .map(|rest| rest.split('/').next().unwrap_or(rest).to_owned())
    });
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
            "activeWebSockets": 0,
            "lastAccess": 0,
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
    if let Some(url) = &public_url {
        object.insert("publicUrl".to_owned(), serde_json::json!(url));
        // The panel link always sits under the site's own origin.
        object.insert(
            "dashboardUrl".to_owned(),
            serde_json::json!(format!("{}/__rpx__/", url.trim_end_matches('/'))),
        );
    }
    if let Some(url) = &local_url {
        object.insert("localUrl".to_owned(), serde_json::json!(url));
    }
    let relationships = crate::runtime::dependency_projection(record, records);
    if relationships.as_array().is_some_and(|edges| !edges.is_empty()) {
        object.insert("relationships".to_owned(), relationships);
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
    if let Some(upstream) = record.from.as_deref() {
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
    if let Some(rewrites) = record.path_rewrites.as_ref().filter(|list| !list.is_empty()) {
        object.insert(
            "pathRewrites".to_owned(),
            serde_json::to_value(rewrites).unwrap_or(Value::Null),
        );
    }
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
    if let Some(from) = &record.from {
        object.insert("upstream".to_owned(), serde_json::json!(from));
    }
    if let Some(port) = record.upstream_port {
        object.insert("upstreamPort".to_owned(), serde_json::json!(port));
    }
    if let Some(command) = &record.command {
        object.insert("command".to_owned(), serde_json::json!(command));
    }
    if let Some(cwd) = &record.cwd {
        object.insert("cwd".to_owned(), serde_json::json!(cwd));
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
        let starting_body = body_string(starting).await;
        assert!(starting_body.contains("Starting demo.localhost…"));
        assert!(starting_body.contains("http-equiv=\"refresh\""));
        assert!(starting_body.contains("listening on 3000"));

        let failed = render_failed_page("<b>evil</b>", "boom & <x>", "");
        assert_eq!(failed.status(), StatusCode::BAD_GATEWAY);
        let failed_body = body_string(failed).await;
        assert!(!failed_body.contains("<b>evil</b>"));
        assert!(failed_body.contains("&lt;b&gt;evil&lt;/b&gt; failed to start"));
        assert!(failed_body.contains("boom &amp; &lt;x&gt;"));
        assert!(failed_body.contains("No output was captured."));

        let paused = render_auto_start_paused_page("demo.localhost", 5, 3);
        assert_eq!(paused.status(), StatusCode::SERVICE_UNAVAILABLE);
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
        let dto = site_dto(&record, None, &[]);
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
}
