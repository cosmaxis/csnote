//! Lattis Post-Quantum Vault — Rust port of `core/pqVault.ts`.
//!
//! Interoperability contract with the TypeScript implementation:
//! - NIST FIPS 203 ML-KEM-768 keys/ciphertexts in the exact byte formats
//!   produced by `@noble/post-quantum` (1,184-byte pk / 2,400-byte expanded sk /
//!   1,088-byte ct / 32-byte shared secret).
//! - The 32-byte ML-KEM shared secret is used directly as the AES-256-GCM DEK;
//!   the WebCrypto ciphertext layout `ciphertext || 16-byte tag` is preserved.
//! - Envelope string formats (`mlkem768.fips203.<base64>` and legacy
//!   `mlkem768.v1.<saltHex>.<..>`) are byte-identical.
//! - SHA-256 Merkle leaf/node domain separators (`STARK_LEAF::`, `STARK_NODE::`,
//!   `LATTIS_LEAF_V1::`) and the SLH-DSA signing domain
//!   (`COSMAXIS_LATTIS_STARKNET_SEPOLIA_V1::`) match exactly.
//! - SLH-DSA-SHAKE-128f uses the FIPS 205 pure mode with empty context
//!   (`0x00 || 0x00 || message`) and the deterministic randomizer
//!   (`addrnd = PK.seed`), matching noble's `sign(msg, sk, { extraEntropy: false })`.

use aes_gcm::aead::{Aead, KeyInit as AeadKeyInit};
use aes_gcm::{Aes256Gcm, Nonce};
use base64::Engine as _;
#[allow(deprecated)]
use ml_kem::ExpandedKeyEncoding;
use ml_kem::kem::{Decapsulate, Encapsulate, KeyExport};
use ml_kem::{B32, DecapsulationKey, EncapsulationKey, ExpandedDecapsulationKey, MlKem768, Seed};
use rand_core::{CryptoRng, Rng, TryCryptoRng, TryRng};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use slh_dsa::signature::Keypair;
use slh_dsa::{Shake128f, Signature as SlhSignature, SigningKey, VerifyingKey};
use std::convert::Infallible;
use web_time::{SystemTime, UNIX_EPOCH};
use zeroize::Zeroize;

use crate::types::{
    MerkleSibling, Note, NoteSecurityMeta, PqKeyPairMeta, StarknetIntegrityBatch, StarknetMerkleProof,
};

/// OS-backed cryptographic randomness source implementing the `rand_core`
/// 0.10 traits required by the RustCrypto KEM/signature crates.
#[derive(Clone, Copy, Debug, Default)]
pub struct OsCryptoRng;

impl TryRng for OsCryptoRng {
    type Error = Infallible;

    fn try_next_u32(&mut self) -> Result<u32, Infallible> {
        let mut buf = [0u8; 4];
        self.try_fill_bytes(&mut buf)?;
        Ok(u32::from_le_bytes(buf))
    }

    fn try_next_u64(&mut self) -> Result<u64, Infallible> {
        let mut buf = [0u8; 8];
        self.try_fill_bytes(&mut buf)?;
        Ok(u64::from_le_bytes(buf))
    }

    fn try_fill_bytes(&mut self, dest: &mut [u8]) -> Result<(), Infallible> {
        getrandom::fill(dest).expect("OS randomness source must be available");
        Ok(())
    }
}

impl TryCryptoRng for OsCryptoRng {}

#[allow(dead_code)]
fn assert_crypto_rng<T: CryptoRng>() {}
#[allow(dead_code)]
fn check_os_rng() {
    assert_crypto_rng::<OsCryptoRng>();
}

#[derive(Clone, Debug, PartialEq)]
pub struct PqError(pub String);

impl std::fmt::Display for PqError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for PqError {}

fn err(msg: &str) -> PqError {
    PqError(msg.to_string())
}

pub fn now_millis() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

pub fn bytes_to_hex(bytes: &[u8]) -> String {
    hex::encode(bytes)
}

/// Mirrors `hexToBytes`: an optional `0x` prefix is stripped.
pub fn hex_to_bytes(hex_str: &str) -> Result<Vec<u8>, PqError> {
    let clean = hex_str.strip_prefix("0x").unwrap_or(hex_str);
    hex::decode(clean).map_err(|_| err("Invalid hex input."))
}

pub fn bytes_to_base64(bytes: &[u8]) -> String {
    base64::engine::general_purpose::STANDARD.encode(bytes)
}

pub fn base64_to_bytes(b64: &str) -> Result<Vec<u8>, PqError> {
    base64::engine::general_purpose::STANDARD
        .decode(b64)
        .map_err(|_| err("Invalid base64 input."))
}

pub fn sha256_hex(input: &[u8]) -> String {
    bytes_to_hex(&Sha256::digest(input))
}

