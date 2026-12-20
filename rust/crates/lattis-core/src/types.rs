//! Data types mirroring the TypeScript contracts in `types.ts`.
//!
//! Field names serialize to the exact camelCase keys used by the TypeScript
//! implementation so JSON payloads round-trip between the two.

use serde::{Deserialize, Serialize};

/// Note categories mirroring the `NoteCategory` enum in `types.ts`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum NoteCategory {
    Architecture,
    Tasks,
    Ideas,
    Code,
    Meetings,
    Reference,
    Uncategorized,
}

impl NoteCategory {
    pub fn as_str(self) -> &'static str {
        match self {
            NoteCategory::Architecture => "Architecture",
            NoteCategory::Tasks => "Tasks",
            NoteCategory::Ideas => "Ideas",
            NoteCategory::Code => "Code",
            NoteCategory::Meetings => "Meetings",
            NoteCategory::Reference => "Reference",
            NoteCategory::Uncategorized => "Uncategorized",
        }
    }

    pub fn from_str_exact(s: &str) -> Option<Self> {
        match s {
            "Architecture" => Some(NoteCategory::Architecture),
            "Tasks" => Some(NoteCategory::Tasks),
            "Ideas" => Some(NoteCategory::Ideas),
            "Code" => Some(NoteCategory::Code),
            "Meetings" => Some(NoteCategory::Meetings),
            "Reference" => Some(NoteCategory::Reference),
            "Uncategorized" => Some(NoteCategory::Uncategorized),
            _ => None,
        }
    }
}

impl Serialize for NoteCategory {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(self.as_str())
    }
}

impl<'de> Deserialize<'de> for NoteCategory {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let s = String::deserialize(deserializer)?;
        NoteCategory::from_str_exact(&s)
            .ok_or_else(|| serde::de::Error::custom(format!("unknown note category: {s}")))
    }
}

