import type { Note } from '../types';

export interface SyncOutboxStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

interface AccountOutbox {
  upserts: Record<string, number>;
  deletes: string[];
}

type OutboxState = Record<string, AccountOutbox>;

/** The server refused this change for good (for example, the note is too large); retrying cannot help. */
export class SyncRejectedError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
    this.name = 'SyncRejectedError';
  }
}

/** The server permanently deleted this note (tombstoned); retrying cannot resurrect it. */
export class SyncTombstonedError extends Error {
  readonly status = 410;

  constructor(message: string, readonly deletedAt?: number) {
    super(message);
    this.name = 'SyncTombstonedError';
  }
}

/** The server rejected a write because another device saved a newer version of this note. */
export class SyncConflictError extends Error {
  readonly status = 409;

  constructor(message: string, readonly serverNote: Note) {
    super(message);
    this.name = 'SyncConflictError';
  }
}

/**
 * Durable record of local note changes that have not reached the cloud yet, per account.
 * Every read and write goes through storage so several tabs share one outbox.
 */
export class SyncOutbox {
  private fallback: OutboxState = {};
  private localDirtyFallback: Record<string, number> = {};

  constructor(
    private readonly storage: SyncOutboxStorage | null,
    private readonly storageKey = 'lattis-sync-outbox-v1'
  ) {}

  private get localDirtyStorageKey(): string {
    return `${this.storageKey}:local-dirty`;
  }

  private readLocalDirty(): Record<string, number> {
    if (!this.storage) return this.localDirtyFallback;
    try {
      const parsed: unknown = JSON.parse(this.storage.getItem(this.localDirtyStorageKey) ?? '{}');
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
      const state: Record<string, number> = {};
      for (const [noteId, updatedAt] of Object.entries(parsed as Record<string, unknown>)) {
        if (typeof updatedAt === 'number' && Number.isFinite(updatedAt)) state[noteId] = updatedAt;
      }
      return state;
    } catch {
      return this.localDirtyFallback;
    }
  }

  private updateLocalDirty(change: (dirty: Record<string, number>) => void): void {
    const state = { ...this.readLocalDirty() };
    change(state);
    this.localDirtyFallback = state;
    try {
      this.storage?.setItem(this.localDirtyStorageKey, JSON.stringify(state));
    } catch {
      // Storage is full or unavailable: keep tracking in memory for this tab.
    }
  }

  private read(): OutboxState {
    if (!this.storage) return this.fallback;
    try {
      const parsed: unknown = JSON.parse(this.storage.getItem(this.storageKey) ?? '{}');
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
      const state: OutboxState = {};
      for (const [uid, value] of Object.entries(parsed as Record<string, unknown>)) {
        const entry = value as Partial<AccountOutbox> | null;
        const upserts: Record<string, number> = {};
        if (entry?.upserts && typeof entry.upserts === 'object') {
          for (const [noteId, updatedAt] of Object.entries(entry.upserts)) {
            if (typeof updatedAt === 'number' && Number.isFinite(updatedAt)) upserts[noteId] = updatedAt;
          }
        }
        const deletes = Array.isArray(entry?.deletes)
          ? entry.deletes.filter((id): id is string => typeof id === 'string')
          : [];
        state[uid] = { upserts, deletes };
      }
      return state;
    } catch {
      return this.fallback;
    }
  }

  private update(uid: string, change: (account: AccountOutbox) => void): void {
    const state = this.read();
    const account = state[uid] ?? { upserts: {}, deletes: [] };
    change(account);
    if (Object.keys(account.upserts).length === 0 && account.deletes.length === 0) delete state[uid];
    else state[uid] = account;
    this.fallback = state;
    try {
      this.storage?.setItem(this.storageKey, JSON.stringify(state));
    } catch {
      // Storage is full or unavailable: keep tracking in memory for this tab.
    }
  }

  markLocalDirty(noteId: string, updatedAt: number): void {
    this.updateLocalDirty((dirty) => {
      dirty[noteId] = Math.max(dirty[noteId] ?? -Infinity, updatedAt);
    });
  }

  clearLocalDirty(noteId: string, uploadedUpdatedAt: number): void {
    this.updateLocalDirty((dirty) => {
      if ((dirty[noteId] ?? Infinity) <= uploadedUpdatedAt) delete dirty[noteId];
    });
  }

  dropLocalDirty(noteId: string): void {
    this.updateLocalDirty((dirty) => {
      delete dirty[noteId];
    });
  }

  hasLocalDirty(noteId: string): boolean {
    const dirty = this.readLocalDirty();
    return Object.prototype.hasOwnProperty.call(dirty, noteId);
  }

  localDirtyUpdatedAt(noteId: string): number | undefined {
    const dirty = this.readLocalDirty();
    return Object.prototype.hasOwnProperty.call(dirty, noteId) ? dirty[noteId] : undefined;
  }

  markUpsert(uid: string, noteId: string, updatedAt: number): void {
    this.update(uid, (account) => {
      account.upserts[noteId] = Math.max(account.upserts[noteId] ?? -Infinity, updatedAt);
    });
  }

  /** Clears the pending upload unless a newer local edit was recorded meanwhile. */
  clearUpsert(uid: string, noteId: string, uploadedUpdatedAt: number): void {
    this.update(uid, (account) => {
      if ((account.upserts[noteId] ?? Infinity) <= uploadedUpdatedAt) delete account.upserts[noteId];
    });
  }

