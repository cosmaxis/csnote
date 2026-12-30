<div align="center">

# Cosmaxis Lattis

**Post-quantum knowledge engine · Sub-5ms local search · Approval-first AI · Starknet integrity**

[![Phase 1](https://img.shields.io/badge/Phase_1-Production_Ready-22c55e?style=flat-square)](#roadmap)
[![PQ Crypto](https://img.shields.io/badge/Crypto-ML--KEM--768_%2B_SLH--DSA-10b981?style=flat-square)](#security--cryptography)
[![Database](https://img.shields.io/badge/DB-Cloud_SQL_PostgreSQL_%2B_R2-3b82f6?style=flat-square)](#architecture)
[![Starknet](https://img.shields.io/badge/Starknet-Sepolia_Live_RPC-8b5cf6?style=flat-square)](#roadmap)
[![CI](https://github.com/cosmaxis/csnote/actions/workflows/ci.yml/badge.svg)](https://github.com/cosmaxis/csnote/actions/workflows/ci.yml)

[Features](#features) · [Architecture](#architecture) · [Quick Start](#quick-start) · [Deployment](#deployment) · [Shortcuts](#shortcuts--interactions) · [API](#api) · [Roadmap](#roadmap)

</div>

---

## Features

| Area | Capability |
|---|---|
| **Memory Dashboard** | Activity timeline (Today / Yesterday / Earlier), 7-day pulse, *Where You Left Off* anchor, Action-First Triage, drag-and-drop category folders |
| **Smart View & Editor** | Auto-renders Markdown headings, clickable checklists, bold/links + **fence-free code auto-detection** (Rust, Cairo, SQL, Python, TS, JSON, Bash). **Cursor-style inline `Tab` ghost autocomplete** in Write mode (`0px` shift) |
| **Fast UX** | **Highlight-to-Copy** + `+ Task` popover, **Right-Click menus** (tags, notes, categories), icon category picker, drag-to-reorder & drag-to-file, dark/light themes |
| **Lattis Search (`⌘K`)** | In-memory hybrid engine (`< 5ms`): Prefix Trie + Inverted Index + Trigrams + BM25F + typo tolerance + operators (`cat:`, `tag:`, `is:pinned`, `pq:sealed`, `status:raw`) |
| **AI Review Inbox** | Zero silent edits — inline diff, retry/refine with custom instruction, field checkboxes, one-click **Approve All** + **Undo**. Guided **AI Setup dialog**: admin-gated **Cosmaxis Managed AI** (OmniRoute / Gemini), **BYOK/BYOP** (OpenAI, Anthropic, OpenRouter, custom OpenAI-compatible endpoint), or **100% AI Off** |
| **PQ Vault & Sharing** | Client-side **NIST FIPS 203 ML-KEM-768 + FIPS 205 SLH-DSA + AES-256-GCM** sealing, Starknet Merkle root batching & 1-bit tamper check, **6-digit OTP** encrypted note sharing |
| **Cloud & Real-Time** | Google Auth, **Cloud SQL PostgreSQL** (`Drizzle ORM`), **WebSocket sync (`/ws/sync`)**, Cloudflare R2 / S3 blob tiering (`>16KB`) |

---

## Architecture

<details open>
<summary><b>System Diagram (Click to toggle)</b></summary>

```mermaid
flowchart LR
  subgraph Client["Local-First Web Client (React 19 + Vite)"]
    UI["Memory Deck · Smart View · AI Inbox"]
    Search["Lattis Search (<5ms BM25F + Fuzzy)"]
    PQ["PQ Vault (ML-KEM-768 + SLH-DSA + AES-256-GCM)"]
  end

  subgraph Server["Express API & Real-Time Gateway (server.ts)"]
    API["/api/notes · /api/shares · /api/ai/* · /api/starknet/*"]
    WS["WebSocket Sync (/ws/sync)"]
  end

  subgraph Infra["Persistence · AI · Web3"]
    PG[("Cloud SQL PostgreSQL\n(Drizzle ORM)")]
    R2[("R2 / S3 Blob Tier\n(>16KB ciphertexts)")]
    AI["OmniRoute / Gemini / BYOK"]
    STRK["Starknet Sepolia RPC\n(Merkle Roots & STRK)"]
  end

  UI --> Search
  UI --> PQ
  PQ -->|"Encrypted payloads"| API
  UI <-->|"Live deltas"| WS
  API --> PG
  API --> R2
  API -->|"Stateless"| AI
  API --> STRK
```

</details>

---

## Quick Start

Requires Node.js 24.12 or newer.

```bash
npm install
npm run dev          # Express + Vite + WebSocket on http://localhost:3000
```

The first launch seeds a single pinned **Welcome to Cosmaxis Lattis** note with a quick-start checklist; if it is still untouched when the first cloud sync downloads your workspace, it is dropped instead of merged.

| Command | Action |
|---|---|
| `npm run dev` | Start full-stack server + client with hot reload (`:3000`) |
| `npm run build` | Production bundle (`dist/`) |
| `npm start` | Serve the built app in production mode (requires `npm run build`) |
| `npm run lint` | Strict TypeScript check (`tsc --noEmit`) |
| `npm test` | Unit and API tests; PostgreSQL integration tests are skipped unless a database is supplied |
| `npm run check` | Typecheck, tests, and production build (what CI runs) |
| `npm run db:migrate` | Apply Drizzle migrations to the configured database |

PostgreSQL integration tests run against a disposable database owned by the connecting user:

```bash
CSNOTE_TEST_POSTGRES=1 DATABASE_URL=postgresql://user:password@127.0.0.1:5432/csnote_test npm test
```

<details>
<summary><b>Environment Variables (<code>.env.example</code>)</b></summary>

```env
# PostgreSQL (DATABASE_URL, or SQL_HOST + SQL_DB_NAME + SQL_USER + SQL_PASSWORD); SQL_SSL=require for TLS
DATABASE_URL=

# Set to 1 behind a single reverse proxy so rate limits use the real client address
TRUST_PROXY=false

# Origins allowed to embed the app in an iframe in production (default 'self')
FRAME_ANCESTORS=

# AI Providers (server-side only — never exposed to browser)
OMNIROUTE_API_KEY=
GEMINI_API_KEY=

# Comma-separated verified-email allowlist for admin-only Cosmaxis Managed AI
# (unset = built-in default owner; empty = disabled for every account)
COSMAXIS_ADMIN_EMAILS=

# Optional Starknet Sepolia custom JSON-RPC endpoint
STARKNET_SEPOLIA_RPC_URL=

# SNIP-29 paymaster proxy (server-side only, never exposed to the browser)
STARKNET_PAYMASTER_SEPOLIA_URL=
STARKNET_PAYMASTER_SEPOLIA_API_KEY=
STARKNET_PAYMASTER_MAINNET_URL=
STARKNET_PAYMASTER_MAINNET_API_KEY=
STARKNET_PAYMASTER_ALLOWED_HOSTS=
STARKNET_SEPOLIA_REGISTRY_ADDRESS=
STARKNET_MAINNET_REGISTRY_ADDRESS=

# Optional Cloudflare R2 / S3 object storage (>16KB note blob tiering)
R2_ENDPOINT=
R2_BUCKET=
R2_REGION=auto
R2_ACCESS_KEY_ID=
R2_SECRET_ACCESS_KEY=
```

</details>

---

## Deployment

The server is a single Node.js process that serves the API, the WebSocket sync endpoint, and the built client.

```bash
docker build -t csnote .
docker run --rm --env-file .env csnote npm run db:migrate    # apply migrations before each release
docker run -d --env-file .env -p 3000:3000 csnote
```

- **Configuration**: provide the variables from `.env.example` through the environment. Keep secrets out of the image and out of Git.
- **Database**: PostgreSQL is required for accounts, sync, and OTP shares. Run `npm run db:migrate` as a release step; the server does not migrate at startup. Back up the database: it is the only server-side copy of synced notes.
- **Health checks**: `GET /api/health/live` reports that the process is up. `GET /api/health` also checks PostgreSQL and returns `503` while the database is unreachable; use it for readiness.
- **Reverse proxy**: terminate TLS in front of the app, forward WebSocket upgrades for `/ws/sync`, and set `TRUST_PROXY` to the number of proxy hops. Without it, every user behind the proxy shares one rate-limit budget. The app does not compress responses; enable gzip or Brotli at the proxy or CDN.
- **Sign-in**: add the public hostname to the Firebase project's authorized domains, or Google sign-in fails with `auth/unauthorized-domain`.
- **Embedding**: production responses send a Content-Security-Policy that only allows same-origin framing. Set `FRAME_ANCESTORS` to allow other origins.
- **SNIP-29 Paymaster (gasless anchoring)**: set `STARKNET_PAYMASTER_<NETWORK>_URL` (HTTPS only), optional `STARKNET_PAYMASTER_<NETWORK>_API_KEY` and the deployed registry address `STARKNET_<NETWORK>_REGISTRY_ADDRESS`. The browser calls the authenticated proxy `/api/starknet/paymaster/*` (status, is-available, build, execute, tracking, verify-root); the server validates the request, limits it per account (20/min), refuses non-registry or non-`anchor_merkle_root` calls, and forwards SNIP-29 `paymaster_isAvailable` / `paymaster_buildTransaction` / `paymaster_executeTransaction` to the allowlisted endpoint. Keys stay in the server environment and are never returned to the browser. Unset means the Vault console labels anchors as a local SLH-DSA preview. `verify-root` calls `get_root_timestamp` / `get_root_leaf_count` on the registry so the UI can confirm an anchored root on-chain. Paymaster signing uses standard SNIP-12 typed-data signing from the connected wallet and the registry's `anchor_merkle_root(merkle_root, leaf_count)` entry point; post-quantum account abstraction (a custom Cairo account contract) is not part of this proxy.
- **Scaling**: run one instance. Rate limits, OTP lockouts, and WebSocket fan-out are held in process memory, so additional replicas would not share them.
- **Rollback**: redeploy the previous image. Migrations are not reversed automatically, so review any a release added before rolling back past it.

---

## Shortcuts & Interactions

<details>
<summary><b>Keyboard, Selection & Right-Click Reference</b></summary>

| Gesture / Key | Action |
|---|---|
| `N` | Quick Capture brain-dump |
| `⌘K` / `Ctrl+K` | Lattis Search + AI Q&A command palette |
| `Tab` / `→` | Accept inline ghost word suggestion (Write mode) |
| `Alt+]` / `Alt+[` | Cycle alternative word suggestions |
| **Highlight text** | Floating **Copy** & **+ Task** bar |
| **Right-click `#tag`** | Filter, Copy, or Delete `#tag` from all notes |
| **Right-click note** | Pin, Move Category, PQ Encrypt, Share OTP, Copy, Delete |
| **Drag note** | Reorder list or drop onto Sidebar / Dashboard folders |

</details>

---

## Security & Cryptography

- **Encryption**: Local **ML-KEM-768 (FIPS 203)** key encapsulation + **AES-256-GCM** payload encryption (`@noble/post-quantum` + Web Crypto).
- **Signatures & Integrity**: **SLH-DSA (FIPS 205)** signatures + SHA-256 Merkle batch verification on Starknet Sepolia.
- **Key Hygiene**: Server secrets stay in `process.env`; BYOK keys live only in tab-scoped `sessionStorage` (cleared on tab close).
- **AI access tiers**: Every `/api/ai/*` route requires Google sign-in. **Cosmaxis Managed AI** (`cosmaxis_omniroute` / `cosmaxis_gemini`) runs strictly on server-side secrets (`OMNIROUTE_API_KEY` / `GEMINI_API_KEY`) — client-supplied keys are never accepted for it — and is restricted to accounts whose **verified** Firebase email appears in `COSMAXIS_ADMIN_EMAILS` (comma-separated, case-insensitive; unset defaults to the built-in owner address `thinhngo.tony@gmail.com`, an empty value disables Managed AI for everyone). Other accounts receive `403 MANAGED_AI_RESTRICTED`, and the guided **AI Setup** dialog walks them through **BYOK/BYOP** instead: OpenAI, Anthropic, OpenRouter, or a custom OpenAI-compatible HTTPS endpoint that is SSRF-validated (HTTPS only, pinned address, no redirects). `GET /api/ai/capabilities` reports the signed-in account's managed access and server key readiness; `POST /api/ai/test` runs a live connectivity check of the configured provider.
- **Transport hardening**: Production responses carry a Content-Security-Policy (scripts from this origin and Google sign-in only, no inline scripts), same-origin framing by default, and HSTS over HTTPS. API traffic is rate limited per client address, AI routes also per account.
- **Offline changes**: The workspace (notes, AI proposals, Starknet batches, wallet) persists locally in **IndexedDB**, migrating legacy localStorage data on first launch and atomically falling back to it when an IndexedDB write fails. Edits and permanent deletes made while the cloud is unreachable are queued in an outbox shared by every tab and sent when it is reachable again. A permanent delete is recorded on the server as a **90-day tombstone** (`note_tombstones`): note downloads list active tombstones so a device that was offline when it happened removes its local copy, and writes to a tombstoned ID are rejected with **`410 Gone`** until the retention window expires. Every synced note carries a monotonic server `version`; uploads send `expectedVersion`, and a mismatch returns **`409 Conflict`** with the current server note — the app adopts the server version and preserves the overwritten local edits as a separate `<title> (Conflict Copy)` note.
- **Sealed cloud sync**: New writes to PostgreSQL and its blob tier store a PQ ciphertext envelope, not a sealed note's title, content, summary, or tags. A profile without the matching workspace key shows the note as locked. Older rows originally stored in plaintext remain readable to the signed-in owner for recovery; syncing them again writes ciphertext. This does not erase historical plaintext copies or backups.
- **Workspace keys**: The browser encrypts the PQ keypair with AES-GCM and stores it with a non-extractable Web Crypto key in IndexedDB. Legacy plaintext localStorage keys are removed only after encrypted storage succeeds. Clearing browser site data removes the key. This protects stored key material, not against malicious code running on the same origin.

---

## API

<details>
<summary><b>Core REST & WebSocket Endpoints</b></summary>

| Endpoint | Purpose |
|---|---|
| `GET /api/health` | Readiness: engine, DB, WebSocket, AI & Starknet status (`503` when PostgreSQL is unreachable) |
| `GET /api/health/live` | Liveness: process is up |
| `GET /api/notes?limit=&cursor=` | Authenticated note download, newest first, up to 200 per page; follow `nextCursor`. The first page also lists `expiredTrash` and active delete `tombstones` |
| `PUT/DELETE /api/notes/:id` | Authenticated note upsert and permanent delete (PostgreSQL + R2); content over 200,000 characters is rejected with `413`. Upserts may include `expectedVersion`: a mismatch returns `409 Conflict` with the current server note, and writing a tombstoned ID returns `410 Gone`. Delete records a 90-day tombstone |
| `GET /api/ai/capabilities` | Signed-in account's AI access: Managed AI admin status, server key readiness, supported BYOK providers |
| `POST /api/ai/test` | Live connectivity test for the configured provider (managed or BYOK/BYOP) |
| `POST /api/ai/analyze` | Stateless grammar, formatting, category & summary proposal |
| `POST /api/ai/ask` | Grounded Q&A across workspace notes |
| `GET/POST/DELETE /api/shares` | 6-digit OTP encrypted note shares |
| `GET/POST /api/starknet/*` | Live Sepolia RPC status, balance & Merkle batches |
| `WS /ws/sync` | Real-time multi-device delta sync |

</details>

---

## Roadmap

### Phase 1 — Production Web & Cloud Backend *(Complete)*
- [x] Memory & Activity Timeline Dashboard + Action-First Triage
- [x] Smart View (auto Markdown + clickable checklists + fence-free code highlighting)
- [x] Cursor-style inline `Tab` ghost autocomplete (`0px` layout shift)
- [x] Highlight-to-Copy popover, Right-Click menus, Icon category picker, Drag & Drop
- [x] Custom `< 5ms` Lattis Search engine (`BM25F` + trigrams + fuzzy + operators)
- [x] Dedicated AI Review Inbox (diff, instruction refine, batch approve + Undo, OmniRoute / BYOK / AI Off)
- [x] Real NIST FIPS 203 ML-KEM-768 + FIPS 205 SLH-DSA PQ Vault + 6-digit OTP sharing
- [x] Cloud SQL PostgreSQL (`Drizzle ORM`), Google Auth, WebSocket sync, R2 blob tiering
- [x] Live Starknet Sepolia Testnet RPC, wallet connect & Merkle batch verification

### Phase 2 — Native Rust Core (`lattis-core`) & Desktop *(Next)*
- [ ] Port core search, CRDT (`loro`), and PQ crypto to Rust (`wasm-bindgen`)
- [ ] Ship Tauri v2 native desktop apps (macOS, Windows, Linux)
- [ ] Release standalone native CLI (`lattis capture`, `lattis search`, `lattis seal`)
- [ ] Deploy regional Rust Edge Sync Gateway (QUIC / WebSockets `< 120ms` p95)

### Phase 3 — Native Mobile & Starknet Mainnet *(Planned)*
- [ ] Native iOS (SwiftUI) & Android (Kotlin/Compose) via UniFFI bindings to `lattis-core`
- [ ] Deploy audited Cairo `LattisIntegrityRegistry` & `LattisAIComputeBilling` on Starknet Mainnet
- [ ] Live SNIP-29 Paymaster gasless anchoring & post-quantum Account Abstraction
