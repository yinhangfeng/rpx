//! Machine-level daemon and dashboard configuration loading (`<rpxDir>/config.json`).

use std::path::Path;

use serde_json::Value;

use rpx_core::machine_config::{MachineConfig, MachineConfigError as CoreMachineConfigError};

/// Load errors for machine-level config.
#[derive(Debug, thiserror::Error)]
pub enum MachineConfigError {
    /// I/O failure while reading config.
    #[error("daemon config: {0}")]
    Io(#[from] std::io::Error),
    /// Invalid JSON or schema.
    #[error("{0}")]
    Invalid(CoreMachineConfigError),
}

/// Load `<rpx_dir>/config.json`; a missing file yields defaults.
///
/// # Errors
///
/// Returns an error when the file cannot be read, contains malformed JSON, or
/// fails schema validation.
pub fn load_machine_config(rpx_dir: &Path) -> Result<MachineConfig, MachineConfigError> {
    let file = rpx_dir.join("config.json");
    let raw = match std::fs::read_to_string(&file) {
        Ok(raw) => raw,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Ok(MachineConfig::default());
        }
        Err(error) => return Err(MachineConfigError::Io(error)),
    };
    let parsed: Value = serde_json::from_str(&raw).map_err(|error| {
        MachineConfigError::Invalid(CoreMachineConfigError::Invalid(format!(
            "daemon config: failed to parse {}: {error}",
            file.display()
        )))
    })?;
    rpx_core::machine_config::parse_machine_config(&parsed).map_err(MachineConfigError::Invalid)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn missing_file_uses_defaults() {
        let dir = tempfile::tempdir().expect("tempdir");
        let config = load_machine_config(dir.path()).expect("loads");
        assert_eq!(config, MachineConfig::default());
        assert_eq!(config.daemon.http_port, 0);
        assert_eq!(config.daemon.https_port, 0);
        assert_eq!(config.daemon.max_auto_start_services, 6);
    }

    #[test]
    fn load_machine_config_reports_malformed_and_unknown_file_keys() {
        let dir = tempfile::tempdir().expect("tempdir");
        std::fs::write(dir.path().join("config.json"), "{bad").expect("write");
        let error = load_machine_config(dir.path()).expect_err("bad json");
        assert!(error.to_string().contains("config.json"));
        std::fs::write(dir.path().join("config.json"), json!({"gateway": {}}).to_string())
            .expect("write");
        let error = load_machine_config(dir.path()).expect_err("unknown");
        assert!(error.to_string().contains("unknown top-level key"));
        std::fs::write(dir.path().join("config.json"), "42").expect("write");
        assert!(load_machine_config(dir.path()).is_err());
    }
}