pub fn sha256_hex_str(input: &str) -> String {
    sha256_hex(input.as_bytes())
}

pub fn is_fips203_key_pair(key_pair: &PqKeyPairMeta) -> bool {
    key_pair.fips203_verified == Some(true)
        && key_pair.kem_public_key_base64.is_some()
        && key_pair.kem_secret_key_base64.is_some()
        && key_pair.slh_public_key_hex.is_some()
        && key_pair.slh_secret_key_hex.is_some()
}

// ---------------------------------------------------------------------------
// ML-KEM-768 (FIPS 203)
// ---------------------------------------------------------------------------

/// Deterministic ML-KEM-768 keypair generation from a 64-byte seed
/// (`d || z`), matching noble's `ml_kem768.keygen(seed)`.
///
/// Returns `(public_key_1184, secret_key_expanded_2400)`.
pub fn kem768_keygen_from_seed(seed: &[u8]) -> Result<(Vec<u8>, Vec<u8>), PqError> {
    if seed.len() != 64 {
        return Err(err("ML-KEM-768 seed must be exactly 64 bytes."));
    }
    let seed_arr: Seed = seed
        .try_into()
        .map_err(|_| err("ML-KEM-768 seed must be exactly 64 bytes."))?;
    let dk = DecapsulationKey::<MlKem768>::new(&seed_arr);
    let ek = dk.encapsulation_key().clone();
    let pk = ek.to_bytes().to_vec();
    #[allow(deprecated)]
    let sk = dk.to_expanded_bytes().to_vec();
    Ok((pk, sk))
}

/// Random ML-KEM-768 keypair generation.
/// Returns `(public_key_1184, secret_key_expanded_2400)`.
pub fn kem768_keygen() -> (Vec<u8>, Vec<u8>) {
    let mut rng = OsCryptoRng;
    let mut seed_bytes = [0u8; 64];
    rng.fill_bytes(&mut seed_bytes);
    let (pk, sk) = kem768_keygen_from_seed(&seed_bytes)
        .expect("seed length is fixed at 64 bytes");
    seed_bytes.zeroize();
    (pk, sk)
}

fn parse_encapsulation_key(pk: &[u8]) -> Result<EncapsulationKey<MlKem768>, PqError> {
    let key_arr: ml_kem::kem::Key<EncapsulationKey<MlKem768>> = pk
        .try_into()
        .map_err(|_| err("ML-KEM-768 public key must be exactly 1,184 bytes."))?;
    EncapsulationKey::new(&key_arr).map_err(|_| err("ML-KEM-768 public key failed validation."))
}

fn parse_decapsulation_key(sk: &[u8]) -> Result<DecapsulationKey<MlKem768>, PqError> {
    if sk.len() != 2400 {
        return Err(err(
            "ML-KEM-768 secret key must be exactly 2,400 bytes (expanded FIPS 203 form).",
        ));
    }
    let arr: ExpandedDecapsulationKey<MlKem768> = sk
        .try_into()
        .map_err(|_| err("ML-KEM-768 secret key must be exactly 2,400 bytes."))?;
    #[allow(deprecated)]
    DecapsulationKey::from_expanded_bytes(&arr)
        .map_err(|_| err("ML-KEM-768 secret key failed validation."))
}

/// Deterministic ML-KEM-768 encapsulation with caller-supplied 32-byte
/// randomness `m`, matching noble's `ml_kem768.encapsulate(pk, msg)`.
/// Returns `(ciphertext_1088, shared_secret_32)`.
pub fn kem768_encapsulate_deterministic(
    public_key: &[u8],
    m: &[u8],
) -> Result<(Vec<u8>, Vec<u8>), PqError> {
    if m.len() != 32 {
        return Err(err("ML-KEM-768 encapsulation randomness must be 32 bytes."));
    }
    let ek = parse_encapsulation_key(public_key)?;
    let m_arr: B32 = m
        .try_into()
        .map_err(|_| err("ML-KEM-768 encapsulation randomness must be 32 bytes."))?;
    let (ct, ss) = ek.encapsulate_deterministic(&m_arr);
    Ok((ct.to_vec(), ss.to_vec()))
}

/// Random ML-KEM-768 encapsulation. Returns `(ciphertext_1088, shared_secret_32)`.
pub fn kem768_encapsulate(public_key: &[u8]) -> Result<(Vec<u8>, Vec<u8>), PqError> {
    let ek = parse_encapsulation_key(public_key)?;
    let mut rng = OsCryptoRng;
    let (ct, ss) = ek.encapsulate_with_rng(&mut rng);
    Ok((ct.to_vec(), ss.to_vec()))
}

