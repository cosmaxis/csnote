use aes_gcm::aead::{Aead, KeyInit, Payload};
use aes_gcm::{Aes256Gcm, Nonce};
use lattis_core::pq::{generate_pq_workspace_key_pair, sha256_hex};
use lattis_core::{Note, PqKeyPairMeta, StarknetIntegrityBatch};
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use zeroize::Zeroize;

use crate::error::{CliError, Result};

const KEYRING_SERVICE: &str = "com.cosmaxis.lattis";
const MASTER_KEY_ACCOUNT: &str = "vault-master-key";
const SYNC_TOKEN_ACCOUNT: &str = "sync-bearer-token";
const FILE_MAGIC: &[u8; 8] = b"LATTISV1";
const MASTER_KEY_FILE: &str = "vault.key";
const KEYPAIR_FILE: &str = "keypair.secret";
const SYNC_STATE_FILE: &str = "sync-state.secret";
const AI_QUEUE_FILE: &str = "ai-queue.secret";
const SYNC_TOKEN_FILE: &str = "sync-token.secret";

const AAD_NOTE: &[u8] = b"lattis-note-v1";
const AAD_KEYPAIR: &[u8] = b"lattis-keypair-v1";
const AAD_SYNC_STATE: &[u8] = b"lattis-sync-state-v1";
const AAD_AI_QUEUE: &[u8] = b"lattis-ai-queue-v1";
const AAD_BATCH: &[u8] = b"lattis-starknet-batch-v1";
const AAD_SYNC_TOKEN: &[u8] = b"lattis-sync-token-v1";

type GcmNonce = Nonce<aes_gcm::aes::cipher::consts::U12>;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum KeyStorage {
    Keychain,
    File,
}

