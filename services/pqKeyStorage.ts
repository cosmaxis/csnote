import { generatePqWorkspaceKeyPair, isFips203KeyPair } from '../core/pqVault';
import type { PqKeyPairMeta } from '../types';

const LEGACY_KEY = 'cosmaxis-lattis-pq-key-v1';
const DATABASE = 'cosmaxis-lattis-pq-vault';
const STORE = 'keys';
const WORKSPACE_KEY = 'workspace';

interface EncryptedKeyPair {
  key: CryptoKey;
  iv: Uint8Array<ArrayBuffer>;
  ciphertext: ArrayBuffer;
}

let initializing: Promise<PqKeyPairMeta> | undefined;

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
    return { key, iv, ciphertext };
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

export async function storeWorkspaceKeyPair(keyPair: PqKeyPairMeta): Promise<void> {
  const encrypted = await encryptWorkspaceKeyPair(keyPair);
  const db = await openKeyStore();
  try {
    await writeRecord(db, encrypted, true);
  } finally {
    db.close();
  }
}
