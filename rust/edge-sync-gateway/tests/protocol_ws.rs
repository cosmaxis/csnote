//! `/ws/sync` protocol conformance tests, mirroring the expectations of
//! `server.test.ts` against the TypeScript hub: auth close codes, frame handling,
//! per-account caps, heartbeat, session expiry, and presence fan-out.

mod common;

use std::time::Duration;

use common::*;
use futures_util::SinkExt;
use lattis_sync_gateway::config::HubConfig;
use serde_json::json;
use tokio_tungstenite::tungstenite::Message;

fn config_with(f: impl FnOnce(&mut HubConfig)) -> HubConfig {
    let mut config = HubConfig::default();
    f(&mut config);
    config
}

#[tokio::test]
async fn auth_success_returns_sync_ready() {
    let (server, _verifier) = TestServer::spawn_default(None).await;
    let (_ws, ready) = connect_authed(&server, "alice", Some("dev-alice-1")).await;
    assert_eq!(ready["uid"], "alice");
    assert_eq!(ready["deviceId"], "dev-alice-1");
    assert_eq!(ready["connectedDevices"], 1);
    assert!(ready["serverTime"].as_u64().unwrap() > 0);
}

#[tokio::test]
async fn device_id_generated_when_missing_or_blank() {
    let (server, _verifier) = TestServer::spawn_default(None).await;
    let (_ws, ready) = connect_authed(&server, "alice", None).await;
    let device_id = ready["deviceId"].as_str().unwrap();
    assert!(device_id.starts_with("dev_"), "generated id: {device_id}");
    assert_eq!(device_id.len(), 12);

    let (_ws2, ready2) = connect_authed(&server, "alice", Some("   ")).await;
    assert!(ready2["deviceId"].as_str().unwrap().starts_with("dev_"));
}

#[tokio::test]
async fn device_id_trimmed_and_truncated_to_64() {
    let (server, _verifier) = TestServer::spawn_default(None).await;
    let long_id = format!("  {}  ", "x".repeat(100));
    let (_ws, ready) = connect_authed(&server, "alice", Some(&long_id)).await;
    let device_id = ready["deviceId"].as_str().unwrap();
    assert_eq!(device_id.len(), 64);
    assert!(device_id.chars().all(|c| c == 'x'));
}

#[tokio::test]
async fn missing_token_closes_4002() {
    let (server, _verifier) = TestServer::spawn_default(None).await;

    // No token field at all.
    let mut ws = ws_connect(&server.ws_url).await;
    send_json(&mut ws, json!({ "type": "auth" })).await;
    let (code, reason) = expect_close(&mut ws, Duration::from_secs(2)).await;
    assert_eq!(code, 4002);
    assert_eq!(reason, "Missing auth token");

    // Blank token.
    let mut ws = ws_connect(&server.ws_url).await;
    send_json(&mut ws, json!({ "type": "auth", "token": "   " })).await;
    let (code, _reason) = expect_close(&mut ws, Duration::from_secs(2)).await;
    assert_eq!(code, 4002);
}

#[tokio::test]
async fn invalid_token_closes_4003() {
    let (server, _verifier) = TestServer::spawn_default(None).await;
    let mut ws = ws_connect(&server.ws_url).await;
    send_json(&mut ws, json!({ "type": "auth", "token": "bad-token" })).await;
    let (code, reason) = expect_close(&mut ws, Duration::from_secs(2)).await;
    assert_eq!(code, 4003);
    assert_eq!(reason, "Invalid authentication token");
}

#[tokio::test]
async fn malformed_json_preauth_closes_4003() {
    let (server, _verifier) = TestServer::spawn_default(None).await;
    let mut ws = ws_connect(&server.ws_url).await;
    send_text(&mut ws, "this is not json{").await;
    let (code, _reason) = expect_close(&mut ws, Duration::from_secs(2)).await;
    assert_eq!(code, 4003, "mirrors the TypeScript hub: garbage pre-auth is an invalid-token close");
}

