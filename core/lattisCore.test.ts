import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  LattisSearchEngine,
  damerauLevenshtein,
  parseSearchQuery,
} from './lattisSearch';
import {
  base64ToBytes,
  buildStarknetMerkleBatch,
  generatePqWorkspaceKeyPair,
  isNoteEligibleForStarknetBatch,
  sealNoteWithPqVault,
  unsealNoteWithPqVault,
  verifyNoteAgainstStarknetBatch,
} from './pqVault';
import {
  exportPqKeyBackup,
  importPqKeyBackup,
  mergeRecoveredNoteForKeyImport,
  mergeResealedNoteForKeyImport,
  noteNeedsResealForKeyImport,
  PQ_KEY_BACKUP_PBKDF2_ITERATIONS,
  PQ_KEY_BACKUP_VERSION,
  PqKeyBackupError,
  recoverLockedNoteWithImportedKey,
  validateBackupPassphrase,
} from './pqKeyBackup';
import { computeWordDiff } from './diffUtils';
import { createSeedNotes } from './seedWorkspace';
import { NoteSaveQueue } from './noteSaveQueue';
import { decryptOtpShare, encryptNoteForOtpShare, generateOtpCode } from './otpShare';
import { applyWordSuggestion, computeInlineGhostCompletion, getWordSuggestions } from './wordSuggest';
import {
  detectCodeLanguage,
  parseNoteBlocksAuto,
  tokenizeCode,
} from './codeAutoDetect';
import {
  hasRichMarkdownStructure,
  parseInlineMarkdown,
  parseMarkdownProseLines,
} from './markdownFormat';
import {
  exportWorkspaceAsJson,
  exportWorkspaceAsMarkdownBundle,
  parseImportedJsonBackup,
  parseImportedMarkdownBundle,
  parseImportedMarkdownFile,
} from './workspacePortability';
import { Note, NoteCategory } from '../types';

test('damerauLevenshtein handles transpositions and edits accurately', () => {
  assert.equal(damerauLevenshtein('starknet', 'starknet'), 0);
  assert.equal(damerauLevenshtein('starknet', 'satrknet'), 1); // transposition
  assert.equal(damerauLevenshtein('gateway', 'gatewy'), 1); // deletion
  assert.equal(damerauLevenshtein('failover', 'failovr'), 1);
  assert.ok(damerauLevenshtein('quantum', 'banana', 2) > 2);
});

test('parseSearchQuery extracts operators, phrases, and free terms', () => {
  const parsed = parseSearchQuery('gatewy cat:architecture tag:sync is:pinned pq:sealed "edge relays"');
  assert.equal(parsed.operators.category, 'architecture');
  assert.equal(parsed.operators.tag, 'sync');
  assert.equal(parsed.operators.pinned, true);
  assert.equal(parsed.operators.sealed, true);
  assert.deepEqual(parsed.phrases, ['edge relays']);
  assert.deepEqual(parsed.terms, ['gatewy']);
});

test('LattisSearchEngine ranks exact title/tag matches highest and tolerates typos', () => {
  const notes = createSeedNotes();
  const engine = new LattisSearchEngine(notes);

  // Fuzzy typo query + operator
  const typoRes = engine.search('gatewy cat:architecture');
  assert.ok(typoRes.hits.length >= 1, 'Expected fuzzy hit for gatewy in Architecture');
  assert.equal(typoRes.hits[0].note.id, 'note-arch-gateway');
  assert.equal(typoRes.hits[0].fuzzyMatched, true);

  // Highlight segments must reconstruct exact title text without loss
  const rebuiltTitle = typoRes.hits[0].titleSegments.map((s) => s.text).join('');
  assert.equal(rebuiltTitle, typoRes.hits[0].note.title);

  // Operator-only query for raw unorganized notes
  const rawRes = engine.search('status:raw');
  assert.ok(rawRes.hits.length >= 1);
  assert.ok(rawRes.hits.every((h) => h.note.aiStatus === 'raw'));
});

test('LattisSearchEngine stays ultra-fast across 300 documents', () => {
  const base = createSeedNotes();
  const bulk: Note[] = [];
  for (let i = 0; i < 300; i++) {
    const src = base[i % base.length];
    bulk.push({
      ...src,
      id: `bench-${i}`,
      title: `${src.title} #${i}`,
      category: i % 2 === 0 ? NoteCategory.ARCHITECTURE : NoteCategory.CODE,
    });
  }
  const engine = new LattisSearchEngine(bulk);
  const res = engine.search('starknet merkle');
  assert.ok(res.hits.length > 0);
  assert.ok(res.elapsedMs < 40, `Expected fast search, got ${res.elapsedMs}ms`);
});

test('PQ Vault seals, unseals, anchors Starknet Merkle batch, and detects 1-bit tampering', async () => {
  const keyPair = await generatePqWorkspaceKeyPair();
  assert.ok(keyPair.keyId.startsWith('kem768_'));

  const notes = createSeedNotes().slice(0, 4);
  const sealedNotes: Note[] = [];
  for (const n of notes) {
    const security = await sealNoteWithPqVault(n, keyPair);
    assert.equal(security.sealed, true);
    assert.ok(security.cipherPayload && !security.cipherPayload.includes(n.title));
    sealedNotes.push({ ...n, security });
  }

  // Round-trip decryption check
  const decrypted = await unsealNoteWithPqVault(sealedNotes[0].security, keyPair);
  assert.equal(decrypted.title, sealedNotes[0].title);
  assert.equal(decrypted.content, sealedNotes[0].content);

  // Build Starknet Merkle batch & verify valid proof
  const batch = await buildStarknetMerkleBatch(sealedNotes, true);
  assert.equal(batch.leafCount, 4);
  assert.ok(batch.merkleRoot.startsWith('0x'));

  const okCheck = await verifyNoteAgainstStarknetBatch(sealedNotes[1], batch);
  assert.equal(okCheck.valid, true);
  assert.equal(okCheck.computedRoot, batch.merkleRoot);

  // Tamper check (1 character modification) MUST fail verification
  const tamperedCheck = await verifyNoteAgainstStarknetBatch(
    sealedNotes[1],
    batch,
    `${sealedNotes[1].content} `
  );
  assert.equal(tamperedCheck.valid, false);
  assert.notEqual(tamperedCheck.computedRoot, batch.merkleRoot);
});

test('a locked note cannot be verified or added to a new integrity batch', async () => {
  const keyPair = await generatePqWorkspaceKeyPair();
  const note = createSeedNotes()[0];
  const sealed = { ...note, security: await sealNoteWithPqVault(note, keyPair) };
  const batch = await buildStarknetMerkleBatch([sealed], true);
  const locked = { ...sealed, title: 'Locked note', content: '', security: { ...sealed.security, locked: true } };
  const result = await verifyNoteAgainstStarknetBatch(locked, batch);
  assert.equal(result.unavailable, true);
  assert.match(result.reason, /device that can decrypt it/);
  await assert.rejects(buildStarknetMerkleBatch([locked], true), /Seal at least one note/);
  const mixed = [sealed, { ...locked, id: 'locked' }, { ...note, id: 'unsealed', security: { sealed: false } }];
  assert.equal(mixed.filter(isNoteEligibleForStarknetBatch).length, 1);
  assert.equal((await buildStarknetMerkleBatch(mixed, true)).leafCount, 1);
});

test('PQ key backup round-trips export/import without leaking plaintext key material', async () => {
  const keyPair = await generatePqWorkspaceKeyPair();
  const passphrase = 'X9!correct-horse-battery-staple';

  const bundleJson = await exportPqKeyBackup(keyPair, passphrase);
  const envelope = JSON.parse(bundleJson);

  assert.equal(envelope.version, PQ_KEY_BACKUP_VERSION);
  assert.equal(envelope.keyId, keyPair.keyId);
  assert.equal(envelope.publicKeyFingerprint, keyPair.publicKeyFingerprint);
  assert.equal(envelope.kdf.name, 'PBKDF2');
  assert.equal(envelope.kdf.hash, 'SHA-256');
  assert.ok(envelope.kdf.iterations >= 600_000);
  assert.equal(envelope.kdf.iterations, PQ_KEY_BACKUP_PBKDF2_ITERATIONS);
  assert.equal(base64ToBytes(envelope.salt).length, 16);
  assert.equal(base64ToBytes(envelope.iv).length, 12);
  assert.ok(base64ToBytes(envelope.ciphertext).length > 16);

  // The bundle must never carry plaintext key material.
  assert.ok(!bundleJson.includes(keyPair.kemSecretKeyBase64!));
  assert.ok(!bundleJson.includes(keyPair.slhSecretKeyHex!));
  assert.ok(!bundleJson.includes(keyPair.secretSeedHex));
  assert.ok(!bundleJson.includes(keyPair.kemPublicKeyBase64!));

  const imported = await importPqKeyBackup(bundleJson, passphrase);
  assert.deepEqual(imported, keyPair);
});

test('PQ key backup rejects a wrong passphrase with an actionable error', async () => {
  const keyPair = await generatePqWorkspaceKeyPair();
  const bundleJson = await exportPqKeyBackup(keyPair, 'X9!correct-horse-battery-staple');

  const failure = await importPqKeyBackup(bundleJson, 'X9!wrong-horse-battery-staple').catch((e) => e);
  assert.ok(failure instanceof PqKeyBackupError);
  assert.equal(failure.code, 'wrong-passphrase');
  assert.match(failure.message, /passphrase is incorrect or the backup file was tampered with/);
});

