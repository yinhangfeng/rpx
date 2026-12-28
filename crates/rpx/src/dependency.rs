//! Dependency selector parsing, resolution and environment template rendering.
//!
//! Mirrors the documented alias contract: `${alias.url|host|port|publicUrl|publicHost}`
//! plus the trailing `?` optional form, and the special `dep` name for a
//! single alias-less dependency.

use std::collections::{BTreeMap, HashSet};

use anyhow::{Result, anyhow, bail};
use rpx_core::registry::{ListenValue, PersistentServiceRecord};
use serde_json::{Value, json};

/// Parsed dependency selector kinds.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum SelectorKind {
    Uid(String),
    Id(String),
    Port(u16),
    Host(String),
    Cwd { path: String, key: Option<String> },
    Ref(String),
    Config { path: String, ref_name: String },
}

/// Parsed dependency selector with its raw text form.
#[derive(Debug, Clone, PartialEq, Eq)]
struct ParsedSelector {
    kind: SelectorKind,
    raw: String,
}

/// Parsed `--depends-on` value (`alias=selector` or bare selector).
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct DependencyValue {
    /// Explicit alias, if any.
    pub(crate) alias: Option<String>,
    /// Parsed selector.
    pub(crate) selector: SelectorKind,
    /// Original selector text (without alias).
    pub(crate) raw: String,
}

/// Whether a dependency alias/ref is syntactically valid (without the reserved check).
#[must_use]
pub(crate) fn is_valid_alias(value: &str) -> bool {
    valid_alias(value)
}

fn valid_alias(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 128
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-'))
}

fn valid_uid_prefix(value: &str) -> bool {
    let bytes = value.as_bytes();
    (bytes.len() == 32 || (4..=31).contains(&bytes.len()))
        && bytes.iter().all(u8::is_ascii_hexdigit)
}

fn expand_env_placeholders(input: &str) -> Result<String> {
    let mut output = String::new();
    let mut rest = input;
    while let Some(start) = rest.find("${env:") {
        output.push_str(&rest[..start]);
        let after = &rest[start + 6..];
        let Some(end) = after.find('}') else {
            bail!("unterminated environment placeholder in dependency selector: {input}");
        };
        let name = &after[..end];
        if name.is_empty() || !name.bytes().all(|byte| byte.is_ascii_alphanumeric() || byte == b'_')
        {
            bail!("invalid environment variable name in dependency selector: {name:?}");
        }
        let value = std::env::var(name).map_err(|_| {
            anyhow!("config dependency selector references unset environment variable {name}")
        })?;
        output.push_str(&value);
        rest = &after[end + 1..];
    }
    output.push_str(rest);
    Ok(output)
}

fn parse_selector(selector: &str, allow_config_ref: bool) -> Result<ParsedSelector> {
    if selector.is_empty() {
        bail!("invalid dependency selector: empty string");
    }
    let raw = selector.to_owned();
    let Some(colon) = selector.find(':') else {
        if !valid_uid_prefix(selector) {
            bail!(
                "invalid dependency uid selector: {selector:?} (use id:/port:/host:/cwd: schemes)"
            );
        }
        return Ok(ParsedSelector { kind: SelectorKind::Uid(selector.to_ascii_lowercase()), raw });
    };
    let scheme = &selector[..colon];
    let rest = &selector[colon + 1..];
    let kind = match scheme {
        "id" => {
            if !valid_alias(rest) {
                bail!("invalid dependency id selector: {selector:?}");
            }
            SelectorKind::Id(rest.to_owned())
        }
        "port" => {
            let port: u16 = rest
                .parse()
                .ok()
                .filter(|port| *port > 0)
                .ok_or_else(|| anyhow!("invalid dependency port selector: {selector:?}"))?;
            SelectorKind::Port(port)
        }
        "host" => {
            let host = rest.trim().trim_end_matches('.').to_ascii_lowercase();
            if host.is_empty()
                || host.bytes().any(|byte| matches!(byte, b' ' | b'/' | b'\\' | b':'))
            {
                bail!("invalid dependency host selector: {selector:?}");
            }
            SelectorKind::Host(host)
        }
        "cwd" => {
            let (path, key) = match rest.rsplit_once('#') {
                Some((path, key)) if valid_alias(key) => (path.to_owned(), Some(key.to_owned())),
                Some(_) => bail!("invalid dependency cwd-key in selector: {selector:?}"),
                None => (rest.to_owned(), None),
            };
            SelectorKind::Cwd { path, key }
        }
        "config" => {
            let expanded = expand_env_placeholders(rest)?;
            let Some(hash) = expanded.rfind('#') else {
                bail!(
                    "invalid config dependency selector: {selector:?} (expected config:<path>#<ref>)"
                );
            };
            if hash == 0 || hash + 1 >= expanded.len() {
                bail!(
                    "invalid config dependency selector: {selector:?} (expected config:<path>#<ref>)"
                );
            }
            let path = expanded[..hash].to_owned();
            let ref_name = expanded[hash + 1..].to_owned();
            if !valid_alias(&ref_name) {
                bail!("invalid config ref in dependency selector: {selector:?}");
            }
            SelectorKind::Config { path, ref_name }
        }
        "ref" if allow_config_ref => {
            if !valid_alias(rest) {
                bail!("invalid dependency ref selector: {selector:?}");
            }
            SelectorKind::Ref(rest.to_owned())
        }
        other => bail!("unknown dependency selector scheme: {other:?}"),
    };
    Ok(ParsedSelector { kind, raw })
}

