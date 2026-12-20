import {
  bytesToBase64,
  base64ToBytes,
  computeCanonicalNoteDigest,
  isFips203KeyPair,
  unsealNoteWithPqVault,
} from './pqVault';
import { Note, NoteCategory } from '../types';
import type { PqKeyPairMeta } from '../types';

/**
 * Zero-knowledge encrypted backup of the workspace ML-KEM-768 + SLH-DSA keypair.
 *
 * The keypair is serialized, then wrapped with AES-256-GCM using a key derived
 * from a user passphrase via PBKDF2-SHA256 (600,000 iterations, random 16-byte
 * salt, random 12-byte IV). The passphrase and the plaintext key material never
 * leave the client: the versioned `lattis-pq-key-backup-v1` envelope contains
 * only the ciphertext, KDF parameters, and public key metadata.
 */

export const PQ_KEY_BACKUP_VERSION = 'lattis-pq-key-backup-v1';
export const PQ_KEY_BACKUP_PBKDF2_ITERATIONS = 600_000;
/** Upper bound accepted on import so a hostile bundle cannot stall the client in a KDF loop. */
export const PQ_KEY_BACKUP_PBKDF2_MAX_ITERATIONS = 10_000_000;
const SALT_BYTES = 16;
const IV_BYTES = 12;
const GCM_TAG_BYTES = 16;
const PASSPHRASE_MIN_LENGTH = 12;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
const KEY_ID = /^[\w-]{1,128}$/;
const FINGERPRINT = /^[a-f0-9]{8}:[a-f0-9]{8}:[a-f0-9]{8}:[a-f0-9]{8}$/;

export type PqKeyBackupErrorCode =
  | 'malformed'
  | 'unsupported-version'
  | 'weak-kdf'
  | 'wrong-passphrase'
  | 'key-mismatch'
  | 'invalid-key'
  | 'weak-passphrase';

export class PqKeyBackupError extends Error {
  readonly code: PqKeyBackupErrorCode;
  constructor(code: PqKeyBackupErrorCode, message: string) {
    super(message);
    this.name = 'PqKeyBackupError';
    this.code = code;
  }
}

interface PqKeyBackupEnvelope {
  version: string;
  keyId: string;
  publicKeyFingerprint: string;
  createdAt: number;
  kdf: { name: string; hash: string; iterations: number };
  salt: string;
  iv: string;
  ciphertext: string;
}

function getSubtle(): SubtleCrypto {
  if (typeof globalThis !== 'undefined' && globalThis.crypto?.subtle) {
    return globalThis.crypto.subtle;
  }
  throw new Error('Web Crypto SubtleCrypto is unavailable in this environment.');
}

/**
 * Returns null when the passphrase is strong enough to wrap a workspace key,
 * otherwise an actionable explanation of what to improve.
 */
export function validateBackupPassphrase(passphrase: string): string | null {
  if (passphrase.length < PASSPHRASE_MIN_LENGTH) {
    return `Use at least ${PASSPHRASE_MIN_LENGTH} characters for the backup passphrase.`;
  }
  const classes =
    (/[a-z]/.test(passphrase) ? 1 : 0) +
    (/[A-Z]/.test(passphrase) ? 1 : 0) +
    (/[0-9]/.test(passphrase) ? 1 : 0) +
    (/[^a-zA-Z0-9]/.test(passphrase) ? 1 : 0);
  if (classes < 3) {
    return 'Mix at least three of: lowercase, uppercase, digits, and symbols.';
  }
  return null;
}

