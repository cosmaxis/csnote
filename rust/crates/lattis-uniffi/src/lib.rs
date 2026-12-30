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
    if nonce.len() != BACKUP_NONCE_LEN {
        return Err(LattisError::Backup {
            reason: "Backup nonce has the wrong length.".into(),
        });
    }
    let mut key = derive_backup_key(
        &passphrase,
        &salt,
        envelope.kdf_memory_kib,
        envelope.kdf_iterations,
        envelope.kdf_parallelism,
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
    /// (`tombstones_json`: JSON array of `{"id", "deletedAt"}` rows).
    pub fn load_from_page(&self, tombstones_json: String) -> Result<(), LattisError> {
        let rows: Vec<PageTombstone> = serde_json::from_str(&tombstones_json).map_err(|error| {
            LattisError::Sync {
                reason: format!("Invalid tombstones JSON: {error}"),
            }
        })?;
        let mut guard = self.tombstones.lock().expect("tombstone lock poisoned");
        *guard = rows
            .into_iter()
            .map(|row| Tombstone {
                note_id: row.id,
                deleted_at: row.deleted_at,
            })
            .collect();
        Ok(())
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

/// Row shape of the `tombstones` array in the `GET /api/notes` response.
#[derive(Clone, Debug, Deserialize)]
struct PageTombstone {
    id: String,
    #[serde(rename = "deletedAt", default)]
    deleted_at: i64,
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

/// Minimal `GET /api/notes` page as a client consumes it.
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
struct SyncPage {
    #[serde(default)]
    notes: Vec<serde_json::Value>,
    #[serde(default, rename = "nextCursor")]
    next_cursor: Option<String>,
    #[serde(default, rename = "expiredTrash")]
    expired_trash: Vec<serde_json::Value>,
    #[serde(default)]
    tombstones: Vec<serde_json::Value>,
}

/// Applies a `GET /api/notes` page to a local note list: tombstones (410 /
/// `tombstones[]`, within 90 days) and `expiredTrash` rows are removed from
/// the local set, newer server notes replace local ones, and the next-page
/// cursor is returned (`None` when the last page was reached).
///
/// `local_notes_json` and the returned `remaining_notes_json` are JSON arrays
/// of `Note` (the wire rows the server returns).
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
    let page: SyncPage = serde_json::from_str(&page_json).map_err(|error| LattisError::Sync {
        reason: format!("Invalid sync page JSON: {error}"),
    })?;

    let mut removed: Vec<String> = Vec::new();
    for row in &page.tombstones {
        if let Ok(tombstone) = serde_json::from_value::<PageTombstone>(row.clone()) {
            if !is_tombstone_expired(tombstone.deleted_at, now_ms) {
                removed.push(tombstone.id);
            }
        }
    }
    for row in &page.expired_trash {
        if let Some(id) = row.get("id").and_then(serde_json::Value::as_str) {
            removed.push(id.to_string());
        }
    }
    // Also treat `deletedAt` rows older than the 30-day trash retention as removed.
    let trash_cutoff = now_ms.saturating_sub(TRASH_RETENTION_DAYS as i64 * 86_400_000);
    for row in &page.notes {
        if let Some(deleted_at) = row.get("deletedAt").and_then(serde_json::Value::as_i64) {
            if deleted_at <= trash_cutoff {
                if let Some(id) = row.get("id").and_then(serde_json::Value::as_str) {
                    removed.push(id.to_string());
                }
            }
        }
    }

    let mut remaining: Vec<Note> = local
        .into_iter()
        .filter(|note| !removed.iter().any(|id| id == &note.id))
        .collect();

    for row in &page.notes {
        let Ok(remote) = serde_json::from_value::<Note>(row.clone()) else {
            continue;
        };
        if let Some(deleted_at) = remote.deleted_at {
            if deleted_at <= trash_cutoff {
                continue;
            }
        }
        match remaining.iter_mut().find(|note| note.id == remote.id) {
            Some(existing) => *existing = remote,
            None => remaining.push(remote),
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
        let rows = r#"[
            {"id":"old","deletedAt":1000},
            {"id":"fresh","deletedAt":1700000000000}
        ]"#;
        registry.load_from_page(rows.into()).unwrap();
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
    fn apply_sync_download_prunes_tombstones_and_expired_trash() {
        let now = 1_700_000_000_000i64;
        let mut local = vec![
            make_note("keep", "Keep", "body"),
            make_note("tomb", "Deleted elsewhere", "body"),
            make_note("trash", "Expired trash", "body"),
        ];
        local[2].deleted_at = Some(now - 31 * 86_400_000);
        let remote = make_note("server", "Server note", "from cloud");
        let page = serde_json::json!({
            "notes": [remote],
            "nextCursor": "cursor-2",
            "expiredTrash": [{"id": "trash", "updatedAt": now - 31 * 86_400_000}],
            "tombstones": [{"id": "tomb", "deletedAt": now - 86_400_000}],
        });
        let result = apply_sync_download(note_json(&local), page.to_string(), now).unwrap();
        assert_eq!(result.next_cursor.as_deref(), Some("cursor-2"));
        assert!(result.removed_ids.contains(&"tomb".to_string()));
        assert!(result.removed_ids.contains(&"trash".to_string()));
        let remaining: Vec<Note> = serde_json::from_str(&result.remaining_notes_json).unwrap();
        assert_eq!(remaining.len(), 2);
        assert!(remaining.iter().any(|n| n.id == "keep"));
        assert!(remaining.iter().any(|n| n.id == "server"));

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
    fn digest_and_sha256_helpers() {
        let note = make_note("n1", "Digest", "body");
        let digest = compute_note_digest(serde_json::to_string(&note).unwrap()).unwrap();
        assert_eq!(digest.len(), 64);
        assert_eq!(sha256_hex("abc".into()), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
        assert!(now_millis() > 1_700_000_000_000);
    }
}
