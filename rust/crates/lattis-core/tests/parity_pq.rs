//! Golden-vector parity tests for the PQ vault. Fixtures were produced by
//! running the real TypeScript implementation (`core/pqVault.ts` +
//! `@noble/post-quantum`) with pinned entropy; see
//! `rust/scripts/generate_golden_vectors.ts`.

use lattis_core::pq;
use lattis_core::types::{Note, NoteSecurityMeta, PqKeyPairMeta, StarknetIntegrityBatch};

fn fixture() -> serde_json::Value {
    serde_json::from_str(include_str!("fixtures/pq_vectors.json")).expect("valid pq fixture json")
}

fn keypair(v: &serde_json::Value) -> PqKeyPairMeta {
    serde_json::from_value(v["keyPair"].clone()).expect("keypair deserializes")
}

#[test]
fn keygen_byte_parity_with_typescript() {
    let v = fixture();
    let kp = keypair(&v);

    // Draw order in generatePqWorkspaceKeyPair: 64B ML-KEM seed, 48B SLH seed,
    // 32B legacy seed.
    let draws = v["keygenDraws"].as_array().expect("draws array");
    assert_eq!(draws.len(), 3);
    let kem_seed = pq::hex_to_bytes(draws[0]["hex"].as_str().unwrap()).unwrap();
    let slh_seed = pq::hex_to_bytes(draws[1]["hex"].as_str().unwrap()).unwrap();
    let legacy_seed = pq::hex_to_bytes(draws[2]["hex"].as_str().unwrap()).unwrap();
    assert_eq!(kem_seed.len(), 64);
    assert_eq!(slh_seed.len(), 48);

    // ML-KEM-768 keygen from the same seed must produce byte-identical keys.
    let (pk, sk) = pq::kem768_keygen_from_seed(&kem_seed).expect("kem keygen");
    assert_eq!(pk.len(), 1184, "FIPS 203 ML-KEM-768 public key size");
    assert_eq!(sk.len(), 2400, "FIPS 203 ML-KEM-768 secret key size");
    assert_eq!(
        pq::bytes_to_base64(&pk),
        kp.kem_public_key_base64.as_deref().unwrap(),
        "ML-KEM public key bytes differ from TypeScript"
    );
    assert_eq!(
        pq::bytes_to_base64(&sk),
        kp.kem_secret_key_base64.as_deref().unwrap(),
        "ML-KEM secret key bytes differ from TypeScript"
    );

    // SLH-DSA-SHAKE-128f keygen byte parity.
    let (slh_pk, slh_sk) = pq::slh_keygen_from_seed(&slh_seed).expect("slh keygen");
    assert_eq!(slh_pk.len(), 32);
    assert_eq!(slh_sk.len(), 64);
    assert_eq!(
        pq::bytes_to_hex(&slh_pk),
        kp.slh_public_key_hex.as_deref().unwrap(),
        "SLH-DSA public key bytes differ from TypeScript"
    );
    assert_eq!(
        pq::bytes_to_hex(&slh_sk),
        kp.slh_secret_key_hex.as_deref().unwrap(),
        "SLH-DSA secret key bytes differ from TypeScript"
    );

    // The metadata derivation (keyId, fingerprint) must match exactly.
    let mut legacy = [0u8; 32];
    legacy.copy_from_slice(&legacy_seed);
    let assembled = pq::assemble_key_pair_meta_with_seed(pk, sk, slh_pk, slh_sk, kp.created_at, legacy);
    assert_eq!(assembled.key_id, kp.key_id);
    assert_eq!(assembled.public_key_fingerprint, kp.public_key_fingerprint);
    assert_eq!(assembled.secret_seed_hex, kp.secret_seed_hex);
    assert_eq!(assembled.algorithm, kp.algorithm);
}