#[tokio::test]
async fn malformed_json_postauth_is_ignored() {
    let (server, _verifier) = TestServer::spawn_default(None).await;
    let (mut ws, _ready) = connect_authed(&server, "alice", Some("dev-a")).await;
    send_text(&mut ws, "garbage post auth{{{").await;
    send_json(&mut ws, json!({ "type": "ping" })).await;
    let pong = recv_json(&mut ws, Duration::from_secs(2)).await.expect("pong after garbage frame");
    assert_eq!(pong["type"], "pong");
}

#[tokio::test]
async fn non_object_frames_are_ignored() {
    let (server, _verifier) = TestServer::spawn_default(None).await;
    let mut ws = ws_connect(&server.ws_url).await;
    send_text(&mut ws, "[1,2,3]").await;
    send_text(&mut ws, "\"a bare string\"").await;
    send_text(&mut ws, "42").await;
    // Still pre-auth and fully functional: a ping is answered.
    send_json(&mut ws, json!({ "type": "ping" })).await;
    let pong = recv_json(&mut ws, Duration::from_secs(2)).await.expect("pong after non-object frames");
    assert_eq!(pong["type"], "pong");
}

#[tokio::test]
async fn auth_timeout_closes_4001() {
    let verifier = std::sync::Arc::new(FakeVerifier::default());
    let server = TestServer::spawn(
        config_with(|c| c.auth_timeout = Duration::from_millis(200)),
        verifier,
        None,
        None,
        "test-instance",
    )
    .await;
    let mut ws = ws_connect(&server.ws_url).await;
    let (code, reason) = expect_close(&mut ws, Duration::from_secs(2)).await;
    assert_eq!(code, 4001);
    assert_eq!(reason, "Authentication timeout");
}

#[tokio::test]
async fn already_expired_token_closes_4004() {
    let (server, _verifier) = TestServer::spawn_default(None).await;
    let mut ws = ws_connect(&server.ws_url).await;
    auth(&mut ws, "alice:-1", None).await;
    let (code, reason) = expect_close(&mut ws, Duration::from_secs(2)).await;
    assert_eq!(code, 4004);
    assert_eq!(reason, "Session expired");
}

#[tokio::test]
async fn session_expires_when_token_expires() {
    let (server, _verifier) = TestServer::spawn_default(None).await;
    let mut ws = ws_connect(&server.ws_url).await;
    auth(&mut ws, "alice:1", Some("dev-a")).await;
    let ready = recv_json(&mut ws, Duration::from_secs(2)).await.expect("sync:ready before expiry");
    assert_eq!(ready["type"], "sync:ready");
    let (code, reason) = expect_close(&mut ws, Duration::from_secs(3)).await;
    assert_eq!(code, 4004, "connection must not outlive the authorizing token");
    assert_eq!(reason, "Session expired");
}

#[tokio::test]
async fn per_user_connection_cap_closes_4008() {
    let verifier = std::sync::Arc::new(FakeVerifier::default());
    let server = TestServer::spawn(
        config_with(|c| c.max_connections_per_user = 2),
        verifier,
        None,
        None,
        "test-instance",
    )
    .await;
    let (_ws1, _r1) = connect_authed(&server, "alice", Some("dev-1")).await;
    let (_ws2, _r2) = connect_authed(&server, "alice", Some("dev-2")).await;

    let mut ws3 = ws_connect(&server.ws_url).await;
    auth(&mut ws3, "alice", Some("dev-3")).await;
    let (code, reason) = expect_close(&mut ws3, Duration::from_secs(2)).await;
    assert_eq!(code, 4008);
    assert_eq!(reason, "Too many connections");

    // A different account is unaffected by alice's cap.
    let (_ws_bob, ready) = connect_authed(&server, "bob", Some("dev-bob")).await;
    assert_eq!(ready["uid"], "bob");
}

