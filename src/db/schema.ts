import { relations } from 'drizzle-orm';
import {
  bigint,
  boolean,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  serial,
  text,
  timestamp,
} from 'drizzle-orm/pg-core';

export const users = pgTable('users', {
  id: serial('id').primaryKey(),
  uid: text('uid').notNull().unique(),
  email: text('email').notNull(),
  displayName: text('display_name').notNull().default('Cosmaxis User'),
  photoUrl: text('photo_url'),
  pqPublicKeyFingerprint: text('pq_public_key_fingerprint').notNull().default('pending-pq-key'),
  shardBucket: integer('shard_bucket').notNull().default(0),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
});

export const notes = pgTable(
  'notes',
  {
    id: text('id').notNull(),
    userId: integer('user_id')
      .references(() => users.id, { onDelete: 'cascade' })
      .notNull(),
    title: text('title').notNull().default(''),
    content: text('content').notNull().default(''),
    summary: text('summary').notNull().default(''),
    category: text('category').notNull().default('Uncategorized'),
    tags: jsonb('tags').$type<string[]>().notNull().default([]),
    pinned: boolean('pinned').notNull().default(false),
    aiStatus: text('ai_status').notNull().default('organized'),
    sortRank: integer('sort_rank'),
    sealed: boolean('sealed').notNull().default(false),
    contentDigest: text('content_digest'),
    blobKey: text('blob_key'),
    blobTier: text('blob_tier').notNull().default('postgres_inline'),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    updatedAt: timestamp('updated_at').defaultNow().notNull(),
    deletedAt: timestamp('deleted_at'),
    trashStateKnown: boolean('trash_state_known').default(false).notNull(),
    version: integer('version').default(1).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.userId, table.id] }),
    index('notes_user_updated_idx').on(table.userId, table.updatedAt),
    index('notes_user_category_idx').on(table.userId, table.category),
  ]
);

export const noteTombstones = pgTable(
  'note_tombstones',
  {
    userId: integer('user_id')
      .references(() => users.id, { onDelete: 'cascade' })
      .notNull(),
    noteId: text('note_id').notNull(),
    deletedAt: timestamp('deleted_at').notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.userId, table.noteId] }),
    index('note_tombstones_user_deleted_idx').on(table.userId, table.deletedAt),
  ]
);

export const otpShares = pgTable(
  'otp_shares',
  {
    shareId: text('share_id').primaryKey(),
    ownerUid: text('owner_uid').notNull(),
    ownerName: text('owner_name').notNull(),
    titleHint: text('title_hint').notNull(),
    otpHash: text('otp_hash').notNull(),
    saltHex: text('salt_hex').notNull(),
    ivBase64: text('iv_base64').notNull(),
    encryptedPayload: text('encrypted_payload').notNull(),
    expiresAtMs: bigint('expires_at_ms', { mode: 'number' }).notNull(),
    createdAt: timestamp('created_at').defaultNow().notNull(),
  },
  (table) => [index('otp_shares_owner_idx').on(table.ownerUid)]
);

export const blobObjects = pgTable(
  'blob_objects',
  {
    blobKey: text('blob_key').primaryKey(),
    ownerUid: text('owner_uid').notNull(),
    contentType: text('content_type').notNull().default('application/octet-stream'),
    byteLength: integer('byte_length').notNull().default(0),
    sha256: text('sha256').notNull(),
    storageBackend: text('storage_backend').notNull().default('pg_blob_store'),
    payload: text('payload').notNull().default(''),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    updatedAt: timestamp('updated_at').defaultNow().notNull(),
  },
  (table) => [index('blob_objects_owner_idx').on(table.ownerUid)]
);

export const otpShareAttemptEvents = pgTable(
  'otp_share_attempt_events',
  {
    id: serial('id').primaryKey(),
    shareId: text('share_id').notNull(),
    attemptedAtMs: bigint('attempted_at_ms', { mode: 'number' }).notNull(),
  },
  (table) => [index('otp_share_attempt_events_share_idx').on(table.shareId, table.attemptedAtMs)]
);

export const rateLimitWindows = pgTable(
  'rate_limit_windows',
  {
    bucketKey: text('bucket_key').notNull(),
    windowStartMs: bigint('window_start_ms', { mode: 'number' }).notNull(),
    requestCount: integer('request_count').notNull().default(0),
  },
  (table) => [primaryKey({ columns: [table.bucketKey, table.windowStartMs] })]
);

export const starknetBatches = pgTable(
  'starknet_batches',
  {
    batchId: text('batch_id').primaryKey(),
    ownerUid: text('owner_uid').notNull(),
    merkleRoot: text('merkle_root').notNull(),
    leafCount: integer('leaf_count').notNull().default(0),
    txHash: text('tx_hash').notNull(),
    network: text('network').notNull().default('Starknet Sepolia Testnet'),
    algorithm: text('algorithm').notNull().default('ML-KEM-768 + SLH-DSA + ZK-STARK Merkle'),
    anchorMode: text('anchor_mode').notNull().default('sepolia_block_bound'),
    sepoliaBlockNumber: integer('sepolia_block_number'),
    sepoliaBlockHash: text('sepolia_block_hash'),
    explorerUrl: text('explorer_url'),
    pqSignatureAlg: text('pq_signature_alg'),
    pqSignatureHex: text('pq_signature_hex'),
    pqPublicKeyHex: text('pq_public_key_hex'),
    signerAddress: text('signer_address'),
    strkFee: text('strk_fee').notNull().default('0'),
    sponsoredByPaymaster: boolean('sponsored_by_paymaster').notNull().default(true),
    proofsJson: jsonb('proofs_json').notNull().default({}),
    anchoredAtMs: bigint('anchored_at_ms', { mode: 'number' }).notNull(),
    createdAt: timestamp('created_at').defaultNow().notNull(),
  },
  (table) => [index('starknet_batches_owner_idx').on(table.ownerUid, table.anchoredAtMs)]
);

export const usersRelations = relations(users, ({ many }) => ({
  notes: many(notes),
}));

export const notesRelations = relations(notes, ({ one }) => ({
  author: one(users, {
    fields: [notes.userId],
    references: [users.id],
  }),
}));
