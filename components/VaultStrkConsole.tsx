import React, { useState } from 'react';
import {
  Shield,
  ShieldCheck,
  ShieldAlert,
  KeyRound,
  RefreshCw,
  CheckCircle2,
  Coins,
  Lock,
  Layers,
  Loader2,
  Plus,
} from 'lucide-react';
import {
  Note,
  PqKeyPairMeta,
  StarknetIntegrityBatch,
  StrkWalletState,
} from '../types';
import { ProofVerificationResult } from '../core/pqVault';
import { formatRelativeTime } from './NoteStream';

interface VaultStrkConsoleProps {
  notes: Note[];
  keyPair: PqKeyPairMeta | null;
  batches: StarknetIntegrityBatch[];
  wallet: StrkWalletState;
  isSealingAll: boolean;
  isAnchoring: boolean;
  onSealAllNotes: () => void;
  onRotateKeyPair: () => void;
  onAnchorStarknetBatch: () => void;
  onVerifyNoteProof: (note: Note, batch: StarknetIntegrityBatch, tamper: boolean) => Promise<ProofVerificationResult>;
  onTopUpStrk: (amount: number) => void;
  onStakeStrk: (amount: number) => void;
  onToggleSessionKey: () => void;
  onUpdateWeeklyCap: (cap: number) => void;
}

