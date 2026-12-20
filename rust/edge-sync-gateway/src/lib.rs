//! Cosmaxis Lattis regional edge sync gateway.
//!
//! A protocol-compatible re-implementation of the `/ws/sync` realtime hub from
//! `server.ts` / `src/lib/realtimeHub.ts`, designed to run as regional replicas behind a
//! TLS proxy (e.g. Cloudflare) and relay note upsert / tombstone delete deltas across
//! replicas over PostgreSQL LISTEN/NOTIFY (or, optionally, Redis pub/sub).
//!
//! Invariant: sealed notes are opaque `lattis-pq-v1:` envelopes in transit. Payloads are
//! carried as raw JSON end to end; nothing in this crate inspects or logs their contents.

pub mod bus;
pub mod config;
pub mod firebase;
pub mod hub;
pub mod metrics;
pub mod protocol;
#[cfg(feature = "quic")]
pub mod quic;
pub mod server;
pub mod transport;
