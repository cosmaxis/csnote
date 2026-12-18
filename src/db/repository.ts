import crypto from 'crypto';
import { and, desc, eq, gt, isNull, lte, or } from 'drizzle-orm';
import { sealedRowForDownload } from '../../core/noteSync.ts';
import { TRASH_RETENTION_MS } from '../../core/trashRetention.ts';
import { db } from './index.ts';
import { blobObjects, notes, otpShares, starknetBatches, users } from './schema.ts';
import {
  deleteObjectFromR2,
  getObjectFromR2,
  putObjectToR2,
} from '../lib/objectStorage.ts';

// Notes larger than 16 KB automatically offload full body to the R2/S3 blob tier,
// keeping hot PostgreSQL rows compact and fast for 1M+ user index scans.
const INLINE_CONTENT_THRESHOLD_BYTES = 16 * 1024;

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

    const [row] = await db
      .insert(users)
      .values({
        uid: params.uid,
        email: safeEmail,
        displayName: safeName,
        photoUrl: safePhoto,
        pqPublicKeyFingerprint: safeFp,
        shardBucket,
      })
      .onConflictDoUpdate({
        target: users.uid,
        set: {
          email: safeEmail,
          displayName: safeName,
          photoUrl: safePhoto,
          pqPublicKeyFingerprint: safeFp,
          updatedAt: new Date(),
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
}

export async function listNotesForUid(uid: string, limitCount = 100) {
  try {
    const cutoff = new Date(Date.now() - TRASH_RETENTION_MS);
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
      })
      .from(notes)
      .innerJoin(users, eq(notes.userId, users.id))
      .where(and(eq(users.uid, uid), or(isNull(notes.deletedAt), gt(notes.deletedAt, cutoff))))
      .orderBy(desc(notes.updatedAt))
      .limit(Math.min(200, Math.max(1, limitCount)));
    const expiredTrashQuery = db
      .select({ id: notes.id, deletedAt: notes.deletedAt, updatedAt: notes.updatedAt })
      .from(notes)
      .innerJoin(users, eq(notes.userId, users.id))
      .where(and(eq(users.uid, uid), lte(notes.deletedAt, cutoff)));
    const [rows, expiredTrash] = await Promise.all([visibleNotesQuery, expiredTrashQuery]);

    // Hydrate any offloaded blobs transparently from R2/S3 or pg_blob_store
    const hydrated = await Promise.all(
      rows.map(async (row) => {
        if (row.blobTier === 'postgres_inline') {
          return { row, contentAvailable: true };
        }
        if (!row.blobKey) return { row, contentAvailable: false };
        try {
          if (row.blobTier === 'r2_s3_object') {
            const r2Body = await getObjectFromR2(row.blobKey);
            if (r2Body !== null) {
              return { row: { ...row, content: r2Body }, contentAvailable: true };
            }
          }
          const [blobRow] = await db
            .select({ payload: blobObjects.payload })
            .from(blobObjects)
            .where(and(eq(blobObjects.blobKey, row.blobKey), eq(blobObjects.ownerUid, uid)))
            .limit(1);
          if (blobRow?.payload) {
            return { row: { ...row, content: blobRow.payload }, contentAvailable: true };
          }
        } catch (blobErr) {
          console.error('Blob hydration fallback warning:', blobErr);
        }
        return { row, contentAvailable: false };
      })
    );

    const downloaded = hydrated.map(({ row, contentAvailable }) => {
      const visible = row.sealed ? sealedRowForDownload(row, contentAvailable) : row;
      return noteSyncPayload(visible);
    });
    return { notes: downloaded, expiredTrash };
  } catch (error) {
    console.error('PostgreSQL listNotesForUid failed:', error);
    throw new Error('Failed to load synced notes. Please try again later.', { cause: error });
  }
}

