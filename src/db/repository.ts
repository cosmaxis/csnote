import crypto from 'crypto';
import { and, desc, eq, gt, isNull, lt, lte, ne, or, sql } from 'drizzle-orm';
import { MAX_NOTE_CONTENT_CHARS, validateNoteLimits } from '../../core/noteLimits.ts';
import { sealedRowForDownload } from '../../core/noteSync.ts';
import { TOMBSTONE_RETENTION_MS, TRASH_RETENTION_MS } from '../../core/trashRetention.ts';
import { db } from './index.ts';
import { blobObjects, notes, noteTombstones, otpShares, starknetBatches, users } from './schema.ts';
import {
  deleteObjectFromR2,
  getObjectFromR2,
  putObjectToR2,
  sanitizeBlobKey,
} from '../lib/objectStorage.ts';

// Notes larger than 16 KB automatically offload full body to the R2/S3 blob tier,
// keeping hot PostgreSQL rows compact and fast for 1M+ user index scans.
const INLINE_CONTENT_THRESHOLD_BYTES = 16 * 1024;

export { MAX_NOTE_CONTENT_CHARS };
export const MAX_ACTIVE_OTP_SHARES = 50;
export const MAX_OTP_SHARE_PAYLOAD_CHARS = 1_000_000;

export class NoteLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NoteLimitError';
  }
}

export class NoteTombstonedError extends Error {
  constructor(
    readonly noteId: string,
    readonly deletedAt: Date
  ) {
    super('This note was permanently deleted on another device.');
    this.name = 'NoteTombstonedError';
  }
}

export class NoteVersionConflictError extends Error {
  constructor(readonly currentNote: Record<string, unknown>) {
    super('This note was updated on another device.');
    this.name = 'NoteVersionConflictError';
  }
}

function noteBlobKey(uid: string, safeNoteId: string): string {
  return sanitizeBlobKey(`users/${uid}/notes/${safeNoteId}.txt`);
}

type DbTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

const noteWriteQueues = new Map<string, Promise<void>>();

/**
 * Runs writes to one note one at a time. A note row and its blob (row or object) change in
 * several steps; interleaving two writers could remove a blob that the surviving row still needs.
 */
async function withNoteWriteLock<T>(key: string, action: () => Promise<T>): Promise<T> {
  const previous = noteWriteQueues.get(key) ?? Promise.resolve();
  const result = previous.then(action);
  const settled = result.then(() => undefined, () => undefined);
  noteWriteQueues.set(key, settled);
  try {
    return await result;
  } finally {
    if (noteWriteQueues.get(key) === settled) noteWriteQueues.delete(key);
  }
}

