//! `lattis-uniffi` — UniFFI interface over [`lattis_core`] for the native
//! mobile Lattis clients (iOS SwiftUI in `mobile/ios`, Android Kotlin/Compose
//! in `mobile/android`).
//!
//! The Rust types in `lattis-core` mirror the TypeScript contracts in
//! `types.ts`, so most payloads cross the FFI boundary as JSON strings (the
//! same convention as the wasm bindings in `lattis-core/src/wasm.rs`). The
//! objects that hold native handles (search engine, CRDT document, encrypted
//! vault) are exported as UniFFI objects with typed methods.
//!
//! What is exposed:
//! - **Vault keys**: [`generate_vault_keypair`] (ML-KEM-768 + SLH-DSA workspace
//!   key pair, `PqKeyPairMeta` JSON).
//! - **ML-KEM-768 seal/unseal**: [`seal_note`] / [`unseal_note`] plus the raw
//!   KEM primitives [`kem768_encapsulate`] / [`kem768_decapsulate`].
//! - **Encrypted backup export/import**: [`export_backup`] / [`import_backup`]
//!   (Argon2id + XChaCha20-Poly1305 passphrase-encrypted backup of key pair
//!   and notes).
//! - **Local search**: [`SearchEngine`] over BM25F/trigram/fuzzy ranking
//!   ([`lattis_core::search::LattisSearchEngine`]).
//! - **CRDT documents**: [`CrdtDoc`] over Loro.
//! - **Sync v2 client types**: [`SyncVersion`] (`version` + `expectedVersion`
//!   optimism), [`SyncConflict`] (HTTP 409 payload), [`Tombstone`] and the
//!   90-day retention rules ([`TOMBSTONE_RETENTION_DAYS`],
//!   [`is_tombstone_expired`], [`apply_sync_download`]).

use std::sync::{Arc, Mutex};

use chacha20poly1305::aead::{Aead, KeyInit, Payload};
use chacha20poly1305::{XChaCha20Poly1305, XNonce};

use lattis_core::crdt::NoteCrdtDoc;
use lattis_core::pq;
use lattis_core::search::LattisSearchEngine;
use lattis_core::types::{Note, NoteSecurityMeta, PqKeyPairMeta};
use serde::{Deserialize, Serialize};

uniffi::setup_scaffolding!();

/// Errors crossing the FFI boundary. Messages are user-presentable and never
/// contain key material.
///
/// Variants carry one `reason` field: UniFFI 0.33's Kotlin generator emits
/// ambiguous `message` references for enum variants with a `message` field
/// (`FfiConverterString.write(value.message, buf)` collides with
/// `Throwable.message`), so the field is named `reason` instead.
#[derive(Debug, thiserror::Error, uniffi::Error)]
pub enum LattisError {
    #[error("{reason}")]
    InvalidInput { reason: String },
    #[error("{reason}")]
    Crypto { reason: String },
    #[error("{reason}")]
    Backup { reason: String },
    #[error("{reason}")]
    Sync { reason: String },
    #[error("{reason}")]
    Crdt { reason: String },
}

fn crypto_err(error: impl std::fmt::Display) -> LattisError {
    LattisError::Crypto {
        reason: error.to_string(),
    }
}

fn parse_keypair(key_pair_json: &str) -> Result<PqKeyPairMeta, LattisError> {
    serde_json::from_str(key_pair_json).map_err(|error| LattisError::InvalidInput {
        reason: format!("Invalid PqKeyPairMeta JSON: {error}"),
    })
}

fn parse_note(note_json: &str) -> Result<Note, LattisError> {
    serde_json::from_str(note_json).map_err(|error| LattisError::InvalidInput {
        reason: format!("Invalid Note JSON: {error}"),
    })
}

fn parse_security(security_json: &str) -> Result<NoteSecurityMeta, LattisError> {
    serde_json::from_str(security_json).map_err(|error| LattisError::InvalidInput {
        reason: format!("Invalid NoteSecurityMeta JSON: {error}"),
    })
}

// ---------------------------------------------------------------------------
// Vault keys
// ---------------------------------------------------------------------------

/// Generates a fresh ML-KEM-768 + SLH-DSA-SHAKE-128f workspace key pair and
/// returns the `PqKeyPairMeta` JSON. Secret keys stay on the device: store the
/// returned JSON in the iOS Keychain / Android Keystore-backed storage, never
/// in the shared vault document.
#[uniffi::export]
pub fn generate_vault_keypair() -> String {
    serde_json::to_string(&pq::generate_pq_workspace_key_pair())
        .expect("PqKeyPairMeta JSON serialization is infallible")
}

/// Returns `true` when `key_pair_json` carries a FIPS 203 ML-KEM-768 key pair
/// (`kemPublicKeyBase64` / `kemSecretKeyBase64`) that can seal notes.
#[uniffi::export]
pub fn is_fips203_key_pair(key_pair_json: String) -> Result<bool, LattisError> {
    let key_pair = parse_keypair(&key_pair_json)?;
    Ok(pq::is_fips203_key_pair(&key_pair))
}

/// SHA-256 hex fingerprint of the key pair's public key material, as shown in
/// the desktop "Security" panel. Not a secret.
#[uniffi::export]
pub fn key_fingerprint(key_pair_json: String) -> Result<String, LattisError> {
    let key_pair = parse_keypair(&key_pair_json)?;
    Ok(key_pair.public_key_fingerprint)
}

// ---------------------------------------------------------------------------
// ML-KEM-768 seal / unseal
// ---------------------------------------------------------------------------

/// Encapsulates a fresh 32-byte shared secret to an ML-KEM-768 public key
/// (base64, 1,184 bytes). Returns `(ciphertext_base64, shared_secret_base64)`.
/// The shared secret is key material: zeroize it after use.
#[uniffi::export]
pub fn kem768_encapsulate(public_key_base64: String) -> Result<KemEncapsulation, LattisError> {
    let public_key = pq::base64_to_bytes(&public_key_base64).map_err(crypto_err)?;
    let (ciphertext, shared_secret) = pq::kem768_encapsulate(&public_key).map_err(crypto_err)?;
    Ok(KemEncapsulation {
        ciphertext_base64: pq::bytes_to_base64(&ciphertext),
        shared_secret_base64: pq::bytes_to_base64(&shared_secret),
    })
}

/// Decapsulates an ML-KEM-768 ciphertext (base64) with the expanded 2,400-byte
/// secret key (base64). Returns the 32-byte shared secret (base64).
#[uniffi::export]
pub fn kem768_decapsulate(
    ciphertext_base64: String,
    secret_key_base64: String,
) -> Result<String, LattisError> {
    let ciphertext = pq::base64_to_bytes(&ciphertext_base64).map_err(crypto_err)?;
    let secret_key = pq::base64_to_bytes(&secret_key_base64).map_err(crypto_err)?;
    let shared_secret = pq::kem768_decapsulate(&ciphertext, &secret_key).map_err(crypto_err)?;
    Ok(pq::bytes_to_base64(&shared_secret))
}

/// Result of [`kem768_encapsulate`].
#[derive(Clone, Debug, uniffi::Record)]
pub struct KemEncapsulation {
    pub ciphertext_base64: String,
    pub shared_secret_base64: String,
}

/// Seals a note (`Note` JSON) with the workspace key pair (`PqKeyPairMeta`
/// JSON, FIPS 203). Returns the `NoteSecurityMeta` JSON, byte-compatible with
/// `sealNoteWithPqVault` in `core/pqVault.ts`.
#[uniffi::export]
pub fn seal_note(note_json: String, key_pair_json: String) -> Result<String, LattisError> {
    let note = parse_note(&note_json)?;
    let key_pair = parse_keypair(&key_pair_json)?;
    let security = pq::seal_note_with_pq_vault(&note, &key_pair).map_err(crypto_err)?;
    serde_json::to_string(&security).map_err(crypto_err)
}

/// Unseals a note. `security` is the `NoteSecurityMeta` JSON produced by
/// [`seal_note`] or synced from the cloud; returns the sealed plaintext as
/// `title`, `content`, `summary`, `category`, `tags`.
#[uniffi::export]
pub fn unseal_note(
    security_json: String,
    key_pair_json: String,
) -> Result<SealedPlaintext, LattisError> {
    let security = parse_security(&security_json)?;
    let key_pair = parse_keypair(&key_pair_json)?;
    let plaintext = pq::unseal_note_with_pq_vault(&security, &key_pair).map_err(crypto_err)?;
    Ok(SealedPlaintext {
        title: plaintext.title,
        content: plaintext.content,
        summary: plaintext.summary,
        category: plaintext.category,
        tags: plaintext.tags,
    })
}

/// Plaintext recovered by [`unseal_note`].
#[derive(Clone, Debug, uniffi::Record)]
pub struct SealedPlaintext {
    pub title: String,
    pub content: String,
    pub summary: String,
    pub category: String,
    pub tags: Vec<String>,
}

// ---------------------------------------------------------------------------
// Local search (BM25F / trigram / fuzzy)
// ---------------------------------------------------------------------------

/// In-memory BM25F + trigram + fuzzy search engine over the local note set.
#[derive(uniffi::Object)]
pub struct SearchEngine {
    inner: Mutex<LattisSearchEngine>,
}

#[uniffi::export]
impl SearchEngine {
    /// Builds an index over `notes_json` (JSON array of `Note`).
    #[uniffi::constructor]
    pub fn new(notes_json: String) -> Result<Arc<Self>, LattisError> {
        let notes: Vec<Note> = serde_json::from_str(&notes_json).map_err(|error| {
            LattisError::InvalidInput {
                reason: format!("Invalid notes JSON array: {error}"),
            }
        })?;
        Ok(Arc::new(Self {
            inner: Mutex::new(LattisSearchEngine::new(&notes)),
        }))
    }