async function deriveWrappingKey(
  passphrase: string,
  salt: Uint8Array,
  iterations: number
): Promise<CryptoKey> {
  const passphraseBytes = textEncoder.encode(passphrase);
  let keyMaterial: CryptoKey;
  try {
    keyMaterial = await getSubtle().importKey('raw', passphraseBytes as BufferSource, { name: 'PBKDF2' }, false, [
      'deriveKey',
    ]);
  } finally {
    passphraseBytes.fill(0);
  }
  return getSubtle().deriveKey(
    {
      name: 'PBKDF2',
      salt: salt as BufferSource,
      iterations,
      hash: 'SHA-256',
    },
    keyMaterial,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

/**
 * Encrypts the workspace keypair into a versioned JSON envelope ready for download.
 * Throws PqKeyBackupError when the passphrase is too weak or the keypair is not a
 * complete FIPS 203 ML-KEM-768 + FIPS 205 SLH-DSA pair.
 */
export async function exportPqKeyBackup(keyPair: PqKeyPairMeta, passphrase: string): Promise<string> {
  const weakness = validateBackupPassphrase(passphrase);
  if (weakness) throw new PqKeyBackupError('weak-passphrase', weakness);
  if (!isFips203KeyPair(keyPair)) {
    throw new PqKeyBackupError(
      'invalid-key',
      'Only a FIPS 203 ML-KEM-768 workspace keypair can be backed up. Rotate the workspace key first.'
    );
  }

  const salt = crypto.getRandomValues(new Uint8Array(SALT_BYTES));
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const wrappingKey = await deriveWrappingKey(passphrase, salt, PQ_KEY_BACKUP_PBKDF2_ITERATIONS);

  const plaintext = textEncoder.encode(JSON.stringify(keyPair));
  let ciphertext: ArrayBuffer;
  try {
    ciphertext = await getSubtle().encrypt(
      { name: 'AES-GCM', iv: iv as BufferSource },
      wrappingKey,
      plaintext as BufferSource
    );
  } finally {
    plaintext.fill(0);
  }

  const envelope: PqKeyBackupEnvelope = {
    version: PQ_KEY_BACKUP_VERSION,
    keyId: keyPair.keyId,
    publicKeyFingerprint: keyPair.publicKeyFingerprint,
    createdAt: Date.now(),
    kdf: {
      name: 'PBKDF2',
      hash: 'SHA-256',
      iterations: PQ_KEY_BACKUP_PBKDF2_ITERATIONS,
    },
    salt: bytesToBase64(salt),
    iv: bytesToBase64(iv),
    ciphertext: bytesToBase64(new Uint8Array(ciphertext)),
  };
  return JSON.stringify(envelope, null, 2);
}

function strictBase64Bytes(value: unknown, expectedBytes: number | null, field: string): Uint8Array {
  if (typeof value !== 'string' || !BASE64.test(value) || value.length % 4 !== 0) {
    throw new PqKeyBackupError(
      'malformed',
      `This file is not a valid Lattis PQ key backup: the ${field} field is missing or corrupted.`
    );
  }
  const bytes = base64ToBytes(value);
  if (expectedBytes !== null && bytes.length !== expectedBytes) {
    throw new PqKeyBackupError(
      'malformed',
      `This file is not a valid Lattis PQ key backup: the ${field} field has the wrong length.`
    );
  }
  return bytes;
}

function parseEnvelope(bundleJson: string): PqKeyBackupEnvelope {
  let raw: unknown;
  try {
    raw = JSON.parse(bundleJson);
  } catch {
    throw new PqKeyBackupError(
      'malformed',
      'This file is not valid JSON. Choose the .lattis-key.json file exported from the Account dialog.'
    );
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new PqKeyBackupError(
      'malformed',
      'This file is not a Lattis PQ key backup. Choose the .lattis-key.json file exported from the Account dialog.'
    );
  }
  const envelope = raw as Record<string, unknown>;

  if (envelope.version !== undefined && envelope.version !== PQ_KEY_BACKUP_VERSION) {
    throw new PqKeyBackupError(
      'unsupported-version',
      `This backup uses unsupported format "${String(envelope.version)}". Export a fresh backup from the original device.`
    );
  }
  if (envelope.version !== PQ_KEY_BACKUP_VERSION) {
    throw new PqKeyBackupError(
      'malformed',
      'This file is not a Lattis PQ key backup: the version marker is missing.'
    );
  }

  if (typeof envelope.keyId !== 'string' || !KEY_ID.test(envelope.keyId)) {
    throw new PqKeyBackupError('malformed', 'This backup has a missing or invalid keyId.');
  }
  if (typeof envelope.publicKeyFingerprint !== 'string' || !FINGERPRINT.test(envelope.publicKeyFingerprint)) {
    throw new PqKeyBackupError('malformed', 'This backup has a missing or invalid public key fingerprint.');
  }
  if (
    typeof envelope.createdAt !== 'number' ||
    !Number.isFinite(envelope.createdAt) ||
    envelope.createdAt <= 0
  ) {
    throw new PqKeyBackupError('malformed', 'This backup has a missing or invalid creation timestamp.');
  }

  const kdf = envelope.kdf as Record<string, unknown> | undefined;
  if (!kdf || typeof kdf !== 'object' || kdf.name !== 'PBKDF2' || kdf.hash !== 'SHA-256') {
    throw new PqKeyBackupError(
      'weak-kdf',
      'This backup was created with unsupported encryption parameters and cannot be trusted.'
    );
  }
  if (
    typeof kdf.iterations !== 'number' ||
    !Number.isInteger(kdf.iterations) ||
    kdf.iterations < PQ_KEY_BACKUP_PBKDF2_ITERATIONS ||
    kdf.iterations > PQ_KEY_BACKUP_PBKDF2_MAX_ITERATIONS
  ) {
    throw new PqKeyBackupError(
      'weak-kdf',
      'This backup was created with weakened or impossible encryption parameters and cannot be trusted.'
    );
  }

  return {
    version: envelope.version,
    keyId: envelope.keyId,
    publicKeyFingerprint: envelope.publicKeyFingerprint,
    createdAt: envelope.createdAt,
    kdf: { name: 'PBKDF2', hash: 'SHA-256', iterations: kdf.iterations },
    salt: envelope.salt as string,
    iv: envelope.iv as string,
    ciphertext: envelope.ciphertext as string,
  };
}

/**
 * Decrypts a `lattis-pq-key-backup-v1` envelope with the user passphrase.
 * Schema, KDF bounds, the GCM authentication tag, and the decrypted keypair's
 * identity are all validated strictly; failures raise actionable errors.
 */
export async function importPqKeyBackup(bundleJson: string, passphrase: string): Promise<PqKeyPairMeta> {
  const envelope = parseEnvelope(bundleJson);

  const salt = strictBase64Bytes(envelope.salt, SALT_BYTES, 'salt');
  const iv = strictBase64Bytes(envelope.iv, IV_BYTES, 'iv');
  const ciphertext = strictBase64Bytes(envelope.ciphertext, null, 'ciphertext');
  if (ciphertext.length < GCM_TAG_BYTES + 1) {
    throw new PqKeyBackupError(
      'malformed',
      'This backup is truncated: the ciphertext is too short to carry its authentication tag.'
    );
  }

  const wrappingKey = await deriveWrappingKey(passphrase, salt, envelope.kdf.iterations);

  let plaintext: Uint8Array;
  try {
    plaintext = new Uint8Array(
      await getSubtle().decrypt({ name: 'AES-GCM', iv: iv as BufferSource }, wrappingKey, ciphertext as BufferSource)
    );
  } catch {
    throw new PqKeyBackupError(
      'wrong-passphrase',
      'The passphrase is incorrect or the backup file was tampered with. Re-enter the exact passphrase used during export.'
    );
  }

  try {
    let parsed: unknown;
    try {
      parsed = JSON.parse(textDecoder.decode(plaintext));
    } catch {
      throw new PqKeyBackupError(
        'malformed',
        'The decrypted backup payload is corrupted. Export a fresh backup from the original device.'
      );
    }
    const keyPair = parsed as PqKeyPairMeta;
    if (!isFips203KeyPair(keyPair)) {
      throw new PqKeyBackupError(
        'malformed',
        'The decrypted backup does not contain a complete FIPS 203 ML-KEM-768 keypair.'
      );
    }
    if (keyPair.keyId !== envelope.keyId || keyPair.publicKeyFingerprint !== envelope.publicKeyFingerprint) {
      throw new PqKeyBackupError(
        'key-mismatch',
        'The decrypted key does not match this backup envelope. The file may be corrupted or tampered with.'
      );
    }
    return keyPair;
  } finally {
    plaintext.fill(0);
  }
}

/* -------------------------------------------------------------------------- */
/* Key import note migration helpers                                          */
/*                                                                            */
/* Importing a backup replaces the stored workspace key. Notes that are still */
/* readable locally but sealed under the retiring key must be re-sealed with  */
/* the imported key before it is discarded, or their cloud copies become      */
/* unrecoverable. Locked notes are decrypted with the imported key instead.   */
/* Because decryption and sealing are async, the live note can change while   */
/* the work runs; the merge helpers below never roll back a newer snapshot.   */
/* -------------------------------------------------------------------------- */

/**
 * A readable sealed note must be re-sealed before the key it depends on is discarded.
 * Notes already sealed with the imported key, unsealed notes, and locked notes are excluded.
 */
export function noteNeedsResealForKeyImport(note: Note, importedKeyId: string): boolean {
  return Boolean(
    note.security.sealed && !note.security.locked && note.security.kemKeyId !== importedKeyId
  );
}

function sameNotePlaintext(a: Note, b: Note): boolean {
  return (
    a.title === b.title &&
    a.content === b.content &&
    a.summary === b.summary &&
    a.category === b.category &&
    a.tags.length === b.tags.length &&
    a.tags.every((tag, i) => tag === b.tags[i])
  );
}

function sameNoteEnvelope(a: Note, b: Note): boolean {
  return (
    a.security.cipherPayload === b.security.cipherPayload &&
    a.security.ivBase64 === b.security.ivBase64 &&
    a.security.kemCiphertext === b.security.kemCiphertext
  );
}

/**
 * Applies a re-sealed envelope onto the live note only when its plaintext and envelope
 * still match the snapshot the re-seal was computed from. All other fields (syncVersion,
 * deletedAt, pinned, …) come from the live note so a concurrent update is never rolled back.
 */
export function mergeResealedNoteForKeyImport(current: Note, snapshotNote: Note, resealed: Note): Note {
  if (!sameNotePlaintext(current, snapshotNote) || !sameNoteEnvelope(current, snapshotNote)) {
    return current;
  }
  return { ...current, security: resealed.security, updatedAt: resealed.updatedAt };
}

export interface RecoveredKeyImportNote {
  cipherPayload: string;
  ivBase64: string;
  kemCiphertext: string;
  title: string;
  content: string;
  summary: string;
  category: NoteCategory;
  tags: string[];
  contentDigest: string;
}

/**
 * Decrypts a locked note's envelope with the imported keypair and returns the recovered
 * plaintext plus the exact envelope it came from. Returns null when the envelope was
 * sealed under a different key, so the note stays locked.
 */
export async function recoverLockedNoteWithImportedKey(
  note: Note,
  keyPair: PqKeyPairMeta
): Promise<RecoveredKeyImportNote | null> {
  if (!note.security.cipherPayload || !note.security.ivBase64 || !note.security.kemCiphertext) {
    return null;
  }
  try {
    const clear = await unsealNoteWithPqVault(note.security, keyPair);
    const category = Object.values(NoteCategory).includes(clear.category as NoteCategory)
      ? (clear.category as NoteCategory)
      : NoteCategory.UNCATEGORIZED;
    const contentDigest = await computeCanonicalNoteDigest({
      id: note.id,
      title: clear.title,
      content: clear.content,
      summary: clear.summary,
      category,
      tags: clear.tags,
    });
    return {
      cipherPayload: note.security.cipherPayload,
      ivBase64: note.security.ivBase64,
      kemCiphertext: note.security.kemCiphertext,
      title: clear.title,
      content: clear.content,
      summary: clear.summary,
      category,
      tags: clear.tags,
      contentDigest,
    };
  } catch {
    return null;
  }
}

/**
 * Applies recovered plaintext onto the live note only when it is still locked and still
 * carries the exact envelope that was decrypted. The plaintext is a pure function of the
 * envelope ciphertext, so applying it can never roll back content — while syncVersion,
 * updatedAt, deletedAt, and every other field always come from the live note.
 */
export function mergeRecoveredNoteForKeyImport(current: Note, recovery: RecoveredKeyImportNote): Note {
  if (!current.security.locked) return current;
  if (
    current.security.cipherPayload !== recovery.cipherPayload ||
    current.security.ivBase64 !== recovery.ivBase64 ||
    current.security.kemCiphertext !== recovery.kemCiphertext
  ) {
    return current;
  }
  return {
    ...current,
    title: recovery.title,
    content: recovery.content,
    summary: recovery.summary,
    category: recovery.category,
    tags: recovery.tags,
    security: { ...current.security, locked: undefined, contentDigest: recovery.contentDigest },
  };
}
