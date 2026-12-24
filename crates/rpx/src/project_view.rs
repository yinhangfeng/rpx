//! `/config` — the per-project service page, its assets and its JSON API.
//!
//! The page is rendered from the baseline's own template; the browser bundle is
//! the baseline's own transpiled output. Only the model is ported, because it is
//! the part that carries behaviour: which services exist, what they may do and
//! what the project scope allows.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;

use base64::Engine as _;
use http::{Method, StatusCode};
use rpx_core::config_resolve::ResolvedConfigSite;
use serde_json::{Value, json};

use crate::http_util::{RespBody, full_body, json_response};
use crate::project_open::{Definitions, OpenFailure};

/// Path this page answers on.
pub(crate) const PROJECT_VIEW_PATH: &str = "/config";

/// Site panel path the baseline falls back to when status omits one.
const DEFAULT_SITE_PATH: &str = "/__rpx__";

const TEMPLATE: &str = include_str!("../templates/project-view.stx");
const STYLE: &str = include_str!("../templates/project-view.css");
const CLIENT: &str = include_str!("../templates/project-view-client.js");

/// Copy the baseline renders for each locale.
struct Copy {
    title: &'static str,
    management: &'static str,
    context_label: &'static str,
    refresh: &'static str,
    refresh_label: &'static str,
    list_label: &'static str,
    service: &'static str,
    directory: &'static str,
    status: &'static str,
    actions: &'static str,
    loading: &'static str,
    connecting: &'static str,
    javascript_required: &'static str,
}

fn copy(locale: &str) -> Copy {
    if locale == "en" {
        Copy {
            title: "RPX services",
            management: "Management console",
            context_label: "Current project",
            refresh: "Refresh",
            refresh_label: "Reload project configuration and refresh service state",
            list_label: "Project services",
            service: "Service",
            directory: "Relative directory",
            status: "Status",
            actions: "Actions",
            loading: "Loading services…",
            connecting: "Connecting",
            javascript_required: "Enable JavaScript to view and manage services.",
        }
    } else {
        Copy {
            title: "RPX 服务",
            management: "管理控制台",
            context_label: "当前项目",
            refresh: "刷新",
            refresh_label: "重新读取项目配置并刷新服务状态",
            list_label: "项目服务",
            service: "服务",
            directory: "相对目录",
            status: "状态",
            actions: "操作",
            loading: "正在加载服务…",
            connecting: "连接中",
            javascript_required: "请启用 JavaScript 以查看并管理服务。",
        }
    }
}

/// `templateText`: escape directive characters too, so STX passes never
/// re-evaluate project text.
fn template_text(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for character in value.chars() {
        match character {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#39;"),
            '{' => out.push_str("&#123;"),
            '}' => out.push_str("&#125;"),
            '@' => out.push_str("&#64;"),
            other => out.push(other),
        }
    }
    out
}

fn management_link(value: &str) -> String {
    if value.chars().any(|character| character <= '\u{20}' || character == '\\') {
        return String::new();
    }
    if value.starts_with('/') && !value.starts_with("//") {
        return value.to_owned();
    }
    let Ok(url) = url::Url::parse(value) else {
        return String::new();
    };
    if !matches!(url.scheme(), "http" | "https")
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return String::new();
    }
    url.as_str().to_owned()
}

/// Same-origin path allowlist used for `openPath`/`panelPath`.
fn same_origin_path(value: &str) -> bool {
    value.starts_with('/')
        && !value.starts_with("//")
        && !value
            .chars()
            .any(|character| character <= '\u{20}' || matches!(character, '\\' | '#' | '?'))
}

/// Render the page exactly like `renderProjectViewPage`.
#[allow(clippy::too_many_arguments)]
pub(crate) fn render_page(
    api_base: &str,
    open_path: Option<&str>,
    panel_path: Option<&str>,
    management_url: &str,
    name: &str,
    branch: Option<&str>,
    embed: bool,
    theme: &str,
    locale: &str,
    expires_at: Option<u64>,
) -> Result<String, String> {
    if !api_base.starts_with('/')
        || api_base.starts_with("//")
        || api_base
            .chars()
            .any(|character| character <= '\u{20}' || matches!(character, '\\' | '#'))
    {
        return Err("Project API base must be a same-origin path".to_owned());
    }
    let url = url::Url::parse(&format!("http://rpx.invalid{api_base}"))
        .map_err(|error| error.to_string())?;
    let asset_base = url.path().trim_end_matches('/').to_owned();
    let api_base = format!(
        "{asset_base}{}",
        if url.query().is_some() {
            format!("?{}", url.query().unwrap_or_default())
        } else {
            String::new()
        }
    );
    let locale = if locale == "en" { "en" } else { "zh" };
    let theme = if matches!(theme, "dark" | "system") { theme } else { "light" };
    let open_path = open_path.filter(|value| same_origin_path(value)).unwrap_or("/open");
    let panel_path = panel_path
        .filter(|value| same_origin_path(value))
        .map_or_else(|| format!("{DEFAULT_SITE_PATH}/"), str::to_owned);
    let bootstrap = json!({
        "apiBase": api_base,
        "openPath": open_path,
        "panelPath": panel_path,
        "managementUrl": management_link(management_url),
        "name": name,
        "branch": branch,
        "embed": embed,
        "theme": theme,
        "locale": locale,
        "expiresAt": expires_at,
    });
    let rendered_bootstrap =
        serde_json::to_string(&bootstrap).map_err(|error| error.to_string())?;
    let bootstrap_base64 = base64::engine::general_purpose::STANDARD.encode(rendered_bootstrap);
    let copy = copy(locale);
    let standalone = !embed;
    let management_url_escaped = template_text(&management_link(management_url));
    let name_escaped = template_text(name);
    let branch_escaped = branch.map_or_else(String::new, template_text);
    let style_url = template_text(&format!("{asset_base}/style.css"));
    let client_script_tag = format!(
        "<script type=\"module\" src=\"{}\"></script>",
        template_text(&format!("{asset_base}/client.js"))
    );
    let icon = template_text(&crate::dashboard::dashboard_icon());
    let context: HashMap<&str, String> = HashMap::from([
        ("locale", locale.to_owned()),
        ("theme", theme.to_owned()),
        ("title", copy.title.to_owned()),
        ("icon", icon),
        ("styleUrl", style_url),
        ("clientScriptTag", client_script_tag),
        ("embed", if embed { "1" } else { "0" }.to_owned()),
        ("bootstrapBase64", bootstrap_base64),
        ("standalone", standalone.to_string()),
        ("managementUrl", management_url_escaped),
        ("management", copy.management.to_owned()),
        ("contextLabel", copy.context_label.to_owned()),
        ("name", name_escaped),
        ("branch", branch_escaped),
        ("refreshLabel", copy.refresh_label.to_owned()),
        ("refresh", copy.refresh.to_owned()),
        ("listLabel", copy.list_label.to_owned()),
        ("service", copy.service.to_owned()),
        ("directory", copy.directory.to_owned()),
        ("status", copy.status.to_owned()),
        ("actions", copy.actions.to_owned()),
        ("loading", copy.loading.to_owned()),
        ("connecting", copy.connecting.to_owned()),
        ("javascriptRequired", copy.javascript_required.to_owned()),
    ]);
    Ok(render_project_template(crate::dashboard::template_body(TEMPLATE), &context))
}

