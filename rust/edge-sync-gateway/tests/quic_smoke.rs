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

struct StaticVerifier;

#[async_trait]
impl IdTokenVerifier for StaticVerifier {
    async fn verify(&self, token: &str) -> Result<VerifiedIdentity, VerifyError> {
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

#[tokio::test]
async fn quic_session_auth_fanout_and_closing_frame() {
    let _ = rustls::crypto::ring::default_provider().install_default();

    // Real certificate files so the client can pin the exact self-signed cert as a root.
    let rcgen::CertifiedKey { cert, signing_key } =
        rcgen::generate_simple_self_signed(vec!["localhost".to_string()]).unwrap();
    let dir = std::env::temp_dir().join(format!("lattis-quic-test-{}", now_ms()));
    std::fs::create_dir_all(&dir).unwrap();
    let cert_path = dir.join("cert.pem");
    let key_path = dir.join("key.pem");
    std::fs::write(&cert_path, cert.pem()).unwrap();
    std::fs::write(&key_path, signing_key.serialize_pem()).unwrap();

    let port = free_udp_port();
    let listen: SocketAddr = format!("127.0.0.1:{port}").parse().unwrap();
    let hub = Hub::new(
        HubConfig::default(),
        Arc::new(StaticVerifier),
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
