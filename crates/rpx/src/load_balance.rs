//! Upstream pools with passive/active health tracking.
//!
//! Mirrors the TS `load-balancer.ts` contract: a pool is built per route from
//! `from` (string or array of strings/`{url, weight}`) plus the optional
//! `loadBalancer` config. Selection only considers healthy upstreams, except
//! for a degenerate single-upstream pool which is always attempted.

use std::sync::Mutex;
use std::time::{Duration, Instant};

use rpx_core::registry::LoadBalancerConfig;
use serde_json::Value;

/// Default passive/active health thresholds (TS defaults).
const DEFAULT_HEALTHY_THRESHOLD: u32 = 2;
const DEFAULT_UNHEALTHY_THRESHOLD: u32 = 3;
const DEFAULT_INTERVAL: Duration = Duration::from_secs(10);
const DEFAULT_TIMEOUT: Duration = Duration::from_secs(2);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Strategy {
    RoundRobin,
    WeightedRoundRobin,
    LeastConnections,
}

#[derive(Debug, Clone)]
struct TargetSpec {
    url: String,
    weight: u32,
}

#[derive(Debug, Clone)]
struct Upstream {
    url: String,
    weight: u32,
    healthy: bool,
    consecutive_successes: u32,
    consecutive_failures: u32,
    active: u32,
}

#[derive(Clone, Copy)]
struct HealthSettings {
    enabled: bool,
    path: &'static str,
    interval: Duration,
    timeout: Duration,
    healthy_threshold: u32,
    unhealthy_threshold: u32,
}

impl Default for HealthSettings {
    fn default() -> Self {
        Self {
            enabled: false,
            path: "/",
            interval: DEFAULT_INTERVAL,
            timeout: DEFAULT_TIMEOUT,
            healthy_threshold: DEFAULT_HEALTHY_THRESHOLD,
            unhealthy_threshold: DEFAULT_UNHEALTHY_THRESHOLD,
        }
    }
}

struct PoolInner {
    upstreams: Vec<Upstream>,
    cursor: usize,
    wrr_current: Vec<i64>,
    next_probe: Instant,
}

/// A load-balanced set of upstreams shared by every request for one route.
pub(crate) struct UpstreamPool {
    strategy: Strategy,
    health: HealthSettings,
    probe_path: String,
    inner: Mutex<PoolInner>,
}

impl std::fmt::Debug for UpstreamPool {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("UpstreamPool")
            .field("strategy", &self.strategy)
            .field("upstreams", &self.len())
            .finish_non_exhaustive()
    }
}

impl std::fmt::Debug for HealthSettings {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("HealthSettings").field("enabled", &self.enabled).finish_non_exhaustive()
    }
}

impl UpstreamPool {
    /// Build a pool from a route `from` value and its optional LB config.
    ///
    /// Returns `None` when there is no usable upstream target.
    pub(crate) fn new(from: Option<&Value>, config: Option<&LoadBalancerConfig>) -> Option<Self> {
        let specs = collect_targets(from, config);
        if specs.is_empty() {
            return None;
        }
        let strategy = match config.and_then(|config| config.strategy.as_deref()) {
            Some("weighted-round-robin") => Strategy::WeightedRoundRobin,
            Some("least-connections") => Strategy::LeastConnections,
            _ => Strategy::RoundRobin,
        };
        let health = config.and_then(|config| config.health_check.as_ref()).map_or_else(
            HealthSettings::default,
            |check| HealthSettings {
                enabled: check.enabled,
                path: "/",
                interval: Duration::from_millis(check.interval.max(1)),
                timeout: Duration::from_millis(check.timeout.max(1)),
                healthy_threshold: check.healthy_threshold.max(1),
                unhealthy_threshold: check.unhealthy_threshold.max(1),
            },
        );
        let probe_path = config
            .and_then(|config| config.health_check.as_ref())
            .map(|check| check.path.clone())
            .filter(|path| !path.is_empty())
            .unwrap_or_else(|| health.path.to_owned());
        let interval = health.interval;
        let upstreams = specs
            .into_iter()
            .map(|spec| Upstream {
                url: spec.url,
                weight: spec.weight.max(1),
                healthy: true,
                consecutive_successes: 0,
                consecutive_failures: 0,
                active: 0,
            })
            .collect::<Vec<_>>();
        let wrr_current = vec![0; upstreams.len()];
        Some(Self {
            strategy,
            health,
            probe_path,
            inner: Mutex::new(PoolInner {
                upstreams,
                cursor: 0,
                wrr_current,
                next_probe: Instant::now() + interval,
            }),
        })
    }

    /// Number of configured upstreams.
    pub(crate) fn len(&self) -> usize {
        self.inner.lock().map_or(0, |inner| inner.upstreams.len())
    }

    /// Whether active health checking applies to this pool.
    pub(crate) fn active_checks_enabled(&self) -> bool {
        self.health.enabled && self.len() > 1
    }

