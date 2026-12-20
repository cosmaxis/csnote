//! Payload opacity: sealed notes are `lattis-pq-v1:` envelopes and nothing in the
//! gateway may inspect or log their contents. This suite captures every tracing line
//! the process emits while traffic flows and asserts the envelope bytes never appear.

mod common;

use std::io::Write;
use std::sync::{Arc, Mutex, Once};
use std::time::Duration;

use common::*;
use lattis_sync_gateway::protocol::now_ms;
use serde_json::json;
use tracing_subscriber::fmt::MakeWriter;

static INIT: Once = Once::new();
static BUFFER: Mutex<Option<Arc<Mutex<Vec<u8>>>>> = Mutex::new(None);

struct SharedWriter(Arc<Mutex<Vec<u8>>>);

impl Write for SharedWriter {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        self.0.lock().unwrap().extend_from_slice(buf);
        Ok(buf.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

struct MakeSharedWriter(Arc<Mutex<Vec<u8>>>);

impl<'a> MakeWriter<'a> for MakeSharedWriter {
    type Writer = SharedWriter;

    fn make_writer(&'a self) -> Self::Writer {
        SharedWriter(self.0.clone())
    }
}

fn install_log_capture() -> Arc<Mutex<Vec<u8>>> {
    let buffer = Arc::new(Mutex::new(Vec::new()));
    INIT.call_once(|| {
        tracing_subscriber::fmt()
            .with_max_level(tracing::Level::DEBUG)
            .with_writer(MakeSharedWriter(buffer.clone()))
            .with_ansi(false)
            .init();
        *BUFFER.lock().unwrap() = Some(buffer.clone());
    });
    // Once the global subscriber is installed every test in this process shares it.
    BUFFER
        .lock()
        .unwrap()
        .clone()
        .unwrap_or_else(|| buffer.clone())
}

const SECRET: &str = "opacity-ingest-secret";

#[tokio::test]
async fn sealed_envelope_bytes_never_appear_in_logs() {
    let captured = install_log_capture();
    let marker = format!("lattis-pq-v1:OPACITY-MARKER-{}-SEALED", now_ms());

    let (server, _v) = TestServer::spawn_default(Some(SECRET)).await;
    let (mut ws, _ready) = connect_authed(&server, "alice", Some("dev-opacity")).await;

    // Drive a cross-replica delivery too, so every relay stage runs while capture is on.
    let bus = std::sync::Arc::new(lattis_sync_gateway::bus::InMemoryBus::new());
    let verifier_b = std::sync::Arc::new(FakeVerifier::default());
    let server_b = TestServer::spawn(
        lattis_sync_gateway::config::HubConfig::default(),
        verifier_b,
        Some(bus),
        Some(SECRET),
        "instance-opacity-b",
    )
    .await;
    let (mut ws_b, _rb) = connect_authed(&server_b, "alice", Some("dev-opacity-b")).await;

    let payload = format!(r#"{{"id":"n-sealed","content":"{marker}","version":2}}"#);
    let response = post_ingest(
        &server,
        Some(SECRET),
        json!({
            "uid": "alice",
            "event": upsert_event(&payload, Some("writer-device")),
        }),
    )
    .await;
    assert_eq!(response.status(), 200);

    // The payload itself is delivered end to end (opacity is about logs, not delivery).
    let event = recv_json(&mut ws, Duration::from_secs(2)).await.expect("event delivered");
    assert_eq!(event["payload"]["content"], marker);

    // Give the relay + writers a moment so any accidental logging would have happened.
    let _ = collect_texts(&mut ws_b, Duration::from_millis(400)).await;
    tokio::time::sleep(Duration::from_millis(100)).await;

    // Force a few log-worthy events: auth rejection, oversized frame close.
    let mut bad_ws = ws_connect(&server.ws_url).await;
    send_json(&mut bad_ws, json!({ "type": "auth", "token": "bad-token" })).await;
    let _ = expect_close(&mut bad_ws, Duration::from_secs(2)).await;

    let logs = captured.lock().unwrap().clone();
    let logs = String::from_utf8_lossy(&logs);
    assert!(
        !logs.contains(&marker),
        "sealed envelope content leaked into the logs:\n{logs}"
    );
    assert!(
        !logs.contains("n-sealed"),
        "even the sealed note id must not appear in the logs:\n{logs}"
    );

    // Sanity: the capture is actually wired up, otherwise the test proves nothing.
    assert!(
        logs.contains("rejected sync authentication token"),
        "log capture should contain hub log lines; capture is broken if missing. got:\n{logs}"
    );
}
