//! PostgreSQL LISTEN/NOTIFY fan-out bus — the preferred cross-replica relay, since the
//! project already standardizes on PostgreSQL.
//!
//! Aligned with the upstream `server.ts` fan-out design: the shared channel is
//! `csnote_sync_fanout` and NOTIFY payloads are slim, versioned reference messages
//! (`{v, instanceId, uid, type, serverTime, originDeviceId}`). NOTIFY payloads are limited
//! to 8000 bytes, while a `note:upserted` event can carry a large sealed envelope, so the
//! full opaque event is written to a gateway-owned outbox table and the reference message
//! carries an `eventId` pointing at it. Upstream uses `noteId`/`batchId` references
//! instead; the gateway cannot do that because extracting them would mean inspecting the
//! opaque payload — the opacity invariant wins. Messages without a valid `eventId` (e.g.
//! published by non-gateway components) are ignored: events reach this gateway through
//! `POST /internal/broadcast`, and the bus is gateway-to-gateway only.
//!
//! Rows are transient: a janitor deletes anything older than the retention window.
//!
//! Following the organization database rules: `created_at` is a timestamp WITHOUT time
//! zone holding UTC, always set from the application clock on insert — never from a
//! database `now()` default, which would follow the session time zone.

use std::time::Duration;

use async_trait::async_trait;
use sqlx::postgres::{PgListener, PgPoolOptions};
use sqlx::{PgPool, Row};
use tokio::sync::mpsc;
use tokio_stream::wrappers::ReceiverStream;

use super::{BusError, BusMessage, BusSubscription, SyncBus};
use crate::protocol::{EventKind, WireEvent};

/// Shared with the upstream server.ts fan-out design.
pub const CHANNEL: &str = "csnote_sync_fanout";
/// How often the janitor deletes expired outbox rows (and a defensive sweep runs).
const JANITOR_INTERVAL: Duration = Duration::from_secs(30);

/// Slim, versioned reference message carried in the NOTIFY payload. Mirrors the upstream
/// `{v, instanceId, uid, type, serverTime, originDeviceId}` shape; `eventId` is the
/// gateway extension locating the full opaque event in the outbox table.
#[derive(Debug, serde::Serialize, serde::Deserialize)]
struct FanoutRef {
    v: u8,
    #[serde(rename = "instanceId")]
    instance_id: String,
    uid: String,
    #[serde(rename = "type")]
    kind: EventKind,
    #[serde(rename = "serverTime", default)]
    server_time: u64,
    #[serde(rename = "originDeviceId", default, skip_serializing_if = "Option::is_none")]
    origin_device_id: Option<String>,
    #[serde(rename = "eventId")]
    event_id: i64,
}

const FANOUT_REF_VERSION: u8 = 1;

#[derive(Clone)]
pub struct PgBus {
    pool: PgPool,
    instance_id: String,
    retention: Duration,
    sweep_interval: Duration,
}

impl PgBus {
    pub async fn connect(
        database_url: &str,
        instance_id: &str,
        retention: Duration,
    ) -> Result<Self, BusError> {
        if instance_id.is_empty() || instance_id.chars().count() > 128 {
            return Err(BusError::Unavailable(
                "instance id must be non-empty and at most 128 characters".to_string(),
            ));
        }
        let pool = PgPoolOptions::new()
            .max_connections(4)
            .connect(database_url)
            .await
            .map_err(|e| BusError::Unavailable(format!("connect: {e}")))?;
        let bus = Self {
            pool,
            instance_id: instance_id.to_string(),
            retention,
            sweep_interval: JANITOR_INTERVAL,
        };
        bus.ensure_schema().await?;
        Ok(bus)
    }

    /// Override the janitor/catch-up sweep interval. Operators never need this; it exists
    /// so integration tests can exercise the catch-up scan without waiting out the
    /// production cadence.
    pub fn with_sweep_interval(mut self, interval: Duration) -> Self {
        self.sweep_interval = interval;
        self
    }

