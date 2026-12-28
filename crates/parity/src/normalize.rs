//! Value normalization shared by both sides of a differential case.
//!
//! Only values that are inherently unstable (pids, ports the runtime allocates,
//! timestamps, temp paths, generated ids) are tokenized. Everything else —
//! field order, wording, status codes, exit codes — is compared verbatim, so a
//! real behavioural difference can never be normalized away.

use std::path::Path;
use std::sync::OnceLock;

use regex::Regex;

/// Ports and paths that must be tokenized before comparison.
pub(crate) struct Normalizer {
    /// Longest paths first so nested paths win over their parent.
    paths: Vec<(String, String)>,
    /// Named ports chosen by the harness.
    named_ports: Vec<(u16, String)>,
    /// Inclusive range of ports the runtime allocates itself.
    alloc_range: (u16, u16),
}

impl Normalizer {
    /// Build a normalizer for one sandbox.
    #[must_use]
    pub(crate) fn new(
        work_root: &Path,
        home: &Path,
        state: &Path,
        project: &Path,
        named_ports: &[(u16, String)],
        alloc_range: (u16, u16),
    ) -> Self {
        let mut paths = vec![
            (home.to_string_lossy().into_owned(), "<HOME>".to_owned()),
            (state.to_string_lossy().into_owned(), "<RPX_DIR>".to_owned()),
            (project.to_string_lossy().into_owned(), "<PROJECT>".to_owned()),
            (work_root.to_string_lossy().into_owned(), "<WORK>".to_owned()),
        ];
        // The state dir lives under HOME; replacing it first keeps `<RPX_DIR>`
        // visible instead of `<HOME>/.stacks/rpx`.
        paths.sort_by_key(|(path, _)| std::cmp::Reverse(path.len()));
        Self { paths, named_ports: named_ports.to_vec(), alloc_range }
    }

    /// Normalize one captured string.
    #[must_use]
    pub(crate) fn text(&self, raw: &str) -> String {
        let mut out = raw.replace("\r\n", "\n");
        for (path, token) in &self.paths {
            if !path.is_empty() && out.contains(path.as_str()) {
                out = out.replace(path.as_str(), token);
            }
        }
        // Structured identifiers before ports: a five-digit allocated port can
        // occur inside a random hex uid, and replacing it there would corrupt
        // one side's uid while leaving the other side untouched.
        for (pattern, token) in [(r"\b[0-9a-f]{64}\b", "<SHA256>"), (r"\b[0-9a-f]{32}\b", "<UID>")]
        {
            if let Some(regex) = cached(pattern) {
                out = regex.replace_all(&out, token).into_owned();
            }
        }
        for (port, name) in &self.named_ports {
            out =
                replace_number(&out, u32::from(*port), &format!("<PORT_{}>", name.to_uppercase()));
        }
        out = replace_port_range(&out, self.alloc_range);
        for (regex, replacement) in REGEX_TOKENS {
            if let Some(regex) = cached(regex) {
                out = regex.replace_all(&out, *replacement).into_owned();
            }
        }
        strip_environment_noise(&out)
    }

    /// Normalize a file body captured in a snapshot.
    #[must_use]
    pub(crate) fn file(&self, raw: &str) -> String {
        self.text(raw)
    }
}

