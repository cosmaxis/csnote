import { initializeApp, getApps, getApp } from 'firebase/app';
import {
  getAuth,
  GoogleAuthProvider,
  onAuthStateChanged,
  signInWithPopup,
  signOut,
  User,
} from 'firebase/auth';
import firebaseConfig from '../firebase-applet-config.json';
import { Note, OtpShareRecord, PqKeyPairMeta } from '../types';
import { downloadAllNotePages, parseCloudNote, serializeNoteForCloud } from '../core/noteSync';
import {
  fetchWithRateLimitRetry,
  SyncConflictError,
  SyncRejectedError,
  SyncTombstonedError,
} from '../core/syncOutbox';
import { withCurrentWorkspaceKey } from './pqKeyStorage';

const app = getApps().length > 0 ? getApp() : initializeApp(firebaseConfig);
export const auth = getAuth(app);
const googleProvider = new GoogleAuthProvider();
googleProvider.setCustomParameters({ prompt: 'select_account' });

export function subscribeAuthState(callback: (user: User | null) => void): () => void {
  return onAuthStateChanged(auth, callback);
}

export async function signInWithGoogleAccount(): Promise<User> {
  const result = await signInWithPopup(auth, googleProvider);
  return result.user;
}

export async function signOutAccount(): Promise<void> {
  await signOut(auth);
}

/**
 * Fetches short-lived Firebase ID tokens on demand (never persisted to localStorage)
 * and sends Authorization: Bearer <idToken> to the Cloud SQL PostgreSQL Express API.
 */