    /// Idempotent schema setup; safe to run on every replica boot. Replicas booting
    /// concurrently would otherwise race the `IF NOT EXISTS` DDL — PostgreSQL does not
    /// make concurrent same-name creation atomic — so the whole setup is serialized
    /// through a transaction-scoped advisory lock.
    pub async fn ensure_schema(&self) -> Result<(), BusError> {
        let mut tx = self
            .pool
            .begin()
            .await
            .map_err(|e| BusError::Unavailable(format!("schema transaction: {e}")))?;
        sqlx::query("SELECT pg_advisory_xact_lock(862315777)")
            .execute(&mut *tx)
            .await
            .map_err(|e| BusError::Unavailable(format!("schema advisory lock: {e}")))?;
        sqlx::query(
            "CREATE TABLE IF NOT EXISTS lattis_sync_fanout_events (
                id BIGSERIAL PRIMARY KEY,
                instance_id TEXT NOT NULL,
                uid TEXT NOT NULL,
                event TEXT NOT NULL,
                created_at TIMESTAMP NOT NULL
            )",
        )
        .execute(&mut *tx)
        .await
        .map_err(|e| BusError::Unavailable(format!("create outbox table: {e}")))?;
        sqlx::query(
            "CREATE INDEX IF NOT EXISTS lattis_sync_fanout_events_created_at_idx ON lattis_sync_fanout_events (created_at)",
        )
        .execute(&mut *tx)
        .await
        .map_err(|e| BusError::Unavailable(format!("create outbox index: {e}")))?;
        tx.commit()
            .await
            .map_err(|e| BusError::Unavailable(format!("schema commit: {e}")))?;
        Ok(())
    }

    /// Delete rows older than the retention window. The cutoff is computed on the
    /// application clock in UTC; the database clock is never consulted.
    async fn janitor_sweep(&self) {
        let cutoff = sqlx::types::chrono::Utc::now().naive_utc() - self.retention;
        match sqlx::query("DELETE FROM lattis_sync_fanout_events WHERE created_at < $1")
            .bind(cutoff)
            .execute(&self.pool)
            .await
        {
            Ok(done) => {
                if done.rows_affected() > 0 {
                    tracing::debug!(rows = done.rows_affected(), "fan-out outbox janitor sweep");
                }
            }
            Err(err) => tracing::warn!(error = %err, "fan-out outbox janitor failed"),
        }
    }

    /// Catch-up scan over rows newer than the retention window, paginating batches of
    /// 500 until the backlog is drained. Only scan progress advances the watermark —
    /// never live notification ids: a notification ahead of the scan position says
    /// nothing about the rows in between, and letting it jump the watermark forward
    /// would strand that backlog permanently.
    async fn sweep(&self, tx: &mpsc::Sender<BusMessage>, state: &mut DeliveryState) {
        let cutoff = sqlx::types::chrono::Utc::now().naive_utc() - self.retention;
        loop {
            let rows = match sqlx::query(
                "SELECT id, instance_id, uid, event FROM lattis_sync_fanout_events WHERE created_at >= $1 AND id > $2 ORDER BY id ASC LIMIT 500",
            )
            .bind(cutoff)
            .bind(state.scan_watermark)
            .fetch_all(&self.pool)
            .await
            {
                Ok(rows) => rows,
                Err(err) => {
                    tracing::warn!(error = %err, "fan-out catch-up sweep failed");
                    return;
                }
            };
            let batch_len = rows.len();
            for row in rows {
                let id: i64 = row.get("id");
                state.scan_watermark = state.scan_watermark.max(id);
                let instance_id: String = row.get("instance_id");
                if instance_id == self.instance_id || state.delivered.contains(&id) {
                    continue;
                }
                if let Some(msg) = row_to_message(&row) {
                    if tx.send(msg).await.is_err() {
                        return; // gateway is shutting down
                    }
                    state.mark_delivered(id);
                }
            }
            if batch_len < 500 {
                break; // caught up: the tail batch is never full
            }
        }
        state.prune();
    }

    async fn fetch_event(&self, id: i64) -> Option<BusMessage> {
        let row = match sqlx::query("SELECT instance_id, uid, event FROM lattis_sync_fanout_events WHERE id = $1")
            .bind(id)
            .fetch_optional(&self.pool)
            .await
        {
            Ok(Some(row)) => row,
            Ok(None) => return None, // already swept by the janitor; nothing to do
            Err(err) => {
                tracing::warn!(error = %err, "fan-out event fetch failed");
                return None;
            }
        };
        row_to_message(&row)
    }

    /// Long-running receive pump behind the subscription stream. Reconnects on failure and
    /// sweeps after every reconnect so notifications lost in the gap are still delivered.
    async fn pump(self, tx: mpsc::Sender<BusMessage>) {
        let mut backoff = Duration::from_secs(1);
        let mut state = DeliveryState::default();
        loop {
            let mut listener = match PgListener::connect_with(&self.pool).await {
                Ok(listener) => listener,
                Err(err) => {
                    tracing::warn!(error = %err, "fan-out listener connect failed; retrying");
                    tokio::time::sleep(backoff).await;
                    backoff = (backoff * 2).min(Duration::from_secs(30));
                    continue;
                }
            };
            if let Err(err) = listener.listen(CHANNEL).await {
                tracing::warn!(error = %err, "fan-out LISTEN failed; retrying");
                tokio::time::sleep(backoff).await;
                backoff = (backoff * 2).min(Duration::from_secs(30));
                continue;
            }
            backoff = Duration::from_secs(1);
            self.sweep(&tx, &mut state).await;
            self.janitor_sweep().await;

            let mut janitor = tokio::time::interval(self.sweep_interval);
            janitor.tick().await; // first tick fires immediately; skip it
            loop {
                tokio::select! {
                    notification = listener.try_recv() => {
                        match notification {
                            Ok(Some(note)) => {
                                let payload = note.payload();
                                let Some(reference) = parse_notify_payload(payload) else {
                                    // Slim messages from publishers that cannot locate the full
                                    // event for us (no eventId, wrong version) are ignored here;
                                    // events reach this gateway through the ingest endpoint.
                                    tracing::debug!("fan-out notification without a gateway event reference ignored");
                                    continue;
                                };
                                if reference.instance_id == self.instance_id {
                                    continue; // never re-deliver our own events
                                }
                                if state.delivered.contains(&reference.event_id) {
                                    continue; // already delivered by a catch-up scan
                                }
                                if let Some(msg) = self.fetch_event(reference.event_id).await {
                                    if tx.send(msg).await.is_err() {
                                        return; // gateway is shutting down
                                    }
                                    // Marked only after delivery: a failed fetch leaves the
                                    // row eligible for the next catch-up scan.
                                    state.mark_delivered(reference.event_id);
                                }
                            }
                            Ok(None) => {
                                // Connection lost; PgListener reconnects, but notifications in the
                                // gap are transient. Break and re-LISTEN with a catch-up sweep.
                                tracing::warn!("fan-out listener connection lost; reconnecting");
                                break;
                            }
                            Err(err) => {
                                tracing::warn!(error = %err, "fan-out listener error; reconnecting");
                                break;
                            }
                        }
                    }
                    _ = janitor.tick() => {
                        self.janitor_sweep().await;
                        self.sweep(&tx, &mut state).await;
                    }
                }
            }
            tokio::time::sleep(backoff).await;
            backoff = (backoff * 2).min(Duration::from_secs(30));
        }
    }
}

