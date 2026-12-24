//! Per-upstream connection admission shared by the dedicated proxy and the
//! shared gateway.
//!
//! Baseline `proxy-pool` caps open connections per upstream at
//! `RPX_MAX_UPSTREAM_CONNS` (default 256), queues at most `RPX_MAX_QUEUED`
//! waiters (default `maxTotal * 8`) for `RPX_QUEUE_WAIT_MS` (default 30s), and
//! answers `503 Service Unavailable` + `retry-after: 1` instead of parking a
//! saturated upstream's requests forever.

use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use http::{HeaderValue, Response, StatusCode};
use http_body_util::BodyExt as _;
use tokio::sync::OwnedSemaphorePermit;

use crate::http_util::{RespBody, text_response};

/// One upstream's bounded connection semaphore plus its waiter cap.
struct Queue {
    slots: Arc<tokio::sync::Semaphore>,
    waiters: AtomicUsize,
    max_queued: usize,
}

/// Admission table keyed by `scheme://host:port`.
pub(crate) struct UpstreamAdmission {
    queues: Mutex<std::collections::HashMap<String, Arc<Queue>>>,
}

impl UpstreamAdmission {
    pub(crate) fn new() -> Self {
        Self { queues: Mutex::new(std::collections::HashMap::new()) }
    }

    /// Wait for a free upstream slot, or report saturation.
    pub(crate) async fn acquire(
        &self,
        origin: &str,
    ) -> std::result::Result<OwnedSemaphorePermit, ()> {
        let queue = {
            let mut queues = self.queues.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
            Arc::clone(queues.entry(origin.to_owned()).or_insert_with(|| {
                let max_total = env_positive("RPX_MAX_UPSTREAM_CONNS").unwrap_or(256);
                Arc::new(Queue {
                    slots: Arc::new(tokio::sync::Semaphore::new(max_total)),
                    waiters: AtomicUsize::new(0),
                    max_queued: env_positive("RPX_MAX_QUEUED").unwrap_or(max_total * 8),
                })
            }))
        };
        if let Ok(permit) = Arc::clone(&queue.slots).try_acquire_owned() {
            return Ok(permit);
        }
        if queue.waiters.fetch_add(1, Ordering::SeqCst) >= queue.max_queued {
            queue.waiters.fetch_sub(1, Ordering::SeqCst);
            return Err(());
        }
        let wait = Duration::from_millis(
            u64::try_from(env_positive("RPX_QUEUE_WAIT_MS").unwrap_or(30_000)).unwrap_or(30_000),
        );
        let waited = tokio::time::timeout(wait, Arc::clone(&queue.slots).acquire_owned()).await;
        queue.waiters.fetch_sub(1, Ordering::SeqCst);
        match waited {
            Ok(Ok(permit)) => Ok(permit),
            _ => Err(()),
        }
    }
}

fn env_positive(name: &str) -> Option<usize> {
    std::env::var(name).ok()?.trim().parse::<usize>().ok().filter(|value| *value > 0)
}

/// Baseline saturation response.
pub(crate) fn service_unavailable() -> Response<RespBody> {
    let mut response =
        text_response(StatusCode::SERVICE_UNAVAILABLE, "Service Unavailable".to_owned());
    response.headers_mut().insert(http::header::RETRY_AFTER, HeaderValue::from_static("1"));
    response
}

/// Keep an upstream slot checked out until the response body is dropped.
pub(crate) fn hold_slot(
    response: Response<RespBody>,
    permit: OwnedSemaphorePermit,
) -> Response<RespBody> {
    let (parts, body) = response.into_parts();
    let body = body
        .map_frame(move |frame| {
            let _ = &permit;
            frame
        })
        .boxed();
    Response::from_parts(parts, body)
}
