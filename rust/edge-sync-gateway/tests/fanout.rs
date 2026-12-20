//! Ingest endpoint and fan-out tests: delivery to account devices, origin skipping,
//! cross-account isolation, cross-replica relay over the bus, and byte-exact opaque
//! payload passthrough.

mod common;

use std::sync::Arc;
use std::time::Duration;

use common::*;
use lattis_sync_gateway::bus::InMemoryBus;
use lattis_sync_gateway::config::HubConfig;
use lattis_sync_gateway::protocol::now_ms;
use serde_json::json;

const SECRET: &str = "test-ingest-secret";

async fn spawn_with_ingest() -> (TestServer, Arc<FakeVerifier>) {
    TestServer::spawn_default(Some(SECRET)).await
}

#[tokio::test]
async fn ingest_requires_bearer_secret() {
    let (server, _v) = spawn_with_ingest().await;
    let body = json!({
        "uid": "alice",
        "event": upsert_event(r#"{"id":"n1"}"#, None),
    });

    let response = post_ingest(&server, None, body.clone()).await;
    assert_eq!(response.status(), 401);

    let response = post_ingest(&server, Some("wrong-secret"), body.clone()).await;
    assert_eq!(response.status(), 401);

    let response = post_ingest(&server, Some(SECRET), body).await;
    assert_eq!(response.status(), 200);
}

#[tokio::test]
async fn ingest_disabled_without_configured_secret() {
    let (server, _v) = TestServer::spawn_default(None).await;
    let response = post_ingest(
        &server,
        Some(SECRET),
        json!({ "uid": "alice", "event": upsert_event(r#"{"id":"n1"}"#, None) }),
    )
    .await;
    assert_eq!(response.status(), 403, "ingest answers 403 for everyone when disabled");
}

#[tokio::test]
async fn ingest_validation_rejects_bad_requests() {
    let (server, _v) = spawn_with_ingest().await;
    let client = reqwest::Client::new();
    let url = format!("{}/internal/broadcast", server.http_url);

    // Malformed JSON body.
    let response = client
        .post(&url)
        .bearer_auth(SECRET)
        .header("content-type", "application/json")
        .body("{not json")
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 400);

    // presence:updated is generated locally; it is not relayable.
    let response = post_ingest(
        &server,
        Some(SECRET),
        json!({
            "uid": "alice",
            "event": { "type": "presence:updated", "payload": {"connectedDevices": 1}, "serverTime": now_ms() },
        }),
    )
    .await;
    assert_eq!(response.status(), 400, "presence events must be rejected at ingest");

    // Unknown event type.
    let response = post_ingest(
        &server,
        Some(SECRET),
        json!({
            "uid": "alice",
            "event": { "type": "note:exploded", "payload": {}, "serverTime": now_ms() },
        }),
    )
    .await;
    assert_eq!(response.status(), 400);

    // Missing uid.
    let response = post_ingest(
        &server,
        Some(SECRET),
        json!({ "event": upsert_event(r#"{"id":"n1"}"#, None) }),
    )
    .await;
    assert_eq!(response.status(), 400);

    // Oversized originDeviceId.
    let response = post_ingest(
        &server,
        Some(SECRET),
        json!({
            "uid": "alice",
            "event": upsert_event(r#"{"id":"n1"}"#, Some(&"d".repeat(200))),
        }),
    )
    .await;
    assert_eq!(response.status(), 400);
}

#[tokio::test]
async fn fanout_delivers_to_all_devices_of_the_account() {
    let (server, _v) = spawn_with_ingest().await;
    let (mut ws1, _r1) = connect_authed(&server, "alice", Some("dev-1")).await;
    let (mut ws2, _r2) = connect_authed(&server, "alice", Some("dev-2")).await;
    let (mut bob_ws, _r3) = connect_authed(&server, "bob", Some("dev-bob")).await;

    // Drain the join presence frame the first device received.
    let _ = collect_texts(&mut ws1, Duration::from_millis(150)).await;

    let response = post_ingest(
        &server,
        Some(SECRET),
        json!({
            "uid": "alice",
            "event": upsert_event(r#"{"id":"n1","version":3}"#, None),
        }),
    )
    .await;
    assert_eq!(response.status(), 200);
    let body: serde_json::Value = response.json().await.unwrap();
    assert_eq!(body["ok"], true);
    assert_eq!(body["delivered"], 2);

    for ws in [&mut ws1, &mut ws2] {
        let event = recv_json(ws, Duration::from_secs(2)).await.expect("note:upserted event");
        assert_eq!(event["type"], "note:upserted");
        assert_eq!(event["payload"]["id"], "n1");
        assert_eq!(event["payload"]["version"], 3);
        assert!(event["serverTime"].as_u64().unwrap() > 0);
    }

    // Cross-account isolation: bob receives nothing at all.
    let bob_frames = collect_texts(&mut bob_ws, Duration::from_millis(300)).await;
    assert!(bob_frames.is_empty(), "bob must not receive alice's events: {bob_frames:?}");
}

#[tokio::test]
async fn origin_device_is_skipped() {
    let (server, _v) = spawn_with_ingest().await;
    let (mut ws1, _r1) = connect_authed(&server, "alice", Some("dev-origin")).await;
    let (mut ws2, _r2) = connect_authed(&server, "alice", Some("dev-other")).await;
    let _ = collect_texts(&mut ws1, Duration::from_millis(150)).await;

    let response = post_ingest(
        &server,
        Some(SECRET),
        json!({
            "uid": "alice",
            "event": upsert_event(r#"{"id":"n1"}"#, Some("dev-origin")),
        }),
    )
    .await;
    assert_eq!(response.status(), 200);
    let body: serde_json::Value = response.json().await.unwrap();
    assert_eq!(body["delivered"], 1, "only the non-origin device counts");

    let event = recv_json(&mut ws2, Duration::from_secs(2)).await.expect("event on the other device");
    assert_eq!(event["type"], "note:upserted");
    assert_eq!(event["originDeviceId"], "dev-origin");

    let origin_frames = collect_texts(&mut ws1, Duration::from_millis(300)).await;
    assert!(
        origin_frames.iter().all(|f| f["type"] != "note:upserted"),
        "the origin device must not receive its own write back: {origin_frames:?}"
    );
}

#[tokio::test]
async fn note_deleted_and_batch_anchored_relay() {
    let (server, _v) = spawn_with_ingest().await;
    let (mut ws, _r) = connect_authed(&server, "alice", Some("dev-1")).await;

    let response = post_ingest(
        &server,
        Some(SECRET),
        json!({
            "uid": "alice",
            "event": { "type": "note:deleted", "payload": {"id": "n9"}, "serverTime": now_ms() },
        }),
    )
    .await;
    assert_eq!(response.status(), 200);
    let event = recv_json(&mut ws, Duration::from_secs(2)).await.expect("note:deleted");
    assert_eq!(event["type"], "note:deleted");
    assert_eq!(event["payload"]["id"], "n9");

    let batch = json!({
        "id": "b1", "root": "0xabc", "txHash": "0xdef", "noteCount": 3,
        "periodStart": "2026-12-20T00:00:00.000Z", "periodEnd": "2026-12-20T01:00:00.000Z",
        "status": "confirmed", "createdAt": "2026-12-20T00:30:00.000Z",
    });
    let response = post_ingest(
        &server,
        Some(SECRET),
        json!({
            "uid": "alice",
            "event": { "type": "batch:anchored", "payload": batch, "serverTime": now_ms() },
        }),
    )
    .await;
    assert_eq!(response.status(), 200);
    let event = recv_json(&mut ws, Duration::from_secs(2)).await.expect("batch:anchored");
    assert_eq!(event["type"], "batch:anchored");
    assert_eq!(event["payload"]["root"], "0xabc");
}

#[tokio::test]
async fn server_time_defaults_when_omitted() {
    let (server, _v) = spawn_with_ingest().await;
    let (mut ws, _r) = connect_authed(&server, "alice", Some("dev-1")).await;
    let before = now_ms();
    let response = post_ingest(
        &server,
        Some(SECRET),
        json!({
            "uid": "alice",
            "event": { "type": "note:deleted", "payload": {"id": "n1"} },
        }),
    )
    .await;
    assert_eq!(response.status(), 200);
    let event = recv_json(&mut ws, Duration::from_secs(2)).await.expect("event");
    let server_time = event["serverTime"].as_u64().unwrap();
    assert!(
        server_time >= before && server_time <= now_ms(),
        "serverTime {server_time} should be filled in by the gateway around {before}"
    );
}

#[tokio::test]
async fn payload_bytes_pass_through_exactly() {
    let (server, _v) = spawn_with_ingest().await;
    let (mut ws, _r) = connect_authed(&server, "alice", Some("dev-1")).await;

    // Unusual whitespace and key ordering: any payload-aware transform would normalize it.
    let raw_payload = r#"{"sealed":true,  "content":"lattis-pq-v1:QUJD", "z":1,"a":[3, 2,1]}"#;
    let raw_body = format!(
        r#"{{"uid":"alice","event":{{"type":"note:upserted","payload":{raw_payload},"serverTime":{}}}}}"#,
        now_ms()
    );
    let client = reqwest::Client::new();
    let response = client
        .post(format!("{}/internal/broadcast", server.http_url))
        .bearer_auth(SECRET)
        .header("content-type", "application/json")
        .body(raw_body)
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 200);

    // Compare the payload substring byte-for-byte rather than as parsed JSON.
    let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
    let raw_frame = loop {
        use futures_util::StreamExt;
        use tokio_tungstenite::tungstenite::Message;
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        assert!(remaining > Duration::ZERO, "timed out waiting for the event");
        match tokio::time::timeout(remaining, ws.next()).await {
            Ok(Some(Ok(Message::Text(text)))) => {
                if text.contains("note:upserted") {
                    break text.to_string();
                }
            }
            Ok(Some(Ok(_))) => continue,
            other => panic!("stream ended before the event arrived: {other:?}"),
        }
    };
    let payload_start = raw_frame.find("\"payload\":").expect("payload key") + "\"payload\":".len();
    let payload_end = raw_frame.find(",\"serverTime\"").expect("serverTime key");
    assert_eq!(
        &raw_frame[payload_start..payload_end],
        raw_payload,
        "payload bytes must pass through byte-identically (opaque passthrough)"
    );
}

#[tokio::test]
async fn multi_replica_fanout_over_shared_bus() {
    let bus = Arc::new(InMemoryBus::new());
    let verifier_a = Arc::new(FakeVerifier::default());
    let verifier_b = Arc::new(FakeVerifier::default());
    let server_a = TestServer::spawn(
        HubConfig::default(),
        verifier_a,
        Some(bus.clone()),
        Some(SECRET),
        "instance-a",
    )
    .await;
    let server_b = TestServer::spawn(HubConfig::default(), verifier_b, Some(bus), Some(SECRET), "instance-b").await;

    // Alice's laptop is on replica A; her phone is on replica B.
    let (mut laptop, _r) = connect_authed(&server_a, "alice", Some("laptop")).await;
    let (mut phone, _r2) = connect_authed(&server_b, "alice", Some("phone")).await;

    // The API server ingests on replica B (e.g. the write landed in region B).
    let response = post_ingest(
        &server_b,
        Some(SECRET),
        json!({
            "uid": "alice",
            "event": upsert_event(r#"{"id":"n42","version":7}"#, Some("some-writer")),
        }),
    )
    .await;
    assert_eq!(response.status(), 200);

    // Local delivery on B.
    let event = recv_json(&mut phone, Duration::from_secs(2)).await.expect("local delivery on B");
    assert_eq!(event["type"], "note:upserted");
    assert_eq!(event["payload"]["id"], "n42");

    // Cross-replica delivery on A over the bus.
    let event = recv_json(&mut laptop, Duration::from_secs(2)).await.expect("relay delivery on A");
    assert_eq!(event["type"], "note:upserted");
    assert_eq!(event["payload"]["id"], "n42");
    assert_eq!(event["payload"]["version"], 7);

    // Exactly once: no echo loops back over the bus.
    let extra = collect_texts(&mut laptop, Duration::from_millis(300)).await;
    assert!(
        extra.iter().all(|f| f["type"] != "note:upserted"),
        "event must arrive exactly once, no bus echo: {extra:?}"
    );
    let extra = collect_texts(&mut phone, Duration::from_millis(300)).await;
    assert!(
        extra.iter().all(|f| f["type"] != "note:upserted"),
        "event must arrive exactly once on B too: {extra:?}"
    );

    // Bus metrics: B published once, A received once, B never re-delivered its own.
    let bus_metrics_b = server_b
        .hub
        .metrics()
        .bus_messages
        .with_label_values(&["published", "memory"])
        .get();
    assert_eq!(bus_metrics_b, 1);
    let received_a = server_a
        .hub
        .metrics()
        .bus_messages
        .with_label_values(&["received", "memory"])
        .get();
    assert_eq!(received_a, 1);
    let received_b = server_b
        .hub
        .metrics()
        .bus_messages
        .with_label_values(&["received", "memory"])
        .get();
    assert_eq!(received_b, 0, "an instance must never re-deliver its own bus messages");
}

/// Regression test for the review finding that a single subscribe failure permanently
/// killed the bus relay while `/healthz` kept reporting ok. Scripted behavior: the first
/// two subscribe attempts fail, the third succeeds, and the stream then ends — the relay
/// must survive all of it and keep delivering.
struct FlakyBus {
    subscribe_calls: std::sync::Arc<std::sync::atomic::AtomicUsize>,
    fail_first: usize,
    senders: std::sync::Arc<std::sync::Mutex<Vec<tokio::sync::mpsc::Sender<lattis_sync_gateway::bus::BusMessage>>>>,
}

#[async_trait::async_trait]
impl lattis_sync_gateway::bus::SyncBus for FlakyBus {
    async fn publish(&self, _msg: &lattis_sync_gateway::bus::BusMessage) -> Result<(), lattis_sync_gateway::bus::BusError> {
        Ok(())
    }

    async fn subscribe(&self) -> Result<lattis_sync_gateway::bus::BusSubscription, lattis_sync_gateway::bus::BusError> {
        use std::sync::atomic::Ordering;
        let call = self.subscribe_calls.fetch_add(1, Ordering::SeqCst) + 1;
        if call <= self.fail_first {
            return Err(lattis_sync_gateway::bus::BusError::Unavailable(
                "scripted subscribe failure".to_string(),
            ));
        }
        let (tx, rx) = tokio::sync::mpsc::channel(16);
        self.senders.lock().unwrap().push(tx);
        Ok(Box::pin(tokio_stream::wrappers::ReceiverStream::new(rx)))
    }

    fn kind_label(&self) -> &'static str {
        "flaky"
    }
}

fn bus_event(uid: &str, payload_id: &str) -> lattis_sync_gateway::bus::BusMessage {
    lattis_sync_gateway::bus::BusMessage {
        instance_id: "other-instance".to_string(),
        uid: uid.to_string(),
        event: serde_json::from_value(upsert_event(&format!(r#"{{"id":"{payload_id}"}}"#), None)).unwrap(),
    }
}

#[tokio::test]
async fn bus_relay_recovers_from_subscribe_failures_and_stream_endings() {
    use std::sync::atomic::Ordering;
    let subscribe_calls = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let senders: std::sync::Arc<std::sync::Mutex<Vec<tokio::sync::mpsc::Sender<lattis_sync_gateway::bus::BusMessage>>>> =
        std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
    let bus = std::sync::Arc::new(FlakyBus {
        subscribe_calls: subscribe_calls.clone(),
        fail_first: 2,
        senders: senders.clone(),
    });
    let server = TestServer::spawn(
        HubConfig::default(),
        Arc::new(FakeVerifier::default()),
        Some(bus),
        None,
        "instance-a",
    )
    .await;
    let (mut ws, _ready) = connect_authed(&server, "alice", Some("laptop")).await;

    // Two scripted failures (1s + 2s backoff) precede the first successful subscription.
    let calls = subscribe_calls.clone();
    assert!(
        eventually(move || calls.load(Ordering::SeqCst) >= 3, Duration::from_secs(8)).await,
        "relay must retry failed subscribes instead of dying"
    );

    // Delivery works once subscribed.
    let first_sender = senders.lock().unwrap().first().cloned().expect("first subscription sender");
    first_sender.send(bus_event("alice", "after-retry")).await.unwrap();
    let event = recv_json(&mut ws, Duration::from_secs(2)).await.expect("delivery after retries");
    assert_eq!(event["payload"]["id"], "after-retry");

    // Ending the stream must trigger a resubscribe, not silence. Every copy of the first
    // sender must go: the test's clone and the one the bus stashed in the vec.
    drop(first_sender);
    senders.lock().unwrap().remove(0);
    assert!(
        eventually(move || subscribe_calls.load(Ordering::SeqCst) >= 4, Duration::from_secs(5)).await,
        "relay must resubscribe when the stream ends"
    );
    let second_sender = {
        let guard = senders.lock().unwrap();
        guard.last().cloned().expect("second subscription sender")
    };
    second_sender.send(bus_event("alice", "after-resubscribe")).await.unwrap();
    let event = recv_json(&mut ws, Duration::from_secs(2)).await.expect("delivery after resubscribe");
    assert_eq!(event["payload"]["id"], "after-resubscribe");
}

/// End-to-end fan-out over real PostgreSQL LISTEN/NOTIFY. Skipped unless
/// `LATTIS_SYNC_TEST_DATABASE_URL` points at a disposable database, mirroring how the
/// Node test suite treats PostgreSQL-dependent tests.
#[tokio::test]
async fn multi_replica_fanout_over_postgres_bus() {
    let Ok(database_url) = std::env::var("LATTIS_SYNC_TEST_DATABASE_URL") else {
        eprintln!("skipping postgres bus test: LATTIS_SYNC_TEST_DATABASE_URL is not set");
        return;
    };
    use lattis_sync_gateway::bus::postgres::PgBus;
    let retention = Duration::from_secs(120);
    let bus_a = Arc::new(
        PgBus::connect(&database_url, "pg-test-instance-a", retention)
            .await
            .expect("pg bus A connects"),
    );
    let bus_b = Arc::new(
        PgBus::connect(&database_url, "pg-test-instance-b", retention)
            .await
            .expect("pg bus B connects"),
    );
    let server_a = TestServer::spawn(
        HubConfig::default(),
        Arc::new(FakeVerifier::default()),
        Some(bus_a),
        Some(SECRET),
        "pg-test-instance-a",
    )
    .await;
    let server_b = TestServer::spawn(
        HubConfig::default(),
        Arc::new(FakeVerifier::default()),
        Some(bus_b),
        Some(SECRET),
        "pg-test-instance-b",
    )
    .await;

    // A unique account per run: outbox rows from earlier runs inside the retention window
    // must not bleed into this test.
    let uid = format!("pg-alice-{}", now_ms());
    let (mut laptop, _r) = connect_authed(&server_a, &uid, Some("laptop")).await;
    let (mut phone, _r2) = connect_authed(&server_b, &uid, Some("phone")).await;

    let response = post_ingest(
        &server_b,
        Some(SECRET),
        json!({
            "uid": uid,
            "event": upsert_event(r#"{"id":"pg-n1","version":1}"#, None),
        }),
    )
    .await;
    assert_eq!(response.status(), 200);

    let event = recv_json(&mut phone, Duration::from_secs(4)).await.expect("local delivery over pg");
    assert_eq!(event["payload"]["id"], "pg-n1");
    let event = recv_json(&mut laptop, Duration::from_secs(4))
        .await
        .expect("cross-replica delivery over pg LISTEN/NOTIFY");
    assert_eq!(event["payload"]["id"], "pg-n1");
}

/// Insert `count` silent outbox rows (no NOTIFY) attributed to a foreign instance in a
/// single round-trip, and return nothing. Used to build catch-up backlogs deterministically.
async fn insert_silent_rows(pool: &sqlx::PgPool, uid: &str, count: i64) {
    let created_at = sqlx::types::chrono::Utc::now().naive_utc();
    sqlx::query(
        "INSERT INTO lattis_sync_fanout_events (instance_id, uid, event, created_at)
         SELECT 'catchup-foreign', $1,
                ('{\"type\":\"note:upserted\",\"payload\":{\"id\":\"' || $1 || '-r' || g || '\"},\"serverTime\":1}')::text,
                $2
         FROM generate_series(1, $3::int) AS g",
    )
    .bind(uid)
    .bind(created_at)
    .bind(count)
    .execute(pool)
    .await
    .expect("insert silent outbox rows");
}

/// Collect bus messages for one uid until `expected` arrive or the deadline passes.
/// Messages for other uids (parallel tests share the database) are consumed and ignored.
async fn collect_bus_messages(
    stream: &mut lattis_sync_gateway::bus::BusSubscription,
    uid: &str,
    expected: usize,
    timeout: Duration,
) -> usize {
    use futures_util::StreamExt;
    let deadline = tokio::time::Instant::now() + timeout;
    let mut matched = 0usize;
    while matched < expected {
        let Some(remaining) = deadline.checked_duration_since(tokio::time::Instant::now()) else {
            break;
        };
        match tokio::time::timeout(remaining, stream.next()).await {
            Ok(Some(msg)) if msg.uid == uid => matched += 1,
            Ok(Some(_)) => continue,
            Ok(None) => break,
            Err(_) => break,
        }
    }
    matched
}

/// Regression test for the catch-up scan reading only the first 500 rows of a backlog:
/// the scan must paginate until the backlog is drained, within the initial sweep —
/// not one batch per 30-second janitor tick.
#[tokio::test]
async fn catchup_sweep_paginates_large_backlog() {
    let Ok(database_url) = std::env::var("LATTIS_SYNC_TEST_DATABASE_URL") else {
        eprintln!("skipping postgres bus test: LATTIS_SYNC_TEST_DATABASE_URL is not set");
        return;
    };
    use lattis_sync_gateway::bus::SyncBus;
    use lattis_sync_gateway::bus::postgres::PgBus;
    let retention = Duration::from_secs(120);
    let bus = PgBus::connect(&database_url, "catchup-scan-instance", retention)
        .await
        .expect("pg bus connects");

    // 600 rows (one batch beyond the 500-row page) already sitting in the outbox before
    // this replica subscribes — the reconnect-gap backlog scenario.
    let uid = format!("pg-catchup-{}", now_ms());
    let pool = sqlx::PgPool::connect(&database_url).await.expect("direct pool");
    insert_silent_rows(&pool, &uid, 600).await;

    let mut stream = bus.subscribe().await.expect("subscribe");
    let matched = collect_bus_messages(&mut stream, &uid, 600, Duration::from_secs(8)).await;
    assert_eq!(
        matched, 600,
        "the catch-up scan must paginate until the backlog is drained, not stop after one 500-row page"
    );
}

/// Regression test for the watermark leapfrog: a live notification arriving while a
/// backlog is still unscanned must not advance the scan watermark past the backlog.
/// 599 rows sit silent; a notification for a newer row arrives first (delivering it
/// through the live path); the silent rows must still arrive through the catch-up scan.
#[tokio::test]
async fn catchup_watermark_survives_live_notification_leapfrog() {
    let Ok(database_url) = std::env::var("LATTIS_SYNC_TEST_DATABASE_URL") else {
        eprintln!("skipping postgres bus test: LATTIS_SYNC_TEST_DATABASE_URL is not set");
        return;
    };
    use lattis_sync_gateway::bus::{BusMessage, SyncBus};
    use lattis_sync_gateway::bus::postgres::PgBus;
    let retention = Duration::from_secs(120);
    // Fast sweep cadence so the scan rerun fits the test budget.
    let bus = PgBus::connect(&database_url, "leapfrog-main", retention)
        .await
        .expect("pg bus connects")
        .with_sweep_interval(Duration::from_millis(300));
    let foreign = PgBus::connect(&database_url, "leapfrog-foreign", retention)
        .await
        .expect("foreign pg bus connects");

    // Subscribe first and let the initial (empty) sweep complete, so the silent rows
    // below are NOT caught by it in either the broken or the fixed implementation.
    let mut stream = bus.subscribe().await.expect("subscribe");
    tokio::time::sleep(Duration::from_millis(500)).await;

    let uid = format!("pg-leapfrog-{}", now_ms());
    let pool = sqlx::PgPool::connect(&database_url).await.expect("direct pool");
    insert_silent_rows(&pool, &uid, 599).await;

    // The leapfrog: a live notification for a row newer than the whole silent backlog.
    foreign
        .publish(&BusMessage {
            instance_id: "leapfrog-foreign".to_string(),
            uid: uid.clone(),
            event: serde_json::from_value(upsert_event(&format!(r#"{{"id":"{uid}-live"}}"#), None)).unwrap(),
        })
        .await
        .expect("publish live row");

    let matched = collect_bus_messages(&mut stream, &uid, 600, Duration::from_secs(10)).await;
    assert_eq!(
        matched, 600,
        "silent backlog rows must survive a live notification overtaking them: \
         599 scanned + 1 live = 600, got {matched}"
    );
}

#[tokio::test]
async fn metrics_endpoint_exposes_prometheus_text() {
    let (server, _v) = spawn_with_ingest().await;
    let (_ws, _r) = connect_authed(&server, "alice", Some("dev-1")).await;
    let response = reqwest::get(format!("{}/metrics", server.http_url)).await.unwrap();
    assert_eq!(response.status(), 200);
    let text = response.text().await.unwrap();
    for needle in [
        "lattis_sync_active_rooms",
        "lattis_sync_connections",
        "lattis_sync_pending_connections",
        "lattis_sync_fanout_delivery_seconds",
        "lattis_sync_fanout_events_total",
        "lattis_sync_auth_rejections_total",
        "lattis_sync_connections_terminated_total",
    ] {
        assert!(text.contains(needle), "metrics output is missing {needle}");
    }
    assert!(
        text.lines().any(|line| line.starts_with("lattis_sync_active_rooms ") && line.ends_with('1')),
        "one authenticated room should be visible in the metrics:\n{text}"
    );
}

#[tokio::test]
async fn healthz_reports_stats() {
    let (server, _v) = spawn_with_ingest().await;
    let (_ws, _r) = connect_authed(&server, "alice", Some("dev-1")).await;
    let response = reqwest::get(format!("{}/healthz", server.http_url)).await.unwrap();
    assert_eq!(response.status(), 200);
    let body: serde_json::Value = response.json().await.unwrap();
    assert_eq!(body["ok"], true);
    assert_eq!(body["bus"], "none");
    assert!(body["activeRooms"].as_u64().unwrap() >= 1);
}
