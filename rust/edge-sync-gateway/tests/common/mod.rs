//! Shared test harness: in-process gateway instances, a controllable token verifier,
//! and WebSocket client helpers.
#![allow(dead_code)]

use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use futures_util::{SinkExt, StreamExt};
use serde_json::Value;
use tokio::net::TcpListener;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream, connect_async};

use lattis_sync_gateway::bus::SyncBus;
use lattis_sync_gateway::config::HubConfig;
use lattis_sync_gateway::firebase::{IdTokenVerifier, VerifiedIdentity, VerifyError};
use lattis_sync_gateway::hub::Hub;
use lattis_sync_gateway::metrics::Metrics;
use lattis_sync_gateway::protocol::now_ms;
use lattis_sync_gateway::server::{AppState, build_router};

/// Token grammar: `<uid>` never expires, `<uid>:<ttl-seconds>` expires accordingly,
/// anything starting with `bad` is rejected — mirroring the fake verifier in the
/// TypeScript hub tests, including its small verification delay.
pub struct FakeVerifier {
    pub calls: Arc<Mutex<Vec<String>>>,
    pub delay: Duration,
}

impl Default for FakeVerifier {
    fn default() -> Self {
        Self {
            calls: Arc::new(Mutex::new(Vec::new())),
            delay: Duration::from_millis(20),
        }
    }
}

impl FakeVerifier {
    pub fn call_count(&self) -> usize {
        self.calls.lock().unwrap().len()
    }
}

#[async_trait]
impl IdTokenVerifier for FakeVerifier {
    async fn verify(&self, token: &str) -> Result<VerifiedIdentity, VerifyError> {
        self.calls.lock().unwrap().push(token.to_string());
        tokio::time::sleep(self.delay).await;
        if token.starts_with("bad") {
            return Err(VerifyError::Invalid("invalid token"));
        }
        let (uid, ttl) = match token.split_once(':') {
            Some((uid, raw_ttl)) => (uid, raw_ttl.parse::<i64>().ok()),
            None => (token, None),
        };
        let exp = ttl.map(|seconds| ((now_ms() / 1000) as i64 + seconds) as u64);
        Ok(VerifiedIdentity {
            uid: uid.to_string(),
            exp,
        })
    }
}

pub struct TestServer {
    pub ws_url: String,
    pub http_url: String,
    pub hub: Hub,
    server_task: tokio::task::JoinHandle<()>,
}

impl TestServer {
    pub async fn spawn(
        hub_config: HubConfig,
        verifier: Arc<dyn IdTokenVerifier>,
        bus: Option<Arc<dyn SyncBus>>,
        ingest_secret: Option<&str>,
        instance_id: &str,
    ) -> Self {
        let hub = Hub::new(hub_config, verifier, bus, Metrics::new(), instance_id.to_string());
        hub.spawn_bus_relay();
        let state = AppState {
            hub: hub.clone(),
            ingest_secret: ingest_secret.map(|s| Arc::from(s.as_bytes())),
            max_ingest_body_bytes: 4 * 1024 * 1024,
        };
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind ephemeral port");
        let addr = listener.local_addr().unwrap();
        let server_task = tokio::spawn(async move {
            axum::serve(listener, build_router(state)).await.ok();
        });
        Self {
            ws_url: format!("ws://{addr}/ws/sync"),
            http_url: format!("http://{addr}"),
            hub,
            server_task,
        }
    }

    /// Convenience: default-ish config with short timeouts where tests need them.
    pub async fn spawn_default(ingest_secret: Option<&str>) -> (Self, Arc<FakeVerifier>) {
        let verifier = Arc::new(FakeVerifier::default());
        let server = Self::spawn(
            fast_config(),
            verifier.clone(),
            None,
            ingest_secret,
            "test-instance",
        )
        .await;
        (server, verifier)
    }
}

impl Drop for TestServer {
    fn drop(&mut self) {
        self.server_task.abort();
    }
}

/// Defaults identical to production except heartbeat/auth timeouts stay test-fast only
/// where a test overrides them explicitly.
pub fn fast_config() -> HubConfig {
    HubConfig::default()
}

pub type TestWs = WebSocketStream<MaybeTlsStream<tokio::net::TcpStream>>;

pub async fn ws_connect(url: &str) -> TestWs {
    let (ws, _response) = connect_async(url).await.expect("websocket upgrade");
    ws
}

pub async fn send_text(ws: &mut TestWs, text: &str) {
    ws.send(Message::Text(text.into())).await.expect("send text frame");
}

pub async fn send_json(ws: &mut TestWs, value: Value) {
    send_text(ws, &value.to_string()).await;
}

