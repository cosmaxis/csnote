//! `wasm-bindgen` bindings for browser/Node consumers. Enabled with
//! `--features wasm`. All payloads cross the boundary as JSON strings (or raw
//! bytes for CRDT blobs) so the TypeScript side needs no extra serializers.

use wasm_bindgen::prelude::*;

use crate::crdt::NoteCrdtDoc;
use crate::pq;
use crate::search::LattisSearchEngine;
use crate::types::{Note, NoteSecurityMeta, PqKeyPairMeta};

fn js_err(msg: impl std::fmt::Display) -> JsError {
    JsError::new(&msg.to_string())
}

/// BM25F/trigram/fuzzy search engine, mirroring `LattisSearchEngine` in
/// `core/lattisSearch.ts`.
#[wasm_bindgen]
pub struct WasmSearchEngine {
    inner: LattisSearchEngine,
}

#[wasm_bindgen]
impl WasmSearchEngine {
    /// `notes_json`: JSON array of `Note` objects shaped like `types.ts`.
    #[wasm_bindgen(constructor)]
    pub fn new(notes_json: &str) -> Result<WasmSearchEngine, JsError> {
        let notes: Vec<Note> = serde_json::from_str(notes_json).map_err(js_err)?;
        Ok(WasmSearchEngine {
            inner: LattisSearchEngine::new(&notes),
        })
    }

    /// Replaces the indexed corpus.
    pub fn rebuild(&mut self, notes_json: &str) -> Result<(), JsError> {
        let notes: Vec<Note> = serde_json::from_str(notes_json).map_err(js_err)?;
        self.inner.rebuild(&notes);
        Ok(())
    }

    /// Returns the full `SearchQueryResult` JSON for `query`.
    #[wasm_bindgen(js_name = search)]
    pub fn search_json(&self, query: &str, limit: usize) -> Result<String, JsError> {
        let result = self.inner.search(query, limit);
        serde_json::to_string(&result).map_err(js_err)
    }
}

/// Generates a fresh ML-KEM-768 + SLH-DSA-SHAKE-128f workspace keypair;
/// returns the `PqKeyPairMeta` JSON. Secret keys must stay client-side.
#[wasm_bindgen(js_name = generatePqWorkspaceKeyPair)]
pub fn wasm_generate_keypair() -> Result<String, JsError> {
    serde_json::to_string(&pq::generate_pq_workspace_key_pair()).map_err(js_err)
}

/// Seals a note (`note_json`) with the workspace keypair (`key_pair_json`);
/// returns the `NoteSecurityMeta` JSON. Interoperable with
/// `sealNoteWithPqVault` in `core/pqVault.ts`.
#[wasm_bindgen(js_name = sealNoteWithPqVault)]
pub fn wasm_seal_note(note_json: &str, key_pair_json: &str) -> Result<String, JsError> {
    let note: Note = serde_json::from_str(note_json).map_err(js_err)?;
    let key_pair: PqKeyPairMeta = serde_json::from_str(key_pair_json).map_err(js_err)?;
    let meta = pq::seal_note_with_pq_vault(&note, &key_pair).map_err(js_err)?;
    serde_json::to_string(&meta).map_err(js_err)
}

/// Unseals a note; returns the plaintext `{title, content, summary,
/// category, tags}` JSON.
#[wasm_bindgen(js_name = unsealNoteWithPqVault)]
pub fn wasm_unseal_note(security_json: &str, key_pair_json: &str) -> Result<String, JsError> {
    let security: NoteSecurityMeta = serde_json::from_str(security_json).map_err(js_err)?;
    let key_pair: PqKeyPairMeta = serde_json::from_str(key_pair_json).map_err(js_err)?;
    let plain = pq::unseal_note_with_pq_vault(&security, &key_pair).map_err(js_err)?;
    serde_json::to_string(&plain).map_err(js_err)
}

/// `SHA-256` canonical note digest, identical to `computeCanonicalNoteDigest`.
#[wasm_bindgen(js_name = computeCanonicalNoteDigest)]
pub fn wasm_canonical_digest(note_json: &str) -> Result<String, JsError> {
    let note: Note = serde_json::from_str(note_json).map_err(js_err)?;
    Ok(pq::compute_canonical_note_digest(&note))
}