/// `AiNoteStatus` union type from `types.ts`.
pub const AI_STATUS_RAW: &str = "raw";
pub const AI_STATUS_PENDING_REVIEW: &str = "pending_review";
pub const AI_STATUS_ORGANIZED: &str = "organized";

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct NoteSecurityMeta {
    pub sealed: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub locked: Option<bool>,
    #[serde(default, rename = "cipherPayload", skip_serializing_if = "Option::is_none")]
    pub cipher_payload: Option<String>,
    #[serde(default, rename = "ivBase64", skip_serializing_if = "Option::is_none")]
    pub iv_base64: Option<String>,
    #[serde(default, rename = "kemCiphertext", skip_serializing_if = "Option::is_none")]
    pub kem_ciphertext: Option<String>,
    #[serde(default, rename = "kemKeyId", skip_serializing_if = "Option::is_none")]
    pub kem_key_id: Option<String>,
    #[serde(default, rename = "contentDigest", skip_serializing_if = "Option::is_none")]
    pub content_digest: Option<String>,
    #[serde(default, rename = "merkleBatchId", skip_serializing_if = "Option::is_none")]
    pub merkle_batch_id: Option<String>,
    #[serde(default, rename = "sealedAt", skip_serializing_if = "Option::is_none")]
    pub sealed_at: Option<i64>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Note {
    pub id: String,
    pub title: String,
    pub content: String,
    pub summary: String,
    pub category: NoteCategory,
    #[serde(default)]
    pub tags: Vec<String>,
    pub pinned: bool,
    #[serde(rename = "createdAt")]
    pub created_at: i64,
    #[serde(rename = "updatedAt")]
    pub updated_at: i64,
    #[serde(default, rename = "deletedAt", skip_serializing_if = "Option::is_none")]
    pub deleted_at: Option<i64>,
    #[serde(default, rename = "sortRank", skip_serializing_if = "Option::is_none")]
    pub sort_rank: Option<f64>,
    #[serde(default, rename = "syncVersion", skip_serializing_if = "Option::is_none")]
    pub sync_version: Option<i64>,
    #[serde(default, rename = "syncAccountUid", skip_serializing_if = "Option::is_none")]
    pub sync_account_uid: Option<String>,
    #[serde(default, rename = "syncContentIncomplete", skip_serializing_if = "Option::is_none")]
    pub sync_content_incomplete: Option<bool>,
    #[serde(rename = "aiStatus")]
    pub ai_status: String,
    pub security: NoteSecurityMeta,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct PqKeyPairMeta {
    #[serde(rename = "keyId")]
    pub key_id: String,
    pub algorithm: String,
    #[serde(rename = "publicKeyFingerprint")]
    pub public_key_fingerprint: String,
    #[serde(rename = "createdAt")]
    pub created_at: i64,
    #[serde(rename = "secretSeedHex")]
    pub secret_seed_hex: String,
    #[serde(default, rename = "kemPublicKeyBase64", skip_serializing_if = "Option::is_none")]
    pub kem_public_key_base64: Option<String>,
    #[serde(default, rename = "kemSecretKeyBase64", skip_serializing_if = "Option::is_none")]
    pub kem_secret_key_base64: Option<String>,
    #[serde(default, rename = "slhPublicKeyHex", skip_serializing_if = "Option::is_none")]
    pub slh_public_key_hex: Option<String>,
    #[serde(default, rename = "slhSecretKeyHex", skip_serializing_if = "Option::is_none")]
    pub slh_secret_key_hex: Option<String>,
    #[serde(default, rename = "signingAlgorithm", skip_serializing_if = "Option::is_none")]
    pub signing_algorithm: Option<String>,
    #[serde(default, rename = "fips203Verified", skip_serializing_if = "Option::is_none")]
    pub fips203_verified: Option<bool>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct MerkleSibling {
    pub hash: String,
    pub position: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct StarknetMerkleProof {
    #[serde(rename = "noteId")]
    pub note_id: String,
    #[serde(rename = "leafHash")]
    pub leaf_hash: String,
    pub siblings: Vec<MerkleSibling>,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct StarknetIntegrityBatch {
    #[serde(rename = "batchId")]
    pub batch_id: String,
    #[serde(rename = "merkleRoot")]
    pub merkle_root: String,
    #[serde(rename = "leafCount")]
    pub leaf_count: usize,
    #[serde(rename = "anchoredAt")]
    pub anchored_at: i64,
    #[serde(rename = "txHash")]
    pub tx_hash: String,
    pub network: String,
    pub algorithm: String,
    #[serde(rename = "strkFee")]
    pub strk_fee: f64,
    #[serde(rename = "sponsoredByPaymaster")]
    pub sponsored_by_paymaster: bool,
    pub proofs: std::collections::BTreeMap<String, StarknetMerkleProof>,
    #[serde(default, rename = "sepoliaBlockNumber", skip_serializing_if = "Option::is_none")]
    pub sepolia_block_number: Option<i64>,
    #[serde(default, rename = "sepoliaBlockHash", skip_serializing_if = "Option::is_none")]
    pub sepolia_block_hash: Option<String>,
    #[serde(default, rename = "anchorMode", skip_serializing_if = "Option::is_none")]
    pub anchor_mode: Option<String>,
    #[serde(default, rename = "explorerUrl", skip_serializing_if = "Option::is_none")]
    pub explorer_url: Option<String>,
    #[serde(default, rename = "pqSignatureAlg", skip_serializing_if = "Option::is_none")]
    pub pq_signature_alg: Option<String>,
    #[serde(default, rename = "pqSignatureHex", skip_serializing_if = "Option::is_none")]
    pub pq_signature_hex: Option<String>,
    #[serde(default, rename = "pqPublicKeyHex", skip_serializing_if = "Option::is_none")]
    pub pq_public_key_hex: Option<String>,
    #[serde(default, rename = "signerAddress", skip_serializing_if = "Option::is_none")]
    pub signer_address: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct SearchSegment {
    pub text: String,
    pub matched: bool,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct SearchHit {
    pub note: Note,
    pub score: f64,
    #[serde(rename = "matchedFields")]
    pub matched_fields: Vec<String>,
    #[serde(rename = "titleSegments")]
    pub title_segments: Vec<SearchSegment>,
    #[serde(rename = "snippetSegments")]
    pub snippet_segments: Vec<SearchSegment>,
    #[serde(rename = "fuzzyMatched")]
    pub fuzzy_matched: bool,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct SearchQueryResult {
    pub hits: Vec<SearchHit>,
    #[serde(rename = "elapsedMs")]
    pub elapsed_ms: f64,
    #[serde(rename = "totalIndexed")]
    pub total_indexed: usize,
    #[serde(rename = "parsedOperators")]
    pub parsed_operators: Vec<String>,
    #[serde(rename = "queryTerms")]
    pub query_terms: Vec<String>,
}
