/* tslint:disable */
/* eslint-disable */

/**
 * Conflict-free replicated note document backed by Loro.
 */
export class WasmNoteCrdtDoc {
    free(): void;
    [Symbol.dispose](): void;
    content(): string;
    deleteText(pos: number, len: number): void;
    /**
     * Deterministic snapshot bytes capturing state + history.
     */
    exportSnapshot(): Uint8Array;
    /**
     * All local updates, for replication to other peers.
     */
    exportUpdates(): Uint8Array;
    /**
     * Imports a snapshot or update blob produced by any replica.
     */
    import(bytes: Uint8Array | number[]): void;
    insertText(pos: number, s: string): void;
    constructor(peer_id: bigint);
    setContent(content: string): void;
    setTags(tags_json: string): void;
    setTitle(title: string): void;
    /**
     * Deterministic JSON rendering of the note state.
     */
    stateJson(): string;
    title(): string;
}

/**
 * BM25F/trigram/fuzzy search engine, mirroring `LattisSearchEngine` in
 * `core/lattisSearch.ts`.
 */
export class WasmSearchEngine {
    free(): void;
    [Symbol.dispose](): void;
    /**
     * `notes_json`: JSON array of `Note` objects shaped like `types.ts`.
     */
    constructor(notes_json: string);
    /**
     * Replaces the indexed corpus.
     */
    rebuild(notes_json: string): void;
    /**
     * Returns the full `SearchQueryResult` JSON for `query`.
     */
    search(query: string, limit: number): string;
}

/**
 * `SHA-256` canonical note digest, identical to `computeCanonicalNoteDigest`.
 */
export function computeCanonicalNoteDigest(note_json: string): string;

/**
 * Generates a fresh ML-KEM-768 + SLH-DSA-SHAKE-128f workspace keypair;
 * returns the `PqKeyPairMeta` JSON. Secret keys must stay client-side.
 */
export function generatePqWorkspaceKeyPair(): string;

/**
 * Seals a note (`note_json`) with the workspace keypair (`key_pair_json`);
 * returns the `NoteSecurityMeta` JSON. Interoperable with
 * `sealNoteWithPqVault` in `core/pqVault.ts`.
 */
export function sealNoteWithPqVault(note_json: string, key_pair_json: string): string;

/**
 * Signs a Merkle root with SLH-DSA-SHAKE-128f; returns
 * `{signatureHex, publicKeyHex, algorithm}` JSON.
 */
export function signMerkleRootWithSlhDsa(merkle_root: string, key_pair_json: string, sepolia_block_hash?: string | null): string;

/**
 * Unseals a note; returns the plaintext `{title, content, summary,
 * category, tags}` JSON.
 */
export function unsealNoteWithPqVault(security_json: string, key_pair_json: string): string;

/**
 * Verifies an SLH-DSA-SHAKE-128f Merkle root signature.
 */
export function verifyMerkleRootSlhDsaSignature(merkle_root: string, signature_hex: string, public_key_hex: string, sepolia_block_hash?: string | null): boolean;
