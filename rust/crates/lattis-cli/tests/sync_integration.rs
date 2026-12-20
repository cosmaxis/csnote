mod support;

use base64::Engine as _;
use lattis_cli::envelope::ENVELOPE_PREFIX;
use lattis_cli::sync::sync_vault;
use lattis_cli::vault::{Vault, VaultNoteRecord};
use lattis_core::pq::{generate_pq_workspace_key_pair, seal_note_with_pq_vault};
use serde_json::{json, Value};
use std::process::Command;
use std::sync::{Mutex, MutexGuard, OnceLock};
use support::{disable_keyring_for_process, test_note, wire_note, MockResponse, MockServer};

static SYNC_ENV_LOCK: OnceLock<Mutex<()>> = OnceLock::new();

fn sync_env_lock() -> MutexGuard<'static, ()> {
    SYNC_ENV_LOCK
        .get_or_init(|| Mutex::new(()))
        .lock()
        .expect("sync environment lock poisoned")
}

fn firebase_like_token(uid: &str) -> String {
    let encode = |value: Value| {
        base64::engine::general_purpose::URL_SAFE_NO_PAD
            .encode(serde_json::to_vec(&value).expect("JWT JSON"))
    };
    format!(
        "{}.{}.test-signature",
        encode(json!({"alg":"RS256","typ":"JWT"})),
        encode(json!({"user_id": uid, "sub": uid}))
    )
}

fn configure_sync_token(token: &str) {
    disable_keyring_for_process();
    std::env::set_var("LATTIS_SYNC_TOKEN", token);
}

#[test]
fn sync_follows_next_cursor_and_applies_tombstones() {
    let _env_guard = sync_env_lock();
    let token = firebase_like_token("pagination-user");
    configure_sync_token(&token);
    let temp = tempfile::tempdir().expect("tempdir");
    let vault = Vault::open_at(temp.path().join("lattis")).expect("open vault");
    vault
        .put_note(&VaultNoteRecord::new(
            test_note("doomed", "Doomed", "delete me", 100),
            false,
        ))
        .expect("write doomed note");

    let first = wire_note(
        "remote-one",
        "Remote One",
        "first page body",
        4,
        "2026-12-01T00:00:00.000Z",
    );
    let second = wire_note(
        "remote-two",
        "Remote Two",
        "second page body",
        7,
        "2026-11-30T00:00:00.000Z",
    );
    let expected_auth = format!("Bearer {token}");
    let server = MockServer::start(move |request| {
        if request.header("authorization") != Some(expected_auth.as_str()) {
            return MockResponse::json(401, json!({"error":"unauthorized"}));
        }
        if request.method == "GET" && request.path.starts_with("/api/notes?") {
            if request.path.contains("cursor=cursor-2") {
                return MockResponse::json(
                    200,
                    json!({
                        "notes": [second.clone()],
                        "expiredTrash": [],
                        "tombstones": [],
                        "nextCursor": null
                    }),
                );
            }
            return MockResponse::json(
                200,
                json!({
                    "notes": [first.clone()],
                    "expiredTrash": [],
                    "tombstones": [{"id":"doomed","deletedAt":"2026-12-02T00:00:00.000Z"}],
                    "nextCursor": "cursor-2"
                }),
            );
        }
        MockResponse::json(500, json!({"error":"unexpected request"}))
    });

    let outcome = sync_vault(&vault, &server.base_url).expect("sync vault");
    assert_eq!(outcome.summary.pages, 2);
    assert_eq!(outcome.summary.downloaded, 2);
    assert_eq!(outcome.summary.merged, 2);
    assert_eq!(outcome.summary.tombstoned, 1);
    assert!(outcome.failures.is_empty());
    assert!(vault.get_note("doomed").expect("read doomed").is_none());
    assert_eq!(
        vault
            .get_note("remote-one")
            .expect("read remote")
            .expect("remote exists")
            .note
            .sync_version,
        Some(4)
    );
    assert_eq!(
        vault
            .get_note("remote-two")
            .expect("read remote")
            .expect("remote exists")
            .note
            .sync_account_uid
            .as_deref(),
        Some("pagination-user")
    );

    let requests = server.requests();
    assert_eq!(requests.len(), 2);
    assert!(requests.iter().all(|request| request.method == "GET"));
    assert!(requests[0].path.contains("limit=200"));
    assert!(!requests[0].path.contains("cursor=cursor-2"));
    assert!(requests[1].path.contains("cursor=cursor-2"));
}

