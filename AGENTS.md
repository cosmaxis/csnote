# Cosmaxis Lattis (csnote)

Local-first notes app: React 19 + Vite client (`App.tsx`, `components/`, `core/`, `services/`) and an Express 5 + WebSocket server (`server.ts`, `src/`) backed by PostgreSQL through Drizzle. Node.js 24.12+.

## Verify

```bash
npm run check        # typecheck, tests, production build (same as CI)
npm test             # PostgreSQL integration tests are skipped without a database
CSNOTE_TEST_POSTGRES=1 DATABASE_URL=postgresql://user:password@127.0.0.1:5432/csnote_test npm test
docker build -t csnote .
```

The PostgreSQL tests need a disposable database owned by the connecting user (they change its time zone setting and insert rows). Without Docker, `embedded-postgres` installed in a scratch directory outside the repository provides one.

## Rules that are easy to break

- `dependencies` holds only what the production server process imports; client and build packages are `devDependencies` (the runtime image installs with `--omit=dev`).
- Timestamp columns have no time zone and store UTC. Always set them from the application clock on insert; a database default (`now()`) would follow the session time zone.
- Sealed notes reach the server as a `lattis-pq-v1:` envelope only. Never send or store their title, content, summary, tags, or category in plaintext.
- Every `/api/notes` read is paged. Anything that needs the whole workspace must follow `nextCursor`.
- Read the clock outside React state updaters: they can run twice, and the `updatedAt` handed to cloud sync must be the one stored in state.
- Cloud downloads go through the shared download tracker in `App.tsx` so a note deleted during a download is not re-added from its snapshot.
- By default rate limits, OTP lockouts, and WebSocket rooms live in process memory (single-instance). `SHARED_STATE_STORE=postgres` opts into the PostgreSQL-backed shared state in `src/lib/sharedState.ts`: fixed-window shared rate counters, durable OTP lockouts, and LISTEN/NOTIFY fan-out of slim sync events (never full note bodies — receiving replicas rehydrate rows from the shared database).
- The production Content-Security-Policy lives in `src/middleware/security.ts`. A new external script, frame, or API origin must be added there, and inline scripts are not allowed.
