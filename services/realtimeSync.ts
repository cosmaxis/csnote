import { Note, NoteCategory, StarknetIntegrityBatch } from '../types';
import { auth } from './firebase';

export interface RealtimeSyncCallbacks {
  onStatusChange: (status: 'disconnected' | 'connecting' | 'connected', connectedDevices: number) => void;
  onRemoteNoteUpserted: (note: Note) => void;
  onRemoteNoteDeleted: (noteId: string) => void;
  onRemoteBatchAnchored: (batch: StarknetIntegrityBatch) => void;
}

const DEVICE_ID_KEY = 'cosmaxis-lattis-device-id-v1';

export function getClientDeviceId(): string {
  try {
    const existing = sessionStorage.getItem(DEVICE_ID_KEY);
    if (existing) return existing;
    const next = `web_${Math.random().toString(36).slice(2, 10)}_${Date.now().toString(36)}`;
    sessionStorage.setItem(DEVICE_ID_KEY, next);
    return next;
  } catch {
    return `web_${Math.random().toString(36).slice(2, 10)}`;
  }
}

/**
 * Pure, idempotent conflict-resolution merge for incoming remote note updates.
 * Keeps the newer edit by `updatedAt` and avoids duplicating existing notes.
 */
export function mergeRemoteNoteIdempotent(currentNotes: Note[], remoteNote: Note): Note[] {
  const idx = currentNotes.findIndex((n) => n.id === remoteNote.id);
  if (idx === -1) {
    return [remoteNote, ...currentNotes];
  }
  const local = currentNotes[idx];
  if (local.updatedAt > remoteNote.updatedAt) {
    return currentNotes;
  }
  const next = [...currentNotes];
  next[idx] = {
    ...local,
    ...remoteNote,
    // Preserve local PQ ciphertext envelope if content didn't diverge
    security:
      remoteNote.security.contentDigest &&
      remoteNote.security.contentDigest === local.security.contentDigest
        ? local.security
        : remoteNote.security,
  };
  return next;
}

function parseServerNoteRow(data: Record<string, unknown>): Note {
  const now = Date.now();
  return {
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
  };
}

/**
 * Real WebSocket client connected to `/ws/sync` for low-latency cross-device sync.
 * Authenticates via short-lived Firebase ID token after connection open (never in URL).
 */
export class RealtimeSyncClient {
  private ws: WebSocket | null = null;
  private reconnectTimer: number | null = null;
  private pingTimer: number | null = null;
  private attempts = 0;
  private closedManually = false;
  private readonly deviceId: string;
  private readonly callbacks: RealtimeSyncCallbacks;

  constructor(callbacks: RealtimeSyncCallbacks) {
    this.callbacks = callbacks;
    this.deviceId = getClientDeviceId();
  }

  public getDeviceId(): string {
    return this.deviceId;
  }

  public start(): void {
    this.closedManually = false;
    void this.connect();
  }

  public stop(): void {
    this.closedManually = true;
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.pingTimer !== null) {
      window.clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    if (this.ws) {
      this.ws.close(1000, 'Client signed out');
      this.ws = null;
    }
    this.callbacks.onStatusChange('disconnected', 0);
  }

  private async connect(): Promise<void> {
    if (this.closedManually || typeof window === 'undefined') return;
    const user = auth.currentUser;
    if (!user) return;

    try {
      this.callbacks.onStatusChange('connecting', 0);
      const token = await user.getIdToken();
      const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const url = `${protocol}//${window.location.host}/ws/sync`;
      const socket = new WebSocket(url);
      this.ws = socket;

      socket.onopen = () => {
        this.attempts = 0;
        socket.send(
          JSON.stringify({
            type: 'auth',
            token,
            deviceId: this.deviceId,
          })
        );
        this.pingTimer = window.setInterval(() => {
          if (socket.readyState === WebSocket.OPEN) {
            socket.send(JSON.stringify({ type: 'ping' }));
          }
        }, 25_000);
      };

      socket.onmessage = (event) => {
        try {
          const msg = JSON.parse(String(event.data)) as {
            type?: string;
            connectedDevices?: number;
            payload?: Record<string, unknown>;
          };

          if (msg.type === 'sync:ready') {
            this.callbacks.onStatusChange('connected', Number(msg.connectedDevices || 1));
          } else if (msg.type === 'presence:updated') {
            this.callbacks.onStatusChange(
              'connected',
              Number(msg.payload?.connectedDevices || 1)
            );
          } else if (msg.type === 'note:upserted' && msg.payload) {
            this.callbacks.onRemoteNoteUpserted(parseServerNoteRow(msg.payload));
          } else if (msg.type === 'note:deleted' && typeof msg.payload?.id === 'string') {
            this.callbacks.onRemoteNoteDeleted(msg.payload.id);
          } else if (msg.type === 'batch:anchored' && msg.payload) {
            const r = msg.payload;
            this.callbacks.onRemoteBatchAnchored({
              batchId: String(r.batchId),
              merkleRoot: String(r.merkleRoot),
              leafCount: Number(r.leafCount || 0),
              anchoredAt: Number(r.anchoredAtMs || Date.now()),
              txHash: String(r.txHash || ''),
              network: String(r.network || 'Starknet Sepolia Testnet'),
              algorithm: String(r.algorithm || 'ML-KEM-768 + SLH-DSA + ZK-STARK Merkle'),
              strkFee: Number(r.strkFee || 0),
              sponsoredByPaymaster: Boolean(r.sponsoredByPaymaster),
              proofs: (r.proofsJson as StarknetIntegrityBatch['proofs']) || {},
              sepoliaBlockNumber:
                typeof r.sepoliaBlockNumber === 'number' ? r.sepoliaBlockNumber : undefined,
              sepoliaBlockHash:
                typeof r.sepoliaBlockHash === 'string' ? r.sepoliaBlockHash : undefined,
              anchorMode:
                r.anchorMode === 'sepolia_wallet_tx' ? 'sepolia_wallet_tx' : 'sepolia_block_bound',
              explorerUrl: typeof r.explorerUrl === 'string' ? r.explorerUrl : undefined,
              pqSignatureAlg: typeof r.pqSignatureAlg === 'string' ? r.pqSignatureAlg : undefined,
              pqSignatureHex: typeof r.pqSignatureHex === 'string' ? r.pqSignatureHex : undefined,
              pqPublicKeyHex: typeof r.pqPublicKeyHex === 'string' ? r.pqPublicKeyHex : undefined,
              signerAddress: typeof r.signerAddress === 'string' ? r.signerAddress : undefined,
            });
          }
        } catch {
          // Ignore malformed frame
        }
      };

      socket.onclose = () => {
        if (this.pingTimer !== null) {
          window.clearInterval(this.pingTimer);
          this.pingTimer = null;
        }
        this.ws = null;
        if (this.closedManually) return;
        this.callbacks.onStatusChange('disconnected', 0);
        const delayMs = Math.min(20_000, 1200 * Math.pow(2, this.attempts));
        this.attempts += 1;
        this.reconnectTimer = window.setTimeout(() => {
          void this.connect();
        }, delayMs);
      };

      socket.onerror = () => {
        socket.close();
      };
    } catch {
      this.callbacks.onStatusChange('disconnected', 0);
    }
  }
}
