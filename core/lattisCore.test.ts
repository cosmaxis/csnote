import test from 'node:test';
import assert from 'node:assert/strict';
import {
  LattisSearchEngine,
  damerauLevenshtein,
  parseSearchQuery,
} from './lattisSearch';
import {
  buildStarknetMerkleBatch,
  generatePqWorkspaceKeyPair,
  sealNoteWithPqVault,
  unsealNoteWithPqVault,
  verifyNoteAgainstStarknetBatch,
} from './pqVault';
import { computeWordDiff } from './diffUtils';
import { createSeedNotes } from './seedWorkspace';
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

test('computeWordDiff accurately detects grammar edits', () => {
  const tokens = computeWordDiff('we gotta fix evry bug', 'we need to fix every bug');
  assert.ok(tokens.some((t) => t.type === 'removed' && t.value.includes('gotta')));
  assert.ok(tokens.some((t) => t.type === 'added' && t.value.includes('every')));
});