/// Token table applied after path and port replacement.
const REGEX_TOKENS: &[(&str, &str)] = &[
    (r"\b[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\b", "<UUID>"),
    (r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?", "<TIMESTAMP>"),
    (r#""pid":\s*\d+"#, "\"pid\":<PID>"),
    (r"pid=\d+", "pid=<PID>"),
    (r#""(?:uptimeMs|uptimeSeconds|idleMs|lastAccess|startedAt|failedAt)":\s*\d+"#, "<DURATION>"),
    (r"\d+(?:\.\d+)?ms\b", "<MS>"),
    (r"\d+\.\d+s\b", "<SECONDS>s"),
    (r"\b[0-9a-f]{64}\b", "<SHA256>"),
    (r"\b[0-9a-f]{32}\b", "<UID>"),
    // `start` / `register` human output leading with the short uid.
    (r"(?m)^(started|registered) ([0-9a-f]{8}) \(", "$1 <UID8> ("),
    // `sites` prints the first eight characters of the uid in the first column.
    (r"(?m)^([0-9a-f]{8})(  id=)", "<UID8>$2"),
    // Dependency labels fall back to the target's short uid when it has no cwd key.
    (r"(\u{2192})([0-9a-f]{8})(\()", "$1<UID8>$3"),
    (r"0\.1[0-9]\.\d+(?:-[a-z]+\.\d+)?", "<VERSION>"),
];

/// Compile (once) and return the regex for a pattern.
fn cached(pattern: &str) -> Option<&'static Regex> {
    static CACHE: OnceLock<std::sync::Mutex<std::collections::HashMap<String, &'static Regex>>> =
        OnceLock::new();
    let cache = CACHE.get_or_init(|| std::sync::Mutex::new(std::collections::HashMap::new()));
    let mut guard = cache.lock().ok()?;
    if let Some(found) = guard.get(pattern) {
        return Some(found);
    }
    // Leak once per distinct pattern: the table is a fixed, tiny constant.
    let compiled: &'static Regex = Box::leak(Box::new(Regex::new(pattern).ok()?));
    guard.insert(pattern.to_owned(), compiled);
    Some(compiled)
}

/// Replace every standalone occurrence of `number` with `token`.
fn replace_number(text: &str, number: u32, token: &str) -> String {
    let needle = number.to_string();
    let mut out = String::with_capacity(text.len());
    let bytes = text.as_bytes();
    let mut index = 0;
    while index < text.len() {
        if text[index..].starts_with(needle.as_str()) {
            let before = index.checked_sub(1).map(|at| bytes[at]);
            let after = bytes.get(index + needle.len()).copied();
            let bounded = |byte: Option<u8>| match byte {
                // Do not cut a port out of a longer hex identifier (a generated
                // uid can begin with digits that also look like an allocated
                // port); only non-alphanumeric boundaries are safe.
                Some(value) => !value.is_ascii_alphanumeric(),
                None => true,
            };
            if bounded(before) && bounded(after) {
                out.push_str(token);
                index += needle.len();
                continue;
            }
        }
        let Some(character) = text[index..].chars().next() else {
            break;
        };
        out.push(character);
        index += character.len_utf8();
    }
    out
}

/// Tokenize every port inside the runtime's allocation window.
fn replace_port_range(text: &str, (low, high): (u16, u16)) -> String {
    if low > high {
        return text.to_owned();
    }
    let mut out = String::with_capacity(text.len());
    let chars: Vec<char> = text.chars().collect();
    let mut index = 0;
    while index < chars.len() {
        if chars[index].is_ascii_digit()
            && (index == 0 || !chars[index - 1].is_ascii_alphanumeric())
        {
            let start = index;
            while index < chars.len() && chars[index].is_ascii_digit() {
                index += 1;
            }
            let digits: String = chars[start..index].iter().collect();
            let boundary_ok = index == chars.len() || !chars[index].is_ascii_alphanumeric();
            let in_range = boundary_ok
                && digits
                    .parse::<u32>()
                    .ok()
                    .and_then(|value| u16::try_from(value).ok())
                    .is_some_and(|value| value >= low && value <= high);
            if in_range {
                out.push_str("<ALLOC_PORT>");
            } else {
                out.push_str(&digits);
            }
            continue;
        }
        out.push(chars[index]);
        index += 1;
    }
    out
}

/// Drop known environment-only noise that never appears on the other side.
fn strip_environment_noise(text: &str) -> String {
    text.lines()
        .filter(|line| !line.contains("registry token references unset variable $BUN_AUTH_TOKEN"))
        .collect::<Vec<_>>()
        .join("\n")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn normalizer() -> Normalizer {
        Normalizer::new(
            Path::new("/work/case"),
            Path::new("/work/case/home"),
            Path::new("/work/case/home/.stacks/rpx"),
            Path::new("/work/case/project"),
            &[(17_871, "dashboard".to_owned())],
            (33_000, 33_200),
        )
    }

    #[test]
    fn tokenizes_paths_ports_pids_and_timestamps() {
        let out = normalizer().text(
            "rpx daemon started (pid=4242) at 2026-12-23T10:00:00Z :17871 :33123 /work/case/home/.stacks/rpx/registry.d 0.14.0-alpha.2 250ms 1.5s",
        );
        assert!(out.contains("pid=<PID>"), "{out}");
        assert!(out.contains("<TIMESTAMP>"), "{out}");
        assert!(out.contains(":<PORT_DASHBOARD>"), "{out}");
        assert!(out.contains(":<ALLOC_PORT>"), "{out}");
        assert!(out.contains("<RPX_DIR>/registry.d"), "{out}");
        assert!(out.contains("<VERSION>"), "{out}");
        assert!(out.contains("<MS>"), "{out}");
        assert!(out.contains("<SECONDS>s"), "{out}");
    }

    #[test]
    fn keeps_semantic_numbers_and_ports() {
        let out = normalizer().text(r#"{"generation":2,"resolvedPort":5173,"count":3}"#);
        assert!(out.contains("\"generation\":2"), "{out}");
        assert!(out.contains("\"resolvedPort\":5173"), "{out}");
        assert!(out.contains("\"count\":3"), "{out}");
    }

    #[test]
    fn tokenizes_json_pid_durations_and_ids_but_keeps_state() {
        let out = normalizer().text(
            r#"{"pid":4242,"state":"running","uptimeMs":1234,"instanceId":"13af791a-0c47-4d85-b986-a1efd2245cb4"}"#,
        );
        assert!(out.contains("\"pid\":<PID>"), "{out}");
        assert!(out.contains("\"state\":\"running\""), "{out}");
        assert!(out.contains("<DURATION>"), "{out}");
        assert!(out.contains("<UUID>"), "{out}");
    }

    #[test]
    fn a_short_uid_that_starts_with_an_allocated_port_is_not_corrupted() {
        let out = normalizer().text("started 33000eaa (api) https://127.0.0.1:33001");
        assert!(out.contains("started <UID8> (api)"), "{out}");
        assert!(out.contains("<ALLOC_PORT>"), "{out}");
        assert!(!out.contains("started <ALLOC_PORT>eaa"), "{out}");
    }
}