    /// Probe path configured for active health checks.
    pub(crate) fn probe_path(&self) -> &str {
        &self.probe_path
    }

    /// Per-probe timeout.
    pub(crate) fn probe_timeout(&self) -> Duration {
        self.health.timeout
    }

    /// Pick an upstream and reserve one active connection on it.
    pub(crate) fn select(&self) -> Option<String> {
        let mut inner = self.inner.lock().ok()?;
        if inner.upstreams.is_empty() {
            return None;
        }
        let mut candidates: Vec<usize> = inner
            .upstreams
            .iter()
            .enumerate()
            .filter_map(|(index, upstream)| upstream.healthy.then_some(index))
            .collect();
        if candidates.is_empty() {
            // Degenerate pool: never fail a lone upstream over health state.
            if inner.upstreams.len() == 1 {
                candidates.push(0);
            } else {
                return None;
            }
        }
        let chosen = if candidates.len() == 1 {
            candidates[0]
        } else {
            match self.strategy {
                Strategy::WeightedRoundRobin => {
                    if inner.wrr_current.len() != candidates.len() {
                        inner.wrr_current = vec![0; candidates.len()];
                    }
                    let total: i64 = candidates
                        .iter()
                        .map(|&index| i64::from(inner.upstreams[index].weight))
                        .sum();
                    let mut best = 0;
                    for (slot, &index) in candidates.iter().enumerate() {
                        inner.wrr_current[slot] += i64::from(inner.upstreams[index].weight);
                        if inner.wrr_current[slot] > inner.wrr_current[best] {
                            best = slot;
                        }
                    }
                    inner.wrr_current[best] -= total;
                    candidates[best]
                }
                Strategy::LeastConnections => {
                    let mut best = candidates[0];
                    for &index in &candidates[1..] {
                        if inner.upstreams[index].active < inner.upstreams[best].active {
                            best = index;
                        }
                    }
                    best
                }
                Strategy::RoundRobin => {
                    let slot = inner.cursor % candidates.len();
                    inner.cursor = (inner.cursor + 1) % candidates.len();
                    candidates[slot]
                }
            }
        };
        inner.upstreams[chosen].active = inner.upstreams[chosen].active.saturating_add(1);
        Some(inner.upstreams[chosen].url.clone())
    }

    /// Release the active-connection reservation taken by [`Self::select`].
    pub(crate) fn release(&self, url: &str) {
        if let Ok(mut inner) = self.inner.lock()
            && let Some(upstream) = inner.upstreams.iter_mut().find(|item| item.url == url)
        {
            upstream.active = upstream.active.saturating_sub(1);
        }
    }

    /// Record a successful outcome (any HTTP response counts).
    pub(crate) fn mark_success(&self, url: &str) {
        if let Ok(mut inner) = self.inner.lock()
            && let Some(upstream) = inner.upstreams.iter_mut().find(|item| item.url == url)
        {
            upstream.consecutive_failures = 0;
            upstream.consecutive_successes = upstream.consecutive_successes.saturating_add(1);
            if !upstream.healthy && upstream.consecutive_successes >= self.health.healthy_threshold
            {
                upstream.healthy = true;
            }
        }
    }

    /// Record a transport-level failure.
    pub(crate) fn mark_failure(&self, url: &str) {
        if let Ok(mut inner) = self.inner.lock()
            && let Some(upstream) = inner.upstreams.iter_mut().find(|item| item.url == url)
        {
            upstream.consecutive_successes = 0;
            upstream.consecutive_failures = upstream.consecutive_failures.saturating_add(1);
            if upstream.healthy && upstream.consecutive_failures >= self.health.unhealthy_threshold
            {
                upstream.healthy = false;
            }
        }
    }

    /// Current healthy flag for one upstream (tests and `--json` diagnostics).
    #[cfg(test)]
    fn healthy(&self, url: &str) -> Option<bool> {
        self.inner
            .lock()
            .ok()?
            .upstreams
            .iter()
            .find(|item| item.url == url)
            .map(|item| item.healthy)
    }

    /// Return the upstreams whose next active probe is due at `now`.
    pub(crate) fn due_probes(&self, now: Instant) -> Vec<String> {
        if !self.active_checks_enabled() {
            return Vec::new();
        }
        let Ok(mut inner) = self.inner.lock() else {
            return Vec::new();
        };
        if now < inner.next_probe {
            return Vec::new();
        }
        inner.next_probe = now + self.health.interval;
        inner.upstreams.iter().map(|upstream| upstream.url.clone()).collect()
    }
}

