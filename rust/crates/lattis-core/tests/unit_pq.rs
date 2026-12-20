//! Round-trip and negative-path unit tests for the PQ vault beyond the
//! golden-vector fixtures.

use lattis_core::pq;
use lattis_core::types::{Note, NoteCategory, NoteSecurityMeta};

fn sample_note() -> Note {
    Note {
        id: "unit1".to_string(),
        title: "unit test note".to_string(),
        content: "content body".to_string(),
        summary: "summary".to_string(),
        category: NoteCategory::Ideas,
        tags: vec!["unit".to_string()],
        pinned: false,
        created_at: 1_700_000_000_000,
        updated_at: 1_700_000_000_000,
        deleted_at: None,
        sort_rank: None,
        sync_version: None,
        sync_account_uid: None,
        sync_content_incomplete: None,
        ai_status: "raw".to_string(),
        security: NoteSecurityMeta::default(),
    }
}

#[test]
fn random_keypair_structure() {
    let kp = pq::generate_pq_workspace_key_pair();
    assert!(kp.key_id.starts_with("kem768_"));
    assert_eq!(kp.key_id.len(), "kem768_".len() + 12);
    assert_eq!(kp.public_key_fingerprint.len(), 8 * 4 + 3);
    let pk = pq::base64_to_bytes(kp.kem_public_key_base64.as_deref().unwrap()).unwrap();
    let sk = pq::base64_to_bytes(kp.kem_secret_key_base64.as_deref().unwrap()).unwrap();
    assert_eq!(pk.len(), 1184);
    assert_eq!(sk.len(), 2400);
    assert_eq!(
        pq::hex_to_bytes(kp.slh_public_key_hex.as_deref().unwrap()).unwrap().len(),
        32
    );
    assert_eq!(
        pq::hex_to_bytes(kp.slh_secret_key_hex.as_deref().unwrap()).unwrap().len(),
        64
    );
    assert!(pq::is_fips203_key_pair(&kp));
    // keyId derives from the public key digest.
    let digest = pq::sha256_hex(&pk);
    assert_eq!(kp.key_id, format!("kem768_{}", &digest[..12]));
}

#[test]
fn seal_unseal_roundtrip_random() {
    let kp = pq::generate_pq_workspace_key_pair();
    let note = sample_note();
    let security = pq::seal_note_with_pq_vault(&note, &kp).expect("seal");
    assert!(security.sealed);
    assert!(security
        .kem_ciphertext
        .as_deref()
        .unwrap()
        .starts_with(pq::KEM_ENVELOPE_FIPS203_PREFIX));
    assert_eq!(security.kem_key_id.as_deref(), Some(kp.key_id.as_str()));

    let plain = pq::unseal_note_with_pq_vault(&security, &kp).expect("unseal");
    assert_eq!(plain.title, note.title);
    assert_eq!(plain.content, note.content);
    assert_eq!(plain.summary, note.summary);
    assert_eq!(plain.category, note.category.as_str());
    assert_eq!(plain.tags, note.tags);
}

#[test]
fn unseal_with_wrong_key_fails_decryption() {
    let kp1 = pq::generate_pq_workspace_key_pair();
    let kp2 = pq::generate_pq_workspace_key_pair();
    let note = sample_note();
    let security = pq::seal_note_with_pq_vault(&note, &kp1).expect("seal");
    // ML-KEM implicit rejection yields a wrong shared secret, so AES-GCM
    // authentication must fail.
    let result = pq::unseal_note_with_pq_vault(&security, &kp2);
    assert!(result.is_err());
}

#[test]
fn tampered_ciphertext_fails() {
    let kp = pq::generate_pq_workspace_key_pair();
    let note = sample_note();
    let mut security = pq::seal_note_with_pq_vault(&note, &kp).expect("seal");
    let mut payload = pq::base64_to_bytes(security.cipher_payload.as_deref().unwrap()).unwrap();
    let last = payload.len() - 1;
    payload[last] ^= 0xff;
    security.cipher_payload = Some(pq::bytes_to_base64(&payload));
    assert!(pq::unseal_note_with_pq_vault(&security, &kp).is_err());
}

#[test]
fn malformed_envelopes_rejected() {
    let kp = pq::generate_pq_workspace_key_pair();
    let base = NoteSecurityMeta {
        sealed: true,
        cipher_payload: Some(pq::bytes_to_base64(&[0u8; 32])),
        iv_base64: Some(pq::bytes_to_base64(&[0u8; 12])),
        kem_ciphertext: Some("mlkem768.unknownscheme.xx".to_string()),
        ..Default::default()
    };
    let err = pq::unseal_note_with_pq_vault(&base, &kp).unwrap_err();
    assert!(err.0.contains("Unsupported ML-KEM"));

    let mut unsealed_note = base.clone();
    unsealed_note.sealed = false;
    assert!(pq::unseal_note_with_pq_vault(&unsealed_note, &kp).is_err());

    let mut legacy_malformed = base.clone();
    legacy_malformed.kem_ciphertext = Some("mlkem768.v1.short".to_string());
    let err = pq::unseal_note_with_pq_vault(&legacy_malformed, &kp).unwrap_err();
    assert!(err.0.contains("Malformed legacy v1"));
}

