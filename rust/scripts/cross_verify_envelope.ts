/**
 * Cross-implementation envelope verification: proves that envelopes sealed by
 * the Rust `lattis-core` crate decrypt in the TypeScript vault and vice versa.
 *
 * Direction 1: TypeScript keypair -> Rust seals -> TypeScript unseals.
 * Direction 2: TypeScript keypair -> TypeScript seals -> Rust unseals.
 *
 * Run from the repository root after `cargo build --example envelope_io`:
 *
 *   cargo build --manifest-path rust/Cargo.toml --example envelope_io
 *   npx tsx rust/scripts/cross_verify_envelope.ts
 */

import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  generatePqWorkspaceKeyPair,
  sealNoteWithPqVault,
  unsealNoteWithPqVault,
} from '../../core/pqVault';
import type { Note } from '../../types';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const BIN = join(ROOT, 'rust', 'target', 'debug', 'examples', 'envelope_io');

function rustCall(mode: 'seal' | 'unseal', payload: unknown): unknown {
  const out = execFileSync(BIN, [mode, JSON.stringify(payload)], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  return JSON.parse(out);
}

function makeNote(): Note {
  return {
    id: 'cross-verify-note',
    title: 'Cross verification — πάντα ῥεῖ',
    content: 'Sealed in one implementation, opened in the other. 🔐',
    summary: 'interop probe',
    category: 'Reference',
    tags: ['pq', 'interop', 'ml-kem'],
    pinned: false,
    createdAt: 1_735_689_600_000,
    updatedAt: 1_735_689_600_000,
    aiStatus: 'raw',
    security: { sealed: false },
  } as unknown as Note;
}

async function main(): Promise<void> {
  const keyPair = await generatePqWorkspaceKeyPair();
  const note = makeNote();
  let failures = 0;

  // Direction 1: Rust seals, TypeScript unseals.
  const rustSecurity = rustCall('seal', { note, keyPair }) as Note['security'];
  if (!rustSecurity?.kemCiphertext?.startsWith('mlkem768.fips203.')) {
    console.error('FAIL direction 1: Rust envelope missing FIPS 203 prefix');
    failures += 1;
  } else {
    try {
      const plain = await unsealNoteWithPqVault(rustSecurity, keyPair);
      const match =
        plain.title === note.title &&
        plain.content === note.content &&
        plain.summary === note.summary &&
        plain.category === note.category &&
        JSON.stringify(plain.tags) === JSON.stringify(note.tags);
      if (match) {
        console.log('direction 1 PASS: Rust-sealed envelope decrypts in the TypeScript vault');
      } else {
        console.error('FAIL direction 1: plaintext mismatch', plain);
        failures += 1;
      }
    } catch (err) {
      console.error('FAIL direction 1: TypeScript unseal threw', err);
      failures += 1;
    }
  }

  // Direction 2: TypeScript seals, Rust unseals.
  const tsSecurity = await sealNoteWithPqVault(note, keyPair);
  try {
    const plain = rustCall('unseal', { security: tsSecurity, keyPair }) as {
      title: string;
      content: string;
      summary: string;
      category: string;
      tags: string[];
    };
    const match =
      plain.title === note.title &&
      plain.content === note.content &&
      plain.summary === note.summary &&
      plain.category === note.category &&
      JSON.stringify(plain.tags) === JSON.stringify(note.tags);
    if (match) {
      console.log('direction 2 PASS: TypeScript-sealed envelope decrypts in the Rust vault');
    } else {
      console.error('FAIL direction 2: plaintext mismatch', plain);
      failures += 1;
    }
  } catch (err) {
    console.error('FAIL direction 2: Rust unseal threw', err);
    failures += 1;
  }

  if (failures > 0) {
    console.error(`cross-verify: ${failures} failure(s)`);
    process.exit(1);
  }
  console.log('cross-verify: both directions passed');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