test('PQ key backup rejects tampered ciphertext via the GCM authentication tag', async () => {
  const keyPair = await generatePqWorkspaceKeyPair();
  const passphrase = 'X9!correct-horse-battery-staple';
  const envelope = JSON.parse(await exportPqKeyBackup(keyPair, passphrase));

  // Flip one base64 character in the ciphertext body, keeping the alphabet valid.
  const at = 12;
  const original = envelope.ciphertext[at];
  envelope.ciphertext =
    envelope.ciphertext.slice(0, at) + (original === 'A' ? 'B' : 'A') + envelope.ciphertext.slice(at + 1);

  const failure = await importPqKeyBackup(JSON.stringify(envelope), passphrase).catch((e) => e);
  assert.ok(failure instanceof PqKeyBackupError);
  assert.equal(failure.code, 'wrong-passphrase');

  // Truncating away the authentication tag is a malformed bundle, not a decrypt failure.
  envelope.ciphertext = Buffer.from(base64ToBytes(envelope.ciphertext).subarray(0, 8)).toString('base64');
  const truncated = await importPqKeyBackup(JSON.stringify(envelope), passphrase).catch((e) => e);
  assert.ok(truncated instanceof PqKeyBackupError);
  assert.equal(truncated.code, 'malformed');
});

test('PQ key backup rejects malformed bundles, foreign versions, and weakened KDF parameters', async () => {
  const keyPair = await generatePqWorkspaceKeyPair();
  const passphrase = 'X9!correct-horse-battery-staple';
  const envelope = JSON.parse(await exportPqKeyBackup(keyPair, passphrase));

  const expectCode = async (bundle: string, code: string) => {
    const failure = await importPqKeyBackup(bundle, passphrase).catch((e) => e);
    assert.ok(failure instanceof PqKeyBackupError, `expected PqKeyBackupError for ${code}`);
    assert.equal(failure.code, code);
  };

  await expectCode('this is not json', 'malformed');
  await expectCode('42', 'malformed');
  await expectCode(JSON.stringify({ version: PQ_KEY_BACKUP_VERSION }), 'malformed');
  await expectCode(JSON.stringify({ ...envelope, version: 'lattis-pq-key-backup-v0' }), 'unsupported-version');
  await expectCode(
    JSON.stringify({ ...envelope, kdf: { ...envelope.kdf, iterations: 100_000 } }),
    'weak-kdf'
  );
  await expectCode(
    JSON.stringify({ ...envelope, kdf: { ...envelope.kdf, hash: 'SHA-1' } }),
    'weak-kdf'
  );
  await expectCode(
    JSON.stringify({ ...envelope, salt: Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]).toString('base64') }),
    'malformed'
  );
  await expectCode(JSON.stringify({ ...envelope, publicKeyFingerprint: 'not-a-fingerprint' }), 'malformed');
});

test('PQ key backup detects an envelope/payload key mismatch after decryption', async () => {
  const keyPair = await generatePqWorkspaceKeyPair();
  const otherKeyPair = await generatePqWorkspaceKeyPair();
  const passphrase = 'X9!correct-horse-battery-staple';
  const envelope = JSON.parse(await exportPqKeyBackup(keyPair, passphrase));

  // Grafting another key's identity onto the envelope must fail after decryption.
  envelope.keyId = otherKeyPair.keyId;
  envelope.publicKeyFingerprint = otherKeyPair.publicKeyFingerprint;
  const failure = await importPqKeyBackup(JSON.stringify(envelope), passphrase).catch((e) => e);
  assert.ok(failure instanceof PqKeyBackupError);
  assert.equal(failure.code, 'key-mismatch');
});

test('PQ key backup refuses weak passphrases and incomplete keypairs at export', async () => {
  const keyPair = await generatePqWorkspaceKeyPair();

  assert.ok(validateBackupPassphrase('short1!A') !== null);
  assert.ok(validateBackupPassphrase('alllowercaseletters') !== null);
  assert.equal(validateBackupPassphrase('X9!correct-horse-battery-staple'), null);

  const weak = await exportPqKeyBackup(keyPair, 'short').catch((e) => e);
  assert.ok(weak instanceof PqKeyBackupError);
  assert.equal(weak.code, 'weak-passphrase');

  const legacyKeyPair = { ...keyPair, kemSecretKeyBase64: undefined };
  const incomplete = await exportPqKeyBackup(legacyKeyPair, 'X9!correct-horse-battery-staple').catch((e) => e);
  assert.ok(incomplete instanceof PqKeyBackupError);
  assert.equal(incomplete.code, 'invalid-key');
});

test('key import re-seals readable notes sealed with the retiring key so cloud copies stay recoverable', async () => {
  const { decodeSealedNote, parseCloudNote, serializeNoteForCloud } = await import('./noteSync');
  const deviceKey = await generatePqWorkspaceKeyPair();
  const backupKey = await generatePqWorkspaceKeyPair();
  const base = createSeedNotes()[0];

  // A note sealed with this device's own key must migrate before that key is discarded;
  // notes already sealed with the imported key, unsealed notes, and locked notes must not.
  const sealedWithDeviceKey = { ...base, security: await sealNoteWithPqVault(base, deviceKey) };
  assert.equal(noteNeedsResealForKeyImport(sealedWithDeviceKey, backupKey.keyId), true);
  assert.equal(noteNeedsResealForKeyImport(sealedWithDeviceKey, deviceKey.keyId), false);
  const sealedWithBackupKey = { ...base, security: await sealNoteWithPqVault(base, backupKey) };
  assert.equal(noteNeedsResealForKeyImport(sealedWithBackupKey, backupKey.keyId), false);
  assert.equal(noteNeedsResealForKeyImport({ ...base, security: { sealed: false } }, backupKey.keyId), false);
  assert.equal(
    noteNeedsResealForKeyImport(
      { ...sealedWithDeviceKey, security: { ...sealedWithDeviceKey.security, locked: true } },
      backupKey.keyId
    ),
    false
  );

  // Without migration the cloud envelope depends on the destroyed device key: a fresh device
  // importing only the backup key cannot recover the note.
  const legacyRow = { ...await serializeNoteForCloud(sealedWithDeviceKey, deviceKey), id: base.id };
  assert.equal(decodeSealedNote(legacyRow.content)?.kemKeyId, deviceKey.keyId);
  assert.equal((await parseCloudNote(legacyRow, backupKey)).security.locked, true);

  // The migration path: re-seal with the imported key before install, then upload.
  const resealed = {
    ...sealedWithDeviceKey,
    security: await sealNoteWithPqVault(sealedWithDeviceKey, backupKey),
    updatedAt: sealedWithDeviceKey.updatedAt + 1,
  };
  const payload = await serializeNoteForCloud(resealed, backupKey);
  assert.equal(decodeSealedNote(payload.content)?.kemKeyId, backupKey.keyId);
  const row = { ...payload, id: base.id };
  const freshDeviceView = await parseCloudNote(row, backupKey);
  assert.equal(freshDeviceView.security.locked, undefined);
  assert.equal(freshDeviceView.content, base.content);
  assert.equal(freshDeviceView.title, base.title);
});

test('recoverLockedNoteWithImportedKey decrypts only envelopes the imported key can open', async () => {
  const backupKey = await generatePqWorkspaceKeyPair();
  const otherKey = await generatePqWorkspaceKeyPair();
  const base = createSeedNotes()[0];
  const security = await sealNoteWithPqVault(base, backupKey);
  const locked: Note = {
    ...base,
    title: 'Locked note',
    content: '',
    summary: '',
    tags: [],
    security: { ...security, locked: true },
  };

  const recovery = await recoverLockedNoteWithImportedKey(locked, backupKey);
  assert.ok(recovery);
  assert.equal(recovery.title, base.title);
  assert.equal(recovery.content, base.content);
  assert.equal(recovery.cipherPayload, security.cipherPayload);
  assert.equal(recovery.ivBase64, security.ivBase64);
  assert.equal(recovery.kemCiphertext, security.kemCiphertext);
  assert.ok(recovery.contentDigest);

  assert.equal(await recoverLockedNoteWithImportedKey(locked, otherKey), null);
  assert.equal(await recoverLockedNoteWithImportedKey({ ...locked, security: { sealed: true, locked: true } }, backupKey), null);
});

test('mergeRecoveredNoteForKeyImport applies plaintext without rolling back a newer snapshot', async () => {
  const backupKey = await generatePqWorkspaceKeyPair();
  const base = createSeedNotes()[0];
  const security = await sealNoteWithPqVault(base, backupKey);
  const lockedSnapshot: Note = {
    ...base,
    title: 'Locked note',
    content: '',
    summary: '',
    tags: [],
    security: { ...security, locked: true },
  };
  const recovery = (await recoverLockedNoteWithImportedKey(lockedSnapshot, backupKey))!;

  // Unchanged live note: plaintext is applied and the note unlocks.
  const merged = mergeRecoveredNoteForKeyImport(lockedSnapshot, recovery);
  assert.equal(merged.content, base.content);
  assert.equal(merged.title, base.title);
  assert.equal(merged.security.locked, undefined);
  assert.equal(merged.security.contentDigest, recovery.contentDigest);

  // A concurrent websocket update or trash move during async recovery must survive:
  // the plaintext belongs to the unchanged envelope, so it is still applied, but every
  // other field (syncVersion, deletedAt, pinned, updatedAt) comes from the live note.
  const concurrent: Note = {
    ...lockedSnapshot,
    pinned: true,
    deletedAt: 1_900_000_000_000,
    updatedAt: lockedSnapshot.updatedAt + 5000,
    syncVersion: 7,
  };
  const mergedLive = mergeRecoveredNoteForKeyImport(concurrent, recovery);
  assert.equal(mergedLive.content, base.content);
  assert.equal(mergedLive.pinned, true);
  assert.equal(mergedLive.deletedAt, 1_900_000_000_000);
  assert.equal(mergedLive.updatedAt, concurrent.updatedAt);
  assert.equal(mergedLive.syncVersion, 7);

  // A live note whose envelope changed (re-sealed or replaced by a newer websocket update)
  // must be kept as-is: the recovered plaintext belongs to a different ciphertext.
  const resealedLive: Note = {
    ...lockedSnapshot,
    security: {
      ...await sealNoteWithPqVault(base, backupKey),
      locked: true,
    },
  };
  assert.equal(mergeRecoveredNoteForKeyImport(resealedLive, recovery), resealedLive);

  // A live note that is no longer locked is never overwritten.
  const unlockedLive: Note = { ...base, security: { ...security } };
  assert.equal(mergeRecoveredNoteForKeyImport(unlockedLive, recovery), unlockedLive);
});

