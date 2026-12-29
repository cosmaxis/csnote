# lattis-cli

`lattis` is the standalone native CLI for a local-first Lattis workspace. It keeps
notes in an encrypted vault on disk, searches them with the same BM25F/trigram
engine as the app, seals selected notes with the workspace ML-KEM-768 key,
synchronizes with the Lattis cloud API, and builds SLH-DSA-signed Starknet Merkle
batches.

## Build

From the repository root:

```bash
cargo build --manifest-path rust/Cargo.toml -p lattis-cli
```

The binary is `rust/target/debug/lattis` for a debug build. For a release build:

```bash
cargo build --manifest-path rust/Cargo.toml -p lattis-cli --release
```

## Commands

```bash
lattis capture "note text" [--title TITLE] [--tag TAG]... [--queue-ai] [--seal]
lattis search "query" [--json] [--limit N]
lattis vault seal [--pq ml-kem-768] [--note-id NOTE_ID]...
lattis vault verify
lattis sync [--url https://notes.cosmaxis.com]
lattis strk anchor [--paymaster]
lattis auth set-token
lattis auth clear-token
lattis auth status
```

### Capture

`capture` creates a local note with an app-compatible `note-<millis>-<random>` ID.
Without `--title`, the first line of the body becomes the title. `--tag` may be
repeated. Every capture starts with AI status `raw`.

`--queue-ai` appends the note ID to the encrypted local queue in
`ai-queue.secret`. It does not call an AI provider; a separate organizer is
responsible for draining that queue.

`--seal` encrypts the note's logical payload into the workspace post-quantum
envelope before the note record itself is written to the encrypted vault.

### Search

`search` indexes the local vault in memory and returns BM25F hits. Structured
operators can be mixed with free text:

- `cat:<category>`
- `tag:<tag>`
- `is:pinned`
- `pq:sealed`
- `status:raw` (and the other app AI statuses)

Examples:

```bash
lattis search "gateway migration tag:infra pq:sealed"
lattis search "status:raw is:pinned" --limit 10
lattis search "merkle proof" --json
```

`--json` emits the complete `SearchQueryResult` object: `hits`, `elapsedMs`,
`totalIndexed`, `parsedOperators`, and `queryTerms`. Each hit contains the note,
score, matched fields, highlight segments, and fuzzy-match metadata.

### Vault sealing and verification

`vault seal` creates the workspace FIPS 203/205 keypair on first use and seals all
unsealed active notes. Readable rows marked sealed are also refreshed when their
envelope is malformed, their digest no longer matches the local plaintext, or they
were encapsulated to a retired workspace key. Use repeated `--note-id` options to
restrict the operation:

```bash
lattis vault seal --pq ml-kem-768
lattis vault seal --pq ml-kem-768 --note-id note-1800000000000-abc123
```

`ml-kem-768` is currently the only accepted `--pq` value.

`vault verify` authenticates every sealed envelope with the workspace key, unseals
it locally, compares the plaintext with the local note fields, and checks the
canonical content digest. It exits nonzero when any envelope is malformed,
undecryptable, or digest-inconsistent.

## Vault location and format

The vault root is:

1. `$XDG_CONFIG_HOME/lattis` when `XDG_CONFIG_HOME` is set;
2. `%APPDATA%\lattis` on Windows when available;
3. `$HOME/.config/lattis` otherwise.

On Unix, vault directories are forced to `0700` and vault files to `0600`.

The vault uses a random 256-bit master key. The CLI first tries to store that key
in the OS keychain under service `com.cosmaxis.lattis`, account
`vault-master-key`. If keychain storage is unavailable when a new vault is
created, the raw 32-byte key is written to `vault.key` with mode `0600`. This is
the documented fallback: the key cannot encrypt itself. If a vault already has
data and neither the keychain key nor `vault.key` is available, the CLI refuses to
open it instead of silently generating a replacement key. Set
`LATTIS_KEYRING=off` to force file fallback behavior in tests or controlled
environments.

Every object other than the fallback master key file is encrypted with
AES-256-GCM using a random 96-bit nonce and object-type-specific authenticated
data. Files are written atomically. Note filenames are SHA-256 hashes of note IDs,
so the directory does not expose the IDs:

