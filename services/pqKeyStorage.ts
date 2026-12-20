import { generatePqWorkspaceKeyPair, isFips203KeyPair } from '../core/pqVault';
import { exportPqKeyBackup, importPqKeyBackup } from '../core/pqKeyBackup';
import type { PqKeyPairMeta } from '../types';

const LEGACY_KEY = 'cosmaxis-lattis-pq-key-v1';
const DATABASE = 'cosmaxis-lattis-pq-vault';
const STORE = 'keys';
const WORKSPACE_KEY = 'workspace';

interface EncryptedKeyPair {
  keyId?: string;
  key: CryptoKey;
  iv: Uint8Array<ArrayBuffer>;
  ciphertext: ArrayBuffer;
}

let initializing: Promise<PqKeyPairMeta> | undefined;
let keyChannel: BroadcastChannel | undefined;

export class WorkspaceKeyChangedError extends Error {
  constructor() {
    super('The workspace key changed. Reload this tab to continue sealing or syncing notes.');
  }
}

function getKeyChannel(): BroadcastChannel | undefined {
  if (typeof window === 'undefined' || typeof BroadcastChannel === 'undefined') return;
  return keyChannel ??= new BroadcastChannel(DATABASE);
}

export function subscribeToWorkspaceKeyChanges(onChange: (keyId: string) => void): () => void {
  const channel = getKeyChannel();
  const listener = (event: MessageEvent) => {
    if (typeof event.data === 'string') onChange(event.data);
  };
  channel?.addEventListener('message', listener);
  return () => channel?.removeEventListener('message', listener);
}

function withKeyLock<T>(mode: LockMode, action: () => Promise<T>): Promise<T> {
  return globalThis.navigator?.locks?.request(DATABASE, { mode }, action) ?? action();
}

function openKeyStore(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DATABASE, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(STORE);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function readRecord(db: IDBDatabase): Promise<EncryptedKeyPair | undefined> {
  return new Promise((resolve, reject) => {
    const request = db.transaction(STORE).objectStore(STORE).get(WORKSPACE_KEY);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function requireCurrentKey(db: IDBDatabase, keyId: string): Promise<void> {
  const record = await readRecord(db);
  const current = record && (record.keyId ?? (await decryptWorkspaceKeyPair(record)).keyId);
  if (current !== keyId) throw new WorkspaceKeyChangedError();
}

export function withCurrentWorkspaceKey<T>(keyId: string, action: () => Promise<T>): Promise<T> {
  return withKeyLock('shared', async () => {
    const db = await openKeyStore();
    try {
      await requireCurrentKey(db, keyId);
    } finally {
      db.close();
    }
    return action();
  });
}

function writeRecord(
  db: IDBDatabase, record: EncryptedKeyPair, replace: boolean
): Promise<EncryptedKeyPair> {
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(STORE, 'readwrite', { durability: 'strict' });
    const store = transaction.objectStore(STORE);
    let stored = record;
    if (replace) {
      store.put(record, WORKSPACE_KEY);
    } else {
      const read = store.get(WORKSPACE_KEY);
      read.onsuccess = () => {
        if (read.result) stored = read.result;
        else store.add(record, WORKSPACE_KEY);
      };
    }
    transaction.oncomplete = () => resolve(stored);
    transaction.onabort = () => reject(transaction.error);
  });
}

export async function encryptWorkspaceKeyPair(keyPair: PqKeyPairMeta): Promise<EncryptedKeyPair> {
  const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, [
    'encrypt', 'decrypt',
  ]);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const plaintext = new TextEncoder().encode(JSON.stringify(keyPair));
  try {
    const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, plaintext);
    return { keyId: keyPair.keyId, key, iv, ciphertext };
  } finally {
    plaintext.fill(0);
  }
}

export async function decryptWorkspaceKeyPair(record: EncryptedKeyPair): Promise<PqKeyPairMeta> {
  const plaintext = new Uint8Array(await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: record.iv }, record.key, record.ciphertext
  ));
  try {
    return JSON.parse(new TextDecoder().decode(plaintext));
  } finally {
    plaintext.fill(0);
  }
}

async function initializeWorkspaceKeyPair(): Promise<PqKeyPairMeta> {
  const db = await openKeyStore();
  try {
    const existing = await readRecord(db);
    if (existing) {
      const keyPair = await decryptWorkspaceKeyPair(existing);
      localStorage.removeItem(LEGACY_KEY);
      return keyPair;
    }

    const legacyRaw = localStorage.getItem(LEGACY_KEY);
    const legacy: PqKeyPairMeta | null = legacyRaw ? JSON.parse(legacyRaw) : null;
    const candidate = legacy && isFips203KeyPair(legacy) ? legacy : {
      ...await generatePqWorkspaceKeyPair(),
      ...(legacy?.secretSeedHex ? { secretSeedHex: legacy.secretSeedHex } : {}),
    };
    const encrypted = await encryptWorkspaceKeyPair(candidate);
    const stored = await writeRecord(db, encrypted, false);
    const keyPair = stored === encrypted ? candidate : await decryptWorkspaceKeyPair(stored);
    localStorage.removeItem(LEGACY_KEY);
    return keyPair;
  } finally {
    db.close();
  }
}

export function loadWorkspaceKeyPair(): Promise<PqKeyPairMeta> {
  return initializing ??= initializeWorkspaceKeyPair().finally(() => {
    initializing = undefined;
  });
}

export async function rotateWorkspaceKeyPair(keyPair: PqKeyPairMeta, previousKeyId: string): Promise<void> {
  const encrypted = await encryptWorkspaceKeyPair(keyPair);
  await withKeyLock('exclusive', async () => {
    const db = await openKeyStore();
    try {
      await requireCurrentKey(db, previousKeyId);
      await writeRecord(db, encrypted, true);
    } finally {
      db.close();
    }
  });
  try {
    getKeyChannel()?.postMessage(keyPair.keyId);
  } catch {
    // The IndexedDB check still blocks writes if the notice cannot be sent.
  }
}

/**
 * Encrypts the workspace keypair with a user passphrase for offline backup.
 * The passphrase and plaintext keys never leave the client.
 */
export function exportWorkspaceKeyBackup(keyPair: PqKeyPairMeta, passphrase: string): Promise<string> {
  return exportPqKeyBackup(keyPair, passphrase);
}

/**
 * Decrypts a passphrase-protected backup bundle and atomically installs the
 * recovered keypair into encrypted IndexedDB storage, replacing the keypair
 * identified by `previousKeyId`. The bundle is fully validated before any
 * storage write happens, so a bad passphrase or tampered file leaves the
 * existing workspace key untouched.
 */
export async function installWorkspaceKeyBackup(
  bundleJson: string,
  passphrase: string,
  previousKeyId: string
): Promise<PqKeyPairMeta> {
  const keyPair = await importPqKeyBackup(bundleJson, passphrase);
  await rotateWorkspaceKeyPair(keyPair, previousKeyId);
  return keyPair;
}
