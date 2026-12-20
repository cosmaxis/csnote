//! `lattis-core` — the Rust core of the Cosmaxis Lattis notes app.
//!
//! Three pillars, each a faithful port of the TypeScript implementation it
//! replaces side-by-side:
//! - [`search`]: BM25F/trigram/fuzzy local-first search (`core/lattisSearch.ts`).
//! - [`pq`]: NIST FIPS 203 ML-KEM-768 + AES-256-GCM + SHA-256 Merkle +
//!   FIPS 205 SLH-DSA vault primitives (`core/pqVault.ts`).
//! - [`crdt`]: conflict-free note text & metadata merge on top of Loro.
//!
//! With `--features wasm`, ergonomic `wasm-bindgen` bindings are exported in
//! [`wasm`].

pub mod crdt;
mod ordmap;
pub mod pq;
pub mod search;
pub mod types;

#[cfg(feature = "wasm")]
pub mod wasm;

pub use crdt::{CrdtError, NoteCrdtDoc, NoteCrdtState};
pub use pq::{BuildBatchOptions, PqError, ProofVerificationResult, SlhSignResult};
pub use search::{
    damerau_levenshtein, generate_trigrams, get_suggested_search_operators, normalize_category,
    parse_search_query, tokenize, LattisSearchEngine, ParsedOperators, ParsedQuery,
};
pub use types::{
    MerkleSibling, Note, NoteCategory, NoteSecurityMeta, PqKeyPairMeta, SearchHit,
    SearchQueryResult, SearchSegment, StarknetIntegrityBatch, StarknetMerkleProof,
};
