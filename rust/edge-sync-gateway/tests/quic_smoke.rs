//! QUIC transport smoke test (requires `--features quic`): the same session state
//! machine runs over QUIC streams — auth handshake, sync:ready, fan-out delivery, and
//! the terminal sync:closing control frame in place of WebSocket close codes.
#![cfg(feature = "quic")]

use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;
use lattis_sync_gateway::config::HubConfig;
use lattis_sync_gateway::firebase::{IdTokenVerifier, VerifiedIdentity, VerifyError};
use lattis_sync_gateway::hub::Hub;
use lattis_sync_gateway::metrics::Metrics;
use lattis_sync_gateway::protocol::now_ms;
use lattis_sync_gateway::quic::{QuicServerConfig, run_quic_endpoint};
use serde_json::{Value, json};

struct StaticVerifier {
    delay: Duration,
}

#[async_trait]
impl IdTokenVerifier for StaticVerifier {
    async fn verify(&self, token: &str) -> Result<VerifiedIdentity, VerifyError> {
        if self.delay > Duration::ZERO {
            tokio::time::sleep(self.delay).await;
        }
        if token.starts_with("bad") {
            return Err(VerifyError::Invalid("invalid token"));
        }
        Ok(VerifiedIdentity {
            uid: token.to_string(),
            exp: None,
        })
    }
}

async fn write_frame(send: &mut quinn::SendStream, value: &Value) {
    let bytes = value.to_string().into_bytes();
    send.write_all(&(bytes.len() as u32).to_be_bytes()).await.unwrap();
    send.write_all(&bytes).await.unwrap();
}

async fn read_frame(recv: &mut quinn::RecvStream) -> Option<Value> {
    let mut len_buf = [0u8; 4];
    recv.read_exact(&mut len_buf).await.ok()?;
    let len = u32::from_be_bytes(len_buf) as usize;
    let mut buf = vec![0u8; len];
    recv.read_exact(&mut buf).await.ok()?;
    serde_json::from_slice(&buf).ok()
}

/// Find a currently-free UDP port. Small race with other users of the machine, fine
/// for a loopback test.
fn free_udp_port() -> u16 {
    std::net::UdpSocket::bind("127.0.0.1:0")
        .unwrap()
        .local_addr()
        .unwrap()
        .port()
}

struct QuicTestSetup {
    connection: quinn::Connection,
    endpoint: quinn::Endpoint,
    server_task: tokio::task::JoinHandle<()>,
    hub: Hub,
}

async fn quic_test_setup(hub_config: HubConfig, verifier_delay: Duration) -> QuicTestSetup {
    let _ = rustls::crypto::ring::default_provider().install_default();

    // Real certificate files so the client can pin the exact self-signed cert as a root.
    // Unique directory per test: parallel tests sharing one would overwrite each other's
    // key material mid-handshake.
    static CERT_DIR_COUNTER: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
    let rcgen::CertifiedKey { cert, signing_key } =
        rcgen::generate_simple_self_signed(vec!["localhost".to_string()]).unwrap();
    let dir = std::env::temp_dir().join(format!(
        "lattis-quic-test-{}-{}",
        std::process::id(),
        CERT_DIR_COUNTER.fetch_add(1, std::sync::atomic::Ordering::SeqCst)
    ));
    std::fs::create_dir_all(&dir).unwrap();
    let cert_path = dir.join("cert.pem");
    let key_path = dir.join("key.pem");
    std::fs::write(&cert_path, cert.pem()).unwrap();
    std::fs::write(&key_path, signing_key.serialize_pem()).unwrap();

    let port = free_udp_port();
    let listen: SocketAddr = format!("127.0.0.1:{port}").parse().unwrap();
    let hub = Hub::new(
        hub_config,
        Arc::new(StaticVerifier { delay: verifier_delay }),
        None,
        Metrics::new(),
        "quic-test".to_string(),
    );
    let server_hub = hub.clone();
    let server_task = tokio::spawn(async move {
        run_quic_endpoint(
            server_hub,
            QuicServerConfig {
                listen,
                cert_pem_path: Some(cert_path.to_string_lossy().to_string()),
                key_pem_path: Some(key_path.to_string_lossy().to_string()),
            },
        )
        .await
        .ok();
    });

    // quinn client pinning the self-signed cert.
    let mut roots = rustls::RootCertStore::empty();
    roots.add(cert.der().clone()).unwrap();
    let client_crypto = rustls::ClientConfig::builder()
        .with_root_certificates(roots)
        .with_no_client_auth();
    let client_config =
        quinn::ClientConfig::new(Arc::new(quinn::crypto::rustls::QuicClientConfig::try_from(client_crypto).unwrap()));
    let mut endpoint = quinn::Endpoint::client("0.0.0.0:0".parse().unwrap()).unwrap();
    endpoint.set_default_client_config(client_config);

    // Give the listener a moment, then connect.
    tokio::time::sleep(Duration::from_millis(150)).await;
    let connection = endpoint
        .connect(listen, "localhost")
        .unwrap()
        .await
        .expect("quic handshake");

    QuicTestSetup {
        connection,
        endpoint,
        server_task,
        hub,
    }
}

