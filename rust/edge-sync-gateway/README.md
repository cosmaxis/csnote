# lattis-sync-gateway

Regional edge sync gateway for Cosmaxis Lattis. It is a protocol-compatible
re-implementation of the `/ws/sync` realtime hub from `server.ts` /
`src/lib/realtimeHub.ts`, built to run as regionally distributed replicas behind a TLS
proxy (e.g. Cloudflare) so note upsert / tombstone delete deltas reach connected devices
with low fan-out latency anywhere in the world.

Clients cannot tell whether they are talking to `server.ts` or to this gateway: same
endpoint shape, same frame formats, same close codes, same limits.

## What it does

- `GET /ws/sync` — the client-facing WebSocket endpoint. Firebase ID token auth (RS256
  against Google's securetoken JWKS), per-account connection caps, heartbeat, session
  expiry at token expiry — byte-compatible with the TypeScript hub.
- `POST /internal/broadcast` — server-to-server ingest endpoint. `server.ts` publishes
  `note:upserted` / `note:deleted` / `batch:anchored` deltas here with a shared bearer
  secret.
- Cross-replica fan-out over **PostgreSQL LISTEN/NOTIFY** (preferred; the project
  standardizes on PG) or, behind a cargo feature, Redis pub/sub.
- `GET /metrics` — Prometheus text exposition including the
  `lattis_sync_fanout_delivery_seconds` histogram (p50/p95/p99 via `histogram_quantile`,
  with an explicit 120ms bucket matching the p95 fan-out target).
- `GET /healthz` — stats mirroring `getStats()` in the TypeScript hub.
- Optional QUIC transport (cargo feature `quic`) carrying the same JSON protocol over
  QUIC streams; the session state machine is transport-independent, so parity is
  structural rather than tested-after-the-fact.

## The opacity invariant

Sealed notes are opaque `lattis-pq-v1:` envelopes in transit. Event payloads are carried
as **raw JSON end to end** — nothing in this crate parses into, inspects, truncates, or
logs their contents. Integration tests deliver envelopes through every relay stage and
assert both byte-identical passthrough on the wire and total absence from captured logs.

## Protocol compatibility summary

| Behavior                                   | TypeScript hub                | This gateway |
| ------------------------------------------ | ----------------------------- | ------------ |
| first frame `{type:'auth',token,deviceId}` | yes                           | yes          |
| auth timeout close                         | 4001 after 8s                 | same         |
| missing/blank token                        | 4002                          | same         |
| rejected token / malformed JSON pre-auth   | 4003                          | same         |
| session expiry at token `exp`              | 4004                          | same         |
| per-account cap (20)                       | 4008                          | same         |
| pending upgrade cap (500)                  | HTTP 503 + `Retry-After`      | same         |
| inbound text frame cap (16 KiB)            | close (1009)                  | same         |
| stalled consumer > 4 MiB buffered          | terminated, resync on reconnect | same       |
| heartbeat                                  | 30s ping, silent sweep terminates | same     |
| `{"type":"ping"}` → `{"type":"pong"}`      | yes                           | yes          |
| binary frames                              | ignored                       | ignored      |
| fan-out skips `originDeviceId`             | yes                           | yes          |
| `presence:updated` on join/leave           | yes, never crosses replicas   | same         |
| graceful shutdown                          | close 1001 all sessions       | same         |

## Cross-replica fan-out design

Aligned with the upstream `server.ts` fan-out design: the PostgreSQL channel is
`csnote_sync_fanout` and NOTIFY payloads are slim, versioned reference messages:

```json
{"v":1,"instanceId":"instance_eu1","uid":"...","type":"note:upserted","serverTime":1734652800000,"originDeviceId":"dev_x","eventId":1024}
```

NOTIFY payloads are limited to 8000 bytes while a sealed PQ envelope can be large, so
the full opaque event is written to a gateway-owned outbox table
(`lattis_sync_fanout_events`) and the reference's `eventId` locates it. Upstream uses
`noteId`/`batchId` references instead; the gateway cannot — extracting those would mean
inspecting the opaque payload, and the opacity invariant wins. Events always reach the
gateway through `POST /internal/broadcast`; slim NOTIFY messages from non-gateway
publishers (no `eventId`) are ignored rather than mis-delivered.

Receivers reconnect with backoff and run a catch-up sweep after every reconnect so
notifications lost during a connection gap are still delivered. A janitor deletes
outbox rows older than `LATTIS_SYNC_BUS_OUTBOX_RETENTION_SECS` (default 120s). Following
the organization database rules, `created_at` is a timestamp without time zone written
from the application clock in UTC — never a database `now()` default.

## Configuration

All configuration is environment-driven:

| Variable | Default | Meaning |
| --- | --- | --- |
| `LATTIS_SYNC_FIREBASE_PROJECT_ID` | — (required) | expected `aud` / tail of expected `iss` |
| `LATTIS_SYNC_LISTEN` | `0.0.0.0:8787` | public HTTP/WS listener |
| `LATTIS_SYNC_JWKS_URL` | Google securetoken JWKS | override for tests only |
| `LATTIS_SYNC_INGEST_SECRET` | unset (ingest disabled) | bearer secret for `/internal/broadcast` |
| `LATTIS_SYNC_BUS` | `memory` | `memory` \| `postgres` \| `redis` (feature) |
| `LATTIS_SYNC_DATABASE_URL` / `DATABASE_URL` | — | required for `postgres` bus |
| `LATTIS_SYNC_REDIS_URL` | — | required for `redis` bus |
| `LATTIS_SYNC_INSTANCE_ID` | random per boot | identity in bus messages (self-skip) |
| `LATTIS_SYNC_METRICS_LISTEN` | unset | dedicated `/metrics`+`/healthz` listener |
| `LATTIS_SYNC_MAX_INGEST_BODY_BYTES` | `4194304` | ingest POST body cap |
| `LATTIS_SYNC_BUS_OUTBOX_RETENTION_SECS` | `120` | PG outbox row retention |
| `LATTIS_SYNC_AUTH_TIMEOUT_MS` | `8000` | close 4001 after this |
| `LATTIS_SYNC_HEARTBEAT_INTERVAL_MS` | `30000` | heartbeat sweep interval |
| `LATTIS_SYNC_MAX_CONNECTIONS_PER_USER` | `20` | per-account device cap |
| `LATTIS_SYNC_MAX_PENDING_CONNECTIONS` | `500` | unauthenticated upgrade cap |
| `LATTIS_SYNC_MAX_BUFFERED_BYTES` | `4194304` | per-connection stalled-consumer budget |
| `LATTIS_SYNC_QUIC_LISTEN` | unset (feature `quic`) | e.g. `0.0.0.0:8788` UDP |
| `LATTIS_SYNC_QUIC_CERT_PEM` / `LATTIS_SYNC_QUIC_KEY_PEM` | — | TLS cert/key for QUIC |
| `RUST_LOG` | `info` | tracing filter |

## Building and running

```bash
cargo build --release
cargo test                                 # full integration suite, no external services needed
cargo check --all-features                 # quic + redis-bus compile checks

LATTIS_SYNC_FIREBASE_PROJECT_ID=model-augury-510904-q0 \
LATTIS_SYNC_INGEST_SECRET=... \
LATTIS_SYNC_BUS=postgres \
LATTIS_SYNC_DATABASE_URL=postgresql://... \
./target/release/lattis-sync-gateway
```

Docker:

```bash
docker build -t lattis-sync-gateway .
docker run -p 8787:8787 --env-file .env lattis-sync-gateway
```

See `DEPLOYMENT.md` for the regional topology, TLS proxy guidance, and the `server.ts`
integration contract.
