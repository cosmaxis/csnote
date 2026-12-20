# Cosmaxis Lattis desktop shell (Tauri v2)

Native desktop wrapper for the React client in this repository. The web app is
unchanged: production builds load the Vite bundle from `../dist`, development
loads `http://localhost:3000` (the `npm run dev` server, which hosts both the
API and the Vite middleware).

## Commands

```bash
npm run tauri:dev     # starts `npm run dev` (port 3000) then the desktop shell
npm run tauri:build   # runs `npm run build` then bundles installers into src-tauri/target
cargo check --manifest-path src-tauri/Cargo.toml
```

`@tauri-apps/api` and `@tauri-apps/cli` are exact-pinned `devDependencies`
only: the production server Docker image installs with `--omit=dev` and must
never see them.

## Desktop-only behavior implemented in Rust

- **Single instance** (`tauri-plugin-single-instance`, first plugin): a second
  process forwards its arguments to the running instance, which raises and
  focuses the main window, then exits.
- **Window state persistence** (`tauri-plugin-window-state`): position, size
  and fullscreen state survive restarts.
- **Quick Capture**: global hotkey `CmdOrCtrl+Shift+N`
  (`tauri-plugin-global-shortcut`) and a system-tray menu (`Quick Capture`,
  `Show / Hide`, `Quit Lattis`). Both paths unminimize/show/focus the main
  window and emit the Tauri event `quick-capture` on it. The hotkey is
  registered at runtime with recoverable error handling: if another
  application already owns the combination the app still launches and only
  the shortcut is lost (the tray entry keeps working). Closing the window
  hides rather than destroys it so the shell stays tray-resident; quitting
  goes through the tray menu. Frontend wiring to open the capture modal is
  follow-up client work; listen with `listen('quick-capture', ...)` from
  `@tauri-apps/api`.
- **OS keychain bridge** for PQ workspace key material — see below.

## IPC contract: `pq_workspace_key_*`

Commands registered in `src/keychain.rs`, invoked from the frontend via
`invoke` (`@tauri-apps/api`):

| Command | Arguments | Returns |
| --- | --- | --- |
| `pq_workspace_key_write` | `keyId: string`, `secret: string` | `null` |
| `pq_workspace_key_read` | `keyId: string` | `string \| null` |
| `pq_workspace_key_delete` | `keyId: string` | `boolean` |

- Backends: macOS Keychain, Windows Credential Manager, Linux Secret Service
  (via the `keyring` crate's default platform store).
- All entries live under the service name
  `com.cosmaxis.lattis.workspace-keys`, keyed by the workspace key id
  (`kem768_<hash12>` shape). `keyId` is validated against
  `[A-Za-z0-9_.:-]{1,128}` so the webview cannot address foreign credentials.
- `secret` is capped at 2048 UTF-8 bytes. Windows Credential Manager limits
  generic credential blobs to 2560 bytes, and a serialized ML-KEM-768 keypair
  is ~5 KB: **only compact root material (wrapping keys, seeds) belongs in the
  keychain**; the encrypted keypair blob stays in ordinary storage, wrapped by
  that root material.
- Secrets are never logged; errors are keyring status strings only.

## Capabilities & CSP

`capabilities/default.json` grants the single `main` window only event
listen/unlisten and basic window visibility/focus operations. There is no
shell plugin in the dependency tree at all, so arbitrary shell execution is
impossible by construction; no fs/clipboard/network permissions are granted.

The CSP in `tauri.conf.json` mirrors the production server CSP from
`src/middleware/security.ts` directive-for-directive, with two deliberate
deviations:

1. `frame-src` pins the product's Firebase auth domain
   (`https://model-augury-510904-q0.firebaseapp.com`) instead of injecting the
   deployment-configured `authDomain` at runtime (the static config file has no
   runtime config channel).
2. `connect-src` omits the per-request `ws://<host> wss://<host>` sync origins.
   In the desktop shell `'self'` is the bundled-asset origin, not a server. The
   deployment's sync API/WebSocket origins must be appended here when the
   desktop server-endpoint configuration lands — until then cloud sync from
   the desktop shell is intentionally blocked by policy.

## Release workflow

`.github/workflows/desktop-release.yml` runs only on `workflow_dispatch` or
`desktop-v*` tags. It builds on the org self-hosted ARM64 pool
(`group: Default`, labels `[self-hosted, mac-server, <OS>, ARM64]`):

- macOS: `.app` + `.dmg` (optional Apple signing/notarization when the
  `APPLE_*` org secrets exist; unsigned otherwise)
- Windows ARM64: `.msi` + NSIS `.exe` (unsigned until a signing policy exists)
- Linux ARM64: `.deb` (AppImage/x64 artifacts need x64 capacity the pool does
  not have)

`desktop-v1.2.3` tags inject version `1.2.3` via `tauri build --config` and
publish a GitHub Release with all three platforms' artifacts.

## Verified vs. unverified

Verified on macOS (cargo 1.96.0):

- `cargo check --manifest-path src-tauri/Cargo.toml` — clean, zero warnings.
  This also validates `tauri.conf.json` and the capability permission
  identifiers, because `tauri-build` parses both in the build script.
- `npm run check` — typecheck, tests and production build unaffected.
- `.github/workflows/desktop-release.yml` parses and passes `actionlint`
  (only the org-specific `mac-server` label notice, same as `ci.yml`).

Not verified (needs a real desktop build environment / first dispatch):

- `tauri build` end-to-end, bundling, and the produced artifacts.
- Global hotkey, tray menu, keychain reads/writes at runtime.
- Windows MSI/NSIS tooling on ARM64 guests and Linux `apt` dependency
  availability in the pool.
- The Apple signing/notarization step (gated on secrets that do not exist yet).