export const VaultStrkConsole: React.FC<VaultStrkConsoleProps> = ({
  notes,
  keyPair,
  batches,
  wallet,
  isSealingAll,
  isAnchoring,
  onSealAllNotes,
  onRotateKeyPair,
  onAnchorStarknetBatch,
  onVerifyNoteProof,
  onTopUpStrk,
  onStakeStrk,
  onToggleSessionKey,
  onUpdateWeeklyCap,
}) => {
  const [selectedVerifyNoteId, setSelectedVerifyNoteId] = useState<string>('');
  const [verifyResult, setVerifyResult] = useState<{
    noteTitle: string;
    tamperSimulated: boolean;
    result: ProofVerificationResult;
  } | null>(null);

  const sealedNotes = notes.filter((n) => n.security.sealed);
  const unsealedCount = notes.length - sealedNotes.length;
  const latestBatch = batches[0] ?? null;

  const verifiableNotes = latestBatch
    ? notes.filter((n) => Boolean(latestBatch.proofs[n.id]))
    : [];

  const targetVerifyNote =
    verifiableNotes.find((n) => n.id === selectedVerifyNoteId) ?? verifiableNotes[0] ?? null;

  const capProgressPct = Math.min(
    100,
    Math.round((wallet.sessionKey.spentThisWeekStrk / Math.max(0.01, wallet.sessionKey.weeklyCapStrk)) * 100)
  );

  const handleRunVerify = async (tamper: boolean) => {
    if (!targetVerifyNote || !latestBatch) return;
    const result = await onVerifyNoteProof(targetVerifyNote, latestBatch, tamper);
    setVerifyResult({
      noteTitle: targetVerifyNote.title || 'Untitled Note',
      tamperSimulated: tamper,
      result,
    });
  };

  return (
    <div className="flex flex-col h-full bg-[var(--surface-base)] overflow-y-auto">
      {/* Header */}
      <header className="px-5 md:px-8 py-5 border-b border-[var(--border-subtle)] flex flex-wrap items-center justify-between gap-4 shrink-0">
        <div>
          <h1 className="font-display text-lg font-semibold tracking-tight text-[var(--content-primary)]">
            Post-Quantum Vault & Starknet (STRK)
          </h1>
          <p className="text-xs text-[var(--content-secondary)] mt-0.5">
            Local ML-KEM-768 + AES-256-GCM note encryption, hash-based ZK-STARK Merkle proofs, and STRK AI compute metering.
          </p>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={onSealAllNotes}
            disabled={isSealingAll || notes.length === 0}
            className="h-9 px-3.5 rounded-lg bg-[var(--surface-raised)] hover:bg-[var(--surface-overlay)] border border-[var(--border-default)] text-xs font-medium text-[var(--content-primary)] inline-flex items-center gap-1.5 transition-colors disabled:opacity-60 cursor-pointer whitespace-nowrap"
          >
            {isSealingAll ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin text-[var(--accent)]" />
            ) : (
              <Lock className="w-3.5 h-3.5 text-[var(--status-success)]" />
            )}
            {unsealedCount > 0 ? `Seal ${unsealedCount} Unsealed Notes` : 'Re-Seal All Notes'}
          </button>

          <button
            type="button"
            onClick={onAnchorStarknetBatch}
            disabled={isAnchoring || sealedNotes.length === 0}
            className="h-9 px-4 rounded-lg bg-[var(--accent)] hover:bg-[var(--accent-hover)] text-[var(--content-on-accent)] text-xs font-semibold inline-flex items-center gap-1.5 transition-colors disabled:opacity-50 cursor-pointer whitespace-nowrap"
          >
            {isAnchoring ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
            ) : (
              <Layers className="w-3.5 h-3.5" />
            )}
            Anchor Starknet Merkle Batch
          </button>
        </div>
      </header>

      <div className="px-5 md:px-8 py-6 max-w-5xl space-y-8">
        {/* Top KPI Strip (Flat Single-Elevation Grid) */}
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3.5">
          <div className="p-4 rounded-xl bg-[var(--surface-default)] border border-[var(--border-subtle)] cosmaxis-edge">
            <div className="text-[11px] text-[var(--content-tertiary)]">STRK AI Compute Balance</div>
            <div className="mt-1.5 font-mono text-xl font-semibold tabular-nums text-[var(--content-primary)]">
              {wallet.balanceStrk.toFixed(4)} <span className="text-xs text-[var(--accent)]">STRK</span>
            </div>
            <div className="mt-1 text-[11px] text-[var(--content-secondary)]">
              ~{Math.floor(wallet.balanceStrk / 0.0035).toLocaleString()} AI note reviews
            </div>
          </div>

          <div className="p-4 rounded-xl bg-[var(--surface-default)] border border-[var(--border-subtle)] cosmaxis-edge">
            <div className="text-[11px] text-[var(--content-tertiary)]">STRK Staked · Paymaster</div>
            <div className="mt-1.5 font-mono text-xl font-semibold tabular-nums text-[var(--content-primary)]">
              {wallet.stakedStrk.toFixed(1)} <span className="text-xs text-[var(--content-tertiary)]">STRK</span>
            </div>
            <div className="mt-1 text-[11px] text-[var(--status-success)]">
              {wallet.stakedStrk >= 100
                ? 'SNIP-29 Gas Sponsored'
                : 'Stake 100 STRK to sponsor gas'}
            </div>
          </div>

          <div className="p-4 rounded-xl bg-[var(--surface-default)] border border-[var(--border-subtle)] cosmaxis-edge">
            <div className="text-[11px] text-[var(--content-tertiary)]">PQ Encrypted Vault</div>
            <div className="mt-1.5 font-mono text-xl font-semibold tabular-nums text-[var(--content-primary)]">
              {sealedNotes.length} / {notes.length}
            </div>
            <div className="mt-1 text-[11px] text-[var(--content-secondary)]">
              ML-KEM-768 + AES-256-GCM
            </div>
          </div>

          <div className="p-4 rounded-xl bg-[var(--surface-default)] border border-[var(--border-subtle)] cosmaxis-edge">
            <div className="text-[11px] text-[var(--content-tertiary)]">Starknet Anchored Batches</div>
            <div className="mt-1.5 font-mono text-xl font-semibold tabular-nums text-[var(--content-primary)]">
              {batches.length}
            </div>
            <div className="mt-1 text-[11px] text-[var(--content-secondary)]">
              {latestBatch
                ? `${latestBatch.leafCount} notes in latest root`
                : 'Anchor sealed notes below'}
            </div>
          </div>
        </div>

        {/* Two-Column Control Plane: Session Keys + Local ML-KEM Keypair */}
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
          {/* STRK Account Abstraction & Scoped Session Key */}
          <section className="p-5 rounded-xl bg-[var(--surface-default)] border border-[var(--border-subtle)] space-y-4">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Coins className="w-4 h-4 text-[var(--accent)]" />
                <h2 className="font-display text-sm font-semibold text-[var(--content-primary)]">
                  STRK Compute Vault & Session Key
                </h2>
              </div>
              <button
                type="button"
                onClick={onToggleSessionKey}
                className={`px-2.5 py-1 rounded-md text-[11px] font-medium border transition-colors cursor-pointer ${
                  wallet.sessionKey.active
                    ? 'bg-[var(--status-success-muted)] border-[var(--status-success)]/30 text-[var(--status-success)]'
                    : 'bg-[var(--surface-raised)] border-[var(--border-default)] text-[var(--content-secondary)]'
                }`}
              >
                {wallet.sessionKey.active ? 'Session Active' : 'Session Paused'}
              </button>
            </div>

            <div className="space-y-2 text-xs">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[var(--content-tertiary)]">Starknet Smart Account</span>
                <span className="font-mono text-[11px] text-[var(--content-secondary)]">
                  {wallet.accountAddress.slice(0, 12)}…{wallet.accountAddress.slice(-8)}
                </span>
              </div>
              <div className="flex items-center justify-between gap-2">
                <span className="text-[var(--content-tertiary)]">PQ Signature Track</span>
                <span className="text-[var(--content-secondary)]">{wallet.sessionKey.pqScheme}</span>
              </div>
              <div className="flex items-center justify-between gap-2">
                <span className="text-[var(--content-tertiary)]">Weekly Spend Meter</span>
                <span className="font-mono tabular-nums text-[var(--content-primary)]">
                  {wallet.sessionKey.spentThisWeekStrk.toFixed(4)} / {wallet.sessionKey.weeklyCapStrk.toFixed(2)} STRK
                </span>
              </div>
              <div className="h-1.5 rounded-full bg-[var(--surface-overlay)] overflow-hidden">
                <div
                  className="h-full bg-[var(--accent)] transition-all"
                  style={{ width: `${Math.max(2, capProgressPct)}%` }}
                />
              </div>
            </div>

            {/* Weekly Cap Segmented Selector */}
            <div className="flex items-center justify-between gap-2 pt-1">
              <span className="text-xs text-[var(--content-tertiary)]">Session Weekly Cap</span>
              <div className="inline-flex items-center gap-1 p-0.5 rounded-lg bg-[var(--surface-base)] border border-[var(--border-subtle)]">
                {[1, 5, 10, 25].map((cap) => (
                  <button
                    key={cap}
                    type="button"
                    onClick={() => onUpdateWeeklyCap(cap)}
                    className={`px-2 py-1 rounded-md font-mono text-[11px] tabular-nums transition-colors cursor-pointer ${
                      wallet.sessionKey.weeklyCapStrk === cap
                        ? 'bg-[var(--surface-raised)] text-[var(--accent)] font-medium'
                        : 'text-[var(--content-tertiary)] hover:text-[var(--content-primary)]'
                    }`}
                  >
                    {cap} STRK
                  </button>
                ))}
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2 pt-2 border-t border-[var(--border-subtle)]">
              <button
                type="button"
                onClick={() => onTopUpStrk(10)}
                className="h-8 px-3 rounded-lg bg-[var(--surface-raised)] hover:bg-[var(--surface-overlay)] border border-[var(--border-default)] text-xs font-medium text-[var(--content-primary)] inline-flex items-center gap-1.5 cursor-pointer"
              >
                <Plus className="w-3.5 h-3.5 text-[var(--accent)]" />
                Deposit +10 STRK
              </button>
              <button
                type="button"
                onClick={() => onStakeStrk(25)}
                disabled={wallet.balanceStrk < 25}
                className="h-8 px-3 rounded-lg bg-[var(--surface-raised)] hover:bg-[var(--surface-overlay)] border border-[var(--border-subtle)] text-xs font-medium text-[var(--content-secondary)] hover:text-[var(--content-primary)] disabled:opacity-45 cursor-pointer"
              >
                Stake +25 STRK
              </button>
            </div>
          </section>

          {/* Local ML-KEM-768 Keypair Panel */}
          <section className="p-5 rounded-xl bg-[var(--surface-default)] border border-[var(--border-subtle)] space-y-4">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <KeyRound className="w-4 h-4 text-[var(--status-success)]" />
                <h2 className="font-display text-sm font-semibold text-[var(--content-primary)]">
                  Local Post-Quantum Keypair
                </h2>
              </div>
              <button
                type="button"
                onClick={onRotateKeyPair}
                className="h-7 px-2.5 rounded-md bg-[var(--surface-raised)] hover:bg-[var(--surface-overlay)] border border-[var(--border-subtle)] text-[11px] font-medium text-[var(--content-secondary)] hover:text-[var(--content-primary)] inline-flex items-center gap-1 cursor-pointer"
              >
                <RefreshCw className="w-3 h-3" />
                Rotate Key
              </button>
            </div>

            {keyPair ? (
              <div className="space-y-2.5 text-xs">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[var(--content-tertiary)]">Algorithm</span>
                  <span className="font-mono text-[11.5px] text-[var(--content-primary)]">
                    {keyPair.algorithm}
                  </span>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[var(--content-tertiary)]">Active Key ID</span>
                  <span className="font-mono text-[11.5px] text-[var(--accent)]">
                    {keyPair.keyId}
                  </span>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[var(--content-tertiary)]">Public Key Fingerprint</span>
                  <span className="font-mono text-[11px] text-[var(--content-secondary)]">
                    {keyPair.publicKeyFingerprint}
                  </span>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[var(--content-tertiary)]">Symmetric Cipher</span>
                  <span className="font-mono text-[11.5px] text-[var(--content-secondary)]">
                    AES-256-GCM (Web Crypto Native)
                  </span>
                </div>
                <p className="pt-2 border-t border-[var(--border-subtle)] text-[11.5px] text-[var(--content-tertiary)] leading-relaxed">
                  Private key material remains exclusively inside local device storage. Rotating the ML-KEM key automatically re-wraps every sealed note DEK locally.
                </p>
              </div>
            ) : (
              <p className="text-xs text-[var(--content-tertiary)]">Initializing ML-KEM-768 keypair…</p>
            )}
          </section>
        </div>

        {/* Starknet Hash-Based Merkle Proof & Interactive Tamper Verifier */}
        <section className="p-5 rounded-xl bg-[var(--surface-default)] border border-[var(--border-subtle)] space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Shield className="w-4 h-4 text-[var(--accent)]" />
              <h2 className="font-display text-sm font-semibold text-[var(--content-primary)]">
                Starknet ZK-STARK Merkle Integrity Verifier
              </h2>
            </div>
            {latestBatch && (
              <span className="font-mono text-[11px] tabular-nums text-[var(--content-tertiary)]">
                {latestBatch.network} · {formatRelativeTime(latestBatch.anchoredAt)}
              </span>
            )}
          </div>

          {!latestBatch ? (
            <div className="py-5 text-xs text-[var(--content-secondary)] space-y-2">
              <p>
                No Starknet Merkle batch has been anchored yet. First seal your notes with ML-KEM-768 + AES-256-GCM, then anchor a hash-based Merkle root to verify zero-tamper cryptographic integrity.
              </p>
            </div>
          ) : (
            <div className="space-y-4">
              <div className="grid grid-cols-1 md:grid-cols-2 gap-3 p-3.5 rounded-lg bg-[var(--surface-base)] border border-[var(--border-subtle)] text-xs">
                <div>
                  <div className="text-[11px] text-[var(--content-tertiary)]">Anchored Merkle Root</div>
                  <div className="mt-0.5 font-mono text-[11.5px] text-[var(--accent)] break-all">
                    {latestBatch.merkleRoot}
                  </div>
                </div>
                <div>
                  <div className="text-[11px] text-[var(--content-tertiary)]">Starknet Commitment TX</div>
                  <div className="mt-0.5 font-mono text-[11.5px] text-[var(--content-secondary)] break-all">
                    {latestBatch.txHash}
                  </div>
                </div>
              </div>

              {/* Interactive Proof Verifier Controls */}
              <div className="flex flex-wrap items-center gap-2.5">
                <label htmlFor="verify-note-select" className="sr-only">
                  Choose anchored note to verify
                </label>
                <select
                  id="verify-note-select"
                  value={targetVerifyNote?.id ?? ''}
                  onChange={(e) => {
                    setSelectedVerifyNoteId(e.target.value);
                    setVerifyResult(null);
                  }}
                  className="h-9 px-3 rounded-lg bg-[var(--surface-base)] border border-[var(--border-default)] text-xs text-[var(--content-primary)] max-w-xs"
                >
                  {verifiableNotes.map((n) => (
                    <option
                      key={n.id}
                      value={n.id}
                      className="bg-[var(--surface-raised)] text-[var(--content-primary)]"
                    >
                      {n.title || 'Untitled Note'}
                    </option>
                  ))}
                </select>

                <button
                  type="button"
                  onClick={() => handleRunVerify(false)}
                  className="h-9 px-3.5 rounded-lg bg-[var(--status-success-muted)] hover:opacity-90 border border-[var(--status-success)]/30 text-xs font-medium text-[var(--status-success)] inline-flex items-center gap-1.5 cursor-pointer"
                >
                  <ShieldCheck className="w-3.5 h-3.5" />
                  Verify Inclusion Proof
                </button>

                <button
                  type="button"
                  onClick={() => handleRunVerify(true)}
                  className="h-9 px-3.5 rounded-lg bg-[var(--surface-raised)] hover:bg-[var(--status-danger-muted)] border border-[var(--border-default)] text-xs font-medium text-[var(--content-secondary)] hover:text-[var(--status-danger)] inline-flex items-center gap-1.5 transition-colors cursor-pointer"
                >
                  <ShieldAlert className="w-3.5 h-3.5" />
                  Simulate 1-Bit Tamper
                </button>
              </div>

              {verifyResult && (
                <div
                  role="status"
                  className={`p-3.5 rounded-lg border text-xs space-y-1.5 ${
                    verifyResult.result.valid
                      ? 'bg-[var(--status-success-muted)] border-[var(--status-success)]/30 text-[var(--status-success)]'
                      : 'bg-[var(--status-danger-muted)] border-[var(--status-danger)]/30 text-[var(--status-danger)]'
                  }`}
                >
                  <div className="flex items-center gap-1.5 font-semibold">
                    {verifyResult.result.valid ? (
                      <CheckCircle2 className="w-4 h-4 shrink-0" />
                    ) : (
                      <ShieldAlert className="w-4 h-4 shrink-0" />
                    )}
                    <span>
                      {verifyResult.result.valid
                        ? `Verified: "${verifyResult.noteTitle}"`
                        : `Tamper Detected on "${verifyResult.noteTitle}"`}
                    </span>
                  </div>
                  <p className="opacity-90">{verifyResult.result.reason}</p>
                  <div className="font-mono text-[11px] opacity-85 break-all">
                    Computed Root: {verifyResult.result.computedRoot}
                  </div>
                </div>
              )}
            </div>
          )}
        </section>

        {/* Itemized STRK Compute & Integrity Ledger */}
        <section className="rounded-xl bg-[var(--surface-default)] border border-[var(--border-subtle)] overflow-hidden">
          <div className="px-5 py-3.5 border-b border-[var(--border-subtle)] flex items-center justify-between">
            <h2 className="font-display text-sm font-semibold text-[var(--content-primary)]">
              STRK Compute & Integrity Ledger
            </h2>
            <span className="font-mono text-[11px] tabular-nums text-[var(--content-tertiary)]">
              {wallet.ledger.length} entries
            </span>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="border-b border-[var(--border-subtle)] text-[var(--content-tertiary)]">
                  <th className="py-2.5 px-5 font-medium">Operation</th>
                  <th className="py-2.5 px-4 font-medium">Reference</th>
                  <th className="py-2.5 px-4 font-medium">Time</th>
                  <th className="py-2.5 px-5 font-medium text-right">STRK</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--border-subtle)]">
                {wallet.ledger.slice(0, 12).map((entry) => (
                  <tr key={entry.id} className="hover:bg-[var(--surface-raised)]/50">
                    <td className="py-2.5 px-5 text-[var(--content-primary)]">
                      {entry.description}
                      {entry.sponsored && (
                        <span className="ml-2 text-[11px] text-[var(--status-success)]">
                          Paymaster Sponsored
                        </span>
                      )}
                    </td>
                    <td className="py-2.5 px-4 font-mono text-[11px] text-[var(--content-tertiary)]">
                      {entry.txRef}
                    </td>
                    <td className="py-2.5 px-4 font-mono text-[11px] tabular-nums text-[var(--content-tertiary)] whitespace-nowrap">
                      {formatRelativeTime(entry.timestamp)}
                    </td>
                    <td
                      className={`py-2.5 px-5 font-mono tabular-nums text-right font-medium whitespace-nowrap ${
                        entry.amountStrk > 0
                          ? 'text-[var(--status-success)]'
                          : entry.amountStrk === 0
                            ? 'text-[var(--content-tertiary)]'
                            : 'text-[var(--content-primary)]'
                      }`}
                    >
                      {entry.amountStrk > 0 ? '+' : ''}
                      {entry.amountStrk.toFixed(4)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      </div>
    </div>
  );
};