test('mergeResealedNoteForKeyImport never rolls back concurrent edits during key import', async () => {
  const deviceKey = await generatePqWorkspaceKeyPair();
  const backupKey = await generatePqWorkspaceKeyPair();
  const base = createSeedNotes()[0];
  const snapshotNote: Note = { ...base, security: await sealNoteWithPqVault(base, deviceKey) };
  const resealed: Note = {
    ...snapshotNote,
    security: await sealNoteWithPqVault(snapshotNote, backupKey),
    updatedAt: snapshotNote.updatedAt + 1,
  };

  // Unchanged live note: the new envelope is applied and metadata is preserved.
  const merged = mergeResealedNoteForKeyImport(snapshotNote, snapshotNote, resealed);
  assert.equal(merged.security.kemKeyId, backupKey.keyId);
  assert.equal(merged.security.cipherPayload, resealed.security.cipherPayload);
  assert.equal(merged.updatedAt, resealed.updatedAt);
  assert.equal(merged.content, base.content);

  // Metadata-only concurrent change (pin, sync version): envelope migrates, metadata survives.
  const pinRaced: Note = { ...snapshotNote, pinned: !snapshotNote.pinned, syncVersion: 11 };
  const mergedPin = mergeResealedNoteForKeyImport(pinRaced, snapshotNote, resealed);
  assert.equal(mergedPin.security.kemKeyId, backupKey.keyId);
  assert.equal(mergedPin.pinned, pinRaced.pinned);
  assert.equal(mergedPin.syncVersion, 11);

  // Concurrent content edit: the re-sealed ciphertext encrypts stale plaintext, so the live
  // note wins unchanged; the edit's own sync re-seals it on upload.
  const editRaced: Note = { ...snapshotNote, content: 'edited during import', updatedAt: snapshotNote.updatedAt + 2 };
  assert.equal(mergeResealedNoteForKeyImport(editRaced, snapshotNote, resealed), editRaced);

  // Concurrent re-seal or envelope replacement: the live note wins unchanged.
  const envelopeRaced: Note = {
    ...snapshotNote,
    security: await sealNoteWithPqVault(snapshotNote, backupKey),
  };
  assert.equal(mergeResealedNoteForKeyImport(envelopeRaced, snapshotNote, resealed), envelopeRaced);
});

test('computeWordDiff accurately detects grammar edits', () => {
  const tokens = computeWordDiff('we gotta fix evry bug', 'we need to fix every bug');
  assert.ok(tokens.some((t) => t.type === 'removed' && t.value.includes('gotta')));
  assert.ok(tokens.some((t) => t.type === 'added' && t.value.includes('every')));
});

test('OTP Share encrypts with 6-digit OTP, decrypts with valid code, rejects wrong OTP and expiry', async () => {
  const sampleNote = createSeedNotes()[0];
  const otp = generateOtpCode();
  assert.match(otp, /^\d{6}$/);

  const now = 1_750_000_000_000;
  const { record } = await encryptNoteForOtpShare({
    note: sampleNote,
    ownerId: 'uid_alice',
    ownerName: 'Alice Cosmaxis',
    ttlMs: 3600_000,
    nowMs: now,
    overrideOtp: '482913',
  });

  // Plaintext must not appear in ciphertext
  assert.ok(!record.encryptedPayload.includes(sampleNote.title));

  // Correct OTP decrypts
  const unlocked = await decryptOtpShare(record, '482913', now + 1000);
  assert.equal(unlocked.title, sampleNote.title);
  assert.equal(unlocked.content, sampleNote.content);

  // Wrong OTP fails
  await assert.rejects(
    () => decryptOtpShare(record, '000000', now + 1000),
    /Invalid 6-digit OTP code/
  );

  // Expired share fails
  await assert.rejects(
    () => decryptOtpShare(record, '482913', now + 3600_001),
    /expired/
  );
});

test('wordSuggest provides prefix completions, next-word predictions, and #tag completions', () => {
  const notes = createSeedNotes();

  const prefixSuggestions = getWordSuggestions('Reviewing post-quan', 19, notes);
  assert.ok(prefixSuggestions.some((s) => s.word === 'post-quantum'));

  const applied = applyWordSuggestion('Reviewing post-quan', 19, prefixSuggestions[0]);
  assert.equal(applied.nextText, 'Reviewing post-quantum ');

  const nextSuggestions = getWordSuggestions('Prepare next ', 13, notes);
  assert.ok(nextSuggestions.some((s) => s.word === 'steps'));

  const tagSuggestions = getWordSuggestions('Tagged #st', 10, notes);
  assert.ok(tagSuggestions.some((s) => s.kind === 'tag' && s.word.startsWith('#st')));

  // Everyday English prefix produces exact untyped suffix inline
  const inlineGhost = computeInlineGhostCompletion('Because sa', 10, notes);
  assert.ok(inlineGhost !== null, 'Expected inline ghost completion for "Because sa"');
  assert.ok(inlineGhost!.suggestion.word.toLowerCase().startsWith('sa'));
  assert.equal(`sa${inlineGhost!.suffix}`.toLowerCase(), inlineGhost!.suggestion.word.toLowerCase());

  // Cursor mid-line before existing text returns null so ghost never collides with right-side text
  const midLine = computeInlineGhostCompletion('Because sa hello', 10, notes);
  assert.equal(midLine, null);
});

test('codeAutoDetect identifies raw fence-free code in Rust, Cairo, SQL, Python, JSON and ignores checklists', () => {
  const mixedNote = `Engineering notes from today's sync.

pub fn seal_payload(buf: &[u8]) -> Result<Vec<u8>, Error> {
    let mut out = Vec::new();
    out.extend_from_slice(buf);
    Ok(out)
}

Also review this Starknet contract:

#[starknet::contract]
mod VaultRegistry {
    #[storage]
    struct Storage {
        root: felt252,
    }
}

And run our retention query:

SELECT user_id, COUNT(*) FROM notes WHERE sealed = true GROUP BY user_id;

- [ ] Finish ML-KEM audit before Friday`;

  const blocks = parseNoteBlocksAuto(mixedNote);
  const codeBlocks = blocks.filter((b) => b.kind === 'code');

  assert.equal(codeBlocks.length, 3);
  assert.equal(codeBlocks[0].language, 'rust');
  assert.equal(codeBlocks[0].fenced, false);
  assert.equal(codeBlocks[1].language, 'cairo');
  assert.equal(codeBlocks[2].language, 'sql');

  // Checklists stay prose, not code
  const checklistBlock = blocks.find((b) => b.content.includes('Finish ML-KEM audit'));
  assert.equal(checklistBlock?.kind, 'prose');

  // Python & JSON direct detection
  const py = detectCodeLanguage('def hash_note(data: str) -> str:\n    return data.strip()');
  assert.equal(py.isCode, true);
  assert.equal(py.language, 'python');

  const json = detectCodeLanguage('{"engine": "lattis", "pq": true}');
  assert.equal(json.isCode, true);
  assert.equal(json.language, 'json');

  // Tokenizer reconstructs original code losslessly
  const rawRust = codeBlocks[0].content;
  const tokens = tokenizeCode(rawRust, 'rust');
  assert.equal(tokens.map((t) => t.value).join(''), rawRust);
});

test('Real NIST FIPS 203 ML-KEM-768 + FIPS 205 SLH-DSA signs, verifies, and rejects wrong keys/tampering', async () => {
  const {
    base64ToBytes,
    isFips203KeyPair,
    signMerkleRootWithSlhDsa,
    verifyMerkleRootSlhDsaSignature,
  } = await import('./pqVault');

  const kp1 = await generatePqWorkspaceKeyPair();
  const kp2 = await generatePqWorkspaceKeyPair();
  assert.equal(isFips203KeyPair(kp1), true);
  assert.equal(base64ToBytes(kp1.kemPublicKeyBase64!).length, 1184);
  assert.equal(base64ToBytes(kp1.kemSecretKeyBase64!).length, 2400);

  const note = createSeedNotes()[0];
  const sealed = await sealNoteWithPqVault(note, kp1);
  assert.ok(sealed.kemCiphertext?.startsWith('mlkem768.fips203.'));
  const rawCt = base64ToBytes(sealed.kemCiphertext!.slice('mlkem768.fips203.'.length));
  assert.equal(rawCt.length, 1088, 'ML-KEM-768 ciphertext must be exactly 1,088 bytes');

  // Correct key decapsulates & decrypts
  const plain = await unsealNoteWithPqVault(sealed, kp1);
  assert.equal(plain.title, note.title);

  // Wrong ML-KEM-768 secret key MUST fail decryption
  await assert.rejects(() => unsealNoteWithPqVault(sealed, kp2));

  // SLH-DSA FIPS 205 signature verification over Starknet Merkle root + Sepolia block hash
  const blockHash = '0x04a9f234567890abcdef1234567890abcdef1234567890abcdef1234567890ab';
  const batch = await buildStarknetMerkleBatch([{ ...note, security: sealed }], true, {
    keyPair: kp1,
    sepoliaBlockNumber: 712345,
    sepoliaBlockHash: blockHash,
  });

  assert.ok(batch.pqSignatureHex && batch.pqPublicKeyHex);
  assert.equal(
    verifyMerkleRootSlhDsaSignature(batch.merkleRoot, batch.pqSignatureHex, batch.pqPublicKeyHex, blockHash),
    true
  );
  // Tampering with block hash or root MUST fail SLH-DSA verification
  assert.equal(
    verifyMerkleRootSlhDsaSignature(batch.merkleRoot, batch.pqSignatureHex, batch.pqPublicKeyHex, '0xdeadbeef'),
    false
  );

  // Direct SLH-DSA sign/verify check
  const direct = signMerkleRootWithSlhDsa('0xabc123', kp1, blockHash);
  assert.equal(verifyMerkleRootSlhDsaSignature('0xabc123', direct.signatureHex, direct.publicKeyHex, blockHash), true);
  assert.equal(verifyMerkleRootSlhDsaSignature('0xabc124', direct.signatureHex, direct.publicKeyHex, blockHash), false);
});

