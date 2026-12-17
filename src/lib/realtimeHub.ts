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

interface AuthenticatedSocket {
  ws: WebSocket;
  uid: string;
  deviceId: string;
  connectedAt: number;
}

/**
 * Server-authoritative real-time multi-device WebSocket sync hub (`/ws/sync`).
 * Uses `noServer: true` so it cleanly shares port 3000 without intercepting Vite HMR upgrades.
 */
export class RealtimeSyncHub {
  private readonly wss: WebSocketServer;
  private readonly rooms = new Map<string, Set<AuthenticatedSocket>>();

  constructor() {
    this.wss = new WebSocketServer({ noServer: true, maxPayload: 256 * 1024 });
    this.wss.on('connection', (ws) => this.handleConnection(ws));
  }

  public attachToHttpServer(httpServer: http.Server): void {
    httpServer.on('upgrade', (req: http.IncomingMessage, socket: Duplex, head: Buffer) => {
      const reqUrl = req.url || '';
      const pathname = reqUrl.split('?')[0];
      if (pathname !== '/ws/sync') {
        // Leave all other upgrade paths (e.g., Vite HMR) untouched
        return;
      }

      this.wss.handleUpgrade(req, socket, head, (ws) => {
        this.wss.emit('connection', ws, req);
      });
    });
  }

  private handleConnection(ws: WebSocket): void {
    let client: AuthenticatedSocket | null = null;

    // Require Firebase ID token authentication within 8 seconds
    const authTimeout = setTimeout(() => {
      if (!client && ws.readyState === WebSocket.OPEN) {
        ws.close(4001, 'Authentication timeout');
      }
    }, 8000);

    ws.on('message', async (raw) => {
      try {
        const msg = JSON.parse(String(raw)) as {
          type?: string;
          token?: string;
          deviceId?: string;
        };

        if (msg.type === 'ping') {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: 'pong', serverTime: Date.now() }));
          }
          return;
        }

        if (msg.type === 'auth' && !client) {
          if (typeof msg.token !== 'string' || !msg.token.trim()) {
            ws.close(4002, 'Missing auth token');
            return;
          }

          const decoded = await adminAuth.verifyIdToken(msg.token.trim());
          clearTimeout(authTimeout);

          const deviceId =
            typeof msg.deviceId === 'string' && msg.deviceId.trim()
              ? msg.deviceId.trim().slice(0, 64)
              : `dev_${Math.random().toString(36).slice(2, 10)}`;

          client = {
            ws,
            uid: decoded.uid,
            deviceId,
            connectedAt: Date.now(),
          };

          let room = this.rooms.get(decoded.uid);
          if (!room) {
            room = new Set();
            this.rooms.set(decoded.uid, room);
          }
          room.add(client);

          ws.send(
            JSON.stringify({
              type: 'sync:ready',
              uid: decoded.uid,
              deviceId,
              connectedDevices: room.size,
              serverTime: Date.now(),
            })
          );

          this.broadcastToUser(decoded.uid, {
            type: 'presence:updated',
            originDeviceId: deviceId,
            payload: { connectedDevices: room.size },
            serverTime: Date.now(),
          });
        }
      } catch {
        clearTimeout(authTimeout);
        if (ws.readyState === WebSocket.OPEN) {
          ws.close(4003, 'Invalid authentication token');
        }
      }
    });

    ws.on('close', () => {
      clearTimeout(authTimeout);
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

  public broadcastToUser(uid: string, event: SyncBroadcastEvent): void {
    const room = this.rooms.get(uid);
    if (!room || room.size === 0) return;

    const encoded = JSON.stringify(event);
    for (const member of room) {
      if (event.originDeviceId && member.deviceId === event.originDeviceId) {
        continue;
      }
      if (member.ws.readyState === WebSocket.OPEN) {
        member.ws.send(encoded);
      }
    }
  }

  public getStats(): { activeRooms: number; totalConnections: number } {
    let totalConnections = 0;
    for (const room of this.rooms.values()) {
      totalConnections += room.size;
    }
    return { activeRooms: this.rooms.size, totalConnections };
  }

  public closeAll(): void {
    for (const room of this.rooms.values()) {
      for (const member of room) {
        member.ws.close(1001, 'Server shutting down');
      }
    }
    this.rooms.clear();
    this.wss.close();
  }
}