pub async fn auth(ws: &mut TestWs, token: &str, device_id: Option<&str>) {
    let mut frame = serde_json::json!({ "type": "auth", "token": token });
    if let Some(device_id) = device_id {
        frame["deviceId"] = Value::String(device_id.to_string());
    }
    send_json(ws, frame).await;
}

/// Read frames until a text frame arrives or the timeout elapses. Ping/pong is handled
/// inside tungstenite; close frames end the stream.
pub async fn recv_json(ws: &mut TestWs, timeout: Duration) -> Option<Value> {
    let deadline = tokio::time::Instant::now() + timeout;
    loop {
        let remaining = deadline.checked_duration_since(tokio::time::Instant::now())?;
        match tokio::time::timeout(remaining, ws.next()).await {
            Err(_) => return None,
            Ok(None) => return None,
            Ok(Some(Err(_))) => return None,
            Ok(Some(Ok(Message::Text(text)))) => {
                return serde_json::from_str(&text).ok();
            }
            Ok(Some(Ok(_))) => continue,
        }
    }
}

/// Collect every text frame for the given duration; used to prove nothing arrives.
pub async fn collect_texts(ws: &mut TestWs, duration: Duration) -> Vec<Value> {
    let mut collected = Vec::new();
    let deadline = tokio::time::Instant::now() + duration;
    loop {
        let Some(remaining) = deadline.checked_duration_since(tokio::time::Instant::now()) else {
            break;
        };
        match tokio::time::timeout(remaining, ws.next()).await {
            Err(_) => break,
            Ok(None) => break,
            Ok(Some(Err(_))) => break,
            Ok(Some(Ok(Message::Text(text)))) => {
                if let Ok(value) = serde_json::from_str::<Value>(&text) {
                    collected.push(value);
                }
            }
            Ok(Some(Ok(_))) => continue,
        }
    }
    collected
}

/// Wait for the connection to close and return (code, reason). Text frames in flight
/// are skipped; a bare end-of-stream yields (1006, "").
pub async fn expect_close(ws: &mut TestWs, timeout: Duration) -> (u16, String) {
    let deadline = tokio::time::Instant::now() + timeout;
    loop {
        let remaining = deadline
            .checked_duration_since(tokio::time::Instant::now())
            .unwrap_or(Duration::ZERO);
        match tokio::time::timeout(remaining.max(Duration::from_millis(1)), ws.next()).await {
            Err(_) => panic!("timed out waiting for the connection to close"),
            Ok(None) => return (1006, String::new()),
            Ok(Some(Err(_))) => return (1006, String::new()),
            Ok(Some(Ok(Message::Close(Some(frame))))) => {
                return (u16::from(frame.code), frame.reason.to_string());
            }
            Ok(Some(Ok(Message::Close(None)))) => return (1005, String::new()),
            Ok(Some(Ok(_))) => continue,
        }
    }
}

/// Authenticate and consume the sync:ready frame, returning it.
pub async fn connect_authed(server: &TestServer, token: &str, device_id: Option<&str>) -> (TestWs, Value) {
    let mut ws = ws_connect(&server.ws_url).await;
    auth(&mut ws, token, device_id).await;
    let ready = recv_json(&mut ws, Duration::from_secs(2))
        .await
        .expect("sync:ready frame");
    assert_eq!(ready["type"], "sync:ready", "expected sync:ready, got {ready}");
    (ws, ready)
}

pub async fn post_ingest(
    server: &TestServer,
    secret: Option<&str>,
    body: Value,
) -> reqwest::Response {
    let client = reqwest::Client::new();
    let mut request = client.post(format!("{}/internal/broadcast", server.http_url));
    if let Some(secret) = secret {
        request = request.bearer_auth(secret);
    }
    request.json(&body).send().await.expect("ingest request")
}

pub fn upsert_event(payload: &str, origin_device_id: Option<&str>) -> Value {
    let mut event = serde_json::json!({
        "type": "note:upserted",
        "payload": serde_json::from_str::<Value>(payload).unwrap(),
        "serverTime": now_ms(),
    });
    if let Some(origin) = origin_device_id {
        event["originDeviceId"] = Value::String(origin.to_string());
    }
    event
}

/// Poll until the condition holds or the deadline passes; for state that converges
/// asynchronously (pending counts, room membership).
pub async fn eventually(mut condition: impl FnMut() -> bool, timeout: Duration) -> bool {
    let deadline = tokio::time::Instant::now() + timeout;
    while tokio::time::Instant::now() < deadline {
        if condition() {
            return true;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    condition()
}
