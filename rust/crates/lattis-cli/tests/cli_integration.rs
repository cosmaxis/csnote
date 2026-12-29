mod support;

use lattis_cli::envelope::{canonicalize_sealed_content, decode_sealed_note, ENVELOPE_PREFIX};
use lattis_cli::sync::serialize_note_for_cloud;
use lattis_cli::vault::{Vault, VaultNoteRecord};
use lattis_core::pq::{
    generate_pq_workspace_key_pair, seal_note_with_pq_vault, unseal_note_with_pq_vault,
};
use lattis_core::{LattisSearchEngine, NoteCategory};
use serde_json::Value;
use std::process::Command;
use std::time::{Duration, Instant};
use support::{disable_keyring_for_process, test_note};

fn lattis_command(config_home: &std::path::Path) -> Command {
    let mut command = Command::new(env!("CARGO_BIN_EXE_lattis"));
    command
        .env("XDG_CONFIG_HOME", config_home)
        .env("LATTIS_KEYRING", "off")
        .env_remove("LATTIS_SYNC_TOKEN")
        .env_remove("LATTIS_SYNC_URL");
    command
}

#[test]
fn cli_capture_search_json_vault_verify_and_permissions() {
    let temp = tempfile::tempdir().expect("tempdir");
    let output = lattis_command(temp.path())
        .args([
            "capture",
            "gateway migration needle for cli json test",
            "--title",
            "CLI Gateway Needle",
            "--tag",
            "cli-test",
            "--seal",
            "--queue-ai",
        ])
        .output()
        .expect("run lattis capture");
    assert!(
        output.status.success(),
        "capture failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(stdout.contains("queued for AI review"));
    assert!(stdout.contains("sealed"));

    let output = lattis_command(temp.path())
        .args([
            "search",
            "gateway tag:cli-test status:raw pq:sealed",
            "--json",
            "--limit",
            "5",
        ])
        .output()
        .expect("run lattis search");
    assert!(
        output.status.success(),
        "search failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    let result: Value = serde_json::from_slice(&output.stdout).expect("search JSON");
    assert!(result.get("hits").is_some_and(Value::is_array));
    assert!(result.get("elapsedMs").is_some_and(Value::is_number));
    assert!(result.get("totalIndexed").is_some_and(Value::is_number));
    assert!(result.get("parsedOperators").is_some_and(Value::is_array));
    assert!(result.get("queryTerms").is_some_and(Value::is_array));
    assert_eq!(result["totalIndexed"], 1);
    assert_eq!(result["hits"].as_array().expect("hits").len(), 1);
    let hit = &result["hits"][0];
    assert_eq!(hit["note"]["title"], "CLI Gateway Needle");
    assert_eq!(hit["note"]["security"]["sealed"], true);
    assert!(hit.get("matchedFields").is_some_and(Value::is_array));
    assert!(hit.get("titleSegments").is_some_and(Value::is_array));
    assert!(hit.get("snippetSegments").is_some_and(Value::is_array));
    assert!(hit.get("fuzzyMatched").is_some_and(Value::is_boolean));

    let output = lattis_command(temp.path())
        .args(["vault", "verify"])
        .output()
        .expect("run lattis vault verify");
    assert!(
        output.status.success(),
        "vault verify failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    assert!(String::from_utf8_lossy(&output.stdout).contains("1 sealed envelopes"));

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let root = temp.path().join("lattis");
        assert_eq!(
            root.metadata().expect("root").permissions().mode() & 0o777,
            0o700
        );
        assert_eq!(
            root.join("notes")
                .metadata()
                .expect("notes")
                .permissions()
                .mode()
                & 0o777,
            0o700
        );
        for entry in walk_files(&root) {
            assert_eq!(
                entry
                    .metadata()
                    .expect("file metadata")
                    .permissions()
                    .mode()
                    & 0o777,
                0o600,
                "{} is not 0600",
                entry.display()
            );
        }
    }
}

#[test]
fn cli_vault_seal_repairs_legacy_sealed_rows_without_envelopes() {
    disable_keyring_for_process();
    let temp = tempfile::tempdir().expect("tempdir");
    let vault = Vault::open_at(temp.path().join("lattis")).expect("open vault");
    let mut legacy = test_note(
        "legacy-sealed-row",
        "Legacy plaintext row",
        "legacy plaintext body recovered from the cloud",
        1_800_000_000_000,
    );
    legacy.security.sealed = true;
    vault
        .put_note(&VaultNoteRecord::new(legacy, false))
        .expect("write legacy row");

    let output = lattis_command(temp.path())
        .args(["vault", "seal", "--pq", "ml-kem-768"])
        .output()
        .expect("run vault seal");
    assert!(
        output.status.success(),
        "vault seal failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    assert!(String::from_utf8_lossy(&output.stdout).contains("sealed 1 notes"));

    let output = lattis_command(temp.path())
        .args(["vault", "verify"])
        .output()
        .expect("run vault verify");
    assert!(
        output.status.success(),
        "vault verify failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    let repaired = vault
        .get_note("legacy-sealed-row")
        .expect("read repaired")
        .expect("repaired exists");
    assert!(repaired.note.security.cipher_payload.is_some());
    assert!(repaired.pending_upload);
}

#[test]
fn local_search_latency_is_below_five_ms_on_one_thousand_notes() {
    disable_keyring_for_process();
    let temp = tempfile::tempdir().expect("tempdir");
    let vault = Vault::open_at(temp.path().join("lattis")).expect("open vault");
    for index in 0..1000 {
        let content = if index == 777 {
            "ordinary corpus body with the unique zqxvertex token".to_string()
        } else {
            format!("ordinary corpus body number {index} with overlapping project words")
        };
        let note = test_note(
            &format!("latency-note-{index:04}"),
            &format!("Latency note {index:04}"),
            &content,
            1_800_000_000_000 + index as i64,
        );
        vault
            .put_note(&VaultNoteRecord::new(note, false))
            .expect("write latency note");
    }

    let notes = vault.list_notes().expect("read latency notes");
    assert_eq!(notes.len(), 1000);
    let engine = LattisSearchEngine::new(&notes);
    let mut best = Duration::from_secs(60);
    let mut elapsed_ms = f64::INFINITY;
    for _ in 0..9 {
        let start = Instant::now();
        let result = engine.search("zqxvertex status:raw", 10);
        best = best.min(start.elapsed());
        elapsed_ms = result.elapsed_ms;
        assert_eq!(result.hits.len(), 1);
    }
    assert!(
        best < Duration::from_millis(5),
        "best local indexed query latency was {best:?}"
    );
    assert!(
        elapsed_ms < 5.0,
        "engine-reported latency was {elapsed_ms}ms"
    );
}

#[test]
fn sealed_cloud_envelope_round_trips_without_plaintext_leakage() {
    disable_keyring_for_process();
    let temp = tempfile::tempdir().expect("tempdir");
    let vault = Vault::open_at(temp.path().join("lattis")).expect("open vault");
    let keypair = generate_pq_workspace_key_pair();
    vault.save_keypair(&keypair).expect("save keypair");

    let plaintext_title = "Falcon quantum migration title zqvx-title";
    let plaintext_content = "ephemeral compiler secret zqvx-content-never-wire";
    let plaintext_summary = "summary needle zqvx-summary";
    let plaintext_tag = "resonance-tag-zqvx";
    let mut note = test_note(
        "sealed-roundtrip",
        plaintext_title,
        plaintext_content,
        1_800_000_000_000,
    );
    note.summary = plaintext_summary.to_string();
    note.tags = vec![plaintext_tag.to_string()];
    note.category = NoteCategory::Code;
    note.security = seal_note_with_pq_vault(&note, &keypair).expect("seal note");
    vault
        .put_note(&VaultNoteRecord::new(note.clone(), true))
        .expect("store sealed note");

    let mut upload_note = note.clone();
    let upload =
        serialize_note_for_cloud(&mut upload_note, Some(&keypair)).expect("cloud serialization");
    assert!(upload.content.starts_with(ENVELOPE_PREFIX));
    assert!(upload.title.is_empty());
    assert!(upload.summary.is_empty());
    assert!(upload.tags.is_empty());
    assert_eq!(upload.category, "Uncategorized");
    for plaintext in [
        plaintext_title,
        plaintext_content,
        plaintext_summary,
        plaintext_tag,
    ] {
        assert!(
            !upload.content.contains(plaintext),
            "cloud envelope leaked {plaintext}"
        );
    }
    let envelope_json: Value =
        serde_json::from_str(&upload.content[ENVELOPE_PREFIX.len()..]).expect("envelope JSON");
    let envelope_object = envelope_json.as_object().expect("envelope object");
    for plaintext_key in ["title", "content", "summary", "category", "tags"] {
        assert!(
            !envelope_object.contains_key(plaintext_key),
            "cloud envelope carries plaintext metadata key {plaintext_key}"
        );
    }

    let encoded = canonicalize_sealed_content(&upload.content).expect("canonical envelope");
    assert_eq!(encoded, upload.content);
    let envelope = decode_sealed_note(&upload.content).expect("decode envelope");
    let clear = unseal_note_with_pq_vault(&envelope, &keypair).expect("unseal envelope");
    assert_eq!(clear.title, plaintext_title);
    assert_eq!(clear.content, plaintext_content);
    assert_eq!(clear.summary, plaintext_summary);
    assert_eq!(clear.tags, vec![plaintext_tag.to_string()]);
    assert_eq!(clear.category, NoteCategory::Code.as_str());

    for path in walk_files(vault.root()) {
        let bytes = std::fs::read(&path).expect("read vault file");
        for plaintext in [
            plaintext_title,
            plaintext_content,
            plaintext_summary,
            plaintext_tag,
        ] {
            assert!(
                !bytes_contain(&bytes, plaintext.as_bytes()),
                "{} leaked plaintext bytes",
                path.display()
            );
        }
    }
}

fn walk_files(root: &std::path::Path) -> Vec<std::path::PathBuf> {
    let mut out = Vec::new();
    for entry in std::fs::read_dir(root).expect("read directory") {
        let path = entry.expect("directory entry").path();
        if path.is_dir() {
            out.extend(walk_files(&path));
        } else if path.is_file() {
            out.push(path);
        }
    }
    out
}

fn bytes_contain(haystack: &[u8], needle: &[u8]) -> bool {
    !needle.is_empty()
        && haystack
            .windows(needle.len())
            .any(|window| window == needle)
}
