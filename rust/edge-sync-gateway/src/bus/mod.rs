//! Cross-replica fan-out bus.
//!
//! One replica ingesting an event must reach devices connected to every other replica.
//! The bus is deliberately small: publish a message, subscribe to a stream of messages.
//! Implementations: in-process broadcast (single-replica deployments and tests),
//! PostgreSQL LISTEN/NOTIFY with an outbox table (preferred), Redis pub/sub (optional
//! cargo feature `redis-bus`).

pub mod postgres;
#[cfg(feature = "redis-bus")]
pub mod redis;

use async_trait::async_trait;
use futures_util::Stream;
use serde::{Deserialize, Serialize};

use crate::protocol::WireEvent;

/// One fan-out unit crossing replica boundaries. Field names mirror the upstream
/// `{v, instanceId, uid, type, serverTime, originDeviceId}` fan-out envelope; the full
/// opaque event travels inside `event` because gateway replicas never inspect payloads.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BusMessage {
    /// Identity of the publishing instance; receivers must skip their own messages.
    #[serde(rename = "instanceId")]
    pub instance_id: String,
    /// Owning account of the event.
    pub uid: String,
    pub event: WireEvent,
}

pub type BusSubscription = std::pin::Pin<Box<dyn Stream<Item = BusMessage> + Send>>;

#[derive(Debug)]
pub enum BusError {
    /// Transient or permanent backend failure; the ingest endpoint surfaces this as 502
    /// so the API server can retry.
    Unavailable(String),
}

impl std::fmt::Display for BusError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            BusError::Unavailable(detail) => write!(f, "bus unavailable: {detail}"),
        }
    }
}

impl std::error::Error for BusError {}

#[async_trait]
pub trait SyncBus: Send + Sync {
    async fn publish(&self, msg: &BusMessage) -> Result<(), BusError>;
    /// Messages from every replica, including this one (self-filtering is the caller's job,
    /// because in-memory tests share one bus between replicas).
    async fn subscribe(&self) -> Result<BusSubscription, BusError>;
    /// Label used in metrics, matching the configured backend.
    fn kind_label(&self) -> &'static str;
}

/// In-process broadcast bus. Multiple replicas in one process can share a single instance;
/// across processes it is a no-op beyond the local hub.
pub struct InMemoryBus {
    sender: tokio::sync::broadcast::Sender<BusMessage>,
}

impl Default for InMemoryBus {
    fn default() -> Self {
        Self::new()
    }
}

impl InMemoryBus {
    pub fn new() -> Self {
        let (sender, _) = tokio::sync::broadcast::channel(1024);
        Self { sender }
    }
}

#[async_trait]
impl SyncBus for InMemoryBus {
    async fn publish(&self, msg: &BusMessage) -> Result<(), BusError> {
        // No subscribers yet is not an error: the event simply has nowhere to go.
        let _ = self.sender.send(msg.clone());
        Ok(())
    }

    async fn subscribe(&self) -> Result<BusSubscription, BusError> {
        use tokio_stream::StreamExt;
        let stream = tokio_stream::wrappers::BroadcastStream::new(self.sender.subscribe())
            .filter_map(|item| item.ok());
        Ok(Box::pin(stream))
    }

    fn kind_label(&self) -> &'static str {
        "memory"
    }
}