#[test]
fn sync_uploads_expected_version_and_records_monotonic_version() {
    let _env_guard = sync_env_lock();
    let token = firebase_like_token("upload-user");
    configure_sync_token(&token);
    let temp = tempfile::tempdir().expect("tempdir");
    let vault = Vault::open_at(temp.path().join("lattis")).expect("open vault");
    let mut note = test_note(
        "upload-note",
        "Upload title",
        "upload plaintext",
        1_800_000_000_000,
    );
    note.sync_version = Some(3);
    vault
        .put_note(&VaultNoteRecord::new(note, true))
        .expect("write upload note");

    let server = MockServer::start(move |request| {
        if request.method == "GET" && request.path.starts_with("/api/notes?") {
            return MockResponse::json(
                200,
                json!({"notes": [], "expiredTrash": [], "tombstones": [], "nextCursor": null}),
            );
        }
        if request.method == "PUT" && request.path == "/api/notes/upload-note" {
            return MockResponse::json(
                200,
                json!({"note":{"version":4,"updatedAt":"2026-12-03T00:00:00.000Z"}}),
            );
        }
        MockResponse::json(500, json!({"error":"unexpected request"}))
    });

    let outcome = sync_vault(&vault, &server.base_url).expect("sync vault");
    assert_eq!(outcome.summary.uploaded, 1);
    assert!(outcome.failures.is_empty());
    let record = vault
        .get_note("upload-note")
        .expect("read uploaded")
        .expect("uploaded exists");
    assert!(!record.pending_upload);
    assert_eq!(record.note.sync_version, Some(4));
    assert_eq!(record.note.sync_account_uid.as_deref(), Some("upload-user"));

    let requests = server.requests();
    let put = requests
        .iter()
        .find(|request| request.method == "PUT")
        .expect("PUT request");
    let body: Value = serde_json::from_str(&put.body).expect("PUT JSON");
    assert_eq!(body["expectedVersion"], 3);
    assert_eq!(body["title"], "Upload title");
    assert_eq!(body["content"], "upload plaintext");
    assert_eq!(body["sealed"], false);
    assert!(put.header("x-lattis-device-id").is_some());
}