test('SlidingWindowRateLimiter enforces limits and recovers after window expiry', async () => {
  const { SlidingWindowRateLimiter } = await import('../src/middleware/security');
  const limiter = new SlidingWindowRateLimiter({ windowMs: 1000, maxRequests: 3 });

  assert.equal(limiter.check('ip1', 100).allowed, true);
  assert.equal(limiter.check('ip1', 200).allowed, true);
  assert.equal(limiter.check('ip1', 300).allowed, true);
  const blocked = limiter.check('ip1', 400);
  assert.equal(blocked.allowed, false);
  assert.ok(blocked.retryAfterSec >= 1);

  // Separate client key is unaffected
  assert.equal(limiter.check('ip2', 400).allowed, true);

  // Window expiry allows requests again
  assert.equal(limiter.check('ip1', 1200).allowed, true);
});

test('mergeRemoteNoteIdempotent prevents duplicates and keeps newer local edits', async () => {
  const { mergeRemoteNoteIdempotent } = await import('./noteSync');
  const base = createSeedNotes()[0];
  const newerRemote: Note = { ...base, title: 'Updated Remote', updatedAt: base.updatedAt + 5000 };
  const olderRemote: Note = { ...base, title: 'Stale Remote', updatedAt: base.updatedAt - 5000 };

  // Applies newer remote update without duplicating
  const afterNewer = mergeRemoteNoteIdempotent([base], newerRemote);
  assert.equal(afterNewer.length, 1);
  assert.equal(afterNewer[0].title, 'Updated Remote');

  // Ignores stale remote update
  const afterStale = mergeRemoteNoteIdempotent([base], olderRemote);
  assert.equal(afterStale.length, 1);
  assert.equal(afterStale[0].title, base.title);

  // Inserts brand new remote note idempotently
  const brandNew: Note = { ...base, id: 'remote-new-1', title: 'From Phone' };
  const afterInsert = mergeRemoteNoteIdempotent([base], brandNew);
  assert.equal(afterInsert.length, 2);
  const afterDuplicate = mergeRemoteNoteIdempotent(afterInsert, brandNew);
  assert.equal(afterDuplicate.length, 2);
});

test('cloud note sync keeps Trash and restore state through hydration and remote updates', async () => {
  const { mergeRemoteNoteIdempotent, parseCloudNote, serializeNoteForCloud } = await import('./noteSync');
  const base = createSeedNotes()[0];
  const deletedAt = base.updatedAt + 1000;
  const payload = await serializeNoteForCloud({ ...base, deletedAt }, null);
  assert.equal(payload.deletedAt, deletedAt);

  const trashed = await parseCloudNote({
    ...base, ...payload, deletedAt: new Date(deletedAt).toISOString(), updatedAt: new Date(deletedAt).toISOString(),
  }, null);
  assert.equal(trashed.deletedAt, deletedAt);
  assert.equal(mergeRemoteNoteIdempotent([base], trashed)[0].deletedAt, deletedAt);

  const legacy = await parseCloudNote({
    ...base, updatedAt: new Date(deletedAt + 1000).toISOString(),
  }, null);
  assert.equal(mergeRemoteNoteIdempotent([trashed], legacy)[0].deletedAt, deletedAt);

  const restorePayload = await serializeNoteForCloud(base, null);
  assert.equal(restorePayload.deletedAt, null);
  const restored = await parseCloudNote({
    ...base, ...restorePayload, updatedAt: new Date(deletedAt + 1000).toISOString(),
  }, null);
  assert.equal(mergeRemoteNoteIdempotent([trashed], restored)[0].deletedAt, undefined);

  const localSealed = { ...trashed, security: { sealed: true } };
  const remoteLocked = { ...restored, content: '', security: { sealed: true, locked: true } };
  const merged = mergeRemoteNoteIdempotent([localSealed], remoteLocked)[0];
  assert.equal(merged.content, localSealed.content);
  assert.equal(merged.deletedAt, undefined);
});

test('expired cloud Trash removes a stale active copy without removing a newer restore', async () => {
  const { removeExpiredCloudNotes } = await import('./noteSync');
  const stale = createSeedNotes()[0];
  const restored = { ...stale, updatedAt: stale.updatedAt + 2000 };
  const unrelated = { ...stale, id: 'other-note' };
  const expiredTrash = [{ id: stale.id, updatedAt: stale.updatedAt + 1000 }];
  assert.deepEqual(removeExpiredCloudNotes([stale, unrelated], expiredTrash), [unrelated]);
  assert.deepEqual(removeExpiredCloudNotes([restored, unrelated], expiredTrash), [restored, unrelated]);
});

test('reconnect hydration cannot reinsert a note permanently deleted during the download', async () => {
  const { createReconnectNoteDownload, mergeRemoteNoteIdempotent } = await import('./noteSync');
  const reconnect = createReconnectNoteDownload<Note, { id: string; updatedAt: number }>();
  const [deleted, kept] = createSeedNotes();
  let local = [deleted];
  let finishDownload!: (snapshot: { notes: Note[]; expiredTrash: [] }) => void;
  const pending = new Promise<{ notes: Note[]; expiredTrash: [] }>((resolve) => { finishDownload = resolve; });
  const apply = ({ notes }: { notes: Note[] }) => {
    local = notes.reduce((current, remote) => mergeRemoteNoteIdempotent(current, remote), local);
  };

  const refreshing = reconnect.load(() => pending, apply);
  reconnect.recordDeletion(deleted.id);
  local = local.filter((note) => note.id !== deleted.id);
  finishDownload({ notes: [deleted, kept], expiredTrash: [] });
  await refreshing;
  assert.deepEqual(local, [kept]);

  await reconnect.load(async () => ({ notes: [deleted], expiredTrash: [] }), apply);
  assert.deepEqual(local, [deleted, kept]);

  // track() also detects permanent deletions recorded while a single-note PUT/409 is in flight
  let releaseTrack!: () => void;
  const trackedPromise = reconnect.track(async (wasDeleted) => {
    await new Promise<void>((resolve) => { releaseTrack = resolve; });
    return { deletedFlag: wasDeleted(deleted.id), keptFlag: wasDeleted(kept.id) };
  });
  reconnect.recordDeletion(deleted.id);
  releaseTrack();
  assert.deepEqual(await trackedPromise, { deletedFlag: true, keptFlag: false });
});

test('note saves debounce independently and do not overtake an in-flight save of the same note', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const queue = new NoteSaveQueue(1200);
  const calls: string[] = [];
  let finishFirstSave!: () => void;
  const firstSave = new Promise<void>((resolve) => { finishFirstSave = resolve; });

  queue.schedule('a', async () => {
    calls.push('a first');
    await firstSave;
  });
  t.mock.timers.tick(1200);
  await Promise.resolve();
  queue.schedule('a', async () => { calls.push('a discarded draft'); });
  queue.schedule('a', async () => { calls.push('a latest'); });
  queue.schedule('b', async () => { calls.push('b'); });
  t.mock.timers.tick(1200);
  await Promise.resolve();
  assert.deepEqual(calls, ['a first', 'b']);

  finishFirstSave();
  await queue.run('a', async () => { calls.push('a after save'); });
  assert.deepEqual(calls, ['a first', 'b', 'a latest', 'a after save']);

  queue.schedule('a', async () => { calls.push('a cancelled on conflict'); });
  queue.cancelPending('a');
  t.mock.timers.tick(1200);
  await Promise.resolve();
  assert.deepEqual(calls, ['a first', 'b', 'a latest', 'a after save']);

  queue.schedule('a', async () => { calls.push('a pending trash save'); });
  await queue.run('a', async () => { calls.push('a delete'); });
  t.mock.timers.tick(1200);
  await Promise.resolve();
  assert.deepEqual(calls, ['a first', 'b', 'a latest', 'a after save', 'a delete']);
});

test('Sync Now reports an earlier upload failure without dropping later pending edits', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const queue = new NoteSaveQueue(1200);
  const uploads: string[] = [];
  const offline = new Error('First upload failed');
  const saveB = async () => { uploads.push('b'); };
  queue.schedule('b', saveB);

  await assert.rejects(queue.runBatch([
    { key: 'a', save: async () => { uploads.push('a'); throw offline; } },
    { key: 'b', save: saveB },
  ]), offline);
  t.mock.timers.tick(1200);
  assert.deepEqual(uploads, ['a', 'b']);
});

test('realtime device identity is stable within a page but not copied from session storage', async (t) => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage');
  Object.defineProperty(globalThis, 'sessionStorage', {
    configurable: true,
    value: { getItem: () => 'copied-origin-id' },
  });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'sessionStorage', original);
    else Reflect.deleteProperty(globalThis, 'sessionStorage');
  });
  const { getClientDeviceId, RealtimeSyncClient } = await import('../services/realtimeSync');
  const client = new RealtimeSyncClient({
    onStatusChange: () => {},
    onRemoteNoteUpserted: async () => {},
    onRemoteNoteDeleted: () => {},
    onRemoteBatchAnchored: () => {},
  });
  assert.notEqual(getClientDeviceId(), 'copied-origin-id');
  assert.equal(client.getDeviceId(), getClientDeviceId());
});

