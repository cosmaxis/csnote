//! Redis pub/sub fan-out bus — an alternative relay for deployments that already run
//! Redis. PostgreSQL LISTEN/NOTIFY remains the preferred bus for this project.
//!
//! Unlike PostgreSQL NOTIFY, a Redis payload has no 8000-byte cap, so the full bus message
//! travels inline and no outbox table is needed.

use async_trait::async_trait;
use futures_util::StreamExt;
use redis::AsyncCommands;

use super::{BusError, BusMessage, BusSubscription, SyncBus};

/// Same fan-out namespace the PostgreSQL bus uses, for one consistent channel name
/// across bus implementations.
pub const CHANNEL: &str = "csnote_sync_fanout";

pub struct RedisBus {
    client: redis::Client,
}

impl RedisBus {
    pub fn new(redis_url: &str) -> Result<Self, BusError> {
        let client = redis::Client::open(redis_url)
            .map_err(|e| BusError::Unavailable(format!("redis url: {e}")))?;
        Ok(Self { client })
    }
}

#[async_trait]
impl SyncBus for RedisBus {
    async fn publish(&self, msg: &BusMessage) -> Result<(), BusError> {
        let payload = serde_json::to_string(msg)
            .map_err(|e| BusError::Unavailable(format!("encode event: {e}")))?;
        let mut conn = self
            .client
            .get_multiplexed_async_connection()
            .await
            .map_err(|e| BusError::Unavailable(format!("redis connect: {e}")))?;
        conn.publish::<_, _, ()>(CHANNEL, payload)
            .await
            .map_err(|e| BusError::Unavailable(format!("redis publish: {e}")))?;
        Ok(())
    }

    async fn subscribe(&self) -> Result<BusSubscription, BusError> {
        let mut pubsub = self
            .client
            .get_async_pubsub()
            .await
            .map_err(|e| BusError::Unavailable(format!("redis connect: {e}")))?;
        pubsub
            .subscribe(CHANNEL)
            .await
            .map_err(|e| BusError::Unavailable(format!("redis subscribe: {e}")))?;
        let stream = pubsub.into_on_message().filter_map(|msg| async move {
            let payload: String = msg.get_payload().ok()?;
            match serde_json::from_str::<BusMessage>(&payload) {
                Ok(parsed) => Some(parsed),
                Err(_) => {
                    tracing::warn!("redis fan-out message held an undecodable payload; dropped");
                    None
                }
            }
        });
        Ok(Box::pin(stream))
    }

    fn kind_label(&self) -> &'static str {
        "redis"
    }
}