/// Parse a `--depends-on` value (`alias=selector` or bare selector).
///
/// # Errors
///
/// Returns an error for malformed aliases or selectors.
pub(crate) fn parse_dependency_value(value: &str) -> Result<DependencyValue> {
    if value.is_empty() {
        bail!("invalid dependency value: empty string");
    }
    let eq = value.find('=');
    let colon = value.find(':');
    let (alias, selector_text) = match eq {
        Some(index) if colon.is_none_or(|colon| index < colon) => {
            let alias = &value[..index];
            if !valid_alias(alias) {
                bail!("invalid dependency alias: {alias:?}");
            }
            if alias == "dep" {
                bail!("invalid dependency alias: \"dep\" is reserved");
            }
            (Some(alias.to_owned()), &value[index + 1..])
        }
        _ => (None, value),
    };
    let parsed = parse_selector(selector_text, true)?;
    Ok(DependencyValue { alias, selector: parsed.kind, raw: parsed.raw })
}

/// Serialize a parsed selector back into its canonical text form.
#[must_use]
pub(crate) fn serialize_selector(kind: &SelectorKind) -> String {
    match kind {
        SelectorKind::Uid(value) => value.clone(),
        SelectorKind::Id(value) => format!("id:{value}"),
        SelectorKind::Port(port) => format!("port:{port}"),
        SelectorKind::Host(host) => format!("host:{host}"),
        SelectorKind::Cwd { path, key } => {
            key.as_ref().map_or_else(|| format!("cwd:{path}"), |key| format!("cwd:{path}#{key}"))
        }
        SelectorKind::Ref(name) => format!("ref:{name}"),
        SelectorKind::Config { path, ref_name } => format!("config:{path}#{ref_name}"),
    }
}

/// Canonicalize a `cwd:` selector path relative to `base` (best effort; keeps
/// the abs path if the directory does not exist yet).
#[must_use]
pub(crate) fn canonical_cwd_path(path: &str, base: &std::path::Path) -> String {
    let candidate = std::path::Path::new(path);
    let absolute =
        if candidate.is_absolute() { candidate.to_path_buf() } else { base.join(candidate) };
    std::fs::canonicalize(&absolute).unwrap_or(absolute).to_string_lossy().into_owned()
}

fn matches_selector(record: &PersistentServiceRecord, kind: &SelectorKind) -> bool {
    match kind {
        SelectorKind::Id(id) => record.id.as_deref() == Some(id.as_str()),
        SelectorKind::Host(host) => record.to.as_deref() == Some(host.as_str()),
        SelectorKind::Port(port) => match &record.listen {
            Some(ListenValue::Listener(listener)) => listener.resolved_port == Some(*port),
            _ => false,
        },
        SelectorKind::Cwd { path, key } => {
            if record.cwd.as_deref() != Some(path.as_str()) {
                return false;
            }
            key.as_ref().is_none_or(|key| record.cwd_key.named() == Some(key.as_str()))
        }
        SelectorKind::Ref(_) | SelectorKind::Config { .. } | SelectorKind::Uid(_) => false,
    }
}

