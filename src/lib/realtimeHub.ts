import type http from 'http';
import type { Duplex } from 'stream';
import { WebSocketServer, WebSocket } from 'ws';
import { adminAuth } from './firebase-admin.ts';

export interface SyncBroadcastEvent {
  type: 'note:upserted' | 'note:deleted' | 'batch:anchored' | 'presence:updated';
  originDeviceId?: string;
  payload: unknown;
  serverTime: number;
}

export interface VerifiedSyncIdentity {
  uid: string;
  /** Token expiry in seconds since the Unix epoch. */
  exp?: number;
}

/**
 * Slim cross-replica sync event for the shared fan-out bus (PostgreSQL NOTIFY payloads are
 * capped near 8 kB, so full note bodies never ride the bus). Receiving replicas rehydrate the
 * referenced row from the shared database before broadcasting to their local sockets.
 * Presence events stay replica-local: a correct multi-replica device count needs a shared
 * registry, which this intentionally does not attempt.
 */
export interface SyncFanoutMessage {
  v: 1;
  instanceId: string;
  uid: string;
  type: SyncBroadcastEvent['type'];
  originDeviceId?: string;
  serverTime: number;
  noteId?: string;
  batchId?: string;
}

export interface SyncFanoutBus {
  readonly instanceId: string;
  publish(message: SyncFanoutMessage): Promise<unknown>;
  subscribe(handler: (message: SyncFanoutMessage) => void | Promise<void>): void;
  /** Release the listener connection; called by closeAll so shutdown does not hang. */
  close?: () => Promise<unknown>;
}

export interface SyncFanoutResolvers {
  resolveNote?: (uid: string, noteId: string) => Promise<unknown | null>;
  resolveBatch?: (uid: string, batchId: string) => Promise<unknown | null>;
}

/** Maps a broadcast event to its slim fan-out form, or null when the event must not fan out. */
export function toFanoutMessage(
  instanceId: string,
  uid: string,
  event: SyncBroadcastEvent
): SyncFanoutMessage | null {
  const base = {
    v: 1 as const,
    instanceId,
    uid,
    type: event.type,
    originDeviceId: event.originDeviceId,
    serverTime: event.serverTime,
  };
  const payload = event.payload as Record<string, unknown> | null;
  switch (event.type) {
    case 'note:upserted':
    case 'note:deleted': {
      const noteId = typeof payload?.id === 'string' ? payload.id : '';
      return noteId ? { ...base, noteId } : null;
    }
    case 'batch:anchored': {
      const batchId = typeof payload?.batchId === 'string' ? payload.batchId : '';
      return batchId ? { ...base, batchId } : null;
    }
    default:
      return null;
  }
}

export interface RealtimeSyncHubOptions {
  verifyIdToken?: (token: string) => Promise<VerifiedSyncIdentity>;
  authTimeoutMs?: number;
  heartbeatIntervalMs?: number;
  maxConnectionsPerUser?: number;
  maxPendingConnections?: number;
  maxBufferedBytes?: number;
}

interface AuthenticatedSocket {
  ws: WebSocket;
  uid: string;
  deviceId: string;
  connectedAt: number;
}

export const SYNC_CLOSE_CODES = {
  authTimeout: 4001,
  missingToken: 4002,
  invalidToken: 4003,
  sessionExpired: 4004,
  tooManyConnections: 4008,
} as const;

const MAX_TIMER_DELAY_MS = 2 ** 31 - 1;

/**
 * Server-authoritative real-time multi-device WebSocket sync hub (`/ws/sync`).
 * Uses `noServer: true` so it cleanly shares port 3000 without intercepting Vite HMR upgrades.
 */