#[test]
fn encaps_decaps_byte_parity() {
    let v = fixture();
    let kp = keypair(&v);
    let pk = pq::base64_to_bytes(kp.kem_public_key_base64.as_deref().unwrap()).unwrap();
    let sk = pq::base64_to_bytes(kp.kem_secret_key_base64.as_deref().unwrap()).unwrap();

    for vec in v["encapsVectors"].as_array().unwrap() {
        let m = pq::hex_to_bytes(vec["mHex"].as_str().unwrap()).unwrap();
        let expected_ct = pq::base64_to_bytes(vec["cipherTextBase64"].as_str().unwrap()).unwrap();
        let expected_ss = pq::hex_to_bytes(vec["sharedSecretHex"].as_str().unwrap()).unwrap();

        let (ct, ss) = pq::kem768_encapsulate_deterministic(&pk, &m).expect("encapsulate");
        assert_eq!(ct.len(), 1088, "FIPS 203 ciphertext size");
        assert_eq!(ct, expected_ct, "ML-KEM ciphertext bytes differ");
        assert_eq!(ss, expected_ss, "ML-KEM shared secret differs");

        let recovered = pq::kem768_decapsulate(&expected_ct, &sk).expect("decapsulate");
        assert_eq!(recovered, expected_ss, "decapsulated shared secret differs");
    }
}

#[test]
fn seal_envelope_byte_parity() {
    let v = fixture();
    let kp = keypair(&v);

    for vec in v["sealVectors"].as_array().unwrap() {
        let note: Note = serde_json::from_value(vec["note"].clone()).unwrap();
        let expected_security: NoteSecurityMeta =
            serde_json::from_value(vec["security"].clone()).unwrap();
        let m = pq::hex_to_bytes(vec["encapsRandomnessHex"].as_str().unwrap()).unwrap();
        let iv = pq::hex_to_bytes(vec["ivHex"].as_str().unwrap()).unwrap();
        let sealed_at = expected_security.sealed_at.expect("sealedAt in fixture");

        // 1. The plaintext JSON emission must be byte-identical, including
        //    key order and string escaping.
        let plaintext_json = serde_json::to_string(&pq::SealedNotePlaintext {
            title: note.title.clone(),
            content: note.content.clone(),
            summary: note.summary.clone(),
            category: note.category.as_str().to_string(),
            tags: note.tags.clone(),
        })
        .unwrap();
        assert_eq!(
            plaintext_json,
            vec["plaintextJson"].as_str().unwrap(),
            "sealed plaintext JSON emission differs"
        );

        // 2. The full envelope (KEM ciphertext, IV, AES-GCM payload, digest)
        //    must be byte-identical.
        let security = pq::seal_note_deterministic(
            &note,
            &kp,
            m.as_slice().try_into().unwrap(),
            iv.as_slice().try_into().unwrap(),
            sealed_at,
        )
        .expect("seal");
        assert_eq!(
            security, expected_security,
            "sealed envelope differs from TypeScript byte-for-byte"
        );

        // 3. The shared secret inside the envelope matches the fixture.
        let ct_b64 = security
            .kem_ciphertext
            .as_ref()
            .unwrap()
            .strip_prefix(pq::KEM_ENVELOPE_FIPS203_PREFIX)
            .expect("fips203 prefix");
        let ct = pq::base64_to_bytes(ct_b64).unwrap();
        let sk = pq::base64_to_bytes(kp.kem_secret_key_base64.as_deref().unwrap()).unwrap();
        let ss = pq::kem768_decapsulate(&ct, &sk).unwrap();
        assert_eq!(
            pq::bytes_to_hex(&ss),
            vec["sharedSecretHex"].as_str().unwrap(),
            "envelope shared secret differs"
        );
    }
}

#[test]
fn unseal_typescript_envelopes() {
    let v = fixture();
    let kp = keypair(&v);

    for vec in v["sealVectors"].as_array().unwrap() {
        let note: Note = serde_json::from_value(vec["note"].clone()).unwrap();
        let security: NoteSecurityMeta = serde_json::from_value(vec["security"].clone()).unwrap();
        let plain = pq::unseal_note_with_pq_vault(&security, &kp).expect("unseal TS envelope");
        assert_eq!(plain.title, note.title);
        assert_eq!(plain.content, note.content);
        assert_eq!(plain.summary, note.summary);
        assert_eq!(plain.category, note.category.as_str());
        assert_eq!(plain.tags, note.tags);
    }
}

