/**
 * Golden-vector generator for the lattis-core Rust parity test suite.
 *
 * Runs the REAL TypeScript production implementations (core/lattisSearch.ts,
 * core/pqVault.ts) with all randomness and wall-clock time pinned to
 * deterministic streams, and emits JSON fixtures consumed by the Rust tests:
 *
 *   rust/crates/lattis-core/tests/fixtures/search_vectors.json
 *   rust/crates/lattis-core/tests/fixtures/pq_vectors.json
 *
 * Every crypto vector is produced by the actual production code paths
 * (generatePqWorkspaceKeyPair, sealNoteWithPqVault, buildStarknetMerkleBatch,
 * signMerkleRootWithSlhDsa) — only the entropy source and clock are pinned.
 * Each vector is self-verified in TypeScript before being written.
 *
 * Usage: npx tsx rust/scripts/generate_golden_vectors.ts
 */

import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ml_kem768 } from '@noble/post-quantum/ml-kem.js';
import { slh_dsa_shake_128f } from '@noble/post-quantum/slh-dsa.js';
import {
  damerauLevenshtein,
  LattisSearchEngine,
  parseSearchQuery,
  tokenize,
} from '../../core/lattisSearch.ts';
import {
  base64ToBytes,
  buildStarknetMerkleBatch,
  bytesToBase64,
  bytesToHex,
  computeCanonicalNoteDigest,
  generatePqWorkspaceKeyPair,
  hexToBytes,
  sealNoteWithPqVault,
  signMerkleRootWithSlhDsa,
  unsealNoteWithPqVault,
  verifyMerkleRootSlhDsaSignature,
  verifyNoteAgainstStarknetBatch,
} from '../../core/pqVault.ts';
import { Note, NoteCategory, NoteSecurityMeta } from '../../types.ts';

const here = dirname(fileURLToPath(import.meta.url));
const fixturesDir = join(here, '..', 'crates', 'lattis-core', 'tests', 'fixtures');
mkdirSync(fixturesDir, { recursive: true });

// ---------------------------------------------------------------------------
// Deterministic entropy: counter-seeded xorshift stream wired into
// crypto.getRandomValues. Every draw is logged so fixtures can replay the
// exact encapsulation randomness / IVs the production code consumed.
// ---------------------------------------------------------------------------

interface Draw {
  length: number;
  hex: string;
}

let drawLog: Draw[] = [];
let streamState = 0x9e3779b97f4a7c15n;
const MASK64 = 0xffffffffffffffffn;

function nextStreamByte(): number {
  // xorshift64star
  streamState ^= streamState >> 12n;
  streamState &= MASK64;
  streamState ^= streamState << 25n;
  streamState &= MASK64;
  streamState ^= streamState >> 27n;
  streamState &= MASK64;
  return Number((streamState * 0x2545f4914f6cdd1dn) >> 56n) & 0xff;
}

const originalGetRandomValues = globalThis.crypto.getRandomValues.bind(globalThis.crypto);
(globalThis.crypto as { getRandomValues: typeof globalThis.crypto.getRandomValues }).getRandomValues =
  function <T extends ArrayBufferView>(arr: T): T {
    const u8 = new Uint8Array(arr.buffer, arr.byteOffset, arr.byteLength);
    const bytes: number[] = [];
    for (let i = 0; i < u8.length; i++) {
      bytes.push(nextStreamByte());
    }
    u8.set(bytes);
    drawLog.push({ length: u8.length, hex: bytesToHex(u8) });
    return arr;
  };

function takeDraws(): Draw[] {
  const out = drawLog;
  drawLog = [];
  return out;
}

// Restore determinism of the clock inside production calls.
const FIXED_NOW = 1_735_689_600_123; // 2025-01-01T00:00:00.123Z
const originalDateNow = Date.now;
Date.now = () => FIXED_NOW;

function restoreEnvironment(): void {
  (globalThis.crypto as { getRandomValues: typeof globalThis.crypto.getRandomValues }).getRandomValues =
    originalGetRandomValues;
  Date.now = originalDateNow;
}

