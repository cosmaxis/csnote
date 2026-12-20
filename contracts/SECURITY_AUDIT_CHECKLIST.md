# Security Audit Checklist — Lattis Starknet Contracts

Scope: `src/lattis_integrity_registry.cairo`, `src/lattis_ai_compute_billing.cairo`.
Verify with `scarb build && snforge test` inside `contracts/`.

## Data minimization (zero plaintext on-chain)

- [ ] Only SHA-256 Merkle roots (`felt252`) are anchored in the registry — no
      note titles, content, tags, or metadata of any kind.
- [ ] Only opaque receipt hash commitments are anchored by
      `settle_session` — no prompts, responses, or session metadata.
- [ ] Receipt hashes are computed off-chain as commitments (e.g. Poseidon or
      SHA-256 over the receipt payload); the raw payload is never calldata.
- [ ] Events emit only hashes, amounts, addresses, timestamps — re-verify no
      plaintext field is ever added.

## LattisIntegrityRegistry

- [ ] `anchor_merkle_root` rejects zero `merkle_root` and zero `leaf_count`
      (covered: `rejects_zero_merkle_root`, `rejects_zero_leaf_count`).
- [ ] `batch_nonce` is strictly monotonic per owner and never reused, even
      after a reverted anchor (covered: `happy_path_anchor_and_history`,
      `duplicate_root_cannot_overwrite_history`).
- [ ] Re-anchoring an existing `(owner, root)` reverts, so first-seen
      timestamps cannot be overwritten/spoofed (covered:
      `duplicate_root_cannot_overwrite_history`).
- [ ] Existence tracking relies on the leaf-count slot, not the timestamp
      slot — immune to a zero block timestamp edge case.
- [ ] Owners are fully isolated; identical roots across owners do not clash
      (covered: `multi_owner_isolation`).
- [ ] History lookup (`get_root_by_nonce`, `get_batch_count`) is consistent
      under fuzzing (covered: `fuzz_anchor_preserves_full_history`).

## LattisAIComputeBilling

### Funds flow

- [ ] `deposit` pulls via `transfer_from` **before** crediting; a failed pull
      leaves no credit (covered: `deposit_without_allowance_reverts`).
- [ ] `withdraw`/`settle_session` apply effects **before** the external token
      call (checks-effects-interactions); proven by the hostile-token tests
      (`balance_decremented_before_external_transfer`,
      `reentrant_withdraw_fails_closed`).
- [ ] Custody invariant: token balance == sum(credits) + sum(locked cap −
      spent). Re-verify after any change with a state-diff test.
- [ ] Zero-amount deposit/withdraw/settlement/open-session are rejected.
- [ ] No unlimited-approval assumptions: the contract only ever pulls exactly
      `amount` per deposit.

### Sessions and caps

- [ ] Session caps lock funds at open; settlement can never exceed
      `cap − spent` (covered: `settlement_cap_overflow_reverts`,
      `fuzz_session_cap_is_never_exceeded`).
- [ ] Settlement on a closed or nonexistent session reverts (covered:
      `settle_on_closed_session_reverts`).
- [ ] `close_session` refunds exactly `cap − spent` and is idempotent-safe
      (second close reverts via `session not open`).
- [ ] Session ids are per-user monotonic counters; no cross-user collision.

### Access control

- [ ] Only the owner manages the settler allowlist (covered:
      `non_owner_cannot_authorize_settler`).
- [ ] Revoked settlers immediately lose debit power (covered:
      `revoked_settler_loses_debit_power`).
- [ ] Unauthorized callers cannot debit any session (covered:
      `unauthorized_settler_cannot_debit`).
- [ ] Owner is fixed at construction and non-zero; token address is non-zero.
      A rotation mechanism, if ever added, must be two-step.

### Receipts

- [ ] Duplicate receipt hashes revert (replay protection) (covered:
      `duplicate_receipt_reverts`).
- [ ] Receipt anchoring is atomic with payout — no payment without anchor.

## Deployment hygiene

- [ ] Deploy via `scripts/deploy.sh` with env vars only; no private keys,
      mnemonics, or API keys in the repo, shell history committed files, or CI
      logs.
- [ ] Verify declared class hash matches local `scarb build` artifacts before
      deploying.
- [ ] Confirm `STRK_TOKEN_ADDRESS` is the canonical STRK contract
      (`0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d`)
      on the target network.
- [ ] Confirm `OWNER_ADDRESS` is the intended admin (prefer a multisig or
      hardware-backed account) before deploying; it cannot be changed later.
- [ ] Dry-run on Sepolia first, including a full deposit → session → settle →
      close → withdraw cycle, before any Mainnet deploy.

## Known limitations (document, do not "fix" silently)

- The owner key is a single point of compromise for the settler allowlist;
  settler authorization gates all debit power.
- Locked session funds are only releasable by the user closing the session;
  there is no forced-expiry path.
- STRK transfers execute against a fixed token address; the contract trusts
  that token's correctness.
