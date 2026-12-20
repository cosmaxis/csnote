//! Prometheus metrics: active rooms, connection counts, and fan-out delivery latency.
//!
//! `lattis_sync_fanout_delivery_seconds` is a histogram over (fan-out start -> byte-written
//! to the client socket) per delivered frame. p50/p95/p99 come from `histogram_quantile` in
//! PromQL; the explicit 0.12s bucket lines up with the <120ms p95 target so a plain
//! bucket-ratio alert also works.

use prometheus::{
    Encoder, Histogram, HistogramOpts, IntCounterVec, IntGauge, Opts, Registry, TextEncoder,
};

/// Histogram buckets in seconds, tuned for the <120ms p95 fan-out target.
const FANOUT_BUCKETS: &[f64] = &[0.005, 0.01, 0.025, 0.05, 0.075, 0.1, 0.12, 0.15, 0.2, 0.3, 0.5, 1.0];

#[derive(Clone)]
pub struct Metrics {
    registry: Registry,
    pub active_rooms: IntGauge,
    pub connections: IntGauge,
    pub pending_connections: IntGauge,
    /// reason: timeout | missing_token | invalid_token | unavailable | expired | too_many_connections
    pub auth_rejections: IntCounterVec,
    /// reason: oversized | malformed_preauth
    pub client_frames_rejected: IntCounterVec,
    /// kind: note:upserted | note:deleted | batch:anchored | presence:updated; source: ingest | bus | local
    pub fanout_events: IntCounterVec,
    pub fanout_delivery_seconds: Histogram,
    /// direction: published | received; bus: memory | postgres | redis
    pub bus_messages: IntCounterVec,
    /// reason: stalled_consumer | unresponsive | shutdown
    pub connections_terminated: IntCounterVec,
}

impl Metrics {
    pub fn new() -> Self {
        let registry = Registry::new();
        let active_rooms = IntGauge::new("lattis_sync_active_rooms", "Accounts with at least one connected device").unwrap();
        let connections = IntGauge::new("lattis_sync_connections", "Authenticated sync connections").unwrap();
        let pending_connections =
            IntGauge::new("lattis_sync_pending_connections", "Upgraded sockets that have not authenticated yet").unwrap();
        let auth_rejections = IntCounterVec::new(
            Opts::new("lattis_sync_auth_rejections_total", "Rejected /ws/sync authentication attempts"),
            &["reason"],
        )
        .unwrap();
        let client_frames_rejected = IntCounterVec::new(
            Opts::new("lattis_sync_client_frames_rejected_total", "Hostile client frames that closed a connection"),
            &["reason"],
        )
        .unwrap();
        let fanout_events = IntCounterVec::new(
            Opts::new("lattis_sync_fanout_events_total", "Broadcast events entering fan-out"),
            &["kind", "source"],
        )
        .unwrap();
        let fanout_delivery_seconds = Histogram::with_opts(
            HistogramOpts::new(
                "lattis_sync_fanout_delivery_seconds",
                "Fan-out start to frame written on the client socket, per delivered frame",
            )
            .buckets(FANOUT_BUCKETS.to_vec()),
        )
        .unwrap();
        let bus_messages = IntCounterVec::new(
            Opts::new("lattis_sync_bus_messages_total", "Cross-replica bus messages"),
            &["direction", "bus"],
        )
        .unwrap();
        let connections_terminated = IntCounterVec::new(
            Opts::new("lattis_sync_connections_terminated_total", "Connections terminated by the gateway"),
            &["reason"],
        )
        .unwrap();

        registry.register(Box::new(active_rooms.clone())).unwrap();
        registry.register(Box::new(connections.clone())).unwrap();
        registry.register(Box::new(pending_connections.clone())).unwrap();
        registry.register(Box::new(auth_rejections.clone())).unwrap();
        registry.register(Box::new(client_frames_rejected.clone())).unwrap();
        registry.register(Box::new(fanout_events.clone())).unwrap();
        registry.register(Box::new(fanout_delivery_seconds.clone())).unwrap();
        registry.register(Box::new(bus_messages.clone())).unwrap();
        registry.register(Box::new(connections_terminated.clone())).unwrap();

        // Labeled counter vecs only export a series once a child exists. Pre-create every
        // known label combination so scrapes always see stable zero-valued series instead
        // of gaps that flip alerts.
        for reason in [
            "timeout",
            "missing_token",
            "invalid_token",
            "unavailable",
            "expired",
            "too_many_connections",
        ] {
            auth_rejections.with_label_values(&[reason]);
        }
        for reason in ["oversized", "malformed_preauth"] {
            client_frames_rejected.with_label_values(&[reason]);
        }
        for kind in ["note:upserted", "note:deleted", "batch:anchored", "presence:updated"] {
            for source in ["ingest", "bus", "local"] {
                fanout_events.with_label_values(&[kind, source]);
            }
        }
        for direction in ["published", "received"] {
            for bus in ["memory", "postgres", "redis"] {
                bus_messages.with_label_values(&[direction, bus]);
            }
        }
        for reason in ["stalled_consumer", "unresponsive", "shutdown"] {
            connections_terminated.with_label_values(&[reason]);
        }

        Self {
            registry,
            active_rooms,
            connections,
            pending_connections,
            auth_rejections,
            client_frames_rejected,
            fanout_events,
            fanout_delivery_seconds,
            bus_messages,
            connections_terminated,
        }
    }

    /// Encode the registry in the Prometheus text exposition format.
    pub fn gather_text(&self) -> String {
        let encoder = TextEncoder::new();
        let mut buffer = Vec::new();
        encoder.encode(&self.registry.gather(), &mut buffer).unwrap_or(());
        String::from_utf8(buffer).unwrap_or_default()
    }
}

pub fn event_kind_label(kind: crate::protocol::EventKind) -> &'static str {
    match kind {
        crate::protocol::EventKind::NoteUpserted => "note:upserted",
        crate::protocol::EventKind::NoteDeleted => "note:deleted",
        crate::protocol::EventKind::BatchAnchored => "batch:anchored",
        crate::protocol::EventKind::PresenceUpdated => "presence:updated",
    }
}
