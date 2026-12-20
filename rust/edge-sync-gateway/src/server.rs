//! HTTP/WebSocket server wiring: the public `/ws/sync` endpoint, the internal ingest
//! endpoint the API server publishes deltas to, `/metrics`, and `/healthz`.

use std::sync::Arc;

use axum::body::Bytes;
use axum::extract::{DefaultBodyLimit, State, WebSocketUpgrade};
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::Deserialize;
use serde_json::json;

use crate::hub::{Hub, run_session};
use crate::protocol::{MAX_CLIENT_MESSAGE_BYTES, WireEvent, now_ms};
use crate::transport::split_websocket;

#[derive(Clone)]
pub struct AppState {
    pub hub: Hub,
    /// Shared secret protecting the ingest endpoint. `None` disables ingest entirely.
    pub ingest_secret: Option<Arc<[u8]>>,
    pub max_ingest_body_bytes: usize,
}

pub fn build_router(state: AppState) -> Router {
    Router::new()
        .route("/ws/sync", get(ws_sync_handler))
        .route("/internal/broadcast", post(ingest_broadcast_handler))
        .route("/metrics", get(metrics_handler))
        .route("/healthz", get(healthz_handler))
        .layer(DefaultBodyLimit::max(state.max_ingest_body_bytes))
        .with_state(state)
}

/// Metrics + health only, for an optional dedicated internal listener.
pub fn build_internal_router(state: AppState) -> Router {
    Router::new()
        .route("/metrics", get(metrics_handler))
        .route("/healthz", get(healthz_handler))
        .with_state(state)
}

async fn ws_sync_handler(State(state): State<AppState>, ws: WebSocketUpgrade) -> Response {
    // Unauthenticated sockets are bounded: beyond the pending cap the upgrade is refused,
    // mirroring the 503 + Retry-After answer of the TypeScript hub. The slot is reserved
    // atomically BEFORE accepting — a bare count check would let concurrent upgrades all
    // observe available capacity and overshoot the cap. If the upgrade never completes,
    // the response (and the permit inside it) is dropped and the slot is released.
    let Some(permit) = state.hub.try_reserve_pending() else {
        return (
            StatusCode::SERVICE_UNAVAILABLE,
            [(header::RETRY_AFTER, "5")],
            "too many unauthenticated connections",
        )
            .into_response();
    };
    ws
        // Transport-level input bounds, mirroring maxPayload in the TypeScript hub:
        // oversized input is rejected before reassembly allocates for it, which covers
        // binary messages too — the application-level check only sees complete text
        // messages after allocation.
        .max_message_size(MAX_CLIENT_MESSAGE_BYTES)
        .max_frame_size(MAX_CLIENT_MESSAGE_BYTES)
        .on_upgrade(move |socket| {
            let hub = state.hub.clone();
            async move {
                let (reader, writer) = split_websocket(socket);
                run_session(hub, reader, writer, permit).await;
            }
        })
        .into_response()
}

#[derive(Debug, Deserialize)]
struct IngestRequest {
    uid: String,
    event: WireEvent,
}

/// `POST /internal/broadcast` — the API server (server.ts) publishes note upsert /
/// tombstone delete / batch anchored deltas here. Bearer-token authenticated with a
/// constant-time comparison. The event payload is opaque and is never inspected or logged.
async fn ingest_broadcast_handler(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let Some(secret) = &state.ingest_secret else {
        return (
            StatusCode::FORBIDDEN,
            Json(json!({ "error": "ingest is disabled on this gateway" })),
        )
            .into_response();
    };
    let presented = headers
        .get(header::AUTHORIZATION)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.strip_prefix("Bearer "))
        .map(str::trim);
    match presented {
        Some(token) if constant_time_eq(token.as_bytes(), secret) => {}
        _ => {
            return (
                StatusCode::UNAUTHORIZED,
                Json(json!({ "error": "unauthorized" })),
            )
                .into_response();
        }
    }

    let mut request: IngestRequest = match serde_json::from_slice(&body) {
        Ok(request) => request,
        Err(_) => {
            return (
                StatusCode::BAD_REQUEST,
                Json(json!({ "error": "malformed broadcast payload" })),
            )
                .into_response();
        }
    };
    if request.uid.is_empty() || request.uid.chars().count() > 256 {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "uid is required and must be at most 256 characters" })),
        )
            .into_response();
    }
    if !request.event.kind.is_relayable() {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "event type is not relayable" })),
        )
            .into_response();
    }
    if let Some(origin) = &request.event.origin_device_id {
        if origin.chars().count() > 128 {
            return (
                StatusCode::BAD_REQUEST,
                Json(json!({ "error": "originDeviceId must be at most 128 characters" })),
            )
                .into_response();
        }
    }
    if request.event.server_time == 0 {
        request.event.server_time = now_ms();
    }

    let kind = crate::metrics::event_kind_label(request.event.kind);
    match state.hub.publish(&request.uid, request.event).await {
        Ok(delivered) => {
            // Never log the payload: sealed notes are opaque lattis-pq-v1: envelopes.
            tracing::debug!(kind, delivered, "ingest publish completed");
            (
                StatusCode::OK,
                Json(json!({
                    "ok": true,
                    "delivered": delivered,
                    "relayed": state.hub.bus_kind() != "none",
                })),
            )
                .into_response()
        }
        Err(err) => {
            tracing::warn!(error = %err, "cross-replica relay publish failed");
            (
                StatusCode::BAD_GATEWAY,
                Json(json!({ "error": "cross-replica relay unavailable" })),
            )
                .into_response()
        }
    }
}

async fn metrics_handler(State(state): State<AppState>) -> Response {
    (
        StatusCode::OK,
        [(header::CONTENT_TYPE, "text/plain; version=0.0.4; charset=utf-8")],
        state.hub.metrics().gather_text(),
    )
        .into_response()
}

async fn healthz_handler(State(state): State<AppState>) -> Response {
    let stats = state.hub.stats();
    Json(json!({
        "ok": true,
        "activeRooms": stats.active_rooms,
        "totalConnections": stats.total_connections,
        "pendingConnections": stats.pending_connections,
        "bus": state.hub.bus_kind(),
    }))
    .into_response()
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (x, y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}