/// ML-KEM-768 decapsulation with the expanded 2,400-byte secret key.
pub fn kem768_decapsulate(ciphertext: &[u8], secret_key: &[u8]) -> Result<Vec<u8>, PqError> {
    let dk = parse_decapsulation_key(secret_key)?;
    let ct_arr: ml_kem::Ciphertext<MlKem768> = ciphertext
        .try_into()
        .map_err(|_| err("ML-KEM-768 ciphertext must be exactly 1,088 bytes."))?;
    Ok(dk.decapsulate(&ct_arr).to_vec())
}

// ---------------------------------------------------------------------------
// SLH-DSA-SHAKE-128f (FIPS 205)
// ---------------------------------------------------------------------------

/// Deterministic SLH-DSA-SHAKE-128f keypair generation from a 48-byte seed
/// (`SK.seed || SK.prf || PK.seed`), matching noble's
/// `slh_dsa_shake_128f.keygen(seed)`. Returns `(public_key_32, secret_key_64)`.
pub fn slh_keygen_from_seed(seed: &[u8]) -> Result<(Vec<u8>, Vec<u8>), PqError> {
    if seed.len() != 48 {
        return Err(err("SLH-DSA-SHAKE-128f seed must be exactly 48 bytes."));
    }
    let sk = SigningKey::<Shake128f>::slh_keygen_internal(&seed[0..16], &seed[16..32], &seed[32..48]);
    Ok((sk.verifying_key().to_bytes().to_vec(), sk.to_bytes().to_vec()))
}

/// Random SLH-DSA-SHAKE-128f keypair. Returns `(public_key_32, secret_key_64)`.
pub fn slh_keygen() -> (Vec<u8>, Vec<u8>) {
    let mut rng = OsCryptoRng;
    let sk = SigningKey::<Shake128f>::new(&mut rng);
    (sk.verifying_key().to_bytes().to_vec(), sk.to_bytes().to_vec())
}

fn build_slh_signing_message(merkle_root: &str, sepolia_block_hash: Option<&str>) -> Vec<u8> {
    format!(
        "COSMAXIS_LATTIS_STARKNET_SEPOLIA_V1::{merkle_root}::{}",
        sepolia_block_hash.unwrap_or("local")
    )
    .into_bytes()
}

/// Sign raw message bytes with SLH-DSA-SHAKE-128f in FIPS 205 pure mode
/// (empty context). `opt_rand` mirrors noble's `extraEntropy` signing option:
/// `None` uses the deterministic randomizer (`addrnd = PK.seed`, byte-identical
/// to noble's `{ extraEntropy: false }`); `Some(entropy16)` reproduces noble's
/// randomized signatures byte-for-byte when fed the same 16 bytes of entropy.
pub fn slh_sign_with_entropy(
    message: &[u8],
    secret_key: &[u8],
    opt_rand: Option<&[u8]>,
) -> Result<Vec<u8>, PqError> {
    if let Some(r) = opt_rand {
        if r.len() != 16 {
            return Err(err("SLH-DSA-SHAKE-128f signing entropy must be 16 bytes."));
        }
    }
    let sk = SigningKey::<Shake128f>::try_from(secret_key)
        .map_err(|_| err("SLH-DSA secret key must be exactly 64 bytes."))?;
    let sig = sk
        .try_sign_with_context(message, &[], opt_rand)
        .map_err(|_| err("SLH-DSA signing failed."))?;
    Ok(sig.to_bytes().to_vec())
}

/// Deterministic pure-mode signature (see [`slh_sign_with_entropy`]).
pub fn slh_sign(message: &[u8], secret_key: &[u8]) -> Result<Vec<u8>, PqError> {
    slh_sign_with_entropy(message, secret_key, None)
}

/// Verify an SLH-DSA-SHAKE-128f pure-mode (empty context) signature.
pub fn slh_verify(signature: &[u8], message: &[u8], public_key: &[u8]) -> bool {
    let vk = match VerifyingKey::<Shake128f>::try_from(public_key) {
        Ok(vk) => vk,
        Err(_) => return false,
    };
    let sig = match SlhSignature::<Shake128f>::try_from(signature) {
        Ok(sig) => sig,
        Err(_) => return false,
    };
    vk.try_verify_with_context(message, &[], &sig).is_ok()
}

// ---------------------------------------------------------------------------
// Workspace keypair
// ---------------------------------------------------------------------------

/// Port of `generatePqWorkspaceKeyPair`: real ML-KEM-768 + SLH-DSA-SHAKE-128f
/// keypairs plus a legacy fallback seed. Secret keys never leave the client.
pub fn generate_pq_workspace_key_pair() -> PqKeyPairMeta {
    let (kem_pk, kem_sk) = kem768_keygen();
    let (slh_pk, slh_sk) = slh_keygen();
    assemble_key_pair_meta(kem_pk, kem_sk, slh_pk, slh_sk, now_millis())
}