```text
vault.key                 only when using the master-key file fallback
keypair.secret            encrypted workspace ML-KEM/SLH-DSA keypair
sync-state.secret         encrypted device ID and sync metadata
ai-queue.secret           encrypted local AI-review queue
sync-token.secret         encrypted bearer-token fallback, when used
notes/<sha256>.note       encrypted note records
batches/<sha256>.batch    encrypted Starknet batch proofs
```

The file encryption protects local note records at rest. `--seal` is a second,
independent layer: it produces the portable post-quantum envelope used for cloud
storage and integrity anchoring.

## Authentication and cloud sync

The CLI does **not** implement Firebase email/password, OAuth, browser, or custom
token login. It consumes an existing bearer token that the Lattis server accepts.
This is an intentional limitation of the current CLI authentication surface.

Token resolution order is:

1. `LATTIS_SYNC_TOKEN` in the environment;
2. the OS keychain, service `com.cosmaxis.lattis`, account `sync-bearer-token`;
3. the encrypted `sync-token.secret` file fallback.

The environment variable takes precedence even when a token is stored. To store a
token without printing it:

```bash
lattis auth set-token
```

On a terminal the command prompts with hidden input. In a non-interactive process
it reads the token from standard input. Keychain storage is attempted first; if it
is unavailable, the token is encrypted under the vault master key in
`sync-token.secret` with `0600` permissions. `lattis auth status` reports only the
source, never the token value. `lattis auth clear-token` removes the keychain and
file copies; it cannot unset `LATTIS_SYNC_TOKEN` in the calling shell.

`sync` performs bidirectional synchronization against
`https://notes.cosmaxis.com` unless `--url` overrides the server:

```bash
lattis sync
lattis sync --url http://127.0.0.1:8080
```

Synchronization behavior:

- downloads `GET /api/notes` pages with `limit=200` and follows every
  `nextCursor`;
- applies `expiredTrash` entries and permanent-delete `tombstones` locally;
- uploads locally changed records with `expectedVersion` when the record already
  belongs to the same cloud account;
- treats a 409 response as a server-version conflict: the server version becomes
  canonical and a divergent local edit is preserved as a separate
  ` (Conflict Copy)` note;
- treats a 410 response as a permanent delete and removes the local copy;
- skips locked sealed placeholders because their plaintext is unavailable on this
  device;
- continues past per-note upload rejections, reports them, and exits nonzero if
  any upload failed.

For a sealed note, the wire body contains only the canonical `lattis-pq-v1:`
envelope in `content`. Title and summary are blank, category is `Uncategorized`,
and tags are empty. Plaintext note metadata is not sent in those fields. The CLI
also refreshes a sealed envelope before upload if its digest or workspace key no
longer matches the local plaintext.

## Starknet anchoring

`strk anchor` builds a local Merkle batch over eligible sealed notes, signs the
root with the workspace SLH-DSA key, verifies that signature locally, stores the
complete batch in `batches/<sha256>.batch`, and writes the batch ID back into each
anchored note's security metadata:

```bash
lattis strk anchor
```

This command does not directly submit a Starknet transaction or contact a
paymaster service. With `--paymaster`, the batch is marked as sponsored and
forwarded to the configured server's `POST /api/starknet/sepolia/anchor` endpoint
using the sync bearer token. The server endpoint is the forwarding boundary;
on-chain submission remains server-side infrastructure.

If `--paymaster` is requested but no bearer token is configured, the CLI keeps a
local non-sponsored proof, prints a warning, and still exits successfully. This
makes local proof generation available before cloud credentials exist. If a
configured forwarding request fails, the command exits nonzero but still keeps the
non-sponsored proof in the encrypted local vault and reports that proof's batch ID.

`LATTIS_SYNC_URL` overrides the forwarding base URL for `strk anchor --paymaster`,
mirroring `lattis sync --url`. If unset, the production URL is used.

## Tests

```bash
cargo test --manifest-path rust/Cargo.toml -p lattis-cli
```

The integration tests cover:

- the `--json` response shape and Unix permission bits;
- indexed search latency below 5 ms over 1,000 locally stored notes;
- sealed-envelope round trips, including byte scans of vault files for plaintext;
- paginated downloads, tombstones, monotonic `expectedVersion` uploads, 409
  conflict-copy handling, 410 permanent deletes, and paymaster forwarding against
  an in-process HTTP server.

Run the full workspace suite — including the `lattis-core` golden-vector parity
tests — with:

```bash
cargo test --manifest-path rust/Cargo.toml
```
