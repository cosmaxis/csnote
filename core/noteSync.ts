import { Note, NoteCategory, NoteSecurityMeta, PqKeyPairMeta } from '../types';
import { MAX_NOTE_TITLE_CHARS } from './noteLimits';
import { computeCanonicalNoteDigest, sealNoteWithPqVault, unsealNoteWithPqVault } from './pqVault';

const ENVELOPE_PREFIX = 'lattis-pq-v1:';
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
const CONFLICT_COPY_SUFFIX = ' (Conflict Copy)';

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

export async function serializeNoteForCloud(
  note: Note,
  keyPair: PqKeyPairMeta | null,
  expectedVersion?: number | null
) {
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

  const resolvedExpectedVersion =
    expectedVersion !== undefined ? expectedVersion : note.syncVersion;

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
    ...(resolvedExpectedVersion !== undefined ? { expectedVersion: resolvedExpectedVersion } : {}),
  };
}

export async function parseCloudNote(
  data: Record<string, unknown>,
  keyPair: PqKeyPairMeta | null,
  accountUid?: string
): Promise<Note> {
  const now = Date.now();
  const sealed = Boolean(data.sealed);
  const envelope = sealed ? decodeSealedNote(data.content) : null;
  const legacy = sealed && !envelope && data.legacyUnencrypted === true;
  const readable = !sealed || legacy;
  const deletedAt = typeof data.deletedAt === 'string' ? Date.parse(data.deletedAt) : data.deletedAt;
  const syncVersion =
    typeof data.version === 'number' && Number.isInteger(data.version) && data.version >= 1
      ? data.version
      : undefined;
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
    ...(syncVersion !== undefined
      ? { syncVersion, ...(accountUid ? { syncAccountUid: accountUid } : {}) }
      : {}),
    ...(data.contentUnavailable === true ? { syncContentIncomplete: true } : {}),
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
export async function downloadAllNotePages<T, U, V = { id: string; deletedAt: unknown }>(
  fetchPage: (cursor: string | null) => Promise<{
    notes: T[];
    expiredTrash: U[];
    tombstones?: V[];
    nextCursor: string | null;
  }>,
  maxPages = 500
): Promise<{ notes: T[]; expiredTrash: U[]; tombstones?: V[] }> {
  const notes: T[] = [];
  let expiredTrash: U[] = [];
  let tombstones: V[] | undefined;
  let cursor: string | null = null;
  for (let page = 0; page < maxPages; page++) {
    const result = await fetchPage(cursor);
    notes.push(...result.notes);
    if (page === 0) {
      expiredTrash = result.expiredTrash;
      if (result.tombstones !== undefined) tombstones = result.tombstones;
    }
    cursor = result.nextCursor;
    if (!cursor) {
      return {
        notes,
        expiredTrash,
        ...(tombstones !== undefined ? { tombstones } : {}),
      };
    }
  }
  throw new Error('The cloud workspace is too large to download in one pass.');
}

export function createReconnectNoteDownload<
  T extends { id: string },
  U extends { id: string },
  V extends { id: string } = { id: string; deletedAt: number },
>() {
  const pendingDeletes = new Set<Set<string>>();
  return {
    recordDeletion(id: string) {
      for (const deleted of pendingDeletes) deleted.add(id);
    },
    async track<R>(run: (wasDeleted: (id: string) => boolean) => Promise<R>): Promise<R> {
      const deleted = new Set<string>();
      pendingDeletes.add(deleted);
      try {
        return await run((id) => deleted.has(id));
      } finally {
        pendingDeletes.delete(deleted);
      }
    },
    async load(
      download: () => Promise<{ notes: T[]; expiredTrash: U[]; tombstones?: V[] }>,
      apply: (snapshot: { notes: T[]; expiredTrash: U[]; tombstones?: V[] }) => void,
    ) {
      const deleted = new Set<string>();
      pendingDeletes.add(deleted);
      try {
        const { notes, expiredTrash, tombstones } = await download();
        apply({
          notes: notes.filter((note) => !deleted.has(note.id)),
          expiredTrash: expiredTrash.filter((note) => !deleted.has(note.id)),
          ...(tombstones !== undefined
            ? { tombstones: tombstones.filter((entry) => !deleted.has(entry.id)) }
            : {}),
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

/**
 * Removes any local note whose ID has an active server-side tombstone.
 * Active tombstones are authoritative regardless of client clock skew because the server
 * rejects writes to tombstoned IDs with 410 Gone until the 90-day retention window expires.
 */
export function removeTombstonedNotes(
  notes: Note[],
  tombstones: ReadonlyArray<{ id: string; deletedAt: number }>
): Note[] {
  if (tombstones.length === 0) return notes;
  const tombstonedIds = new Set(tombstones.map((entry) => entry.id));
  const filtered = notes.filter((note) => !tombstonedIds.has(note.id));
  return filtered.length === notes.length ? notes : filtered;
}

function stringArraysEqual(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/**
 * Builds a local conflict copy preserving edits that collided with a newer server version.
 * Returns null if the local note is locked (unreadable) or matches the server version.
 * For sealed notes, stale ciphertext metadata is stripped so the conflict copy is freshly
 * sealed with the workspace PQ key before upload — never leaking plaintext.
 */
export function buildConflictCopyNote(
  localNote: Note,
  serverNote: Note,
  now = Date.now(),
  randomSuffix = Math.random().toString(36).slice(2, 8)
): Note | null {
  if (localNote.security.locked) return null;

  const sameContent =
    localNote.title === serverNote.title &&
    localNote.content === serverNote.content &&
    localNote.summary === serverNote.summary &&
    localNote.category === serverNote.category &&
    stringArraysEqual(localNote.tags, serverNote.tags) &&
    localNote.pinned === serverNote.pinned &&
    (localNote.deletedAt ?? null) === (serverNote.deletedAt ?? null) &&
    localNote.security.sealed === serverNote.security.sealed;

  if (sameContent) return null;

  const rawTitle = (localNote.title || 'Untitled Note').trim() || 'Untitled Note';
  const baseTitle = rawTitle.endsWith(CONFLICT_COPY_SUFFIX)
    ? rawTitle.slice(0, -CONFLICT_COPY_SUFFIX.length).trim() || 'Untitled Note'
    : rawTitle;
  const maxBaseLen = Math.max(1, MAX_NOTE_TITLE_CHARS - CONFLICT_COPY_SUFFIX.length);
  const title = `${baseTitle.slice(0, maxBaseLen)}${CONFLICT_COPY_SUFFIX}`;

  return {
    ...localNote,
    id: `note-conflict-${now}-${randomSuffix}`,
    title,
    createdAt: now,
    updatedAt: now,
    deletedAt: undefined,
    syncVersion: undefined,
    syncAccountUid: undefined,
    syncContentIncomplete: undefined,
    security: localNote.security.sealed ? { sealed: true } : { sealed: false },
  };
}

export interface MergeRemoteNoteOptions {
  /**
   * True when this tab holds an unpushed local edit for this note.
   * Preserves the local draft so the queued PUT checks `expectedVersion` against the server
   * and forks a conflict copy on 409 instead of silently losing local edits.
   */
  hasPendingLocalEdit?: boolean;
}

export function mergeRemoteNoteIdempotent(
  currentNotes: Note[],
  remoteNote: Note,
  pendingUpdatedAt?: number,
  options?: MergeRemoteNoteOptions
): Note[] {
  const idx = currentNotes.findIndex((n) => n.id === remoteNote.id);
  if (idx === -1) return [remoteNote, ...currentNotes];
  const local = currentNotes[idx];
  const hasPendingUpload = local.updatedAt === pendingUpdatedAt && local.security.sealed && !local.security.locked;
  if (options?.hasPendingLocalEdit) return currentNotes;

  const hasVersions =
    typeof local.syncVersion === 'number' &&
    Number.isInteger(local.syncVersion) &&
    typeof remoteNote.syncVersion === 'number' &&
    Number.isInteger(remoteNote.syncVersion);
  const sameAccountLineage =
    !local.syncAccountUid ||
    !remoteNote.syncAccountUid ||
    local.syncAccountUid === remoteNote.syncAccountUid;

  if (hasVersions && sameAccountLineage) {
    if (remoteNote.syncVersion! < local.syncVersion!) return currentNotes;
    if (remoteNote.syncVersion! === local.syncVersion!) {
      // Allow equal-version downloads to recover a locked sealed placeholder or truncated offloaded body.
      const recoversLockedContent = Boolean(local.security.locked && !remoteNote.security.locked);
      const recoversIncompleteBody = Boolean(local.syncContentIncomplete && !remoteNote.syncContentIncomplete);
      if (!recoversLockedContent && !recoversIncompleteBody) return currentNotes;
    }
    // remoteNote.syncVersion! > local.syncVersion!: server version wins regardless of clock skew.
  } else if (
    local.updatedAt > remoteNote.updatedAt ||
    (hasPendingUpload && local.updatedAt === remoteNote.updatedAt)
  ) {
    return currentNotes;
  }

  const keepLocalSealedContent = !hasPendingUpload && remoteNote.security.locked && !local.security.locked &&
    local.security.sealed &&
    (!remoteNote.security.cipherPayload ||
      (local.security.cipherPayload === remoteNote.security.cipherPayload &&
        local.security.ivBase64 === remoteNote.security.ivBase64 &&
        local.security.kemCiphertext === remoteNote.security.kemCiphertext));
  const keepLocalPlaintextBody = Boolean(
    remoteNote.syncContentIncomplete && !local.syncContentIncomplete && !local.security.locked
  );
  const keepLocalContent = keepLocalSealedContent || keepLocalPlaintextBody;
  const remoteBodyUnavailable =
    (keepLocalSealedContent && !remoteNote.security.cipherPayload) || keepLocalPlaintextBody;
  const next = [...currentNotes];
  const mergedNote: Note = keepLocalContent ? {
    ...local,
    ...remoteNote,
    title: local.title,
    content: local.content,
    summary: local.summary,
    category: local.category,
    tags: local.tags,
    security: local.security,
    ...(remoteBodyUnavailable
      ? { syncVersion: local.syncVersion, syncAccountUid: local.syncAccountUid }
      : {}),
  } : { ...local, ...remoteNote };
  if (keepLocalContent) {
    if (local.syncContentIncomplete) mergedNote.syncContentIncomplete = true;
    else delete mergedNote.syncContentIncomplete;
  } else if (!remoteNote.syncContentIncomplete) {
    delete mergedNote.syncContentIncomplete;
  }
  next[idx] = mergedNote;
  return next;
}