/** Database-level counterpart of withNoteWriteLock, held until the transaction ends. */
async function lockNoteRows(tx: DbTransaction, userId: number, safeNoteId: string): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock(${userId}::int, hashtext(${safeNoteId}))`);
}

/** Removes a blob row and reports whether its body also lives in object storage. */
async function removeBlobRow(tx: DbTransaction, uid: string, blobKey: string): Promise<boolean> {
  const removed = await tx
    .delete(blobObjects)
    .where(and(eq(blobObjects.blobKey, blobKey), eq(blobObjects.ownerUid, uid)))
    .returning({ storageBackend: blobObjects.storageBackend });
  return removed.some((row) => row.storageBackend === 'r2_s3_object');
}

function computeShardBucket(uid: string): number {
  const hash = crypto.createHash('sha256').update(uid).digest();
  return hash.readUInt16BE(0) % 1024;
}

export async function upsertUserRecord(params: {
  uid: string;
  email: string;
  displayName?: string;
  photoUrl?: string | null;
  pqPublicKeyFingerprint?: string;
}) {
  try {
    const safeEmail = params.email.slice(0, 254);
    const safeName = (params.displayName || safeEmail.split('@')[0] || 'Cosmaxis User').slice(0, 120);
    const safePhoto = params.photoUrl ? params.photoUrl.slice(0, 512) : null;
    const safeFp = (params.pqPublicKeyFingerprint || 'pending-pq-key').slice(0, 128);
    const shardBucket = computeShardBucket(params.uid);
    const now = new Date();

    const [row] = await db
      .insert(users)
      .values({
        uid: params.uid,
        email: safeEmail,
        displayName: safeName,
        photoUrl: safePhoto,
        pqPublicKeyFingerprint: safeFp,
        shardBucket,
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: users.uid,
        // Note routes call this with only uid and email; they must not reset the stored profile.
        set: {
          email: safeEmail,
          ...(params.displayName !== undefined ? { displayName: safeName } : {}),
          ...(params.photoUrl !== undefined ? { photoUrl: safePhoto } : {}),
          ...(params.pqPublicKeyFingerprint !== undefined ? { pqPublicKeyFingerprint: safeFp } : {}),
          updatedAt: now,
        },
      })
      .returning();

    return row;
  } catch (error) {
    console.error('PostgreSQL user upsert failed:', error);
    throw new Error('Database operation failed. Please try again later.', { cause: error });
  }
}

export interface PersistedNoteInput {
  id: string;
  title: string;
  content: string;
  summary: string;
  category: string;
  tags: string[];
  pinned: boolean;
  aiStatus: string;
  sortRank?: number | null;
  sealed: boolean;
  contentDigest?: string | null;
  deletedAt?: Date | null;
  expectedVersion?: number | null;
}

export interface NotePageCursor {
  /** `updated_at` at full microsecond precision, exactly as stored. */
  updatedAt: string;
  id: string;
}

const CURSOR_TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{6}$/;
const CURSOR_NOTE_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

export function encodeNoteCursor(cursor: NotePageCursor): string {
  return Buffer.from(JSON.stringify([cursor.updatedAt, cursor.id]), 'utf8').toString('base64url');
}

export function decodeNoteCursor(raw: string): NotePageCursor | null {
  if (raw.length > 512) return null;
  try {
    const parsed: unknown = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
    if (!Array.isArray(parsed) || parsed.length !== 2) return null;
    const [updatedAt, id] = parsed;
    if (
      typeof updatedAt !== 'string' || !CURSOR_TIMESTAMP_RE.test(updatedAt) ||
      typeof id !== 'string' || !CURSOR_NOTE_ID_RE.test(id)
    ) return null;
    return { updatedAt, id };
  } catch {
    return null;
  }
}

async function hydrateNoteRowForDownload<
  T extends {
    title: string;
    content: string;
    summary: string;
    sealed: boolean;
    contentDigest: string | null;
    blobKey: string | null;
    blobTier: string;
    deletedAt: Date | null;
    trashStateKnown: boolean;
  },
>(uid: string, row: T) {
  let resolvedRow = row;
  let contentAvailable = false;

  if (row.blobTier === 'postgres_inline') {
    contentAvailable = true;
  } else if (row.blobKey) {
    try {
      if (row.blobTier === 'r2_s3_object') {
        const r2Body = await getObjectFromR2(row.blobKey);
        if (r2Body !== null) {
          resolvedRow = { ...row, content: r2Body };
          contentAvailable = true;
        }
      }
      if (!contentAvailable) {
        const [blobRow] = await db
          .select({ payload: blobObjects.payload })
          .from(blobObjects)
          .where(and(eq(blobObjects.blobKey, row.blobKey), eq(blobObjects.ownerUid, uid)))
          .limit(1);
        if (blobRow?.payload) {
          resolvedRow = { ...row, content: blobRow.payload };
          contentAvailable = true;
        }
      }
    } catch (blobErr) {
      console.error('Blob hydration fallback warning:', blobErr);
    }
  }

  const visible = resolvedRow.sealed ? sealedRowForDownload(resolvedRow, contentAvailable) : resolvedRow;
  return {
    ...noteSyncPayload(visible),
    ...(!contentAvailable ? { contentUnavailable: true } : {}),
  };
}

export async function listNotesForUid(
  uid: string,
  options: { limit?: number; cursor?: NotePageCursor | null } = {}
) {
  try {
    const limit = Math.min(200, Math.max(1, options.limit ?? 100));
    const cursor = options.cursor ?? null;
    const nowMs = Date.now();
    const cutoff = new Date(nowMs - TRASH_RETENTION_MS);
    const tombstoneCutoff = new Date(nowMs - TOMBSTONE_RETENTION_MS);
    const visibleNotesQuery = db
      .select({
        id: notes.id,
        title: notes.title,
        content: notes.content,
        summary: notes.summary,
        category: notes.category,
        tags: notes.tags,
        pinned: notes.pinned,
        aiStatus: notes.aiStatus,
        sortRank: notes.sortRank,
        sealed: notes.sealed,
        contentDigest: notes.contentDigest,
        blobKey: notes.blobKey,
        blobTier: notes.blobTier,
        createdAt: notes.createdAt,
        updatedAt: notes.updatedAt,
        deletedAt: notes.deletedAt,
        trashStateKnown: notes.trashStateKnown,
        version: notes.version,
        cursorUpdatedAt: sql<string>`to_char(${notes.updatedAt}, 'YYYY-MM-DD HH24:MI:SS.US')`,
      })
      .from(notes)
      .innerJoin(users, eq(notes.userId, users.id))
      .where(
        and(
          eq(users.uid, uid),
          or(isNull(notes.deletedAt), gt(notes.deletedAt, cutoff)),
          cursor
            ? sql`(${notes.updatedAt}, ${notes.id}) < (${cursor.updatedAt}::timestamp, ${cursor.id})`
            : undefined
        )
      )
      .orderBy(desc(notes.updatedAt), desc(notes.id))
      .limit(limit + 1);
    // The expired-trash and active-tombstone lists are not paged; they accompany the first page only.
    const expiredTrashQuery = cursor
      ? Promise.resolve([])
      : db
          .select({ id: notes.id, deletedAt: notes.deletedAt, updatedAt: notes.updatedAt })
          .from(notes)
          .innerJoin(users, eq(notes.userId, users.id))
          .where(and(eq(users.uid, uid), lte(notes.deletedAt, cutoff)));
    const tombstonesQuery = cursor
      ? Promise.resolve([])
      : db
          .select({ id: noteTombstones.noteId, deletedAt: noteTombstones.deletedAt })
          .from(noteTombstones)
          .innerJoin(users, eq(noteTombstones.userId, users.id))
          .where(and(eq(users.uid, uid), gt(noteTombstones.deletedAt, tombstoneCutoff)));
    const [fetchedRows, expiredTrash, tombstones] = await Promise.all([
      visibleNotesQuery,
      expiredTrashQuery,
      tombstonesQuery,
    ]);
    const pageRows = fetchedRows.slice(0, limit);
    const lastRow = pageRows[pageRows.length - 1];
    const nextCursor =
      fetchedRows.length > limit && lastRow
        ? encodeNoteCursor({ updatedAt: lastRow.cursorUpdatedAt, id: lastRow.id })
        : null;
    const rows = pageRows.map(({ cursorUpdatedAt: _cursor, ...row }) => row);

    const downloaded = await Promise.all(rows.map((row) => hydrateNoteRowForDownload(uid, row)));
    return { notes: downloaded, expiredTrash, tombstones, nextCursor };
  } catch (error) {
    console.error('PostgreSQL listNotesForUid failed:', error);
    throw new Error('Failed to load synced notes. Please try again later.', { cause: error });
  }
}

// Full single-note read used by cross-replica realtime fan-out: the receiving replica
// rehydrates the row from the shared database instead of trusting the bus payload.
export async function getNoteForUid(uid: string, noteId: string) {
  try {
    const safeId = noteId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 128);
    const [row] = await db
      .select()
      .from(notes)
      .innerJoin(users, eq(notes.userId, users.id))
      .where(and(eq(users.uid, uid), eq(notes.id, safeId)))
      .limit(1);
    if (!row) return null;
    return await hydrateNoteRowForDownload(uid, row.notes);
  } catch (error) {
    console.error('PostgreSQL getNoteForUid failed:', error);
    throw new Error('Failed to load synced note. Please try again later.', { cause: error });
  }
}

export async function upsertNoteForUid(
  uid: string,
  email: string,
  note: PersistedNoteInput
) {
  try {
    const title = note.sealed ? '' : String(note.title || '');
    const fullContent = note.sealed ? note.content : String(note.content || '');
    const summary = note.sealed ? '' : String(note.summary || '');
    const category = note.sealed ? 'Uncategorized' : String(note.category || 'Uncategorized');
    const tags = !note.sealed && Array.isArray(note.tags) ? note.tags.map(String) : [];

    const limitError = validateNoteLimits({
      title,
      content: fullContent,
      summary,
      category,
      tags,
      sealed: note.sealed,
    });
    if (limitError) {
      throw new NoteLimitError(limitError);
    }

    const userRow = await upsertUserRecord({ uid, email });
    const safeId = note.id.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 128);
    const byteLength = Buffer.byteLength(fullContent, 'utf8');

    return await withNoteWriteLock(`${userRow.id}:${safeId}`, async () => {
      // Timestamps come from the application clock: the columns have no time zone, so the database
      // default (now() in the session time zone) would shift rows on any server not running in UTC.
      const now = new Date();
      const tombstoneCutoff = new Date(now.getTime() - TOMBSTONE_RETENTION_MS);

      // Check tombstone and expectedVersion before writing to object storage so a rejected
      // stale upload never overwrites the surviving note's R2 blob.
      const [preTombstone] = await db
        .select({ deletedAt: noteTombstones.deletedAt })
        .from(noteTombstones)
        .where(and(eq(noteTombstones.userId, userRow.id), eq(noteTombstones.noteId, safeId)))
        .limit(1);
      if (preTombstone && preTombstone.deletedAt.getTime() > tombstoneCutoff.getTime()) {
        throw new NoteTombstonedError(safeId, preTombstone.deletedAt);
      }

      if (note.expectedVersion !== undefined) {
        const [existingPre] = await db
          .select()
          .from(notes)
          .where(and(eq(notes.userId, userRow.id), eq(notes.id, safeId)))
          .limit(1);
        if (
          existingPre &&
          (note.expectedVersion === null || note.expectedVersion !== existingPre.version)
        ) {
          const currentNote = await hydrateNoteRowForDownload(uid, existingPre);
          throw new NoteVersionConflictError(currentNote);
        }
      }

      let inlineContent = fullContent;
      let blobKey: string | null = null;
      let blobTier = 'postgres_inline';
      let upload: Awaited<ReturnType<typeof putObjectToR2>> | null = null;

      if (byteLength > INLINE_CONTENT_THRESHOLD_BYTES) {
        const targetKey = `users/${uid}/notes/${safeId}.txt`;
        upload = await putObjectToR2(targetKey, fullContent, 'text/plain; charset=utf-8');
        blobKey = upload.blobKey;
        blobTier = upload.storedInR2 ? 'r2_s3_object' : 'pg_blob_store';
        // Keep a compact searchable preview in the hot PostgreSQL row
        inlineContent = note.sealed ? '' : fullContent.slice(0, 1200);
      }

      const txResult = await db.transaction(async (tx) => {
        await lockNoteRows(tx, userRow.id, safeId);

        const [tombstone] = await tx
          .select({ deletedAt: noteTombstones.deletedAt })
          .from(noteTombstones)
          .where(and(eq(noteTombstones.userId, userRow.id), eq(noteTombstones.noteId, safeId)))
          .limit(1);
        if (tombstone) {
          if (tombstone.deletedAt.getTime() > tombstoneCutoff.getTime()) {
            return { tombstonedAt: tombstone.deletedAt as Date };
          }
          await tx
            .delete(noteTombstones)
            .where(and(eq(noteTombstones.userId, userRow.id), eq(noteTombstones.noteId, safeId)));
        }

        const [existing] = await tx
          .select()
          .from(notes)
          .where(and(eq(notes.userId, userRow.id), eq(notes.id, safeId)))
          .limit(1);

        if (
          existing &&
          note.expectedVersion !== undefined &&
          (note.expectedVersion === null || note.expectedVersion !== existing.version)
        ) {
          return { conflictRow: existing };
        }

        const nextVersion = existing ? existing.version + 1 : 1;

        if (upload) {
          await tx
            .insert(blobObjects)
            .values({
              blobKey: upload.blobKey,
              ownerUid: uid,
              contentType: 'text/plain; charset=utf-8',
              byteLength: upload.byteLength,
              sha256: upload.sha256,
              storageBackend: blobTier,
              payload: upload.storedInR2 ? '' : fullContent,
              createdAt: now,
              updatedAt: now,
            })
            .onConflictDoUpdate({
              target: blobObjects.blobKey,
              set: {
                byteLength: upload.byteLength,
                sha256: upload.sha256,
                storageBackend: blobTier,
                payload: upload.storedInR2 ? '' : fullContent,
                updatedAt: now,
              },
            });
        }

        const [saved] = await tx
          .insert(notes)
          .values({
            id: safeId,
            userId: userRow.id,
            title,
            content: inlineContent,
            summary,
            category,
            tags,
            pinned: Boolean(note.pinned),
            aiStatus: String(note.aiStatus || 'organized').slice(0, 32),
            sortRank: typeof note.sortRank === 'number' ? Math.round(note.sortRank) : null,
            sealed: Boolean(note.sealed),
            contentDigest: note.contentDigest ? String(note.contentDigest).slice(0, 128) : null,
            blobKey,
            blobTier,
            createdAt: now,
            updatedAt: now,
            deletedAt: note.deletedAt,
            trashStateKnown: note.deletedAt !== undefined,
            version: nextVersion,
          })
          .onConflictDoUpdate({
            target: [notes.userId, notes.id],
            set: {
              title,
              content: inlineContent,
              summary,
              category,
              tags,
              pinned: Boolean(note.pinned),
              aiStatus: String(note.aiStatus || 'organized').slice(0, 32),
              sortRank: typeof note.sortRank === 'number' ? Math.round(note.sortRank) : null,
              sealed: Boolean(note.sealed),
              contentDigest: note.contentDigest ? String(note.contentDigest).slice(0, 128) : null,
              blobKey,
              blobTier,
              updatedAt: now,
              deletedAt: note.deletedAt,
              trashStateKnown: note.deletedAt === undefined ? undefined : true,
              version: nextVersion,
            },
          })
          .returning();

        // A note that shrank back inline must not leave its previous full body behind in the blob tier.
        const staleObject = upload ? false : await removeBlobRow(tx, uid, noteBlobKey(uid, safeId));
        return { saved, staleObject };
      });

      if ('tombstonedAt' in txResult && txResult.tombstonedAt) {
        throw new NoteTombstonedError(safeId, txResult.tombstonedAt);
      }
      if ('conflictRow' in txResult && txResult.conflictRow) {
        const currentNote = await hydrateNoteRowForDownload(uid, txResult.conflictRow);
        throw new NoteVersionConflictError(currentNote);
      }

      if (txResult.staleObject) await deleteObjectFromR2(noteBlobKey(uid, safeId));

      return noteSyncPayload({
        ...txResult.saved,
        content: fullContent,
      });
    });
  } catch (error) {
    if (
      error instanceof NoteLimitError ||
      error instanceof NoteTombstonedError ||
      error instanceof NoteVersionConflictError
    ) {
      throw error;
    }
    console.error('PostgreSQL upsertNoteForUid failed:', error);
    throw new Error('Failed to sync note to database.', { cause: error });
  }
}

function noteSyncPayload<T extends { deletedAt: Date | null; trashStateKnown: boolean }>(row: T) {
  const { trashStateKnown, ...note } = row;
  return { ...note, deletedAt: note.deletedAt ?? (trashStateKnown ? null : undefined) };
}

export async function deleteNoteForUid(uid: string, noteId: string) {
  try {
    const safeId = noteId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 128);
    const [userRow] = await db
      .select({ id: users.id })
      .from(users)
      .where(eq(users.uid, uid))
      .limit(1);

    if (!userRow) return;

    await withNoteWriteLock(`${userRow.id}:${safeId}`, async () => {
      const now = new Date();
      const tombstoneCutoff = new Date(now.getTime() - TOMBSTONE_RETENTION_MS);

      const staleObjects = await db.transaction(async (tx) => {
        await lockNoteRows(tx, userRow.id, safeId);
        const deleted = await tx
          .delete(notes)
          .where(and(eq(notes.id, safeId), eq(notes.userId, userRow.id)))
          .returning({ blobKey: notes.blobKey, blobTier: notes.blobTier });

        // Record a 90-day tombstone so offline devices cannot resurrect this deleted note.
        await tx
          .insert(noteTombstones)
          .values({
            userId: userRow.id,
            noteId: safeId,
            deletedAt: now,
          })
          .onConflictDoUpdate({
            target: [noteTombstones.userId, noteTombstones.noteId],
            set: { deletedAt: now },
          });

        // Opportunistically purge expired tombstones for this user.
        await tx
          .delete(noteTombstones)
          .where(
            and(
              eq(noteTombstones.userId, userRow.id),
              lte(noteTombstones.deletedAt, tombstoneCutoff)
            )
          );

        // Also covers a body left behind by a note that shrank inline before this cleanup existed.
        const blobKeys = new Set([noteBlobKey(uid, safeId)]);
        const objectKeys = new Set<string>();
        for (const row of deleted) {
          if (!row.blobKey) continue;
          blobKeys.add(row.blobKey);
          if (row.blobTier === 'r2_s3_object') objectKeys.add(row.blobKey);
        }
        for (const blobKey of blobKeys) {
          if (await removeBlobRow(tx, uid, blobKey)) objectKeys.add(blobKey);
        }
        return objectKeys;
      });

      for (const blobKey of staleObjects) await deleteObjectFromR2(blobKey);
    });
  } catch (error) {
    console.error('PostgreSQL deleteNoteForUid failed:', error);
    throw new Error('Failed to delete note from database.', { cause: error });
  }
}

export interface PersistedOtpShareInput {
  shareId: string;
  ownerUid: string;
  ownerName: string;
  titleHint: string;
  otpHash: string;
  saltHex: string;
  ivBase64: string;
  encryptedPayload: string;
  expiresAtMs: number;
}

export class OtpShareConflictError extends Error {
  constructor(message = 'Share ID is already owned by another user.') {
    super(message);
    this.name = 'OtpShareConflictError';
  }
}

export class OtpShareLimitError extends Error {
  constructor(
    message = `You can keep at most ${MAX_ACTIVE_OTP_SHARES} active OTP shares. Revoke one and try again.`
  ) {
    super(message);
    this.name = 'OtpShareLimitError';
  }
}

export async function saveOtpSharePg(input: PersistedOtpShareInput) {
  try {
    const safeId = input.shareId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64);
    if (input.encryptedPayload.length > MAX_OTP_SHARE_PAYLOAD_CHARS) {
      throw new Error('Encrypted share payload exceeds the storage limit.');
    }

    await db
      .delete(otpShares)
      .where(and(eq(otpShares.ownerUid, input.ownerUid), lt(otpShares.expiresAtMs, Date.now())));
    const [{ active }] = await db
      .select({ active: sql<number>`count(*)::int` })
      .from(otpShares)
      .where(and(eq(otpShares.ownerUid, input.ownerUid), ne(otpShares.shareId, safeId)));
    if (active >= MAX_ACTIVE_OTP_SHARES) {
      throw new OtpShareLimitError();
    }

    const [row] = await db
      .insert(otpShares)
      .values({
        shareId: safeId,
        ownerUid: input.ownerUid,
        ownerName: input.ownerName.slice(0, 120),
        titleHint: input.titleHint.slice(0, 160),
        otpHash: input.otpHash.slice(0, 128),
        saltHex: input.saltHex.slice(0, 128),
        ivBase64: input.ivBase64.slice(0, 128),
        encryptedPayload: input.encryptedPayload,
        expiresAtMs: Math.round(input.expiresAtMs),
        createdAt: new Date(),
      })
      .onConflictDoUpdate({
        target: otpShares.shareId,
        set: {
          ownerName: input.ownerName.slice(0, 120),
          titleHint: input.titleHint.slice(0, 160),
          otpHash: input.otpHash.slice(0, 128),
          saltHex: input.saltHex.slice(0, 128),
          ivBase64: input.ivBase64.slice(0, 128),
          encryptedPayload: input.encryptedPayload,
          expiresAtMs: Math.round(input.expiresAtMs),
        },
        where: eq(otpShares.ownerUid, input.ownerUid),
      })
      .returning();

    if (!row) {
      throw new OtpShareConflictError();
    }

    return row;
  } catch (error) {
    if (error instanceof OtpShareConflictError || error instanceof OtpShareLimitError) {
      throw error;
    }
    console.error('PostgreSQL saveOtpSharePg failed:', error);
    throw new Error('Failed to save encrypted share.', { cause: error });
  }
}

export async function getOtpSharePg(shareId: string) {
  try {
    const safeId = shareId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64);
    const [row] = await db
      .select()
      .from(otpShares)
      .where(eq(otpShares.shareId, safeId))
      .limit(1);
    return row ?? null;
  } catch (error) {
    console.error('PostgreSQL getOtpSharePg failed:', error);
    throw new Error('Failed to retrieve encrypted share.', { cause: error });
  }
}

export async function listOtpSharesForUid(ownerUid: string) {
  try {
    return await db
      .select()
      .from(otpShares)
      .where(eq(otpShares.ownerUid, ownerUid))
      .orderBy(desc(otpShares.createdAt))
      .limit(MAX_ACTIVE_OTP_SHARES);
  } catch (error) {
    console.error('PostgreSQL listOtpSharesForUid failed:', error);
    throw new Error('Failed to list encrypted shares.', { cause: error });
  }
}

export async function deleteOtpSharePg(ownerUid: string, shareId: string) {
  try {
    const safeId = shareId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64);
    await db
      .delete(otpShares)
      .where(and(eq(otpShares.shareId, safeId), eq(otpShares.ownerUid, ownerUid)));
  } catch (error) {
    console.error('PostgreSQL deleteOtpSharePg failed:', error);
    throw new Error('Failed to revoke encrypted share.', { cause: error });
  }
}

export interface PersistedStarknetBatchInput {
  batchId: string;
  ownerUid: string;
  merkleRoot: string;
  leafCount: number;
  txHash: string;
  network: string;
  algorithm: string;
  anchorMode: string;
  sepoliaBlockNumber?: number | null;
  sepoliaBlockHash?: string | null;
  explorerUrl?: string | null;
  pqSignatureAlg?: string | null;
  pqSignatureHex?: string | null;
  pqPublicKeyHex?: string | null;
  signerAddress?: string | null;
  strkFee: number;
  sponsoredByPaymaster: boolean;
  proofs: Record<string, unknown>;
  anchoredAtMs: number;
}

export class StarknetBatchConflictError extends Error {
  constructor(message = 'Batch ID is already owned by another user.') {
    super(message);
    this.name = 'StarknetBatchConflictError';
  }
}

export async function saveStarknetBatchPg(input: PersistedStarknetBatchInput) {
  try {
    const safeId = input.batchId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64);
    const [row] = await db
      .insert(starknetBatches)
      .values({
        batchId: safeId,
        ownerUid: input.ownerUid,
        merkleRoot: input.merkleRoot.slice(0, 132),
        leafCount: Math.max(0, Math.min(10000, Math.round(input.leafCount))),
        txHash: input.txHash.slice(0, 132),
        network: input.network.slice(0, 80),
        algorithm: input.algorithm.slice(0, 120),
        anchorMode: input.anchorMode.slice(0, 48),
        sepoliaBlockNumber:
          typeof input.sepoliaBlockNumber === 'number' ? Math.round(input.sepoliaBlockNumber) : null,
        sepoliaBlockHash: input.sepoliaBlockHash ? input.sepoliaBlockHash.slice(0, 132) : null,
        explorerUrl: input.explorerUrl ? input.explorerUrl.slice(0, 256) : null,
        pqSignatureAlg: input.pqSignatureAlg ? input.pqSignatureAlg.slice(0, 80) : null,
        pqSignatureHex: input.pqSignatureHex ? input.pqSignatureHex.slice(0, 40000) : null,
        pqPublicKeyHex: input.pqPublicKeyHex ? input.pqPublicKeyHex.slice(0, 256) : null,
        signerAddress: input.signerAddress ? input.signerAddress.slice(0, 132) : null,
        strkFee: String(Number(input.strkFee || 0)),
        sponsoredByPaymaster: Boolean(input.sponsoredByPaymaster),
        proofsJson: input.proofs ?? {},
        anchoredAtMs: Math.round(input.anchoredAtMs),
        createdAt: new Date(),
      })
      .onConflictDoUpdate({
        target: starknetBatches.batchId,
        set: {
          txHash: input.txHash.slice(0, 132),
          anchorMode: input.anchorMode.slice(0, 48),
          sepoliaBlockNumber:
            typeof input.sepoliaBlockNumber === 'number'
              ? Math.round(input.sepoliaBlockNumber)
              : null,
          sepoliaBlockHash: input.sepoliaBlockHash ? input.sepoliaBlockHash.slice(0, 132) : null,
          explorerUrl: input.explorerUrl ? input.explorerUrl.slice(0, 256) : null,
        },
        where: eq(starknetBatches.ownerUid, input.ownerUid),
      })
      .returning();

    if (!row) {
      throw new StarknetBatchConflictError();
    }

    return row;
  } catch (error) {
    if (error instanceof StarknetBatchConflictError) {
      throw error;
    }
    console.error('PostgreSQL saveStarknetBatchPg failed:', error);
    throw new Error('Failed to persist Starknet integrity batch.', { cause: error });
  }
}

export async function getStarknetBatchPg(ownerUid: string, batchId: string) {
  try {
    const safeId = batchId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64);
    const [row] = await db
      .select()
      .from(starknetBatches)
      .where(and(eq(starknetBatches.batchId, safeId), eq(starknetBatches.ownerUid, ownerUid)))
      .limit(1);
    return row ?? null;
  } catch (error) {
    console.error('PostgreSQL getStarknetBatchPg failed:', error);
    throw new Error('Failed to load Starknet integrity batch.', { cause: error });
  }
}

export async function listStarknetBatchesForUid(ownerUid: string, limitCount = 25) {
  try {
    return await db
      .select()
      .from(starknetBatches)
      .where(eq(starknetBatches.ownerUid, ownerUid))
      .orderBy(desc(starknetBatches.anchoredAtMs))
      .limit(Math.min(50, Math.max(1, limitCount)));
  } catch (error) {
    console.error('PostgreSQL listStarknetBatchesForUid failed:', error);
    throw new Error('Failed to load Starknet integrity batches.', { cause: error });
  }
}