/// Evaluate the template's `@if (name)` … `@endif` blocks, then substitute
/// `{{name}}` and `{!! name !!}`.
///
/// The baseline's STX pass removes the directive tokens themselves and leaves
/// the surrounding whitespace, which is why the rendered page keeps the
/// indentation of a directive line — reproduced here by replacing only the token
/// span and keeping everything before it.
fn render_project_template(template: &str, context: &HashMap<&str, String>) -> String {
    let mut out = String::with_capacity(template.len());
    let mut index = 0;
    while let Some(start) = template[index..].find("@if (") {
        let start = index + start;
        out.push_str(&template[index..start]);
        let after = &template[start + "@if (".len()..];
        let Some(close) = matching_paren(after) else {
            out.push_str(&template[start..]);
            return out;
        };
        let expression = after[..close].trim();
        let rest = &after[close + 1..];
        let Some(end) = matching_endif(rest) else {
            out.push_str(&template[start..]);
            return out;
        };
        let truthy =
            context.get(expression).is_some_and(|value| !value.is_empty() && value != "false");
        if truthy {
            let body = render_project_template(&rest[..end], context);
            out.push_str(&body);
        }
        index = start + "@if (".len() + close + 1 + end + "@endif".len();
    }
    out.push_str(&template[index..]);
    substitute(&out, context)
}

/// Index of the `)` closing the condition, honoring nested parentheses.
fn matching_paren(text: &str) -> Option<usize> {
    let mut depth = 0usize;
    for (index, character) in text.char_indices() {
        match character {
            '(' => depth += 1,
            ')' => {
                if depth == 0 {
                    return Some(index);
                }
                depth -= 1;
            }
            _ => {}
        }
    }
    None
}

/// Offset of the `@endif` that closes the current block.
fn matching_endif(text: &str) -> Option<usize> {
    let mut depth = 0usize;
    let mut cursor = 0;
    while let Some(found) = text[cursor..].find('@') {
        let at = cursor + found;
        let rest = &text[at..];
        if rest.starts_with("@if (") {
            depth += 1;
            cursor = at + 5;
            continue;
        }
        if rest.starts_with("@endif") {
            if depth == 0 {
                return Some(at);
            }
            depth -= 1;
            cursor = at + 6;
            continue;
        }
        cursor = at + 1;
    }
    None
}

fn substitute(template: &str, context: &HashMap<&str, String>) -> String {
    let mut out = String::with_capacity(template.len());
    let mut index = 0;
    while index < template.len() {
        let rest = &template[index..];
        let raw = rest.starts_with("{!!");
        let escaped = rest.starts_with("{{");
        if !raw && !escaped {
            let character = rest.chars().next().unwrap_or_default();
            out.push(character);
            index += character.len_utf8();
            continue;
        }
        let (open, close) = if raw { ("{!!", "!!}") } else { ("{{", "}}") };
        let Some(end) = rest.find(close) else {
            out.push_str(rest);
            return out;
        };
        let name = rest[open.len()..end].trim();
        let value = context
            .get(name)
            .unwrap_or_else(|| panic!("no value supplied for template expression {name}"));
        out.push_str(value);
        index += end + close.len();
    }
    out
}

/// CSS/JS asset bodies, with the extraction provenance header removed.
pub(crate) fn style_body() -> &'static str {
    crate::dashboard::template_body(STYLE)
}

pub(crate) fn client_body() -> &'static str {
    crate::dashboard::template_body(CLIENT)
}

/// Query parameters accepted by the page and its API.
const QUERY_KEYS: [&str; 6] = ["path", "root", "embed", "theme", "lang", "refresh"];

pub(crate) fn parse_query(query: Option<&str>) -> Result<HashMap<String, String>, ()> {
    let mut values = HashMap::new();
    let Some(query) = query else {
        return Ok(values);
    };
    for pair in query.split('&').filter(|pair| !pair.is_empty()) {
        let (key, value) = pair.split_once('=').unwrap_or((pair, ""));
        let key = crate::project_open::percent_decode(key);
        if !QUERY_KEYS.contains(&key.as_str()) || values.contains_key(&key) {
            return Err(());
        }
        values.insert(key, crate::project_open::percent_decode(value));
    }
    Ok(values)
}

/// What the handler needs from the daemon.
pub(crate) trait ViewBackend: Send + Sync {
    fn descriptor(&self, config: &Path, root: Option<&str>) -> Result<Descriptor, OpenFailure>;
    fn load(&self, config: &Path) -> Result<Definitions, OpenFailure>;
    fn resolve(&self, definitions: &Definitions) -> Result<Vec<ResolvedConfigSite>, OpenFailure>;
    fn canonical(&self, path: &Path) -> Option<PathBuf>;
    /// The management console's `services` DTOs, re-sampled for an action
    /// response. Tests return an empty list.
    fn live(&self) -> Vec<Value> {
        Vec::new()
    }