#[test]
fn sync_handles_409_conflict_and_410_gone() {
    let _env_guard = sync_env_lock();
    let token = firebase_like_token("conflict-user");
    configure_sync_token(&token);
    let temp = tempfile::tempdir().expect("tempdir");
    let vault = Vault::open_at(temp.path().join("lattis")).expect("open vault");

    let mut conflict = test_note(
        "conflict-note",
        "Local conflict title",
        "local conflicting edit",
        200,
    );
    conflict.sync_version = Some(1);
    let keypair = generate_pq_workspace_key_pair();
    vault.save_keypair(&keypair).expect("save keypair");
    conflict.security = seal_note_with_pq_vault(&conflict, &keypair).expect("seal conflict note");
    vault
        .put_note(&VaultNoteRecord::new(conflict, true))
        .expect("write conflict note");
    let mut gone = test_note("gone-note", "Gone", "deleted elsewhere", 100);
    gone.sync_version = Some(1);
    vault
        .put_note(&VaultNoteRecord::new(gone, true))
        .expect("write gone note");

    let server_note = wire_note(
        "conflict-note",
        "Server winning title",
        "server winning body",
        2,
        "2026-12-04T00:00:00.000Z",
    );
    let server = MockServer::start(move |request| {
        if request.method == "GET" && request.path.starts_with("/api/notes?") {
            return MockResponse::json(
                200,
                json!({"notes": [], "expiredTrash": [], "tombstones": [], "nextCursor": null}),
            );
        }
        if request.method == "PUT" && request.path == "/api/notes/conflict-note" {
            return MockResponse::json(
                409,
                json!({
                    "error":"This note was updated on another device.",
                    "code":"VERSION_CONFLICT",
                    "note": server_note.clone()
                }),
            );
        }
        if request.method == "PUT" && request.path.starts_with("/api/notes/note-conflict-") {
            return MockResponse::json(
                200,
                json!({"note":{"version":1,"updatedAt":"2026-12-04T00:00:01.000Z"}}),
            );
        }
        if request.method == "PUT" && request.path == "/api/notes/gone-note" {
            return MockResponse::json(
                410,
                json!({
                    "error":"This note was permanently deleted on another device.",
                    "code":"NOTE_DELETED",
                    "deletedAt":"2026-12-04T00:00:02.000Z"
                }),
            );
        }
        MockResponse::json(500, json!({"error":"unexpected request"}))
    });

    let outcome = sync_vault(&vault, &server.base_url).expect("sync vault");
    assert_eq!(outcome.summary.conflicts, 1);
    assert_eq!(outcome.summary.tombstoned, 1);
    assert_eq!(outcome.summary.uploaded, 1);
    assert!(
        outcome.failures.is_empty(),
        "failures: {:?}",
        outcome.failures
    );

    let winner = vault
        .get_note("conflict-note")
        .expect("read winner")
        .expect("winner exists");
    assert_eq!(winner.note.title, "Server winning title");
    assert_eq!(winner.note.sync_version, Some(2));
    assert!(!winner.pending_upload);
    assert!(vault.get_note("gone-note").expect("read gone").is_none());

    let records = vault.list_note_records().expect("list records");
    let copy = records
        .iter()
        .find(|record| record.note.id.starts_with("note-conflict-"))
        .expect("conflict copy exists");
    assert!(copy.note.title.ends_with(" (Conflict Copy)"));
    assert_eq!(copy.note.content, "local conflicting edit");
    assert!(!copy.pending_upload);
    assert_eq!(copy.note.sync_version, Some(1));
    assert!(copy.note.security.cipher_payload.is_some());

    let requests = server.requests();
    let original_put = requests
        .iter()
        .find(|request| request.method == "PUT" && request.path == "/api/notes/conflict-note")
        .expect("original PUT");
    let original_body: Value = serde_json::from_str(&original_put.body).expect("original PUT JSON");
    assert_eq!(original_body["expectedVersion"], 1);
    assert_eq!(original_body["sealed"], true);
    assert_eq!(original_body["title"], "");
    assert!(original_body["content"]
        .as_str()
        .is_some_and(|content| content.starts_with(ENVELOPE_PREFIX)));
    assert!(!original_put.body.contains("local conflicting edit"));
    assert!(!original_put.body.contains("Local conflict title"));
    let copy_put = requests
        .iter()
        .find(|request| {
            request.method == "PUT" && request.path.starts_with("/api/notes/note-conflict-")
        })
        .expect("copy PUT");
    let copy_body: Value = serde_json::from_str(&copy_put.body).expect("copy PUT JSON");
    assert!(copy_body.get("expectedVersion").is_none());
    assert_eq!(copy_body["sealed"], true);
    assert_eq!(copy_body["title"], "");
    assert_eq!(copy_body["summary"], "");
    assert_eq!(copy_body["category"], "Uncategorized");
    assert_eq!(copy_body["tags"], json!([]));
    assert!(copy_body["content"]
        .as_str()
        .is_some_and(|content| content.starts_with(ENVELOPE_PREFIX)));
    assert!(!copy_put.body.contains("local conflicting edit"));
    assert!(!copy_put.body.contains("Local conflict title"));
    let gone_put = requests
        .iter()
        .find(|request| request.method == "PUT" && request.path == "/api/notes/gone-note")
        .expect("gone PUT");
    let gone_body: Value = serde_json::from_str(&gone_put.body).expect("gone PUT JSON");
    assert_eq!(gone_body["expectedVersion"], 1);
}

#[test]
fn sync_preserves_complete_local_body_when_remote_blob_is_unavailable() {
    let _env_guard = sync_env_lock();
    let token = firebase_like_token("hydration-user");
    configure_sync_token(&token);
    let temp = tempfile::tempdir().expect("tempdir");
    let vault = Vault::open_at(temp.path().join("lattis")).expect("open vault");
    let mut local = test_note(
        "hydrated-note",
        "Local complete title",
        "complete local body that must survive a hydration failure",
        100,
    );
    local.sync_version = Some(1);
    local.sync_account_uid = Some("hydration-user".to_string());
    vault
        .put_note(&VaultNoteRecord::new(local, false))
        .expect("write local note");

    let mut remote = wire_note(
        "hydrated-note",
        "Remote metadata title",
        "truncated preview",
        2,
        "2026-12-05T00:00:00.000Z",
    );
    remote["contentUnavailable"] = json!(true);
    let server = MockServer::start(move |request| {
        if request.method == "GET" && request.path.starts_with("/api/notes?") {
            return MockResponse::json(
                200,
                json!({
                    "notes": [remote.clone()],
                    "expiredTrash": [],
                    "tombstones": [],
                    "nextCursor": null
                }),
            );
        }
        MockResponse::json(500, json!({"error":"unexpected request"}))
    });

    let outcome = sync_vault(&vault, &server.base_url).expect("sync vault");
    assert_eq!(outcome.summary.merged, 1);
    assert_eq!(outcome.summary.uploaded, 0);
    let record = vault
        .get_note("hydrated-note")
        .expect("read merged")
        .expect("merged exists");
    assert_eq!(
        record.note.content,
        "complete local body that must survive a hydration failure"
    );
    assert_eq!(record.note.sync_version, Some(1));
    assert_eq!(record.note.sync_content_incomplete, None);
    assert!(!record.pending_upload);
}