  dropUpsert(uid: string, noteId: string): void {
    this.update(uid, (account) => {
      delete account.upserts[noteId];
    });
  }

  markDelete(uid: string, noteId: string): void {
    this.update(uid, (account) => {
      delete account.upserts[noteId];
      if (!account.deletes.includes(noteId)) account.deletes.push(noteId);
    });
  }

  clearDelete(uid: string, noteId: string): void {
    this.update(uid, (account) => {
      account.deletes = account.deletes.filter((id) => id !== noteId);
    });
  }

  pendingUpserts(uid: string): Array<{ noteId: string; updatedAt: number }> {
    return Object.entries(this.read()[uid]?.upserts ?? {}).map(([noteId, updatedAt]) => ({
      noteId,
      updatedAt,
    }));
  }

  pendingDeletes(uid: string): string[] {
    return [...(this.read()[uid]?.deletes ?? [])];
  }

  hasPendingUpsert(uid: string, noteId: string): boolean {
    const upserts = this.read()[uid]?.upserts;
    return upserts !== undefined && Object.prototype.hasOwnProperty.call(upserts, noteId);
  }

  pendingUpsertUpdatedAt(uid: string, noteId: string): number | undefined {
    const upserts = this.read()[uid]?.upserts;
    return upserts !== undefined && Object.prototype.hasOwnProperty.call(upserts, noteId)
      ? upserts[noteId]
      : undefined;
  }

  hasPendingDelete(uid: string, noteId: string): boolean {
    return this.read()[uid]?.deletes.includes(noteId) ?? false;
  }

  isEmpty(uid: string): boolean {
    return !this.read()[uid];
  }
}

export interface OutboxFlushResult {
  uploaded: number;
  deleted: number;
  /** Changes that could not be sent yet and stay queued for the next attempt. */
  failed: number;
  /** Changes the server refused for good; they are removed from the outbox. */
  rejected: Array<{ noteId: string; message: string }>;
}

/**
 * Sends every queued change once, deletes first. The outbox is shared by every tab of the
 * browser while each tab holds its own copy of the notes, so an upload this tab cannot satisfy
 * (the note is missing here or older than the queued edit) stays queued for the tab that can.
 */
export async function flushSyncOutbox<TNote extends { id: string; updatedAt: number }>(deps: {
  outbox: SyncOutbox;
  uid: string;
  getNote: (noteId: string) => TNote | undefined;
  canUpload: (note: TNote) => boolean;
  upload: (note: TNote) => Promise<void>;
  remove: (noteId: string) => Promise<void>;
}): Promise<OutboxFlushResult> {
  const { outbox, uid } = deps;
  const result: OutboxFlushResult = { uploaded: 0, deleted: 0, failed: 0, rejected: [] };

  for (const noteId of outbox.pendingDeletes(uid)) {
    try {
      await deps.remove(noteId);
      outbox.clearDelete(uid, noteId);
      result.deleted += 1;
    } catch {
      result.failed += 1;
    }
  }

  for (const { noteId, updatedAt } of outbox.pendingUpserts(uid)) {
    const note = deps.getNote(noteId);
    if (!note || note.updatedAt < updatedAt) continue;
    // A newer copy than the queued edit came from the cloud and replaced it.
    if (note.updatedAt > updatedAt || !deps.canUpload(note)) {
      outbox.clearUpsert(uid, noteId, updatedAt);
      continue;
    }
    try {
      await deps.upload(note);
      outbox.clearUpsert(uid, noteId, note.updatedAt);
      result.uploaded += 1;
    } catch (error) {
      if (error instanceof SyncRejectedError) {
        outbox.clearUpsert(uid, noteId, note.updatedAt);
        result.rejected.push({ noteId, message: error.message });
      } else if (error instanceof SyncTombstonedError || error instanceof SyncConflictError) {
        outbox.dropUpsert(uid, noteId);
      } else {
        result.failed += 1;
      }
    }
  }

  return result;
}

/** Re-runs an action with exponential backoff until `reset` reports success. */
export class RetryBackoff {
  private attempt = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly run: () => void,
    private readonly baseMs = 5000,
    private readonly maxMs = 300_000
  ) {}

  schedule(): void {
    if (this.timer !== null) return;
    const delayMs = Math.min(this.maxMs, this.baseMs * 2 ** this.attempt);
    this.attempt += 1;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.run();
    }, delayMs);
  }

  reset(): void {
    this.attempt = 0;
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }
}

/**
 * Repeats a request that was rate limited, waiting as long as the server asks (Retry-After)
 * so bulk sync slows down instead of failing.
 */
export async function fetchWithRateLimitRetry(
  send: () => Promise<Response>,
  options: {
    maxAttempts?: number;
    maxWaitMs?: number;
    sleep?: (ms: number) => Promise<void>;
  } = {}
): Promise<Response> {
  const maxAttempts = options.maxAttempts ?? 4;
  const maxWaitMs = options.maxWaitMs ?? 65_000;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));

  for (let attempt = 1; ; attempt++) {
    const response = await send();
    if (response.status !== 429 || attempt >= maxAttempts) return response;
    const retryAfterSec = Number(response.headers.get('Retry-After'));
    const waitMs =
      Number.isFinite(retryAfterSec) && retryAfterSec > 0 ? retryAfterSec * 1000 : 1000 * 2 ** attempt;
    await sleep(Math.min(maxWaitMs, waitMs));
  }
}