/// Resolution result for a dependency selector against a registry snapshot.
pub(crate) enum SelectorResolution<'a> {
    /// Exactly one record matched.
    Match(&'a PersistentServiceRecord),
    /// More than one record matched.
    Ambiguous(usize),
    /// No record matched.
    NotFound,
}

fn resolve_selector<'a>(
    records: &'a [PersistentServiceRecord],
    kind: &SelectorKind,
) -> SelectorResolution<'a> {
    let matches: Vec<&'a PersistentServiceRecord> = records
        .iter()
        .filter(|record| match kind {
            SelectorKind::Uid(prefix) => {
                if prefix.len() == 32 {
                    record.uid == *prefix
                } else if prefix.len() < 4 {
                    false
                } else {
                    record.uid.starts_with(prefix.as_str())
                }
            }
            _ => matches_selector(record, kind),
        })
        .collect();
    match matches.as_slice() {
        [] => SelectorResolution::NotFound,
        [record] => SelectorResolution::Match(record),
        many => SelectorResolution::Ambiguous(many.len()),
    }
}

/// Resolve a parsed selector against records, exposing ambiguity to callers.
#[must_use]
pub(crate) fn resolve_dependency_selector<'a>(
    records: &'a [PersistentServiceRecord],
    kind: &SelectorKind,
) -> SelectorResolution<'a> {
    resolve_selector(records, kind)
}

/// Normalize a raw dependency value against `base` (canonicalize relative
/// `cwd:` selectors and re-serialize the canonical selector).
///
/// # Errors
///
/// Returns an error for malformed aliases or selectors.
pub(crate) fn normalize_dependency_value(
    raw: &str,
    base: &std::path::Path,
) -> Result<DependencyValue> {
    let mut value = parse_dependency_value(raw)?;
    if let SelectorKind::Cwd { path, .. } = &mut value.selector {
        *path = canonical_cwd_path(path, base);
    }
    value.raw = serialize_selector(&value.selector);
    Ok(value)
}

/// Resolve a raw stored selector string to one registry record.
#[must_use]
pub(crate) fn resolve_raw_selector<'a>(
    records: &'a [PersistentServiceRecord],
    selector: &str,
) -> Option<&'a PersistentServiceRecord> {
    let parsed = parse_selector(selector, false).ok()?;
    match resolve_selector(records, &parsed.kind) {
        SelectorResolution::Match(record) => Some(record),
        SelectorResolution::Ambiguous(_) | SelectorResolution::NotFound => None,
    }
}

/// Whether an unresolvable selector matched more than one record.
///
/// The dashboard reports an unresolved dependency as `ambiguous` or `missing`
/// (`dashboard-status.ts` `DashboardUnresolvedDependency`); collapsing both to
/// one value would tell the panel something the baseline does not.
pub(crate) fn raw_selector_is_ambiguous(
    records: &[PersistentServiceRecord],
    selector: &str,
) -> bool {
    let Ok(parsed) = parse_selector(selector, false) else {
        return false;
    };
    matches!(resolve_selector(records, &parsed.kind), SelectorResolution::Ambiguous(_))
}

fn effective_dependency_uids(
    owner: &PersistentServiceRecord,
    records: &[PersistentServiceRecord],
) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    if let Some(edges) = &owner.depends_on {
        for edge in edges {
            if let Some(uid) = edge.get("uid").and_then(Value::as_str)
                && uid != owner.uid
                && seen.insert(uid.to_owned())
            {
                out.push(uid.to_owned());
            }
        }
    }
    if let Some(selectors) = &owner.depends_on_selector {
        for entry in selectors {
            let selector = entry
                .as_str()
                .or_else(|| entry.get("selector").and_then(Value::as_str))
                .unwrap_or("");
            if let Some(target) = resolve_raw_selector(records, selector)
                && target.uid != owner.uid
                && seen.insert(target.uid.clone())
            {
                out.push(target.uid.clone());
            }
        }
    }
    out
}

/// Effective dependency uids for a record (stored edges + resolvable selectors).
#[must_use]
pub(crate) fn dependency_uids(
    owner: &PersistentServiceRecord,
    records: &[PersistentServiceRecord],
) -> Vec<String> {
    effective_dependency_uids(owner, records)
}