#[test]
fn strk_paymaster_anchor_forwards_batch_without_note_plaintext() {
    let token = firebase_like_token("anchor-user");
    let temp = tempfile::tempdir().expect("tempdir");
    let expected_auth = format!("Bearer {token}");
    let server = MockServer::start(move |request| {
        if request.method == "POST" && request.path == "/api/starknet/sepolia/anchor" {
            if request.header("authorization") != Some(expected_auth.as_str()) {
                return MockResponse::json(401, json!({"error":"unauthorized"}));
            }
            return MockResponse::json(200, json!({"batch":{"ok":true}}));
        }
        MockResponse::json(500, json!({"error":"unexpected request"}))
    });

    let mut capture = Command::new(env!("CARGO_BIN_EXE_lattis"));
    let output = capture
        .env("XDG_CONFIG_HOME", temp.path())
        .env("LATTIS_KEYRING", "off")
        .env("LATTIS_SYNC_TOKEN", &token)
        .args([
            "capture",
            "anchored plaintext payload zqvx-anchor",
            "--title",
            "Anchor plaintext title zqvx",
            "--seal",
        ])
        .output()
        .expect("run capture");
    assert!(
        output.status.success(),
        "capture failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );

    let mut anchor = Command::new(env!("CARGO_BIN_EXE_lattis"));
    let output = anchor
        .env("XDG_CONFIG_HOME", temp.path())
        .env("LATTIS_KEYRING", "off")
        .env("LATTIS_SYNC_TOKEN", &token)
        .env("LATTIS_SYNC_URL", &server.base_url)
        .args(["strk", "anchor", "--paymaster"])
        .output()
        .expect("run strk anchor");
    assert!(
        output.status.success(),
        "anchor failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    assert!(String::from_utf8_lossy(&output.stdout).contains("paymaster batch forwarded"));

    let requests = server.requests();
    assert_eq!(requests.len(), 1);
    let body: Value = serde_json::from_str(&requests[0].body).expect("anchor JSON");
    assert_eq!(body["sponsoredByPaymaster"], true);
    assert_eq!(body["strkFee"], 0.0);
    assert!(body["pqSignatureHex"]
        .as_str()
        .is_some_and(|sig| !sig.is_empty()));
    assert!(body["proofs"]
        .as_object()
        .is_some_and(|proofs| !proofs.is_empty()));
    let wire_body = requests[0].body.as_str();
    assert!(!wire_body.contains("anchored plaintext payload zqvx-anchor"));
    assert!(!wire_body.contains("Anchor plaintext title zqvx"));

    let vault = Vault::open_at(temp.path().join("lattis")).expect("open anchored vault");
    let records = vault.list_note_records().expect("list anchored notes");
    assert_eq!(records.len(), 1);
    assert!(records[0].pending_upload);
    assert_eq!(
        records[0].note.security.merkle_batch_id.as_deref(),
        body["batchId"].as_str()
    );
}

#[test]
fn strk_paymaster_forwarding_failure_retains_local_proof() {
    let token = firebase_like_token("anchor-failure-user");
    let temp = tempfile::tempdir().expect("tempdir");
    let server = MockServer::start(move |request| {
        if request.method == "POST" && request.path == "/api/starknet/sepolia/anchor" {
            return MockResponse::json(500, json!({"error":"anchor backend unavailable"}));
        }
        MockResponse::json(500, json!({"error":"unexpected request"}))
    });

    let output = Command::new(env!("CARGO_BIN_EXE_lattis"))
        .env("XDG_CONFIG_HOME", temp.path())
        .env("LATTIS_KEYRING", "off")
        .args(["capture", "proof retained locally", "--seal"])
        .output()
        .expect("run capture");
    assert!(
        output.status.success(),
        "capture failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );

    let output = Command::new(env!("CARGO_BIN_EXE_lattis"))
        .env("XDG_CONFIG_HOME", temp.path())
        .env("LATTIS_KEYRING", "off")
        .env("LATTIS_SYNC_TOKEN", &token)
        .env("LATTIS_SYNC_URL", &server.base_url)
        .args(["strk", "anchor", "--paymaster"])
        .output()
        .expect("run strk anchor");
    assert!(!output.status.success());
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(stderr.contains("local proof remains in the encrypted vault"));
    assert!(stderr.contains("anchor backend unavailable"));

    let vault = Vault::open_at(temp.path().join("lattis")).expect("open proof vault");
    let batch = vault
        .latest_batch()
        .expect("read batches")
        .expect("local batch retained");
    assert!(!batch.sponsored_by_paymaster);
    assert_eq!(batch.strk_fee, 0.0018);
    assert_eq!(batch.leaf_count, 1);
}