#[tokio::test]
async fn pending_cap_refuses_upgrade_with_503() {
    let verifier = std::sync::Arc::new(FakeVerifier::default());
    let server = TestServer::spawn(
        config_with(|c| {
            c.max_pending_connections = 3;
            c.auth_timeout = Duration::from_secs(30); // keep the pending sockets alive
        }),
        verifier,
        None,
        None,
        "test-instance",
    )
    .await;

    let mut pending_sockets = Vec::new();
    for _ in 0..3 {
        pending_sockets.push(ws_connect(&server.ws_url).await);
    }
    let hub = server.hub.clone();
    assert!(
        eventually(move || hub.pending_count() >= 3, Duration::from_secs(2)).await,
        "pending connections should be counted"
    );

    let result = tokio_tungstenite::connect_async(&server.ws_url).await;
    match result {
        Err(tokio_tungstenite::tungstenite::Error::Http(response)) => {
            assert_eq!(response.status().as_u16(), 503);
        }
        other => panic!("expected HTTP 503 upgrade refusal, got {:?}", other.map(|_| "upgraded")),
    }
    drop(pending_sockets);
}

/// Deterministic regression test for the atomic reservation primitive: hundreds of
/// racing reservations on a cap-8 hub must yield exactly 8 permits — never more — and
/// dropping them must release the slots. Unlike the loopback burst test below, this one
/// does not depend on network scheduling luck.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn pending_reservation_is_atomic_under_contention() {
    use lattis_sync_gateway::hub::Hub;
    use lattis_sync_gateway::metrics::Metrics;
    let mut config = HubConfig::default();
    config.max_pending_connections = 8;
    let hub = Hub::new(config, std::sync::Arc::new(FakeVerifier::default()), None, Metrics::new(), "test".to_string());

    let barrier = std::sync::Arc::new(tokio::sync::Barrier::new(200));
    let mut tasks = Vec::new();
    for _ in 0..200 {
        let hub = hub.clone();
        let barrier = barrier.clone();
        tasks.push(tokio::spawn(async move {
            barrier.wait().await;
            hub.try_reserve_pending()
        }));
    }
    let mut permits = Vec::new();
    for task in tasks {
        if let Some(permit) = task.await.unwrap() {
            permits.push(permit);
        }
    }
    assert_eq!(permits.len(), 8, "exactly the cap's worth of permits may be granted, got {}", permits.len());
    assert_eq!(hub.pending_count(), 8);
    drop(permits);
    assert_eq!(hub.pending_count(), 0, "dropped permits must release their slots");
}

/// Regression test for the non-atomic pending-cap check: a burst of concurrent upgrades
/// must never exceed `max_pending_connections`, no matter how the races interleave. The
/// clients never authenticate, so no slot is released mid-burst and the outcome is
/// deterministic: at most `cap` upgrades succeed, the rest are refused with HTTP 503.
/// Multi-threaded so the upgrade handlers really do race instead of interleaving
/// cooperatively on one worker.
///
/// Note: the original race window (upgrade accepted, slot claimed only when the session
/// task first polls) is microseconds wide and does not reproduce reliably over loopback;
/// this test guards the end-to-end contract, while `pending_reservation_is_atomic_under_contention`
/// covers the primitive deterministically.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn concurrent_upgrade_burst_never_exceeds_pending_cap() {
    const CAP: usize = 8;
    const BURST: usize = 40;
    let verifier = std::sync::Arc::new(FakeVerifier::default());
    let server = TestServer::spawn(
        config_with(|c| {
            c.max_pending_connections = CAP;
            c.auth_timeout = Duration::from_secs(30); // nobody authenticates; slots stay held
        }),
        verifier,
        None,
        None,
        "test-instance",
    )
    .await;

    // Sample the pending count for the whole duration of the burst: it must never
    // exceed the cap at any instant.
    let hub = server.hub.clone();
    let sampler = tokio::spawn(async move {
        let mut violations = 0usize;
        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        while tokio::time::Instant::now() < deadline {
            if hub.pending_count() > CAP {
                violations += 1;
            }
            tokio::time::sleep(Duration::from_millis(1)).await;
        }
        violations
    });

    // A barrier lines up the whole burst so the upgrade handlers collide as tightly
    // as possible.
    let barrier = std::sync::Arc::new(tokio::sync::Barrier::new(BURST));
    let mut tasks = Vec::new();
    for _ in 0..BURST {
        let url = server.ws_url.clone();
        let barrier = barrier.clone();
        tasks.push(tokio::spawn(async move {
            barrier.wait().await;
            tokio_tungstenite::connect_async(&url).await
        }));
    }
    let mut upgraded = Vec::new();
    let mut refused = 0usize;
    for task in tasks {
        match task.await.unwrap() {
            Ok((ws, _response)) => upgraded.push(ws),
            Err(tokio_tungstenite::tungstenite::Error::Http(response)) => {
                assert_eq!(response.status().as_u16(), 503, "refusals must be 503");
                refused += 1;
            }
            Err(other) => panic!("unexpected upgrade failure: {other}"),
        }
    }

    assert!(
        upgraded.len() <= CAP,
        "{} upgrades succeeded with a pending cap of {CAP}: the reservation is not atomic",
        upgraded.len()
    );
    assert!(
        upgraded.len() + refused == BURST,
        "every burst connection either upgrades or is refused"
    );
    assert!(
        refused >= BURST - CAP,
        "with slots never released, at least {} connections must be refused (got {refused})",
        BURST - CAP
    );
    let violations = sampler.await.unwrap();
    assert_eq!(violations, 0, "pending count exceeded the cap during the burst");
    drop(upgraded);
}

