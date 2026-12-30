//! rpx command-line entrypoint.

use std::process::exit;

/// Verbs that carry a per-service command envelope in `--json` mode.
const JSON_VERBS: [&str; 5] = ["start", "register", "stop", "restart", "unregister"];

fn json_verb(raw_args: &[String]) -> Option<&'static str> {
    raw_args.first().and_then(|arg| JSON_VERBS.iter().find(|verb| **verb == arg.as_str()).copied())
}

fn main() {
    #[cfg(unix)]
    if rpx::run_privdrop_launcher() {
        return;
    }
    let raw_args: Vec<String> = std::env::args().skip(1).collect();
    let json = raw_args.iter().any(|arg| arg == "--json");
    if let Err(error) = rpx::cli::run() {
        let message = format!("{error:#}");
        if json {
            let mut envelope = serde_json::Map::new();
            envelope.insert("ok".to_owned(), serde_json::Value::Bool(false));
            if let Some(verb) = json_verb(&raw_args) {
                envelope.insert("verb".to_owned(), serde_json::Value::String(verb.to_owned()));
                envelope.insert("publicUrl".to_owned(), serde_json::Value::Null);
                envelope.insert("localUrl".to_owned(), serde_json::Value::Null);
            }
            envelope.insert("code".to_owned(), serde_json::Value::Null);
            envelope.insert("message".to_owned(), serde_json::Value::String(message));
            match serde_json::to_string_pretty(&envelope) {
                Ok(text) => println!("{text}"),
                Err(_) => println!(r#"{{"ok":false}}"#),
            }
        } else {
            eprintln!("{message}");
        }
        exit(1);
    }
}