export class RealtimeSyncHub {
  private readonly wss: WebSocketServer;
  private readonly rooms = new Map<string, Set<AuthenticatedSocket>>();
  private readonly pending = new Set<WebSocket>();
  private readonly responsive = new WeakSet<WebSocket>();
  private readonly heartbeat: ReturnType<typeof setInterval>;
  private readonly verifyIdToken: (token: string) => Promise<VerifiedSyncIdentity>;
  private readonly authTimeoutMs: number;
  private readonly maxConnectionsPerUser: number;
  private readonly maxPendingConnections: number;
  private readonly maxBufferedBytes: number;
  private fanoutBus?: SyncFanoutBus;
  private fanoutResolvers: SyncFanoutResolvers = {};
  /**
   * Fan-out messages for one user are processed strictly in arrival order. Without this, a
   * delete arriving after an upsert would broadcast first (it needs no database hydration),
   * and the stale hydrated upsert would resurrect the note on receiving clients.
   */
  private readonly fanoutQueues = new Map<string, Promise<void>>();

  constructor(options: RealtimeSyncHubOptions = {}) {
    this.verifyIdToken = options.verifyIdToken ?? ((token) => adminAuth.verifyIdToken(token));
    this.authTimeoutMs = options.authTimeoutMs ?? 8000;
    this.maxConnectionsPerUser = options.maxConnectionsPerUser ?? 20;
    this.maxPendingConnections = options.maxPendingConnections ?? 500;
    this.maxBufferedBytes = options.maxBufferedBytes ?? 4 * 1024 * 1024;

    // Clients only send auth and ping frames, so anything larger is hostile.
    this.wss = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 });
    this.wss.on('connection', (ws) => this.handleConnection(ws));

    this.heartbeat = setInterval(
      () => this.dropUnresponsiveSockets(),
      options.heartbeatIntervalMs ?? 30_000
    );
    this.heartbeat.unref();
  }

  /**
   * `exclusive` closes upgrade requests for any other path. Nothing else would ever answer them,
   * so each one would otherwise hold a socket open for as long as the client liked.
   */
  public attachToHttpServer(httpServer: http.Server, options: { exclusive?: boolean } = {}): void {
    httpServer.on('upgrade', (req: http.IncomingMessage, socket: Duplex, head: Buffer) => {
      const reqUrl = req.url || '';
      const pathname = reqUrl.split('?')[0];
      if (pathname !== '/ws/sync') {
        // Leave all other upgrade paths (e.g., Vite HMR) untouched
        if (options.exclusive) socket.destroy();
        return;
      }

      if (this.pending.size >= this.maxPendingConnections) {
        socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nRetry-After: 5\r\n\r\n');
        return;
      }

      this.wss.handleUpgrade(req, socket, head, (ws) => {
        this.wss.emit('connection', ws, req);
      });
    });
  }

  private handleConnection(ws: WebSocket): void {
    let client: AuthenticatedSocket | null = null;
    let authenticating = false;
    let expiryTimer: ReturnType<typeof setTimeout> | undefined;

    this.pending.add(ws);
    this.responsive.add(ws);

    // Require Firebase ID token authentication within the auth timeout (8 seconds by default)
    const authTimeout = setTimeout(() => {
      if (!client) ws.close(SYNC_CLOSE_CODES.authTimeout, 'Authentication timeout');
    }, this.authTimeoutMs);

    // Without a listener, a protocol violation (oversized or malformed frame) is thrown as an
    // uncaught exception and takes the whole process down.
    ws.on('error', () => ws.terminate());
    ws.on('pong', () => this.responsive.add(ws));

    const authenticate = async (token: string, rawDeviceId: unknown) => {
      let identity: VerifiedSyncIdentity;
      try {
        identity = await this.verifyIdToken(token);
      } catch {
        ws.close(SYNC_CLOSE_CODES.invalidToken, 'Invalid authentication token');
        return;
      }
      clearTimeout(authTimeout);
      if (ws.readyState !== WebSocket.OPEN) return;

      const expiresInMs =
        typeof identity.exp === 'number' ? identity.exp * 1000 - Date.now() : undefined;
      if (expiresInMs !== undefined && expiresInMs <= 0) {
        ws.close(SYNC_CLOSE_CODES.sessionExpired, 'Session expired');
        return;
      }

      let room = this.rooms.get(identity.uid);
      if (room && room.size >= this.maxConnectionsPerUser) {
        ws.close(SYNC_CLOSE_CODES.tooManyConnections, 'Too many connections');
        return;
      }
      if (!room) {
        room = new Set();
        this.rooms.set(identity.uid, room);
      }

      const deviceId =
        typeof rawDeviceId === 'string' && rawDeviceId.trim()
          ? rawDeviceId.trim().slice(0, 64)
          : `dev_${Math.random().toString(36).slice(2, 10)}`;

      client = { ws, uid: identity.uid, deviceId, connectedAt: Date.now() };
      this.pending.delete(ws);
      room.add(client);

      if (expiresInMs !== undefined) {
        // A connection must not outlive the ID token that authorized it.
        expiryTimer = setTimeout(
          () => ws.close(SYNC_CLOSE_CODES.sessionExpired, 'Session expired'),
          Math.min(expiresInMs, MAX_TIMER_DELAY_MS)
        );
        expiryTimer.unref();
      }

      ws.send(
        JSON.stringify({
          type: 'sync:ready',
          uid: identity.uid,
          deviceId,
          connectedDevices: room.size,
          serverTime: Date.now(),
        })
      );

      this.broadcastToUser(identity.uid, {
        type: 'presence:updated',
        originDeviceId: deviceId,
        payload: { connectedDevices: room.size },
        serverTime: Date.now(),
      });
    };

    ws.on('message', (raw, isBinary) => {
      this.responsive.add(ws);
      if (isBinary) return;

      let msg: { type?: unknown; token?: unknown; deviceId?: unknown };
      try {
        msg = JSON.parse(String(raw));
      } catch {
        if (!client) ws.close(SYNC_CLOSE_CODES.invalidToken, 'Invalid authentication token');
        return;
      }
      if (!msg || typeof msg !== 'object') return;

      if (msg.type === 'ping') {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'pong', serverTime: Date.now() }));
        }
        return;
      }

      if (msg.type === 'auth' && !client && !authenticating) {
        if (typeof msg.token !== 'string' || !msg.token.trim()) {
          ws.close(SYNC_CLOSE_CODES.missingToken, 'Missing auth token');
          return;
        }
        authenticating = true;
        void authenticate(msg.token.trim(), msg.deviceId);
      }
    });

    ws.on('close', () => {
      clearTimeout(authTimeout);
      clearTimeout(expiryTimer);
      this.pending.delete(ws);
      if (!client) return;
      const room = this.rooms.get(client.uid);
      if (room) {
        room.delete(client);
        if (room.size === 0) {
          this.rooms.delete(client.uid);
        } else {
          this.broadcastToUser(client.uid, {
            type: 'presence:updated',
            originDeviceId: client.deviceId,
            payload: { connectedDevices: room.size },
            serverTime: Date.now(),
          });
        }
      }
    });
  }

  private dropUnresponsiveSockets(): void {
    for (const ws of this.wss.clients) {
      if (!this.responsive.has(ws)) {
        ws.terminate();
        continue;
      }
      this.responsive.delete(ws);
      if (ws.readyState === WebSocket.OPEN) ws.ping();
    }
  }

  /**
   * Attaches the shared fan-out bus so devices connected to other replicas receive each
   * other's note and batch events. Publish failures are logged and swallowed: local delivery
   * already happened, and the affected devices resync on their next pull.
   */
  public attachFanoutBus(bus: SyncFanoutBus, resolvers: SyncFanoutResolvers = {}): void {
    this.fanoutBus = bus;
    this.fanoutResolvers = resolvers;
    bus.subscribe((message) => {
      if (typeof message?.uid !== 'string' || !message.uid) return;
      const queued = (this.fanoutQueues.get(message.uid) ?? Promise.resolve()).then(() =>
        this.handleFanoutMessage(message)
      );
      // The queue entry stores a settle-swallowing version so one failed resolution cannot
      // poison later events for the same user; the map entry drops only when the chain has
      // drained (identity check — a later message may already have extended it).
      const chain = queued.catch((err) => console.error('Realtime fan-out handling failed:', err));
      this.fanoutQueues.set(message.uid, chain);
      void chain.finally(() => {
        if (this.fanoutQueues.get(message.uid) === chain) {
          this.fanoutQueues.delete(message.uid);
        }
      });
    });
  }

  private async handleFanoutMessage(message: SyncFanoutMessage): Promise<void> {
    try {
      if (!this.fanoutBus || message.instanceId === this.fanoutBus.instanceId) return;
      if (message.v !== 1 || typeof message.uid !== 'string' || !message.uid) return;

      let payload: unknown;
      if (message.type === 'note:upserted') {
        if (!message.noteId || !this.fanoutResolvers.resolveNote) return;
        payload = await this.fanoutResolvers.resolveNote(message.uid, message.noteId);
        if (payload === null || payload === undefined) return;
      } else if (message.type === 'note:deleted') {
        if (!message.noteId) return;
        payload = { id: message.noteId };
      } else if (message.type === 'batch:anchored') {
        if (!message.batchId || !this.fanoutResolvers.resolveBatch) return;
        payload = await this.fanoutResolvers.resolveBatch(message.uid, message.batchId);
        if (payload === null || payload === undefined) return;
      } else {
        return;
      }

      this.broadcastToUserInternal(message.uid, {
        type: message.type,
        originDeviceId: message.originDeviceId,
        payload,
        serverTime: message.serverTime,
      }, false);
    } catch (err) {
      console.error('Realtime fan-out handling failed:', err);
    }
  }

  public broadcastToUser(uid: string, event: SyncBroadcastEvent): void {
    this.broadcastToUserInternal(uid, event, true);
  }

  private broadcastToUserInternal(uid: string, event: SyncBroadcastEvent, publish: boolean): void {
    // Publish regardless of local room occupancy: other replicas may hold this user's sockets
    // even when none are attached here.
    if (publish && this.fanoutBus) {
      const message = toFanoutMessage(this.fanoutBus.instanceId, uid, event);
      if (message) {
        void this.fanoutBus
          .publish(message)
          .catch((err) => console.error('Realtime fan-out publish failed:', err));
      }
    }

    const room = this.rooms.get(uid);
    if (!room || room.size === 0) return;

    const encoded = JSON.stringify(event);
    for (const member of room) {
      if (event.originDeviceId && member.deviceId === event.originDeviceId) {
        continue;
      }
      if (member.ws.readyState !== WebSocket.OPEN) continue;
      // A stalled consumer must not buffer every later event in server memory; it resyncs on reconnect.
      if (member.ws.bufferedAmount > this.maxBufferedBytes) {
        member.ws.terminate();
        continue;
      }
      member.ws.send(encoded, (err) => {
        if (err) member.ws.terminate();
      });
    }
  }

  public getStats(): { activeRooms: number; totalConnections: number; pendingConnections: number } {
    let totalConnections = 0;
    for (const room of this.rooms.values()) {
      totalConnections += room.size;
    }
    return {
      activeRooms: this.rooms.size,
      totalConnections,
      pendingConnections: this.pending.size,
    };
  }

  public closeAll(): void {
    clearInterval(this.heartbeat);
    if (this.fanoutBus?.close) {
      void this.fanoutBus.close().catch((err) => console.error('Sync fan-out bus close failed:', err));
    }
    for (const ws of this.wss.clients) {
      ws.close(1001, 'Server shutting down');
    }
    this.rooms.clear();
    this.pending.clear();
    this.wss.close();
  }
}