#[tokio::test]
async fn quic_session_auth_fanout_and_closing_frame() {
    let QuicTestSetup {
        connection,
        endpoint,
        server_task,
        hub,
    } = quic_test_setup(HubConfig::default(), Duration::ZERO).await;

    // --- happy path: auth + sync:ready + fan-out delivery ---
    let (mut send, mut recv) = connection.open_bi().await.unwrap();
    write_frame(&mut send, &json!({ "type": "auth", "token": "alice", "deviceId": "dev-quic" })).await;
    let frame = tokio::time::timeout(Duration::from_secs(2), read_frame(&mut recv))
        .await
        .expect("sync:ready within timeout")
        .expect("frame present");
    assert_eq!(frame["type"], "sync:ready", "quic session must run the same auth handshake: {frame}");
    assert_eq!(frame["uid"], "alice");
    assert_eq!(frame["deviceId"], "dev-quic");

    // Fan-out delivery over QUIC, byte-compatible with the WebSocket path.
    let wait_join = tokio::time::Instant::now() + Duration::from_secs(2);
    while hub.stats().total_connections != 1 {
        assert!(tokio::time::Instant::now() < wait_join, "quic device never joined");
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    let event: lattis_sync_gateway::protocol::WireEvent = serde_json::from_str(&format!(
        r#"{{"type":"note:upserted","payload":{{"id":"qn1","content":"lattis-pq-v1:QUICSEALED"}},"serverTime":{}}}"#,
        now_ms()
    ))
    .unwrap();
    hub.publish("alice", event).await.unwrap();
    let frame = tokio::time::timeout(Duration::from_secs(2), read_frame(&mut recv))
        .await
        .expect("event within timeout")
        .expect("frame present");
    assert_eq!(frame["type"], "note:upserted");
    assert_eq!(frame["payload"]["content"], "lattis-pq-v1:QUICSEALED");

    // ping/pong app-level frames flow over QUIC too.
    write_frame(&mut send, &json!({ "type": "ping" })).await;
    let frame = tokio::time::timeout(Duration::from_secs(2), read_frame(&mut recv))
        .await
        .expect("pong within timeout")
        .expect("frame present");
    assert_eq!(frame["type"], "pong");

    // --- close semantics: rejected auth becomes a terminal sync:closing frame ---
    let (mut send2, mut recv2) = connection.open_bi().await.unwrap();
    write_frame(&mut send2, &json!({ "type": "auth", "token": "bad-token" })).await;
    let frame = tokio::time::timeout(Duration::from_secs(2), read_frame(&mut recv2))
        .await
        .expect("closing frame within timeout")
        .expect("frame present");
    assert_eq!(frame["type"], "sync:closing");
    assert_eq!(frame["code"], 4003);
    assert_eq!(frame["reason"], "Invalid authentication token");

    server_task.abort();
    endpoint.close(quinn::VarInt::from_u32(0), b"done");
}

/// Write a frame in small fragments with delays, so the server-side reader is repeatedly
/// parked mid-frame — and cancelled there whenever another `select!` branch wins.
async fn write_frame_fragmented(send: &mut quinn::SendStream, value: &Value, chunk: usize, pause: Duration) {
    let bytes = value.to_string().into_bytes();
    let mut wire = (bytes.len() as u32).to_be_bytes().to_vec();
    wire.extend_from_slice(&bytes);
    for piece in wire.chunks(chunk) {
        send.write_all(piece).await.unwrap();
        tokio::time::sleep(pause).await;
    }
}

/// Read frames until one of the wanted type arrives; unrelated frames in between
/// are skipped.
async fn read_frame_of_type(recv: &mut quinn::RecvStream, wanted: &str, timeout: Duration) -> Value {
    let deadline = tokio::time::Instant::now() + timeout;
    loop {
        let remaining = deadline
            .checked_duration_since(tokio::time::Instant::now())
            .unwrap_or(Duration::ZERO);
        let frame = tokio::time::timeout(remaining.max(Duration::from_millis(1)), read_frame(recv))
            .await
            .unwrap_or_else(|_| panic!("timed out waiting for a {wanted} frame"))
            .unwrap_or_else(|| panic!("stream ended before a {wanted} frame arrived"));
        if frame["type"] == wanted {
            return frame;
        }
    }
}

/// Regression test for the review finding that `next_inbound` was not cancellation-safe:
/// polled inside `tokio::select!`, a partially-consumed length prefix or payload was lost
/// whenever another branch won, permanently corrupting framing for the rest of the stream.
///
/// Deterministic cancellation mid-frame: the auth frame is written whole, then a large
/// ping frame trickles in byte-sized pieces. Token verification takes 100 ms, so the
/// `verify_rx` select branch is guaranteed to fire while the ping frame is only partly
/// consumed; heartbeat ticks add more cancellations through the rest of the trickle.
/// With the framing state living in the reader, assembly still completes; with the old
/// per-poll state the partial bytes would be lost and no correct frame could ever parse.
#[tokio::test]
async fn fragmented_frames_survive_select_cancellation() {
    let mut config = HubConfig::default();
    config.heartbeat_interval = Duration::from_millis(400);
    let QuicTestSetup {
        connection,
        endpoint,
        server_task,
        hub: _,
    } = quic_test_setup(config, Duration::from_millis(100)).await;

    let (mut send, mut recv) = connection.open_bi().await.unwrap();

    // Auth frame in one piece: verification starts immediately and finishes mid-trickle.
    write_frame(&mut send, &json!({ "type": "auth", "token": "carol", "deviceId": "dev-frag" })).await;

    // ~334 bytes of ping frame trickling at 3 bytes per 5 ms (done by ~560 ms): the
    // 100 ms verification completes around byte 60, deep inside the frame, and the
    // 400 ms heartbeat tick lands mid-frame as well. The completed ping then falls in
    // the same liveness window, so the connection is never at risk of a heartbeat kill.
    let padded_ping = json!({ "type": "ping", "pad": "x".repeat(300) });
    let trickle = tokio::spawn(async move {
        write_frame_fragmented(&mut send, &padded_ping, 3, Duration::from_millis(5)).await;
        send
    });

    let frame = read_frame_of_type(&mut recv, "sync:ready", Duration::from_secs(4)).await;
    assert_eq!(frame["uid"], "carol", "auth must complete: {frame}");

    // The fragmented ping, cancelled mid-frame at least once, must still assemble
    // byte-perfectly: the pong proves the parse.
    let frame = read_frame_of_type(&mut recv, "pong", Duration::from_secs(6)).await;
    assert_eq!(frame["type"], "pong", "fragmented ping must assemble intact: {frame}");

    let mut send = trickle.await.unwrap();
    // Framing is still aligned after everything above: one more round trip.
    write_frame(&mut send, &json!({ "type": "ping" })).await;
    let frame = read_frame_of_type(&mut recv, "pong", Duration::from_secs(4)).await;
    assert_eq!(frame["type"], "pong");

    server_task.abort();
    endpoint.close(quinn::VarInt::from_u32(0), b"done");
}