    /// Run one lifecycle verb through the CLI; `Ok(uid)` on success.
    fn run(
        &self,
        verb: &str,
        definition: Option<(&Path, &str)>,
        uid: Option<&str>,
        scope_root: &Path,
    ) -> Result<String, OpenFailure>;
}

/// Project display metadata (`describeProjectConfig`).
#[derive(Debug, Clone)]
pub(crate) struct Descriptor {
    pub(crate) config_path: PathBuf,
    pub(crate) root: PathBuf,
    pub(crate) name: String,
    pub(crate) branch: Option<String>,
}

impl Descriptor {
    /// `describeProjectConfig`'s name: the git common dir's parent when it is a
    /// `.git` directory, else the root's basename.
    pub(crate) fn describe(config: &Path, root: Option<&str>) -> Result<Self, OpenFailure> {
        let root = crate::project_open::describe_root(config, root)?;
        let directory = config.parent().unwrap_or_else(|| Path::new("/"));
        let common = crate::project_open::git_output(
            &root,
            &["rev-parse", "--path-format=absolute", "--git-common-dir"],
        );
        let branch =
            crate::project_open::git_output(&root, &["symbolic-ref", "--quiet", "--short", "HEAD"]);
        let name = common
            .as_deref()
            .and_then(|common| {
                let path = Path::new(common);
                (path.file_name()?.to_str()? == ".git")
                    .then(|| path.parent()?.file_name()?.to_str().map(str::to_owned))
                    .flatten()
            })
            .or_else(|| root.file_name().and_then(|name| name.to_str()).map(str::to_owned))
            .unwrap_or_else(|| {
                directory
                    .file_name()
                    .and_then(|name| name.to_str())
                    .map_or_else(|| "Project".to_owned(), str::to_owned)
            });
        Ok(Self { config_path: config.to_path_buf(), root, name, branch })
    }
}

fn safe_label(value: &str, fallback: &str) -> String {
    let valid = !value.is_empty()
        && value.chars().count() <= 128
        && value.chars().all(|character| {
            character.is_alphanumeric() || matches!(character, '.' | '_' | ' ' | '-')
        });
    if valid { value.to_owned() } else { fallback.to_owned() }
}

fn safe_branch(value: Option<&str>) -> Option<String> {
    let value = value?;
    if value.starts_with('/') || value.chars().count() > 256 {
        return None;
    }
    value
        .chars()
        .all(|character| character.is_alphanumeric() || matches!(character, '.' | '_' | '/' | '-'))
        .then(|| value.to_owned())
}

fn unsafe_text(value: &str) -> bool {
    value.chars().any(|character| {
        character <= '\u{1f}' || ('\u{7f}'..='\u{9f}').contains(&character) || character == '\\'
    })
}

fn safe_url(value: Option<&str>) -> Option<String> {
    let value = value?;
    if value.is_empty() || value.len() > 4096 || unsafe_text(value) || value != value.trim() {
        return None;
    }
    let lower = value.to_ascii_lowercase();
    let bytes = lower.as_bytes();
    let encoded_control = bytes.windows(3).any(|window| {
        window[0] == b'%'
            && ((window[1] == b'0' || window[1] == b'1') && window[2].is_ascii_hexdigit()
                || window[1] == b'7' && window[2] == b'f'
                || window[1] == b'5' && window[2] == b'c')
    });
    if encoded_control {
        return None;
    }
    if !value.to_ascii_lowercase().starts_with("http://")
        && !value.to_ascii_lowercase().starts_with("https://")
    {
        return None;
    }
    let url = url::Url::parse(value).ok()?;
    if !matches!(url.scheme(), "http" | "https")
        || url.host_str().is_none_or(str::is_empty)
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return None;
    }
    Some(url.as_str().to_owned())
}

fn site_panel_url(local_url: Option<&str>, site_path: &str) -> Option<String> {
    let safe = safe_url(local_url)?;
    let mut url = url::Url::parse(&safe).ok()?;
    url.set_path(&format!("{}/", site_path.trim_end_matches('/')));
    url.set_query(None);
    url.set_fragment(None);
    Some(url.to_string())
}

fn valid_path(value: &str) -> bool {
    if !Path::new(value).is_absolute() || unsafe_text(value) {
        return false;
    }
    !Path::new(value).components().any(|component| {
        matches!(component, std::path::Component::CurDir | std::path::Component::ParentDir)
    })
}

fn inside(root: &Path, cwd: &Path) -> bool {
    cwd.strip_prefix(root).is_ok()
}

fn relative_path(root: &Path, cwd: &Path) -> String {
    let root_parts: Vec<_> = root.components().collect();
    let cwd_parts: Vec<_> = cwd.components().collect();
    let common =
        root_parts.iter().zip(&cwd_parts).take_while(|(left, right)| left == right).count();
    let mut parts: Vec<String> = vec!["..".to_owned(); root_parts.len() - common];
    parts.extend(
        cwd_parts[common..]
            .iter()
            .map(|component| component.as_os_str().to_string_lossy().into_owned()),
    );
    if parts.is_empty() { ".".to_owned() } else { parts.join("/") }
}

fn json_str<'a>(value: &'a Value, key: &str) -> Option<&'a str> {
    value.get(key).and_then(Value::as_str)
}

fn live_states(state: &str) -> bool {
    matches!(state, "sleeping" | "starting" | "running" | "failed" | "active")
}

fn canonical_equals(backend: &dyn ViewBackend, expected: &Path) -> bool {
    backend.canonical(expected).is_some_and(|path| path == expected)
}

fn in_scope(backend: &dyn ViewBackend, root: &Path, cwd: &str) -> bool {
    let cwd = Path::new(cwd);
    if !valid_path(&root.to_string_lossy())
        || !valid_path(&cwd.to_string_lossy())
        || !inside(root, cwd)
    {
        return false;
    }
    canonical_equals(backend, root) && canonical_equals(backend, cwd) && inside(root, cwd)
}