test('Trash prevents restoring locked notes without preventing permanent deletion', async () => {
  const { TrashView } = await import('../components/TrashView');
  const note = { ...createSeedNotes()[0], deletedAt: Date.now(), security: { sealed: true, locked: true } };
  const markup = renderToStaticMarkup(createElement(TrashView, {
    trashedNotes: [note],
    onRestoreNote: () => {},
    onRestoreAll: () => {},
    onPermanentDelete: () => {},
    onEmptyTrash: () => {},
  }));
  assert.match(markup, /<button[^>]*disabled=""[^>]*title="Restore sealed notes on a device with their key"/);
  assert.match(markup, /<button[^>]*disabled=""[^>]*title="Restore this note on a device with its key"/);
  assert.match(markup, /<button type="button" title="Delete permanently"/);
});

test('cloud refresh preserves a pending sealed edit only until a newer remote version arrives', async () => {
  const { mergeRemoteNoteIdempotent } = await import('./noteSync');
  const base = createSeedNotes()[0];
  const local: Note = { ...base, content: 'Pending edit', security: { sealed: true } };
  const remote: Note = { ...base, updatedAt: local.updatedAt + 5000, security: { sealed: true } };
  const notes = [local];
  assert.equal(mergeRemoteNoteIdempotent(notes, { ...remote, updatedAt: local.updatedAt - 1 }, local.updatedAt), notes);
  assert.equal(mergeRemoteNoteIdempotent(notes, { ...remote, updatedAt: local.updatedAt }, local.updatedAt), notes);
  assert.deepEqual(mergeRemoteNoteIdempotent(notes, remote, local.updatedAt), [remote]);
  const locked = { ...remote, content: '', security: { sealed: true, locked: true } };
  assert.deepEqual(mergeRemoteNoteIdempotent(notes, locked, local.updatedAt), [locked]);
  assert.equal(mergeRemoteNoteIdempotent(notes, remote)[0].content, remote.content);
});

test('an unsealed upload bypasses the workspace key check but a sealed upload does not', async (t) => {
  const { auth, syncNoteToCloud } = await import('../services/firebase');
  const { WorkspaceKeyChangedError } = await import('../services/pqKeyStorage');
  const base = createSeedNotes()[0];
  const key = await generatePqWorkspaceKeyPair();
  await auth.authStateReady();
  const currentUser = Object.getOwnPropertyDescriptor(auth, 'currentUser')!;
  Object.defineProperty(auth, 'currentUser', { ...currentUser, value: { uid: 'test', getIdToken: async () => 'test' } });
  t.after(() => Object.defineProperty(auth, 'currentUser', currentUser));

  const indexedDB = Object.getOwnPropertyDescriptor(globalThis, 'indexedDB');
  Object.defineProperty(globalThis, 'indexedDB', { configurable: true, value: {
    open() {
      const db = { close() {}, transaction: () => ({ objectStore: () => ({ get: () => request({ keyId: 'current' }) }) }) };
      return request(db);
    },
  } });
  t.after(() => {
    if (indexedDB) Object.defineProperty(globalThis, 'indexedDB', indexedDB);
    else Reflect.deleteProperty(globalThis, 'indexedDB');
  });
  function request<T>(result: T) {
    const pending = { result, onsuccess: () => {} };
    queueMicrotask(() => pending.onsuccess());
    return pending;
  }

  const upload = t.mock.method(globalThis, 'fetch', async (_url, init) => {
    assert.equal(JSON.parse(String(init?.body)).content, base.content);
    return new Response(null, { status: 204 });
  });
  await syncNoteToCloud('test', { ...base, security: { sealed: false } }, key);
  await assert.rejects(syncNoteToCloud('test', { ...base, security: { sealed: true } }, key), WorkspaceKeyChangedError);
  assert.equal(upload.mock.callCount(), 1);
});

test('sealed cloud sync persists the full PQ envelope, including edits, without plaintext', async () => {
  const { canonicalizeSealedContent, parseCloudNote, serializeNoteForCloud } = await import('./noteSync');
  const keyPair = await generatePqWorkspaceKeyPair();
  const base: Note = {
    ...createSeedNotes()[0],
    title: 'Private title marker',
    content: 'Private note body marker '.repeat(20_000),
    summary: 'Private summary marker',
  };
  const unsealed = await serializeNoteForCloud({ ...base, security: { sealed: false } }, null);
  assert.equal(unsealed.content, base.content);
  const note = {
    ...base,
    security: await sealNoteWithPqVault(base, keyPair),
    summary: 'Edited private summary marker',
  };
  const payload = await serializeNoteForCloud(note, keyPair);
  assert.equal(payload.contentDigest, null);
  const wire = JSON.stringify(payload);
  for (const value of [note.title, 'Private note body marker', base.summary, note.summary]) {
    assert.ok(!wire.includes(value));
  }
  const stored = canonicalizeSealedContent(payload.content);
  assert.ok(stored && stored.length > 200_000);
  const row = { ...payload, id: note.id, content: stored };
  const restored = await parseCloudNote(row, keyPair);
  assert.equal(restored.security.sealed, true);
  assert.equal(restored.security.locked, undefined);
  assert.equal(restored.title, note.title);
  assert.equal(restored.content, note.content);
  assert.equal(restored.summary, note.summary);
  assert.deepEqual(restored.tags, note.tags);
  assert.notEqual(restored.security.contentDigest, note.security.contentDigest);

  const otherKey = await generatePqWorkspaceKeyPair();
  const locked = await parseCloudNote(row, otherKey);
  assert.equal(locked.security.locked, true);
  assert.equal(locked.security.contentDigest, undefined);
  assert.equal(locked.content, '');
  assert.equal(locked.security.cipherPayload, restored.security.cipherPayload);
  assert.equal(canonicalizeSealedContent(note.content), null);
  await assert.rejects(serializeNoteForCloud(note, null), /workspace key is unavailable/);
});

test('a legacy cloud row without ciphertext never replaces a readable local sealed note', async () => {
  const { mergeRemoteNoteIdempotent, parseCloudNote } = await import('./noteSync');
  const base = createSeedNotes()[0];
  const local = { ...base, security: { sealed: true } };
  const legacy = await parseCloudNote({
    ...base, sealed: true, updatedAt: new Date(base.updatedAt + 1000).toISOString(),
  }, null);
  assert.equal(legacy.security.locked, true);
  assert.equal(legacy.content, '');
  assert.equal(mergeRemoteNoteIdempotent([local], legacy)[0].content, local.content);
});

test('cloud sync re-seals a readable local envelope made with the retired key after a reload', async () => {
  const { decodeSealedNote, parseCloudNote, serializeNoteForCloud } = await import('./noteSync');
  const retired = await generatePqWorkspaceKeyPair();
  const current = await generatePqWorkspaceKeyPair();
  const base = createSeedNotes()[0];
  const note = { ...base, security: await sealNoteWithPqVault(base, retired) };
  const payload = await serializeNoteForCloud(note, current);
  assert.equal(decodeSealedNote(payload.content)?.kemKeyId, current.keyId);
  const row = { ...payload, id: note.id };
  assert.equal((await parseCloudNote(row, retired)).security.locked, true);
  assert.equal((await parseCloudNote(row, current)).content, note.content);
});

test('historical plaintext rows are recoverable and are re-uploaded only as ciphertext', async () => {
  const { parseCloudNote, sealedRowForDownload, serializeNoteForCloud } = await import('./noteSync');
  const base = { ...createSeedNotes()[0], sealed: true, contentDigest: null };
  const legacy = await parseCloudNote(sealedRowForDownload(base, true), null);
  assert.equal(legacy.security.sealed, true);
  assert.equal(legacy.security.locked, undefined);
  assert.equal(legacy.content, base.content);
  const keyPair = await generatePqWorkspaceKeyPair();
  const payload = await serializeNoteForCloud(legacy, keyPair);
  assert.equal(payload.title, '');
  assert.equal(payload.summary, '');
  assert.notEqual(payload.content, base.content);
  assert.equal((await parseCloudNote(sealedRowForDownload({ ...base, ...payload }, true), keyPair)).content, base.content);
  const missing = { ...base, title: '', content: '', summary: '' };
  assert.equal((await parseCloudNote(sealedRowForDownload(missing, true), keyPair)).security.locked, true);
  const preview = await parseCloudNote(sealedRowForDownload({ ...base, content: 'Inline preview' }, false), keyPair);
  assert.equal(preview.security.locked, true);
  assert.equal(preview.content, '');
  await assert.rejects(serializeNoteForCloud(preview, keyPair), /valid sealed envelope/);
});

test('workspace key encryption uses an authenticated, non-extractable wrapping key', async () => {
  const { encryptWorkspaceKeyPair, decryptWorkspaceKeyPair } = await import('../services/pqKeyStorage');
  const keyPair = await generatePqWorkspaceKeyPair();
  const record = await encryptWorkspaceKeyPair(keyPair);
  assert.equal(record.key.extractable, false);
  assert.equal(record.iv.length, 12);
  assert.deepEqual(await decryptWorkspaceKeyPair(record), keyPair);
  const tampered = new Uint8Array(record.ciphertext.slice(0));
  tampered[0] ^= 1;
  await assert.rejects(decryptWorkspaceKeyPair({ ...record, ciphertext: tampered.buffer }));
});

test('workspace portability refuses locked placeholders instead of silently losing note data', () => {
  const unlocked = createSeedNotes()[0];
  const locked = { ...unlocked, id: 'locked', title: 'Locked note', content: '', security: { sealed: true, locked: true } };
  assert.throws(() => exportWorkspaceAsJson([unlocked, locked]), /Export on a device/);
  assert.throws(() => exportWorkspaceAsMarkdownBundle([unlocked, locked]), /Export on a device/);
  assert.throws(() => parseImportedJsonBackup(JSON.stringify([unlocked, locked])), /locked note placeholder/);
});