fn collect_targets(from: Option<&Value>, config: Option<&LoadBalancerConfig>) -> Vec<TargetSpec> {
    let mut specs: Vec<TargetSpec> = Vec::new();
    match from {
        Some(Value::String(url)) => push_target(&mut specs, url, 1),
        Some(Value::Array(items)) => {
            for item in items {
                match item {
                    Value::String(url) => push_target(&mut specs, url, 1),
                    Value::Object(object) => {
                        if let Some(url) = object.get("url").and_then(Value::as_str) {
                            let weight = object
                                .get("weight")
                                .and_then(Value::as_u64)
                                .and_then(|value| u32::try_from(value).ok())
                                .unwrap_or(1);
                            push_target(&mut specs, url, weight);
                        }
                    }
                    _ => {}
                }
            }
        }
        _ => {}
    }
    if let Some(upstreams) = config.and_then(|config| config.upstreams.as_ref()) {
        for upstream in upstreams {
            if let Some(url) = upstream.url.as_deref() {
                push_target(&mut specs, url, upstream.weight.unwrap_or(1));
            }
        }
    }
    specs
}

fn push_target(specs: &mut Vec<TargetSpec>, url: &str, weight: u32) {
    let url = url.trim();
    if url.is_empty() {
        return;
    }
    if let Some(existing) = specs.iter_mut().find(|spec| spec.url == url) {
        existing.weight = existing.weight.max(weight);
    } else {
        specs.push(TargetSpec { url: url.to_owned(), weight });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn config(value: Value) -> LoadBalancerConfig {
        serde_json::from_value(value).expect("config")
    }

    #[test]
    fn round_robin_cycles_healthy_upstreams() {
        let pool = UpstreamPool::new(Some(&json!(["a:1", "b:2"])), None).expect("pool");
        let picks = (0..4).filter_map(|_| pool.select()).collect::<Vec<_>>();
        assert_eq!(picks, vec!["a:1", "b:2", "a:1", "b:2"]);
    }

    #[test]
    fn weighted_round_robin_follows_weights() {
        let pool = UpstreamPool::new(
            Some(&json!([
                { "url": "a:1", "weight": 3 },
                { "url": "b:2", "weight": 1 }
            ])),
            Some(&config(json!({ "strategy": "weighted-round-robin" }))),
        )
        .expect("pool");
        let mut counts = std::collections::HashMap::new();
        for _ in 0..8 {
            *counts.entry(pool.select().expect("pick")).or_insert(0) += 1;
        }
        assert_eq!(counts.get("a:1"), Some(&6));
        assert_eq!(counts.get("b:2"), Some(&2));
    }

    #[test]
    fn least_connections_prefers_idle_upstream() {
        let pool = UpstreamPool::new(
            Some(&json!(["a:1", "b:2"])),
            Some(&config(json!({ "strategy": "least-connections" }))),
        )
        .expect("pool");
        assert_eq!(pool.select().as_deref(), Some("a:1"));
        assert_eq!(pool.select().as_deref(), Some("b:2"));
        assert_eq!(pool.select().as_deref(), Some("a:1"));
    }

    #[test]
    fn passive_failures_remove_an_upstream_from_the_pool() {
        let pool = UpstreamPool::new(
            Some(&json!(["a:1", "b:2"])),
            Some(&config(json!({
                "strategy": "round-robin",
                "healthCheck": { "unhealthyThreshold": 2, "healthyThreshold": 1 }
            }))),
        )
        .expect("pool");
        pool.mark_failure("a:1");
        assert_eq!(pool.healthy("a:1"), Some(true));
        pool.mark_failure("a:1");
        assert_eq!(pool.healthy("a:1"), Some(false));
        for _ in 0..3 {
            assert_eq!(pool.select().as_deref(), Some("b:2"));
        }
        pool.mark_success("a:1");
        assert_eq!(pool.healthy("a:1"), Some(true));
        assert_eq!(pool.select().as_deref(), Some("a:1"));
    }

    #[test]
    fn a_single_upstream_is_never_removed_by_health() {
        let pool = UpstreamPool::new(
            Some(&json!("a:1")),
            Some(&config(json!({ "healthCheck": { "unhealthyThreshold": 1 } }))),
        )
        .expect("pool");
        pool.mark_failure("a:1");
        assert_eq!(pool.select().as_deref(), Some("a:1"));
    }

    #[test]
    fn active_probes_are_disabled_for_single_upstream_pools() {
        let pool = UpstreamPool::new(
            Some(&json!(["a:1", "b:2"])),
            Some(&config(json!({
                "healthCheck": { "enabled": true, "interval": 10 }
            }))),
        )
        .expect("pool");
        assert!(pool.active_checks_enabled());
        assert_eq!(pool.due_probes(Instant::now() + Duration::from_millis(50)).len(), 2);
        assert_eq!(pool.due_probes(Instant::now()).len(), 0);
        let single = UpstreamPool::new(
            Some(&json!("a:1")),
            Some(&config(json!({ "healthCheck": { "enabled": true } }))),
        )
        .expect("pool");
        assert!(!single.active_checks_enabled());
    }
}
