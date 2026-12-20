# Deploying the Lattis edge sync gateway

This guide covers running `lattis-sync-gateway` as regional replicas in front of the
primary Lattis API server (`server.ts`). It assumes familiarity with the existing single
instance deployment; nothing here changes how `server.ts` itself runs.

## Architecture

```
                     ┌────────────────────────────────────────────┐
                     │             PostgreSQL (shared)            │
                     │      channel: csnote_sync_fanout           │
                     └───────▲──────────────────────▲─────────────┘
                             │ LISTEN/NOTIFY        │
        ┌────────────────────┴───┐              ┌───┴────────────────────┐
        │  gateway (eu-west-1)   │              │  gateway (us-east-1)   │
        │  /ws/sync  /internal/* │              │  /ws/sync  /internal/* │
        └──────────▲─────────────┘              └───────────▲────────────┘
                   │                                        │
              devices in EU                            devices in US
```

- **Clients** connect to their nearest gateway's `/ws/sync` exactly as they would to the
  origin server — the protocol is byte-compatible, no client change is required beyond
  the endpoint URL.
- **The API server** publishes every note upsert / tombstone delete / batch anchor delta
  to every regional gateway with `POST /internal/broadcast` (see the integration
  contract below). A write in region A reaches devices in region B through
  ingest → local fan-out → PG LISTEN/NOTIFY → remote fan-out.