/// Deterministic assembly of the workspace keypair metadata from raw key
/// bytes — the same derivation `generatePqWorkspaceKeyPair` performs
/// (keyId, fingerprint, legacy seed). Exposed for golden-vector tests.
pub fn assemble_key_pair_meta_with_seed(
    kem_pk: Vec<u8>,
    kem_sk: Vec<u8>,
    slh_pk: Vec<u8>,
    slh_sk: Vec<u8>,
    created_at: i64,
    legacy_seed: [u8; 32],
) -> PqKeyPairMeta {
    let mut meta = assemble_key_pair_meta(kem_pk, kem_sk, slh_pk, slh_sk, created_at);
    meta.secret_seed_hex = bytes_to_hex(&legacy_seed);
    meta
}

fn assemble_key_pair_meta(
    kem_pk: Vec<u8>,
    kem_sk: Vec<u8>,
    slh_pk: Vec<u8>,
    slh_sk: Vec<u8>,
    created_at: i64,
) -> PqKeyPairMeta {
    let pub_digest = sha256_hex(&kem_pk);
    let key_id = format!("kem768_{}", &pub_digest[..12]);
    let public_key_fingerprint = format!(
        "{}:{}:{}:{}",
        &pub_digest[0..8],
        &pub_digest[8..16],
        &pub_digest[16..24],
        &pub_digest[24..32]
    );
    let mut legacy_seed = [0u8; 32];
    getrandom::fill(&mut legacy_seed).expect("OS randomness source must be available");

    PqKeyPairMeta {
        key_id,
        algorithm: "ML-KEM-768 (NIST FIPS 203)".to_string(),
        public_key_fingerprint,
        created_at,
        secret_seed_hex: bytes_to_hex(&legacy_seed),
        kem_public_key_base64: Some(bytes_to_base64(&kem_pk)),
        kem_secret_key_base64: Some(bytes_to_base64(&kem_sk)),
        slh_public_key_hex: Some(bytes_to_hex(&slh_pk)),
        slh_secret_key_hex: Some(bytes_to_hex(&slh_sk)),
        signing_algorithm: Some("SLH-DSA-SHAKE-128f (NIST FIPS 205)".to_string()),
        fips203_verified: Some(true),
    }
}

// ---------------------------------------------------------------------------
// Note sealing (ML-KEM-768 + AES-256-GCM)
// ---------------------------------------------------------------------------

/// Plaintext layout sealed inside the AES-256-GCM payload. serde serializes
/// struct fields in declaration order, reproducing the key order of the
/// `JSON.stringify({ title, content, summary, category, tags })` call in
/// `pqVault.ts` byte-for-byte.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct SealedNotePlaintext {
    pub title: String,
    pub content: String,
    pub summary: String,
    pub category: String,
    pub tags: Vec<String>,
}

pub const KEM_ENVELOPE_FIPS203_PREFIX: &str = "mlkem768.fips203.";
pub const KEM_ENVELOPE_LEGACY_V1_PREFIX: &str = "mlkem768.v1.";

type GcmNonce = Nonce<aes_gcm::aes::cipher::consts::U12>;

fn aes256gcm_encrypt(dek: &[u8; 32], iv: &[u8; 12], plaintext: &[u8]) -> Vec<u8> {
    let cipher = Aes256Gcm::new_from_slice(dek).expect("AES-256 key is 32 bytes");
    let nonce = GcmNonce::try_from(iv.as_slice()).expect("AES-GCM nonce is 12 bytes");
    cipher
        .encrypt(&nonce, plaintext)
        .expect("AES-256-GCM encryption is infallible for valid key/nonce lengths")
}

fn aes256gcm_decrypt(dek: &[u8; 32], iv: &[u8; 12], ciphertext: &[u8]) -> Result<Vec<u8>, PqError> {
    let cipher = Aes256Gcm::new_from_slice(dek).expect("AES-256 key is 32 bytes");
    let nonce = GcmNonce::try_from(iv.as_slice()).expect("AES-GCM nonce is 12 bytes");
    cipher
        .decrypt(&nonce, ciphertext)
        .map_err(|_| err("AES-256-GCM authentication tag mismatch."))
}

/// Canonical note digest: `SHA-256("LATTIS_LEAF_V1::" || canonicalJSON)`.
/// Field order matches `computeCanonicalNoteDigest` in `pqVault.ts`.
pub fn compute_canonical_note_digest(note: &Note) -> String {
    #[derive(Serialize)]
    struct Canonical<'a> {
        id: &'a str,
        title: &'a str,
        content: &'a str,
        summary: &'a str,
        category: &'a str,
        tags: Vec<&'a str>,
    }
    let mut tags: Vec<&str> = note.tags.iter().map(|t| t.as_str()).collect();
    // JavaScript `Array.prototype.sort()` orders strings by UTF-16 code unit,
    // which diverges from Rust's byte ordering exactly when comparing an
    // astral character against a BMP character at or above U+E000: the astral
    // lead surrogate (U+D800..=U+DBFF) sorts below them in JavaScript while
    // the scalar value sorts above in Rust.
    tags.sort_unstable_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
    let canonical = Canonical {
        id: &note.id,
        title: &note.title,
        content: &note.content,
        summary: &note.summary,
        category: note.category.as_str(),
        tags,
    };
    let json = serde_json::to_string(&canonical).expect("canonical JSON serialization is infallible");
    sha256_hex_str(&format!("LATTIS_LEAF_V1::{json}"))
}