/// Build one `ProjectViewState` from resolved sites and the live status DTOs.
#[allow(clippy::too_many_lines)]
pub(crate) fn state_json(
    descriptor: &Descriptor,
    sites: &[ResolvedConfigSite],
    live: &[Value],
    failure: Option<&'static str>,
    backend: &dyn ViewBackend,
) -> Value {
    let root = &descriptor.root;
    // The baseline only trusts a uid that appears exactly once, on a supported
    // kind and persistence.
    let mut counts: HashMap<&str, usize> = HashMap::new();
    for service in live {
        if let Some(uid) =
            json_str(service, "uid").filter(|uid| rpx_core::registry::is_service_uid(uid))
        {
            *counts.entry(uid).or_default() += 1;
        }
    }
    let usable: Vec<&Value> = live
        .iter()
        .filter(|service| {
            let Some(uid) = json_str(service, "uid") else { return false };
            counts.get(uid) == Some(&1)
                && matches!(json_str(service, "kind"), Some("managed" | "static"))
                && matches!(json_str(service, "persistence"), Some("persistent" | "ephemeral"))
        })
        .collect();
    let by_uid: HashMap<&str, &Value> = usable
        .iter()
        .filter_map(|service| json_str(service, "uid").map(|uid| (uid, *service)))
        .collect();
    let site_path = DEFAULT_SITE_PATH;
    let mut used = HashSet::new();
    let mut rows = Vec::new();
    for site in sites {
        let uid = site.uid.clone();
        let service = uid.as_deref().and_then(|uid| by_uid.get(uid).copied());
        if let Some(uid) = &uid {
            used.insert(uid.clone());
        }
        let scoped = in_scope(backend, root, &site.cwd)
            && service.is_none_or(|service| {
                json_str(service, "cwd") == Some(site.cwd.as_str())
                    && in_scope(backend, root, json_str(service, "cwd").unwrap_or_default())
            });
        let state = service
            .and_then(|service| json_str(service, "state"))
            .filter(|state| live_states(state))
            .map_or_else(
                || if uid.is_none() { "unregistered" } else { "unknown" }.to_owned(),
                str::to_owned,
            );
        let mut actions = Vec::new();
        if scoped
            && service.and_then(|service| json_str(service, "kind")).unwrap_or("managed")
                == "managed"
        {
            let can_start = service.is_none_or(|service| {
                service.pointer("/capabilities/canStart").and_then(Value::as_bool) == Some(true)
            });
            if (site.ref_name.is_some() || service.is_some()) && can_start {
                actions.push("start");
            }
            if service
                .and_then(|service| service.pointer("/capabilities/canStop"))
                .and_then(Value::as_bool)
                == Some(true)
            {
                actions.push("stop");
            }
            if service
                .and_then(|service| service.pointer("/capabilities/canRestart"))
                .and_then(Value::as_bool)
                == Some(true)
            {
                actions.push("restart");
            }
        }
        let name = site
            .ref_name
            .clone()
            .or_else(|| site.id.clone())
            .or_else(|| site.to.clone())
            .unwrap_or_else(|| format!("Service {}", site.index + 1));
        let registered = site.registered || uid.is_some();
        let mut row = serde_json::Map::new();
        row.insert(
            "key".to_owned(),
            json!(site.ref_name.clone().unwrap_or_else(|| format!("config:{}", site.index))),
        );
        row.insert("ref".to_owned(), json!(site.ref_name));
        row.insert("uid".to_owned(), json!(uid));
        row.insert("name".to_owned(), json!(name));
        row.insert("directory".to_owned(), json!(relative_path(root, Path::new(&site.cwd))));
        row.insert("source".to_owned(), json!("config"));
        row.insert(
            "kind".to_owned(),
            json!(service.and_then(|service| json_str(service, "kind")).unwrap_or("managed")),
        );
        row.insert("persistence".to_owned(), json!(site.persistence));
        row.insert("registered".to_owned(), json!(registered));
        row.insert("state".to_owned(), json!(state));
        row.insert(
            "publicUrl".to_owned(),
            service
                .and_then(|service| safe_url(json_str(service, "publicUrl")))
                .map_or(Value::Null, Value::String),
        );
        row.insert(
            "dashboardUrl".to_owned(),
            service
                .and_then(|service| safe_url(json_str(service, "dashboardUrl")))
                .map_or(Value::Null, Value::String),
        );
        row.insert(
            "localUrl".to_owned(),
            service
                .and_then(|service| safe_url(json_str(service, "localUrl")))
                .map_or(Value::Null, Value::String),
        );
        row.insert(
            "localDashboardUrl".to_owned(),
            site_panel_url(service.and_then(|service| json_str(service, "localUrl")), site_path)
                .map_or(Value::Null, Value::String),
        );
        row.insert("actions".to_owned(), json!(actions));
        if !scoped {
            row.insert("outsideProject".to_owned(), json!(true));
        }
        rows.push(Value::Object(row));
    }
    for service in &usable {
        let uid = json_str(service, "uid").unwrap_or_default();
        if used.contains(uid) || !valid_path(json_str(service, "cwd").unwrap_or_default()) {
            continue;
        }
        if !in_scope(backend, root, json_str(service, "cwd").unwrap_or_default()) {
            continue;
        }
        let mut actions = Vec::new();
        if json_str(service, "kind") == Some("managed") {
            if service.pointer("/capabilities/canStart").and_then(Value::as_bool) == Some(true) {
                actions.push("start");
            }
            if service.pointer("/capabilities/canStop").and_then(Value::as_bool) == Some(true) {
                actions.push("stop");
            }
            if service.pointer("/capabilities/canRestart").and_then(Value::as_bool) == Some(true) {
                actions.push("restart");
            }
        }
        let mut row = serde_json::Map::new();
        row.insert("key".to_owned(), json!(format!("uid:{uid}")));
        row.insert("ref".to_owned(), Value::Null);
        row.insert("uid".to_owned(), json!(uid));
        row.insert(
            "name".to_owned(),
            json!(safe_label(json_str(service, "id").unwrap_or(uid), uid)),
        );
        row.insert(
            "directory".to_owned(),
            json!(relative_path(root, Path::new(json_str(service, "cwd").unwrap_or_default()))),
        );
        row.insert("source".to_owned(), json!("registry"));
        row.insert("kind".to_owned(), json!(json_str(service, "kind").unwrap_or("managed")));
        row.insert(
            "persistence".to_owned(),
            json!(json_str(service, "persistence").unwrap_or("persistent")),
        );
        row.insert("registered".to_owned(), json!(true));
        row.insert(
            "state".to_owned(),
            json!(
                json_str(service, "state").filter(|state| live_states(state)).unwrap_or("unknown")
            ),
        );
        row.insert(
            "publicUrl".to_owned(),
            safe_url(json_str(service, "publicUrl")).map_or(Value::Null, Value::String),
        );
        row.insert(
            "dashboardUrl".to_owned(),
            safe_url(json_str(service, "dashboardUrl")).map_or(Value::Null, Value::String),
        );
        row.insert(
            "localUrl".to_owned(),
            safe_url(json_str(service, "localUrl")).map_or(Value::Null, Value::String),
        );
        row.insert(
            "localDashboardUrl".to_owned(),
            site_panel_url(json_str(service, "localUrl"), site_path)
                .map_or(Value::Null, Value::String),
        );
        row.insert("actions".to_owned(), json!(actions));
        rows.push(Value::Object(row));
    }
    let config = if valid_path(&descriptor.root.to_string_lossy())
        && valid_path(&descriptor.config_path.to_string_lossy())
    {
        let relative = relative_path(&descriptor.root, &descriptor.config_path);
        if relative.is_empty() { ".".to_owned() } else { relative }
    } else {
        "rpx.config.ts".to_owned()
    };
    let mut state = serde_json::Map::new();
    state.insert("schemaVersion".to_owned(), json!(1));
    state.insert(
        "project".to_owned(),
        json!({
            "name": safe_label(&descriptor.name, "Project"),
            "branch": safe_branch(descriptor.branch.as_deref()),
            "config": config,
            "expiresAt": Value::Null,
        }),
    );
    state.insert("services".to_owned(), Value::Array(rows));
    state.insert("updatedAt".to_owned(), json!(crate::registry_store::now_iso()));
    if let Some(failure) = failure {
        state.insert("configError".to_owned(), json!(failure));
    }
    Value::Object(state)
}

