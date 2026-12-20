//! Wire protocol shared with the TypeScript `/ws/sync` hub in `src/lib/realtimeHub.ts`.
//!
//! The shapes here are byte-compatible with the Express server: clients must be unable to
//! tell whether they are talking to `server.ts` or to this gateway.

use serde::{Deserialize, Serialize};
use serde_json::value::RawValue;

// Close codes mirror `SYNC_CLOSE_CODES` in src/lib/realtimeHub.ts.
pub const CLOSE_AUTH_TIMEOUT: u16 = 4001;
pub const CLOSE_MISSING_TOKEN: u16 = 4002;
pub const CLOSE_INVALID_TOKEN: u16 = 4003;
pub const CLOSE_SESSION_EXPIRED: u16 = 4004;
pub const CLOSE_TOO_MANY_CONNECTIONS: u16 = 4008;
/// Protocol-defined close for a message exceeding the size cap (RFC 6455).
pub const CLOSE_MESSAGE_TOO_BIG: u16 = 1009;
/// Used when the server shuts down, mirroring `closeAll()` in the TypeScript hub.
pub const CLOSE_GOING_AWAY: u16 = 1001;

pub const REASON_AUTH_TIMEOUT: &str = "Authentication timeout";
pub const REASON_MISSING_TOKEN: &str = "Missing auth token";
pub const REASON_INVALID_TOKEN: &str = "Invalid authentication token";
pub const REASON_SESSION_EXPIRED: &str = "Session expired";
pub const REASON_TOO_MANY_CONNECTIONS: &str = "Too many connections";
pub const REASON_MESSAGE_TOO_BIG: &str = "Message too large";
pub const REASON_SERVER_SHUTDOWN: &str = "Server shutting down";

/// Clients only ever send auth and ping frames, so anything larger is hostile.
/// Matches `maxPayload: 16 * 1024` in the TypeScript hub.
pub const MAX_CLIENT_MESSAGE_BYTES: usize = 16 * 1024;

/// Maximum accepted length of a client-supplied device id (trimmed, then truncated).
/// Matches `rawDeviceId.trim().slice(0, 64)` in the TypeScript hub.
pub const MAX_DEVICE_ID_CHARS: usize = 64;

/// Event kinds the hub fans out. `presence:updated` is generated locally by each replica
/// and is never accepted through the ingest endpoint or relayed on the bus.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum EventKind {
    #[serde(rename = "note:upserted")]
    NoteUpserted,
    #[serde(rename = "note:deleted")]
    NoteDeleted,
    #[serde(rename = "batch:anchored")]
    BatchAnchored,
    #[serde(rename = "presence:updated")]
    PresenceUpdated,
}

impl EventKind {
    /// Kinds accepted on the ingest endpoint / cross-replica bus.
    pub fn is_relayable(self) -> bool {
        !matches!(self, EventKind::PresenceUpdated)
    }
}

/// Server-authoritative broadcast event, byte-compatible with `SyncBroadcastEvent`.
///
/// `payload` is kept as raw JSON: sealed notes are opaque `lattis-pq-v1:` envelopes and
/// the gateway must never inspect, parse into, or log their contents.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WireEvent {
    #[serde(rename = "type")]
    pub kind: EventKind,
    #[serde(rename = "originDeviceId", default, skip_serializing_if = "Option::is_none")]
    pub origin_device_id: Option<String>,
    /// Opaque application payload. Never log or inspect the contents.
    pub payload: Box<RawValue>,
    /// Filled by the ingest endpoint when the publisher omits it.
    #[serde(rename = "serverTime", default)]
    pub server_time: u64,
}

/// `sync:ready` frame sent once authentication succeeds.
#[derive(Debug, Serialize)]
pub struct SyncReadyFrame<'a> {
    #[serde(rename = "type")]
    pub kind: &'static str, // always "sync:ready"
    pub uid: &'a str,
    #[serde(rename = "deviceId")]
    pub device_id: &'a str,
    #[serde(rename = "connectedDevices")]
    pub connected_devices: usize,
    #[serde(rename = "serverTime")]
    pub server_time: u64,
}

/// `pong` answer to a client `{"type":"ping"}` frame.
#[derive(Debug, Serialize)]
pub struct PongFrame {
    #[serde(rename = "type")]
    pub kind: &'static str, // always "pong"
    #[serde(rename = "serverTime")]
    pub server_time: u64,
}

/// Normalize a client-supplied device id exactly like the TypeScript hub:
/// trim, truncate to 64 chars, or generate `dev_xxxxxxxx` when absent/blank.
pub fn normalize_device_id(raw: Option<&str>) -> String {
    match raw {
        Some(value) if !value.trim().is_empty() => value.trim().chars().take(MAX_DEVICE_ID_CHARS).collect(),
        _ => {
            use rand::Rng;
            let suffix: String = rand::rng()
                .sample_iter(&rand::distr::Alphanumeric)
                .take(8)
                .map(char::from)
                .collect::<String>()
                .to_lowercase();
            format!("dev_{suffix}")
        }
    }
}

/// Milliseconds since the Unix epoch, matching `Date.now()` on the server side.
pub fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn device_id_rules_match_typescript_hub() {
        assert_eq!(normalize_device_id(Some("  abc  ")), "abc");
        assert_eq!(normalize_device_id(Some(&"x".repeat(100))).len(), 64);
        assert!(normalize_device_id(None).starts_with("dev_"));
        assert_eq!(normalize_device_id(Some("   ")).len(), 12); // dev_ + 8 chars
    }

    #[test]
    fn wire_event_serializes_like_typescript() {
        let event = WireEvent {
            kind: EventKind::NoteDeleted,
            origin_device_id: Some("dev_a".to_string()),
            payload: RawValue::from_string(r#"{"id":"n1"}"#.to_string()).unwrap(),
            server_time: 1710000000000,
        };
        let encoded = serde_json::to_string(&event).unwrap();
        assert_eq!(
            encoded,
            r#"{"type":"note:deleted","originDeviceId":"dev_a","payload":{"id":"n1"},"serverTime":1710000000000}"#
        );
        // Payload bytes pass through unmodified: nothing inspects or normalizes them.
        let roundtrip: WireEvent = serde_json::from_str(&encoded).unwrap();
        assert_eq!(roundtrip.payload.get(), r#"{"id":"n1"}"#);
    }

    #[test]
    fn wire_event_omits_origin_device_when_absent() {
        let event = WireEvent {
            kind: EventKind::NoteUpserted,
            origin_device_id: None,
            payload: RawValue::from_string(r#"{"id":"n1"}"#.to_string()).unwrap(),
            server_time: 5,
        };
        let encoded = serde_json::to_string(&event).unwrap();
        assert!(!encoded.contains("originDeviceId"));
    }
}