/// Pump-side delivery state. The scan watermark and live-notification bookkeeping are
/// deliberately separate: scans advance `scan_watermark`, and `delivered` dedupes rows
/// across the live path and the catch-up scan either direction (a row inside the scan
/// window can legitimately surface on both).
#[derive(Default)]
struct DeliveryState {
    scan_watermark: i64,
    delivered: std::collections::BTreeSet<i64>,
}

impl DeliveryState {
    fn mark_delivered(&mut self, id: i64) {
        self.delivered.insert(id);
        // Bounded memory: an unpruned flood worst-cases into rare duplicates (tolerable),
        // never into lost events.
        while self.delivered.len() > 16_384 {
            self.delivered.pop_first();
        }
    }

    /// Ids at or below the scan watermark can never be scanned again; forget them.
    fn prune(&mut self) {
        let watermark = self.scan_watermark;
        self.delivered.retain(|id| *id > watermark);
    }
}

fn parse_notify_payload(payload: &str) -> Option<FanoutRef> {
    let reference: FanoutRef = serde_json::from_str(payload).ok()?;
    if reference.v != FANOUT_REF_VERSION {
        return None;
    }
    Some(reference)
}

fn row_to_message(row: &sqlx::postgres::PgRow) -> Option<BusMessage> {
    let instance_id: String = row.get("instance_id");
    let uid: String = row.get("uid");
    let raw_event: String = row.get("event");
    match serde_json::from_str::<WireEvent>(&raw_event) {
        Ok(event) => Some(BusMessage {
            instance_id,
            uid,
            event,
        }),
        Err(_) => {
            tracing::warn!("fan-out outbox row held an undecodable event; dropped");
            None
        }
    }
}

#[async_trait]
impl SyncBus for PgBus {
    async fn publish(&self, msg: &BusMessage) -> Result<(), BusError> {
        let raw_event = serde_json::to_string(&msg.event)
            .map_err(|e| BusError::Unavailable(format!("encode event: {e}")))?;
        // UTC from the application clock; the column carries no time zone (org rule).
        let created_at = sqlx::types::chrono::Utc::now().naive_utc();
        let row = sqlx::query(
            "INSERT INTO lattis_sync_fanout_events (instance_id, uid, event, created_at) VALUES ($1, $2, $3, $4) RETURNING id",
        )
        .bind(&msg.instance_id)
        .bind(&msg.uid)
        .bind(raw_event)
        .bind(created_at)
        .fetch_one(&self.pool)
        .await
        .map_err(|e| BusError::Unavailable(format!("insert fan-out event: {e}")))?;
        let id: i64 = row.get("id");
        // The NOTIFY payload is the slim, versioned reference; the row carries the event.
        let reference = FanoutRef {
            v: FANOUT_REF_VERSION,
            instance_id: msg.instance_id.clone(),
            uid: msg.uid.clone(),
            kind: msg.event.kind,
            server_time: msg.event.server_time,
            origin_device_id: msg.event.origin_device_id.clone(),
            event_id: id,
        };
        let reference_json = serde_json::to_string(&reference)
            .map_err(|e| BusError::Unavailable(format!("encode fan-out reference: {e}")))?;
        sqlx::query("SELECT pg_notify($1, $2)")
            .bind(CHANNEL)
            .bind(reference_json)
            .execute(&self.pool)
            .await
            .map_err(|e| BusError::Unavailable(format!("pg_notify: {e}")))?;
        Ok(())
    }

    async fn subscribe(&self) -> Result<BusSubscription, BusError> {
        let (tx, rx) = mpsc::channel(256);
        let bus = self.clone();
        tokio::spawn(async move { bus.pump(tx).await });
        Ok(Box::pin(ReceiverStream::new(rx)))
    }

    fn kind_label(&self) -> &'static str {
        "postgres"
    }
}