export async function authFetch(input: string, init: RequestInit = {}, uid?: string): Promise<Response> {
  await auth.authStateReady();
  const user = auth.currentUser;
  if (!user || (uid !== undefined && user.uid !== uid)) {
    throw new Error('User must be signed in.');
  }
  const token = await user.getIdToken();
  const headers = new Headers(init.headers);
  headers.set('Authorization', `Bearer ${token}`);
  if (typeof init.body === 'string' && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  return fetch(input, { ...init, headers });
}

export async function registerOrUpdateUserProfile(
  user: User,
  pqPublicKeyFingerprint: string
): Promise<void> {
  const res = await authFetch('/api/account/profile', {
    method: 'POST',
    body: JSON.stringify({
      displayName: user.displayName || user.email?.split('@')[0] || 'Cosmaxis User',
      photoURL: user.photoURL || undefined,
      pqPublicKeyFingerprint,
    }),
  });
  if (!res.ok) {
    throw new Error('Failed to register profile in PostgreSQL.');
  }
}

const NOTES_PAGE_SIZE = 200;

/** Sync requests wait out rate limits so bulk uploads and large downloads finish instead of failing. */
function syncFetch(input: string, init: RequestInit, uid: string): Promise<Response> {
  return fetchWithRateLimitRetry(() => authFetch(input, init, uid));
}

export interface CloudTombstone {
  id: string;
  deletedAt: number;
}

export interface SyncNoteResult {
  version?: number;
  updatedAt?: number;
}

export async function loadUserSyncedNotes(uid: string, keyPair: PqKeyPairMeta | null) {
  const {
    notes: rows,
    expiredTrash: expiredRows,
    tombstones: tombstoneRows = [],
  } = await downloadAllNotePages(async (cursor) => {
    const query = `limit=${NOTES_PAGE_SIZE}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
    const res = await syncFetch(`/api/notes?${query}`, { method: 'GET' }, uid);
    if (!res.ok) {
      throw new Error('Failed to load synced notes from PostgreSQL.');
    }
    const payload = await res.json();
    return {
      notes: (Array.isArray(payload.notes) ? payload.notes : []) as Record<string, unknown>[],
      expiredTrash: (Array.isArray(payload.expiredTrash) ? payload.expiredTrash : []) as {
        id?: unknown;
        updatedAt?: unknown;
      }[],
      tombstones: (Array.isArray(payload.tombstones) ? payload.tombstones : []) as {
        id?: unknown;
        deletedAt?: unknown;
      }[],
      nextCursor: typeof payload.nextCursor === 'string' && payload.nextCursor ? payload.nextCursor : null,
    };
  });
  const notes = await Promise.all<Note>(rows.map((data) => parseCloudNote(data, keyPair, uid)));
  const expiredTrash = expiredRows.flatMap((row) => {
    if (typeof row?.id !== 'string' || typeof row.updatedAt !== 'string') return [];
    const updatedAt = Date.parse(row.updatedAt);
    return Number.isFinite(updatedAt) ? [{ id: row.id, updatedAt }] : [];
  });
  const tombstones: CloudTombstone[] = tombstoneRows.flatMap((row) => {
    if (typeof row?.id !== 'string' || typeof row.deletedAt !== 'string') return [];
    const deletedAt = Date.parse(row.deletedAt);
    return Number.isFinite(deletedAt) ? [{ id: row.id, deletedAt }] : [];
  });
  return { notes, expiredTrash, tombstones };
}

export async function syncNoteToCloud(
  uid: string,
  note: Note,
  keyPair: PqKeyPairMeta | null,
  deviceId?: string,
  expectedVersion?: number | null
): Promise<SyncNoteResult> {
  const safeId = encodeURIComponent(note.id.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 128));
  const headers: Record<string, string> = {};
  if (deviceId) headers['x-lattis-device-id'] = deviceId;
  const upload = async (): Promise<SyncNoteResult> => {
    const res = await syncFetch(`/api/notes/${safeId}`, {
      method: 'PUT',
      headers,
      body: JSON.stringify(await serializeNoteForCloud(note, keyPair, expectedVersion)),
    }, uid);
    if (res.status === 410) {
      const payload = await res.json().catch(() => ({}));
      const deletedAt = typeof payload.deletedAt === 'string' ? Date.parse(payload.deletedAt) : undefined;
      throw new SyncTombstonedError(
        typeof payload.error === 'string'
          ? payload.error
          : 'This note was permanently deleted on another device.',
        deletedAt !== undefined && Number.isFinite(deletedAt) ? deletedAt : undefined
      );
    }
    if (res.status === 409) {
      const payload = await res.json().catch(() => ({}));
      if (payload.note && typeof payload.note === 'object') {
        const serverNote = await parseCloudNote(payload.note as Record<string, unknown>, keyPair, uid);
        throw new SyncConflictError(
          typeof payload.error === 'string'
            ? payload.error
            : 'This note was updated on another device.',
          serverNote
        );
      }
      throw new Error(
        typeof payload.error === 'string'
          ? payload.error
          : 'A sync conflict occurred while saving this note.'
      );
    }
    if (res.status === 400 || res.status === 413) {
      const payload = await res.json().catch(() => ({}));
      throw new SyncRejectedError(
        typeof payload.error === 'string' ? payload.error : 'The cloud workspace rejected this note.',
        res.status
      );
    }
    if (!res.ok) throw new Error('Failed to sync note to PostgreSQL.');
    const payload = (await res.json().catch(() => null)) as {
      note?: { version?: unknown; updatedAt?: unknown };
    } | null;
    const version =
      typeof payload?.note?.version === 'number' && Number.isInteger(payload.note.version)
        ? payload.note.version
        : undefined;
    const updatedAt =
      typeof payload?.note?.updatedAt === 'string' ? Date.parse(payload.note.updatedAt) : undefined;
    return {
      ...(version !== undefined ? { version } : {}),
      ...(updatedAt !== undefined && Number.isFinite(updatedAt) ? { updatedAt } : {}),
    };
  };
  if (!note.security.sealed) return upload();
  if (!keyPair) throw new Error('The workspace key is unavailable.');
  return withCurrentWorkspaceKey(keyPair.keyId, upload);
}

export async function deleteNoteFromCloud(
  uid: string,
  noteId: string,
  deviceId?: string
): Promise<void> {
  const safeId = encodeURIComponent(noteId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 128));
  const headers: Record<string, string> = {};
  if (deviceId) headers['x-lattis-device-id'] = deviceId;
  const res = await syncFetch(`/api/notes/${safeId}`, { method: 'DELETE', headers }, uid);
  if (!res.ok) {
    throw new Error('Failed to delete note from PostgreSQL.');
  }
}

// Local fallback storage for OTP shares (works offline / when signed out)
const LOCAL_SHARES_KEY = 'lattis-local-otp-shares-v1';

export function loadLocalOtpShares(): OtpShareRecord[] {
  try {
    const raw = localStorage.getItem(LOCAL_SHARES_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function saveLocalOtpShare(record: OtpShareRecord): void {
  const existing = loadLocalOtpShares().filter((r) => r.shareId !== record.shareId);
  const next = [{ ...record, storageMode: 'local' as const }, ...existing].slice(0, 30);
  try {
    localStorage.setItem(LOCAL_SHARES_KEY, JSON.stringify(next));
  } catch {
    // ignore quota errors
  }
}

export function deleteLocalOtpShare(shareId: string): void {
  const next = loadLocalOtpShares().filter((r) => r.shareId !== shareId);
  try {
    localStorage.setItem(LOCAL_SHARES_KEY, JSON.stringify(next));
  } catch {
    // ignore
  }
}

export async function saveOtpShareToCloud(record: OtpShareRecord): Promise<OtpShareRecord> {
  const res = await authFetch('/api/shares', {
    method: 'POST',
    body: JSON.stringify(record),
  });
  if (!res.ok) {
    const payload = await res.json().catch(() => ({}));
    throw new Error(
      res.status < 500 && typeof payload.error === 'string'
        ? payload.error
        : 'Failed to store encrypted share in PostgreSQL.'
    );
  }
  return { ...record, storageMode: 'postgres' };
}

export async function fetchOtpShare(shareId: string): Promise<OtpShareRecord | null> {
  const localMatch = loadLocalOtpShares().find((s) => s.shareId === shareId);
  if (localMatch) return localMatch;

  const res = await fetch(`/api/shares/${encodeURIComponent(shareId)}`);
  if (res.status === 404) return null;
  const payload = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(
      typeof payload.error === 'string' ? payload.error : 'Failed to fetch encrypted share.'
    );
  }
  const data = payload.share;
  if (!data) return null;

  return {
    shareId: String(data.shareId),
    ownerId: String(data.ownerUid || ''),
    ownerName: String(data.ownerName || 'Cosmaxis User'),
    titleHint: String(data.titleHint || 'Encrypted Note'),
    otpHash: '',
    saltHex: String(data.saltHex || ''),
    ivBase64: '',
    encryptedPayload: '',
    expiresAtMs: Number(data.expiresAtMs || 0),
    createdAtMs: data.createdAt ? new Date(String(data.createdAt)).getTime() : Date.now(),
    storageMode: 'postgres',
  };
}

export async function unlockOtpShareFromCloud(
  shareId: string,
  otpHash: string
): Promise<OtpShareRecord> {
  const res = await fetch(`/api/shares/${encodeURIComponent(shareId)}/unlock`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ otpHash }),
  });
  const payload = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(
      typeof payload.error === 'string' ? payload.error : 'Failed to unlock encrypted share.'
    );
  }
  const data = payload.share;
  if (!data) {
    throw new Error('Encrypted share payload was empty.');
  }

  return {
    shareId: String(data.shareId),
    ownerId: String(data.ownerUid || ''),
    ownerName: String(data.ownerName || 'Cosmaxis User'),
    titleHint: String(data.titleHint || 'Encrypted Note'),
    otpHash: '',
    saltHex: String(data.saltHex || ''),
    ivBase64: String(data.ivBase64 || ''),
    encryptedPayload: String(data.encryptedPayload || ''),
    expiresAtMs: Number(data.expiresAtMs || 0),
    createdAtMs: data.createdAt ? new Date(String(data.createdAt)).getTime() : Date.now(),
    storageMode: 'postgres',
  };
}

export async function listUserOtpShares(_uid: string): Promise<OtpShareRecord[]> {
  const res = await authFetch('/api/shares', { method: 'GET' });
  if (!res.ok) {
    throw new Error('Failed to list shares.');
  }
  const payload = await res.json();
  const rows = Array.isArray(payload.shares) ? payload.shares : [];
  return rows.map((data: Record<string, unknown>) => ({
    shareId: String(data.shareId),
    ownerId: String(data.ownerUid || ''),
    ownerName: String(data.ownerName || 'Cosmaxis User'),
    titleHint: String(data.titleHint || 'Encrypted Note'),
    otpHash: String(data.otpHash || ''),
    saltHex: String(data.saltHex || ''),
    ivBase64: String(data.ivBase64 || ''),
    encryptedPayload: String(data.encryptedPayload || ''),
    expiresAtMs: Number(data.expiresAtMs || 0),
    createdAtMs: data.createdAt ? new Date(String(data.createdAt)).getTime() : Date.now(),
    storageMode: 'postgres' as const,
  }));
}

export async function revokeOtpShare(
  shareId: string,
  storageMode?: 'postgres' | 'firestore' | 'local'
): Promise<void> {
  deleteLocalOtpShare(shareId);
  if (storageMode === 'local') return;
  const res = await authFetch(`/api/shares/${encodeURIComponent(shareId)}`, { method: 'DELETE' });
  if (!res.ok) {
    throw new Error('Failed to revoke the share link. It is still active in the cloud.');
  }
}

// Backwards-compatible aliases
export const saveOtpShareToFirestore = saveOtpShareToCloud;