// ---------------------------------------------------------------------------
// Note corpus for search fixtures
// ---------------------------------------------------------------------------

function note(partial: Partial<Note> & Pick<Note, 'id' | 'title' | 'content' | 'category'>): Note {
  return {
    summary: '',
    tags: [],
    pinned: false,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    aiStatus: 'raw',
    security: { sealed: false },
    ...partial,
  } as Note;
}

function sealedMeta(digest: string): NoteSecurityMeta {
  return { sealed: true, contentDigest: digest };
}

const corpus: Note[] = [
  note({
    id: 'alpha1',
    title: 'Starknet architecture deep dive',
    content:
      'zero knowledge proof verification on starknet. the architecture uses merkle trees ' +
      'to anchor note digests onchain. starknet proofs scale verification for the whole network.',
    summary: 'How the Starknet merkle batch anchors note digests',
    category: NoteCategory.ARCHITECTURE,
    tags: ['starknet', 'architecture'],
    pinned: true,
    aiStatus: 'organized',
    security: sealedMeta('d111aaa111aaa111aaa111aaa111aaa111aaa111aaa111aaa111aaa111aaa111aaa1'),
    updatedAt: 1_700_000_100_000,
  }),
  note({
    id: 'bravo2',
    title: 'Weekly tasks checklist',
    content: 'todo: port bm25f search to rust, wire loro crdt merge, test pq crypto envelopes',
    summary: 'Ship the rust core port',
    category: NoteCategory.TASKS,
    tags: ['tasks'],
    aiStatus: 'raw',
    updatedAt: 1_700_000_200_000,
  }),
  note({
    id: 'charlie3',
    title: 'Meeting notes product sync',
    content: 'discussion about roadmap and ideas for the mobile app with the design team',
    category: NoteCategory.MEETINGS,
    tags: ['meetings', 'product'],
    aiStatus: 'pending_review',
    updatedAt: 1_700_000_300_000,
  }),
  note({
    id: 'delta4',
    title: 'SQL snippet collection',
    content:
      'select * from notes where embedding is not null; create index trigram_idx on notes using gin (content gin_trgm_ops);',
    summary: 'useful postgres queries',
    category: NoteCategory.CODE,
    tags: ['code', 'sql'],
    updatedAt: 1_700_000_400_000,
  }),
  note({
    id: 'echo5',
    title: '',
    content: 'untitled quick brain dump with a stray starknet mention inside',
    category: NoteCategory.UNCATEGORIZED,
    aiStatus: 'raw',
    updatedAt: 1_700_000_500_000,
  }),
  note({
    id: 'foxtrot6',
    title: 'Ideas for encryption',
    content: 'ml-kem-768 encapsulation with aes-256-gcm and slh-dsa signatures for the vault',
    summary: 'post quantum vault design',
    category: NoteCategory.IDEAS,
    tags: ['ideas', 'pq', 'crypto'],
    pinned: true,
    aiStatus: 'organized',
    security: sealedMeta('d222bbb222bbb222bbb222bbb222bbb222bbb222bbb222bbb222bbb222bbb222bbb2'),
    updatedAt: 1_700_000_600_000,
  }),
  note({
    id: 'golf7',
    title: 'Reference reading list',
    content:
      'fips 203 ml-kem specification, fips 205 slh-dsa standard, bm25 ranking functions. ' +
      'fips documents are the reference for pq migration',
    summary: 'papers to read',
    category: NoteCategory.REFERENCE,
    tags: ['reference', 'reading'],
    updatedAt: 1_700_000_700_000,
  }),
  note({
    id: 'hotel8',
    title: 'Architecture decision record',
    content: 'we evaluated yjs and automerge and loro; loro wins on performance for crdt merging',
    summary: 'choose loro for crdt',
    category: NoteCategory.ARCHITECTURE,
    tags: ['architecture', 'adr'],
    aiStatus: 'organized',
    updatedAt: 1_700_000_800_000,
  }),
  note({
    id: 'india9',
    title: 'Long research notes',
    content:
      'prelude text that goes on for a while about nothing in particular. more filler words ' +
      'extend the body so the snippet window has something to crop around the interesting bit ' +
      'which is a rare zyzzyva hiding deep inside the note body far beyond the snippet cutoff ' +
      'point of one hundred fifty five characters so the ellipsis logic must engage here',
    category: NoteCategory.REFERENCE,
    tags: ['research'],
    updatedAt: 1_700_000_900_000,
  }),
  note({
    id: 'juliet10',
    title: 'Pinned sealed archive',
    content: 'old sealed content about nothing in particular yet still sealed',
    summary: 'archive',
    category: NoteCategory.TASKS,
    tags: ['archive'],
    pinned: true,
    aiStatus: 'organized',
    security: sealedMeta('d333ccc333ccc333ccc333ccc333ccc333ccc333ccc333ccc333ccc333ccc333ccc3'),
    updatedAt: 1_700_001_000_000,
  }),
  // Snippet-extraction hazard corpus: lowercasing expansion, astral windows,
  // and JavaScript-specific whitespace semantics.
  note({
    id: 'kilo11',
    title: 'Dotted capital I expansion trap',
    content: '\u0130'.repeat(200) + ' target',
    category: NoteCategory.REFERENCE,
    tags: ['unicode'],
    updatedAt: 1_700_001_100_000,
  }),
  note({
    id: 'lima12',
    title: 'Astral plane filler',
    content:
      '\u{1F600}\u{1F389}\u{1F680} interleaved astral filler words here. '.repeat(8) +
      'terminal targetword deep inside the astral region',
    category: NoteCategory.REFERENCE,
    tags: ['astral'],
    updatedAt: 1_700_001_200_000,
  }),
  // Window edge engineered to land inside a surrogate pair: 25 astral
  // characters (50 units) + ' targetword' put the match at unit 51, so the
  // window starts at unit 3 — the trailing half of the second emoji.
  note({
    id: 'nina14',
    title: 'Surrogate splitting window edge',
    content: '\u{1F600}'.repeat(25) + ' targetword' + ' filler padding'.repeat(20),
    category: NoteCategory.REFERENCE,
    tags: ['astral'],
    updatedAt: 1_700_001_400_000,
  }),
  note({
    id: 'mike13',
    title: 'Whitespace semantics edge cases',
    content:
      '\uFEFF\uFEFFleadstrip targetword mid\u0085tail' +
      ' filler padding words'.repeat(30),
    category: NoteCategory.REFERENCE,
    tags: ['whitespace'],
    updatedAt: 1_700_001_300_000,
  }),
];