test('buildWorkspaceMemoryDigest groups timeline by day, computes 7-day pulse, and selects resume anchor', async () => {
  const {
    buildWorkspaceMemoryDigest,
    classifyTimelineBucket,
    formatRelativeMemoryTime,
  } = await import('./memoryTimeline');

  const now = new Date(2026, 11, 17, 15, 0, 0).getTime(); // Dec 17 2026, 15:00 local
  const todayTs = now - 25 * 60_000; // 25m ago
  const yesterdayTs = now - 26 * 3600_000; // Yesterday
  const earlierTs = now - 12 * 86_400_000; // 12 days ago

  assert.equal(classifyTimelineBucket(todayTs, now), 'today');
  assert.equal(classifyTimelineBucket(yesterdayTs, now), 'yesterday');
  assert.equal(classifyTimelineBucket(earlierTs, now), 'earlier');
  assert.equal(formatRelativeMemoryTime(todayTs, now), '25m ago');

  const seed = createSeedNotes().slice(0, 3);
  const notes: Note[] = [
    {
      ...seed[0],
      id: 'n-today',
      title: 'Today Focus Note',
      content: '- [ ] Ship memory timeline\n- [x] Fix OmniRoute fallback',
      createdAt: todayTs - 600_000,
      updatedAt: todayTs,
      security: { ...seed[0].security, sealed: true, sealedAt: todayTs - 60_000 },
    },
    {
      ...seed[1],
      id: 'n-yesterday',
      title: 'Yesterday Architecture Draft',
      createdAt: yesterdayTs,
      updatedAt: yesterdayTs,
      security: { sealed: false },
    },
    {
      ...seed[2],
      id: 'n-earlier',
      title: 'Archive Reference',
      createdAt: earlierTs,
      updatedAt: earlierTs,
      security: { sealed: false },
    },
  ];

  const digest = buildWorkspaceMemoryDigest({
    notes,
    proposals: [],
    batches: [],
    nowMs: now,
  });

  assert.equal(digest.resumeAnchor?.note.id, 'n-today');
  assert.equal(digest.resumeAnchor?.openTaskCount, 1);
  assert.equal(digest.resumeAnchor?.doneTaskCount, 1);
  assert.equal(digest.pulse7Days.length, 7);
  assert.equal(digest.pulse7Days[6].isToday, true);
  assert.ok(digest.pulse7Days[6].count >= 1);
  assert.deepEqual(
    digest.groups.map((g) => g.bucket),
    ['today', 'yesterday', 'earlier']
  );
  assert.equal(digest.stats.sealedNotes, 1);
  assert.equal(digest.stats.openTasks, 1);
  assert.equal(digest.stats.completedTasks, 1);
});

test('markdownFormat parses headings, clickable checkboxes, inline formatting, and detects rich markdown', () => {
  const sample = [
    '## Release Checklist',
    '- [x] Audit **Cosmaxis** `ML-KEM-768` wrapper #security',
    '- [ ] Ship *Starknet* registry',
    '> Keep zero-knowledge isolation strict',
  ].join('\n');

  assert.equal(hasRichMarkdownStructure(sample), true);
  assert.equal(hasRichMarkdownStructure('Just plain prose without formatting.'), false);

  const nodes = parseMarkdownProseLines(sample, 10);
  assert.equal(nodes[0].kind, 'heading');
  assert.equal(nodes[0].lineIndex, 10);
  assert.equal(nodes[1].kind, 'checkbox');
  if (nodes[1].kind === 'checkbox') {
    assert.equal(nodes[1].checked, true);
    assert.equal(nodes[1].lineIndex, 11);
    assert.ok(nodes[1].spans.some((s) => s.type === 'bold' && s.text === 'Cosmaxis'));
    assert.ok(nodes[1].spans.some((s) => s.type === 'code' && s.text === 'ML-KEM-768'));
    assert.ok(nodes[1].spans.some((s) => s.type === 'tag' && s.text === '#security'));
  }
  assert.equal(nodes[2].kind, 'checkbox');
  if (nodes[2].kind === 'checkbox') {
    assert.equal(nodes[2].checked, false);
  }
  assert.equal(nodes[3].kind, 'blockquote');

  const inline = parseInlineMarkdown('See [Docs](https://cosmaxis.com) and ~~old~~');
  assert.ok(inline.some((s) => s.type === 'link' && s.href === 'https://cosmaxis.com'));
  assert.ok(inline.some((s) => s.type === 'strike' && s.text === 'old'));
});

test('workspacePortability exports & imports JSON and Markdown while excluding trashed notes', () => {
  const seed = createSeedNotes().slice(0, 3);
  const withTrash: Note[] = [
    seed[0],
    seed[1],
    { ...seed[2], deletedAt: Date.now() - 1000 },
  ];

  // JSON export excludes trashed notes
  const json = exportWorkspaceAsJson(withTrash);
  const parsedJson = parseImportedJsonBackup(json);
  assert.equal(parsedJson.length, 2);
  assert.equal(parsedJson[0].title, seed[0].title);
  assert.equal(parsedJson[1].category, seed[1].category);

  // Markdown bundle export excludes trashed notes & round-trips frontmatter
  const mdBundle = exportWorkspaceAsMarkdownBundle(withTrash);
  assert.ok(!mdBundle.includes(seed[2].title));
  const parsedBundle = parseImportedMarkdownBundle('cosmaxis-backup.md', mdBundle);
  assert.equal(parsedBundle.length, 2);
  assert.equal(parsedBundle[0].title, seed[0].title);
  assert.equal(parsedBundle[0].category, seed[0].category);

  // Single external Notion/Obsidian markdown file parses H1 + inline #tags
  const externalMd = '# Zero Trust Checklist\n\n- [ ] Rotate keys #security #ops\n';
  const importedSingle = parseImportedMarkdownFile('zero-trust.md', externalMd);
  assert.equal(importedSingle.title, 'Zero Trust Checklist');
  assert.ok(importedSingle.tags.includes('security'));
  assert.ok(importedSingle.tags.includes('ops'));
});

test('validateNoteLimits rejects oversized metadata explicitly and skips sealed notes', async () => {
  const {
    MAX_NOTE_CATEGORY_CHARS,
    MAX_NOTE_CONTENT_CHARS,
    MAX_NOTE_SUMMARY_CHARS,
    MAX_NOTE_TAG_CHARS,
    MAX_NOTE_TAGS_COUNT,
    MAX_NOTE_TITLE_CHARS,
    validateNoteLimits,
  } = await import('./noteLimits');

  assert.equal(validateNoteLimits({ title: 'a'.repeat(MAX_NOTE_TITLE_CHARS), content: 'ok' }), null);
  assert.match(validateNoteLimits({ title: 'a'.repeat(MAX_NOTE_TITLE_CHARS + 1) }) ?? '', /title/i);
  assert.match(validateNoteLimits({ content: 'a'.repeat(MAX_NOTE_CONTENT_CHARS + 1) }) ?? '', /content/i);
  assert.match(validateNoteLimits({ summary: 'a'.repeat(MAX_NOTE_SUMMARY_CHARS + 1) }) ?? '', /summary/i);
  assert.match(validateNoteLimits({ category: 'a'.repeat(MAX_NOTE_CATEGORY_CHARS + 1) }) ?? '', /category/i);
  assert.match(
    validateNoteLimits({ tags: Array.from({ length: MAX_NOTE_TAGS_COUNT + 1 }, (_, i) => `t${i}`) }) ?? '',
    /12 tags/i
  );
  assert.match(validateNoteLimits({ tags: ['t'.repeat(MAX_NOTE_TAG_CHARS + 1)] }) ?? '', /48 character/i);
  assert.equal(
    validateNoteLimits({ sealed: true, title: 'x'.repeat(MAX_NOTE_TITLE_CHARS + 50), content: 'x'.repeat(MAX_NOTE_CONTENT_CHARS + 50) }),
    null
  );
});

test('production onboarding starts with a single Welcome note and zeroed preview STRK wallet', async () => {
  const { WELCOME_NOTE_ID, createInitialStrkWallet, createWelcomeNotes } = await import('./seedWorkspace');
  const notes = createWelcomeNotes();
  assert.equal(notes.length, 1);
  assert.equal(notes[0].id, WELCOME_NOTE_ID);
  assert.equal(notes[0].createdAt, notes[0].updatedAt);

  const wallet = createInitialStrkWallet();
  assert.equal(wallet.accountAddress, '');
  assert.equal(wallet.balanceStrk, 0);
  assert.equal(wallet.stakedStrk, 0);
  assert.equal(wallet.shieldedBalanceStrk, 0);
  assert.equal(wallet.shieldedViewingKey, '');
  assert.deepEqual(wallet.ledger, []);
});

