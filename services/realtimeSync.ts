import { StarknetIntegrityBatch } from '../types';
import { auth } from './firebase';

export interface RealtimeSyncCallbacks {
  onStatusChange: (status: 'disconnected' | 'connecting' | 'connected', connectedDevices: number) => void;
  onRemoteNoteUpserted: (note: Record<string, unknown>) => Promise<void>;
  onRemoteNoteDeleted: (noteId: string) => void;
  onReconnect?: () => void;
  onRemoteBatchAnchored: (batch: StarknetIntegrityBatch) => void;
}

const deviceId = `web_${Math.random().toString(36).slice(2, 10)}_${Date.now().toString(36)}`;

// Mirrors SYNC_CLOSE_CODES in src/lib/realtimeHub.ts
const CLOSE_INVALID_TOKEN = 4003;
const CLOSE_SESSION_EXPIRED = 4004;
const CLOSE_TOO_MANY_CONNECTIONS = 4008;

export function getClientDeviceId(): string {
  return deviceId;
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
  private hasConnected = false;
  private connectAttempt = 0;
  private refreshToken = false;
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
    this.connectAttempt += 1;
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

  private scheduleReconnect(): void {
    if (this.closedManually || this.reconnectTimer !== null) return;
    const delayMs = Math.min(20_000, 1200 * Math.pow(2, this.attempts));
    this.attempts += 1;
    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = null;
      void this.connect();
    }, delayMs);
  }

  private async connect(): Promise<void> {
    if (this.closedManually || typeof window === 'undefined') return;
    const user = auth.currentUser;
    if (!user) return;

    // A stop() or a newer connect() while the token is being fetched makes this attempt stale.
    const attempt = ++this.connectAttempt;
    try {
      this.callbacks.onStatusChange('connecting', 0);
      const token = await user.getIdToken(this.refreshToken);
      if (attempt !== this.connectAttempt || this.closedManually) return;
      this.refreshToken = false;
      const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const url = `${protocol}//${window.location.host}/ws/sync`;
      const socket = new WebSocket(url);
      this.ws = socket;

      socket.onopen = () => {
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

      let noteEvents = Promise.resolve();
      socket.onmessage = (event) => {
        try {
          const msg = JSON.parse(String(event.data)) as {
            type?: string;
            connectedDevices?: number;
            payload?: Record<string, unknown>;
          };

          if (msg.type === 'sync:ready') {
            // Back off only resets once the server accepted the token, so a rejected
            // session cannot reconnect in a tight loop.
            this.attempts = 0;
            this.callbacks.onStatusChange('connected', Number(msg.connectedDevices || 1));
            if (this.hasConnected) this.callbacks.onReconnect?.();
            this.hasConnected = true;
          } else if (msg.type === 'presence:updated') {
            this.callbacks.onStatusChange(
              'connected',
              Number(msg.payload?.connectedDevices || 1)
            );
          } else if (msg.type === 'note:upserted' && msg.payload) {
            const payload = msg.payload;
            noteEvents = noteEvents.then(async () => {
              if (this.ws === socket) await this.callbacks.onRemoteNoteUpserted(payload);
            }).catch(() => {});
          } else if (msg.type === 'note:deleted' && typeof msg.payload?.id === 'string') {
            const id = msg.payload.id;
            noteEvents = noteEvents.then(() => {
              if (this.ws === socket) this.callbacks.onRemoteNoteDeleted(id);
            }).catch(() => {});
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
                r.anchorMode === 'sepolia_wallet_tx' || r.anchorMode === 'sepolia_paymaster_tx' ? r.anchorMode : 'sepolia_block_bound',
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

      socket.onclose = (event) => {
        if (this.ws !== socket) return;
        if (this.pingTimer !== null) {
          window.clearInterval(this.pingTimer);
          this.pingTimer = null;
        }
        this.ws = null;
        if (this.closedManually) return;
        this.callbacks.onStatusChange('disconnected', 0);
        if (event.code === CLOSE_TOO_MANY_CONNECTIONS) {
          // Over the per-account device limit: retry at the slowest pace until another device leaves.
          this.attempts = Math.max(this.attempts, 5);
        } else if (event.code === CLOSE_INVALID_TOKEN || event.code === CLOSE_SESSION_EXPIRED) {
          this.refreshToken = true;
        }
        this.scheduleReconnect();
      };

      socket.onerror = () => {
        socket.close();
      };
    } catch {
      // Fetching the ID token fails while offline; keep retrying so sync resumes on its own.
      if (attempt !== this.connectAttempt || this.closedManually) return;
      this.callbacks.onStatusChange('disconnected', 0);
      this.scheduleReconnect();
    }
  }
}