impl KeyStorage {
    pub fn label(self) -> &'static str {
        match self {
            Self::Keychain => "os-keychain",
            Self::File => "0600-file-fallback",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TokenStorage {
    Keychain,
    EncryptedFile,
}

impl TokenStorage {
    pub fn label(self) -> &'static str {
        match self {
            Self::Keychain => "os-keychain",
            Self::EncryptedFile => "encrypted-file-fallback",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TokenSource {
    Environment,
    Keychain,
    EncryptedFile,
}

impl TokenSource {
    pub fn label(self) -> &'static str {
        match self {
            Self::Environment => "LATTIS_SYNC_TOKEN",
            Self::Keychain => "os-keychain",
            Self::EncryptedFile => "encrypted-file-fallback",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ResolvedToken {
    pub token: String,
    pub source: TokenSource,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct VaultNoteRecord {
    #[serde(rename = "schemaVersion")]
    pub schema_version: u32,
    pub note: Note,
    #[serde(rename = "pendingUpload", default)]
    pub pending_upload: bool,
}

impl VaultNoteRecord {
    pub fn new(note: Note, pending_upload: bool) -> Self {
        Self {
            schema_version: 1,
            note,
            pending_upload,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct LocalSyncState {
    #[serde(rename = "deviceId")]
    pub device_id: String,
    #[serde(
        rename = "lastSyncAt",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    pub last_sync_at: Option<i64>,
}

impl LocalSyncState {
    fn new() -> Self {
        Self {
            device_id: format!("lattis-cli-{}", random_hex(8)),
            last_sync_at: None,
        }
    }
}

pub struct Vault {
    root: PathBuf,
    master_key: [u8; 32],
    key_storage: KeyStorage,
}

impl Drop for Vault {
    fn drop(&mut self) {
        self.master_key.zeroize();
    }
}

impl Vault {
    pub fn open_default() -> Result<Self> {
        Self::open_at(default_config_dir()?)
    }

    pub fn open_at(root: PathBuf) -> Result<Self> {
        prepare_private_directory(&root)?;
        prepare_private_directory(&root.join("notes"))?;
        prepare_private_directory(&root.join("batches"))?;
        let (master_key, key_storage) = load_or_create_master_key(&root)?;
        Ok(Self {
            root,
            master_key,
            key_storage,
        })
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    pub fn key_storage(&self) -> KeyStorage {
        self.key_storage
    }

    fn notes_dir(&self) -> PathBuf {
        self.root.join("notes")
    }

    fn batches_dir(&self) -> PathBuf {
        self.root.join("batches")
    }

    fn note_path(&self, note_id: &str) -> PathBuf {
        self.notes_dir()
            .join(format!("{}.note", sha256_hex(note_id.as_bytes())))
    }

    fn batch_path(&self, batch_id: &str) -> PathBuf {
        self.batches_dir()
            .join(format!("{}.batch", sha256_hex(batch_id.as_bytes())))
    }

    pub fn put_note(&self, record: &VaultNoteRecord) -> Result<()> {
        if record.note.id.trim().is_empty() {
            return Err(CliError::new("Cannot store a note with an empty ID."));
        }
        if record.schema_version != 1 {
            return Err(CliError::new("Unsupported note record schema version."));
        }
        self.write_encrypted_json(&self.note_path(&record.note.id), AAD_NOTE, record)
    }

    pub fn get_note(&self, note_id: &str) -> Result<Option<VaultNoteRecord>> {
        let path = self.note_path(note_id);
        if !path.exists() {
            return Ok(None);
        }
        Ok(Some(self.read_encrypted_json(&path, AAD_NOTE)?))
    }

    pub fn delete_note(&self, note_id: &str) -> Result<bool> {
        let path = self.note_path(note_id);
        if !path.exists() {
            return Ok(false);
        }
        fs::remove_file(path)?;
        Ok(true)
    }

    pub fn list_note_records(&self) -> Result<Vec<VaultNoteRecord>> {
        let mut records = Vec::new();
        for entry in fs::read_dir(self.notes_dir())? {
            let entry = entry?;
            let path = entry.path();
            if path.extension().and_then(|ext| ext.to_str()) != Some("note") {
                continue;
            }
            let record: VaultNoteRecord = self.read_encrypted_json(&path, AAD_NOTE)?;
            if record.schema_version != 1 {
                return Err(CliError::new(format!(
                    "Unsupported note record schema version {} in {}.",
                    record.schema_version,
                    path.display()
                )));
            }
            records.push(record);
        }
        records.sort_by_key(|record| std::cmp::Reverse(record.note.updated_at));
        Ok(records)
    }

    pub fn list_notes(&self) -> Result<Vec<Note>> {
        Ok(self
            .list_note_records()?
            .into_iter()
            .map(|record| record.note)
            .collect())
    }

    pub fn load_keypair(&self) -> Result<Option<PqKeyPairMeta>> {
        let path = self.root.join(KEYPAIR_FILE);
        if !path.exists() {
            return Ok(None);
        }
        Ok(Some(self.read_encrypted_json(&path, AAD_KEYPAIR)?))
    }

    pub fn save_keypair(&self, keypair: &PqKeyPairMeta) -> Result<()> {
        self.write_encrypted_json(&self.root.join(KEYPAIR_FILE), AAD_KEYPAIR, keypair)
    }

    pub fn get_or_create_keypair(&self) -> Result<PqKeyPairMeta> {
        if let Some(keypair) = self.load_keypair()? {
            return Ok(keypair);
        }
        let keypair = generate_pq_workspace_key_pair();
        self.save_keypair(&keypair)?;
        Ok(keypair)
    }

    pub fn load_sync_state(&self) -> Result<LocalSyncState> {
        let path = self.root.join(SYNC_STATE_FILE);
        if path.exists() {
            return self.read_encrypted_json(&path, AAD_SYNC_STATE);
        }
        let state = LocalSyncState::new();
        self.save_sync_state(&state)?;
        Ok(state)
    }

    pub fn save_sync_state(&self, state: &LocalSyncState) -> Result<()> {
        self.write_encrypted_json(&self.root.join(SYNC_STATE_FILE), AAD_SYNC_STATE, state)
    }

    pub fn enqueue_ai_note(&self, note_id: &str) -> Result<usize> {
        let path = self.root.join(AI_QUEUE_FILE);
        let mut queue: Vec<String> = if path.exists() {
            self.read_encrypted_json(&path, AAD_AI_QUEUE)?
        } else {
            Vec::new()
        };
        if !queue.iter().any(|queued| queued == note_id) {
            queue.push(note_id.to_string());
        }
        if queue.len() > 1024 {
            let overflow = queue.len() - 1024;
            queue.drain(0..overflow);
        }
        let len = queue.len();
        self.write_encrypted_json(&path, AAD_AI_QUEUE, &queue)?;
        Ok(len)
    }

    pub fn save_batch(&self, batch: &StarknetIntegrityBatch) -> Result<()> {
        self.write_encrypted_json(&self.batch_path(&batch.batch_id), AAD_BATCH, batch)
    }

    pub fn latest_batch(&self) -> Result<Option<StarknetIntegrityBatch>> {
        let mut batches = self.list_batches()?;
        batches.sort_by_key(|batch| std::cmp::Reverse(batch.anchored_at));
        Ok(batches.into_iter().next())
    }

    pub fn list_batches(&self) -> Result<Vec<StarknetIntegrityBatch>> {
        let mut batches = Vec::new();
        for entry in fs::read_dir(self.batches_dir())? {
            let entry = entry?;
            let path = entry.path();
            if path.extension().and_then(|ext| ext.to_str()) != Some("batch") {
                continue;
            }
            batches.push(self.read_encrypted_json(&path, AAD_BATCH)?);
        }
        Ok(batches)
    }

    pub fn resolve_sync_token(&self) -> Result<Option<ResolvedToken>> {
        if let Ok(token) = std::env::var("LATTIS_SYNC_TOKEN") {
            let token = token.trim().to_string();
            if !token.is_empty() {
                return Ok(Some(ResolvedToken {
                    token,
                    source: TokenSource::Environment,
                }));
            }
        }

        if keyring_enabled() {
            if let Ok(entry) = keyring::Entry::new(KEYRING_SERVICE, SYNC_TOKEN_ACCOUNT) {
                if let Ok(token) = entry.get_password() {
                    let token = token.trim().to_string();
                    if !token.is_empty() {
                        return Ok(Some(ResolvedToken {
                            token,
                            source: TokenSource::Keychain,
                        }));
                    }
                }
            }
        }

        let path = self.root.join(SYNC_TOKEN_FILE);
        if path.exists() {
            let bytes = self.read_encrypted_bytes(&path, AAD_SYNC_TOKEN)?;
            let token = String::from_utf8(bytes)
                .map_err(|_| CliError::new("Stored sync token is not valid UTF-8."))?
                .trim()
                .to_string();
            if !token.is_empty() {
                return Ok(Some(ResolvedToken {
                    token,
                    source: TokenSource::EncryptedFile,
                }));
            }
        }
        Ok(None)
    }

    pub fn store_sync_token(&self, token: &str) -> Result<TokenStorage> {
        let token = token.trim();
        if token.is_empty() {
            return Err(CliError::new("Refusing to store an empty sync token."));
        }
        if keyring_enabled() {
            if let Ok(entry) = keyring::Entry::new(KEYRING_SERVICE, SYNC_TOKEN_ACCOUNT) {
                if entry.set_password(token).is_ok() {
                    let path = self.root.join(SYNC_TOKEN_FILE);
                    if path.exists() {
                        let _ = fs::remove_file(path);
                    }
                    return Ok(TokenStorage::Keychain);
                }
            }
        }
        self.write_encrypted_bytes(
            &self.root.join(SYNC_TOKEN_FILE),
            AAD_SYNC_TOKEN,
            token.as_bytes(),
        )?;
        Ok(TokenStorage::EncryptedFile)
    }

    pub fn clear_sync_token(&self) -> Result<()> {
        if keyring_enabled() {
            if let Ok(entry) = keyring::Entry::new(KEYRING_SERVICE, SYNC_TOKEN_ACCOUNT) {
                let _ = entry.delete_credential();
            }
        }
        let path = self.root.join(SYNC_TOKEN_FILE);
        if path.exists() {
            fs::remove_file(path)?;
        }
        Ok(())
    }

    fn write_encrypted_json<T: Serialize>(&self, path: &Path, aad: &[u8], value: &T) -> Result<()> {
        let mut plaintext = serde_json::to_vec(value)?;
        let result = self.write_encrypted_bytes(path, aad, &plaintext);
        plaintext.zeroize();
        result
    }

    fn read_encrypted_json<T: DeserializeOwned>(&self, path: &Path, aad: &[u8]) -> Result<T> {
        let mut plaintext = self.read_encrypted_bytes(path, aad)?;
        let result = serde_json::from_slice(&plaintext).map_err(CliError::from);
        plaintext.zeroize();
        result
    }

    fn write_encrypted_bytes(&self, path: &Path, aad: &[u8], plaintext: &[u8]) -> Result<()> {
        let encrypted = encrypt_bytes(&self.master_key, aad, plaintext)?;
        write_private_atomic(path, &encrypted)
    }

    fn read_encrypted_bytes(&self, path: &Path, aad: &[u8]) -> Result<Vec<u8>> {
        let encrypted = fs::read(path)?;
        decrypt_bytes(&self.master_key, aad, &encrypted)
    }
}

pub fn default_config_dir() -> Result<PathBuf> {
    if let Some(xdg) = non_empty_env("XDG_CONFIG_HOME") {
        return Ok(PathBuf::from(xdg).join("lattis"));
    }
    if cfg!(windows) {
        if let Some(appdata) = non_empty_env("APPDATA") {
            return Ok(PathBuf::from(appdata).join("lattis"));
        }
    }
    if let Some(home) = non_empty_env("HOME") {
        return Ok(PathBuf::from(home).join(".config").join("lattis"));
    }
    if cfg!(windows) {
        if let Some(profile) = non_empty_env("USERPROFILE") {
            return Ok(PathBuf::from(profile).join(".config").join("lattis"));
        }
    }
    Err(CliError::new(
        "Cannot locate the vault directory: set XDG_CONFIG_HOME or HOME.",
    ))
}

fn non_empty_env(name: &str) -> Option<String> {
    std::env::var(name)
        .ok()
        .filter(|value| !value.trim().is_empty())
}

pub fn keyring_enabled() -> bool {
    match std::env::var("LATTIS_KEYRING") {
        Ok(value) => !matches!(
            value.trim().to_ascii_lowercase().as_str(),
            "0" | "off" | "false" | "no" | "disabled"
        ),
        Err(_) => true,
    }
}

fn load_or_create_master_key(root: &Path) -> Result<([u8; 32], KeyStorage)> {
    let key_path = root.join(MASTER_KEY_FILE);
    if key_path.exists() {
        let mut key = fs::read(&key_path)?;
        if key.len() != 32 {
            key.zeroize();
            return Err(CliError::new(format!(
                "Vault master key fallback at {} is corrupt (expected 32 bytes).",
                key_path.display()
            )));
        }
        let mut out = [0u8; 32];
        out.copy_from_slice(&key);
        key.zeroize();
        return Ok((out, KeyStorage::File));
    }

    let vault_has_data = root.join(KEYPAIR_FILE).exists()
        || fs::read_dir(root.join("notes"))
            .map(|mut entries| entries.next().is_some())
            .unwrap_or(false);

    if keyring_enabled() {
        match keyring::Entry::new(KEYRING_SERVICE, MASTER_KEY_ACCOUNT) {
            Ok(entry) => match entry.get_secret() {
                Ok(mut secret) => {
                    if secret.len() != 32 {
                        secret.zeroize();
                        return Err(CliError::new(
                            "Vault master key in the OS keychain is corrupt (expected 32 bytes).",
                        ));
                    }
                    let mut out = [0u8; 32];
                    out.copy_from_slice(&secret);
                    secret.zeroize();
                    return Ok((out, KeyStorage::Keychain));
                }
                Err(keyring::Error::NoEntry) => {
                    if vault_has_data {
                        return Err(CliError::new(
                            "Vault data exists, but its master key is absent from the OS keychain and no 0600 fallback key file is present.",
                        ));
                    }
                    let mut key = [0u8; 32];
                    getrandom::fill(&mut key)
                        .map_err(|_| CliError::new("OS randomness source is unavailable."))?;
                    if entry.set_secret(&key).is_ok() {
                        return Ok((key, KeyStorage::Keychain));
                    }
                    write_new_master_key_file(&key_path, &mut key)?;
                    return Ok((key, KeyStorage::File));
                }
                Err(error) => {
                    if vault_has_data {
                        return Err(CliError::new(format!(
                            "Cannot access the OS keychain master key for the existing vault: {error}"
                        )));
                    }
                    let mut key = [0u8; 32];
                    getrandom::fill(&mut key)
                        .map_err(|_| CliError::new("OS randomness source is unavailable."))?;
                    write_new_master_key_file(&key_path, &mut key)?;
                    return Ok((key, KeyStorage::File));
                }
            },
            Err(error) => {
                if vault_has_data {
                    return Err(CliError::new(format!(
                        "Cannot initialize the OS keychain for the existing vault: {error}"
                    )));
                }
                let mut key = [0u8; 32];
                getrandom::fill(&mut key)
                    .map_err(|_| CliError::new("OS randomness source is unavailable."))?;
                write_new_master_key_file(&key_path, &mut key)?;
                return Ok((key, KeyStorage::File));
            }
        }
    }

    let mut key = [0u8; 32];
    getrandom::fill(&mut key).map_err(|_| CliError::new("OS randomness source is unavailable."))?;
    write_new_master_key_file(&key_path, &mut key)?;
    Ok((key, KeyStorage::File))
}

fn write_new_master_key_file(path: &Path, key: &mut [u8; 32]) -> Result<()> {
    write_private_atomic(path, key)?;
    Ok(())
}

fn encrypt_bytes(key: &[u8; 32], aad: &[u8], plaintext: &[u8]) -> Result<Vec<u8>> {
    let cipher = Aes256Gcm::new_from_slice(key).expect("AES-256 key is 32 bytes");
    let mut nonce_bytes = [0u8; 12];
    getrandom::fill(&mut nonce_bytes)
        .map_err(|_| CliError::new("OS randomness source is unavailable."))?;
    let nonce = GcmNonce::try_from(nonce_bytes.as_slice()).expect("AES-GCM nonce is 12 bytes");
    let ciphertext = cipher
        .encrypt(
            &nonce,
            Payload {
                msg: plaintext,
                aad,
            },
        )
        .map_err(|_| CliError::new("AES-256-GCM vault encryption failed."))?;
    let mut out = Vec::with_capacity(FILE_MAGIC.len() + nonce_bytes.len() + ciphertext.len());
    out.extend_from_slice(FILE_MAGIC);
    out.extend_from_slice(&nonce_bytes);
    out.extend_from_slice(&ciphertext);
    nonce_bytes.zeroize();
    Ok(out)
}

fn decrypt_bytes(key: &[u8; 32], aad: &[u8], encrypted: &[u8]) -> Result<Vec<u8>> {
    if encrypted.len() < FILE_MAGIC.len() + 12 + 16 || &encrypted[..FILE_MAGIC.len()] != FILE_MAGIC
    {
        return Err(CliError::new(
            "Vault object is truncated or uses an unknown format.",
        ));
    }
    let cipher = Aes256Gcm::new_from_slice(key).expect("AES-256 key is 32 bytes");
    let nonce_start = FILE_MAGIC.len();
    let nonce_end = nonce_start + 12;
    let nonce = GcmNonce::try_from(&encrypted[nonce_start..nonce_end])
        .expect("slice length is exactly 12 bytes");
    cipher
        .decrypt(
            &nonce,
            Payload {
                msg: &encrypted[nonce_end..],
                aad,
            },
        )
        .map_err(|_| CliError::new("Vault object authentication failed."))
}

fn prepare_private_directory(path: &Path) -> Result<()> {
    fs::create_dir_all(path)?;
    set_private_permissions(path, 0o700)
}

fn write_private_atomic(path: &Path, bytes: &[u8]) -> Result<()> {
    let parent = path.parent().ok_or_else(|| {
        CliError::new(format!("Path {} has no parent directory.", path.display()))
    })?;
    prepare_private_directory(parent)?;
    let file_name = path
        .file_name()
        .and_then(|name| name.to_str())
        .ok_or_else(|| CliError::new(format!("Path {} is not valid UTF-8.", path.display())))?;
    let tmp_path = parent.join(format!(".{file_name}.{}.tmp", random_hex(8)));

    let write_result = (|| -> Result<()> {
        let mut options = OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
        let mut file = options.open(&tmp_path)?;
        file.write_all(bytes)?;
        file.sync_all()?;
        drop(file);
        #[cfg(windows)]
        if path.exists() {
            fs::remove_file(path)?;
        }
        fs::rename(&tmp_path, path)?;
        set_private_permissions(path, 0o600)?;
        Ok(())
    })();

    if write_result.is_err() {
        let _ = fs::remove_file(&tmp_path);
    }
    write_result
}

fn set_private_permissions(path: &Path, mode: u32) -> Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mut permissions = fs::metadata(path)?.permissions();
        permissions.set_mode(mode);
        fs::set_permissions(path, permissions)?;
    }
    #[cfg(not(unix))]
    {
        let _ = (path, mode);
    }
    Ok(())
}

fn random_hex(byte_len: usize) -> String {
    let mut bytes = vec![0u8; byte_len];
    if getrandom::fill(&mut bytes).is_err() {
        return format!("fallback-{}", std::process::id());
    }
    lattis_core::pq::bytes_to_hex(&bytes)
}