/// One `/state` request: load, resolve, project.
pub(crate) fn state_for(
    backend: &dyn ViewBackend,
    config: &Path,
    root: Option<&str>,
    live: &[Value],
) -> Result<Value, OpenFailure> {
    let descriptor = backend.descriptor(config, root)?;
    let definitions = backend.load(&descriptor.config_path)?;
    if definitions.sites.is_empty() {
        return Ok(state_json(&descriptor, &[], live, Some("invalid-config"), backend));
    }
    match backend.resolve(&definitions) {
        Ok(sites) => Ok(state_json(&descriptor, &sites, live, None, backend)),
        Err(failure) => Ok(state_json(&descriptor, &[], live, Some(failure.code), backend)),
    }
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

fn page_headers(response: &mut http::Response<RespBody>) {
    common_headers(response);
    response.headers_mut().insert(
        http::HeaderName::from_static("content-security-policy"),
        http::HeaderValue::from_static(
            "default-src 'none'; script-src 'self'; style-src 'self'; img-src data:; connect-src 'self'; base-uri 'none'; form-action 'none'; object-src 'none'",
        ),
    );
}

fn view_json(status: StatusCode, value: &Value) -> http::Response<RespBody> {
    let mut response = json_response(status, value);
    common_headers(&mut response);
    response
}

fn asset(
    response: (StatusCode, &'static str, &'static str),
    head: bool,
) -> http::Response<RespBody> {
    let (status, content_type, body) = response;
    let mut response =
        http::Response::new(full_body(if head { String::new() } else { body.to_owned() }));
    *response.status_mut() = status;
    response
        .headers_mut()
        .insert(http::header::CONTENT_TYPE, http::HeaderValue::from_static(content_type));
    page_headers(&mut response);
    response
}

/// One in-flight lifecycle operation per project, like the baseline's
/// process-wide `projectOperations` set.
static PROJECT_OPERATIONS: std::sync::LazyLock<std::sync::Mutex<HashSet<String>>> =
    std::sync::LazyLock::new(|| std::sync::Mutex::new(HashSet::new()));

fn locked(key: &str) -> bool {
    PROJECT_OPERATIONS
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .insert(key.to_owned())
}

fn unlock(key: &str) {
    PROJECT_OPERATIONS.lock().unwrap_or_else(std::sync::PoisonError::into_inner).remove(key);
}

fn valid_alias(value: &str) -> bool {
    !value.is_empty() && value.len() <= 128 && value != "dep"
}

fn failure_body(failure: &OpenFailure, state: Option<Value>) -> Value {
    let mut body = serde_json::Map::new();
    body.insert("ok".to_owned(), json!(false));
    body.insert("reason".to_owned(), json!(failure.code));
    if let Some(state) = state {
        body.insert("state".to_owned(), state);
    }
    Value::Object(body)
}

/// Run one action and answer with the refreshed state, like the baseline's
/// model: a failed operation still carries the state it observed afterwards.
#[allow(clippy::too_many_lines)]
pub(crate) fn action_for(
    backend: &dyn ViewBackend,
    config: &Path,
    root: Option<&str>,
    target_ref: Option<&str>,
    target_uid: Option<&str>,
    verb: &str,
) -> (Value, StatusCode) {
    if !matches!(verb, "start" | "stop" | "restart")
        || target_ref.is_some() == target_uid.is_some()
        || target_ref.is_some_and(|value| !valid_alias(value))
        || target_uid.is_some_and(|value| !rpx_core::registry::is_service_uid(value))
    {
        return (failure_body(&OpenFailure::new("invalid-request"), None), StatusCode::BAD_REQUEST);
    }
    let descriptor = match backend.descriptor(config, root) {
        Ok(descriptor) => descriptor,
        Err(failure) => return (failure_body(&failure, None), failure.status()),
    };
    let key = descriptor.root.display().to_string();
    if !locked(&key) {
        return (failure_body(&OpenFailure::new("busy"), None), StatusCode::CONFLICT);
    }
    let mut ran = false;
    let outcome = (|| -> Result<String, OpenFailure> {
        let definitions = backend.load(&descriptor.config_path)?;
        let sites = backend.resolve(&definitions)?;
        let state = state_json(&descriptor, &sites, &backend.live(), None, backend);
        let services = state["services"].as_array().cloned().unwrap_or_default();
        let row = services.iter().find(|row| {
            if let Some(reference) = target_ref {
                row["ref"] == json!(reference)
            } else {
                row["uid"] == json!(target_uid)
            }
        });
        let Some(row) = row else {
            return Err(OpenFailure::new("unknown-service"));
        };
        if row["outsideProject"] == json!(true) {
            return Err(OpenFailure::new("outside-project"));
        }
        if row["kind"] == json!("static") {
            return Err(OpenFailure::new("invalid-request"));
        }
        let actions = row["actions"].as_array().cloned().unwrap_or_default();
        if !actions.iter().any(|action| action == verb) {
            return Err(OpenFailure::new("invalid-request"));
        }
        let uid = if let Some(reference) = target_ref {
            if verb != "start" {
                return Err(OpenFailure::new("invalid-request"));
            }
            ran = true;
            backend.run(
                "start",
                Some((descriptor.config_path.as_path(), reference)),
                None,
                &descriptor.root,
            )?
        } else {
            ran = true;
            backend.run(verb, None, target_uid, &descriptor.root)?
        };
        let state = state_json(
            &descriptor,
            &backend.resolve(&backend.load(&descriptor.config_path)?)?,
            &backend.live(),
            None,
            backend,
        );
        Ok(serde_json::to_string(&json!({ "ok": true, "uid": uid, "state": state }))
            .unwrap_or_default())
    })();
    unlock(&key);
    match outcome {
        Ok(body) => (
            serde_json::from_str(&body)
                .unwrap_or_else(|_| failure_body(&OpenFailure::new("invalid-output"), None)),
            StatusCode::OK,
        ),
        Err(failure) => {
            let state = ran
                .then(|| state_for(backend, &descriptor.config_path, root, &backend.live()).ok())
                .flatten();
            (failure_body(&failure, state), failure.status())
        }
    }
}

/// Request headers the action endpoint validates.
#[derive(Debug, Default)]
pub(crate) struct ActionHeaders {
    pub(crate) action: Option<String>,
    pub(crate) origin: Option<String>,
    /// Origin the console was addressed with, used for the same-origin check.
    pub(crate) request_origin: Option<String>,
    pub(crate) content_type: Option<String>,
}

/// Everything the page handler needs from the daemon, injected for tests.
pub(crate) struct PageDeps<'a> {
    pub(crate) backend: &'a dyn ViewBackend,
    pub(crate) site_path: &'a str,
    /// The management console's `services` DTOs, already filtered by status.
    pub(crate) live: &'a [Value],
}

