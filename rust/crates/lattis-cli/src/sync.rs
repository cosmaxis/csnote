use base64::Engine as _;
use chrono::DateTime;
use lattis_core::pq::{
    compute_canonical_note_digest, now_millis, seal_note_with_pq_vault, unseal_note_with_pq_vault,
};
use lattis_core::types::{AI_STATUS_ORGANIZED, AI_STATUS_PENDING_REVIEW, AI_STATUS_RAW};
use lattis_core::{Note, NoteCategory, NoteSecurityMeta, PqKeyPairMeta, StarknetIntegrityBatch};
use reqwest::blocking::Client;
use reqwest::Url;
use serde::Serialize;
use serde_json::Value;
use std::time::Duration;

use crate::envelope::{cloud_content_for_security, decode_sealed_note, envelope_from_security};
use crate::error::{CliError, Result};
use crate::vault::{Vault, VaultNoteRecord};

pub const NOTES_PAGE_SIZE: usize = 200;
pub const MAX_NOTE_PAGES: usize = 500;
pub const TRASH_RETENTION_MS: i64 = 30 * 86_400_000;
const MAX_NOTE_TITLE_CHARS: usize = 240;
const CONFLICT_COPY_SUFFIX: &str = " (Conflict Copy)";

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct SyncSummary {
    pub pages: usize,
    pub downloaded: usize,
    pub merged: usize,
    pub uploaded: usize,
    pub conflicts: usize,
    pub tombstoned: usize,
    pub expired_removed: usize,
    pub skipped_locked: usize,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SyncFailure {
    pub note_id: String,
    pub message: String,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct SyncOutcome {
    pub summary: SyncSummary,
    pub failures: Vec<SyncFailure>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TrashEntry {
    pub id: String,
    pub updated_at: i64,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TombstoneEntry {
    pub id: String,
    pub deleted_at: i64,
}

#[derive(Clone, Debug, Default)]
pub struct CloudDownload {
    pub notes: Vec<Note>,
    pub expired_trash: Vec<TrashEntry>,
    pub tombstones: Vec<TombstoneEntry>,
    pub pages: usize,
}

#[derive(Clone, Debug, Serialize)]
pub struct UploadNote {
    pub title: String,
    pub content: String,
    pub summary: String,
    pub category: String,
    pub tags: Vec<String>,
    pub pinned: bool,
    #[serde(rename = "aiStatus")]
    pub ai_status: String,
    #[serde(rename = "sortRank")]
    pub sort_rank: Option<f64>,
    #[serde(rename = "deletedAt")]
    pub deleted_at: Option<i64>,
    pub sealed: bool,
    #[serde(rename = "contentDigest")]
    pub content_digest: Option<String>,
    #[serde(
        default,
        rename = "expectedVersion",
        skip_serializing_if = "Option::is_none"
    )]
    pub expected_version: Option<i64>,
}

pub struct SyncClient {
    http: Client,
    base_url: String,
    token: String,
    device_id: String,
}

impl SyncClient {
    pub fn new(base_url: &str, token: &str, device_id: &str) -> Result<Self> {
        let parsed = Url::parse(base_url)
            .map_err(|_| CliError::new(format!("Invalid Lattis server URL: {base_url}")))?;
        if parsed.scheme() != "https" && parsed.scheme() != "http" {
            return Err(CliError::new("Lattis server URL must use http or https."));
        }
        let http = Client::builder().timeout(Duration::from_secs(30)).build()?;
        Ok(Self {
            http,
            base_url: base_url.trim_end_matches('/').to_string(),
            token: token.to_string(),
            device_id: device_id.to_string(),
        })
    }

    pub fn account_uid(&self) -> Option<String> {
        bearer_account_uid(&self.token)
    }

    fn endpoint(&self, path: &str) -> Result<Url> {
        Url::parse(&format!("{}{}", self.base_url, path))
            .map_err(|_| CliError::new(format!("Invalid Lattis endpoint path: {path}")))
    }

    pub fn upload_note(&self, note_id: &str, upload: &UploadNote) -> UploadResult {
        let safe_id = safe_note_id(note_id);
        let url = match self.endpoint(&format!("/api/notes/{safe_id}")) {
            Ok(url) => url,
            Err(error) => return UploadResult::Fatal(error),
        };
        let response = match self
            .http
            .put(url)
            .bearer_auth(&self.token)
            .header("x-lattis-device-id", &self.device_id)
            .json(upload)
            .send()
        {
            Ok(response) => response,
            Err(error) => {
                return UploadResult::Fatal(CliError::new(format!(
                    "Failed to upload note {safe_id}: {error}"
                )))
            }
        };
        let status = response.status().as_u16();
        let body = match response.text() {
            Ok(body) => body,
            Err(error) => {
                return UploadResult::Fatal(CliError::new(format!(
                    "Failed to read upload response for {safe_id}: {error}"
                )))
            }
        };
        let payload: Value = serde_json::from_str(&body).unwrap_or(Value::Null);
        match status {
            200..=299 => {
                let version = payload
                    .get("note")
                    .and_then(|note| note.get("version"))
                    .and_then(Value::as_i64);
                let updated_at = payload
                    .get("note")
                    .and_then(|note| note.get("updatedAt"))
                    .and_then(parse_timestamp_millis);
                UploadResult::Uploaded {
                    version,
                    updated_at,
                }
            }
            409 => {
                let message = payload_error(&payload, "This note was updated on another device.");
                let server_note = payload.get("note").cloned();
                UploadResult::Conflict {
                    message,
                    server_note,
                }
            }
            410 => {
                let message = payload_error(
                    &payload,
                    "This note was permanently deleted on another device.",
                );
                let deleted_at = payload.get("deletedAt").and_then(parse_timestamp_millis);
                UploadResult::Tombstoned {
                    message,
                    deleted_at,
                }
            }
            400 | 413 => UploadResult::Rejected {
                status,
                message: payload_error(&payload, "The cloud workspace rejected this note."),
            },
            _ => UploadResult::Fatal(CliError::new(sync_http_error(
                status,
                &body,
                "Failed to sync note to PostgreSQL.",
            ))),
        }
    }

    pub fn forward_starknet_batch(&self, batch: &StarknetIntegrityBatch) -> Result<()> {
        let response = self
            .http
            .post(self.endpoint("/api/starknet/sepolia/anchor")?)
            .bearer_auth(&self.token)
            .header("x-lattis-device-id", &self.device_id)
            .json(batch)
            .send()
            .map_err(|error| CliError::new(format!("Failed to forward Starknet batch: {error}")))?;
        let status = response.status().as_u16();
        let body = response.text()?;
        if !(200..=299).contains(&status) {
            return Err(CliError::new(sync_http_error(
                status,
                &body,
                "The server rejected the Starknet batch.",
            )));
        }
        Ok(())
    }
}

pub enum UploadResult {
    Uploaded {
        version: Option<i64>,
        updated_at: Option<i64>,
    },
    Conflict {
        message: String,
        server_note: Option<Value>,
    },
    Tombstoned {
        message: String,
        deleted_at: Option<i64>,
    },
    Rejected {
        status: u16,
        message: String,
    },
    Fatal(CliError),
}

pub fn sync_vault(vault: &Vault, base_url: &str) -> Result<SyncOutcome> {
    let resolved = vault.resolve_sync_token()?.ok_or_else(|| {
        CliError::new(
            "No sync bearer token configured. Set LATTIS_SYNC_TOKEN or run `lattis auth set-token`.",
        )
    })?;
    let state = vault.load_sync_state()?;
    let client = SyncClient::new(base_url, &resolved.token, &state.device_id)?;
    let keypair = vault.load_keypair()?;
    let download = download_all_pages(&client, keypair.as_ref())?;
    let account_uid = client.account_uid();

    let mut outcome = SyncOutcome {
        summary: SyncSummary {
            pages: download.pages,
            downloaded: download.notes.len(),
            ..SyncSummary::default()
        },
        failures: Vec::new(),
    };

    let mut records = vault.list_note_records()?;

    for tombstone in &download.tombstones {
        if vault.delete_note(&tombstone.id)? {
            records.retain(|record| record.note.id != tombstone.id);
            outcome.summary.tombstoned += 1;
        }
    }

    for expired in &download.expired_trash {
        let should_remove = records
            .iter()
            .find(|record| record.note.id == expired.id)
            .map(|record| record.note.updated_at <= expired.updated_at)
            .unwrap_or(false);
        if should_remove && vault.delete_note(&expired.id)? {
            records.retain(|record| record.note.id != expired.id);
            outcome.summary.expired_removed += 1;
        }
    }

    let tombstoned_ids: std::collections::HashSet<&str> = download
        .tombstones
        .iter()
        .map(|entry| entry.id.as_str())
        .collect();

    for remote in &download.notes {
        if tombstoned_ids.contains(remote.id.as_str()) {
            continue;
        }
        if let Some(index) = records
            .iter()
            .position(|record| record.note.id == remote.id)
        {
            let local_record = &records[index];
            if local_record.pending_upload {
                // Preserve the local draft so the upload's expectedVersion detects the collision.
                continue;
            }
            if should_replace_local(&local_record.note, remote) {
                let merged = merge_remote_note(&local_record.note, remote.clone());
                records[index] = VaultNoteRecord::new(merged, false);
                vault.put_note(&records[index])?;
                outcome.summary.merged += 1;
            }
        } else {
            let record = VaultNoteRecord::new(remote.clone(), false);
            vault.put_note(&record)?;
            records.push(record);
            outcome.summary.merged += 1;
        }
    }

    let mut index = 0usize;
    while index < records.len() {
        if !records[index].pending_upload {
            index += 1;
            continue;
        }
        if records[index].note.security.locked == Some(true) {
            outcome.summary.skipped_locked += 1;
            index += 1;
            continue;
        }

        let note_id = records[index].note.id.clone();
        let mut note = records[index].note.clone();
        let upload = match serialize_note_for_cloud(&mut note, keypair.as_ref()) {
            Ok(mut upload) => {
                upload.expected_version = expected_upload_version(&note, account_uid.as_deref());
                upload
            }
            Err(error) => {
                outcome.failures.push(SyncFailure {
                    note_id: note_id.clone(),
                    message: error.to_string(),
                });
                index += 1;
                continue;
            }
        };

        match client.upload_note(&note_id, &upload) {
            UploadResult::Uploaded { version, .. } => {
                if let Some(version) = version {
                    note.sync_version = Some(version);
                }
                note.sync_account_uid = account_uid.clone();
                records[index] = VaultNoteRecord::new(note, false);
                vault.put_note(&records[index])?;
                outcome.summary.uploaded += 1;
            }
            UploadResult::Tombstoned { .. } => {
                vault.delete_note(&note_id)?;
                records.remove(index);
                outcome.summary.tombstoned += 1;
                continue;
            }
            UploadResult::Conflict {
                message,
                server_note,
            } => {
                outcome.summary.conflicts += 1;
                let Some(server_value) = server_note else {
                    outcome.failures.push(SyncFailure { note_id, message });
                    index += 1;
                    continue;
                };
                let server_note = parse_cloud_note_value(
                    &server_value,
                    keypair.as_ref(),
                    account_uid.as_deref(),
                )?;
                let conflict_copy = build_conflict_copy_note(&note, &server_note);
                let server_expired = server_note
                    .deleted_at
                    .map(|deleted_at| deleted_at <= now_millis() - TRASH_RETENTION_MS)
                    .unwrap_or(false);
                if server_expired {
                    vault.delete_note(&note_id)?;
                    records.remove(index);
                    outcome.summary.tombstoned += 1;
                } else {
                    records[index] = VaultNoteRecord::new(server_note, false);
                    vault.put_note(&records[index])?;
                }
                if let Some(copy) = conflict_copy {
                    let copy_record = VaultNoteRecord::new(copy, true);
                    vault.put_note(&copy_record)?;
                    records.push(copy_record);
                }
            }
            UploadResult::Rejected { status, message } => {
                outcome.failures.push(SyncFailure {
                    note_id,
                    message: format!("HTTP {status}: {message}"),
                });
            }
            UploadResult::Fatal(error) => {
                outcome.failures.push(SyncFailure {
                    note_id,
                    message: error.to_string(),
                });
            }
        }
        index += 1;
    }

    let mut next_state = state;
    if outcome.failures.is_empty() {
        next_state.last_sync_at = Some(now_millis());
    }
    vault.save_sync_state(&next_state)?;

    Ok(outcome)
}

pub fn download_all_pages(
    client: &SyncClient,
    keypair: Option<&PqKeyPairMeta>,
) -> Result<CloudDownload> {
    // This is a separate function so pagination is exercised independently of the vault merger.
    // Parsing needs the workspace key, so the client performs raw pagination here through a small
    // callback-compatible loop rather than caching ciphertext rows globally.
    let mut out = CloudDownload::default();
    let mut cursor: Option<String> = None;
    for page in 0..MAX_NOTE_PAGES {
        let mut url = client.endpoint("/api/notes")?;
        {
            let mut query = url.query_pairs_mut();
            query.append_pair("limit", &NOTES_PAGE_SIZE.to_string());
            if let Some(cursor) = &cursor {
                query.append_pair("cursor", cursor);
            }
        }
        let response = client
            .http
            .get(url)
            .bearer_auth(&client.token)
            .send()
            .map_err(|error| CliError::new(format!("Failed to download synced notes: {error}")))?;
        let status = response.status();
        let body = response.text()?;
        if !status.is_success() {
            return Err(CliError::new(sync_http_error(
                status.as_u16(),
                &body,
                "Failed to download synced notes.",
            )));
        }
        let payload: Value = serde_json::from_str(&body)?;
        let rows = payload
            .get("notes")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        out.pages += 1;
        for row in rows {
            out.notes.push(parse_cloud_note_value(
                &row,
                keypair,
                client.account_uid().as_deref(),
            )?);
        }
        if page == 0 {
            out.expired_trash = payload
                .get("expiredTrash")
                .and_then(Value::as_array)
                .map(|rows| rows.iter().filter_map(parse_trash_entry).collect())
                .unwrap_or_default();
            out.tombstones = payload
                .get("tombstones")
                .and_then(Value::as_array)
                .map(|rows| rows.iter().filter_map(parse_tombstone_entry).collect())
                .unwrap_or_default();
        }
        cursor = payload
            .get("nextCursor")
            .and_then(Value::as_str)
            .filter(|cursor| !cursor.is_empty())
            .map(str::to_string);
        if cursor.is_none() {
            return Ok(out);
        }
    }
    Err(CliError::new(
        "The cloud workspace is too large to download in one pass.",
    ))
}

pub fn serialize_note_for_cloud(
    note: &mut Note,
    keypair: Option<&PqKeyPairMeta>,
) -> Result<UploadNote> {
    let sealed = note.security.sealed;
    if sealed && note.security.locked == Some(true) {
        return Err(CliError::new(
            "Locked sealed notes cannot be uploaded because their plaintext is unavailable.",
        ));
    }

    let mut content = note.content.clone();
    let mut content_digest = note.security.content_digest.clone();
    if sealed {
        let envelope_valid = envelope_from_security(&note.security).is_ok();
        let digest = compute_canonical_note_digest(note);
        let key_mismatch = matches!(
            (&note.security.kem_key_id, keypair),
            (Some(note_key), Some(workspace_key)) if note_key != &workspace_key.key_id
        );
        if !envelope_valid
            || key_mismatch
            || note.security.content_digest.as_deref() != Some(digest.as_str())
        {
            let workspace_key = keypair.ok_or_else(|| {
                CliError::new(
                    "The workspace key is unavailable; cannot refresh the sealed envelope.",
                )
            })?;
            note.security = seal_note_with_pq_vault(note, workspace_key)?;
        }
        content = cloud_content_for_security(&note.security)?;
        content_digest = None;
    }

    Ok(UploadNote {
        title: if sealed {
            String::new()
        } else {
            note.title.clone()
        },
        content,
        summary: if sealed {
            String::new()
        } else {
            note.summary.clone()
        },
        category: if sealed {
            NoteCategory::Uncategorized.as_str().to_string()
        } else {
            note.category.as_str().to_string()
        },
        tags: if sealed {
            Vec::new()
        } else {
            note.tags.clone()
        },
        pinned: note.pinned,
        ai_status: note.ai_status.clone(),
        sort_rank: note.sort_rank,
        deleted_at: note.deleted_at,
        sealed,
        content_digest: if sealed { None } else { content_digest },
        expected_version: None,
    })
}

pub fn parse_cloud_note_value(
    data: &Value,
    keypair: Option<&PqKeyPairMeta>,
    account_uid: Option<&str>,
) -> Result<Note> {
    let now = now_millis();
    let sealed = data.get("sealed").and_then(Value::as_bool).unwrap_or(false);
    let content = data.get("content").and_then(Value::as_str).unwrap_or("");
    let envelope = if sealed {
        decode_sealed_note(content)
    } else {
        None
    };
    let legacy = sealed
        && envelope.is_none()
        && data
            .get("legacyUnencrypted")
            .and_then(Value::as_bool)
            .unwrap_or(false);
    let readable = !sealed || legacy;
    let sync_version = data
        .get("version")
        .and_then(Value::as_i64)
        .filter(|version| *version >= 1);
    let deleted_at = data.get("deletedAt").and_then(parse_timestamp_millis);

    let mut note = Note {
        id: data
            .get("id")
            .and_then(Value::as_str)
            .filter(|id| !id.is_empty())
            .unwrap_or("note-missing-id")
            .to_string(),
        title: if readable {
            data.get("title")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string()
        } else {
            "Locked note".to_string()
        },
        content: if readable {
            content.to_string()
        } else {
            String::new()
        },
        summary: if readable {
            data.get("summary")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string()
        } else {
            String::new()
        },
        category: if readable {
            data.get("category")
                .and_then(Value::as_str)
                .and_then(NoteCategory::from_str_exact)
                .unwrap_or(NoteCategory::Uncategorized)
        } else {
            NoteCategory::Uncategorized
        },
        tags: if readable {
            data.get("tags")
                .and_then(Value::as_array)
                .map(|tags| {
                    tags.iter()
                        .filter_map(Value::as_str)
                        .take(12)
                        .map(str::to_string)
                        .collect()
                })
                .unwrap_or_default()
        } else {
            Vec::new()
        },
        pinned: data.get("pinned").and_then(Value::as_bool).unwrap_or(false),
        created_at: data
            .get("createdAt")
            .and_then(parse_timestamp_millis)
            .unwrap_or(now),
        updated_at: data
            .get("updatedAt")
            .and_then(parse_timestamp_millis)
            .unwrap_or(now),
        deleted_at,
        sort_rank: data.get("sortRank").and_then(Value::as_f64),
        sync_version,
        sync_account_uid: if sync_version.is_some() {
            account_uid.map(str::to_string)
        } else {
            None
        },
        sync_content_incomplete: if data
            .get("contentUnavailable")
            .and_then(Value::as_bool)
            .unwrap_or(false)
        {
            Some(true)
        } else {
            None
        },
        ai_status: match data.get("aiStatus").and_then(Value::as_str) {
            Some(AI_STATUS_RAW) => AI_STATUS_RAW.to_string(),
            Some(AI_STATUS_PENDING_REVIEW) => AI_STATUS_PENDING_REVIEW.to_string(),
            _ => AI_STATUS_ORGANIZED.to_string(),
        },
        security: NoteSecurityMeta {
            sealed,
            locked: if readable { None } else { Some(true) },
            content_digest: if !sealed {
                data.get("contentDigest")
                    .and_then(Value::as_str)
                    .map(str::to_string)
            } else {
                None
            },
            ..envelope.clone().unwrap_or_default()
        },
    };

    if let (Some(envelope), Some(workspace_key)) = (envelope, keypair) {
        if let Ok(clear) = unseal_note_with_pq_vault(&envelope, workspace_key) {
            note.title = clear.title;
            note.content = clear.content;
            note.summary = clear.summary;
            note.tags = clear.tags;
            note.category = NoteCategory::from_str_exact(&clear.category)
                .unwrap_or(NoteCategory::Uncategorized);
            note.security = NoteSecurityMeta {
                locked: None,
                content_digest: Some(compute_canonical_note_digest(&note)),
                ..note.security.clone()
            };
        }
    }

    Ok(note)
}

fn parse_timestamp_millis(value: &Value) -> Option<i64> {
    if let Some(ms) = value.as_i64() {
        return Some(ms);
    }
    let raw = value.as_str()?;
    DateTime::parse_from_rfc3339(raw)
        .ok()
        .map(|timestamp| timestamp.timestamp_millis())
}

fn parse_trash_entry(value: &Value) -> Option<TrashEntry> {
    Some(TrashEntry {
        id: value.get("id")?.as_str()?.to_string(),
        updated_at: parse_timestamp_millis(value.get("updatedAt")?)?,
    })
}

fn parse_tombstone_entry(value: &Value) -> Option<TombstoneEntry> {
    Some(TombstoneEntry {
        id: value.get("id")?.as_str()?.to_string(),
        deleted_at: parse_timestamp_millis(value.get("deletedAt")?)?,
    })
}

fn payload_error(payload: &Value, fallback: &str) -> String {
    payload
        .get("error")
        .and_then(Value::as_str)
        .unwrap_or(fallback)
        .to_string()
}

fn sync_http_error(status: u16, body: &str, fallback: &str) -> String {
    let payload: Value = serde_json::from_str(body).unwrap_or(Value::Null);
    format!("HTTP {status}: {}", payload_error(&payload, fallback))
}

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
    remote.updated_at >= local.updated_at
}

fn merge_remote_note(local: &Note, remote: Note) -> Note {
    // A sealed row whose blob could not be hydrated has no ciphertext at all. Like the
    // TypeScript merger, that absence means "same identity, body unavailable" rather than
    // a different envelope when the local copy already holds the plaintext.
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
        }
        merged.sync_content_incomplete = local.sync_content_incomplete;
        merged
    } else {
        remote
    }
}

