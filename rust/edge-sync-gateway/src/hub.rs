//! The sync hub: rooms keyed by account, the per-connection session state machine,
//! fan-out with stalled-consumer termination, heartbeat, and the cross-replica relay.
//!
//! Behavior deliberately mirrors `RealtimeSyncHub` in `src/lib/realtimeHub.ts`; comments
//! call out the correspondence wherever the Rust shape differs from the TypeScript one.

use std::collections::HashMap;
use std::pin::Pin;
use std::sync::atomic::{AtomicU64, AtomicU8, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde_json::value::RawValue;
use tokio::sync::{Notify, mpsc, oneshot};
use tokio::time::Sleep;

use crate::bus::{BusError, BusMessage, SyncBus};
use crate::config::HubConfig;
use crate::firebase::{IdTokenVerifier, VerifiedIdentity, VerifyError};
use crate::metrics::{Metrics, event_kind_label};
use crate::protocol::{
    CLOSE_AUTH_TIMEOUT, CLOSE_GOING_AWAY, CLOSE_INVALID_TOKEN, CLOSE_MESSAGE_TOO_BIG,
    CLOSE_MISSING_TOKEN, CLOSE_SESSION_EXPIRED, CLOSE_TOO_MANY_CONNECTIONS, EventKind,
    MAX_CLIENT_MESSAGE_BYTES, PongFrame, REASON_AUTH_TIMEOUT, REASON_INVALID_TOKEN,
    REASON_MESSAGE_TOO_BIG, REASON_MISSING_TOKEN, REASON_SERVER_SHUTDOWN, REASON_SESSION_EXPIRED,
    REASON_TOO_MANY_CONNECTIONS, SyncReadyFrame, WireEvent, normalize_device_id, now_ms,
};
use crate::transport::{InboundFrame, TransportReader, TransportWriter};

const MODE_TERMINATE: u8 = 1;
const MODE_SHUTDOWN: u8 = 2;

/// Kill switch for a session. `mode` disambiguates an abrupt terminate (stalled consumer)
/// from a graceful server shutdown (close code 1001).
pub struct ControlHandle {
    notify: Notify,
    mode: AtomicU8,
}

impl ControlHandle {
    fn new() -> Self {
        Self {
            notify: Notify::new(),
            mode: AtomicU8::new(0),
        }
    }

    fn signal(&self, mode: u8) {
        self.mode.store(mode, Ordering::SeqCst);
        self.notify.notify_one();
    }

    fn mode(&self) -> u8 {
        self.mode.load(Ordering::SeqCst)
    }
}

/// Frames queued for a connection's writer. Byte-accounted so a stalled consumer is
/// terminated instead of buffering every later event in server memory — the client
/// resyncs on reconnect, exactly like the TypeScript hub.
enum OutboundFrame {
    Text { text: String, fanout_started: Option<Instant> },
    /// Protocol-level heartbeat ping.
    Ping,
    /// Protocol close handshake. Terminal: the writer task exits after writing it.
    Close { code: u16, reason: String },
}

impl OutboundFrame {
    fn accounted_len(&self) -> usize {
        match self {
            OutboundFrame::Text { text, .. } => text.len(),
            // Control frames are tiny and not byte-accounted; the writer does not pop them.
            OutboundFrame::Ping | OutboundFrame::Close { .. } => 0,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum PushError {
    /// Already buffering beyond the byte budget.
    OverBudget,
    /// The writer end is gone.
    Closed,
}

struct OutboundQueue {
    tx: mpsc::UnboundedSender<OutboundFrame>,
    queued_bytes: Arc<AtomicUsize>,
    max_buffered_bytes: usize,
}

impl OutboundQueue {
    fn new(max_buffered_bytes: usize) -> (Self, mpsc::UnboundedReceiver<OutboundFrame>) {
        let (tx, rx) = mpsc::unbounded_channel();
        (
            Self {
                tx,
                queued_bytes: Arc::new(AtomicUsize::new(0)),
                max_buffered_bytes,
            },
            rx,
        )
    }

    fn clone_handle(&self) -> Self {
        Self {
            tx: self.tx.clone(),
            queued_bytes: self.queued_bytes.clone(),
            max_buffered_bytes: self.max_buffered_bytes,
        }
    }

    /// Mirrors the TypeScript ordering: if `bufferedAmount > maxBufferedBytes` the member is
    /// terminated BEFORE the frame would be sent; otherwise the frame is queued even though
    /// it may push the buffer over the budget.
    ///
    /// The byte count is added BEFORE the send lands in the channel: the writer pops the
    /// count when it writes the frame, and it can only receive the frame after the send,
    /// so this ordering keeps the counter from ever transiently underflowing.
    fn try_push_text(&self, text: String, fanout_started: Option<Instant>) -> Result<(), PushError> {
        if self.queued_bytes.load(Ordering::Acquire) > self.max_buffered_bytes {
            return Err(PushError::OverBudget);
        }
        let len = text.len();
        self.queued_bytes.fetch_add(len, Ordering::AcqRel);
        if self.tx.send(OutboundFrame::Text { text, fanout_started }).is_err() {
            self.queued_bytes.fetch_sub(len, Ordering::AcqRel);
            return Err(PushError::Closed);
        }
        Ok(())
    }

    /// Control frames (pong, close, sync:ready) bypass the budget CHECK — they are tiny
    /// and ordering behind queued text is preserved. Text control frames are still
    /// byte-accounted so the writer's decrement on write stays balanced.
    fn push_control(&self, frame: OutboundFrame) -> Result<(), PushError> {
        let len = frame.accounted_len();
        self.queued_bytes.fetch_add(len, Ordering::AcqRel);
        if self.tx.send(frame).is_err() {
            self.queued_bytes.fetch_sub(len, Ordering::AcqRel);
            return Err(PushError::Closed);
        }
        Ok(())
    }

    fn pop_accounted(&self, len: usize) {
        self.queued_bytes.fetch_sub(len, Ordering::AcqRel);
    }
}

struct Member {
    device_id: String,
    queue: OutboundQueue,
    control: Arc<ControlHandle>,
}

struct Room {
    members: HashMap<u64, Member>,
}

struct HubInner {
    config: HubConfig,
    verifier: Arc<dyn IdTokenVerifier>,
    metrics: Metrics,
    bus: Option<Arc<dyn SyncBus>>,
    instance_id: String,
    rooms: Mutex<HashMap<String, Room>>,
    /// Control handles of every live session, so shutdown can reach pre-auth sockets too.
    sessions: Mutex<HashMap<u64, Arc<ControlHandle>>>,
    pending: AtomicUsize,
    next_member_id: AtomicU64,
    next_session_id: AtomicU64,
}

#[derive(Clone)]
pub struct Hub {
    inner: Arc<HubInner>,
}

/// Reservation for one pending (unauthenticated) connection slot, acquired BEFORE the
/// transport upgrade is accepted so concurrent upgrades cannot race past the cap.
/// Released on drop: at authentication success, at session end, or when a failed
/// upgrade response is dropped without ever spawning a session.
pub struct PendingPermit {
    inner: Arc<HubInner>,
}

impl Drop for PendingPermit {
    fn drop(&mut self) {
        self.inner.pending.fetch_sub(1, Ordering::AcqRel);
        self.inner
            .metrics
            .pending_connections
            .set(self.inner.pending.load(Ordering::Acquire) as i64);
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct HubStats {
    pub active_rooms: usize,
    pub total_connections: usize,
    pub pending_connections: usize,
}

impl Hub {
    pub fn new(
        config: HubConfig,
        verifier: Arc<dyn IdTokenVerifier>,
        bus: Option<Arc<dyn SyncBus>>,
        metrics: Metrics,
        instance_id: String,
    ) -> Self {
        Self {
            inner: Arc::new(HubInner {
                config,
                verifier,
                metrics,
                bus,
                instance_id,
                rooms: Mutex::new(HashMap::new()),
                sessions: Mutex::new(HashMap::new()),
                pending: AtomicUsize::new(0),
                next_member_id: AtomicU64::new(1),
                next_session_id: AtomicU64::new(1),
            }),
        }
    }

    pub fn config(&self) -> &HubConfig {
        &self.inner.config
    }

    pub fn metrics(&self) -> &Metrics {
        &self.inner.metrics
    }

    pub fn instance_id(&self) -> &str {
        &self.inner.instance_id
    }

    pub fn pending_count(&self) -> usize {
        self.inner.pending.load(Ordering::Acquire)
    }

    /// Atomically reserve one pending-connection slot; `None` when the cap is reached.
    /// Compare-and-swap because any number of upgrade handlers race here.
    pub fn try_reserve_pending(&self) -> Option<PendingPermit> {
        let mut current = self.inner.pending.load(Ordering::Acquire);
        loop {
            if current >= self.inner.config.max_pending_connections {
                return None;
            }
            match self.inner.pending.compare_exchange_weak(
                current,
                current + 1,
                Ordering::AcqRel,
                Ordering::Acquire,
            ) {
                Ok(_) => {
                    self.inner
                        .metrics
                        .pending_connections
                        .set((current + 1) as i64);
                    return Some(PendingPermit {
                        inner: self.inner.clone(),
                    });
                }
                Err(actual) => current = actual,
            }
        }
    }

    pub fn bus_kind(&self) -> &'static str {
        self.inner.bus.as_ref().map(|b| b.kind_label()).unwrap_or("none")
    }

    /// Mirrors `getStats()` in the TypeScript hub.
    pub fn stats(&self) -> HubStats {
        let rooms = self.inner.rooms.lock().unwrap();
        let total_connections = rooms.values().map(|room| room.members.len()).sum();
        HubStats {
            active_rooms: rooms.len(),
            total_connections,
            pending_connections: self.inner.pending.load(Ordering::Acquire),
        }
    }

    /// Ingest entry point: fan out locally, then relay to other replicas. A bus failure
    /// is surfaced so the caller (ingest endpoint) can answer 502 and let the API server
    /// retry; clients tolerate duplicate events because upserts are version-checked.
    pub async fn publish(&self, uid: &str, event: WireEvent) -> Result<usize, BusError> {
        self.inner
            .metrics
            .fanout_events
            .with_label_values(&[event_kind_label(event.kind), "ingest"])
            .inc();
        let delivered = self.fanout_local(uid, &event, Instant::now());
        if let Some(bus) = &self.inner.bus {
            let msg = BusMessage {
                instance_id: self.inner.instance_id.clone(),
                uid: uid.to_string(),
                event,
            };
            bus.publish(&msg).await?;
            self.inner
                .metrics
                .bus_messages
                .with_label_values(&["published", bus.kind_label()])
                .inc();
        }
        Ok(delivered)
    }

    /// Deliver an event to every connected device of `uid` in this replica, skipping the
    /// originating device and terminating stalled consumers. Returns the number of
    /// members the frame was queued for.
    pub fn fanout_local(&self, uid: &str, event: &WireEvent, started: Instant) -> usize {
        let encoded = match serde_json::to_string(event) {
            Ok(encoded) => encoded,
            Err(_) => {
                tracing::error!("fan-out event failed to encode; dropped");
                return 0;
            }
        };
        let mut delivered = 0usize;
        let rooms = self.inner.rooms.lock().unwrap();
        if let Some(room) = rooms.get(uid) {
            for member in room.members.values() {
                if let Some(origin) = event.origin_device_id.as_deref() {
                    if member.device_id == origin {
                        continue;
                    }
                }
                match member.queue.try_push_text(encoded.clone(), Some(started)) {
                    Ok(()) => delivered += 1,
                    Err(PushError::OverBudget) | Err(PushError::Closed) => {
                        // Membership mutations happen only in the join and cleanup paths;
                        // here we just signal termination and the session cleans itself up,
                        // including the departure presence broadcast.
                        member.control.signal(MODE_TERMINATE);
                        self.inner
                            .metrics
                            .connections_terminated
                            .with_label_values(&["stalled_consumer"])
                            .inc();
                    }
                }
            }
        }
        drop(rooms);
        delivered
    }

    /// `presence:updated` fan-out inside this replica (never crosses the bus), mirroring
    /// the TypeScript hub. `origin_device_id` is the device whose arrival/departure
    /// triggered the update; fan-out skips it.
    pub fn broadcast_presence(&self, uid: &str, origin_device_id: &str, connected_devices: usize) {
        let payload = match RawValue::from_string(format!(r#"{{"connectedDevices":{connected_devices}}}"#)) {
            Ok(payload) => payload,
            Err(_) => return, // statically valid JSON; unreachable
        };
        let event = WireEvent {
            kind: EventKind::PresenceUpdated,
            origin_device_id: Some(origin_device_id.to_string()),
            payload,
            server_time: now_ms(),
        };
        self.inner
            .metrics
            .fanout_events
            .with_label_values(&[event_kind_label(event.kind), "local"])
            .inc();
        self.fanout_local(uid, &event, Instant::now());
    }

    /// Receive loop for the cross-replica bus: everything published by other replicas is
    /// fanned out locally. A replica never re-delivers its own messages, so ingest events
    /// cannot loop. Subscribe failures and stream endings are retried with backoff: a
    /// temporary bus outage must not permanently silence this replica.
    pub fn spawn_bus_relay(&self) -> Option<tokio::task::JoinHandle<()>> {
        let bus = self.inner.bus.clone()?;
        let hub = self.clone();
        Some(tokio::spawn(async move {
            use futures_util::StreamExt;
            let mut backoff = Duration::from_secs(1);
            loop {
                let mut stream = match bus.subscribe().await {
                    Ok(stream) => stream,
                    Err(err) => {
                        tracing::error!(
                            error = %err,
                            retry_in_secs = backoff.as_secs(),
                            "fan-out bus subscribe failed; retrying"
                        );
                        tokio::time::sleep(backoff).await;
                        backoff = (backoff * 2).min(Duration::from_secs(30));
                        continue;
                    }
                };
                backoff = Duration::from_secs(1);
                while let Some(msg) = stream.next().await {
                    if msg.instance_id == hub.inner.instance_id {
                        continue;
                    }
                    hub.inner
                        .metrics
                        .bus_messages
                        .with_label_values(&["received", bus.kind_label()])
                        .inc();
                    hub.inner
                        .metrics
                        .fanout_events
                        .with_label_values(&[event_kind_label(msg.event.kind), "bus"])
                        .inc();
                    hub.fanout_local(&msg.uid, &msg.event, Instant::now());
                }
                tracing::warn!(
                    retry_in_secs = backoff.as_secs(),
                    "fan-out bus subscription stream ended; resubscribing"
                );
                tokio::time::sleep(backoff).await;
                backoff = (backoff * 2).min(Duration::from_secs(30));
            }
        }))
    }

    /// Graceful shutdown: every session (including pre-auth sockets) gets close code 1001,
    /// mirroring `closeAll()` in the TypeScript hub.
    pub fn shutdown(&self) {
        let sessions: Vec<Arc<ControlHandle>> = {
            let guard = self.inner.sessions.lock().unwrap();
            guard.values().cloned().collect()
        };
        for control in sessions {
            control.signal(MODE_SHUTDOWN);
        }
    }
}

struct Membership {
    uid: String,
    member_id: u64,
    device_id: String,
}

/// The `/ws/sync` session state machine, transport-independent. Mirrors
/// `RealtimeSyncHub.handleConnection`:
///
/// - authenticate within `auth_timeout` or close 4001;
/// - `auth` frame with a missing/blank token closes 4002, a rejected token closes 4003,
///   an already-expired token closes 4004;
/// - more than `max_connections_per_user` devices closes the newcomer 4008;
/// - the connection dies with 4004 when the authorizing token expires;
/// - `ping` frames (also pre-auth) get `pong`; binary frames are ignored;
/// - malformed JSON pre-auth closes 4003, post-auth it is ignored;
/// - text frames beyond the size cap close 1009;
/// - heartbeat sweeps terminate connections silent for a whole interval.
pub async fn run_session<R: TransportReader, W: TransportWriter + 'static>(
    hub: Hub,
    mut reader: R,
    mut writer: W,
    pending_permit: PendingPermit,
) {
    let inner = &hub.inner;
    let metrics = &inner.metrics;

    // The pending slot was reserved before the upgrade was accepted; it is released at
    // authentication success or, for never-authenticated sockets, when this session ends.
    let mut pending_permit = Some(pending_permit);

    let session_id = inner.next_session_id.fetch_add(1, Ordering::Relaxed);
    let control = Arc::new(ControlHandle::new());
    inner.sessions.lock().unwrap().insert(session_id, control.clone());

    let (queue, mut out_rx) = OutboundQueue::new(inner.config.max_buffered_bytes);

    // All writes happen in a dedicated writer task, mirroring the TypeScript hub where
    // `ws.send()` never blocks the caller. This matters for stalled consumers: a write
    // blocked on TCP backpressure must not freeze the session loop, or the terminate
    // signal for an over-budget connection would never be processed.
    let writer_queue = queue.clone_handle();
    let writer_metrics = metrics.clone();
    let writer_control = control.clone();
    let mut writer_task = tokio::spawn(async move {
        while let Some(frame) = out_rx.recv().await {
            match frame {
                OutboundFrame::Text { text, fanout_started } => {
                    let len = text.len();
                    let written = writer.send_text(&text).await.is_ok();
                    writer_queue.pop_accounted(len);
                    if !written {
                        writer_control.signal(MODE_TERMINATE);
                        return;
                    }
                    if let Some(started) = fanout_started {
                        writer_metrics
                            .fanout_delivery_seconds
                            .observe(started.elapsed().as_secs_f64());
                    }
                }
                OutboundFrame::Ping => {
                    if writer.send_ping().await.is_err() {
                        writer_control.signal(MODE_TERMINATE);
                        return;
                    }
                }
                OutboundFrame::Close { code, reason } => {
                    writer.close_graceful(code, &reason).await;
                    return;
                }
            }
        }
    });

    let mut responsive = true;
    let mut heartbeat = tokio::time::interval(inner.config.heartbeat_interval);
    heartbeat.tick().await; // the first interval tick fires immediately; skip it

    let auth_deadline = tokio::time::sleep(inner.config.auth_timeout);
    tokio::pin!(auth_deadline);

    let mut authenticating = false;
    let mut verify_rx: Option<
        oneshot::Receiver<(Result<VerifiedIdentity, VerifyError>, Option<String>)>,
    > = None;
    let mut membership: Option<Membership> = None;
    let mut expiry: Option<Pin<Box<Sleep>>> = None;
    // Set when a protocol close frame has been queued: the writer task gets a brief
    // moment to flush it before the transport is dropped.
    let mut graceful_close = false;

    macro_rules! close_with {
        ($code:expr, $reason:expr) => {{
            let _ = queue.push_control(OutboundFrame::Close {
                code: $code,
                reason: $reason.to_string(),
            });
            graceful_close = true;
            break;
        }};
    }

    loop {
        tokio::select! {
            inbound = reader.next_inbound() => {
                match inbound {
                    None => break,
                    Some(InboundFrame::Binary) | Some(InboundFrame::Heartbeat) => {
                        responsive = true;
                    }
                    Some(InboundFrame::Text(text)) => {
                        responsive = true;
                        if text.len() > MAX_CLIENT_MESSAGE_BYTES {
                            metrics.client_frames_rejected.with_label_values(&["oversized"]).inc();
                            close_with!(CLOSE_MESSAGE_TOO_BIG, REASON_MESSAGE_TOO_BIG);
                        }
                        match serde_json::from_str::<serde_json::Value>(&text) {
                            Err(_) => {
                                if membership.is_none() {
                                    metrics.client_frames_rejected.with_label_values(&["malformed_preauth"]).inc();
                                    metrics.auth_rejections.with_label_values(&["invalid_token"]).inc();
                                    close_with!(CLOSE_INVALID_TOKEN, REASON_INVALID_TOKEN);
                                }
                                // Post-auth malformed frames are ignored, like the TS hub.
                            }
                            Ok(value) => {
                                if !value.is_object() {
                                    continue;
                                }
                                match value.get("type").and_then(|kind| kind.as_str()) {
                                    Some("ping") => {
                                        let pong = serde_json::to_string(&PongFrame {
                                            kind: "pong",
                                            server_time: now_ms(),
                                        })
                                        .unwrap_or_default();
                                        let _ = queue.push_control(OutboundFrame::Text {
                                            text: pong,
                                            fanout_started: None,
                                        });
                                    }
                                    Some("auth") if membership.is_none() && !authenticating => {
                                        let token = value
                                            .get("token")
                                            .and_then(|t| t.as_str())
                                            .map(str::trim)
                                            .filter(|t| !t.is_empty());
                                        match token {
                                            None => {
                                                metrics.auth_rejections.with_label_values(&["missing_token"]).inc();
                                                close_with!(CLOSE_MISSING_TOKEN, REASON_MISSING_TOKEN);
                                            }
                                            Some(token) => {
                                                authenticating = true;
                                                let device_id_raw = value
                                                    .get("deviceId")
                                                    .and_then(|d| d.as_str())
                                                    .map(str::to_owned);
                                                let verifier = inner.verifier.clone();
                                                let token = token.to_string();
                                                let (tx, rx) = oneshot::channel();
                                                tokio::spawn(async move {
                                                    let result = verifier.verify(&token).await;
                                                    let _ = tx.send((result, device_id_raw));
                                                });
                                                verify_rx = Some(rx);
                                            }
                                        }
                                    }
                                    _ => {}
                                }
                            }
                        }
                    }
                }
            }
            // tokio::select! evaluates branch expressions even when the `if` precondition
            // is false — the guard controls polling, not evaluation. The unwrap must live
            // inside the async block so it only runs when the branch is actually polled.
            result = async { verify_rx.as_mut().expect("select guard ensures Some").await }, if verify_rx.is_some() => {
                verify_rx = None;
                let verification = match result {
                    Ok((verification, device_id_raw)) => Some((verification, device_id_raw)),
                    Err(_) => Some((Err(VerifyError::Unavailable), None)),
                };
                match verification {
                    Some((Err(err), _)) => {
                        let reason = match err {
                            VerifyError::Unavailable => "unavailable",
                            VerifyError::Invalid(_) => "invalid_token",
                        };
                        metrics.auth_rejections.with_label_values(&[reason]).inc();
                        // One line per rejection, never the token: anyone can send bad tokens.
                        tracing::info!(reason, "rejected sync authentication token");
                        close_with!(CLOSE_INVALID_TOKEN, REASON_INVALID_TOKEN);
                    }
                    Some((Ok(identity), device_id_raw)) => {
                        let now = now_ms();
                        let expires_in_ms = identity
                            .exp
                            .map(|exp| (exp as i128) * 1000 - (now as i128));
                        if let Some(ms) = expires_in_ms {
                            if ms <= 0 {
                                metrics.auth_rejections.with_label_values(&["expired"]).inc();
                                close_with!(CLOSE_SESSION_EXPIRED, REASON_SESSION_EXPIRED);
                            }
                        }
                        let device_id = normalize_device_id(device_id_raw.as_deref());
                        let member_id = inner.next_member_id.fetch_add(1, Ordering::Relaxed);
                        // The lock guard must end before any await: holding a std MutexGuard
                        // across one would make the session future non-Send.
                        let joined = {
                            let mut rooms = inner.rooms.lock().unwrap();
                            let room = rooms
                                .entry(identity.uid.clone())
                                .or_insert_with(|| Room { members: HashMap::new() });
                            if room.members.len() >= inner.config.max_connections_per_user {
                                None
                            } else {
                                room.members.insert(
                                    member_id,
                                    Member {
                                        device_id: device_id.clone(),
                                        queue: queue.clone_handle(),
                                        control: control.clone(),
                                    },
                                );
                                let connected_devices = room.members.len();
                                update_room_gauges(inner, &rooms);
                                Some(connected_devices)
                            }
                        };
                        let Some(connected_devices) = joined else {
                            metrics.auth_rejections.with_label_values(&["too_many_connections"]).inc();
                            close_with!(CLOSE_TOO_MANY_CONNECTIONS, REASON_TOO_MANY_CONNECTIONS);
                        };

                        // Authenticated: no longer pending, release the slot.
                        drop(pending_permit.take());

                        membership = Some(Membership {
                            uid: identity.uid.clone(),
                            member_id,
                            device_id: device_id.clone(),
                        });
                        if let Some(ms) = expires_in_ms {
                            // A connection must not outlive the ID token that authorized it.
                            expiry = Some(Box::pin(tokio::time::sleep(Duration::from_millis(
                                ms.min(u64::MAX as i128) as u64,
                            ))));
                        }

                        let ready = serde_json::to_string(&SyncReadyFrame {
                            kind: "sync:ready",
                            uid: &identity.uid,
                            device_id: &device_id,
                            connected_devices,
                            server_time: now_ms(),
                        })
                        .unwrap_or_default();
                        let _ = queue.push_control(OutboundFrame::Text {
                            text: ready,
                            fanout_started: None,
                        });

                        hub.broadcast_presence(&identity.uid, &device_id, connected_devices);
                    }
                    None => unreachable!("verification result is always constructed"),
                }
            }
            _ = &mut auth_deadline, if membership.is_none() => {
                metrics.auth_rejections.with_label_values(&["timeout"]).inc();
                close_with!(CLOSE_AUTH_TIMEOUT, REASON_AUTH_TIMEOUT);
            }
            _ = async { expiry.as_mut().expect("select guard ensures Some").await }, if expiry.is_some() => {
                metrics.auth_rejections.with_label_values(&["expired"]).inc();
                close_with!(CLOSE_SESSION_EXPIRED, REASON_SESSION_EXPIRED);
            }
            _ = heartbeat.tick() => {
                if !responsive {
                    metrics.connections_terminated.with_label_values(&["unresponsive"]).inc();
                    // Abrupt teardown, mirroring ws.terminate(): no close frame.
                    break;
                }
                responsive = false;
                if queue.push_control(OutboundFrame::Ping).is_err() {
                    break; // writer task is gone; the connection is already dead
                }
            }
            _ = control.notify.notified() => {
                if control.mode() == MODE_SHUTDOWN {
                    close_with!(CLOSE_GOING_AWAY, REASON_SERVER_SHUTDOWN);
                }
                // MODE_TERMINATE (stalled consumer, write failure): abrupt teardown.
                break;
            }
        }
    }

    // ---- teardown ----
    // A graceful close frame rides the queue ahead of teardown; give the writer task a
    // brief moment to flush it. Anything else is an abrupt terminate and the transport
    // is dropped immediately, exactly like ws.terminate().
    if graceful_close {
        let _ = tokio::time::timeout(Duration::from_millis(500), &mut writer_task).await;
    }
    writer_task.abort();

    // ---- cleanup ----
    // A socket that never authenticated still holds its pending permit; dropping it here
    // releases the slot. (Authentication success already released it explicitly.)
    drop(pending_permit);
    inner.sessions.lock().unwrap().remove(&session_id);
    if let Some(member) = membership {
        let remaining = {
            let mut rooms = inner.rooms.lock().unwrap();
            let mut remaining = None;
            if let Some(room) = rooms.get_mut(&member.uid) {
                if room.members.remove(&member.member_id).is_some() && !room.members.is_empty() {
                    remaining = Some(room.members.len());
                }
            }
            let mut remove_room = false;
            if let Some(room) = rooms.get(&member.uid) {
                if room.members.is_empty() {
                    remove_room = true;
                }
            }
            if remove_room {
                rooms.remove(&member.uid);
            }
            update_room_gauges(inner, &rooms);
            remaining
        };
        // broadcast_presence takes the rooms lock itself; it must run after unlocking.
        if let Some(remaining) = remaining {
            hub.broadcast_presence(&member.uid, &member.device_id, remaining);
        }
    }
}

fn update_room_gauges(inner: &HubInner, rooms: &HashMap<String, Room>) {
    inner.metrics.active_rooms.set(rooms.len() as i64);
    let total: usize = rooms.values().map(|room| room.members.len()).sum();
    inner.metrics.connections.set(total as i64);
}