/// Serve one `/config…` request; `None` when the path is not this page.
#[allow(clippy::too_many_lines)]
pub(crate) fn project_view_response(
    method: &Method,
    path: &str,
    query: Option<&str>,
    body: &[u8],
    headers: &ActionHeaders,
    deps: &PageDeps<'_>,
) -> Option<http::Response<RespBody>> {
    if path != PROJECT_VIEW_PATH && !path.starts_with(&format!("{PROJECT_VIEW_PATH}/")) {
        return None;
    }
    let suffix = path[PROJECT_VIEW_PATH.len()..].trim_start_matches('/');
    if !matches!(suffix, "" | "state" | "action" | "client.js" | "style.css") {
        return Some(view_json(
            StatusCode::NOT_FOUND,
            &json!({ "ok": false, "reason": "invalid-request" }),
        ));
    }
    let Ok(values) = parse_query(query) else {
        return Some(view_json(
            StatusCode::BAD_REQUEST,
            &json!({ "ok": false, "reason": "invalid-request" }),
        ));
    };
    let expected: &[Method] = match suffix {
        "action" => &[Method::POST],
        "state" => &[Method::GET],
        _ => &[Method::GET, Method::HEAD],
    };
    if !expected.iter().any(|candidate| candidate == method) {
        let mut response = http::Response::new(full_body(String::new()));
        *response.status_mut() = StatusCode::METHOD_NOT_ALLOWED;
        let allow = expected.iter().map(Method::as_str).collect::<Vec<_>>().join(", ");
        response.headers_mut().insert(
            http::header::ALLOW,
            http::HeaderValue::from_str(&allow)
                .unwrap_or_else(|_| http::HeaderValue::from_static("GET")),
        );
        common_headers(&mut response);
        return Some(response);
    }
    let head = method == Method::HEAD;
    match suffix {
        "client.js" => {
            return Some(asset(
                (StatusCode::OK, "text/javascript; charset=utf-8", client_body()),
                head,
            ));
        }
        "style.css" => {
            return Some(asset((StatusCode::OK, "text/css; charset=utf-8", style_body()), head));
        }
        _ => {}
    }
    let Some(config) = values.get("path") else {
        return Some(view_json(
            StatusCode::BAD_REQUEST,
            &json!({
                "ok": false,
                "reason": "invalid-request",
                "message": "Provide an absolute configuration file path in the path URL parameter.",
            }),
        ));
    };
    if suffix.is_empty() {
        let theme = values.get("theme").map_or("light", String::as_str);
        let locale = values.get("lang").map_or("zh", String::as_str);
        let embed = values.get("embed").map(String::as_str);
        if !matches!(theme, "light" | "dark" | "system")
            || !matches!(locale, "zh" | "en")
            || !matches!(embed, None | Some("0" | "1"))
        {
            return Some(view_json(
                StatusCode::BAD_REQUEST,
                &json!({ "ok": false, "reason": "invalid-request" }),
            ));
        }
        let descriptor = match deps
            .backend
            .descriptor(Path::new(config), values.get("root").map(String::as_str))
        {
            Ok(descriptor) => descriptor,
            Err(failure) => {
                return Some(view_json(
                    failure.status(),
                    &json!({ "ok": false, "reason": failure.code }),
                ));
            }
        };
        // `new URL('/config', origin)` then `searchParams.set('path', …)`.
        let mut api = String::from(PROJECT_VIEW_PATH);
        let mut separator = '?';
        api.push(separator);
        separator = '&';
        api.push_str("path=");
        api.push_str(&query_encode(&descriptor.config_path.to_string_lossy()));
        if values.contains_key("root") {
            api.push(separator);
            api.push_str("root=");
            api.push_str(&query_encode(&descriptor.root.to_string_lossy()));
        }
        let page = render_page(
            &api,
            Some("/open"),
            Some(&format!("{}/", deps.site_path.trim_end_matches('/'))),
            "/",
            &descriptor.name,
            descriptor.branch.as_deref(),
            embed == Some("1"),
            theme,
            locale,
            None,
        );
        let Ok(page) = page else {
            return Some(view_json(
                StatusCode::SERVICE_UNAVAILABLE,
                &json!({ "ok": false, "reason": "unavailable" }),
            ));
        };
        let mut response = crate::http_util::html_response(StatusCode::OK, page);
        page_headers(&mut response);
        return Some(response);
    }
    if suffix == "action" {
        if headers.action.as_deref() != Some("1") {
            return Some(view_json(
                StatusCode::FORBIDDEN,
                &json!({ "ok": false, "reason": "invalid-request" }),
            ));
        }
        if headers
            .origin
            .as_deref()
            .is_some_and(|origin| headers.request_origin.as_deref() != Some(origin))
        {
            return Some(view_json(
                StatusCode::FORBIDDEN,
                &json!({ "ok": false, "reason": "invalid-request" }),
            ));
        }
        let content_type = headers
            .content_type
            .as_deref()
            .and_then(|value| value.split(';').next())
            .map(str::trim)
            .map(str::to_ascii_lowercase);
        if content_type.as_deref() != Some("application/json") {
            return Some(view_json(
                StatusCode::UNSUPPORTED_MEDIA_TYPE,
                &json!({ "ok": false, "reason": "invalid-request" }),
            ));
        }
        if body.len() > 4096 {
            return Some(view_json(
                StatusCode::PAYLOAD_TOO_LARGE,
                &json!({ "ok": false, "reason": "invalid-request" }),
            ));
        }
        let Ok(value) = serde_json::from_slice::<Value>(body) else {
            return Some(view_json(
                StatusCode::BAD_REQUEST,
                &json!({ "ok": false, "reason": "invalid-request" }),
            ));
        };
        let Some(object) = value.as_object() else {
            return Some(view_json(
                StatusCode::BAD_REQUEST,
                &json!({ "ok": false, "reason": "invalid-request" }),
            ));
        };
        if object.keys().any(|key| !matches!(key.as_str(), "action" | "ref" | "uid")) {
            return Some(view_json(
                StatusCode::BAD_REQUEST,
                &json!({ "ok": false, "reason": "invalid-request" }),
            ));
        }
        let action = object.get("action").and_then(Value::as_str);
        let reference = object.get("ref").and_then(Value::as_str);
        let uid = object.get("uid").and_then(Value::as_str);
        if !matches!(action, Some("start" | "stop" | "restart"))
            || reference.is_some() == uid.is_some()
            || object.get("ref").is_some_and(|value| !value.is_string())
            || object.get("uid").is_some_and(|value| !value.is_string())
        {
            return Some(view_json(
                StatusCode::BAD_REQUEST,
                &json!({ "ok": false, "reason": "invalid-request" }),
            ));
        }
        let (result, status) = action_for(
            deps.backend,
            Path::new(config),
            values.get("root").map(String::as_str),
            reference,
            uid,
            action.unwrap_or_default(),
        );
        return Some(view_json(status, &result));
    }
    let state = match state_for(
        deps.backend,
        Path::new(config),
        values.get("root").map(String::as_str),
        deps.live,
    ) {
        Ok(state) => state,
        Err(failure) => {
            return Some(view_json(
                failure.status(),
                &json!({ "ok": false, "reason": failure.code }),
            ));
        }
    };
    Some(view_json(StatusCode::OK, &state))
}