#[test]
fn hex_base64_helpers() {
    let bytes = [0xde, 0xad, 0xbe, 0xef];
    assert_eq!(pq::bytes_to_hex(&bytes), "deadbeef");
    assert_eq!(pq::hex_to_bytes("deadbeef").unwrap(), bytes);
    assert_eq!(pq::hex_to_bytes("0xdeadbeef").unwrap(), bytes);
    let b64 = pq::bytes_to_base64(&bytes);
    assert_eq!(pq::base64_to_bytes(&b64).unwrap(), bytes);
    assert_eq!(
        pq::sha256_hex_str("abc"),
        "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
    );
}

#[test]
fn empty_batch_rejected() {
    let err = pq::build_starknet_merkle_batch(&[], false, &Default::default()).unwrap_err();
    assert!(err.0.contains("Seal at least one note"));
}

#[test]
fn odd_leaf_count_duplicates_tail() {
    // Three leaves exercise the odd-node duplication path.
    let kp = pq::generate_pq_workspace_key_pair();
    let notes: Vec<Note> = (0..3)
        .map(|i| {
            let mut n = sample_note();
            n.id = format!("leaf{i}");
            n.security = NoteSecurityMeta {
                sealed: true,
                content_digest: Some(pq::compute_canonical_note_digest(&n)),
                ..Default::default()
            };
            n
        })
        .collect();
    let batch = pq::build_starknet_merkle_batch(&notes, true, &pq::BuildBatchOptions {
        key_pair: Some(&kp),
        anchored_at: 1_735_689_600_123,
        ..Default::default()
    })
    .expect("batch");
    assert_eq!(batch.leaf_count, 3);
    assert!(batch.merkle_root.starts_with("0x"));
    assert!(batch.pq_signature_hex.is_some());
    for n in &notes {
        assert!(pq::verify_note_against_starknet_batch(n, &batch, None).valid);
    }
}

#[test]
fn locked_note_reports_unavailable() {
    // Locked notes are excluded from batch construction (they carry no
    // decryptable content to anchor), and proof verification short-circuits
    // to `unavailable` before any proof lookup.
    let kp = pq::generate_pq_workspace_key_pair();
    let mut anchor = sample_note();
    anchor.security = NoteSecurityMeta {
        sealed: true,
        content_digest: Some(pq::compute_canonical_note_digest(&anchor)),
        ..Default::default()
    };
    let batch = pq::build_starknet_merkle_batch(&[anchor], true, &pq::BuildBatchOptions {
        key_pair: Some(&kp),
        anchored_at: 1_735_689_600_123,
        ..Default::default()
    })
    .expect("batch");
    assert_eq!(batch.leaf_count, 1);

    let mut locked = sample_note();
    locked.id = "locked-note".to_string();
    locked.security = NoteSecurityMeta {
        sealed: true,
        locked: Some(true),
        content_digest: Some("0".repeat(64)),
        ..Default::default()
    };
    let result = pq::verify_note_against_starknet_batch(&locked, &batch, None);
    assert!(!result.valid);
    assert_eq!(result.unavailable, Some(true));
    assert_eq!(result.computed_root, "0x0");
}

#[test]
fn canonical_digest_sorts_tags_in_utf16_order() {
    // JavaScript `[...tags].sort()` orders by UTF-16 code unit: an astral
    // lead surrogate (D800..DBFF) sorts BELOW high-BMP characters (FFxx),
    // while Unicode scalar byte order would place them above. The digest
    // must follow the JavaScript ordering or cross-implementation batch
    // verification fails.
    let mut note = sample_note();
    note.id = "digest4".to_string();
    note.title = "astral tag ordering".to_string();
    note.content = "tag sort must follow UTF-16 code unit order, not scalar order".to_string();
    note.summary = String::new();
    note.category = NoteCategory::Reference;
    note.tags = vec![
        "\u{1F600}".to_string(),
        "\u{FF21}".to_string(),
        "zebra".to_string(),
        "\u{1F389}".to_string(),
        "\u{FF3A}".to_string(),
    ];
    // Golden value produced by the real TypeScript computeCanonicalNoteDigest
    // (fixture digest4 in tests/fixtures/pq_vectors.json).
    assert_eq!(
        pq::compute_canonical_note_digest(&note),
        "d960984a26f767dc676a6382bf9a3df5aabd778d1f6e6f8865fb5e8d50b4105d",
    );

    // Sanity check on the ordering itself: scalar order would be
    // zebra < \u{FF21} < \u{FF3A} < astral; UTF-16 order interleaves the
    // astral characters ahead of the high-BMP ones.
    let mut tags: Vec<String> = note.tags.clone();
    tags.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
    assert_eq!(
        tags,
        vec!["zebra", "\u{1F389}", "\u{1F600}", "\u{FF21}", "\u{FF3A}"]
    );
}
