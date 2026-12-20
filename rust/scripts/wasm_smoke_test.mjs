// Node smoke test for the wasm-bindgen build of lattis-core.
//
// Exercises the three pillars through the wasm boundary:
//   1. search  — runs golden-vector queries from the committed TypeScript
//                fixtures and asserts hit order + scores match exactly.
//   2. pq      — keygen, seal, unseal round trip; decrypts a TypeScript-
//                produced envelope from the fixtures.
//   3. crdt    — concurrent edits on two replicas converge after update
//                exchange.
//
// Run:  rust/scripts/build_wasm.sh && node rust/scripts/wasm_smoke_test.mjs

import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);

let wasm;
try {
  wasm = require(join(here, '..', 'pkg', 'lattis_core.js'));
} catch (err) {
  console.error('rust/pkg/lattis_core.js missing — run rust/scripts/build_wasm.sh first');
  process.exit(1);
}

const {
  WasmSearchEngine,
  WasmNoteCrdtDoc,
  generatePqWorkspaceKeyPair,
  sealNoteWithPqVault,
  unsealNoteWithPqVault,
  computeCanonicalNoteDigest,
  signMerkleRootWithSlhDsa,
  verifyMerkleRootSlhDsaSignature,
} = wasm;

let checks = 0;
function assert(cond, label) {
  checks += 1;
  if (!cond) {
    console.error(`FAIL: ${label}`);
    process.exit(1);
  }
}

// --- 1. search parity through the wasm boundary -----------------------------

const searchFixture = JSON.parse(
  readFileSync(join(here, '..', 'crates', 'lattis-core', 'tests', 'fixtures', 'search_vectors.json'), 'utf8'),
);
const engine = new WasmSearchEngine(JSON.stringify(searchFixture.corpus));
for (const q of searchFixture.queries) {
  const result = JSON.parse(engine.search(q.query, q.limit));
  const tsOrder = q.result.hits.map((h) => h.note.id);
  const wasmOrder = result.hits.map((h) => h.note.id);
  assert(
    JSON.stringify(wasmOrder) === JSON.stringify(tsOrder),
    `search ranking for ${JSON.stringify(q.query)}: ${wasmOrder} != ${tsOrder}`,
  );
  for (let i = 0; i < tsOrder.length; i += 1) {
    assert(
      result.hits[i].score === q.result.hits[i].score,
      `score mismatch for hit ${i} of ${JSON.stringify(q.query)}`,
    );
  }
}
console.log(`search: all ${searchFixture.queries.length} golden queries rank identically through wasm`);

// --- 2. pq round trip + TypeScript envelope decryption -----------------------

const pqFixture = JSON.parse(
  readFileSync(join(here, '..', 'crates', 'lattis-core', 'tests', 'fixtures', 'pq_vectors.json'), 'utf8'),
);

// Decrypt an envelope produced by the TypeScript implementation.
const tsVector = pqFixture.sealVectors[0];
const plain = JSON.parse(unsealNoteWithPqVault(JSON.stringify(tsVector.security), JSON.stringify(pqFixture.keyPair)));
assert(plain.title === tsVector.note.title, 'TS envelope title mismatch');
assert(plain.content === tsVector.note.content, 'TS envelope content mismatch');
console.log('pq: TypeScript-sealed envelope decrypts through wasm');

// Native round trip: keygen -> seal -> unseal inside wasm.
const keyPairJson = generatePqWorkspaceKeyPair();
const keyPair = JSON.parse(keyPairJson);
assert(keyPair.keyId.startsWith('kem768_'), 'keypair keyId shape');
const note = {
  ...tsVector.note,
  id: 'wasm-smoke-note',
  title: 'wasm smoke',
  content: 'sealed inside wasm',
};
const securityJson = sealNoteWithPqVault(JSON.stringify(note), keyPairJson);
const security = JSON.parse(securityJson);
assert(security.sealed === true, 'sealed flag');
assert(
  security.kemCiphertext.startsWith('mlkem768.fips203.'),
  'FIPS 203 envelope prefix',
);
const roundtrip = JSON.parse(unsealNoteWithPqVault(securityJson, keyPairJson));
assert(roundtrip.title === note.title && roundtrip.content === note.content, 'wasm seal/unseal round trip');
console.log('pq: keygen/seal/unseal round trip inside wasm');

// Canonical digest parity + SLH-DSA sign/verify through wasm.
const digest = computeCanonicalNoteDigest(JSON.stringify(pqFixture.digestCases[0].note));
assert(digest === pqFixture.digestCases[0].canonicalDigest, 'canonical digest parity through wasm');
const root = '0x' + 'ab'.repeat(32);
const signed = JSON.parse(signMerkleRootWithSlhDsa(root, keyPairJson, null));
assert(
  verifyMerkleRootSlhDsaSignature(root, signed.signatureHex, signed.publicKeyHex, null) === true,
  'SLH-DSA signature verifies through wasm',
);
assert(
  verifyMerkleRootSlhDsaSignature(root, signed.signatureHex, signed.publicKeyHex, '0xdeadbeef') === false,
  'SLH-DSA wrong-context signature rejected',
);
console.log('pq: canonical digest + SLH-DSA sign/verify through wasm');

// --- 3. crdt convergence through wasm ----------------------------------------

const replicaA = new WasmNoteCrdtDoc(11n);
const replicaB = new WasmNoteCrdtDoc(22n);
replicaA.setContent('hello world');
replicaB.import(replicaA.exportSnapshot());
replicaA.insertText(0, 'A: ');
replicaB.insertText('hello world'.length, ' :B');
replicaA.import(replicaB.exportUpdates());
replicaB.import(replicaA.exportUpdates());
assert(replicaA.stateJson() === replicaB.stateJson(), 'crdt replicas converge');
const content = replicaA.content();
assert(content.startsWith('A: ') && content.endsWith(' :B'), `crdt merged content: ${content}`);
console.log(`crdt: concurrent edits converge (${JSON.stringify(content)})`);

console.log(`wasm smoke test: all ${checks} checks passed`);