- **PostgreSQL** is the cross-replica relay. The gateway owns exactly one table
  (`lattis_sync_fanout_events`, a transient outbox) and LISTENs on
  `csnote_sync_fanout` — the same channel the upstream server.ts fan-out design uses,
  with the same slim versioned reference message shape (`{v, instanceId, uid, type,
  serverTime, originDeviceId}`, plus the gateway's `eventId` outbox reference).

## TLS termination and proxying (Cloudflare or equivalent)

The gateway speaks plain HTTP/WebSocket and trusts the proxy for TLS. Requirements:

1. **WebSocket support** — enable WebSocket proxying (on by default in Cloudflare).
2. **Idle timeouts must exceed the heartbeat** — the gateway pings every 30s
   (`LATTIS_SYNC_HEARTBEAT_INTERVAL_MS`), so any proxy idle timeout ≥ ~60s is safe.
   Cloudflare's default is fine.
3. **No response buffering on `/ws/sync`** — it is a streaming upgrade; standard for
   WS-aware proxies.
4. **Ingress paths**:
   - `/ws/sync` — public, client-facing.
   - `/metrics`, `/healthz`, `/internal/broadcast` — **must not be publicly reachable**.
     Either block them at the proxy (recommended: allowlist `/ws/sync` only) or bind
     them to a dedicated listener with `LATTIS_SYNC_METRICS_LISTEN` (metrics/health)
     and keep ingest behind network-level controls in addition to the bearer secret.
5. **No caching** of any gateway response.

QUIC (feature `quic`) needs UDP passthrough; most L7 proxies do not forward raw QUIC to
arbitrary origins, so the QUIC endpoint is practical only with direct UDP exposure or a
UDP-capable load balancer. The WebSocket transport is the primary path; QUIC is
strictly additive.

## Regional rollout recipe

Per region:

```bash
docker run -d --name lattis-sync-eu \
  -p 8787:8787 \
  -e LATTIS_SYNC_FIREBASE_PROJECT_ID=model-augury-510904-q0 \
  -e LATTIS_SYNC_INGEST_SECRET=<shared-secret> \
  -e LATTIS_SYNC_INSTANCE_ID=eu-west-1-a \
  -e LATTIS_SYNC_BUS=postgres \
  -e LATTIS_SYNC_DATABASE_URL=postgresql://lattis_sync@db.internal/lattis \
  lattis-sync-gateway
```

Notes:

- `LATTIS_SYNC_INSTANCE_ID` must be unique per replica and stable across restarts if you
  want clean self-skip behavior after failover (a random id per boot is safe but
  noisier).
- The PG role needs `SELECT/INSERT/DELETE` on `lattis_sync_fanout_events` and LISTEN
  privileges (granted by default in PostgreSQL). The gateway creates the table and its
  index idempotently on boot; if you prefer migrations-only schema management, create it
  ahead of time and the boot-time `CREATE TABLE IF NOT EXISTS` becomes a no-op.
- Outbox rows are transient (janitor deletes anything older than
  `LATTIS_SYNC_BUS_OUTBOX_RETENTION_SECS`, default 120s). The table must never hold
  long-lived data; do not back it up.
- `created_at` is a timestamp without time zone written from the application clock in
  UTC, per the organization database rules — do not add a database default.

## The server.ts integration contract

For every mutation that currently calls `hub.broadcast*` in `server.ts`, additionally
POST to each configured regional gateway:

```
POST /internal/broadcast
Authorization: Bearer <LATTIS_SYNC_INGEST_SECRET>
Content-Type: application/json

{
  "uid": "<firebase uid>",
  "event": {
    "type": "note:upserted",            // or note:deleted / batch:anchored
    "originDeviceId": "<x-lattis-device-id header, if any>",
    "payload": { ...opaque note/batch payload... },
    "serverTime": 1734652800000          // optional; the gateway fills it when omitted/0
  }
}
```

Responses: `200` with `{"ok":true,"delivered":N,"relayed":true}`; `502` when the
cross-replica relay is down — **retry with backoff**, clients tolerate duplicate events
(upserts are version-checked, deletes are idempotent). `400` means the request itself is
malformed — do not retry unchanged. `401` means the secret is wrong. `403` means ingest
is disabled on that gateway.

Presence events are generated inside each replica (join/leave) and must never be
ingested — `presence:updated` is rejected with 400.

Sealed notes are opaque `lattis-pq-v1:` envelopes end to end. The gateway never inspects
or logs payload contents; do not log them in the publisher either.

## Scaling limits (mirroring the TypeScript hub)

| Limit | Default | Tuning |
| --- | --- | --- |
| connections per account | 20 | `LATTIS_SYNC_MAX_CONNECTIONS_PER_USER` |
| pending (unauthenticated) sockets | 500 | `LATTIS_SYNC_MAX_PENDING_CONNECTIONS` |
| per-connection buffered bytes | 4 MiB | `LATTIS_SYNC_MAX_BUFFERED_BYTES` |
| inbound frame size | 16 KiB | fixed by protocol |
| heartbeat interval | 30 s | `LATTIS_SYNC_HEARTBEAT_INTERVAL_MS` |
| auth timeout | 8 s | `LATTIS_SYNC_AUTH_TIMEOUT_MS` |

Connections are cheap (one task + one small mpsc queue each); a single replica handles
tens of thousands of connections within default memory. The practical ceiling is the
proxy in front.

## Observability

- `GET /metrics` — Prometheus. Key series:
  - `lattis_sync_fanout_delivery_seconds` — histogram, fan-out start → bytes written to
    the client socket. Alert on p95 vs the 120ms target:
    `histogram_quantile(0.95, rate(lattis_sync_fanout_delivery_seconds_bucket[5m]))`.
  - `lattis_sync_connections` / `lattis_sync_active_rooms` /
    `lattis_sync_pending_connections` — capacity gauges.
  - `lattis_sync_auth_rejections_total{reason}` — abuse signal.
  - `lattis_sync_connections_terminated_total{reason}` — stalled consumers /
    unresponsive clients.
  - `lattis_sync_bus_messages_total{direction,bus}` — relay health.
- `GET /healthz` — JSON stats mirroring the TypeScript hub's `getStats()`; suitable for
  load-balancer health checks. The Docker image's HEALTHCHECK uses
  `lattis-sync-gateway --healthcheck`.

## Failure behavior

- **PG bus down**: ingest answers 502 (publisher retries). Local fan-out still works;
  cross-region delivery resumes when the relay reconnects. The relay performs a catch-up
  sweep after every reconnect, so notifications lost in a reconnect gap are recovered
  from the outbox.
- **Gateway down**: clients reconnect with backoff (existing `services/realtimeSync.ts`
  behavior) to whatever endpoint DNS/the proxy resolves; they tolerate duplicate events
  and resync missed notes through REST.
- **Clock skew**: token `exp` is enforced strictly like firebase-admin; `iat` tolerates
  5 minutes of skew. Fan-out correctness does not depend on replica clocks.