#[test]
fn legacy_v1_envelope_unseal_parity() {
    let v = fixture();
    let kp = keypair(&v);
    let legacy = &v["legacyV1"];
    let security: NoteSecurityMeta = serde_json::from_value(legacy["security"].clone()).unwrap();
    let plain = pq::unseal_note_with_pq_vault(&security, &kp).expect("unseal legacy v1");
    let expected: pq::SealedNotePlaintext =
        serde_json::from_str(legacy["plaintextJson"].as_str().unwrap()).unwrap();
    assert_eq!(plain, expected);
}

#[test]
fn canonical_digest_parity() {
    let v = fixture();
    for case in v["digestCases"].as_array().unwrap() {
        let note: Note = serde_json::from_value(case["note"].clone()).unwrap();
        let digest = pq::compute_canonical_note_digest(&note);
        assert_eq!(
            digest,
            case["canonicalDigest"].as_str().unwrap(),
            "canonical digest differs for note {}",
            note.id
        );
    }
}

#[test]
fn merkle_batch_byte_parity() {
    let v = fixture();
    let kp = keypair(&v);
    let notes: Vec<Note> = serde_json::from_value(v["merkle"]["notes"].clone()).unwrap();
    let fixed_now = v["fixedNow"].as_i64().unwrap();
    let block_hash = "0x05d1a52f4b3c1a9e8f7d6c5b4a39281706f5e4d3c2b1a0987654321feeddccbb";

    // Batch with signature + block binding.
    let entropy = pq::hex_to_bytes(v["merkle"]["batchWithSigSignEntropyHex"].as_str().unwrap()).unwrap();
    let options = pq::BuildBatchOptions {
        key_pair: Some(&kp),
        sepolia_block_number: Some(987_654),
        sepolia_block_hash: Some(block_hash.to_string()),
        anchored_at: fixed_now,
        sign_entropy: Some(&entropy),
        ..Default::default()
    };
    let batch = pq::build_starknet_merkle_batch(&notes, false, &options).expect("build batch");
    let expected: StarknetIntegrityBatch =
        serde_json::from_value(v["merkle"]["batchWithSig"].clone()).unwrap();

    assert_eq!(batch.merkle_root, expected.merkle_root, "merkle root differs");
    assert_eq!(batch.batch_id, expected.batch_id, "batch id differs");
    assert_eq!(batch.tx_hash, expected.tx_hash, "tx hash differs");
    assert_eq!(batch.leaf_count, expected.leaf_count);
    assert_eq!(batch.anchored_at, expected.anchored_at);
    assert_eq!(batch.proofs, expected.proofs, "inclusion proofs differ");
    assert_eq!(batch.explorer_url, expected.explorer_url);
    assert_eq!(batch.anchor_mode, expected.anchor_mode);
    assert_eq!(batch.strk_fee, expected.strk_fee);
    assert_eq!(
        batch.pq_signature_hex, expected.pq_signature_hex,
        "SLH-DSA batch signature differs byte-for-byte"
    );
    assert_eq!(batch.pq_public_key_hex, expected.pq_public_key_hex);
    assert_eq!(batch.pq_signature_alg, expected.pq_signature_alg);
    assert_eq!(
        batch, expected,
        "signed merkle batch must match the TypeScript output exactly"
    );

    // Offline batch (local domain separator).
    let entropy_offline =
        pq::hex_to_bytes(v["merkle"]["batchOfflineSignEntropyHex"].as_str().unwrap()).unwrap();
    let options_offline = pq::BuildBatchOptions {
        key_pair: Some(&kp),
        anchored_at: fixed_now,
        sign_entropy: Some(&entropy_offline),
        ..Default::default()
    };
    let batch_offline =
        pq::build_starknet_merkle_batch(&notes, true, &options_offline).expect("build offline batch");
    let expected_offline: StarknetIntegrityBatch =
        serde_json::from_value(v["merkle"]["batchOffline"].clone()).unwrap();
    assert_eq!(
        batch_offline, expected_offline,
        "offline merkle batch must match the TypeScript output exactly"
    );
}