    /// Replaces the indexed corpus (`notes_json`: JSON array of `Note`).
    pub fn rebuild(&self, notes_json: String) -> Result<(), LattisError> {
        let notes: Vec<Note> = serde_json::from_str(&notes_json).map_err(|error| {
            LattisError::InvalidInput {
                reason: format!("Invalid notes JSON array: {error}"),
            }
        })?;
        self.inner
            .lock()
            .expect("search engine lock poisoned")
            .rebuild(&notes);
        Ok(())
    }

    /// Runs `query` (`cat:`, `tag:`, `is:pinned`, `pq:sealed`, phrases and
    /// fuzzy terms) and returns the ranked `SearchQueryResult` JSON, identical
    /// to the desktop engine.
    pub fn search(&self, query: String, limit: u32) -> Result<String, LattisError> {
        let result = self
            .inner
            .lock()
            .expect("search engine lock poisoned")
            .search(&query, limit as usize);
        serde_json::to_string(&result).map_err(crypto_err)
    }

    /// Number of indexed notes (read from an unranked query result).
    pub fn len(&self) -> u32 {
        let engine = self.inner.lock().expect("search engine lock poisoned");
        engine.search("", 0).total_indexed as u32
    }

    /// `true` when the index is empty.
    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }
}

// ---------------------------------------------------------------------------
// Encrypted backup export / import
// ---------------------------------------------------------------------------

/// Argon2id parameters for backup passphrase derivation (OWASP 2024 baseline:
/// 19 MiB memory, 2 iterations, 1 lane).
const BACKUP_M_COST_KIB: u32 = 19 * 1024;
const BACKUP_T_COST: u32 = 2;
const BACKUP_P_COST: u32 = 1;
const BACKUP_SALT_LEN: usize = 16;
const BACKUP_NONCE_LEN: usize = 24;
const BACKUP_KEY_LEN: usize = 32;

/// Everything that belongs in an encrypted Lattis backup.
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
struct BackupPayload {
    #[serde(rename = "keyPair")]
    key_pair: Option<PqKeyPairMeta>,
    #[serde(default)]
    notes: Vec<Note>,
}

/// Backup envelope stored on disk / in the cloud. Contains no plaintext.
#[derive(Clone, Debug, Serialize, Deserialize)]
struct BackupEnvelope {
    format: String,
    version: u32,
    kdf: String,
    #[serde(rename = "kdfMemoryKiB")]
    kdf_memory_kib: u32,
    #[serde(rename = "kdfIterations")]
    kdf_iterations: u32,
    #[serde(rename = "kdfParallelism")]
    kdf_parallelism: u32,
    salt: String,
    nonce: String,
    ciphertext: String,
}

const BACKUP_FORMAT: &str = "lattis-backup-v1";
const BACKUP_AAD: &[u8] = b"lattis.backup.v1";

fn derive_backup_key(
    passphrase: &str,
    salt: &[u8],
    m_cost: u32,
    t_cost: u32,
    p_cost: u32,
) -> Result<[u8; BACKUP_KEY_LEN], LattisError> {
    if passphrase.chars().count() < 8 {
        return Err(LattisError::Backup {
            reason: "Backup passphrase must be at least 8 characters.".into(),
        });
    }
    let params = argon2::Params::new(m_cost, t_cost, p_cost, Some(BACKUP_KEY_LEN)).map_err(
        |error| LattisError::Backup {
            reason: format!("Invalid backup KDF parameters: {error}"),
        },
    )?;
    let argon = argon2::Argon2::new(argon2::Algorithm::Argon2id, argon2::Version::V0x13, params);
    let mut key = [0u8; BACKUP_KEY_LEN];
    argon
        .hash_password_into(passphrase.as_bytes(), salt, &mut key)
        .map_err(|error| LattisError::Backup {
            reason: format!("Backup key derivation failed: {error}"),
        })?;
    Ok(key)
}

/// Exports an encrypted backup of the key pair and notes. `key_pair_json` may
/// be empty for a notes-only backup. The result is a self-contained JSON
/// envelope encrypted with XChaCha20-Poly1305 under an Argon2id passphrase
/// key; only `encrypted_backup` (the JSON envelope) should be persisted.
#[uniffi::export]
pub fn export_backup(
    passphrase: String,
    key_pair_json: String,
    notes_json: String,
) -> Result<String, LattisError> {
    let key_pair = if key_pair_json.trim().is_empty() {
        None
    } else {
        Some(parse_keypair(&key_pair_json)?)
    };
    let notes: Vec<Note> = serde_json::from_str(&notes_json).map_err(|error| {
        LattisError::InvalidInput {
            reason: format!("Invalid notes JSON array: {error}"),
        }
    })?;
    let payload = BackupPayload { key_pair, notes };
    let plaintext = serde_json::to_vec(&payload).map_err(|error| LattisError::Backup {
        reason: format!("Backup payload serialization failed: {error}"),
    })?;

    let mut salt = [0u8; BACKUP_SALT_LEN];
    let mut nonce = [0u8; BACKUP_NONCE_LEN];
    getrandom::fill(&mut salt).map_err(|error| LattisError::Backup {
        reason: format!("OS randomness unavailable: {error}"),
    })?;
    getrandom::fill(&mut nonce).map_err(|error| LattisError::Backup {
        reason: format!("OS randomness unavailable: {error}"),
    })?;

    let mut key = derive_backup_key(
        &passphrase,
        &salt,
        BACKUP_M_COST_KIB,
        BACKUP_T_COST,
        BACKUP_P_COST,
    )?;
    let cipher = XChaCha20Poly1305::new(&key.into());
    let ciphertext = cipher
        .encrypt(
            XNonce::from_slice(&nonce),
            Payload {
                msg: &plaintext,
                aad: BACKUP_AAD,
            },
        )
        .map_err(|_| LattisError::Backup {
            reason: "Backup encryption failed.".into(),
        })?;
    key.fill(0);

    let envelope = BackupEnvelope {
        format: BACKUP_FORMAT.into(),
        version: 1,
        kdf: "argon2id".into(),
        kdf_memory_kib: BACKUP_M_COST_KIB,
        kdf_iterations: BACKUP_T_COST,
        kdf_parallelism: BACKUP_P_COST,
        salt: pq::bytes_to_base64(&salt),
        nonce: pq::bytes_to_base64(&nonce),
        ciphertext: pq::bytes_to_base64(&ciphertext),
    };
    serde_json::to_string(&envelope).map_err(|error| LattisError::Backup {
        reason: format!("Backup envelope serialization failed: {error}"),
    })
}

/// Decrypts a backup produced by [`export_backup`]. Returns the
/// `BackupContents` (key pair JSON, if present, and notes JSON array).
#[uniffi::export]
pub fn import_backup(passphrase: String, envelope_json: String) -> Result<BackupContents, LattisError> {
    let envelope: BackupEnvelope = serde_json::from_str(&envelope_json).map_err(|error| {
        LattisError::Backup {
            reason: format!("Invalid backup envelope: {error}"),
        }
    })?;
    if envelope.format != BACKUP_FORMAT || envelope.version != 1 {
        return Err(LattisError::Backup {
            reason: "Unsupported backup format or version.".into(),
        });
    }
    if envelope.kdf != "argon2id" {
        return Err(LattisError::Backup {
            reason: "Unsupported backup key derivation.".into(),
        });
    }
    let salt = pq::base64_to_bytes(&envelope.salt).map_err(|error| LattisError::Backup {
        reason: error.to_string(),
    })?;
    let nonce = pq::base64_to_bytes(&envelope.nonce).map_err(|error| LattisError::Backup {
        reason: error.to_string(),
    })?;
    let ciphertext = pq::base64_to_bytes(&envelope.ciphertext).map_err(|error| LattisError::Backup {
        reason: error.to_string(),
    })?;
    if salt.len() != BACKUP_SALT_LEN {
        return Err(LattisError::Backup {
            reason: "Backup salt has the wrong length.".into(),
        });
    }
    if nonce.len() != BACKUP_NONCE_LEN {
        return Err(LattisError::Backup {
            reason: "Backup nonce has the wrong length.".into(),
        });
    }
    // The envelope is untrusted input: never let a crafted file request
    // unbounded Argon2 memory/time (a 32-bit KiB count would be terabytes).
    let (kdf_memory_kib, kdf_iterations, kdf_parallelism) = (
        envelope.kdf_memory_kib,
        envelope.kdf_iterations,
        envelope.kdf_parallelism,
    );
    if !(64..=1_048_576).contains(&kdf_memory_kib)
        || !(1..=32).contains(&kdf_iterations)
        || !(1..=8).contains(&kdf_parallelism)
    {
        return Err(LattisError::Backup {
            reason: "Backup KDF parameters are outside the accepted range.".into(),
        });
    }
    let mut key = derive_backup_key(
        &passphrase,
        &salt,
        kdf_memory_kib,
        kdf_iterations,
        kdf_parallelism,
    )?;
    let cipher = XChaCha20Poly1305::new(&key.into());
    let plaintext = cipher
        .decrypt(
            XNonce::from_slice(&nonce),
            Payload {
                msg: &ciphertext,
                aad: BACKUP_AAD,
            },
        )
        .map_err(|_| LattisError::Backup {
            reason: "Backup passphrase is wrong or the file is corrupt.".into(),
        })?;
    key.fill(0);
    let payload: BackupPayload = serde_json::from_slice(&plaintext).map_err(|error| {
        LattisError::Backup {
            reason: format!("Backup payload is invalid: {error}"),
        }
    })?;
    let key_pair_json = match payload.key_pair {
        Some(key_pair) => Some(
            serde_json::to_string(&key_pair).map_err(|error| LattisError::Backup {
                reason: format!("Key pair serialization failed: {error}"),
            })?,
        ),
        None => None,
    };
    let notes_json = serde_json::to_string(&payload.notes).map_err(|error| LattisError::Backup {
        reason: format!("Notes serialization failed: {error}"),
    })?;
    Ok(BackupContents {
        key_pair_json,
        notes_json,
    })
}