struct NamedTarget {
    uid: Option<String>,
    raw_selector: Option<String>,
}

enum FindTargetError {
    Unknown,
    Message(String),
}

fn find_named_target(
    name: &str,
    owner: &PersistentServiceRecord,
    records: &[PersistentServiceRecord],
) -> std::result::Result<NamedTarget, FindTargetError> {
    let declared: HashSet<String> = effective_dependency_uids(owner, records).into_iter().collect();
    let mut aliases: BTreeMap<String, NamedTarget> = BTreeMap::new();
    if let Some(edges) = &owner.depends_on {
        for edge in edges {
            let Some(uid) = edge.get("uid").and_then(Value::as_str) else { continue };
            let alias = edge.get("alias").and_then(Value::as_str).unwrap_or(uid);
            aliases
                .entry(alias.to_owned())
                .or_insert_with(|| NamedTarget { uid: Some(uid.to_owned()), raw_selector: None });
        }
    }
    if let Some(selectors) = &owner.depends_on_selector {
        for entry in selectors {
            let (alias, selector) = if let Some(object) = entry.as_object() {
                (
                    object.get("alias").and_then(Value::as_str).map(str::to_owned),
                    object.get("selector").and_then(Value::as_str).unwrap_or("").to_owned(),
                )
            } else if let Some(text) = entry.as_str() {
                (None, text.to_owned())
            } else {
                continue;
            };
            let resolved =
                resolve_raw_selector(records, &selector).map(|record| record.uid.clone());
            aliases
                .entry(alias.unwrap_or_else(|| selector.clone()))
                .or_insert(NamedTarget { uid: resolved, raw_selector: Some(selector) });
        }
    }
    if name == "dep" {
        if declared.is_empty() {
            return Err(FindTargetError::Message(
                "\"dep\" reference requires exactly one dependency, but the service has none"
                    .to_owned(),
            ));
        }
        if declared.len() > 1 {
            return Err(FindTargetError::Message(format!(
                "\"dep\" reference is ambiguous: the service has {} dependencies; use an alias or uid",
                declared.len()
            )));
        }
        let uid = declared.into_iter().next();
        return Ok(NamedTarget { uid, raw_selector: None });
    }
    if let Some(target) = aliases.get(name) {
        return Ok(NamedTarget {
            uid: target.uid.clone(),
            raw_selector: target.raw_selector.clone(),
        });
    }
    let lower = name.to_ascii_lowercase();
    let prefix_len = lower.len();
    let hex = lower.bytes().all(|byte| byte.is_ascii_hexdigit());
    let matches: Vec<&PersistentServiceRecord> = if hex && (prefix_len == 32 || prefix_len >= 4) {
        records
            .iter()
            .filter(|record| {
                if prefix_len == 32 { record.uid == lower } else { record.uid.starts_with(&lower) }
            })
            .collect()
    } else {
        Vec::new()
    };
    if matches.len() == 1 {
        let target_uid = matches[0].uid.clone();
        if !declared.contains(&target_uid) {
            return Err(FindTargetError::Message(format!(
                "dependency reference {name:?} is not declared by this service"
            )));
        }
        return Ok(NamedTarget { uid: Some(target_uid), raw_selector: None });
    }
    if matches.len() > 1 {
        return Err(FindTargetError::Message(format!(
            "dependency uid prefix {name:?} is ambiguous ({} matches)",
            matches.len()
        )));
    }
    if hex && (1..=3).contains(&prefix_len) {
        return Err(FindTargetError::Message(format!(
            "dependency uid prefix {name:?} is too short; use at least 4 hex characters"
        )));
    }
    Err(FindTargetError::Unknown)
}

struct ResolvedTarget {
    protocol: String,
    host: String,
    port: u16,
    public_url: String,
    public_host: String,
}

