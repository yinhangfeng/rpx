//! Upstream port selection shared by startup discovery and the live watcher.
//!
//! A managed dev command can open several HTTP ports (Vite, a plugin companion
//! server, an API, docs). The baseline picks the port whose root looks like the
//! app: HTML for `web` services, JSON for `api` services, with the lowest port
//! as the tie-break. A dashboard pin overrides that choice without changing the
//! definition.

use rpx_core::registry::ServiceType;

use crate::port_discovery::{DiscoveredPort, UpstreamKind};

/// One discovered port as the dashboard displays it.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct UpstreamCandidate {
    /// Loopback port.
    pub port: u16,
    /// What the root document looked like.
    pub kind: UpstreamKind,
    /// Whether rpx currently proxies to this port.
    pub selected: bool,
    /// Whether this port is the remembered manual choice.
    pub pinned: bool,
}

/// Whether this kind is the answer for the service type (HTML for web, JSON
/// for API).
pub(crate) fn is_decisive_kind(kind: UpstreamKind, service_type: Option<&ServiceType>) -> bool {
    match service_type {
        Some(ServiceType::Api) => kind == UpstreamKind::Json,
        _ => kind == UpstreamKind::Web,
    }
}

/// True when the selected candidate is decisive for the service type.
pub(crate) fn is_decisive(
    candidates: &[DiscoveredPort],
    service_type: Option<&ServiceType>,
) -> bool {
    let Some(port) = select_upstream_port(candidates, service_type, None) else {
        return false;
    };
    candidates
        .iter()
        .find(|candidate| candidate.port == port)
        .is_some_and(|candidate| is_decisive_kind(candidate.kind, service_type))
}

/// Pick the upstream to proxy.
///
/// Only the preferred backend (HTML for web, JSON for API) outranks the rest;
/// when it is absent the lowest port wins. A remembered auto-selected port
/// wins over a non-decisive fallback so a degraded re-scan does not drift to an
/// auxiliary server.
pub(crate) fn select_upstream_port(
    candidates: &[DiscoveredPort],
    service_type: Option<&ServiceType>,
    preferred: Option<u16>,
) -> Option<u16> {
    let best = candidates.first()?;
    let mut best = best;
    for candidate in candidates.iter().skip(1) {
        let score = |kind| u8::from(is_decisive_kind(kind, service_type));
        if score(candidate.kind) > score(best.kind) {
            best = candidate;
        }
    }
    if !is_decisive_kind(best.kind, service_type)
        && let Some(preferred) = preferred
        && candidates.iter().any(|candidate| candidate.port == preferred)
    {
        return Some(preferred);
    }
    Some(best.port)
}

/// Apply a candidate set to the dashboard view, keeping a pinned port visible
/// even when discovery cannot classify it.
pub(crate) fn candidates_for(
    discovered: &[DiscoveredPort],
    service_type: Option<&ServiceType>,
    pinned: Option<u16>,
    preferred: Option<u16>,
) -> Option<(u16, Vec<UpstreamCandidate>, Option<u16>)> {
    let port = pinned.or_else(|| select_upstream_port(discovered, service_type, preferred))?;
    let mut effective: Vec<DiscoveredPort> = discovered.to_vec();
    if let Some(pinned) = pinned
        && !effective.iter().any(|candidate| candidate.port == pinned)
    {
        effective.push(DiscoveredPort { port: pinned, kind: UpstreamKind::Other, probed: false });
    }
    let candidates = effective
        .into_iter()
        .map(|candidate| UpstreamCandidate {
            port: candidate.port,
            kind: candidate.kind,
            selected: candidate.port == port,
            pinned: pinned == Some(candidate.port),
        })
        .collect();
    let auto_selected = if pinned.is_some() { preferred } else { Some(port) };
    Some((port, candidates, auto_selected))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn candidate(port: u16, kind: UpstreamKind) -> DiscoveredPort {
        DiscoveredPort { port, kind, probed: true }
    }

    #[test]
    fn web_prefers_html_and_api_prefers_json() {
        let candidates = vec![
            candidate(3000, UpstreamKind::Other),
            candidate(3001, UpstreamKind::Web),
            candidate(3002, UpstreamKind::Json),
        ];
        assert_eq!(select_upstream_port(&candidates, Some(&ServiceType::Web), None), Some(3001));
        assert_eq!(select_upstream_port(&candidates, Some(&ServiceType::Api), None), Some(3002));
        assert!(is_decisive(&candidates, Some(&ServiceType::Web)));
        assert!(is_decisive(&candidates, Some(&ServiceType::Api)));
    }

    #[test]
    fn lowest_port_breaks_a_tie_and_preferred_survives_degradation() {
        let candidates =
            vec![candidate(3000, UpstreamKind::Other), candidate(3001, UpstreamKind::Other)];
        assert_eq!(select_upstream_port(&candidates, Some(&ServiceType::Web), None), Some(3000));
        assert_eq!(
            select_upstream_port(&candidates, Some(&ServiceType::Web), Some(3001)),
            Some(3001)
        );
        assert!(!is_decisive(&candidates, Some(&ServiceType::Web)));
    }

    #[test]
    fn pinned_port_stays_in_the_candidate_list() {
        let discovered = vec![candidate(3001, UpstreamKind::Web)];
        let (port, candidates, auto) =
            candidates_for(&discovered, Some(&ServiceType::Web), Some(4000), Some(3001))
                .expect("applied");
        assert_eq!(port, 4000);
        assert_eq!(auto, Some(3001));
        assert!(candidates.iter().any(|item| item.port == 4000 && item.pinned));
        assert!(candidates.iter().any(|item| item.port == 4000 && item.selected));
        assert!(candidates.iter().any(|item| item.port == 3001 && !item.selected));
    }

    #[test]
    fn clearing_a_pin_falls_back_to_auto_selection() {
        let discovered =
            vec![candidate(3001, UpstreamKind::Other), candidate(3002, UpstreamKind::Web)];
        let (port, candidates, auto) =
            candidates_for(&discovered, Some(&ServiceType::Web), None, Some(3001))
                .expect("applied");
        assert_eq!(port, 3002);
        assert_eq!(auto, Some(3002));
        assert!(candidates.iter().any(|item| item.port == 3002 && item.selected));
    }
}