// Oversized input is rejected at the transport layer before the message is ever
// assembled, mirroring the TypeScript hub (`maxPayload` + `ws.terminate()`): no close
// frame, the connection simply dies. This is what bounds memory usage — a post-assembly
// size check would already have allocated the hostile payload.
#[tokio::test]
async fn oversized_frame_terminates_the_connection() {
    let (server, _verifier) = TestServer::spawn_default(None).await;
    let (mut ws, _ready) = connect_authed(&server, "alice", Some("dev-a")).await;
    let oversized = "x".repeat(20 * 1024); // the cap is 16 KiB
    send_text(&mut ws, &oversized).await;
    let (code, _reason) = expect_close(&mut ws, Duration::from_secs(2)).await;
    assert_eq!(code, 1006, "oversized input must end the connection without a close frame");

    // The gateway itself is unaffected: the next client connects and authenticates fine.
    let (mut ws2, _r) = connect_authed(&server, "alice", Some("dev-b")).await;
    send_json(&mut ws2, json!({ "type": "ping" })).await;
    let pong = recv_json(&mut ws2, Duration::from_secs(2)).await.expect("pong after oversize kill");
    assert_eq!(pong["type"], "pong");
}

#[tokio::test]
async fn oversized_frame_preauth_terminates_the_connection() {
    let (server, _verifier) = TestServer::spawn_default(None).await;
    let mut ws = ws_connect(&server.ws_url).await;
    let oversized = format!("{{\"type\":\"ping\",\"pad\":\"{}\"}}", "x".repeat(20 * 1024));
    send_text(&mut ws, &oversized).await;
    let (code, _reason) = expect_close(&mut ws, Duration::from_secs(2)).await;
    assert_eq!(code, 1006, "oversized input must end the connection without a close frame");
}

/// Binary frames bypass the protocol-level JSON handling entirely, so only the transport
/// cap can stop an oversized binary payload. This is the regression test for the review
/// finding that binary messages could allocate unboundedly.
#[tokio::test]
async fn oversized_binary_frame_terminates_the_connection() {
    let (server, _verifier) = TestServer::spawn_default(None).await;
    let (mut ws, _ready) = connect_authed(&server, "alice", Some("dev-a")).await;
    ws.send(tokio_tungstenite::tungstenite::Message::Binary(vec![0u8; 20 * 1024].into()))
        .await
        .expect("send oversized binary frame");
    let (code, _reason) = expect_close(&mut ws, Duration::from_secs(2)).await;
    assert_eq!(code, 1006, "oversized binary input must end the connection");

    // A small binary frame, by contrast, is simply ignored (protocol behavior) and the
    // connection survives.
    let (mut ws2, _r) = connect_authed(&server, "alice", Some("dev-b")).await;
    ws2.send(tokio_tungstenite::tungstenite::Message::Binary(vec![1u8; 128].into()))
        .await
        .expect("send small binary frame");
    send_json(&mut ws2, json!({ "type": "ping" })).await;
    let pong = recv_json(&mut ws2, Duration::from_secs(2)).await.expect("pong after small binary");
    assert_eq!(pong["type"], "pong");
}