/// Signs a Merkle root with SLH-DSA-SHAKE-128f; returns
/// `{signatureHex, publicKeyHex, algorithm}` JSON.
#[wasm_bindgen(js_name = signMerkleRootWithSlhDsa)]
pub fn wasm_sign_merkle_root(
    merkle_root: &str,
    key_pair_json: &str,
    sepolia_block_hash: Option<String>,
) -> Result<String, JsError> {
    let key_pair: PqKeyPairMeta = serde_json::from_str(key_pair_json).map_err(js_err)?;
    let signed = pq::sign_merkle_root_with_slh_dsa(
        merkle_root,
        &key_pair,
        sepolia_block_hash.as_deref(),
    )
    .map_err(js_err)?;
    serde_json::to_string(&signed).map_err(js_err)
}

/// Verifies an SLH-DSA-SHAKE-128f Merkle root signature.
#[wasm_bindgen(js_name = verifyMerkleRootSlhDsaSignature)]
pub fn wasm_verify_merkle_root(
    merkle_root: &str,
    signature_hex: &str,
    public_key_hex: &str,
    sepolia_block_hash: Option<String>,
) -> bool {
    pq::verify_merkle_root_slh_dsa_signature(
        merkle_root,
        signature_hex,
        public_key_hex,
        sepolia_block_hash.as_deref(),
    )
}

/// Conflict-free replicated note document backed by Loro.
#[wasm_bindgen]
pub struct WasmNoteCrdtDoc {
    inner: NoteCrdtDoc,
}

#[wasm_bindgen]
impl WasmNoteCrdtDoc {
    #[wasm_bindgen(constructor)]
    pub fn new(peer_id: u64) -> Result<WasmNoteCrdtDoc, JsError> {
        Ok(WasmNoteCrdtDoc {
            inner: NoteCrdtDoc::new(peer_id).map_err(js_err)?,
        })
    }

    #[wasm_bindgen(js_name = setContent)]
    pub fn set_content(&self, content: &str) -> Result<(), JsError> {
        self.inner.set_content(content).map_err(js_err)
    }

    #[wasm_bindgen(js_name = insertText)]
    pub fn insert_text(&self, pos: usize, s: &str) -> Result<(), JsError> {
        self.inner.insert_text(pos, s).map_err(js_err)
    }

    #[wasm_bindgen(js_name = deleteText)]
    pub fn delete_text(&self, pos: usize, len: usize) -> Result<(), JsError> {
        self.inner.delete_text(pos, len).map_err(js_err)
    }

    pub fn content(&self) -> String {
        self.inner.content()
    }

    #[wasm_bindgen(js_name = setTitle)]
    pub fn set_title(&self, title: &str) -> Result<(), JsError> {
        self.inner.set_title(title).map_err(js_err)
    }

    pub fn title(&self) -> String {
        self.inner.title()
    }

    #[wasm_bindgen(js_name = setTags)]
    pub fn set_tags(&self, tags_json: &str) -> Result<(), JsError> {
        let tags: Vec<String> = serde_json::from_str(tags_json).map_err(js_err)?;
        self.inner.set_tags(&tags).map_err(js_err)
    }

    /// Deterministic snapshot bytes capturing state + history.
    #[wasm_bindgen(js_name = exportSnapshot)]
    pub fn export_snapshot(&self) -> Result<Vec<u8>, JsError> {
        self.inner.export_snapshot().map_err(js_err)
    }

    /// All local updates, for replication to other peers.
    #[wasm_bindgen(js_name = exportUpdates)]
    pub fn export_updates(&self) -> Result<Vec<u8>, JsError> {
        self.inner.export_updates().map_err(js_err)
    }

    /// Imports a snapshot or update blob produced by any replica.
    pub fn import(&self, bytes: &[u8]) -> Result<(), JsError> {
        self.inner.import(bytes).map_err(js_err)
    }

    /// Deterministic JSON rendering of the note state.
    #[wasm_bindgen(js_name = stateJson)]
    pub fn state_json(&self) -> String {
        self.inner.state_json()
    }
}
