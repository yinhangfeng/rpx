//! Incoming HTTP connection serving with the baseline listener idle timeout.
//!
//! Bun's `serve({ idleTimeout })` closes a connection that has seen no bytes for
//! the configured number of seconds: 120 by default, `RPX_IDLE_TIMEOUT`
//! overrides it, `0` disables it, and Bun caps it at 255. Hyper has no equivalent
//! server option, so the connection stream is wrapped with Tokio read/write
//! timeouts. The timeout is armed only while an IO operation is pending and is
//! reset by a successful read or write, which is the same "no bytes in either
//! direction" rule as the baseline.

use std::convert::Infallible;
use std::time::Duration;

use http::Request;
use hyper::body::Incoming;
use hyper::server::conn::http1 as server_http1;
use hyper::service::Service;
use hyper_util::rt::TokioIo;
use tokio::io::{AsyncRead, AsyncWrite};
use tokio_io_timeout::TimeoutStream;

use crate::http_util::RespBody;

/// Default listener idle timeout in seconds (baseline `proxyIdleTimeout`).
const DEFAULT_IDLE_TIMEOUT_SECS: u64 = 120;
/// Bun caps `idleTimeout` at 255 seconds.
const MAX_IDLE_TIMEOUT_SECS: u64 = 255;

/// Parse the baseline `RPX_IDLE_TIMEOUT` value in seconds. Invalid/negative
/// values fall back to 120; `0` disables the bound; values are floored and
/// capped at 255 (Bun's ceiling).
#[must_use]
pub(crate) fn parse_idle_timeout_secs(raw: Option<&str>) -> u64 {
    let Some(raw) = raw else {
        return DEFAULT_IDLE_TIMEOUT_SECS;
    };
    if raw.trim().is_empty() {
        return DEFAULT_IDLE_TIMEOUT_SECS;
    }
    let Ok(value) = raw.trim().parse::<f64>() else {
        return DEFAULT_IDLE_TIMEOUT_SECS;
    };
    if !value.is_finite() || value < 0.0 {
        return DEFAULT_IDLE_TIMEOUT_SECS;
    }
    #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
    let floored = value.floor() as u64;
    floored.min(MAX_IDLE_TIMEOUT_SECS)
}

/// The effective listener idle timeout, or `None` when disabled.
#[must_use]
pub(crate) fn proxy_idle_timeout() -> Option<Duration> {
    match parse_idle_timeout_secs(std::env::var("RPX_IDLE_TIMEOUT").ok().as_deref()) {
        0 => None,
        secs => Some(Duration::from_secs(secs)),
    }
}

/// Serve one HTTP/1 connection with the baseline idle bound.
///
/// The caller supplies the (possibly header-case-preserving) Hyper builder so
/// this helper only owns the timeout wrapper and upgrade mode.
pub(crate) async fn serve_connection<S, F>(
    builder: &mut server_http1::Builder,
    io: S,
    service: F,
    upgrades: bool,
    idle: Option<Duration>,
) -> Result<(), hyper::Error>
where
    S: AsyncRead + AsyncWrite + Unpin + Send + 'static,
    F: Service<Request<Incoming>, Response = http::Response<RespBody>, Error = Infallible>
        + Send
        + 'static,
    F::Future: Send + 'static,
{
    let mut io = TimeoutStream::new(io);
    io.set_read_timeout(idle);
    io.set_write_timeout(idle);
    // `TimeoutStream` is not `Unpin`; boxing the pinned stream gives Hyper a
    // stable, movable IO value while preserving the timeout state.
    let io = TokioIo::new(Box::pin(io));
    let connection = builder.serve_connection(io, service);
    if upgrades { connection.with_upgrades().await } else { connection.await }
}

#[cfg(test)]
mod tests {
    use std::convert::Infallible;
    use std::time::Duration;

    use bytes::Bytes;
    use hyper::service::service_fn;

    use super::{parse_idle_timeout_secs, serve_connection};
    use crate::http_util::full_body;

    #[test]
    fn idle_timeout_matches_bun_bounds_and_defaults() {
        assert_eq!(parse_idle_timeout_secs(None), 120);
        assert_eq!(parse_idle_timeout_secs(Some("")), 120);
        assert_eq!(parse_idle_timeout_secs(Some("abc")), 120);
        assert_eq!(parse_idle_timeout_secs(Some("-1")), 120);
        assert_eq!(parse_idle_timeout_secs(Some("0")), 0);
        assert_eq!(parse_idle_timeout_secs(Some("1.9")), 1);
        assert_eq!(parse_idle_timeout_secs(Some("300")), 255);
    }

    #[tokio::test]
    async fn idle_connection_is_closed_by_the_timeout() {
        let (_peer, server) = tokio::io::duplex(1024);
        let mut builder = hyper::server::conn::http1::Builder::new();
        let service = service_fn(|_request| async {
            Ok::<_, Infallible>(http::Response::new(full_body(Bytes::new())))
        });
        let connection_future =
            serve_connection(&mut builder, server, service, false, Some(Duration::from_millis(50)));
        assert!(
            tokio::time::timeout(Duration::from_secs(1), connection_future).await.is_ok(),
            "idle connection should be closed by the timeout"
        );
    }
}