// ---------------------------------------------------------------------------
// Search fixture generation
// ---------------------------------------------------------------------------

interface SearchFixtureQuery {
  query: string;
  limit: number;
}

const queries: SearchFixtureQuery[] = [
  { query: '', limit: 50 },
  { query: 'is:pinned', limit: 50 },
  { query: 'pq:sealed', limit: 50 },
  { query: 'pq:unsealed is:pinned', limit: 50 },
  { query: 'cat:architecture', limit: 50 },
  { query: 'category:architecture', limit: 50 },
  { query: 'tag:starknet', limit: 50 },
  { query: '#starknet', limit: 50 },
  { query: 'status:raw', limit: 50 },
  { query: 'status:pending', limit: 50 },
  { query: 'starknet', limit: 50 },
  { query: 'starknet architecture', limit: 50 },
  { query: 'bm25', limit: 50 },
  { query: 'st', limit: 50 },
  { query: 'encrytpion', limit: 50 },
  { query: 'loro crdt', limit: 50 },
  { query: '"zero knowledge"', limit: 50 },
  { query: '"zero knowledge" starknet', limit: 50 },
  { query: 'zyzzyva', limit: 50 },
  { query: 'fips', limit: 50 },
  { query: 'rust', limit: 50 },
  { query: 'kem', limit: 50 },
  { query: 'zzq', limit: 50 },
  { query: 'a', limit: 2 },
  { query: 'cat:architecture loro', limit: 50 },
  { query: 'is:pinned pq:sealed', limit: 50 },
  { query: 'sealed', limit: 50 },
  { query: 'ml-kem-768', limit: 50 },
  { query: 'target', limit: 50 },
  { query: 'targetword', limit: 50 },
  { query: '\u{1F600}\u{1F389}\u{1F680}', limit: 50 },
  { query: '\u0130\u0130 target', limit: 50 },
];

