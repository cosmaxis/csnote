import { Note, NoteCategory, NoteSecurityMeta, PqKeyPairMeta } from '../types';
import { computeCanonicalNoteDigest, sealNoteWithPqVault, unsealNoteWithPqVault } from './pqVault';

const ENVELOPE_PREFIX = 'lattis-pq-v1:';
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

function readEnvelope(data: Record<string, unknown>): NoteSecurityMeta | null {
  const { cipherPayload, ivBase64, kemCiphertext, kemKeyId, merkleBatchId, sealedAt } = data;
  if (
    typeof cipherPayload !== 'string' || cipherPayload.length < 24 ||
    cipherPayload.length % 4 !== 0 || !BASE64.test(cipherPayload) ||
    typeof ivBase64 !== 'string' || ivBase64.length !== 16 || !BASE64.test(ivBase64) ||
    typeof kemCiphertext !== 'string' ||
    !/^mlkem768\.(?:fips203\.[A-Za-z0-9+/]{1451}=|v1\.[a-f0-9]+\.[a-f0-9]+)$/i.test(kemCiphertext) ||
    typeof kemKeyId !== 'string' || !/^[\w-]{1,128}$/.test(kemKeyId)
  ) return null;

  return {
    sealed: true,
    cipherPayload,
    ivBase64,
    kemCiphertext,
    kemKeyId,
    merkleBatchId: typeof merkleBatchId === 'string' ? merkleBatchId : undefined,
    sealedAt: typeof sealedAt === 'number' ? sealedAt : undefined,
  };
}

export function decodeSealedNote(content: unknown): NoteSecurityMeta | null {
  if (typeof content !== 'string' || !content.startsWith(ENVELOPE_PREFIX)) return null;
  try {
    const envelope = JSON.parse(content.slice(ENVELOPE_PREFIX.length));
    return envelope && typeof envelope === 'object' ? readEnvelope(envelope) : null;
  } catch {
    return null;
  }
}

export function canonicalizeSealedContent(content: unknown): string | null {
  const envelope = decodeSealedNote(content);
  return envelope ? ENVELOPE_PREFIX + JSON.stringify(envelope) : null;
}

export function sealedRowForDownload<T extends {
  title: string;
  content: string;
  summary: string;
  contentDigest: string | null;
}>(row: T, contentAvailable: boolean) {
  const envelope = contentAvailable ? canonicalizeSealedContent(row.content) : null;
  const legacy = contentAvailable && !envelope && !row.content.startsWith(ENVELOPE_PREFIX) &&
    Boolean(row.title || row.content || row.summary);
  if (legacy) return { ...row, legacyUnencrypted: true, contentDigest: null };
  return {
    ...row,
    title: '',
    content: envelope ?? '',
    summary: '',
    category: NoteCategory.UNCATEGORIZED,
    tags: [],
    contentDigest: null,
  };
}

export async function serializeNoteForCloud(note: Note, keyPair: PqKeyPairMeta | null) {
  const { sealed, locked } = note.security;
  let security = note.security;
  let content = note.content;
  if (sealed) {
    if (!locked && (!readEnvelope({ ...security }) ||
      (keyPair && security.kemKeyId !== keyPair.keyId) ||
      security.contentDigest !== await computeCanonicalNoteDigest(note))) {
      if (!keyPair) throw new Error('The workspace key is unavailable.');
      security = await sealNoteWithPqVault(note, keyPair);
    }
    const envelope = readEnvelope({ ...security });
    if (!envelope) throw new Error('Note does not have a valid sealed envelope.');
    content = ENVELOPE_PREFIX + JSON.stringify(envelope);
  }

  return {
    title: sealed ? '' : note.title,
    content,
    summary: sealed ? '' : note.summary,
    category: sealed ? NoteCategory.UNCATEGORIZED : note.category,
    tags: sealed ? [] : note.tags,
    pinned: note.pinned,
    aiStatus: note.aiStatus,
    sortRank: note.sortRank ?? null,
    deletedAt: note.deletedAt ?? null,
    sealed,
    contentDigest: sealed ? null : security.contentDigest ?? null,
  };
}