/// Core sealing routine with caller-supplied encapsulation randomness and IV.
/// Production callers use [`seal_note_with_pq_vault`]; the deterministic
/// variant exists so golden vectors can be reproduced byte-for-byte.
pub fn seal_note_deterministic(
    note: &Note,
    key_pair: &PqKeyPairMeta,
    encaps_randomness: &[u8; 32],
    iv: &[u8; 12],
    sealed_at: i64,
) -> Result<NoteSecurityMeta, PqError> {
    let pk_b64 = key_pair
        .kem_public_key_base64
        .as_ref()
        .ok_or_else(|| err("Workspace keypair requires FIPS 203 ML-KEM-768 upgrade. Rotate keypair to seal."))?;
    let public_key = base64_to_bytes(pk_b64)?;

    let (cipher_text, mut shared_secret) = kem768_encapsulate_deterministic(&public_key, encaps_randomness)?;
    let dek: &[u8; 32] = shared_secret
        .as_slice()
        .try_into()
        .expect("ML-KEM-768 shared secret is 32 bytes");

    let plaintext = serde_json::to_string(&SealedNotePlaintext {
        title: note.title.clone(),
        content: note.content.clone(),
        summary: note.summary.clone(),
        category: note.category.as_str().to_string(),
        tags: note.tags.clone(),
    })
    .expect("plaintext JSON serialization is infallible");

    let cipher_bytes = aes256gcm_encrypt(dek, iv, plaintext.as_bytes());
    shared_secret.zeroize();

    let content_digest = compute_canonical_note_digest(note);

    Ok(NoteSecurityMeta {
        sealed: true,
        locked: None,
        cipher_payload: Some(bytes_to_base64(&cipher_bytes)),
        iv_base64: Some(bytes_to_base64(iv)),
        kem_ciphertext: Some(format!(
            "{KEM_ENVELOPE_FIPS203_PREFIX}{}",
            bytes_to_base64(&cipher_text)
        )),
        kem_key_id: Some(key_pair.key_id.clone()),
        content_digest: Some(content_digest),
        merkle_batch_id: note.security.merkle_batch_id.clone(),
        sealed_at: Some(sealed_at),
    })
}

/// Port of `sealNoteWithPqVault` with OS randomness.
pub fn seal_note_with_pq_vault(
    note: &Note,
    key_pair: &PqKeyPairMeta,
) -> Result<NoteSecurityMeta, PqError> {
    let mut m = [0u8; 32];
    let mut iv = [0u8; 12];
    getrandom::fill(&mut m).expect("OS randomness source must be available");
    getrandom::fill(&mut iv).expect("OS randomness source must be available");
    let result = seal_note_deterministic(note, key_pair, &m, &iv, now_millis());
    m.zeroize();
    result
}

/// Legacy v1 DEK derivation for notes sealed before the FIPS 203 upgrade:
/// `SHA-256("ML-KEM-768-DEK::" || secretSeedHex || "::" || saltHex)`.
fn derive_legacy_v1_dek(secret_seed_hex: &str, salt_hex: &str) -> [u8; 32] {
    let material = sha256_hex_str(&format!("ML-KEM-768-DEK::{secret_seed_hex}::{salt_hex}"));
    let bytes = hex_to_bytes(&material).expect("sha256 hex output is valid hex");
    bytes
        .as_slice()
        .try_into()
        .expect("sha256 output is 32 bytes")
}