/// `URLSearchParams`-compatible encoding for the API base.
fn query_encode(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for byte in value.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'*' | b'-' | b'.' | b'_' => {
                out.push(byte as char);
            }
            b' ' => out.push('+'),
            other => {
                use std::fmt::Write as _;
                let _ = write!(out, "%{other:02X}");
            }
        }
    }
    out
}

/// Real backend: config from disk, registry from the daemon, live DTOs supplied
/// by the caller.
pub(crate) struct DaemonViewBackend {
    pub(crate) runtime: Arc<crate::runtime::Runtime>,
    pub(crate) registry_dir: PathBuf,
}

impl DaemonViewBackend {
    /// Output budget for the CLI child process.
    const BUDGET: usize = 256 * 1024;
}

impl ViewBackend for DaemonViewBackend {
    fn descriptor(&self, config: &Path, root: Option<&str>) -> Result<Descriptor, OpenFailure> {
        let config = crate::project_open::resolve_config_path(
            config.to_str().ok_or_else(|| OpenFailure::new("invalid-request"))?,
        )?;
        Descriptor::describe(&config, root)
    }

    fn load(&self, config: &Path) -> Result<Definitions, OpenFailure> {
        let loaded = crate::config_loader::load_project_config(config)
            .map_err(|_| OpenFailure::new("invalid-config"))?;
        Ok(Definitions {
            config_path: config.display().to_string(),
            sites: rpx_core::config_resolve::describe_config_sites(&loaded.sites),
        })
    }

    fn resolve(&self, definitions: &Definitions) -> Result<Vec<ResolvedConfigSite>, OpenFailure> {
        let identities =
            crate::registry_store::read_registry_identities(&self.registry_dir).unwrap_or_default();
        Ok(rpx_core::config_resolve::resolve_config_definitions(&definitions.sites, &identities))
    }

    fn canonical(&self, path: &Path) -> Option<PathBuf> {
        std::fs::canonicalize(path).ok()
    }

    fn live(&self) -> Vec<Value> {
        // Called from the action path, which already runs on a blocking thread;
        // sampling the supervisor needs the async lock.
        tokio::runtime::Handle::try_current().map_or_else(
            |_| Vec::new(),
            |handle| {
                let statuses = handle.block_on(self.runtime.statuses());
                let records = self.runtime.records().unwrap_or_default();
                records
                    .iter()
                    .map(|record| {
                        crate::dashboard::site_dto(
                            record,
                            statuses.iter().find(|status| status.uid == record.uid),
                            &statuses,
                            &records,
                            None,
                        )
                    })
                    .collect()
            },
        )
    }