#[test]
fn slh_sign_verify_parity() {
    let v = fixture();
    let kp = keypair(&v);
    let sk = pq::hex_to_bytes(kp.slh_secret_key_hex.as_deref().unwrap()).unwrap();
    let pk = pq::hex_to_bytes(kp.slh_public_key_hex.as_deref().unwrap()).unwrap();
    let msg = v["slh"]["signingMessage"].as_str().unwrap().as_bytes().to_vec();
    let msg_local = v["slh"]["signingMessageLocal"]
        .as_str()
        .unwrap()
        .as_bytes()
        .to_vec();

    // Deterministic signing must reproduce noble's extraEntropy:false output.
    let sig = pq::slh_sign(&msg, &sk).expect("slh sign");
    assert_eq!(sig.len(), 17_088, "SLH-DSA-SHAKE-128f signature size");
    assert_eq!(
        pq::bytes_to_hex(&sig),
        v["slh"]["deterministicSignatureHex"].as_str().unwrap(),
        "deterministic SLH-DSA signature differs from TypeScript byte-for-byte"
    );

    // Entropy-fed signing reproduces noble's randomized production signatures.
    let entropy = pq::hex_to_bytes(v["slh"]["productionSignEntropyHex"].as_str().unwrap()).unwrap();
    let sig_rand = pq::slh_sign_with_entropy(&msg, &sk, Some(&entropy)).expect("slh sign entropy");
    assert_eq!(
        pq::bytes_to_hex(&sig_rand),
        v["slh"]["productionSignatureHex"].as_str().unwrap(),
        "entropy-fed SLH-DSA signature differs from TypeScript byte-for-byte"
    );

    // Every TypeScript-produced signature must verify in Rust.
    for key in [
        "deterministicSignatureHex",
        "productionSignatureHex",
        "productionSignatureLocalHex",
    ] {
        let sig_hex = v["slh"][key].as_str().unwrap();
        let sig_bytes = pq::hex_to_bytes(sig_hex).unwrap();
        let m = if key == "productionSignatureLocalHex" {
            &msg_local
        } else {
            &msg
        };
        assert!(pq::slh_verify(&sig_bytes, m, &pk), "{key} must verify in Rust");
    }

    // Rust signatures must verify in Rust (round trip) and tampering must fail.
    assert!(pq::slh_verify(&sig, &msg, &pk));
    let mut tampered = msg.clone();
    tampered.push(b'!');
    assert!(!pq::slh_verify(&sig, &tampered, &pk));
}

#[test]
fn verify_note_proof_parity() {
    let v = fixture();
    let notes: Vec<Note> = serde_json::from_value(v["merkle"]["notes"].clone()).unwrap();
    let batch: StarknetIntegrityBatch =
        serde_json::from_value(v["merkle"]["batchWithSig"].clone()).unwrap();

    for note in &notes {
        let result = pq::verify_note_against_starknet_batch(note, &batch, None);
        assert!(result.valid, "proof for {} must verify", note.id);
        assert_eq!(result.computed_root, batch.merkle_root);
        assert_eq!(result.pq_signature_valid, Some(true));
    }

    // Tampered content must break verification, exactly like the TypeScript.
    let tampered = pq::verify_note_against_starknet_batch(&notes[0], &batch, Some("tampered content"));
    assert!(!tampered.valid);
    assert_ne!(tampered.computed_root, batch.merkle_root);

    // Notes outside the batch are rejected.
    let mut outsider = notes[0].clone();
    outsider.id = "not-in-batch".to_string();
    let outside = pq::verify_note_against_starknet_batch(&outsider, &batch, None);
    assert!(!outside.valid);
    assert_eq!(outside.computed_root, "0x0");
}