/// Port of `unsealNoteWithPqVault`.
pub fn unseal_note_with_pq_vault(
    security: &NoteSecurityMeta,
    key_pair: &PqKeyPairMeta,
) -> Result<SealedNotePlaintext, PqError> {
    if !security.sealed
        || security.cipher_payload.is_none()
        || security.iv_base64.is_none()
        || security.kem_ciphertext.is_none()
    {
        return Err(err("Note does not contain a sealed post-quantum payload."));
    }
    let kem_ciphertext = security.kem_ciphertext.as_ref().expect("checked above");

    let dek: [u8; 32];

    if kem_ciphertext.starts_with(KEM_ENVELOPE_FIPS203_PREFIX) {
        let sk_b64 = key_pair
            .kem_secret_key_base64
            .as_ref()
            .ok_or_else(|| err("Missing local ML-KEM-768 secret key."))?;
        let ct_b64 = &kem_ciphertext[KEM_ENVELOPE_FIPS203_PREFIX.len()..];
        let cipher_text = base64_to_bytes(ct_b64)?;
        let mut secret_key = base64_to_bytes(sk_b64)?;
        let mut shared_secret = kem768_decapsulate(&cipher_text, &secret_key)?;
        dek = shared_secret
            .as_slice()
            .try_into()
            .expect("ML-KEM-768 shared secret is 32 bytes");
        shared_secret.zeroize();
        secret_key.zeroize();
    } else if kem_ciphertext.starts_with(KEM_ENVELOPE_LEGACY_V1_PREFIX) {
        let parts: Vec<&str> = kem_ciphertext.split('.').collect();
        if parts.len() < 4 {
            return Err(err("Malformed legacy v1 envelope."));
        }
        dek = derive_legacy_v1_dek(&key_pair.secret_seed_hex, parts[2]);
    } else {
        return Err(err("Unsupported ML-KEM encapsulation envelope format."));
    }

    let iv_bytes = base64_to_bytes(security.iv_base64.as_ref().expect("checked above"))?;
    let iv: &[u8; 12] = iv_bytes
        .as_slice()
        .try_into()
        .map_err(|_| err("AES-GCM IV must be exactly 12 bytes."))?;
    let cipher_bytes = base64_to_bytes(security.cipher_payload.as_ref().expect("checked above"))?;

    let plain = aes256gcm_decrypt(&dek, iv, &cipher_bytes)?;
    serde_json::from_slice(&plain).map_err(|_| err("Sealed plaintext is not valid JSON."))
}

// ---------------------------------------------------------------------------
// Starknet Merkle batch engine
// ---------------------------------------------------------------------------

fn hash_pair(left: &str, right: &str) -> String {
    sha256_hex_str(&format!("STARK_NODE::{left}::{right}"))
}

#[derive(Clone, Debug, Default)]
pub struct BuildBatchOptions<'a> {
    pub key_pair: Option<&'a PqKeyPairMeta>,
    pub sepolia_block_number: Option<i64>,
    pub sepolia_block_hash: Option<String>,
    pub on_chain_tx_hash: Option<String>,
    pub signer_address: Option<String>,
    /// Wall-clock anchor timestamp (Date.now() in TypeScript).
    pub anchored_at: i64,
    /// Optional SLH-DSA signing entropy override (golden-vector reproduction;
    /// `None` uses the deterministic FIPS 205 randomizer).
    pub sign_entropy: Option<&'a [u8]>,
}