/// Decrypted backup contents.
#[derive(Clone, Debug, uniffi::Record)]
pub struct BackupContents {
    /// `PqKeyPairMeta` JSON, or `None` for a notes-only backup.
    pub key_pair_json: Option<String>,
    /// JSON array of `Note`.
    pub notes_json: String,
}

// ---------------------------------------------------------------------------
// CRDT document
// ---------------------------------------------------------------------------

/// Conflict-free replicated Lattis note document (Loro). Replicas exchange
/// [`CrdtDoc::export_snapshot`] / [`CrdtDoc::export_updates`] and merge with
/// [`CrdtDoc::import`] / [`CrdtDoc::merge_updates_from`].
#[derive(uniffi::Object)]
pub struct CrdtDoc {
    inner: NoteCrdtDoc,
}

#[uniffi::export]
impl CrdtDoc {
    /// Creates an empty document owned by `peer_id` (unique per replica).
    #[uniffi::constructor]
    pub fn new(peer_id: u64) -> Result<Arc<Self>, LattisError> {
        NoteCrdtDoc::new(peer_id)
            .map(|inner| Arc::new(Self { inner }))
            .map_err(|error| LattisError::Crdt {
                reason: error.to_string(),
            })
    }

    /// Creates a document initialized with the given note fields.
    #[uniffi::constructor]
    #[allow(clippy::too_many_arguments)]
    pub fn with_fields(
        peer_id: u64,
        title: String,
        summary: String,
        category: String,
        pinned: bool,
        tags: Vec<String>,
        created_at: i64,
        updated_at: i64,
        content: String,
    ) -> Result<Arc<Self>, LattisError> {
        NoteCrdtDoc::with_fields(
            peer_id,
            &title,
            &summary,
            &category,
            pinned,
            &tags,
            created_at,
            updated_at,
            &content,
        )
        .map(|inner| Arc::new(Self { inner }))
        .map_err(|error| LattisError::Crdt {
            reason: error.to_string(),
        })
    }

    /// Current note state as the deterministic `NoteCrdtState` JSON.
    pub fn state_json(&self) -> String {
        self.inner.state_json()
    }

    pub fn content(&self) -> String {
        self.inner.content()
    }

    pub fn set_content(&self, content: String) -> Result<(), LattisError> {
        self.inner
            .set_content(&content)
            .map_err(|error| LattisError::Crdt {
                reason: error.to_string(),
            })
    }

    pub fn title(&self) -> String {
        self.inner.title()
    }

    pub fn set_title(&self, title: String) -> Result<(), LattisError> {
        self.inner
            .set_title(&title)
            .map_err(|error| LattisError::Crdt {
                reason: error.to_string(),
            })
    }

    pub fn pinned(&self) -> bool {
        self.inner.pinned()
    }

    pub fn set_pinned(&self, pinned: bool) -> Result<(), LattisError> {
        self.inner
            .set_pinned(pinned)
            .map_err(|error| LattisError::Crdt {
                reason: error.to_string(),
            })
    }

    pub fn tags(&self) -> Vec<String> {
        self.inner.tags()
    }

    /// Full document snapshot bytes (state + history).
    pub fn export_snapshot(&self) -> Result<Vec<u8>, LattisError> {
        self.inner
            .export_snapshot()
            .map_err(|error| LattisError::Crdt {
                reason: error.to_string(),
            })
    }

    /// Update bytes since the last export, for incremental sync.
    pub fn export_updates(&self) -> Result<Vec<u8>, LattisError> {
        self.inner
            .export_updates()
            .map_err(|error| LattisError::Crdt {
                reason: error.to_string(),
            })
    }

    /// Imports a snapshot or update blob exported by another replica.
    pub fn import(&self, bytes: Vec<u8>) -> Result<(), LattisError> {
        self.inner
            .import(&bytes)
            .map_err(|error| LattisError::Crdt {
                reason: error.to_string(),
            })
    }
}

// ---------------------------------------------------------------------------
// Sync v2 client types
// ---------------------------------------------------------------------------

/// Tombstones (permanent deletes) are kept for 90 days before the server
/// purges them, so offline devices can prune their local copies.
pub const TOMBSTONE_RETENTION_DAYS: u32 = 90;
/// Trash items are restored for 30 days before they are purged.
pub const TRASH_RETENTION_DAYS: u32 = 30;
/// 90 days in milliseconds.
pub const TOMBSTONE_RETENTION_MS: i64 = TOMBSTONE_RETENTION_DAYS as i64 * 86_400_000;
/// HTTP status for a note permanently deleted on another device.
pub const HTTP_CONFLICT: u16 = 409;
/// HTTP status for a note deleted permanently on another device.
pub const HTTP_GONE: u16 = 410;

/// Tombstone retention in days (90), exported for the mobile shells because
/// UniFFI does not export Rust `const` items directly.
#[uniffi::export]
pub fn tombstone_retention_days() -> u32 {
    TOMBSTONE_RETENTION_DAYS
}

/// Tombstone retention in milliseconds (90 days).
#[uniffi::export]
pub fn tombstone_retention_ms() -> i64 {
    TOMBSTONE_RETENTION_MS
}

/// Trash retention in days (30).
#[uniffi::export]
pub fn trash_retention_days() -> u32 {
    TRASH_RETENTION_DAYS
}

/// HTTP status for a version conflict (409).
#[uniffi::export]
pub fn conflict_status() -> u16 {
    HTTP_CONFLICT
}

/// HTTP status for a permanent delete / tombstone (410).
#[uniffi::export]
pub fn gone_status() -> u16 {
    HTTP_GONE
}

/// Sync version of a note as tracked by the server (`version` column).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, uniffi::Record)]
pub struct SyncVersion {
    /// Version of the note this client last saw: `None` for a new note.
    pub known_version: Option<i64>,
}

/// What a client must send as `expectedVersion` when uploading an existing
/// note. New notes omit `expectedVersion` (`None`).
#[derive(Clone, Debug, PartialEq, Eq, uniffi::Record)]
pub struct ExpectedVersion {
    pub value: Option<i64>,
    /// `true` when the server must check the version and can answer 409.
    pub conditional: bool,
}

impl SyncVersion {
    /// `expectedVersion` to attach to a PUT for a note the client last synced
    /// at `known_version`. `None` means the note is new to this account.
    pub fn expected_version(&self) -> ExpectedVersion {
        ExpectedVersion {
            value: self.known_version,
            conditional: self.known_version.is_some(),
        }
    }
}

/// HTTP 409 response: another device saved a newer version of the note. The
/// server version becomes canonical and a divergent local edit is preserved
/// as a separate conflict copy note.
#[derive(Clone, Debug, PartialEq, uniffi::Record)]
pub struct SyncConflict {
    pub note_id: String,
    /// Server-side version of the note at the time of the conflict.
    pub server_version: i64,
    /// Server-side note JSON (`Note`), when the server returned the canonical
    /// note in the 409 body.
    pub server_note_json: Option<String>,
    /// Message from the server, if any.
    pub message: String,
    /// Suffix for the preserved divergent edit.
    pub conflict_copy_suffix: String,
}

/// A permanently deleted note. The server keeps these for 90 days
/// ([`TOMBSTONE_RETENTION_DAYS`]) so offline devices can prune local copies.
#[derive(Clone, Debug, PartialEq, Eq, uniffi::Record)]
pub struct Tombstone {
    pub note_id: String,
    pub deleted_at: i64,
}

/// The tombstone list returned with the first page of `GET /api/notes` plus
/// the expiry helpers a sync client needs.
#[derive(uniffi::Object)]
pub struct TombstoneRegistry {
    tombstones: Mutex<Vec<Tombstone>>,
}

#[uniffi::export]
impl TombstoneRegistry {
    #[uniffi::constructor]
    pub fn new() -> Arc<Self> {
        Arc::new(Self {
            tombstones: Mutex::new(Vec::new()),
        })
    }

    /// Replaces the registry with the tombstones from the first sync page
    /// (`normalize_sync_page` returns the typed `TombstoneEntry` list; entries
    /// with `kind == "expired_trash"` are ignored).
    pub fn load(&self, entries: Vec<TombstoneEntry>) {
        let mut guard = self.tombstones.lock().expect("tombstone lock poisoned");
        *guard = entries
            .into_iter()
            .filter(|entry| entry.kind == "tombstone")
            .map(|entry| Tombstone {
                note_id: entry.id,
                deleted_at: entry.deleted_at_ms,
            })
            .collect();
    }

    /// `true` when `note_id` was permanently deleted and its tombstone is
    /// still within the 90-day retention window at `now_ms`.
    pub fn is_tombstoned(&self, note_id: String, now_ms: i64) -> bool {
        let guard = self.tombstones.lock().expect("tombstone lock poisoned");
        guard.iter().any(|tombstone| {
            tombstone.note_id == note_id && !is_tombstone_expired(tombstone.deleted_at, now_ms)
        })
    }

    /// All tombstones, including expired ones (the server purges them).
    pub fn tombstones(&self) -> Vec<Tombstone> {
        self.tombstones.lock().expect("tombstone lock poisoned").clone()
    }

    /// Number of tombstones still inside the 90-day window at `now_ms`.
    pub fn active_count(&self, now_ms: i64) -> u32 {
        let guard = self.tombstones.lock().expect("tombstone lock poisoned");
        guard
            .iter()
            .filter(|tombstone| !is_tombstone_expired(tombstone.deleted_at, now_ms))
            .count() as u32
    }
}

/// Normalized tombstone from `GET /api/notes` (`tombstones[]` or `expiredTrash[]`).
#[derive(Clone, Debug, PartialEq, Eq, uniffi::Record)]
pub struct TombstoneEntry {
    pub id: String,
    pub deleted_at_ms: i64,
    /// `"tombstone"` for permanent deletes, `"expired_trash"` for trash rows
    /// past the 30-day window.
    pub kind: String,
    /// For `expired_trash`: the server revision time (`updatedAt`) of the
    /// trashed row. A local copy updated after this instant is a newer restore
    /// or edit and must be kept (mirrors `removeExpiredCloudNotes` in
    /// `core/noteSync.ts`). `None` for tombstones.
    pub revises_at_ms: Option<i64>,
}

