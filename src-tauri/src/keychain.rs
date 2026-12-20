//! OS keychain bridge for post-quantum workspace key material.
//!
//! Backends are macOS Keychain, Windows Credential Manager and Linux Secret
//! Service, selected by the `keyring` crate's default platform store. Secrets
//! are never logged and error strings never contain secret material.

use keyring::v1::{Entry, Error};

/// Fixed service name grouping all Lattis workspace credentials so they are
/// visually separated from other apps in keychain inspection tools.
const SERVICE: &str = "com.cosmaxis.lattis.workspace-keys";

/// Windows Credential Manager caps generic credential blobs at 2560 bytes; the
/// bound below keeps writes portable across all three platforms. A full
/// ML-KEM-768 keypair does not fit: only compact root material (wrapping keys,
/// seeds) belongs here, with the encrypted keypair blob in ordinary storage.
const MAX_SECRET_BYTES: usize = 2048;

fn validate_key_id(key_id: &str) -> Result<(), String> {
    // Workspace key ids look like `kem768_ab12cd34ef56`. Keeping the alphabet
    // tight prevents the frontend from addressing unrelated credentials that
    // happen to share the service name.
    if key_id.is_empty() || key_id.len() > 128 {
        return Err("key id length must be 1..=128 characters".to_string());
    }
    if !key_id
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.' | b':'))
    {
        return Err("key id must be ASCII alphanumeric plus '_', '-', '.', ':'".to_string());
    }
    Ok(())
}

fn entry(key_id: &str) -> Result<Entry, String> {
    validate_key_id(key_id)?;
    Entry::new(SERVICE, key_id).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn pq_workspace_key_write(key_id: &str, secret: &str) -> Result<(), String> {
    if secret.is_empty() {
        return Err("secret must not be empty".to_string());
    }
    if secret.len() > MAX_SECRET_BYTES {
        return Err(format!(
            "secret exceeds the {MAX_SECRET_BYTES}-byte cross-platform keychain limit"
        ));
    }
    entry(key_id)?
        .set_password(secret)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn pq_workspace_key_read(key_id: &str) -> Result<Option<String>, String> {
    match entry(key_id)?.get_password() {
        Ok(secret) => Ok(Some(secret)),
        Err(Error::NoEntry) => Ok(None),
        Err(e) => Err(e.to_string()),
    }
}

#[tauri::command]
pub fn pq_workspace_key_delete(key_id: &str) -> Result<bool, String> {
    match entry(key_id)?.delete_credential() {
        Ok(()) => Ok(true),
        Err(Error::NoEntry) => Ok(false),
        Err(e) => Err(e.to_string()),
    }
}