pub fn is_note_eligible_for_starknet_batch(note: &Note) -> bool {
    note.security.sealed
        && note.security.locked != Some(true)
        && note.security.content_digest.is_some()
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct SlhSignResult {
    #[serde(rename = "signatureHex")]
    pub signature_hex: String,
    #[serde(rename = "publicKeyHex")]
    pub public_key_hex: String,
    pub algorithm: String,
}

/// Port of `signMerkleRootWithSlhDsa` with an optional signing-entropy
/// override. Production callers pass `None` (deterministic randomizer); the
/// parity test-suite passes noble's captured `extraEntropy` bytes to reproduce
/// TypeScript-generated signatures bit-for-bit.
pub fn sign_merkle_root_with_slh_dsa_ext(
    merkle_root: &str,
    key_pair: &PqKeyPairMeta,
    sepolia_block_hash: Option<&str>,
    sign_entropy: Option<&[u8]>,
) -> Result<SlhSignResult, PqError> {
    let sk_hex = key_pair.slh_secret_key_hex.as_ref();
    let pk_hex = key_pair.slh_public_key_hex.as_ref();
    let (sk_hex, pk_hex) = match (sk_hex, pk_hex) {
        (Some(sk), Some(pk)) => (sk, pk),
        _ => return Err(err("SLH-DSA keypair unavailable. Rotate PQ workspace keypair first.")),
    };
    let msg = build_slh_signing_message(merkle_root, sepolia_block_hash);
    let mut secret_key = hex_to_bytes(sk_hex)?;
    let sig = slh_sign_with_entropy(&msg, &secret_key, sign_entropy)?;
    secret_key.zeroize();
    Ok(SlhSignResult {
        signature_hex: bytes_to_hex(&sig),
        public_key_hex: pk_hex.clone(),
        algorithm: "SLH-DSA-SHAKE-128f (NIST FIPS 205)".to_string(),
    })
}

/// Port of `signMerkleRootWithSlhDsa`.
pub fn sign_merkle_root_with_slh_dsa(
    merkle_root: &str,
    key_pair: &PqKeyPairMeta,
    sepolia_block_hash: Option<&str>,
) -> Result<SlhSignResult, PqError> {
    sign_merkle_root_with_slh_dsa_ext(merkle_root, key_pair, sepolia_block_hash, None)
}

/// Port of `verifyMerkleRootSlhDsaSignature`.
pub fn verify_merkle_root_slh_dsa_signature(
    merkle_root: &str,
    signature_hex: &str,
    public_key_hex: &str,
    sepolia_block_hash: Option<&str>,
) -> bool {
    let msg = build_slh_signing_message(merkle_root, sepolia_block_hash);
    let sig = match hex_to_bytes(signature_hex) {
        Ok(s) => s,
        Err(_) => return false,
    };
    let pk = match hex_to_bytes(public_key_hex) {
        Ok(p) => p,
        Err(_) => return false,
    };
    slh_verify(&sig, &msg, &pk)
}

/// Port of `buildStarknetMerkleBatch`.
pub fn build_starknet_merkle_batch(
    notes: &[Note],
    sponsored_by_paymaster: bool,
    options: &BuildBatchOptions,
) -> Result<StarknetIntegrityBatch, PqError> {
    let mut sealed: Vec<&Note> = notes.iter().filter(|n| is_note_eligible_for_starknet_batch(n)).collect();
    // TypeScript uses `a.id.localeCompare(b.id)`; for the ASCII identifiers
    // used by Lattis this coincides with byte order.
    sealed.sort_by(|a, b| a.id.as_bytes().cmp(b.id.as_bytes()));

    if sealed.is_empty() {
        return Err(err(
            "Seal at least one note with the PQ Vault before anchoring a Starknet Merkle batch.",
        ));
    }

    let mut leaves: Vec<(String, String)> = Vec::new();
    for note in &sealed {
        let digest = note.security.content_digest.as_ref().expect("eligibility checked");
        leaves.push((
            note.id.clone(),
            sha256_hex_str(&format!("STARK_LEAF::{}::{digest}", note.id)),
        ));
    }

    // Build Merkle tree levels bottom-up, duplicating the odd tail node.
    let mut levels: Vec<Vec<String>> = vec![leaves.iter().map(|(_, h)| h.clone()).collect()];
    while levels.last().expect("non-empty").len() > 1 {
        let prev = levels.last().expect("non-empty");
        let mut next = Vec::new();
        let mut i = 0;
        while i < prev.len() {
            let left = &prev[i];
            let right = if i + 1 < prev.len() { &prev[i + 1] } else { &prev[i] };
            next.push(hash_pair(left, right));
            i += 2;
        }
        levels.push(next);
    }

    let merkle_root = format!("0x{}", levels.last().expect("non-empty")[0]);
    let mut proofs: std::collections::BTreeMap<String, StarknetMerkleProof> =
        std::collections::BTreeMap::new();

    for leaf_idx in 0..leaves.len() {
        let mut siblings: Vec<MerkleSibling> = Vec::new();
        let mut idx = leaf_idx;

        for level in 0..levels.len() - 1 {
            let current_level = &levels[level];
            let is_right = idx % 2 == 1;
            let sibling_idx = if is_right { idx - 1 } else { idx + 1 };
            let sibling_hash = if sibling_idx < current_level.len() {
                current_level[sibling_idx].clone()
            } else {
                current_level[idx].clone()
            };
            siblings.push(MerkleSibling {
                hash: sibling_hash,
                position: if is_right { "left" } else { "right" }.to_string(),
            });
            idx /= 2;
        }

        proofs.insert(
            leaves[leaf_idx].0.clone(),
            StarknetMerkleProof {
                note_id: leaves[leaf_idx].0.clone(),
                leaf_hash: leaves[leaf_idx].1.clone(),
                siblings,
            },
        );
    }

    let anchored_at = options.anchored_at;
    let block_ref = options
        .sepolia_block_hash
        .clone()
        .unwrap_or_else(|| "sepolia_offline".to_string());
    let commitment_digest = sha256_hex_str(&format!(
        "STRK_SEPOLIA_V1::{merkle_root}::{block_ref}::{anchored_at}::{}",
        leaves.len()
    ));
    let batch_id = format!("strk_batch_{}", &commitment_digest[..10]);

    let mut pq_signature_alg = None;
    let mut pq_signature_hex = None;
    let mut pq_public_key_hex = None;

    if let Some(kp) = options.key_pair {
        if is_fips203_key_pair(kp) {
            let signed = sign_merkle_root_with_slh_dsa_ext(
                &merkle_root,
                kp,
                options.sepolia_block_hash.as_deref(),
                options.sign_entropy,
            )?;
            pq_signature_alg = Some(signed.algorithm);
            pq_signature_hex = Some(signed.signature_hex);
            pq_public_key_hex = Some(signed.public_key_hex);
        }
    }

    let has_wallet_tx = options
        .on_chain_tx_hash
        .as_ref()
        .is_some_and(|t| t.starts_with("0x"));
    let tx_hash = if has_wallet_tx {
        options.on_chain_tx_hash.clone().expect("checked above")
    } else {
        format!("0x0{}", &commitment_digest[..62])
    };
    let anchor_mode = if has_wallet_tx {
        "sepolia_wallet_tx"
    } else {
        "sepolia_block_bound"
    };
    let explorer_url = if has_wallet_tx {
        Some(format!("https://sepolia.voyager.online/tx/{tx_hash}"))
    } else {
        options
            .sepolia_block_number
            .map(|n| format!("https://sepolia.voyager.online/block/{n}"))
    };

    Ok(StarknetIntegrityBatch {
        batch_id,
        merkle_root,
        leaf_count: leaves.len(),
        anchored_at,
        tx_hash,
        network: "Starknet Sepolia Testnet".to_string(),
        algorithm: "ML-KEM-768 (FIPS 203) + SLH-DSA (FIPS 205) + ZK-STARK Merkle".to_string(),
        strk_fee: if sponsored_by_paymaster { 0.0 } else { 0.0018 },
        sponsored_by_paymaster,
        proofs,
        sepolia_block_number: options.sepolia_block_number,
        sepolia_block_hash: options.sepolia_block_hash.clone(),
        anchor_mode: Some(anchor_mode.to_string()),
        explorer_url,
        pq_signature_alg,
        pq_signature_hex,
        pq_public_key_hex,
        signer_address: options.signer_address.clone(),
    })
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct ProofVerificationResult {
    pub valid: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unavailable: Option<bool>,
    #[serde(rename = "expectedRoot")]
    pub expected_root: String,
    #[serde(rename = "computedRoot")]
    pub computed_root: String,
    #[serde(
        default,
        rename = "pqSignatureValid",
        skip_serializing_if = "Option::is_none"
    )]
    pub pq_signature_valid: Option<bool>,
    pub reason: String,
}