fn resolve_target(
    target: &NamedTarget,
    records: &[PersistentServiceRecord],
) -> Option<ResolvedTarget> {
    let uid = target.uid.as_deref()?;
    let record = records.iter().find(|record| record.uid == uid)?;
    let Some(ListenValue::Listener(listener)) = &record.listen else {
        return None;
    };
    let resolved_address = listener
        .resolved_address
        .as_deref()
        .or_else(|| listener.address.as_deref().filter(|value| *value != "auto"))?;
    let resolved_port = listener.resolved_port.or_else(|| {
        listener.port.as_ref().and_then(Value::as_u64).and_then(|port| u16::try_from(port).ok())
    })?;
    let protocol = listener
        .protocol
        .as_ref()
        .map_or_else(|| "https".to_owned(), |protocol| protocol.as_str().to_owned());
    let is_upstream = matches!(&listener.port, Some(Value::String(value)) if value == "upstream");
    let (endpoint_protocol, endpoint_host) = if is_upstream {
        (protocol.clone(), resolved_address.to_owned())
    } else if let Some(local) = listener.local_address.as_deref().filter(|value| !value.is_empty())
    {
        ("http".to_owned(), if local == "::1" { "::1".to_owned() } else { "localhost".to_owned() })
    } else if crate::net::is_loopback_bind(resolved_address)
        || crate::net::is_wildcard_bind(resolved_address)
    {
        (protocol.clone(), "localhost".to_owned())
    } else {
        (protocol.clone(), resolved_address.to_owned())
    };
    let public_host = if crate::net::is_wildcard_bind(resolved_address) {
        crate::net::select_lan_ipv4().unwrap_or_else(|| "localhost".to_owned())
    } else {
        resolved_address.to_owned()
    };
    let public_host_display =
        if public_host.contains(':') { format!("[{public_host}]") } else { public_host.clone() };
    let public_url = format!("{protocol}://{public_host_display}:{resolved_port}");
    Some(ResolvedTarget {
        protocol: endpoint_protocol,
        host: endpoint_host,
        port: resolved_port,
        public_url,
        public_host,
    })
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Helper {
    Url,
    Host,
    Port,
    PublicUrl,
    PublicHost,
}

impl Helper {
    fn parse(name: &str) -> Option<Self> {
        match name {
            "url" => Some(Self::Url),
            "host" => Some(Self::Host),
            "port" => Some(Self::Port),
            "publicUrl" => Some(Self::PublicUrl),
            "publicHost" => Some(Self::PublicHost),
            _ => None,
        }
    }

    fn apply(self, target: &ResolvedTarget) -> String {
        match self {
            Self::Host => target.host.clone(),
            Self::Port => target.port.to_string(),
            Self::PublicUrl => target.public_url.clone(),
            Self::PublicHost => target.public_host.clone(),
            Self::Url => {
                let host = if target.host.contains(':') && !target.host.starts_with('[') {
                    format!("[{}]", target.host)
                } else {
                    target.host.clone()
                };
                format!("{}://{host}:{}", target.protocol, target.port)
            }
        }
    }
}

struct ParsedTemplate {
    name: String,
    helper: Helper,
    optional: bool,
}

fn parse_template(expression: &str) -> Result<ParsedTemplate> {
    let Some(dot) = expression.rfind('.') else {
        bail!("invalid dependency template ${{{expression}}}; expected <name>.<helper>");
    };
    if dot == 0 {
        bail!("invalid dependency template ${{{expression}}}; expected <name>.<helper>");
    }
    let name = expression[..dot].to_owned();
    let mut helper_name = &expression[dot + 1..];
    let optional = helper_name.ends_with('?');
    if let Some(stripped) = helper_name.strip_suffix('?') {
        helper_name = stripped;
    }
    let Some(helper) = Helper::parse(helper_name) else {
        bail!(
            "unknown dependency helper {helper_name:?}; expected one of url, host, port, publicUrl, publicHost"
        );
    };
    Ok(ParsedTemplate { name, helper, optional })
}

/// Rendered dependency environment.
#[derive(Debug, Default)]
pub(crate) struct RenderedDependencyEnv {
    /// Variables to inject/set.
    pub(crate) env: BTreeMap<String, String>,
    /// Optional template keys to remove from the inherited environment.
    pub(crate) unset: Vec<String>,
    /// Whole-value soft templates rendered as empty strings.
    pub(crate) empty: Vec<String>,
    /// Keys that contained at least one dependency template.
    pub(crate) templated: Vec<String>,
}

/// Render `${alias.helper}` templates for a service's env map.
///
/// # Errors
///
/// Returns an error when a declared dependency cannot be resolved for a
/// non-optional template, or a template is syntactically invalid.
pub(crate) fn render_dependency_env(
    owner: &PersistentServiceRecord,
    records: &[PersistentServiceRecord],
    env: &BTreeMap<String, String>,
) -> Result<RenderedDependencyEnv> {
    let mut rendered = RenderedDependencyEnv::default();
    for (key, raw_value) in env {
        let mut expressions = Vec::new();
        let mut cursor = 0;
        while let Some(start_rel) = raw_value[cursor..].find("${") {
            let start = cursor + start_rel;
            let Some(end_rel) = raw_value[start + 2..].find('}') else {
                bail!("env {key}: unterminated dependency template in {raw_value:?}");
            };
            let end = start + 2 + end_rel;
            expressions.push(raw_value[start + 2..end].to_owned());
            cursor = end + 1;
        }
        if expressions.is_empty() {
            rendered.env.insert(key.clone(), raw_value.clone());
            continue;
        }
        rendered.templated.push(key.clone());
        let templates: Vec<ParsedTemplate> = expressions
            .iter()
            .map(|expression| parse_template(expression))
            .collect::<Result<_>>()?;
        let whole = templates.len() == 1 && raw_value.trim() == format!("${{{}}}", expressions[0]);
        if !whole && templates.iter().any(|template| template.optional) {
            bail!(
                "env {key}: an optional \"${{...?}}\" template must be the whole value, not part of {raw_value:?}"
            );
        }
        let mut output = String::new();
        let mut cursor = 0;
        let mut template_index = 0;
        let mut dropped = false;
        while let Some(start_rel) = raw_value[cursor..].find("${") {
            let start = cursor + start_rel;
            let end = raw_value[start + 2..].find('}').map_or(raw_value.len(), |v| start + 2 + v);
            output.push_str(&raw_value[cursor..start]);
            let expression = &raw_value[start + 2..end];
            let template = templates
                .get(template_index)
                .ok_or_else(|| anyhow!("env {key}: internal template index mismatch"))?;
            template_index += 1;
            match find_named_target(&template.name, owner, records) {
                Ok(target) => {
                    if let Some(resolved) = resolve_target(&target, records) {
                        output.push_str(&template.helper.apply(&resolved));
                    } else if whole && template.optional {
                        dropped = true;
                    } else {
                        let selector = target.raw_selector.unwrap_or_else(|| {
                            target.uid.unwrap_or_else(|| format!("${{{expression}}}"))
                        });
                        bail!(
                            "cannot resolve env {key}: dependency selector {selector:?} is unresolved"
                        );
                    }
                }
                Err(FindTargetError::Unknown) => {
                    if whole {
                        dropped = template.optional;
                    } else {
                        bail!(
                            "env {key}: cannot leave ${{{expression}}} unbound inside a larger value; use the template as the whole value"
                        );
                    }
                }
                Err(FindTargetError::Message(message)) => bail!("env {key}: {message}"),
            }
            cursor = end + 1;
        }
        output.push_str(&raw_value[cursor..]);
        if dropped {
            rendered.unset.push(key.clone());
            continue;
        }
        if output.is_empty() && whole {
            rendered.empty.push(key.clone());
        }
        rendered.env.insert(key.clone(), output);
    }
    Ok(rendered)
}

fn unbound_aliases(
    env: &BTreeMap<String, String>,
    owner: &PersistentServiceRecord,
    records: &[PersistentServiceRecord],
) -> Vec<String> {
    let mut names = Vec::new();
    for value in env.values() {
        let mut cursor = 0;
        while let Some(start_rel) = value[cursor..].find("${") {
            let start = cursor + start_rel;
            let Some(end_rel) = value[start + 2..].find('}') else { break };
            let end = start + 2 + end_rel;
            let expression = &value[start + 2..end];
            cursor = end + 1;
            let Ok(template) = parse_template(expression) else { continue };
            if template.name != "dep" && !names.contains(&template.name) {
                names.push(template.name);
            }
        }
    }
    names.into_iter().filter(|name| find_named_target(name, owner, records).is_err()).collect()
}

/// Project template resolution for reporting surfaces (`sites --json` / dashboard).
/// Literal env values are never echoed.
#[must_use]
pub(crate) fn project_dependency_env(
    owner: &PersistentServiceRecord,
    records: &[PersistentServiceRecord],
) -> Option<Value> {
    let env = owner.env.as_ref()?;
    if env.is_empty() {
        return None;
    }
    match render_dependency_env(owner, records, env) {
        Ok(rendered) => {
            if rendered.templated.is_empty() {
                return None;
            }
            let skipped: HashSet<&String> =
                rendered.empty.iter().chain(rendered.unset.iter()).collect();
            let injected: serde_json::Map<String, Value> = rendered
                .templated
                .iter()
                .filter(|key| !skipped.contains(*key))
                .filter_map(|key| {
                    rendered.env.get(key).map(|value| (key.clone(), Value::String(value.clone())))
                })
                .collect();
            if injected.is_empty() && rendered.empty.is_empty() && rendered.unset.is_empty() {
                return None;
            }
            let mut object = serde_json::Map::new();
            object.insert("injected".to_owned(), Value::Object(injected));
            object.insert("empty".to_owned(), json!(rendered.empty));
            object.insert("unset".to_owned(), json!(rendered.unset));
            object.insert("unboundAliases".to_owned(), json!(unbound_aliases(env, owner, records)));
            Some(Value::Object(object))
        }
        Err(error) => {
            let mut object = serde_json::Map::new();
            object.insert("injected".to_owned(), Value::Object(serde_json::Map::new()));
            object.insert("empty".to_owned(), json!([]));
            object.insert("unset".to_owned(), json!([]));
            object.insert("unboundAliases".to_owned(), json!(unbound_aliases(env, owner, records)));
            object.insert("error".to_owned(), Value::String(error.to_string()));
            Some(Value::Object(object))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use rpx_core::registry::{ListenerConfig, ListenerProtocol};

    fn listener_record(
        uid: &str,
        address: &str,
        port: u16,
        local: Option<&str>,
    ) -> PersistentServiceRecord {
        let mut record = PersistentServiceRecord::new_managed(
            uid.to_owned(),
            "/tmp".to_owned(),
            vec!["true".to_owned()],
            "now".to_owned(),
        );
        record.listen = Some(ListenValue::Listener(ListenerConfig {
            protocol: Some(ListenerProtocol::Http),
            address: Some(address.to_owned()),
            port: Some(json!("auto")),
            resolved_address: Some(address.to_owned()),
            resolved_port: Some(port),
            local_address: local.map(str::to_owned),
        }));
        record
    }

    #[test]
    fn renders_alias_templates_and_optional_drop() {
        let target =
            listener_record("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "auto", 3000, Some("127.0.0.1"));
        let mut owner = PersistentServiceRecord::new_managed(
            "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb".to_owned(),
            "/tmp".to_owned(),
            vec!["true".to_owned()],
            "now".to_owned(),
        );
        owner.depends_on = Some(vec![json!({"uid": target.uid, "alias": "api"})]);
        let mut env = BTreeMap::new();
        env.insert("URL".to_owned(), "${api.url}".to_owned());
        env.insert("OPT".to_owned(), "${missing.url?}".to_owned());
        env.insert("EMPTY".to_owned(), "${missing.url}".to_owned());
        let records = vec![target, owner.clone()];
        let rendered = render_dependency_env(&owner, &records, &env).expect("render");
        assert!(rendered.env["URL"].starts_with("http://"));
        assert_eq!(rendered.unset, ["OPT"]);
        assert_eq!(rendered.empty, ["EMPTY"]);
        assert_eq!(rendered.env["EMPTY"], "");
    }

    #[test]
    fn template_optional_marker_accepts_single_question_only() {
        assert!(parse_template("api.url?").is_ok());
        assert!(parse_template("api.url??").is_err());
    }

    #[test]
    fn optional_template_must_be_whole_value() {
        let owner = PersistentServiceRecord::new_managed(
            "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb".to_owned(),
            "/tmp".to_owned(),
            vec!["true".to_owned()],
            "now".to_owned(),
        );
        let mut env = BTreeMap::new();
        env.insert("BAD".to_owned(), "https://${api.host?}".to_owned());
        assert!(render_dependency_env(&owner, &[], &env).is_err());
    }
}