/// A downloaded `GET /api/notes` page after wire-to-local normalization.
#[derive(Clone, Debug, uniffi::Record)]
pub struct SyncDownloadPage {
    /// Normalized notes from this page (`Note` JSON array in the local shape).
    pub notes_json: String,
    /// `expiredTrash` entries from the first page (empty on later pages).
    pub expired_trash: Vec<TombstoneEntry>,
    /// `tombstones` entries from the first page (empty on later pages).
    pub tombstones: Vec<TombstoneEntry>,
    /// Cursor for the next page, `None` on the last page.
    pub next_cursor: Option<String>,
}

/// Accepts a millisecond integer or an RFC 3339 timestamp string (the server
/// returns serialized `Date` strings for `createdAt` / `updatedAt` /
/// `deletedAt` / tombstone `deletedAt`).
fn wire_timestamp(value: Option<&serde_json::Value>) -> Option<i64> {
    match value? {
        serde_json::Value::Number(number) => number.as_i64(),
        serde_json::Value::String(text) => parse_rfc3339_millis(text),
        _ => None,
    }
}

/// Minimal RFC 3339 parser for the UTC `...Z` timestamps Postgres returns via
/// `Date.toISOString()`; numeric offsets are applied.
fn parse_rfc3339_millis(raw: &str) -> Option<i64> {
    let bytes = raw.as_bytes();
    if bytes.len() < 20
        || bytes[4] != b'-'
        || bytes[7] != b'-'
        || (bytes[10] != b'T' && bytes[10] != b' ')
        || bytes[13] != b':'
        || bytes[16] != b':'
    {
        return None;
    }
    let parse = |from: usize, to: usize| raw.get(from..to)?.parse::<i64>().ok();
    let year = parse(0, 4)?;
    let month = parse(5, 7)?;
    let day = parse(8, 10)?;
    let hour = parse(11, 13)?;
    let minute = parse(14, 16)?;
    let second = parse(17, 19)?;
    if !(1970..=9999).contains(&year)
        || !(1..=12).contains(&month)
        || !(1..=31).contains(&day)
        || hour > 23
        || minute > 59
        || second > 60
    {
        return None;
    }
    // Days since the Unix epoch (Howard Hinnant's civil calendar algorithm).
    let (mut y, mut m) = (year, month);
    if m <= 2 {
        y -= 1;
        m += 12;
    }
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let doy = (153 * (m - 3) + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + doe - 719_468;
    let mut millis = (((days * 24 + hour) * 60 + minute) * 60 + second) * 1000;
    let mut rest = &raw[19..];
    if let Some(stripped) = rest.strip_prefix('.') {
        let digits: String = stripped.chars().take_while(|c| c.is_ascii_digit()).collect();
        if digits.is_empty() || digits.len() > 9 {
            return None;
        }
        let mut fraction = digits.clone();
        while fraction.len() < 3 {
            fraction.push('0');
        }
        millis += fraction[..3].parse::<i64>().ok()?;
        rest = &stripped[digits.len()..];
    }
    if rest.is_empty() || rest == "Z" || rest == "z" {
        return Some(millis);
    }
    let sign = match rest.as_bytes().first()? {
        b'+' => 1,
        b'-' => -1,
        _ => return None,
    };
    let offset_hours = rest.get(1..3)?.parse::<i64>().ok()?;
    let offset_minutes = rest.get(4..6)?.parse::<i64>().ok()?;
    if offset_hours > 23 || offset_minutes > 59 {
        return None;
    }
    Some(millis - sign * (offset_hours * 3600 + offset_minutes * 60) * 1000)
}

/// Decodes the sealed `lattis-pq-v1:` envelope carried in the wire `content`
/// field into `NoteSecurityMeta` fields (mirrors `decodeSealedNote` in
/// `core/noteSync.ts` and `decode_sealed_note` in `lattis-cli`).
fn decode_wire_envelope(content: &str) -> Option<NoteSecurityMeta> {
    const PREFIX: &str = "lattis-pq-v1:";
    let payload = content.strip_prefix(PREFIX)?;
    let value: serde_json::Value = serde_json::from_str(payload).ok()?;
    let cipher_payload = value.get("cipherPayload")?.as_str()?.to_string();
    let iv_base64 = value.get("ivBase64")?.as_str()?.to_string();
    let kem_ciphertext = value.get("kemCiphertext")?.as_str()?.to_string();
    let kem_key_id = value.get("kemKeyId")?.as_str()?.to_string();
    if cipher_payload.is_empty()
        || iv_base64.is_empty()
        || kem_ciphertext.is_empty()
        || kem_key_id.is_empty()
    {
        return None;
    }
    Some(NoteSecurityMeta {
        sealed: true,
        locked: None,
        cipher_payload: Some(cipher_payload),
        iv_base64: Some(iv_base64),
        kem_ciphertext: Some(kem_ciphertext),
        kem_key_id: Some(kem_key_id),
        content_digest: None,
        merkle_batch_id: value
            .get("merkleBatchId")
            .and_then(serde_json::Value::as_str)
            .map(str::to_string),
        sealed_at: value.get("sealedAt").and_then(serde_json::Value::as_i64),
    })
}

fn parse_wire_category(raw: Option<&str>) -> lattis_core::NoteCategory {
    use lattis_core::NoteCategory;
    match raw {
        Some("Architecture") => NoteCategory::Architecture,
        Some("Tasks") => NoteCategory::Tasks,
        Some("Ideas") => NoteCategory::Ideas,
        Some("Code") => NoteCategory::Code,
        Some("Meetings") => NoteCategory::Meetings,
        Some("Reference") => NoteCategory::Reference,
        _ => NoteCategory::Uncategorized,
    }
}

/// Normalizes one `GET /api/notes` wire row into the local `Note` shape
/// (port of `parseCloudNote` in `core/noteSync.ts`): string timestamps,
/// top-level `version` / `sealed` / `contentDigest`, the sealed
/// `lattis-pq-v1:` envelope in `content`, `contentUnavailable`, and the
/// locked placeholder for sealed notes (plaintext only after [`unseal_note`]).
fn normalize_wire_note(row: &serde_json::Value, now_ms: i64) -> Result<Note, LattisError> {
    let object = row.as_object().ok_or_else(|| LattisError::Sync {
        reason: "Sync row is not a JSON object.".into(),
    })?;
    let id = object
        .get("id")
        .and_then(serde_json::Value::as_str)
        .filter(|id| !id.is_empty())
        .ok_or_else(|| LattisError::Sync {
            reason: "Sync row is missing its id.".into(),
        })?
        .to_string();
    let sealed = object
        .get("sealed")
        .and_then(serde_json::Value::as_bool)
        .unwrap_or(false);
    let content = object
        .get("content")
        .and_then(serde_json::Value::as_str)
        .unwrap_or("");
    let envelope = if sealed {
        decode_wire_envelope(content)
    } else {
        None
    };
    let legacy_unencrypted = sealed
        && envelope.is_none()
        && object
            .get("legacyUnencrypted")
            .and_then(serde_json::Value::as_bool)
            .unwrap_or(false);
    let readable = !sealed || legacy_unencrypted;
    let version = object
        .get("version")
        .and_then(serde_json::Value::as_i64)
        .filter(|version| *version >= 1);

    let title = if readable {
        object
            .get("title")
            .and_then(serde_json::Value::as_str)
            .unwrap_or("")
            .to_string()
    } else {
        "Locked note".to_string()
    };
    let body = if readable {
        content.to_string()
    } else {
        String::new()
    };
    let summary = if readable {
        object
            .get("summary")
            .and_then(serde_json::Value::as_str)
            .unwrap_or("")
            .to_string()
    } else {
        String::new()
    };
    let category = if readable {
        parse_wire_category(object.get("category").and_then(serde_json::Value::as_str))
    } else {
        lattis_core::NoteCategory::Uncategorized
    };
    let tags: Vec<String> = if readable {
        object
            .get("tags")
            .and_then(serde_json::Value::as_array)
            .map(|tags| {
                tags.iter()
                    .filter_map(serde_json::Value::as_str)
                    .take(12)
                    .map(str::to_string)
                    .collect()
            })
            .unwrap_or_default()
    } else {
        Vec::new()
    };
    let ai_status = match object.get("aiStatus").and_then(serde_json::Value::as_str) {
        Some("raw") => "raw",
        Some("pending_review") => "pending_review",
        _ => "organized",
    };
    // A sealed row explicitly marked `legacyUnencrypted` carries readable
    // plaintext (src/db/repository.ts `sealedRowForDownload`); only sealed rows
    // without that marker and without a decodable envelope become placeholders.
    let undecodable_sealed = sealed && envelope.is_none() && !legacy_unencrypted;
    let security = NoteSecurityMeta {
        sealed,
        locked: if !readable || undecodable_sealed { Some(true) } else { None },
        content_digest: if !sealed {
            object
                .get("contentDigest")
                .and_then(serde_json::Value::as_str)
                .map(str::to_string)
        } else {
            None
        },
        ..envelope.unwrap_or_default()
    };
    Ok(Note {
        id,
        title: if undecodable_sealed { "Locked note".to_string() } else { title },
        content: if undecodable_sealed { String::new() } else { body },
        summary,
        category,
        tags,
        pinned: object
            .get("pinned")
            .and_then(serde_json::Value::as_bool)
            .unwrap_or(false),
        created_at: wire_timestamp(object.get("createdAt")).unwrap_or(now_ms),
        updated_at: wire_timestamp(object.get("updatedAt")).unwrap_or(now_ms),
        deleted_at: wire_timestamp(object.get("deletedAt")),
        sort_rank: object.get("sortRank").and_then(serde_json::Value::as_f64),
        sync_version: version,
        sync_account_uid: None,
        sync_content_incomplete: if object
            .get("contentUnavailable")
            .and_then(serde_json::Value::as_bool)
            .unwrap_or(false)
        {
            Some(true)
        } else {
            None
        },
        ai_status: ai_status.to_string(),
        security,
    })
}

fn parse_tombstone_row(row: &serde_json::Value, kind: &str) -> Option<TombstoneEntry> {
    let object = row.as_object()?;
    let id = object.get("id").and_then(serde_json::Value::as_str)?.to_string();
    let deleted_at_ms =
        wire_timestamp(object.get("deletedAt").or_else(|| object.get("updatedAt")))?;
    Some(TombstoneEntry {
        id,
        deleted_at_ms,
        kind: kind.to_string(),
        revises_at_ms: if kind == "expired_trash" {
            wire_timestamp(object.get("updatedAt")).or(Some(deleted_at_ms))
        } else {
            None
        },
    })
}

/// Normalizes one `GET /api/notes` page for the local client: wire rows become
/// local `Note`s (string timestamps, `version`, sealed `lattis-pq-v1:`
/// envelopes) and the first page's `expiredTrash` / `tombstones` rows are
/// returned as typed entries. A malformed note row fails the call with
/// [`LattisError::Sync`] instead of being silently dropped.
#[uniffi::export]
pub fn normalize_sync_page(page_json: String, now_ms: i64) -> Result<SyncDownloadPage, LattisError> {
    let page: serde_json::Value = serde_json::from_str(&page_json).map_err(|error| {
        LattisError::Sync {
            reason: format!("Invalid sync page JSON: {error}"),
        }
    })?;
    let rows = page
        .get("notes")
        .and_then(serde_json::Value::as_array)
        .cloned()
        .unwrap_or_default();
    let mut notes = Vec::with_capacity(rows.len());
    for row in &rows {
        let note = normalize_wire_note(row, now_ms).map_err(|error| LattisError::Sync {
            reason: format!("Malformed sync note row: {error}"),
        })?;
        notes.push(note);
    }
    let expired_trash = page
        .get("expiredTrash")
        .and_then(serde_json::Value::as_array)
        .map(|rows| {
            rows.iter()
                .filter_map(|row| parse_tombstone_row(row, "expired_trash"))
                .collect()
        })
        .unwrap_or_default();
    let tombstones = page
        .get("tombstones")
        .and_then(serde_json::Value::as_array)
        .map(|rows| {
            rows.iter()
                .filter_map(|row| parse_tombstone_row(row, "tombstone"))
                .collect()
        })
        .unwrap_or_default();
    Ok(SyncDownloadPage {
        notes_json: serde_json::to_string(&notes).map_err(|error| LattisError::Sync {
            reason: format!("Notes serialization failed: {error}"),
        })?,
        expired_trash,
        tombstones,
        next_cursor: page
            .get("nextCursor")
            .and_then(serde_json::Value::as_str)
            .filter(|cursor| !cursor.is_empty())
            .map(str::to_string),
    })
}

/// `true` when a tombstone recorded at `deleted_at_ms` is older than the
/// 90-day retention window at `now_ms`.
#[uniffi::export]
pub fn is_tombstone_expired(deleted_at_ms: i64, now_ms: i64) -> bool {
    now_ms.saturating_sub(deleted_at_ms) >= TOMBSTONE_RETENTION_MS
}

/// Classifies an upload HTTP status for sync v2: 2xx is applied, 409 is a
/// version conflict (server note wins), 410 is a permanent delete
/// (tombstone; drop the local note).
#[uniffi::export]
pub fn classify_upload_status(status: u16) -> SyncUploadOutcome {
    if (200..=299).contains(&status) {
        SyncUploadOutcome::Applied
    } else if status == HTTP_CONFLICT {
        SyncUploadOutcome::Conflict
    } else if status == HTTP_GONE {
        SyncUploadOutcome::Tombstoned
    } else if status == 400 || status == 413 {
        SyncUploadOutcome::Rejected
    } else {
        SyncUploadOutcome::Fatal
    }
}

/// Outcome of a single note upload.
#[derive(Clone, Copy, Debug, PartialEq, Eq, uniffi::Enum)]
pub enum SyncUploadOutcome {
    /// 2xx: the note was stored; adopt the returned `version`.
    Applied,
    /// 409: another device saved first; the server note is canonical.
    Conflict,
    /// 410: the note was permanently deleted on another device.
    Tombstoned,
    /// 400/413: the server rejected the note body.
    Rejected,
    /// Any other status: transport or server failure, retry later.
    Fatal,
}

/// A synced note as returned by `GET /api/notes` (sync v2 wire shape).
#[derive(Clone, Debug, PartialEq, uniffi::Record)]
pub struct SyncNote {
    pub id: String,
    /// Server-side version; send it back as `expectedVersion` on the next PUT.
    pub version: Option<i64>,
    pub updated_at: i64,
    /// Canonical JSON of the note (`Note` shape) for a 2xx/POST response.
    pub note_json: String,
}

/// Applies a `GET /api/notes` page to a local note list: wire rows are
/// normalized via [`normalize_sync_page`]; active tombstones (within the
/// 90-day window), `expiredTrash` rows and notes past the 30-day trash window
/// are removed from the local set; newer server notes replace local ones; the
/// next-page cursor is passed through (`None` on the last page).
///
/// `local_notes_json` is a JSON array of local `Note` objects. A malformed
/// server row returns [`LattisError::Sync`] instead of being silently dropped.
#[uniffi::export]
pub fn apply_sync_download(
    local_notes_json: String,
    page_json: String,
    now_ms: i64,
) -> Result<SyncPageResult, LattisError> {
    let local: Vec<Note> = serde_json::from_str(&local_notes_json).map_err(|error| {
        LattisError::InvalidInput {
            reason: format!("Invalid local notes JSON array: {error}"),
        }
    })?;
    let page = normalize_sync_page(page_json, now_ms)?;
    let remote: Vec<Note> = serde_json::from_str(&page.notes_json).map_err(|error| LattisError::Sync {
        reason: format!("Normalized notes failed to decode: {error}"),
    })?;

    let trash_cutoff = now_ms.saturating_sub(TRASH_RETENTION_DAYS as i64 * 86_400_000);
    let mut remaining: Vec<Note> = local;

    // Active tombstones are authoritative regardless of clock skew: the server
    // rejects writes to tombstoned ids with 410 Gone until the 90-day window
    // ends (mirrors `removeTombstonedNotes` in `core/noteSync.ts`).
    let mut removed: Vec<String> = Vec::new();
    let mut tombstoned_ids: std::collections::HashSet<String> = std::collections::HashSet::new();
    for tombstone in &page.tombstones {
        if is_tombstone_expired(tombstone.deleted_at_ms, now_ms) {
            continue;
        }
        tombstoned_ids.insert(tombstone.id.clone());
        let before = remaining.len();
        remaining.retain(|note| note.id != tombstone.id);
        if remaining.len() != before {
            removed.push(tombstone.id.clone());
        }
    }

    // Expired trash: only drop the local copy when it was not updated after the
    // server revision that was trashed (a newer local restore/edit survives).
    let mut expired_cutoff: std::collections::HashMap<&str, i64> = std::collections::HashMap::new();
    for entry in &page.expired_trash {
        let revision = entry.revises_at_ms.unwrap_or(entry.deleted_at_ms);
        expired_cutoff
            .entry(entry.id.as_str())
            .and_modify(|current| *current = (*current).max(revision))
            .or_insert(revision);
    }
    for note in &remote {
        if let Some(deleted_at) = note.deleted_at {
            if deleted_at <= trash_cutoff {
                let revision = expired_cutoff.entry(note.id.as_str()).or_insert(deleted_at);
                *revision = (*revision).max(note.updated_at);
            }
        }
    }
    expired_cutoff.retain(|_, revision| *revision >= 0);
    if !expired_cutoff.is_empty() {
        let before = remaining.len();
        remaining.retain(|note| match expired_cutoff.get(note.id.as_str()) {
            // Keep locally if it is newer than the server revision that expired.
            Some(server_revision) => note.updated_at > *server_revision,
            None => true,
        });
        if remaining.len() != before {
            let kept: std::collections::HashSet<&str> =
                remaining.iter().map(|note| note.id.as_str()).collect();
            for id in expired_cutoff.keys() {
                if !kept.contains(id) && !removed.iter().any(|removed_id| removed_id == id) {
                    removed.push((*id).to_string());
                }
            }
        }
    }

    // Merge downloaded notes: a delayed older revision never rolls back a newer
    // local copy; equal versions merge only when they recover a locked
    // placeholder or a truncated body (mirrors `should_replace_local` /
    // `merge_remote_note` in `lattis-cli` and `mergeRemoteNoteIdempotent` in
    // `core/noteSync.ts`).
    for note in remote {
        // The server's note and tombstone queries run concurrently, so a page
        // can carry a snapshot of a note that was permanently deleted in
        // between; an active tombstone always wins over the snapshot.
        if tombstoned_ids.contains(&note.id) {
            continue;
        }
        if let Some(deleted_at) = note.deleted_at {
            if deleted_at <= trash_cutoff {
                continue;
            }
        }
        match remaining.iter_mut().find(|existing| existing.id == note.id) {
            Some(existing) => {
                if should_replace_local(existing, &note) {
                    *existing = merge_remote_note(existing, note);
                }
            }
            None => remaining.push(note),
        }
    }

    Ok(SyncPageResult {
        remaining_notes_json: serde_json::to_string(&remaining).map_err(|error| {
            LattisError::Sync {
                reason: format!("Notes serialization failed: {error}"),
            }
        })?,
        removed_ids: removed,
        next_cursor: page.next_cursor,
    })
}

/// `true` when the downloaded `remote` note may replace the `local` copy:
/// same note lineage, a higher sync version wins regardless of clock skew, an
/// equal version only when it recovers a locked placeholder or truncated body,
/// and without versions only when the server copy is at least as new.
fn should_replace_local(local: &Note, remote: &Note) -> bool {
    let same_lineage = match (&local.sync_account_uid, &remote.sync_account_uid) {
        (Some(local_uid), Some(remote_uid)) => local_uid == remote_uid,
        _ => true,
    };
    if let (Some(local_version), Some(remote_version)) = (local.sync_version, remote.sync_version) {
        if same_lineage {
            if remote_version < local_version {
                return false;
            }
            if remote_version == local_version {
                let recovers_locked =
                    local.security.locked == Some(true) && remote.security.locked != Some(true);
                let recovers_incomplete = local.sync_content_incomplete == Some(true)
                    && remote.sync_content_incomplete != Some(true);
                return recovers_locked || recovers_incomplete;
            }
            return true;
        }
    }
    remote.updated_at > local.updated_at
}

/// Merges a replacing `remote` note into the `local` copy, keeping the
/// local plaintext when the server row is a locked placeholder for the same
/// sealed envelope or a truncated (`contentUnavailable`) body.
fn merge_remote_note(local: &Note, remote: Note) -> Note {
    let same_envelope = local.security.cipher_payload.is_some()
        && (remote.security.cipher_payload.is_none()
            || (local.security.cipher_payload == remote.security.cipher_payload
                && local.security.iv_base64 == remote.security.iv_base64
                && local.security.kem_ciphertext == remote.security.kem_ciphertext));
    let keep_sealed_content = remote.security.locked == Some(true)
        && local.security.locked != Some(true)
        && local.security.sealed
        && same_envelope;
    let keep_plaintext_body = remote.sync_content_incomplete == Some(true)
        && local.sync_content_incomplete != Some(true)
        && local.security.locked != Some(true);
    if keep_sealed_content || keep_plaintext_body {
        let remote_body_unavailable = (keep_sealed_content
            && remote.security.cipher_payload.is_none())
            || keep_plaintext_body;
        let mut merged = remote;
        merged.title = local.title.clone();
        merged.content = local.content.clone();
        merged.summary = local.summary.clone();
        merged.category = local.category;
        merged.tags = local.tags.clone();
        merged.security = local.security.clone();
        if remote_body_unavailable {
            merged.sync_version = local.sync_version;
            merged.sync_account_uid = local.sync_account_uid.clone();
            merged.sync_content_incomplete = local.sync_content_incomplete;
        }
        return merged;
    }
    remote
}

/// Result of [`apply_sync_download`].
#[derive(Clone, Debug, uniffi::Record)]
pub struct SyncPageResult {
    /// Local notes after removals and server updates (`Note` JSON array).
    pub remaining_notes_json: String,
    /// Note ids removed locally because of tombstones or expired trash.
    pub removed_ids: Vec<String>,
    /// Cursor for the next `GET /api/notes` page, `None` on the last page.
    pub next_cursor: Option<String>,
}

/// Builds the 409 conflict payload for a note whose PUT collided with a newer
/// server version. The server copy becomes canonical and the divergent local
/// edit is preserved as a `" (Conflict Copy)"` note.
#[uniffi::export]
pub fn resolve_conflict(
    note_id: String,
    server_version: i64,
    server_note_json: Option<String>,
    message: String,
) -> SyncConflict {
    SyncConflict {
        note_id,
        server_version,
        server_note_json,
        message,
        conflict_copy_suffix: " (Conflict Copy)".into(),
    }
}

// ---------------------------------------------------------------------------
// Small helpers used by the mobile shells
// ---------------------------------------------------------------------------

/// Current wall-clock time in milliseconds since the Unix epoch.
#[uniffi::export]
pub fn now_millis() -> i64 {
    pq::now_millis()
}

/// SHA-256 hex digest of a UTF-8 string.
#[uniffi::export]
pub fn sha256_hex(input: String) -> String {
    pq::sha256_hex_str(&input)
}

/// Canonical digest of a note (`SHA-256("LATTIS_LEAF_V1::" || canonicalJSON)`).
#[uniffi::export]
pub fn compute_note_digest(note_json: String) -> Result<String, LattisError> {
    let note = parse_note(&note_json)?;
    Ok(pq::compute_canonical_note_digest(&note))
}

#[cfg(test)]
mod tests {
    use super::*;
    use lattis_core::types::NoteCategory;

    fn make_note(id: &str, title: &str, content: &str) -> Note {
        Note {
            id: id.to_string(),
            title: title.to_string(),
            content: content.to_string(),
            summary: String::new(),
            category: NoteCategory::Uncategorized,
            tags: Vec::new(),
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

    fn note_json(notes: &[Note]) -> String {
        serde_json::to_string(notes).unwrap()
    }

    #[test]
    fn vault_keypair_generation_is_fips203() {
        let key_pair_json = generate_vault_keypair();
        assert!(is_fips203_key_pair(key_pair_json.clone()).unwrap());
        let fingerprint = key_fingerprint(key_pair_json.clone()).unwrap();
        assert!(!fingerprint.is_empty());
        // The key pair carries secret material only inside the JSON that the
        // caller stores in Keychain / Keystore.
        let value: serde_json::Value = serde_json::from_str(&key_pair_json).unwrap();
        assert!(value.get("kemSecretKeyBase64").is_some());
        assert!(value.get("slhSecretKeyHex").is_some());
    }

    #[test]
    fn kem768_encapsulate_decapsulate_roundtrip() {
        let key_pair_json = generate_vault_keypair();
        let key_pair: PqKeyPairMeta = serde_json::from_str(&key_pair_json).unwrap();
        let encapsulation = kem768_encapsulate(key_pair.kem_public_key_base64.clone().unwrap()).unwrap();
        let shared = kem768_decapsulate(
            encapsulation.ciphertext_base64,
            key_pair.kem_secret_key_base64.clone().unwrap(),
        )
        .unwrap();
        assert_eq!(shared, encapsulation.shared_secret_base64);
    }

    #[test]
    fn seal_and_unseal_roundtrip() {
        let key_pair_json = generate_vault_keypair();
        let mut note = make_note("note-1", "Quarterly plan", "Ship the mobile shell");
        note.summary = "Roadmap".into();
        note.category = NoteCategory::Tasks;
        note.tags = vec!["mobile".into(), "pq".into()];
        let security_json = seal_note(note_json(&[note.clone()]).trim_start_matches('[').trim_end_matches(']').to_string(), key_pair_json.clone()).unwrap();
        let security: serde_json::Value = serde_json::from_str(&security_json).unwrap();
        assert_eq!(security["sealed"], true);
        assert!(security["kemCiphertext"].as_str().unwrap().starts_with("mlkem768.fips203."));
        let plaintext = unseal_note(security_json, key_pair_json).unwrap();
        assert_eq!(plaintext.title, "Quarterly plan");
        assert_eq!(plaintext.content, "Ship the mobile shell");
        assert_eq!(plaintext.summary, "Roadmap");
        assert_eq!(plaintext.category, "Tasks");
        assert_eq!(plaintext.tags, vec!["mobile".to_string(), "pq".to_string()]);
    }

    #[test]
    fn unseal_with_wrong_key_fails() {
        let key_pair_json = generate_vault_keypair();
        let note_json_str = serde_json::to_string(&make_note("note-1", "T", "C")).unwrap();
        let security_json = seal_note(note_json_str, key_pair_json).unwrap();
        let other_key = generate_vault_keypair();
        let error = unseal_note(security_json, other_key).unwrap_err();
        assert!(matches!(error, LattisError::Crypto { .. }));
    }

    #[test]
    fn encrypted_backup_roundtrip_and_wrong_passphrase() {
        let key_pair_json = generate_vault_keypair();
        let notes = vec![
            make_note("n1", "Backup me", "secret body"),
            make_note("n2", "Second", "more"),
        ];
        let envelope = export_backup(
            "correct horse battery".into(),
            key_pair_json.clone(),
            note_json(&notes),
        )
        .unwrap();
        assert!(!envelope.contains("Backup me"));
        assert!(!envelope.contains("secret body"));
        assert!(!envelope.contains("kemSecretKeyBase64"));
        let contents = import_backup("correct horse battery".into(), envelope.clone()).unwrap();
        assert_eq!(contents.key_pair_json.as_deref(), Some(key_pair_json.as_str()));
        let restored: Vec<Note> = serde_json::from_str(&contents.notes_json).unwrap();
        assert_eq!(restored, notes);

        let wrong = import_backup("wrong passphrase".into(), envelope).unwrap_err();
        assert!(matches!(wrong, LattisError::Backup { .. }));
    }

    #[test]
    fn notes_only_backup_omits_keypair() {
        let envelope = export_backup(
            "long enough pass".into(),
            String::new(),
            note_json(&[make_note("n1", "Note", "Body")]),
        )
        .unwrap();
        let contents = import_backup("long enough pass".into(), envelope).unwrap();
        assert!(contents.key_pair_json.is_none());
        let restored: Vec<Note> = serde_json::from_str(&contents.notes_json).unwrap();
        assert_eq!(restored.len(), 1);
    }

    #[test]
    fn short_passphrase_is_rejected() {
        let error = export_backup("short".into(), String::new(), "[]".into()).unwrap_err();
        assert!(matches!(error, LattisError::Backup { .. }));
    }

    #[test]
    fn search_engine_ranks_bm25f_and_operators() {
        let mut a = make_note("a", "Rust mobile bindings", "UniFFI generates Swift and Kotlin bindings");
        a.category = NoteCategory::Architecture;
        a.tags = vec!["rust".into()];
        let mut b = make_note("b", "Grocery list", "milk and bread");
        b.category = NoteCategory::Tasks;
        let notes = vec![a, b];
        let engine = SearchEngine::new(note_json(&notes)).unwrap();
        assert_eq!(engine.len(), 2);
        assert!(!engine.is_empty());

        let result_json = engine.search("uniffi".into(), 10).unwrap();
        let result: serde_json::Value = serde_json::from_str(&result_json).unwrap();
        let hits = result["hits"].as_array().unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0]["note"]["id"], "a");

        let operator_json = engine.search("cat:Architecture tag:rust".into(), 10).unwrap();
        let operator: serde_json::Value = serde_json::from_str(&operator_json).unwrap();
        assert_eq!(operator["hits"][0]["note"]["id"], "a");
        assert_eq!(operator["hits"].as_array().unwrap().len(), 1);

        // Rebuild with an empty corpus empties the index.
        engine.rebuild("[]".into()).unwrap();
        assert_eq!(engine.len(), 0);
        assert!(engine.is_empty());
    }

    #[test]
    fn crdt_docs_merge_to_same_state() {
        let a = CrdtDoc::with_fields(
            1,
            "Title".into(),
            String::new(),
            "Notes".into(),
            false,
            vec![],
            1_700_000_000_000,
            1_700_000_000_000,
            "".into(),
        )
        .unwrap();
        let b = CrdtDoc::new(2).unwrap();
        a.set_content("hello".into()).unwrap();
        let updates_a = a.export_updates().unwrap();
        b.import(updates_a).unwrap();
        b.set_title("Changed on device B".into()).unwrap();
        b.set_pinned(true).unwrap();
        let updates_b = b.export_updates().unwrap();
        a.import(updates_b).unwrap();
        let state_a: serde_json::Value = serde_json::from_str(&a.state_json()).unwrap();
        let state_b: serde_json::Value = serde_json::from_str(&b.state_json()).unwrap();
        assert_eq!(state_a, state_b);
        assert_eq!(state_a["content"], "hello");
        assert_eq!(state_a["title"], "Changed on device B");
        assert_eq!(state_a["pinned"], true);
    }

    #[test]
    fn sync_v2_upload_status_classification() {
        assert_eq!(classify_upload_status(200), SyncUploadOutcome::Applied);
        assert_eq!(classify_upload_status(201), SyncUploadOutcome::Applied);
        assert_eq!(classify_upload_status(409), SyncUploadOutcome::Conflict);
        assert_eq!(classify_upload_status(410), SyncUploadOutcome::Tombstoned);
        assert_eq!(classify_upload_status(400), SyncUploadOutcome::Rejected);
        assert_eq!(classify_upload_status(413), SyncUploadOutcome::Rejected);
        assert_eq!(classify_upload_status(500), SyncUploadOutcome::Fatal);
        assert_eq!(conflict_status(), 409);
        assert_eq!(gone_status(), 410);
    }

    #[test]
    fn sync_version_expected_version_is_conditional_only_when_known() {
        let new_note = SyncVersion { known_version: None };
        assert!(!new_note.expected_version().conditional);
        assert_eq!(new_note.expected_version().value, None);
        let synced = SyncVersion { known_version: Some(7) };
        let expected = synced.expected_version();
        assert!(expected.conditional);
        assert_eq!(expected.value, Some(7));
    }

    #[test]
    fn tombstones_have_90_day_retention() {
        assert_eq!(tombstone_retention_days(), 90);
        assert_eq!(tombstone_retention_ms(), 90 * 86_400_000);
        assert_eq!(trash_retention_days(), 30);
        let deleted_at = 1_700_000_000_000;
        assert!(!is_tombstone_expired(deleted_at, deleted_at + 89 * 86_400_000));
        assert!(is_tombstone_expired(deleted_at, deleted_at + 90 * 86_400_000));
    }

    #[test]
    fn tombstone_registry_loads_page_and_filters_expired() {
        let registry = TombstoneRegistry::new();
        let page = serde_json::json!({
            "notes": [],
            "tombstones": [
                {"id": "old", "deletedAt": "1970-01-01T00:00:01.000Z"},
                {"id": "fresh", "deletedAt": "2023-11-14T22:13:20.000Z"}
            ]
        });
        let normalized = normalize_sync_page(page.to_string(), 1_700_000_000_000).unwrap();
        assert_eq!(normalized.tombstones.len(), 2);
        assert_eq!(normalized.tombstones[1].deleted_at_ms, 1_700_000_000_000);
        registry.load(normalized.tombstones);
        let now = 1_700_000_000_000 + 10 * 86_400_000;
        assert_eq!(registry.tombstones().len(), 2);
        assert_eq!(registry.active_count(now), 1);
        assert!(registry.is_tombstoned("fresh".into(), now));
        assert!(!registry.is_tombstoned("old".into(), now));
        let later = 1_700_000_000_000 + 91 * 86_400_000;
        assert_eq!(registry.active_count(later), 0);
        assert!(!registry.is_tombstoned("fresh".into(), later));
    }

    #[test]
    fn normalize_sync_page_converts_server_wire_rows() {
        // Shape returned by server.ts / src/db/repository.ts: string dates,
        // top-level version/sealed/contentDigest, sealed lattis-pq-v1: content.
        let now = 1_700_000_000_000i64;
        let envelope = serde_json::json!({
            "sealed": true,
            "cipherPayload": "AAAA",
            "ivBase64": "BBBB",
            "kemCiphertext": "mlkem768.fips203.CCCC",
            "kemKeyId": "kem768_test"
        });
        let page = serde_json::json!({
            "notes": [
                {
                    "id": "plain-1", "title": "Plain", "content": "body", "summary": "sum",
                    "category": "Tasks", "tags": ["a"], "pinned": true,
                    "createdAt": "2023-11-14T22:13:20.000Z", "updatedAt": "2023-11-14T22:13:20.000Z",
                    "version": 4, "sealed": false, "contentDigest": "abc", "aiStatus": "raw"
                },
                {
                    "id": "sealed-1", "title": "should not leak", "content": format!("lattis-pq-v1:{}", envelope),
                    "summary": "", "category": "Uncategorized", "tags": [], "pinned": false,
                    "createdAt": "2023-11-14T22:13:20.000Z", "updatedAt": "2023-11-14T22:13:20.000Z",
                    "version": 2, "sealed": true, "contentUnavailable": false, "aiStatus": "organized"
                }
            ],
            "expiredTrash": [{"id": "gone", "updatedAt": "2023-09-01T00:00:00.000Z"}],
            "tombstones": [{"id": "tomb", "deletedAt": "2023-12-01T00:00:00.000Z"}],
            "nextCursor": "cursor-2"
        });
        let normalized = normalize_sync_page(page.to_string(), now).unwrap();
        assert_eq!(normalized.next_cursor.as_deref(), Some("cursor-2"));
        let notes: Vec<Note> = serde_json::from_str(&normalized.notes_json).unwrap();
        assert_eq!(notes.len(), 2);
        assert_eq!(notes[0].id, "plain-1");
        assert_eq!(notes[0].created_at, now);
        assert_eq!(notes[0].sync_version, Some(4));
        assert_eq!(notes[0].category, NoteCategory::Tasks);
        assert_eq!(notes[0].ai_status, "raw");
        assert_eq!(notes[0].security.content_digest.as_deref(), Some("abc"));

        let sealed = &notes[1];
        assert_eq!(sealed.id, "sealed-1");
        assert_eq!(sealed.title, "Locked note");
        assert_eq!(sealed.content, "");
        assert_eq!(sealed.sync_version, Some(2));
        assert!(sealed.security.sealed);
        assert_eq!(sealed.security.locked, Some(true));
        assert_eq!(sealed.security.kem_key_id.as_deref(), Some("kem768_test"));
        assert_eq!(sealed.security.cipher_payload.as_deref(), Some("AAAA"));
        assert_eq!(sealed.security.iv_base64.as_deref(), Some("BBBB"));

        assert_eq!(normalized.expired_trash.len(), 1);
        assert_eq!(normalized.expired_trash[0].id, "gone");
        assert_eq!(normalized.expired_trash[0].kind, "expired_trash");
        assert!(normalized.expired_trash[0].revises_at_ms.is_some());
        assert_eq!(normalized.tombstones.len(), 1);
        assert_eq!(normalized.tombstones[0].id, "tomb");
        assert_eq!(normalized.tombstones[0].deleted_at_ms, 1_701_388_800_000);
        assert!(normalized.tombstones[0].revises_at_ms.is_none());
    }

    #[test]
    fn apply_sync_download_never_rolls_back_a_newer_local_revision() {
        let now = 1_700_000_000_000i64;
        let mut local = make_note("n1", "Local newer", "edited locally");
        local.sync_version = Some(5);
        local.updated_at = now;
        let page = serde_json::json!({
            "notes": [{
                "id": "n1", "title": "Old server", "content": "stale", "summary": "",
                "category": "Uncategorized", "tags": [], "pinned": false,
                "createdAt": "2023-11-14T22:13:20.000Z", "updatedAt": "2023-11-14T22:13:20.000Z",
                "version": 4, "sealed": false, "aiStatus": "organized"
            }]
        });
        let result = apply_sync_download(note_json(&[local.clone()]), page.to_string(), now).unwrap();
        let remaining: Vec<Note> = serde_json::from_str(&result.remaining_notes_json).unwrap();
        assert_eq!(remaining.len(), 1);
        assert_eq!(remaining[0].title, "Local newer");
        assert_eq!(remaining[0].sync_version, Some(5));

        // A higher server version does replace the local copy.
        let newer_page = serde_json::json!({
            "notes": [{
                "id": "n1", "title": "Server v6", "content": "fresh", "summary": "",
                "category": "Uncategorized", "tags": [], "pinned": false,
                "createdAt": "2023-11-14T22:13:20.000Z", "updatedAt": "2023-11-14T22:13:20.000Z",
                "version": 6, "sealed": false, "aiStatus": "organized"
            }]
        });
        let replaced = apply_sync_download(note_json(&[local]), newer_page.to_string(), now).unwrap();
        let replaced_notes: Vec<Note> = serde_json::from_str(&replaced.remaining_notes_json).unwrap();
        assert_eq!(replaced_notes[0].title, "Server v6");
        assert_eq!(replaced_notes[0].sync_version, Some(6));
    }

    #[test]
    fn apply_sync_download_tombstone_wins_over_a_snapshot_in_the_same_page() {
        let now = 1_700_000_000_000i64;
        let local = make_note("doomed", "Doomed", "body");
        let page = serde_json::json!({
            "notes": [{
                "id": "doomed", "title": "Doomed", "content": "body", "summary": "",
                "category": "Uncategorized", "tags": [], "pinned": false,
                "createdAt": "2023-11-14T22:13:20.000Z", "updatedAt": "2023-11-14T22:13:20.000Z",
                "version": 7, "sealed": false, "aiStatus": "organized"
            }],
            "tombstones": [{"id": "doomed", "deletedAt": "2023-12-29T00:00:00.000Z"}]
        });
        let result = apply_sync_download(note_json(&[local]), page.to_string(), now).unwrap();
        let remaining: Vec<Note> = serde_json::from_str(&result.remaining_notes_json).unwrap();
        assert!(remaining.iter().all(|note| note.id != "doomed"), "tombstoned note must not be resurrected");
        assert!(result.removed_ids.contains(&"doomed".to_string()));
    }

    #[test]
    fn apply_sync_download_keeps_complete_local_body_across_repeated_unavailable_rows() {
        let now = 1_700_000_000_000i64;
        let mut local = make_note("n1", "Complete", "full body");
        local.sync_version = Some(2);
        let unavailable_page = serde_json::json!({
            "notes": [{
                "id": "n1", "title": "Complete", "content": "", "summary": "",
                "category": "Uncategorized", "tags": [], "pinned": false,
                "createdAt": "2023-11-14T22:13:20.000Z", "updatedAt": "2023-11-14T22:13:20.000Z",
                "version": 3, "sealed": false, "contentUnavailable": true, "aiStatus": "organized"
            }]
        });
        let first = apply_sync_download(note_json(&[local]), unavailable_page.to_string(), now).unwrap();
        let after_first: Vec<Note> = serde_json::from_str(&first.remaining_notes_json).unwrap();
        assert_eq!(after_first[0].content, "full body");
        assert_eq!(after_first[0].sync_version, Some(2));
        assert_ne!(after_first[0].sync_content_incomplete, Some(true));
        // A second download of the same unavailable revision must keep the body too.
        let second = apply_sync_download(first.remaining_notes_json, unavailable_page.to_string(), now).unwrap();
        let after_second: Vec<Note> = serde_json::from_str(&second.remaining_notes_json).unwrap();
        assert_eq!(after_second[0].content, "full body");
    }

    #[test]
    fn apply_sync_download_keeps_newer_local_restore_over_expired_trash() {
        let now = 1_700_000_000_000i64;
        let server_revision = parse_rfc3339_millis("2023-10-01T00:00:00.000Z").unwrap();
        // Local copy restored/edited after the server trashed it -> keep.
        let mut restored = make_note("restored", "Restored", "new edit");
        restored.updated_at = server_revision + 86_400_000;
        // Local copy untouched since before the server trashed it -> drop.
        let mut stale = make_note("stale", "Old", "old");
        stale.updated_at = server_revision - 86_400_000;
        let page = serde_json::json!({
            "notes": [],
            "expiredTrash": [
                {"id": "restored", "updatedAt": "2023-10-01T00:00:00.000Z"},
                {"id": "stale", "updatedAt": "2023-10-01T00:00:00.000Z"}
            ]
        });
        let result = apply_sync_download(note_json(&[restored, stale]), page.to_string(), now).unwrap();
        let remaining: Vec<Note> = serde_json::from_str(&result.remaining_notes_json).unwrap();
        assert_eq!(remaining.len(), 1);
        assert_eq!(remaining[0].id, "restored");
        assert!(result.removed_ids.contains(&"stale".to_string()));
        assert!(!result.removed_ids.contains(&"restored".to_string()));
    }

    #[test]
    fn normalize_sync_page_keeps_legacy_unencrypted_plaintext_readable() {
        let page = serde_json::json!({
            "notes": [{
                "id": "legacy-1", "title": "Legacy plaintext", "content": "still readable",
                "summary": "s", "category": "Notes", "tags": ["old"], "pinned": false,
                "createdAt": "2023-11-14T22:13:20.000Z", "updatedAt": "2023-11-14T22:13:20.000Z",
                "version": 1, "sealed": true, "legacyUnencrypted": true, "aiStatus": "organized"
            }]
        });
        let normalized = normalize_sync_page(page.to_string(), 1_700_000_000_000).unwrap();
        let notes: Vec<Note> = serde_json::from_str(&normalized.notes_json).unwrap();
        assert_eq!(notes.len(), 1);
        assert_eq!(notes[0].title, "Legacy plaintext");
        assert_eq!(notes[0].content, "still readable");
        assert_eq!(notes[0].summary, "s");
        assert_eq!(notes[0].tags, vec!["old".to_string()]);
        assert!(notes[0].security.sealed);
        assert_ne!(notes[0].security.locked, Some(true));
    }

    #[test]
    fn normalize_sync_page_rejects_malformed_rows_instead_of_dropping_them() {
        let page = serde_json::json!({"notes": [{"title": "no id"}]});
        let error = normalize_sync_page(page.to_string(), 1_700_000_000_000).unwrap_err();
        assert!(matches!(error, LattisError::Sync { .. }));
        let not_json = normalize_sync_page("not json".into(), 0).unwrap_err();
        assert!(matches!(not_json, LattisError::Sync { .. }));
    }

    #[test]
    fn apply_sync_download_prunes_tombstones_and_expired_trash() {
        let now = 1_700_000_000_000i64;
        let old_revision = parse_rfc3339_millis("2023-10-01T00:00:00.000Z").unwrap();
        let mut local = vec![
            make_note("keep", "Keep", "body"),
            make_note("tomb", "Deleted elsewhere", "body"),
            make_note("trash", "Expired trash", "body"),
        ];
        local[2].deleted_at = Some(now - 31 * 86_400_000);
        local[2].updated_at = old_revision - 86_400_000;
        let page = serde_json::json!({
            "notes": [{
                "id": "server", "title": "Server note", "content": "from cloud", "summary": "",
                "category": "Ideas", "tags": [], "pinned": false,
                "createdAt": "2023-11-14T22:13:20.000Z", "updatedAt": "2023-11-14T22:13:20.000Z",
                "version": 3, "sealed": false, "aiStatus": "organized"
            }],
            "nextCursor": "cursor-2",
            "expiredTrash": [{"id": "trash", "updatedAt": "2023-10-01T00:00:00.000Z"}],
            "tombstones": [{"id": "tomb", "deletedAt": "2023-12-29T00:00:00.000Z"}],
        });
        let result = apply_sync_download(note_json(&local), page.to_string(), now).unwrap();
        assert_eq!(result.next_cursor.as_deref(), Some("cursor-2"));
        assert!(result.removed_ids.contains(&"tomb".to_string()));
        assert!(result.removed_ids.contains(&"trash".to_string()));
        let remaining: Vec<Note> = serde_json::from_str(&result.remaining_notes_json).unwrap();
        assert_eq!(remaining.len(), 2);
        assert!(remaining.iter().any(|n| n.id == "keep"));
        let server = remaining.iter().find(|n| n.id == "server").unwrap();
        assert_eq!(server.sync_version, Some(3));

        let last_page = serde_json::json!({"notes": []});
        let last = apply_sync_download(result.remaining_notes_json, last_page.to_string(), now).unwrap();
        assert!(last.next_cursor.is_none());
    }

    #[test]
    fn conflict_payload_preserves_server_version_and_suffix() {
        let conflict = resolve_conflict(
            "n1".into(),
            12,
            Some(serde_json::to_string(&make_note("n1", "Server", "copy")).unwrap()),
            "This note was updated on another device.".into(),
        );
        assert_eq!(conflict.note_id, "n1");
        assert_eq!(conflict.server_version, 12);
        assert_eq!(conflict.conflict_copy_suffix, " (Conflict Copy)");
        assert!(conflict.server_note_json.is_some());
    }

    #[test]
    fn import_backup_rejects_bad_salt_and_unbounded_kdf_parameters() {
        let envelope = export_backup(
            "long enough pass".into(),
            String::new(),
            note_json(&[make_note("n1", "Note", "Body")]),
        )
        .unwrap();
        let mut value: serde_json::Value = serde_json::from_str(&envelope).unwrap();
        let original_salt = value["salt"].as_str().unwrap().to_string();
        value["salt"] = serde_json::Value::String("AAAA".into());
        let error = import_backup("long enough pass".into(), value.to_string()).unwrap_err();
        assert!(matches!(error, LattisError::Backup { .. }));
        value["salt"] = serde_json::Value::String(original_salt);
        value["kdfMemoryKiB"] = serde_json::json!(4_000_000_000u32);
        let error = import_backup("long enough pass".into(), value.to_string()).unwrap_err();
        assert!(matches!(error, LattisError::Backup { .. }));
        value["kdfMemoryKiB"] = serde_json::json!(19 * 1024);
        value["kdfIterations"] = serde_json::json!(0);
        let error = import_backup("long enough pass".into(), value.to_string()).unwrap_err();
        assert!(matches!(error, LattisError::Backup { .. }));
    }

    #[test]
    fn digest_and_sha256_helpers() {
        let note = make_note("n1", "Digest", "body");
        let digest = compute_note_digest(serde_json::to_string(&note).unwrap()).unwrap();
        assert_eq!(digest.len(), 64);
        assert_eq!(sha256_hex("abc".into()), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
        assert!(now_millis() > 1_700_000_000_000);
    }
}