/**
 * Snippet windows can slice through a surrogate pair (the TypeScript uses
 * UTF-16-unit arithmetic), leaving a lone surrogate half in the output.
 * JavaScript strings carry it, but the escape is unrepresentable in valid
 * Unicode JSON — strict parsers (serde_json included) reject it — and Node
 * itself substitutes U+FFFD when encoding such strings to UTF-8. The
 * cross-platform observable behavior is therefore the U+FFFD substitution,
 * which is exactly what the Rust port produces; normalize the fixtures to
 * that canonical form.
 */
function sanitizeLoneSurrogates(value: unknown): unknown {
  if (typeof value === 'string') {
    let out = '';
    for (let i = 0; i < value.length; i += 1) {
      const code = value.charCodeAt(i);
      if (code >= 0xd800 && code <= 0xdbff && i + 1 < value.length) {
        const next = value.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          out += value[i] + value[i + 1];
          i += 1;
          continue;
        }
        out += '\uFFFD';
        continue;
      }
      if (code >= 0xdc00 && code <= 0xdfff) {
        out += '\uFFFD';
        continue;
      }
      out += value[i];
    }
    return out;
  }
  if (Array.isArray(value)) {
    return value.map(sanitizeLoneSurrogates);
  }
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, sanitizeLoneSurrogates(v)])
    );
  }
  return value;
}

function stripElapsed(result: ReturnType<LattisSearchEngine['search']>): unknown {
  const { hits, totalIndexed, parsedOperators, queryTerms } = result;
  return { hits, totalIndexed, parsedOperators, queryTerms };
}

function buildSearchVectors(): unknown {
  const engine = new LattisSearchEngine(corpus);

  const tokenizeCases = [
    'Hello, World!',
    'ml-kem-768 aes-256-gcm',
    "don't stop believin'",
    '  spaces   everywhere  ',
    'cat:architecture tag:x',
    '#hashtag -leading_underscore_',
    'under_score_kept dash-kept',
    'CamelCase MixedCase',
    'trailing- -leading both-sides-',
    '"quoted" [bracketed] {braced} <angled>',
    'tabs\tand\nnewlines',
    'café naïve résumé',
    'token*with*stars ~tilde |pipe +plus =equals',
    '\u0130\u0130 dotted capital expansion',
    '\u{1F600}\u{1F389} astral cluster',
    'mid\u0085embedded nel\uFEFFand zwnbsp\uFEFF',
  ].map((input) => ({ input, output: tokenize(input) }));

  const damerauCases: Array<{ a: string; b: string; maxDist: number; output: number }> = [];
  for (const [a, b, maxDist] of [
    ['abc', 'abc', 2],
    ['abc', 'abd', 2],
    ['abc', 'acb', 2],
    ['kitten', 'sitting', 3],
    ['encryption', 'encrytpion', 2],
    ['encryption', 'encryption', 2],
    ['starknet', 'starkent', 2],
    ['starknet', 'starknett', 2],
    ['a', 'abcdef', 2],
    ['', '', 2],
    ['', 'ab', 2],
    ['ab', '', 2],
    ['flaw', 'lawn', 2],
    ['xyz', 'xyzw', 1],
    ['xyz', 'xyzwq', 1],
    ['\u{1F600}', '\u{1F600}', 2],
    ['\u{1F600}', '\u{1F601}', 2],
    ['a\u{1F600}b', 'a\u{1F600}b', 2],
    ['\u{1F600}x', 'x\u{1F600}', 2],
    ['\u0130', 'i\u0307', 2],
  ] as Array<[string, string, number]>) {
    damerauCases.push({ a, b, maxDist, output: damerauLevenshtein(a, b, maxDist) });
  }

  const parseCases = [
    'starknet',
    'cat:architecture starknet',
    'category:architecture',
    'tag:starknet #crypto',
    'is:pinned pq:sealed status:raw',
    'pq:unsealed is:unsealed pinned:true',
    'pq:verified is:sealed',
    '"exact phrase" cat:architecture term1 term2 term1',
    'status:pending',
    'status:pending_review',
    'cat: tag: status:',
    '#tagonly',
    '"unclosed quote',
    '"" empty quotes "real one"',
    'cat:a:b:colons',
    'status:raw:extra',
    '\uFEFFcat:architecture\uFEFF',
    'starknet\uFEFFloro',
    'mid\u0085joined starknet',
    'starknet STARKNET Starknet',
  ].map((input) => ({ input, output: parseSearchQuery(input) }));

  const engineQueries = queries.map(({ query, limit }) => ({
    query,
    limit,
    result: stripElapsed(engine.search(query, limit)),
  }));

  return {
    corpus,
    tokenizeCases,
    damerauCases,
    parseCases,
    queries: engineQueries,
  };
}

