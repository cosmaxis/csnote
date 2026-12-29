use base64::Engine as _;
use lattis_core::pq::{
    base64_to_bytes, KEM_ENVELOPE_FIPS203_PREFIX, KEM_ENVELOPE_LEGACY_V1_PREFIX,
};
use lattis_core::NoteSecurityMeta;
use serde::{Deserialize, Serialize};

use crate::error::{CliError, Result};

pub const ENVELOPE_PREFIX: &str = "lattis-pq-v1:";

/// Wire envelope shape written inside `lattis-pq-v1:`. It intentionally omits
/// `contentDigest` and `locked`, matching `readEnvelope` in core/noteSync.ts.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct CloudEnvelope {
    pub sealed: bool,
    #[serde(rename = "cipherPayload")]
    pub cipher_payload: String,
    #[serde(rename = "ivBase64")]
    pub iv_base64: String,
    #[serde(rename = "kemCiphertext")]
    pub kem_ciphertext: String,
    #[serde(rename = "kemKeyId")]
    pub kem_key_id: String,
    #[serde(
        default,
        rename = "merkleBatchId",
        skip_serializing_if = "Option::is_none"
    )]
    pub merkle_batch_id: Option<String>,
    #[serde(default, rename = "sealedAt", skip_serializing_if = "Option::is_none")]
    pub sealed_at: Option<i64>,
}

pub fn decode_sealed_note(content: &str) -> Option<NoteSecurityMeta> {
    if !content.starts_with(ENVELOPE_PREFIX) {
        return None;
    }
    let value: serde_json::Value = serde_json::from_str(&content[ENVELOPE_PREFIX.len()..]).ok()?;
    let object = value.as_object()?;
    let cipher_payload = object.get("cipherPayload")?.as_str()?.to_string();
    let iv_base64 = object.get("ivBase64")?.as_str()?.to_string();
    let kem_ciphertext = object.get("kemCiphertext")?.as_str()?.to_string();
    let kem_key_id = object.get("kemKeyId")?.as_str()?.to_string();
    let merkle_batch_id = object
        .get("merkleBatchId")
        .and_then(|value| value.as_str())
        .map(str::to_string);
    let sealed_at = object.get("sealedAt").and_then(|value| value.as_i64());

    if !valid_envelope_fields(&cipher_payload, &iv_base64, &kem_ciphertext, &kem_key_id) {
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
        merkle_batch_id,
        sealed_at,
    })
}

pub fn canonicalize_sealed_content(content: &str) -> Option<String> {
    let envelope = decode_sealed_note(content)?;
    let wire = envelope_from_security(&envelope).ok()?;
    Some(format!(
        "{ENVELOPE_PREFIX}{}",
        serde_json::to_string(&wire).ok()?
    ))
}

pub fn envelope_from_security(security: &NoteSecurityMeta) -> Result<CloudEnvelope> {
    if !security.sealed {
        return Err(CliError::new("Note is not marked as sealed."));
    }
    let wire = CloudEnvelope {
        sealed: true,
        cipher_payload: security
            .cipher_payload
            .clone()
            .ok_or_else(|| CliError::new("Sealed note is missing cipherPayload."))?,
        iv_base64: security
            .iv_base64
            .clone()
            .ok_or_else(|| CliError::new("Sealed note is missing ivBase64."))?,
        kem_ciphertext: security
            .kem_ciphertext
            .clone()
            .ok_or_else(|| CliError::new("Sealed note is missing kemCiphertext."))?,
        kem_key_id: security
            .kem_key_id
            .clone()
            .ok_or_else(|| CliError::new("Sealed note is missing kemKeyId."))?,
        merkle_batch_id: security.merkle_batch_id.clone(),
        sealed_at: security.sealed_at,
    };
    if !valid_envelope_fields(
        &wire.cipher_payload,
        &wire.iv_base64,
        &wire.kem_ciphertext,
        &wire.kem_key_id,
    ) {
        return Err(CliError::new(
            "Sealed note envelope failed wire validation.",
        ));
    }
    Ok(wire)
}

pub fn cloud_content_for_security(security: &NoteSecurityMeta) -> Result<String> {
    let wire = envelope_from_security(security)?;
    Ok(format!(
        "{ENVELOPE_PREFIX}{}",
        serde_json::to_string(&wire)?
    ))
}

fn valid_envelope_fields(
    cipher_payload: &str,
    iv_base64: &str,
    kem_ciphertext: &str,
    kem_key_id: &str,
) -> bool {
    if cipher_payload.len() < 24
        || !cipher_payload.len().is_multiple_of(4)
        || !valid_base64(cipher_payload)
        || iv_base64.len() != 16
        || !valid_base64(iv_base64)
        || base64_to_bytes(iv_base64)
            .map(|iv| iv.len() != 12)
            .unwrap_or(true)
        || kem_key_id.is_empty()
        || kem_key_id.len() > 128
        || !kem_key_id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
    {
        return false;
    }

    if let Some(encoded) = kem_ciphertext.strip_prefix(KEM_ENVELOPE_FIPS203_PREFIX) {
        return valid_base64(encoded)
            && base64_to_bytes(encoded)
                .map(|bytes| bytes.len() == 1088)
                .unwrap_or(false);
    }

    if let Some(rest) = kem_ciphertext.strip_prefix(KEM_ENVELOPE_LEGACY_V1_PREFIX) {
        let parts: Vec<&str> = rest.split('.').collect();
        return parts.len() == 2
            && parts
                .iter()
                .all(|part| !part.is_empty() && part.chars().all(|c| c.is_ascii_hexdigit()));
    }

    false
}

fn valid_base64(input: &str) -> bool {
    base64::engine::general_purpose::STANDARD
        .decode(input)
        .is_ok()
}
