//! Stalled-consumer termination: a connection whose writes never complete (TCP
//! backpressure in the real world) must be terminated once its unsent bytes exceed the
//! budget — and the termination must actually take effect, which is only possible
//! because the session loop never blocks on writes.

use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;
use lattis_sync_gateway::bus::InMemoryBus;
use lattis_sync_gateway::config::HubConfig;
use lattis_sync_gateway::firebase::{IdTokenVerifier, VerifiedIdentity, VerifyError};
use lattis_sync_gateway::hub::{Hub, run_session};
use lattis_sync_gateway::metrics::Metrics;
use lattis_sync_gateway::protocol::now_ms;
use lattis_sync_gateway::transport::{InboundFrame, TransportReader, TransportWriteError, TransportWriter};
use serde_json::json;

struct StaticVerifier;

#[async_trait]
impl IdTokenVerifier for StaticVerifier {
    async fn verify(&self, token: &str) -> Result<VerifiedIdentity, VerifyError> {
        Ok(VerifiedIdentity {
            uid: token.to_string(),
            exp: None,
        })
    }
}

/// Inbound frames fed by the test through a channel; pends when the test says nothing.
struct ChannelReader {
    rx: tokio::sync::mpsc::Receiver<InboundFrame>,
}

impl TransportReader for ChannelReader {
    fn next_inbound(&mut self) -> impl std::future::Future<Output = Option<InboundFrame>> + Send {
        async move { self.rx.recv().await }
    }
}

/// Every write pends forever: the consumer never drains anything.
struct StalledWriter;

impl TransportWriter for StalledWriter {
    fn send_text(&mut self, _text: &str) -> impl std::future::Future<Output = Result<(), TransportWriteError>> + Send {
        async move { std::future::pending::<Result<(), TransportWriteError>>().await }
    }

    fn send_ping(&mut self) -> impl std::future::Future<Output = Result<(), TransportWriteError>> + Send {
        async move { Ok(()) }
    }

    fn close_graceful(&mut self, _code: u16, _reason: &str) -> impl std::future::Future<Output = ()> + Send {
        async move {}
    }

    fn terminate(&mut self) -> impl std::future::Future<Output = ()> + Send {
        async move {}
    }
}

#[tokio::test]
async fn stalled_consumer_is_terminated_once_over_budget() {
    let config = HubConfig {
        max_buffered_bytes: 2048,
        ..HubConfig::default()
    };
    let hub = Hub::new(
        config,
        Arc::new(StaticVerifier),
        Some(Arc::new(InMemoryBus::new())),
        Metrics::new(),
        "stalled-test".to_string(),
    );

    let (tx, rx) = tokio::sync::mpsc::channel(16);
    let session_hub = hub.clone();
    let session_permit = hub.try_reserve_pending().expect("pending slot");
    let session = tokio::spawn(async move {
        run_session(session_hub, ChannelReader { rx }, StalledWriter, session_permit).await;
    });

    tx.send(InboundFrame::Text(
        json!({ "type": "auth", "token": "alice", "deviceId": "dev-stalled" }).to_string(),
    ))
    .await
    .unwrap();

    // Wait for the join.
    let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
    while hub.stats().total_connections != 1 {
        assert!(tokio::time::Instant::now() < deadline, "device never joined the room");
        tokio::time::sleep(Duration::from_millis(10)).await;
    }

    // Fan out events the stalled consumer never drains. Each frame is well under the
    // budget, but they accumulate: once the queued bytes cross 2048 the next push must
    // terminate the connection.
    for version in 1..=4 {
        let payload = format!(r#"{{"id":"n{version}","content":"{}"}}"#, "x".repeat(1200));
        let event: lattis_sync_gateway::protocol::WireEvent = serde_json::from_str(&format!(
            r#"{{"type":"note:upserted","payload":{payload},"serverTime":{}}}"#,
            now_ms()
        ))
        .unwrap();
        hub.publish("alice", event).await.unwrap();
        tokio::time::sleep(Duration::from_millis(20)).await;
    }

    let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
    loop {
        let terminated = hub
            .metrics()
            .connections_terminated
            .with_label_values(&["stalled_consumer"])
            .get();
        if terminated >= 1 && hub.stats().total_connections == 0 {
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "stalled consumer was not terminated: stats={:?} terminated={terminated}",
            hub.stats()
        );
        tokio::time::sleep(Duration::from_millis(10)).await;
    }

    session.abort();
}

#[tokio::test]
async fn draining_consumer_is_never_terminated() {
    // Control case: a writer that completes writes drains the accounting, so even many
    // events beyond the budget in aggregate never trigger termination.
    struct DrainingWriter;

    impl TransportWriter for DrainingWriter {
        fn send_text(&mut self, _text: &str) -> impl std::future::Future<Output = Result<(), TransportWriteError>> + Send {
            async move { Ok(()) }
        }

        fn send_ping(&mut self) -> impl std::future::Future<Output = Result<(), TransportWriteError>> + Send {
            async move { Ok(()) }
        }

        fn close_graceful(&mut self, _code: u16, _reason: &str) -> impl std::future::Future<Output = ()> + Send {
            async move {}
        }

        fn terminate(&mut self) -> impl std::future::Future<Output = ()> + Send {
            async move {}
        }
    }

    let config = HubConfig {
        max_buffered_bytes: 2048,
        ..HubConfig::default()
    };
    let hub = Hub::new(
        config,
        Arc::new(StaticVerifier),
        None,
        Metrics::new(),
        "draining-test".to_string(),
    );

    let (tx, rx) = tokio::sync::mpsc::channel(16);
    let session_hub = hub.clone();
    let session_permit = hub.try_reserve_pending().expect("pending slot");
    let session = tokio::spawn(async move {
        run_session(session_hub, ChannelReader { rx }, DrainingWriter, session_permit).await;
    });

    tx.send(InboundFrame::Text(
        json!({ "type": "auth", "token": "alice", "deviceId": "dev-fast" }).to_string(),
    ))
    .await
    .unwrap();

    let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
    while hub.stats().total_connections != 1 {
        assert!(tokio::time::Instant::now() < deadline, "device never joined the room");
        tokio::time::sleep(Duration::from_millis(10)).await;
    }

    for version in 1..=6 {
        let payload = format!(r#"{{"id":"n{version}","content":"{}"}}"#, "x".repeat(1200));
        let event: lattis_sync_gateway::protocol::WireEvent = serde_json::from_str(&format!(
            r#"{{"type":"note:upserted","payload":{payload},"serverTime":{}}}"#,
            now_ms()
        ))
        .unwrap();
        hub.publish("alice", event).await.unwrap();
        // Yield so the writer task actually drains between events; otherwise this test
        // measures a zero-time burst rather than a draining consumer.
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    tokio::time::sleep(Duration::from_millis(200)).await;

    assert_eq!(hub.stats().total_connections, 1, "a draining consumer must stay connected");
    assert_eq!(
        hub.metrics()
            .connections_terminated
            .with_label_values(&["stalled_consumer"])
            .get(),
        0
    );
    session.abort();
}
