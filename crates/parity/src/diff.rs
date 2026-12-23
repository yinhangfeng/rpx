//! Structural comparison of two normalized observations.

use serde_json::Value;

/// Recursively compare a baseline value with a candidate value.
///
/// Returns human readable `path: baseline vs candidate` lines. An empty vector
/// means the two sides agree.
#[must_use]
pub(crate) fn diff(baseline: &Value, candidate: &Value) -> Vec<String> {
    let mut out = Vec::new();
    walk("", baseline, candidate, &mut out);
    out
}

fn walk(path: &str, baseline: &Value, candidate: &Value, out: &mut Vec<String>) {
    match (baseline, candidate) {
        (Value::Object(left), Value::Object(right)) => {
            for (key, value) in left {
                let child = join(path, key);
                match right.get(key) {
                    Some(other) => walk(&child, value, other, out),
                    None => out.push(format!("{child}: missing on candidate (baseline {value})")),
                }
            }
            for key in right.keys() {
                if !left.contains_key(key) {
                    out.push(format!("{}: only present on candidate", join(path, key)));
                }
            }
        }
        (Value::Array(left), Value::Array(right)) => {
            if left.len() != right.len() {
                out.push(format!(
                    "{path}: length {} vs {} (baseline {:?} / candidate {:?})",
                    left.len(),
                    right.len(),
                    shorten(&Value::Array(left.clone())),
                    shorten(&Value::Array(right.clone()))
                ));
            }
            for (index, (value, other)) in left.iter().zip(right.iter()).enumerate() {
                walk(&format!("{path}[{index}]"), value, other, out);
            }
        }
        (Value::String(left), Value::String(right)) => {
            if left == right {
                return;
            }
            let left_lines: Vec<&str> = left.lines().collect();
            let right_lines: Vec<&str> = right.lines().collect();
            if left_lines.len() > 1 || right_lines.len() > 1 {
                let first = left_lines
                    .iter()
                    .zip(right_lines.iter())
                    .position(|(a, b)| a != b)
                    .unwrap_or_else(|| left_lines.len().min(right_lines.len()));
                out.push(format!(
                    "{path}: text mismatch at line {} ({} vs {} lines)",
                    first + 1,
                    left_lines.len(),
                    right_lines.len()
                ));
                push_context(out, "baseline", &left_lines, first);
                push_context(out, "candidate", &right_lines, first);
            } else {
                out.push(format!(
                    "{path}: string mismatch\n  baseline: {}\n  candidate: {}",
                    shorten(left),
                    shorten(right)
                ));
            }
        }
        (left, right) => {
            if left != right {
                out.push(format!("{path}: {left} vs {right}"));
            }
        }
    }
}

/// Append up to three lines of context around the first divergence.
fn push_context(out: &mut Vec<String>, label: &str, lines: &[&str], first: usize) {
    let start = first.saturating_sub(1);
    let end = (first + 3).min(lines.len());
    for index in start..end {
        if let Some(line) = lines.get(index) {
            out.push(format!("  {label}[{}]: {}", index + 1, shorten(line)));
        }
    }
}

fn join(path: &str, key: &str) -> String {
    if path.is_empty() { key.to_owned() } else { format!("{path}.{key}") }
}

/// Trim long values so a diff line stays readable.
fn shorten<T: ToString>(value: &T) -> String {
    const LIMIT: usize = 400;
    let text = value.to_string();
    if text.chars().count() <= LIMIT {
        return text;
    }
    let truncated: String = text.chars().take(LIMIT).collect();
    format!("{truncated}… ({} chars)", text.chars().count())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn reports_nested_and_structural_differences() {
        let baseline = json!({"a": 1, "b": {"c": "x"}, "list": [1, 2]});
        let candidate = json!({"a": 1, "b": {"c": "y"}, "list": [1, 2, 3], "extra": true});
        let lines = diff(&baseline, &candidate);
        assert!(lines.iter().any(|line| line.contains("b.c")), "{lines:?}");
        assert!(lines.iter().any(|line| line.contains("list")), "{lines:?}");
        assert!(lines.iter().any(|line| line.contains("extra")), "{lines:?}");
    }

    #[test]
    fn reports_first_differing_line_for_long_text() {
        let baseline = Value::String("a\nb\nc\nd".to_owned());
        let candidate = Value::String("a\nb\nX\nd".to_owned());
        let lines = diff(&baseline, &candidate);
        assert!(lines[0].contains("line 3"), "{lines:?}");
        assert!(lines.iter().any(|line| line.contains("baseline[3]: c")), "{lines:?}");
        assert!(lines.iter().any(|line| line.contains("candidate[3]: X")), "{lines:?}");
    }

    #[test]
    fn identical_values_produce_no_diff() {
        let value = json!({"a": [1, {"b": "c"}]});
        assert_eq!(diff(&value, &value), Vec::<String>::new());
    }
}