/// A message exactly at the 16 KiB cap must pass: the limit is exclusive, so legitimate
/// maximum-size traffic is never killed.
#[tokio::test]
async fn message_at_exact_size_cap_is_accepted() {
    let (server, _verifier) = TestServer::spawn_default(None).await;
    let (mut ws, _ready) = connect_authed(&server, "alice", Some("dev-a")).await;
    let prefix = "{\"type\":\"ping\",\"pad\":\"";
    let suffix = "\"}";
    let padding = 16 * 1024 - prefix.len() - suffix.len();
    let exact = format!("{prefix}{}{suffix}", "x".repeat(padding));
    assert_eq!(exact.len(), 16 * 1024);
    send_text(&mut ws, &exact).await;
    let pong = recv_json(&mut ws, Duration::from_secs(2)).await.expect("pong for cap-sized ping");
    assert_eq!(pong["type"], "pong");

    // One byte beyond the cap dies.
    let oversized = format!("{prefix}{}{suffix}", "x".repeat(padding + 1));
    send_text(&mut ws, &oversized).await;
    let (code, _reason) = expect_close(&mut ws, Duration::from_secs(2)).await;
    assert_eq!(code, 1006);
}

#[tokio::test]
async fn ping_pong_before_and_after_auth() {
    let (server, _verifier) = TestServer::spawn_default(None).await;
    let mut ws = ws_connect(&server.ws_url).await;
    send_json(&mut ws, json!({ "type": "ping" })).await;
    let pong = recv_json(&mut ws, Duration::from_secs(2)).await.expect("pre-auth pong");
    assert_eq!(pong["type"], "pong");
    assert!(pong["serverTime"].as_u64().unwrap() > 0);

    auth(&mut ws, "alice", Some("dev-a")).await;
    let ready = recv_json(&mut ws, Duration::from_secs(2)).await.expect("sync:ready");
    assert_eq!(ready["type"], "sync:ready");

    send_json(&mut ws, json!({ "type": "ping" })).await;
    let pong = recv_json(&mut ws, Duration::from_secs(2)).await.expect("post-auth pong");
    assert_eq!(pong["type"], "pong");
}

#[tokio::test]
async fn binary_frames_are_ignored() {
    let (server, _verifier) = TestServer::spawn_default(None).await;
    let mut ws = ws_connect(&server.ws_url).await;
    ws.send(Message::Binary(vec![0xff, 0x00, 0x41].into())).await.unwrap();
    send_json(&mut ws, json!({ "type": "ping" })).await;
    let pong = recv_json(&mut ws, Duration::from_secs(2)).await.expect("pong after binary frame");
    assert_eq!(pong["type"], "pong");
}

#[tokio::test]
async fn racing_auth_frames_verify_exactly_once() {
    let (server, verifier) = TestServer::spawn_default(None).await;
    let mut ws = ws_connect(&server.ws_url).await;
    auth(&mut ws, "alice", Some("dev-a")).await;
    auth(&mut ws, "alice", Some("dev-b")).await;
    let ready = recv_json(&mut ws, Duration::from_secs(2)).await.expect("sync:ready");
    assert_eq!(ready["type"], "sync:ready");
    assert_eq!(
        verifier.call_count(),
        1,
        "a second auth frame racing the first must not trigger another verification"
    );

    // And post-auth frames are inert too.
    auth(&mut ws, "alice", Some("dev-c")).await;
    send_json(&mut ws, json!({ "type": "ping" })).await;
    let pong = recv_json(&mut ws, Duration::from_secs(2)).await.expect("pong");
    assert_eq!(pong["type"], "pong");
    assert_eq!(verifier.call_count(), 1);
}

