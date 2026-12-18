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
import { Note, NoteCategory, OtpShareRecord } from '../types';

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
export async function authFetch(input: string, init: RequestInit = {}): Promise<Response> {
  await auth.authStateReady();
  const user = auth.currentUser;
  if (!user) {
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

export async function loadUserSyncedNotes(_uid: string): Promise<Note[]> {
  const res = await authFetch('/api/notes', { method: 'GET' });
  if (!res.ok) {
    throw new Error('Failed to load synced notes from PostgreSQL.');
  }
  const payload = await res.json();
  const rows = Array.isArray(payload.notes) ? payload.notes : [];
  const now = Date.now();

  return rows.map((data: Record<string, unknown>) => ({
    id: String(data.id || `note-${now}`),
    title: typeof data.title === 'string' ? data.title : '',
    content: typeof data.content === 'string' ? data.content : '',
    summary: typeof data.summary === 'string' ? data.summary : '',
    category: Object.values(NoteCategory).includes(data.category as NoteCategory)
      ? (data.category as NoteCategory)
      : NoteCategory.UNCATEGORIZED,
    tags: Array.isArray(data.tags) ? data.tags.map(String).slice(0, 12) : [],
    pinned: Boolean(data.pinned),
    aiStatus:
      data.aiStatus === 'raw' || data.aiStatus === 'pending_review' || data.aiStatus === 'organized'
        ? data.aiStatus
        : 'organized',
    sortRank: typeof data.sortRank === 'number' ? data.sortRank : undefined,
    createdAt: data.createdAt ? new Date(String(data.createdAt)).getTime() : now,
    updatedAt: data.updatedAt ? new Date(String(data.updatedAt)).getTime() : now,
    security: {
      sealed: Boolean(data.sealed),
      contentDigest: typeof data.contentDigest === 'string' ? data.contentDigest : undefined,
    },
  }));
}

export async function syncNoteToCloud(
  _uid: string,
  note: Note,
  deviceId?: string
): Promise<void> {
  const safeId = encodeURIComponent(note.id.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 128));
  const headers: Record<string, string> = {};
  if (deviceId) headers['x-lattis-device-id'] = deviceId;
  const res = await authFetch(`/api/notes/${safeId}`, {
    method: 'PUT',
    headers,
    body: JSON.stringify({
      title: note.title,
      content: note.content,
      summary: note.summary,
      category: note.category,
      tags: note.tags,
      pinned: note.pinned,
      aiStatus: note.aiStatus,
      sortRank: note.sortRank ?? null,
      sealed: note.security.sealed,
      contentDigest: note.security.contentDigest ?? null,
    }),
  });
  if (!res.ok) {
    throw new Error('Failed to sync note to PostgreSQL.');
  }
}

export async function deleteNoteFromCloud(
  _uid: string,
  noteId: string,
  deviceId?: string
): Promise<void> {
  const safeId = encodeURIComponent(noteId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 128));
  const headers: Record<string, string> = {};
  if (deviceId) headers['x-lattis-device-id'] = deviceId;
  const res = await authFetch(`/api/notes/${safeId}`, { method: 'DELETE', headers });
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
    throw new Error('Failed to store encrypted share in PostgreSQL.');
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
  await authFetch(`/api/shares/${encodeURIComponent(shareId)}`, { method: 'DELETE' });
}

// Backwards-compatible aliases
export const syncNoteToFirestore = syncNoteToCloud;
export const deleteNoteFromFirestore = deleteNoteFromCloud;
export const saveOtpShareToFirestore = saveOtpShareToCloud;
