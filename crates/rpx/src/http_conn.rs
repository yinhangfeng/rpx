//! Incoming HTTP connection serving with the baseline listener idle timeout.
//!
//! Bun's `serve({ idleTimeout })` closes a connection that has seen no bytes for
//! the configured number of seconds: 120 by default, `RPX_IDLE_TIMEOUT`
//! overrides it, `0` disables it, and Bun caps it at 255. Hyper has no equivalent
//! server option, so the accepted socket is wrapped with an activity timestamp
//! and the serving future is dropped once the timestamp goes stale. Bytes in
//! either direction count as activity, matching Bun.

use std::convert::Infallible;
use std::future::Future;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::task::{Context, Poll};
use std::time::{Duration, Instant};

use http::Request;
use hyper::body::Incoming;
use hyper::rt::{Read, ReadBufCursor, Write};
use hyper::server::conn::http1 as server_http1;
use hyper::service::Service;
use hyper_util::rt::TokioIo;
use tokio::io::{AsyncRead, AsyncWrite};
use tokio::sync::Notify;

use crate::http_util::RespBody;

/// Default listener idle timeout in seconds (baseline `proxyIdleTimeout`).
const DEFAULT_IDLE_TIMEOUT_SECS: u64 = 120;
/// Bun caps `idleTimeout` at 255 seconds.
const MAX_IDLE_TIMEOUT_SECS: u64 = 255;
/// Activity notifications are coalesced to this cadence; the watchdog re-reads
/// the timestamp every time it wakes, so a missed notification only delays a
/// close by at most this much.
const NOTIFY_INTERVAL_MS: u64 = 100;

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

/// Activity clock shared by the wrapped IO and the watchdog.
struct Activity {
    start: Instant,
    last_ms: AtomicU64,
    notify: Notify,
}

impl Activity {
    fn new() -> Arc<Self> {
        let activity = Arc::new(Self {
            start: Instant::now(),
            last_ms: AtomicU64::new(0),
            notify: Notify::new(),
        });
        activity.touch();
        activity
    }

    fn touch(&self) {
        #[allow(clippy::cast_possible_truncation)]
        let now = self.start.elapsed().as_millis() as u64;
        let previous = self.last_ms.swap(now, Ordering::Relaxed);
        if now.saturating_sub(previous) >= NOTIFY_INTERVAL_MS {
            self.notify.notify_one();
        }
    }

    /// Resolve once the connection has been quiet for `timeout`.
    async fn stale(&self, timeout: Duration) {
        let timeout_ms = u64::try_from(timeout.as_millis()).unwrap_or(u64::MAX);
        loop {
            #[allow(clippy::cast_possible_truncation)]
            let now = self.start.elapsed().as_millis() as u64;
            let quiet = now.saturating_sub(self.last_ms.load(Ordering::Relaxed));
            if quiet >= timeout_ms {
                return;
            }
            let remaining = Duration::from_millis(timeout_ms - quiet);
            tokio::select! {
                () = tokio::time::sleep(remaining) => {
                    #[allow(clippy::cast_possible_truncation)]
                    let now = self.start.elapsed().as_millis() as u64;
                    if now.saturating_sub(self.last_ms.load(Ordering::Relaxed)) >= timeout_ms {
                        return;
                    }
                }
                () = self.notify.notified() => {}
            }
        }
    }
}

/// `hyper::rt::Read`/`Write` adapter that records the last read or write.
struct TrackedIo<S> {
    inner: TokioIo<S>,
    activity: Arc<Activity>,
}

impl<S> TrackedIo<S> {
    fn new(io: S, activity: Arc<Activity>) -> Self {
        Self { inner: TokioIo::new(io), activity }
    }
}

impl<S> Read for TrackedIo<S>
where
    S: AsyncRead + Unpin,
{
    fn poll_read(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: ReadBufCursor<'_>,
    ) -> Poll<std::io::Result<()>> {
        let result = std::pin::Pin::new(&mut self.inner).poll_read(cx, buf);
        // A tokio socket only resolves a read when bytes arrive or at EOF; an
        // idle keep-alive connection parks in `Pending`. Touching on `Ready`
        // therefore records real traffic without inspecting the cursor.
        if matches!(result, Poll::Ready(Ok(()))) {
            self.activity.touch();
        }
        result
    }
}

impl<S> Write for TrackedIo<S>
where
    S: AsyncWrite + Unpin,
{
    fn poll_write(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<std::io::Result<usize>> {
        let result = std::pin::Pin::new(&mut self.inner).poll_write(cx, buf);
        if let Poll::Ready(Ok(written)) = &result
            && *written > 0
        {
            self.activity.touch();
        }
        result
    }

    fn poll_flush(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut Context<'_>,
    ) -> Poll<std::io::Result<()>> {
        std::pin::Pin::new(&mut self.inner).poll_flush(cx)
    }

    fn poll_shutdown(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut Context<'_>,
    ) -> Poll<std::io::Result<()>> {
        std::pin::Pin::new(&mut self.inner).poll_shutdown(cx)
    }
}

/// Await a Hyper connection, aborting it once the peer has been idle for
/// `timeout`. `None` keeps the connection until the peer or a handler closes it.
async fn with_idle<C>(
    connection: C,
    activity: Arc<Activity>,
    idle: Option<Duration>,
) -> Result<(), hyper::Error>
where
    C: Future<Output = Result<(), hyper::Error>>,
{
    let Some(idle) = idle else {
        return connection.await;
    };
    let mut connection = std::pin::pin!(connection);
    tokio::select! {
        result = &mut connection => result,
        () = activity.stale(idle) => {
            // Dropping the pinned connection closes the socket, like Bun's
            // idleTimeout teardown; there is no response to write.
            Ok(())
        }
    }
}

/// Serve one HTTP/1 connection with the baseline idle bound.
///
/// The caller supplies the (possibly header-case-preserving) Hyper builder so
/// this helper only owns the activity wrapper and watchdog. `upgrades` selects
/// `with_upgrades()` for WebSocket-capable listeners.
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
    let activity = Activity::new();
    let tracked = TrackedIo::new(io, Arc::clone(&activity));
    let connection = builder.serve_connection(tracked, service);
    if upgrades {
        with_idle(connection.with_upgrades(), activity, idle).await
    } else {
        with_idle(connection, activity, idle).await
    }
}

#[cfg(test)]
mod tests {
    use super::parse_idle_timeout_secs;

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
}