fn expected_upload_version(note: &Note, account_uid: Option<&str>) -> Option<i64> {
    if note.sync_content_incomplete == Some(true) {
        return Some(0);
    }
    match (&note.sync_account_uid, account_uid) {
        (Some(local), Some(remote)) if local != remote => None,
        _ => note.sync_version,
    }
}

fn build_conflict_copy_note(local: &Note, server: &Note) -> Option<Note> {
    if local.security.locked == Some(true) {
        return None;
    }
    let same_content = local.title == server.title
        && local.content == server.content
        && local.summary == server.summary
        && local.category == server.category
        && local.tags == server.tags
        && local.pinned == server.pinned
        && local.deleted_at == server.deleted_at
        && local.security.sealed == server.security.sealed;
    if same_content {
        return None;
    }

    let now = now_millis();
    let raw_title = if local.title.trim().is_empty() {
        "Untitled Note"
    } else {
        local.title.trim()
    };
    let base_title = match raw_title.strip_suffix(CONFLICT_COPY_SUFFIX).map(str::trim) {
        Some("") => "Untitled Note",
        Some(stripped) => stripped,
        None => raw_title,
    };
    let max_base_len = MAX_NOTE_TITLE_CHARS
        .saturating_sub(CONFLICT_COPY_SUFFIX.len())
        .max(1);
    let base_title: String = base_title.chars().take(max_base_len).collect();
    let title = format!("{base_title}{CONFLICT_COPY_SUFFIX}");

    Some(Note {
        id: format!("note-conflict-{now}-{}", random_base36(6)),
        title,
        content: local.content.clone(),
        summary: local.summary.clone(),
        category: local.category,
        tags: local.tags.clone(),
        pinned: local.pinned,
        created_at: now,
        updated_at: now,
        deleted_at: None,
        sort_rank: local.sort_rank,
        sync_version: None,
        sync_account_uid: None,
        sync_content_incomplete: None,
        ai_status: local.ai_status.clone(),
        security: NoteSecurityMeta {
            sealed: local.security.sealed,
            ..NoteSecurityMeta::default()
        },
    })
}

pub fn safe_note_id(note_id: &str) -> String {
    note_id
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '_' || c == '-' {
                c
            } else {
                '_'
            }
        })
        .take(128)
        .collect()
}

fn random_base36(len: usize) -> String {
    const ALPHABET: &[u8] = b"0123456789abcdefghijklmnopqrstuvwxyz";
    let mut out = String::with_capacity(len);
    let mut random = [0u8; 16];
    let _ = getrandom::fill(&mut random);
    for byte in random.iter().take(len) {
        out.push(ALPHABET[(byte % ALPHABET.len() as u8) as usize] as char);
    }
    out
}

fn bearer_account_uid(token: &str) -> Option<String> {
    let payload = token.split('.').nth(1)?;
    let decoded = base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(payload)
        .ok()?;
    let value: Value = serde_json::from_slice(&decoded).ok()?;
    value
        .get("user_id")
        .or_else(|| value.get("sub"))
        .and_then(Value::as_str)
        .map(str::to_string)
}