export async function upsertNoteForUid(
  uid: string,
  email: string,
  note: PersistedNoteInput
) {
  try {
    const userRow = await upsertUserRecord({ uid, email });
    const safeId = note.id.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 128);
    const fullContent = note.sealed ? note.content : String(note.content || '').slice(0, 200000);
    const byteLength = Buffer.byteLength(fullContent, 'utf8');

    let inlineContent = fullContent;
    let blobKey: string | null = null;
    let blobTier = 'postgres_inline';

    if (byteLength > INLINE_CONTENT_THRESHOLD_BYTES) {
      const targetKey = `users/${uid}/notes/${safeId}.txt`;
      const upload = await putObjectToR2(targetKey, fullContent, 'text/plain; charset=utf-8');
      blobKey = upload.blobKey;
      blobTier = upload.storedInR2 ? 'r2_s3_object' : 'pg_blob_store';
      // Keep a compact searchable preview in the hot PostgreSQL row
      inlineContent = note.sealed ? '' : fullContent.slice(0, 1200);

      await db
        .insert(blobObjects)
        .values({
          blobKey: upload.blobKey,
          ownerUid: uid,
          contentType: 'text/plain; charset=utf-8',
          byteLength: upload.byteLength,
          sha256: upload.sha256,
          storageBackend: blobTier,
          payload: upload.storedInR2 ? '' : fullContent,
        })
        .onConflictDoUpdate({
          target: blobObjects.blobKey,
          set: {
            byteLength: upload.byteLength,
            sha256: upload.sha256,
            storageBackend: blobTier,
            payload: upload.storedInR2 ? '' : fullContent,
            updatedAt: new Date(),
          },
        });
    }

    const sanitizedTags = Array.isArray(note.tags)
      ? note.tags.slice(0, 12).map((t) => String(t).slice(0, 48))
      : [];

    const [saved] = await db
      .insert(notes)
      .values({
        id: safeId,
        userId: userRow.id,
        title: String(note.title || '').slice(0, 240),
        content: inlineContent,
        summary: String(note.summary || '').slice(0, 1200),
        category: String(note.category || 'Uncategorized').slice(0, 48),
        tags: sanitizedTags,
        pinned: Boolean(note.pinned),
        aiStatus: String(note.aiStatus || 'organized').slice(0, 32),
        sortRank: typeof note.sortRank === 'number' ? Math.round(note.sortRank) : null,
        sealed: Boolean(note.sealed),
        contentDigest: note.contentDigest ? String(note.contentDigest).slice(0, 128) : null,
        blobKey,
        blobTier,
        deletedAt: note.deletedAt,
        trashStateKnown: note.deletedAt !== undefined,
      })
      .onConflictDoUpdate({
        target: [notes.userId, notes.id],
        set: {
          title: String(note.title || '').slice(0, 240),
          content: inlineContent,
          summary: String(note.summary || '').slice(0, 1200),
          category: String(note.category || 'Uncategorized').slice(0, 48),
          tags: sanitizedTags,
          pinned: Boolean(note.pinned),
          aiStatus: String(note.aiStatus || 'organized').slice(0, 32),
          sortRank: typeof note.sortRank === 'number' ? Math.round(note.sortRank) : null,
          sealed: Boolean(note.sealed),
          contentDigest: note.contentDigest ? String(note.contentDigest).slice(0, 128) : null,
          blobKey,
          blobTier,
          updatedAt: new Date(),
          deletedAt: note.deletedAt,
          trashStateKnown: note.deletedAt === undefined ? undefined : true,
        },
      })
      .returning();

    return noteSyncPayload({
      ...saved,
      content: fullContent,
    });
  } catch (error) {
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

    const [existing] = await db
      .select({ blobKey: notes.blobKey })
      .from(notes)
      .where(and(eq(notes.id, safeId), eq(notes.userId, userRow.id)))
      .limit(1);

    await db
      .delete(notes)
      .where(and(eq(notes.id, safeId), eq(notes.userId, userRow.id)));

    if (existing?.blobKey) {
      await db
        .delete(blobObjects)
        .where(and(eq(blobObjects.blobKey, existing.blobKey), eq(blobObjects.ownerUid, uid)));
      await deleteObjectFromR2(existing.blobKey);
    }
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

export async function saveOtpSharePg(input: PersistedOtpShareInput) {
  try {
    const safeId = input.shareId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64);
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
        encryptedPayload: input.encryptedPayload.slice(0, 120000),
        expiresAtMs: Math.round(input.expiresAtMs),
      })
      .onConflictDoUpdate({
        target: otpShares.shareId,
        set: {
          ownerName: input.ownerName.slice(0, 120),
          titleHint: input.titleHint.slice(0, 160),
          otpHash: input.otpHash.slice(0, 128),
          saltHex: input.saltHex.slice(0, 128),
          ivBase64: input.ivBase64.slice(0, 128),
          encryptedPayload: input.encryptedPayload.slice(0, 120000),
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
    if (error instanceof OtpShareConflictError) {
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
      .limit(30);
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

    return row;
  } catch (error) {
    console.error('PostgreSQL saveStarknetBatchPg failed:', error);
    throw new Error('Failed to persist Starknet integrity batch.', { cause: error });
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