#[tokio::test]
async fn heartbeat_terminates_unresponsive_client() {
    let verifier = std::sync::Arc::new(FakeVerifier::default());
    let server = TestServer::spawn(
        config_with(|c| c.heartbeat_interval = Duration::from_millis(150)),
        verifier,
        None,
        None,
        "test-instance",
    )
    .await;
    let (mut ws, _ready) = connect_authed(&server, "alice", Some("dev-a")).await;

    // Stop reading entirely: protocol pings go unanswered, so the second sweep
    // must terminate the connection.
    tokio::time::sleep(Duration::from_millis(600)).await;
    let (code, _reason) = expect_close(&mut ws, Duration::from_secs(2)).await;
    // The server terminates without a close frame (mirrors ws.terminate()).
    assert!(code == 1006 || code == 1005, "expected abrupt teardown, got close {code}");
}

#[tokio::test]
async fn heartbeat_keeps_responsive_client_alive() {
    let verifier = std::sync::Arc::new(FakeVerifier::default());
    let server = TestServer::spawn(
        config_with(|c| c.heartbeat_interval = Duration::from_millis(120)),
        verifier,
        None,
        None,
        "test-instance",
    )
    .await;
    let (mut ws, _ready) = connect_authed(&server, "alice", Some("dev-a")).await;
    // Reading normally answers protocol pings automatically; the connection must
    // survive several sweeps.
    let frames = collect_texts(&mut ws, Duration::from_millis(500)).await;
    assert!(frames.is_empty(), "no unsolicited frames expected, got {frames:?}");
    send_json(&mut ws, json!({ "type": "ping" })).await;
    let pong = recv_json(&mut ws, Duration::from_secs(2)).await.expect("pong after sweeps");
    assert_eq!(pong["type"], "pong");
}

#[tokio::test]
async fn presence_fanout_on_join_and_leave() {
    let (server, _verifier) = TestServer::spawn_default(None).await;
    let (mut ws1, _r1) = connect_authed(&server, "alice", Some("dev-1")).await;

    let (ws2, ready2) = connect_authed(&server, "alice", Some("dev-2")).await;
    assert_eq!(ready2["connectedDevices"], 2);

    // The existing device is told about the new one; the newcomer gets nothing itself.
    let mut presence = None;
    for _ in 0..4 {
        if let Some(frame) = recv_json(&mut ws1, Duration::from_millis(500)).await {
            if frame["type"] == "presence:updated" {
                presence = Some(frame);
                break;
            }
        }
    }
    let presence = presence.expect("presence:updated on the existing device");
    assert_eq!(presence["payload"]["connectedDevices"], 2);
    assert_eq!(presence["originDeviceId"], "dev-2");
    assert!(presence["serverTime"].as_u64().unwrap() > 0);

    // Departure presence on the remaining device.
    drop(ws2);
    let mut departure = None;
    for _ in 0..6 {
        if let Some(frame) = recv_json(&mut ws1, Duration::from_millis(500)).await {
            if frame["type"] == "presence:updated" && frame["payload"]["connectedDevices"] == 1 {
                departure = Some(frame);
                break;
            }
        }
    }
    let departure = departure.expect("presence:updated after departure");
    assert_eq!(departure["originDeviceId"], "dev-2");
}

#[tokio::test]
async fn presence_never_leaks_across_accounts() {
    let (server, _verifier) = TestServer::spawn_default(None).await;
    let (mut bob_ws, _r) = connect_authed(&server, "bob", Some("dev-bob")).await;
    let (_alice_ws, _r2) = connect_authed(&server, "alice", Some("dev-alice")).await;
    let frames = collect_texts(&mut bob_ws, Duration::from_millis(400)).await;
    assert!(
        frames.iter().all(|f| f["type"] != "presence:updated"),
        "bob must never see alice's presence traffic: {frames:?}"
    );
}

#[tokio::test]
async fn graceful_shutdown_closes_1001() {
    let (server, _verifier) = TestServer::spawn_default(None).await;
    let (mut ws, _ready) = connect_authed(&server, "alice", Some("dev-a")).await;
    server.hub.shutdown();
    let (code, reason) = expect_close(&mut ws, Duration::from_secs(2)).await;
    assert_eq!(code, 1001);
    assert_eq!(reason, "Server shutting down");
}