    fn run(
        &self,
        verb: &str,
        definition: Option<(&Path, &str)>,
        uid: Option<&str>,
        scope_root: &Path,
    ) -> Result<String, OpenFailure> {
        let program = std::env::current_exe()
            .map(|path| path.display().to_string())
            .map_err(|_| OpenFailure::new("unavailable"))?;
        let mut command = std::process::Command::new(program);
        command.arg(verb);
        match definition {
            Some((config, reference)) => {
                command.arg("--config").arg(config).arg("--ref").arg(reference).arg("--force");
            }
            None => {
                command.arg(uid.unwrap_or_default());
            }
        }
        command
            .arg("--scope-root")
            .arg(scope_root)
            .arg("--rpx-dir")
            .arg(&self.runtime.rpx_dir)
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
        let value: Value =
            serde_json::from_slice(&stdout).map_err(|_| OpenFailure::new("invalid-output"))?;
        if !status.success() {
            let outside = value
                .get("message")
                .and_then(Value::as_str)
                .is_some_and(|message| message.contains("outside-project"));
            return Err(OpenFailure::new(if outside { "outside-project" } else { "failed" }));
        }
        let rows = value.as_array().cloned().unwrap_or_else(|| vec![value.clone()]);
        let row = rows.iter().find(|row| match (uid, definition) {
            (_, Some((_, reference))) => {
                row["ref"] == json!(reference) || row["id"] == json!(reference)
            }
            (Some(uid), None) => row["uid"] == json!(uid),
            (None, None) => false,
        });
        let Some(row) = row else {
            return Err(OpenFailure::new("invalid-output"));
        };
        if row["ok"] != json!(true) {
            return Err(OpenFailure::new("invalid-output"));
        }
        row["uid"]
            .as_str()
            .filter(|uid| rpx_core::registry::is_service_uid(uid))
            .map(str::to_owned)
            .ok_or_else(|| OpenFailure::new("invalid-output"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Fake {
        root: PathBuf,
    }

    impl ViewBackend for Fake {
        fn descriptor(&self, config: &Path, root: Option<&str>) -> Result<Descriptor, OpenFailure> {
            Ok(Descriptor {
                config_path: config.to_path_buf(),
                root: root.map_or_else(|| self.root.clone(), PathBuf::from),
                name: "proj".to_owned(),
                branch: Some("dev".to_owned()),
            })
        }

        fn load(&self, config: &Path) -> Result<Definitions, OpenFailure> {
            Ok(Definitions { config_path: config.display().to_string(), sites: Vec::new() })
        }

        fn resolve(
            &self,
            _definitions: &Definitions,
        ) -> Result<Vec<ResolvedConfigSite>, OpenFailure> {
            Ok(Vec::new())
        }

        fn canonical(&self, path: &Path) -> Option<PathBuf> {
            Some(path.to_path_buf())
        }

        fn run(
            &self,
            _verb: &str,
            _definition: Option<(&Path, &str)>,
            _uid: Option<&str>,
            _scope_root: &Path,
        ) -> Result<String, OpenFailure> {
            Ok("a".repeat(32))
        }
    }

    #[test]
    fn escapes_directive_characters() {
        assert_eq!(
            template_text("a&b<c>'d\"{e}@f"),
            "a&amp;b&lt;c&gt;&#39;d&quot;&#123;e&#125;&#64;f"
        );
    }

    #[test]
    fn renders_the_same_bytes_as_the_baseline() {
        let page = render_page(
            "/config?path=%2Fx%2Frpx.config.ts",
            Some("/open"),
            Some("/__rpx__/"),
            "/",
            "proj",
            Some("dev"),
            false,
            "light",
            "zh",
            None,
        )
        .expect("page");
        assert!(page.starts_with("<!doctype html>\n<html lang=\"zh\" data-theme=\"light\">"));
        assert!(page.contains("<strong id=\"project-name\">proj</strong>"));
        assert!(page.contains("<span id=\"project-branch\" class=\"branch\">dev</span>"));
        assert!(page.contains("<title>RPX 服务</title>"));
        assert!(!page.contains("@if ("));
    }

    #[test]
    fn omits_the_header_when_embedded() {
        let page = render_page(
            "/config?path=%2Fx",
            None,
            None,
            "/",
            "proj",
            None,
            true,
            "dark",
            "en",
            None,
        )
        .expect("page");
        assert!(!page.contains("page-heading"));
        assert!(!page.contains("project-branch"));
        assert!(page.contains("<title>RPX services</title>"));
        assert!(page.contains("data-embed=\"1\""));
    }

    #[test]
    fn serves_assets_without_the_provenance_header() {
        assert!(!style_body().starts_with("<!--"));
        assert!(!client_body().starts_with("<!--"));
        assert!(style_body().contains(".project-view"));
    }

    #[test]
    fn projects_state_rows_in_the_baseline_shape() {
        let backend = Fake { root: PathBuf::from("/tmp/proj") };
        let sites = vec![ResolvedConfigSite {
            index: 0,
            ref_name: Some("app".to_owned()),
            id: Some("app".to_owned()),
            to: Some("app.test".to_owned()),
            cwd: "/tmp/proj".to_owned(),
            cwd_key: None,
            persistence: "persistent".to_owned(),
            depends_on: Vec::new(),
            uid: None,
            registered: false,
        }];
        let descriptor = Descriptor {
            config_path: PathBuf::from("/tmp/proj/rpx.config.ts"),
            root: PathBuf::from("/tmp/proj"),
            name: "proj".to_owned(),
            branch: None,
        };
        let state = state_json(&descriptor, &sites, &[], None, &backend);
        let row = &state["services"][0];
        assert_eq!(row["key"], json!("app"));
        assert_eq!(row["state"], json!("unregistered"));
        assert_eq!(row["actions"], json!(["start"]));
        assert_eq!(row["directory"], json!("."));
        assert_eq!(state["project"]["config"], json!("rpx.config.ts"));
        assert_eq!(state["schemaVersion"], json!(1));
    }
}