/// Port of `verifyNoteAgainstStarknetBatch`.
pub fn verify_note_against_starknet_batch(
    note: &Note,
    batch: &StarknetIntegrityBatch,
    tamper_test_content: Option<&str>,
) -> ProofVerificationResult {
    if note.security.locked == Some(true) {
        return ProofVerificationResult {
            valid: false,
            unavailable: Some(true),
            expected_root: batch.merkle_root.clone(),
            computed_root: "0x0".to_string(),
            pq_signature_valid: None,
            reason: "Open this note on a device that can decrypt it to verify its content."
                .to_string(),
        };
    }
    let proof = batch.proofs.get(&note.id);
    let proof = match proof {
        Some(p) => p,
        None => {
            return ProofVerificationResult {
                valid: false,
                unavailable: None,
                expected_root: batch.merkle_root.clone(),
                computed_root: "0x0".to_string(),
                pq_signature_valid: None,
                reason: "Note is not included in this Starknet Merkle batch.".to_string(),
            };
        }
    };

    let mut candidate_note = note.clone();
    if let Some(tampered) = tamper_test_content {
        candidate_note.content = tampered.to_string();
    }
    let candidate_digest = compute_canonical_note_digest(&candidate_note);

    let mut current = sha256_hex_str(&format!("STARK_LEAF::{}::{candidate_digest}", note.id));
    for sibling in &proof.siblings {
        current = if sibling.position == "left" {
            hash_pair(&sibling.hash, &current)
        } else {
            hash_pair(&current, &sibling.hash)
        };
    }

    let computed_root = format!("0x{current}");
    let merkle_valid = computed_root == batch.merkle_root;

    let mut pq_signature_valid: Option<bool> = None;
    if batch.pq_signature_hex.is_some() && batch.pq_public_key_hex.is_some() {
        pq_signature_valid = Some(verify_merkle_root_slh_dsa_signature(
            &computed_root,
            batch.pq_signature_hex.as_ref().expect("checked above"),
            batch.pq_public_key_hex.as_ref().expect("checked above"),
            batch.sepolia_block_hash.as_deref(),
        ));
    }

    let valid = merkle_valid && pq_signature_valid.unwrap_or(true);

    let reason = if valid {
        if pq_signature_valid == Some(true) {
            "Merkle inclusion proof AND NIST FIPS 205 SLH-DSA post-quantum signature verified bit-for-bit."
        } else {
            "Cryptographic Merkle path matches the anchored Starknet root bit-for-bit."
        }
    } else {
        "Integrity mismatch detected: note content diverged from its anchored Starknet leaf digest and PQ signature."
    };

    ProofVerificationResult {
        valid,
        unavailable: None,
        expected_root: batch.merkle_root.clone(),
        computed_root,
        pq_signature_valid,
        reason: reason.to_string(),
    }
}