test('mergeRemoteNoteIdempotent uses monotonic syncVersion under clock skew and protects pending local edits', async () => {
  const { mergeRemoteNoteIdempotent, parseCloudNote } = await import('./noteSync');
  const base = createSeedNotes()[0];
  const localAheadClock: Note = {
    ...base,
    title: 'Old local title',
    updatedAt: base.updatedAt + 3_600_000, // Device clock 1 hour ahead of server
    syncVersion: 2,
  };
  const newerServerVersionBehindClock: Note = {
    ...base,
    title: 'Newer server version',
    updatedAt: base.updatedAt - 60_000,
    syncVersion: 3,
  };

  // Higher server version wins even when local device clock is far ahead
  const mergedNewer = mergeRemoteNoteIdempotent([localAheadClock], newerServerVersionBehindClock);
  assert.equal(mergedNewer[0].title, 'Newer server version');
  assert.equal(mergedNewer[0].syncVersion, 3);

  // Lower server version never overwrites higher local version even with newer server clock
  const staleServerVersionAheadClock: Note = {
    ...base,
    title: 'Stale server version',
    updatedAt: base.updatedAt + 7_200_000,
    syncVersion: 1,
  };
  const mergedStale = mergeRemoteNoteIdempotent([localAheadClock], staleServerVersionAheadClock);
  assert.equal(mergedStale, mergedStale);
  assert.equal(mergedStale[0].title, 'Old local title');
  assert.equal(mergedStale[0].syncVersion, 2);

  // Pending local edit in outbox is NOT overwritten by incoming snapshot/WS event so queued PUT can 409-fork
  const preservedPending = mergeRemoteNoteIdempotent(
    [localAheadClock],
    newerServerVersionBehindClock,
    undefined,
    { hasPendingLocalEdit: true }
  );
  assert.equal(preservedPending[0].title, 'Old local title');
  assert.equal(preservedPending[0].syncVersion, 2);

  // parseCloudNote extracts integer version and scopes it to the downloading account
  const parsed = await parseCloudNote({ ...base, version: 7 }, null, 'uid-a');
  assert.equal(parsed.syncVersion, 7);
  assert.equal(parsed.syncAccountUid, 'uid-a');

  // Equal-version download recovers a previously locked local placeholder once readable content is available
  const lockedLocal: Note = {
    ...base,
    title: 'Locked note',
    content: '',
    syncVersion: 4,
    syncAccountUid: 'uid-a',
    security: { sealed: true, locked: true },
  };
  const unlockedSameVersion: Note = {
    ...base,
    title: 'Decrypted title',
    content: 'Recovered secret content',
    syncVersion: 4,
    syncAccountUid: 'uid-a',
    security: { sealed: true },
  };
  const recovered = mergeRemoteNoteIdempotent([lockedLocal], unlockedSameVersion);
  assert.equal(recovered[0].security.locked, undefined);
  assert.equal(recovered[0].title, 'Decrypted title');
  assert.equal(recovered[0].content, 'Recovered secret content');

  // A note synced to version 5 in account A must not block account B's newer version 2 download
  const accountALocal: Note = {
    ...base,
    title: 'Account A copy',
    updatedAt: base.updatedAt,
    syncVersion: 5,
    syncAccountUid: 'uid-a',
  };
  const accountBRemote: Note = {
    ...base,
    title: 'Account B version 2',
    updatedAt: base.updatedAt + 1000,
    syncVersion: 2,
    syncAccountUid: 'uid-b',
  };
  const switchedAccount = mergeRemoteNoteIdempotent([accountALocal], accountBRemote);
  assert.equal(switchedAccount[0].title, 'Account B version 2');
  assert.equal(switchedAccount[0].syncVersion, 2);
  assert.equal(switchedAccount[0].syncAccountUid, 'uid-b');

  // If a newer sealed version arrives without ciphertext (offloaded blob temporarily unavailable),
  // keep local readable content AND keep local syncVersion so the real v2 recovers once available
  const readableSealedV1: Note = {
    ...base,
    title: 'Sealed v1 title',
    content: 'Sealed v1 content',
    syncVersion: 1,
    syncAccountUid: 'uid-a',
    security: { sealed: true },
  };
  const unavailableSealedV2: Note = {
    ...base,
    title: 'Locked note',
    content: '',
    syncVersion: 2,
    syncAccountUid: 'uid-a',
    security: { sealed: true, locked: true },
  };
  const duringOutage = mergeRemoteNoteIdempotent([readableSealedV1], unavailableSealedV2);
  assert.equal(duringOutage[0].content, 'Sealed v1 content');
  assert.equal(duringOutage[0].syncVersion, 1);

  const recoveredSealedV2: Note = {
    ...base,
    title: 'Sealed v2 title',
    content: 'Sealed v2 content',
    syncVersion: 2,
    syncAccountUid: 'uid-a',
    security: { sealed: true },
  };
  const afterRecovery = mergeRemoteNoteIdempotent(duringOutage, recoveredSealedV2);
  assert.equal(afterRecovery[0].title, 'Sealed v2 title');
  assert.equal(afterRecovery[0].content, 'Sealed v2 content');
  assert.equal(afterRecovery[0].syncVersion, 2);

  // Unsealed >16 KiB note with temporary R2 read failure (contentUnavailable: true):
  // 1) Existing full local copy keeps its full body & v1 so v2 recovers once R2 is back
  const fullPlainV1: Note = {
    ...base,
    title: 'Large doc',
    content: 'Full local v1 body '.repeat(1200),
    syncVersion: 1,
    syncAccountUid: 'uid-a',
    security: { sealed: false },
  };
  const truncatedPlainV2 = await parseCloudNote(
    {
      ...base,
      title: 'Large doc',
      content: 'Truncated 1200 char preview',
      version: 2,
      sealed: false,
      contentUnavailable: true,
    },
    null,
    'uid-a'
  );
  assert.equal(truncatedPlainV2.syncContentIncomplete, true);
  const keptFullDuringOutage = mergeRemoteNoteIdempotent([fullPlainV1], truncatedPlainV2);
  assert.equal(keptFullDuringOutage[0].content, fullPlainV1.content);
  assert.equal(keptFullDuringOutage[0].syncVersion, 1);

  // 2) Fresh device downloading the truncated preview recovers full body on equal-version retry
  const freshWithTruncated = mergeRemoteNoteIdempotent([], truncatedPlainV2);
  assert.equal(freshWithTruncated[0].syncContentIncomplete, true);
  const fullPlainV2 = await parseCloudNote(
    {
      ...base,
      title: 'Large doc',
      content: 'Full recovered v2 body '.repeat(1200),
      version: 2,
      sealed: false,
    },
    null,
    'uid-a'
  );
  const recoveredPlainV2 = mergeRemoteNoteIdempotent(freshWithTruncated, fullPlainV2);
  assert.equal(recoveredPlainV2[0].content, fullPlainV2.content);
  assert.equal(recoveredPlainV2[0].syncContentIncomplete, undefined);
  assert.equal(recoveredPlainV2[0].syncVersion, 2);
});

test('buildConflictCopyNote caps title length, skips identical notes, and re-seals sealed notes without plaintext', async () => {
  const { buildConflictCopyNote, serializeNoteForCloud } = await import('./noteSync');
  const { MAX_NOTE_TITLE_CHARS } = await import('./noteLimits');
  const base = createSeedNotes()[0];

  // Identical content returns null (no spurious conflict copy)
  assert.equal(buildConflictCopyNote(base, { ...base, syncVersion: 4 }, 1000, 'abc'), null);

  // Locked local note returns null
  assert.equal(
    buildConflictCopyNote(
      { ...base, security: { sealed: true, locked: true } },
      { ...base, title: 'Different' },
      1000,
      'abc'
    ),
    null
  );

  // Oversized title is capped at MAX_NOTE_TITLE_CHARS including suffix and never double-suffixed
  const longLocal: Note = {
    ...base,
    title: 'X'.repeat(MAX_NOTE_TITLE_CHARS + 30),
    content: 'Local offline draft',
    syncVersion: 1,
  };
  const serverVersion: Note = { ...base, content: 'Server version', syncVersion: 2 };
  const copy = buildConflictCopyNote(longLocal, serverVersion, 12345, 'xyz');
  assert.ok(copy);
  assert.equal(copy.id, 'note-conflict-12345-xyz');
  assert.ok(copy.title.endsWith(' (Conflict Copy)'));
  assert.ok(copy.title.length <= MAX_NOTE_TITLE_CHARS);
  assert.equal(copy.syncVersion, undefined);
  assert.equal(copy.content, 'Local offline draft');

  const secondCopy = buildConflictCopyNote(copy, serverVersion, 12346, 'uvw');
  assert.ok(secondCopy);
  assert.equal(secondCopy.title.endsWith(' (Conflict Copy) (Conflict Copy)'), false);

  // Sealed note conflict copy strips stale PQ envelope metadata and seals cleanly without plaintext leakage
  const keyPair = await generatePqWorkspaceKeyPair();
  const sealedLocal: Note = {
    ...base,
    title: 'Top Secret Local Draft',
    content: 'Confidential local body marker',
    summary: 'Confidential summary marker',
    security: await sealNoteWithPqVault(base, keyPair),
    syncVersion: 2,
  };
  const sealedCopy = buildConflictCopyNote(
    sealedLocal,
    { ...base, title: 'Locked note', content: '', security: { sealed: true, locked: true }, syncVersion: 3 },
    99999,
    'pq1'
  );
  assert.ok(sealedCopy);
  assert.equal(sealedCopy.security.sealed, true);
  assert.equal(sealedCopy.security.cipherPayload, undefined);
  assert.equal(sealedCopy.security.contentDigest, undefined);

  const wirePayload = await serializeNoteForCloud(sealedCopy, keyPair);
  const wireJson = JSON.stringify(wirePayload);
  assert.equal(wirePayload.title, '');
  assert.equal(wirePayload.summary, '');
  assert.equal(wirePayload.expectedVersion, undefined);
  assert.ok(wirePayload.content.startsWith('lattis-pq-v1:'));
  assert.equal(wireJson.includes('Top Secret Local Draft'), false);
  assert.equal(wireJson.includes('Confidential local body marker'), false);
  assert.equal(wireJson.includes('Confidential summary marker'), false);
});

test('removeTombstonedNotes removes locally cached notes regardless of client clock skew', async () => {
  const { removeTombstonedNotes } = await import('./noteSync');
  const [n1, n2] = createSeedNotes();
  const skewedLocal = { ...n1, updatedAt: Date.now() + 86_400_000 };
  const result = removeTombstonedNotes(
    [skewedLocal, n2],
    [{ id: n1.id, deletedAt: Date.now() - 10_000 }]
  );
  assert.deepEqual(result.map((n) => n.id), [n2.id]);
});

