//! rpx library crate: CLI commands, daemon, proxy/gateway and configuration helpers.

/// Daemon console logger: mirrors stderr lines into `daemon.log` when a daemon
/// is running in this process, then prints them like `eprintln!`.
#[macro_export]
macro_rules! daemon_error {
    ($($arg:tt)*) => {
        $crate::runtime::write_console_error(&format!($($arg)*))
    };
}

pub(crate) mod acme;
pub mod cli;
pub mod config_loader;
pub mod control;
pub mod daemon;
pub mod dashboard;
pub mod dependency;
pub mod dns;
mod file_owner;
mod gateway;
mod http_conn;
pub mod http_util;
mod load_balance;
pub mod net;
mod port_discovery;
mod project_open;
mod project_view;
pub mod proxy;
mod qrcode;
pub mod registry_store;
pub mod runtime;
mod systemd_status;
pub mod tls;
mod upstream;
mod upstream_admission;

/// Internal launcher used before CLI parsing to finish a privilege-dropped
/// managed-service spawn. Returns `true` when the process handled that role.
#[doc(hidden)]
#[cfg(unix)]
#[must_use]
pub fn run_privdrop_launcher() -> bool {
    file_owner::handle_privdrop_launch()
}

#[doc(hidden)]
#[must_use]
pub fn qrcode_print(text: &str) -> String {
    qrcode::render_qr_terminal(text)
}