export async function parseCloudNote(
  data: Record<string, unknown>, keyPair: PqKeyPairMeta | null
): Promise<Note> {
  const now = Date.now();
  const sealed = Boolean(data.sealed);
  const envelope = sealed ? decodeSealedNote(data.content) : null;
  const legacy = sealed && !envelope && data.legacyUnencrypted === true;
  const readable = !sealed || legacy;
  const deletedAt = typeof data.deletedAt === 'string' ? Date.parse(data.deletedAt) : data.deletedAt;
  const note: Note = {
    id: String(data.id || `note-${now}`),
    title: !readable ? 'Locked note' : typeof data.title === 'string' ? data.title : '',
    content: readable && typeof data.content === 'string' ? data.content : '',
    summary: readable && typeof data.summary === 'string' ? data.summary : '',
    category: readable && Object.values(NoteCategory).includes(data.category as NoteCategory)
      ? data.category as NoteCategory
      : NoteCategory.UNCATEGORIZED,
    tags: readable && Array.isArray(data.tags) ? data.tags.map(String).slice(0, 12) : [],
    pinned: Boolean(data.pinned),
    aiStatus:
      data.aiStatus === 'raw' || data.aiStatus === 'pending_review' || data.aiStatus === 'organized'
        ? data.aiStatus
        : 'organized',
    sortRank: typeof data.sortRank === 'number' ? data.sortRank : undefined,
    createdAt: data.createdAt ? new Date(String(data.createdAt)).getTime() : now,
    updatedAt: data.updatedAt ? new Date(String(data.updatedAt)).getTime() : now,
    ...(data.deletedAt !== undefined && {
      deletedAt: typeof deletedAt === 'number' && Number.isFinite(deletedAt) ? deletedAt : undefined,
    }),
    security: {
      ...envelope,
      sealed,
      locked: !readable || undefined,
      contentDigest: !sealed && typeof data.contentDigest === 'string' ? data.contentDigest : undefined,
    },
  };
  if (envelope && keyPair) {
    try {
      const clear = await unsealNoteWithPqVault(envelope, keyPair);
      const decrypted = {
        ...note,
        title: clear.title,
        content: clear.content,
        summary: clear.summary,
        tags: clear.tags,
        category: Object.values(NoteCategory).includes(clear.category as NoteCategory)
          ? clear.category as NoteCategory
          : NoteCategory.UNCATEGORIZED,
      };
      return {
        ...decrypted,
        security: { ...note.security, locked: undefined, contentDigest: await computeCanonicalNoteDigest(decrypted) },
      };
    } catch {
      // A different device's key cannot decrypt this note.
    }
  }
  return note;
}

/**
 * Follows `nextCursor` until the server reports the last page, so a workspace larger than
 * one page is downloaded completely instead of being cut off at the newest notes.
 */
export async function downloadAllNotePages<T, U>(
  fetchPage: (cursor: string | null) => Promise<{ notes: T[]; expiredTrash: U[]; nextCursor: string | null }>,
  maxPages = 500
): Promise<{ notes: T[]; expiredTrash: U[] }> {
  const notes: T[] = [];
  let expiredTrash: U[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < maxPages; page++) {
    const result = await fetchPage(cursor);
    notes.push(...result.notes);
    if (page === 0) expiredTrash = result.expiredTrash;
    cursor = result.nextCursor;
    if (!cursor) return { notes, expiredTrash };
  }
  throw new Error('The cloud workspace is too large to download in one pass.');
}

export function createReconnectNoteDownload<T extends { id: string }, U extends { id: string }>() {
  const pendingDeletes = new Set<Set<string>>();
  return {
    recordDeletion(id: string) {
      for (const deleted of pendingDeletes) deleted.add(id);
    },
    async load(
      download: () => Promise<{ notes: T[]; expiredTrash: U[] }>,
      apply: (snapshot: { notes: T[]; expiredTrash: U[] }) => void,
    ) {
      const deleted = new Set<string>();
      pendingDeletes.add(deleted);
      try {
        const { notes, expiredTrash } = await download();
        apply({
          notes: notes.filter((note) => !deleted.has(note.id)),
          expiredTrash: expiredTrash.filter((note) => !deleted.has(note.id)),
        });
      } finally {
        pendingDeletes.delete(deleted);
      }
    },
  };
}

export function removeExpiredCloudNotes(
  notes: Note[], expiredTrash: { id: string; updatedAt: number }[]
): Note[] {
  const expiredAt = new Map(expiredTrash.map(({ id, updatedAt }) => [id, updatedAt]));
  return notes.filter((note) => note.updatedAt > (expiredAt.get(note.id) ?? -Infinity));
}

export function mergeRemoteNoteIdempotent(currentNotes: Note[], remoteNote: Note, pendingUpdatedAt?: number): Note[] {
  const idx = currentNotes.findIndex((n) => n.id === remoteNote.id);
  if (idx === -1) return [remoteNote, ...currentNotes];
  const local = currentNotes[idx];
  const hasPendingUpload = local.updatedAt === pendingUpdatedAt && local.security.sealed && !local.security.locked;
  if (local.updatedAt > remoteNote.updatedAt ||
    (hasPendingUpload && local.updatedAt === remoteNote.updatedAt)) return currentNotes;
  const keepLocalContent = !hasPendingUpload && remoteNote.security.locked && !local.security.locked &&
    local.security.sealed &&
    (!remoteNote.security.cipherPayload ||
      (local.security.cipherPayload === remoteNote.security.cipherPayload &&
        local.security.ivBase64 === remoteNote.security.ivBase64 &&
        local.security.kemCiphertext === remoteNote.security.kemCiphertext));
  const next = [...currentNotes];
  next[idx] = keepLocalContent ? {
    ...local,
    ...remoteNote,
    title: local.title,
    content: local.content,
    summary: local.summary,
    category: local.category,
    tags: local.tags,
    security: local.security,
  } : { ...local, ...remoteNote };
  return next;
}