test('getAiReadiness guides unconfigured/non-admin users cleanly and AiSetupDialog never prompts for OmniRoute keys', async () => {
  const {
    DEFAULT_AI_CAPABILITIES,
    getAiReadiness,
    mapAiErrorCodeToSetupReason,
  } = await import('./aiReadiness');
  const { AiSetupDialog } = await import('../components/AiSetupDialog');

  const userCaps = {
    loaded: true,
    managedAccess: false,
    managedOmnirouteReady: false,
    managedGeminiReady: false,
    managedReady: false,
  };
  const adminReadyCaps = {
    loaded: true,
    managedAccess: true,
    managedOmnirouteReady: true,
    managedGeminiReady: false,
    managedReady: true,
  };
  const adminPendingCaps = {
    loaded: true,
    managedAccess: true,
    managedOmnirouteReady: false,
    managedGeminiReady: false,
    managedReady: false,
  };

  assert.deepEqual(
    getAiReadiness({
      config: { enabled: false, provider: 'openai', model: 'gpt-4o-mini', byokKey: 'sk-test' },
      signedIn: true,
      capabilities: userCaps,
    }),
    { ready: false, reason: 'disabled' }
  );

  assert.deepEqual(
    getAiReadiness({
      config: { enabled: true, provider: 'openai', model: 'gpt-4o-mini', byokKey: 'sk-test' },
      signedIn: false,
      capabilities: DEFAULT_AI_CAPABILITIES,
    }),
    { ready: false, reason: 'auth_required' }
  );

  assert.deepEqual(
    getAiReadiness({
      config: { enabled: true, provider: 'cosmaxis_omniroute', model: 'pro' },
      signedIn: true,
      capabilities: userCaps,
    }),
    { ready: false, reason: 'managed_restricted' }
  );

  assert.deepEqual(
    getAiReadiness({
      config: { enabled: true, provider: 'cosmaxis_omniroute', model: 'pro' },
      signedIn: true,
      capabilities: adminPendingCaps,
    }),
    { ready: false, reason: 'managed_unavailable' }
  );

  assert.deepEqual(
    getAiReadiness({
      config: { enabled: true, provider: 'cosmaxis_omniroute', model: 'pro' },
      signedIn: true,
      capabilities: adminReadyCaps,
    }),
    { ready: true }
  );

  assert.deepEqual(
    getAiReadiness({
      config: { enabled: true, provider: 'custom_byop', model: 'gpt-4o-mini', byokKey: 'sk-1' },
      signedIn: true,
      capabilities: userCaps,
    }),
    { ready: false, reason: 'custom_url_missing' }
  );

  assert.deepEqual(
    getAiReadiness({
      config: { enabled: true, provider: 'openai', model: 'gpt-4o-mini' },
      signedIn: true,
      capabilities: userCaps,
    }),
    { ready: false, reason: 'byok_key_missing' }
  );

  assert.deepEqual(
    getAiReadiness({
      config: { enabled: true, provider: 'openai', model: 'gpt-4o-mini', byokKey: 'sk-123' },
      signedIn: true,
      capabilities: userCaps,
    }),
    { ready: true }
  );

  assert.equal(mapAiErrorCodeToSetupReason('MANAGED_AI_RESTRICTED'), 'managed_restricted');
  assert.equal(mapAiErrorCodeToSetupReason('MANAGED_AI_UNAVAILABLE'), 'managed_unavailable');
  assert.equal(mapAiErrorCodeToSetupReason('AI_SETUP_REQUIRED'), 'byok_key_missing');
  assert.equal(mapAiErrorCodeToSetupReason('AUTH_REQUIRED'), 'auth_required');

  const regularMarkup = renderToStaticMarkup(
    createElement(AiSetupDialog, {
      isOpen: true,
      reason: 'managed_restricted',
      actionLabel: 'analyze this note',
      config: { enabled: true, provider: 'cosmaxis_omniroute', model: 'pro' },
      signedIn: true,
      accountEmail: 'alice@example.test',
      capabilities: userCaps,
      onSignIn: () => {},
      onSaveAndContinue: () => {},
      onDisableAi: () => {},
      onOpenFullSettings: () => {},
      onClose: () => {},
    })
  );
  assert.match(regularMarkup, /Bring Your Own Provider/);
  assert.match(regularMarkup, /Admin Only/);
  assert.equal(regularMarkup.includes('OMNIROUTE_API_KEY'), false);

  const adminMarkup = renderToStaticMarkup(
    createElement(AiSetupDialog, {
      isOpen: true,
      reason: 'byok_key_missing',
      actionLabel: 'analyze this note',
      config: { enabled: true, provider: 'openai', model: 'gpt-4o-mini' },
      signedIn: true,
      accountEmail: 'thinhngo.tony@gmail.com',
      capabilities: adminReadyCaps,
      onSignIn: () => {},
      onSaveAndContinue: () => {},
      onDisableAi: () => {},
      onOpenFullSettings: () => {},
      onClose: () => {},
    })
  );
  assert.match(adminMarkup, /Use Cosmaxis Managed AI/);
  assert.match(adminMarkup, /thinhngo\.tony@gmail\.com/);
});

test('reconcileAiConfigForCapabilities clears legacy OmniRoute session key when switching non-admin to OpenAI', async () => {
  const {
    getAiReadiness,
    reconcileAiConfigForCapabilities,
    sanitizeAiConfig,
  } = await import('./aiReadiness');

  const userCaps = {
    loaded: true,
    managedAccess: false,
    managedOmnirouteReady: false,
    managedGeminiReady: false,
    managedReady: false,
  };
  const adminReadyCaps = {
    loaded: true,
    managedAccess: true,
    managedOmnirouteReady: true,
    managedGeminiReady: false,
    managedReady: true,
  };

  // Legacy session key stored against cosmaxis_omniroute is stripped on load
  const sanitized = sanitizeAiConfig({
    enabled: true,
    provider: 'cosmaxis_omniroute',
    model: 'pro',
    byokKey: 'legacy-omni-secret',
  });
  assert.equal(sanitized.byokKey, undefined);

  // Even if a managed config still carries a byokKey, converting a non-admin to OpenAI clears it
  const migrated = reconcileAiConfigForCapabilities(
    {
      enabled: true,
      provider: 'cosmaxis_omniroute',
      model: 'pro',
      byokKey: 'legacy-omni-secret',
    },
    userCaps
  );
  assert.equal(migrated.provider, 'openai');
  assert.equal(migrated.model, 'gpt-4o-mini');
  assert.equal(migrated.byokKey, undefined);
  assert.deepEqual(
    getAiReadiness({ config: migrated, signedIn: true, capabilities: userCaps }),
    { ready: false, reason: 'byok_key_missing' }
  );

  // Regular user's explicit OpenAI BYOK key is preserved
  const existingByok = reconcileAiConfigForCapabilities(
    {
      enabled: true,
      provider: 'openai',
      model: 'gpt-4o',
      byokKey: 'sk-user-openai',
    },
    userCaps
  );
  assert.equal(existingByok.provider, 'openai');
  assert.equal(existingByok.byokKey, 'sk-user-openai');

  // Verified admin with default openai and no key upgrades to cosmaxis_omniroute with no client key
  const adminDefault = reconcileAiConfigForCapabilities(
    {
      enabled: true,
      provider: 'openai',
      model: 'gpt-4o-mini',
    },
    adminReadyCaps
  );
  assert.equal(adminDefault.provider, 'cosmaxis_omniroute');
  assert.equal(adminDefault.model, 'pro');
  assert.equal(adminDefault.byokKey, undefined);
});

test('dispatchPendingAiAction resumes queued AI work against the latest auth and capability handlers', async () => {
  const { dispatchPendingAiAction, getAiReadiness } = await import('./aiReadiness');
  const { createSeedProposals } = await import('./seedWorkspace');
  const seedNotes = createSeedNotes();
  const seedNote = seedNotes[0];
  const sampleProposal = createSeedProposals(seedNotes)[0];
  const adminReadyCaps = {
    loaded: true,
    managedAccess: true,
    managedOmnirouteReady: true,
    managedGeminiReady: false,
    managedReady: true,
  };

  // Simulate action queued while signed out, then resumed after sign-in with updated handlers
  let signedIn = false;
  const executed: string[] = [];

  const pendingAnalyze = {
    type: 'analyze_note' as const,
    note: seedNote,
    quiet: false,
    instruction: 'Summarize cleanly',
  };

  // User signs in inside AiSetupDialog before clicking Save & Continue
  signedIn = true;
  const savedConfig = {
    enabled: true,
    provider: 'cosmaxis_omniroute' as const,
    model: 'pro',
  };

  dispatchPendingAiAction(pendingAnalyze, savedConfig, {
    analyzeNote: (note, quiet, instruction, configOverride) => {
      const readiness = getAiReadiness({
        config: configOverride,
        signedIn,
        capabilities: adminReadyCaps,
      });
      assert.equal(readiness.ready, true);
      executed.push(`analyze:${note.id}:${quiet}:${instruction}:${configOverride.provider}`);
    },
    refineProposal: () => {
      executed.push('refine');
    },
    scanRaw: () => {
      executed.push('scan');
    },
    openCommandPalette: () => {
      executed.push('palette');
    },
  });

  dispatchPendingAiAction(
    { type: 'refine_proposal', proposal: sampleProposal, instruction: 'Shorten' },
    savedConfig,
    {
      analyzeNote: () => {},
      refineProposal: (proposal, instruction, configOverride) => {
        executed.push(`refine:${proposal.id}:${instruction}:${configOverride.provider}`);
      },
      scanRaw: () => {},
      openCommandPalette: () => {},
    }
  );

  dispatchPendingAiAction({ type: 'scan_raw' }, savedConfig, {
    analyzeNote: () => {},
    refineProposal: () => {},
    scanRaw: (configOverride) => {
      executed.push(`scan:${configOverride.provider}`);
    },
    openCommandPalette: () => {},
  });

  dispatchPendingAiAction({ type: 'open_command_palette' }, savedConfig, {
    analyzeNote: () => {},
    refineProposal: () => {},
    scanRaw: () => {},
    openCommandPalette: () => {
      executed.push('palette');
    },
  });

  assert.deepEqual(executed, [
    `analyze:${seedNote.id}:false:Summarize cleanly:cosmaxis_omniroute`,
    `refine:${sampleProposal.id}:Shorten:cosmaxis_omniroute`,
    'scan:cosmaxis_omniroute',
    'palette',
  ]);
});