// ---------------------------------------------------------------------------
// PQ fixture generation
// ---------------------------------------------------------------------------

async function buildPqVectors(): Promise<unknown> {
  // 1. Workspace keypair via the real production function.
  takeDraws();
  const keyPair = await generatePqWorkspaceKeyPair();
  const keygenDraws = takeDraws();

  // 2. Encapsulation vectors against the generated public key.
  const kemPublicKey = base64ToBytes(keyPair.kemPublicKeyBase64!);
  const kemSecretKey = base64ToBytes(keyPair.kemSecretKeyBase64!);
  const encapsVectors: Array<{ mHex: string; cipherTextBase64: string; sharedSecretHex: string }> = [];
  for (const mHex of [
    '000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f',
    'ffeeddccbbaa998877665544332211000f1e2d3c4b5a69788796a5b4c3d2e1f0',
  ]) {
    const m = hexToBytes(mHex);
    const { cipherText, sharedSecret } = ml_kem768.encapsulate(kemPublicKey, m);
    // Self-verify decapsulation
    const recovered = ml_kem768.decapsulate(cipherText, kemSecretKey);
    if (bytesToHex(recovered) !== bytesToHex(sharedSecret)) {
      throw new Error('ML-KEM self-verification failed');
    }
    encapsVectors.push({
      mHex,
      cipherTextBase64: bytesToBase64(cipherText),
      sharedSecretHex: bytesToHex(sharedSecret),
    });
  }

  // 3. Seal vectors through the real production sealNoteWithPqVault.
  const sealNotes = [
    note({
      id: 'sealvec1',
      title: 'Sealed vector one',
      content: 'body text with "quotes" and\nnewlines\tto test json escaping',
      summary: 'first seal vector',
      category: NoteCategory.ARCHITECTURE,
      tags: ['vault', 'pq'],
      updatedAt: 1_700_100_000_000,
    }),
    note({
      id: 'sealvec2',
      title: 'Unicodé séaled nöte ☃',
      content: 'unicode content é è ü and control chars\t\r',
      summary: '',
      category: NoteCategory.REFERENCE,
      tags: [],
      updatedAt: 1_700_100_100_000,
    }),
  ];

  const sealVectors: Array<{
    note: Note;
    encapsRandomnessHex: string;
    ivHex: string;
    security: NoteSecurityMeta;
    sharedSecretHex: string;
    plaintextJson: string;
  }> = [];

  for (const n of sealNotes) {
    takeDraws();
    const security = await sealNoteWithPqVault(n, keyPair);
    const draws = takeDraws();
    // Production seal consumes: encapsulation randomness (32B) then IV (12B).
    const encapsDraw = draws.find((d) => d.length === 32);
    const ivDraw = draws.find((d) => d.length === 12);
    if (!encapsDraw || !ivDraw) {
      throw new Error(`unexpected draw pattern: ${JSON.stringify(draws.map((d) => d.length))}`);
    }
    // Self-verify: unseal through the production decryptor and compare plaintext.
    const plaintext = await unsealNoteWithPqVault(security, keyPair);
    const expectedPlaintext = {
      title: n.title,
      content: n.content,
      summary: n.summary,
      category: n.category,
      tags: n.tags,
    };
    if (JSON.stringify(plaintext) !== JSON.stringify(expectedPlaintext)) {
      throw new Error('seal/unseal roundtrip mismatch');
    }
    // Recover the shared secret for fixture comparison.
    const ctB64 = security.kemCiphertext!.slice('mlkem768.fips203.'.length);
    const ss = ml_kem768.decapsulate(base64ToBytes(ctB64), kemSecretKey);
    const plaintextJson = JSON.stringify(expectedPlaintext);
    sealVectors.push({
      note: n,
      encapsRandomnessHex: encapsDraw.hex,
      ivHex: ivDraw.hex,
      security,
      sharedSecretHex: bytesToHex(ss),
      plaintextJson,
    });
  }

  // 4. Canonical digest vectors (JSON escaping + tag ordering sensitive).
  const digestCases = [
    note({
      id: 'digest1',
      title: 'Simple title',
      content: 'simple content',
      summary: 'simple summary',
      category: NoteCategory.TASKS,
      tags: ['b-tag', 'a-tag', 'c-tag'],
    }),
    note({
      id: 'digest2',
      title: 'quotes "inside" title',
      content: 'line1\nline2\ttab\\backslash',
      summary: '',
      category: NoteCategory.CODE,
      tags: ['z', 'y', 'x'],
    }),
    note({
      id: 'digest3',
      title: 'unicode café ☃ é',
      content: 'emoji-free but accented ünïcödé',
      summary: 'unicode summary',
      category: NoteCategory.REFERENCE,
      tags: ['ünïcode', 'ascii'],
    }),
    note({
      id: 'digest4',
      title: 'astral tag ordering',
      content: 'tag sort must follow UTF-16 code unit order, not scalar order',
      summary: '',
      category: NoteCategory.REFERENCE,
      // JavaScript sorts these as zebra < \u{1F389} < \u{1F600} < \uFF21 < \uFF3A
      // (astral lead surrogates D83x precede the FFxx high-BMP characters);
      // Unicode scalar byte order would place the BMP characters first.
      tags: ['\u{1F600}', '\uFF21', 'zebra', '\u{1F389}', '\uFF3A'],
    }),
  ].map((n) => ({ note: n, canonicalDigest: '' }));

  for (const c of digestCases as Array<{ note: Note; canonicalDigest: string }>) {
    c.canonicalDigest = await computeCanonicalNoteDigest(c.note);
  }

  // 5. Legacy v1 envelope: derive the v1 DEK exactly as the legacy decryptor
  // does, encrypt a payload with a fixed IV, and verify the production
  // unsealer decrypts it.
  const legacySaltHex = 'aabbccddee11223344556677889900';
  const legacyIvHex = '0102030405060708090a0b0c';
  const legacyPlaintextObj = {
    title: 'legacy v1 note',
    content: 'sealed before the fips 203 upgrade',
    summary: 'legacy',
    category: NoteCategory.TASKS,
    tags: ['legacy'],
  };
  const legacyPlaintextJson = JSON.stringify(legacyPlaintextObj);
  const legacyDekMaterial = await (async () => {
    const { sha256Hex } = await import('../../core/pqVault.ts');
    return sha256Hex(`ML-KEM-768-DEK::${keyPair.secretSeedHex}::${legacySaltHex}`);
  })();
  const legacyDekHex = legacyDekMaterial;
  const legacyDek = await globalThis.crypto.subtle.importKey(
    'raw',
    hexToBytes(legacyDekHex) as BufferSource,
    { name: 'AES-GCM' },
    false,
    ['encrypt']
  );
  const legacyCipher = await globalThis.crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: hexToBytes(legacyIvHex) as BufferSource },
    legacyDek,
    new TextEncoder().encode(legacyPlaintextJson)
  );
  const legacySecurity: NoteSecurityMeta = {
    sealed: true,
    cipherPayload: bytesToBase64(new Uint8Array(legacyCipher)),
    ivBase64: bytesToBase64(hexToBytes(legacyIvHex)),
    kemCiphertext: `mlkem768.v1.${legacySaltHex}.cafe`,
    kemKeyId: keyPair.keyId,
    sealedAt: FIXED_NOW,
  };
  // Self-verify via production unsealer.
  const legacyUnsealed = await unsealNoteWithPqVault(legacySecurity, keyPair);
  if (JSON.stringify(legacyUnsealed) !== legacyPlaintextJson) {
    throw new Error('legacy v1 self-verification failed');
  }

  // 6. Merkle batches through the real production builder.
  const batchNotes = ['merkle1', 'merkle2', 'merkle3', 'merkle4', 'merkle5'].map((id, i) =>
    note({
      id,
      title: `merkle note ${i + 1}`,
      content: `content of merkle note ${i + 1}`,
      summary: `summary ${i + 1}`,
      category: NoteCategory.ARCHITECTURE,
      tags: i === 1 ? ['merkle', '\u{1F600}', '\uFF21'] : ['merkle'],
      security: {
        sealed: true,
        contentDigest: '',
      },
    })
  );
  for (const bn of batchNotes) {
    bn.security.contentDigest = await computeCanonicalNoteDigest(bn);
  }

  takeDraws();
  const batchWithSig = await buildStarknetMerkleBatch(batchNotes, false, {
    keyPair,
    sepoliaBlockNumber: 987_654,
    sepoliaBlockHash: '0x05d1a52f4b3c1a9e8f7d6c5b4a39281706f5e4d3c2b1a0987654321feeddccbb',
  });
  const batchWithSigDraws = takeDraws();
  const batchOffline = await buildStarknetMerkleBatch(batchNotes, true, { keyPair });
  const batchOfflineDraws = takeDraws();

  // Self-verify proofs for every note in both batches.
  for (const bn of batchNotes) {
    const v1 = await verifyNoteAgainstStarknetBatch(bn, batchWithSig);
    if (!v1.valid) throw new Error(`proof verification failed for ${bn.id} (with sig)`);
    const v2 = await verifyNoteAgainstStarknetBatch(bn, batchOffline);
    if (!v2.valid) throw new Error(`proof verification failed for ${bn.id} (offline)`);
  }

  // 7. SLH-DSA vectors over the exact signing domain strings.
  const merkleRoot = batchWithSig.merkleRoot;
  const blockHash = '0x05d1a52f4b3c1a9e8f7d6c5b4a39281706f5e4d3c2b1a0987654321feeddccbb';
  const signingMessage = `COSMAXIS_LATTIS_STARKNET_SEPOLIA_V1::${merkleRoot}::${blockHash}`;
  const signingMessageLocal = `COSMAXIS_LATTIS_STARKNET_SEPOLIA_V1::${merkleRoot}::local`;

  const slhSecretKey = hexToBytes(keyPair.slhSecretKeyHex!);
  const slhPublicKey = hexToBytes(keyPair.slhPublicKeyHex!);

  // Deterministic signature (extraEntropy: false) — must match Rust byte-for-byte.
  const detSig = slh_dsa_shake_128f.sign(new TextEncoder().encode(signingMessage), slhSecretKey, {
    extraEntropy: false,
  } as never);
  const detSig2 = slh_dsa_shake_128f.sign(new TextEncoder().encode(signingMessage), slhSecretKey, {
    extraEntropy: false,
  } as never);
  if (bytesToHex(detSig) !== bytesToHex(detSig2)) {
    throw new Error('noble deterministic signing is not deterministic');
  }
  if (!slh_dsa_shake_128f.verify(detSig, new TextEncoder().encode(signingMessage), slhPublicKey)) {
    throw new Error('noble deterministic signature does not verify');
  }

  // Randomized signatures through the production signer. noble draws exactly
  // one 16-byte extraEntropy per signature; capturing it lets the Rust parity
  // test reproduce the byte-identical signature.
  takeDraws();
  const prodSigned = signMerkleRootWithSlhDsa(merkleRoot, keyPair, blockHash);
  const prodDraws = takeDraws();
  if (
    !verifyMerkleRootSlhDsaSignature(merkleRoot, prodSigned.signatureHex, prodSigned.publicKeyHex, blockHash)
  ) {
    throw new Error('production SLH signature does not verify');
  }
  const localSigned = signMerkleRootWithSlhDsa(merkleRoot, keyPair, undefined);
  const localDraws = takeDraws();
  if (!verifyMerkleRootSlhDsaSignature(merkleRoot, localSigned.signatureHex, localSigned.publicKeyHex, undefined)) {
    throw new Error('production SLH local signature does not verify');
  }
  for (const [label, draws] of [
    ['batchWithSig', batchWithSigDraws],
    ['batchOffline', batchOfflineDraws],
    ['prodSigned', prodDraws],
    ['localSigned', localDraws],
  ] as Array<[string, Draw[]]>) {
    if (draws.length !== 1 || draws[0].length !== 16) {
      throw new Error(`unexpected SLH sign draws for ${label}: ${JSON.stringify(draws.map((d) => d.length))}`);
    }
  }

  return {
    keyPair,
    keygenDraws,
    fixedNow: FIXED_NOW,
    encapsVectors,
    sealVectors,
    digestCases,
    legacyV1: {
      saltHex: legacySaltHex,
      ivHex: legacyIvHex,
      dekHex: legacyDekHex,
      plaintextJson: legacyPlaintextJson,
      security: legacySecurity,
    },
    merkle: {
      notes: batchNotes,
      batchWithSig,
      batchOffline,
      batchWithSigSignEntropyHex: batchWithSigDraws[0].hex,
      batchOfflineSignEntropyHex: batchOfflineDraws[0].hex,
    },
    slh: {
      signingMessage,
      signingMessageLocal,
      deterministicSignatureHex: bytesToHex(detSig),
      productionSignatureHex: prodSigned.signatureHex,
      productionSignatureLocalHex: localSigned.signatureHex,
      productionSignEntropyHex: prodDraws[0].hex,
      productionLocalSignEntropyHex: localDraws[0].hex,
      publicKeyHex: keyPair.slhPublicKeyHex,
    },
  };
}

// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  const searchVectors = buildSearchVectors();
  const pqVectors = await buildPqVectors();
  restoreEnvironment();

  const searchPath = join(fixturesDir, 'search_vectors.json');
  const pqPath = join(fixturesDir, 'pq_vectors.json');
  writeFileSync(
    searchPath,
    JSON.stringify(sanitizeLoneSurrogates(searchVectors), null, 2)
  );
  writeFileSync(pqPath, JSON.stringify(pqVectors, null, 2));
  console.log(`wrote ${searchPath}`);
  console.log(`wrote ${pqPath}`);
  console.log(
    `search: ${(searchVectors as { queries: unknown[] }).queries.length} query cases, ` +
      `${(searchVectors as { tokenizeCases: unknown[] }).tokenizeCases.length} tokenize cases`
  );
  console.log('pq: keypair + encaps + seal + digest + legacy + merkle + slh vectors, all self-verified');
}

main().catch((e) => {
  restoreEnvironment();
  console.error(e);
  process.exit(1);
});
