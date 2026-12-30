import React, { useEffect, useState } from 'react';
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
  Eye,
  EyeOff,
  Copy,
  Check,
  FileCheck2,
  ArrowDownLeft,
  ArrowUpRight,
  Wallet,
  ExternalLink,
  Search,
} from 'lucide-react';
import {
  Note,
  PqKeyPairMeta,
  StarknetIntegrityBatch,
  StarknetPqSignatureScheme,
  StrkWalletState,
} from '../types';
import { isNoteEligibleForStarknetBatch, ProofVerificationResult } from '../core/pqVault';
import { SepoliaLiveStatus } from '../services/starknetSepolia';
import {
  fetchPaymasterStatus,
  type PaymasterStatus,
  type RegistryRootVerification,
} from '../services/starknetPaymaster';
import { formatRelativeTime } from './NoteStream';
import { StarknetLogo } from './BrandIcons';

interface VaultStrkConsoleProps {
  notes: Note[];
  keyPair: PqKeyPairMeta | null;
  batches: StarknetIntegrityBatch[];
  wallet: StrkWalletState;
  sepoliaStatus: SepoliaLiveStatus | null;
  sepoliaLoading: boolean;
  isSealingAll: boolean;
  isAnchoring: boolean;
  onRefreshSepolia: () => void;
  onConnectSepoliaWallet: () => void;
  onLookupSepoliaAddress: (address: string) => void;
  onSealAllNotes: () => void;
  onRotateKeyPair: () => void;
  onAnchorStarknetBatch: () => void;
  /** SNIP-29 Paymaster path: gasless anchor signed by the wallet and executed by the paymaster service. */
  onAnchorViaPaymaster?: () => void;
  /** Re-checks SNIP-29 tracking for any batch left Pending after a reload or polling window. */
  onRefreshPaymasterStatus?: () => void;
  /** Queries get_root_timestamp/get_root_leaf_count on the deployed LattisIntegrityRegistry. */
  onVerifyRegistryRoot?: (batch: StarknetIntegrityBatch) => Promise<RegistryRootVerification>;
  onVerifyNoteProof: (
    note: Note,
    batch: StarknetIntegrityBatch,
    tamper: boolean
  ) => Promise<ProofVerificationResult>;
  onTopUpStrk: (amount: number) => void;
  onStakeStrk: (amount: number) => void;
  onShieldStrk: (amount: number) => void;
  onUnshieldStrk: (amount: number) => void;
  onChangePqScheme: (scheme: StarknetPqSignatureScheme) => void;
  onToggleSessionKey: () => void;
  onUpdateWeeklyCap: (cap: number) => void;
  registryContractAddress: string;
  onChangeRegistryContract: (address: string) => void;
}

const PQ_SCHEMES: StarknetPqSignatureScheme[] = [
  'ECDSA + SLH-DSA (Additive PQ)',
  'Falcon-512 Lattice (NIST PQ)',
  'Standard ECDSA (Stark Curve)',
];

export const VaultStrkConsole: React.FC<VaultStrkConsoleProps> = ({
  notes,
  keyPair,
  batches,
  wallet,
  sepoliaStatus,
  sepoliaLoading,
  isSealingAll,
  isAnchoring,
  onRefreshSepolia,
  onConnectSepoliaWallet,
  onLookupSepoliaAddress,
  onSealAllNotes,
  onRotateKeyPair,
  onAnchorStarknetBatch,
  onAnchorViaPaymaster,
  onRefreshPaymasterStatus,
  onVerifyRegistryRoot,
  onVerifyNoteProof,
  onTopUpStrk,
  onStakeStrk,
  onShieldStrk,
  onUnshieldStrk,
  onChangePqScheme,
  onToggleSessionKey,
  onUpdateWeeklyCap,
  registryContractAddress,
  onChangeRegistryContract,
}) => {
  const [selectedVerifyNoteId, setSelectedVerifyNoteId] = useState<string>('');
  const [verifyResult, setVerifyResult] = useState<{
    noteTitle: string;
    tamperSimulated: boolean;
    result: ProofVerificationResult;
  } | null>(null);
  const [hideShielded, setHideShielded] = useState(true);
  const [showViewingKey, setShowViewingKey] = useState(false);
  const [copiedVk, setCopiedVk] = useState(false);
  const [plainWordsReviewOpen, setPlainWordsReviewOpen] = useState(false);
  const [sepoliaAddrInput, setSepoliaAddrInput] = useState('');
  const [contractInput, setContractInput] = useState(registryContractAddress);
  const [onChainRootResult, setOnChainRootResult] = useState<{
    batchId: string;
    result?: RegistryRootVerification;
    error?: string;
    checking: boolean;
  } | null>(null);
  const [paymasterStatus, setPaymasterStatus] = useState<PaymasterStatus | null>(null);

  useEffect(() => {
    let cancelled = false;
    fetchPaymasterStatus('sepolia')
      .then((status) => {
        if (!cancelled) setPaymasterStatus(status);
      })
      .catch(() => {
        if (!cancelled) setPaymasterStatus(null);
      });
    return () => {
      cancelled = true;
    };
  }, [wallet.walletConnected]);

  const handleCheckRegistryRoot = async (batch: StarknetIntegrityBatch) => {
    if (!onVerifyRegistryRoot) return;
    setOnChainRootResult({ batchId: batch.batchId, checking: true });
    try {
      const result = await onVerifyRegistryRoot(batch);
      setOnChainRootResult({ batchId: batch.batchId, result, checking: false });
    } catch (err) {
      setOnChainRootResult({
        batchId: batch.batchId,
        error: err instanceof Error ? err.message : 'On-chain registry lookup failed.',
        checking: false,
      });
    }
  };

  const sealedNotes = notes.filter((n) => n.security.sealed);
  const anchorableCount = sealedNotes.filter(isNoteEligibleForStarknetBatch).length;
  const excludedCount = sealedNotes.length - anchorableCount;
  const unsealedCount = notes.length - sealedNotes.length;
  const latestBatch = batches[0] ?? null;
  const shieldedBalance = wallet.shieldedBalanceStrk ?? 0;
  const viewingKey = wallet.shieldedViewingKey || '';
  const activePqScheme: StarknetPqSignatureScheme =
    wallet.pqSignatureScheme ?? 'ECDSA + SLH-DSA (Additive PQ)';

  const verifiableNotes = latestBatch
    ? notes.filter((n) => Boolean(latestBatch.proofs[n.id]))
    : [];

  const targetVerifyNote =
    verifiableNotes.find((n) => n.id === selectedVerifyNoteId) ?? verifiableNotes[0] ?? null;

  const capProgressPct = Math.min(
    100,
    Math.round(
      (wallet.sessionKey.spentThisWeekStrk / Math.max(0.01, wallet.sessionKey.weeklyCapStrk)) *
        100
    )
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

  const handleCopyViewingKey = () => {
    void navigator.clipboard?.writeText(viewingKey);
    setCopiedVk(true);
    setTimeout(() => setCopiedVk(false), 1600);
  };

  const handleConfirmPlainWordsAnchor = () => {
    setPlainWordsReviewOpen(false);
    onAnchorStarknetBatch();
  };

  return (
    <div className="flex flex-col h-full bg-[var(--surface-base)] overflow-y-auto">
      {/* Header */}
      <header className="px-5 md:px-8 py-5 border-b border-[var(--border-subtle)] flex flex-wrap items-center justify-between gap-4 shrink-0">
        <div>
          <div className="flex items-center gap-2">
            <StarknetLogo size={18} className="text-[var(--accent)]" />
            <h1 className="font-display text-lg font-semibold tracking-tight text-[var(--content-primary)]">
              Post-Quantum Vault &amp; Starknet (STRK)
            </h1>
          </div>
          <p className="text-xs text-[var(--content-secondary)] mt-0.5">
            Real NIST FIPS 203 ML-KEM-768 + FIPS 205 SLH-DSA local vault, live Starknet Sepolia RPC, SNIP-29 paymaster proxy and Plain Words TX clarity.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={onConnectSepoliaWallet}
            className="h-9 px-3.5 rounded-lg bg-[var(--surface-default)] hover:bg-[var(--surface-raised)] border border-[var(--border-default)] text-xs font-medium text-[var(--content-primary)] inline-flex items-center gap-1.5 transition-colors cursor-pointer whitespace-nowrap"
          >
            <Wallet className="w-3.5 h-3.5 text-[var(--accent)]" />
            {wallet.walletConnected
              ? `${wallet.walletProviderName || 'Wallet'} Connected`
              : 'Connect Sepolia Wallet'}
          </button>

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
            onClick={() => setPlainWordsReviewOpen((prev) => !prev)}
            disabled={isAnchoring || anchorableCount === 0}
            className="h-9 px-4 rounded-lg bg-[var(--accent)] hover:bg-[var(--accent-hover)] text-[var(--content-on-accent)] text-xs font-semibold inline-flex items-center gap-1.5 transition-colors disabled:opacity-50 cursor-pointer whitespace-nowrap"
          >
            {isAnchoring ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
            ) : (
              <Layers className="w-3.5 h-3.5" />
            )}
            Anchor Starknet Merkle Batch
          </button>

          {onAnchorViaPaymaster && (
            <button
              type="button"
              onClick={onAnchorViaPaymaster}
              disabled={
                isAnchoring ||
                anchorableCount === 0 ||
                !wallet.walletConnected ||
                !registryContractAddress.trim()
              }
              title={
                !wallet.walletConnected
                  ? 'Connect a Starknet wallet first'
                  : !registryContractAddress.trim()
                    ? 'Set the deployed LattisIntegrityRegistry contract address first'
                    : anchorableCount === 0
                      ? 'Seal at least one note first'
                      : 'Gasless anchoring through the server SNIP-29 paymaster proxy'
              }
              className="h-9 px-4 rounded-lg bg-[var(--status-success-muted)] hover:opacity-90 border border-[var(--status-success)]/30 text-xs font-semibold text-[var(--status-success)] inline-flex items-center gap-1.5 transition-colors disabled:opacity-50 cursor-pointer whitespace-nowrap"
            >
              <Coins className="w-3.5 h-3.5" />
              Paymaster Gasless Anchor
            </button>
          )}
        </div>
      </header>

      <div className="px-5 md:px-8 py-6 max-w-5xl space-y-6">
        {/* Live Starknet Sepolia Testnet RPC & Balance Lookup Strip */}
        <section
          aria-label="Live Starknet Sepolia Testnet Connection"
          className="p-4 rounded-xl bg-[var(--surface-default)] border border-[var(--border-subtle)] flex flex-wrap items-center justify-between gap-3"
        >
          <div className="flex flex-wrap items-center gap-3 text-xs">
            <span className="inline-flex items-center gap-1.5 font-medium text-[var(--content-primary)]">
              <StarknetLogo size={14} className="text-[var(--accent)]" />
              Starknet Sepolia Testnet
            </span>
            <span className="font-mono text-[11px] text-[var(--status-success)]">
              {sepoliaStatus?.online && sepoliaStatus.blockNumber !== null
                ? `Live Block #${sepoliaStatus.blockNumber.toLocaleString()}`
                : sepoliaLoading
                  ? 'Connecting to Sepolia RPC…'
                  : 'Sepolia RPC Standby'}
            </span>
            {typeof wallet.liveSepoliaBalanceStrk === 'number' && (
              <span className="font-mono text-[11px] text-[var(--accent)]">
                · On-Chain STRK: {wallet.liveSepoliaBalanceStrk.toFixed(4)}
              </span>
            )}
          </div>

          <form
            onSubmit={(e) => {
              e.preventDefault();
              const trimmed = sepoliaAddrInput.trim();
              if (trimmed) onLookupSepoliaAddress(trimmed);
            }}
            className="flex items-center gap-1.5"
          >
            <label htmlFor="sepolia-addr-lookup" className="sr-only">
              Starknet Sepolia address to check on-chain STRK balance
            </label>
            <input
              id="sepolia-addr-lookup"
              type="text"
              value={sepoliaAddrInput}
              onChange={(e) => setSepoliaAddrInput(e.target.value)}
              placeholder="0x… Sepolia address (live STRK)"
              className="h-8 w-52 sm:w-64 px-2.5 rounded-lg bg-[var(--surface-base)] border border-[var(--border-default)] text-xs font-mono text-[var(--content-primary)] placeholder:text-[var(--content-tertiary)] focus:outline-none focus:border-[var(--accent)]"
            />
            <button
              type="submit"
              disabled={!sepoliaAddrInput.trim()}
              className="h-8 px-2.5 rounded-lg bg-[var(--surface-raised)] hover:bg-[var(--surface-overlay)] border border-[var(--border-default)] text-xs font-medium text-[var(--content-primary)] inline-flex items-center gap-1 disabled:opacity-45 cursor-pointer"
            >
              <Search className="w-3.5 h-3.5" />
              Check
            </button>
            <button
              type="button"
              onClick={onRefreshSepolia}
              aria-label="Refresh Starknet Sepolia block height"
              className="h-8 w-8 rounded-lg bg-[var(--surface-raised)] hover:bg-[var(--surface-overlay)] border border-[var(--border-subtle)] flex items-center justify-center text-[var(--content-secondary)] hover:text-[var(--content-primary)] cursor-pointer"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${sepoliaLoading ? 'animate-spin' : ''}`} />
            </button>
          </form>

          {/* Optional Cairo 2.x On-Chain Registry Contract Address for Live Sepolia Invoke */}
          <div className="w-full pt-3 mt-1 border-t border-[var(--border-subtle)] flex flex-wrap items-center justify-between gap-2.5">
            <div className="text-[11.5px] text-[var(--content-secondary)] flex flex-wrap items-center gap-1.5">
              <span className="font-medium text-[var(--content-primary)]">
                Sepolia Registry Contract:
              </span>
              {registryContractAddress ? (
                <span className="font-mono text-[11px] text-[var(--status-success)]">
                  Live invoke enabled ({registryContractAddress.slice(0, 10)}…{registryContractAddress.slice(-6)})
                </span>
              ) : (
                <span className="text-[var(--content-tertiary)]">
                  Optional · Deploy <code className="font-mono text-[10.5px] text-[var(--content-secondary)]">contracts/lattis_integrity_registry.cairo</code> for on-chain invoke
                </span>
              )}
              <span className="font-mono text-[10.5px] text-[var(--content-tertiary)]">
                · SNIP-29 Paymaster:{' '}
                {paymasterStatus?.configured
                  ? paymasterStatus.available
                    ? `Live (${paymasterStatus.endpointHost || 'configured'})`
                    : 'configured but unavailable'
                  : 'not configured — local SLH-DSA preview fallback'}
              </span>
            </div>

            <form
              onSubmit={(e) => {
                e.preventDefault();
                onChangeRegistryContract(contractInput.trim());
              }}
              className="flex items-center gap-1.5"
            >
              <label htmlFor="sepolia-registry-contract" className="sr-only">
                Deployed Starknet Sepolia Cairo registry contract address
              </label>
              <input
                id="sepolia-registry-contract"
                type="text"
                value={contractInput}
                onChange={(e) => setContractInput(e.target.value)}
                placeholder="0x… Cairo Registry Address (optional)"
                className="h-8 w-56 sm:w-72 px-2.5 rounded-lg bg-[var(--surface-base)] border border-[var(--border-default)] text-xs font-mono text-[var(--content-primary)] placeholder:text-[var(--content-tertiary)] focus:outline-none focus:border-[var(--accent)]"
              />
              <button
                type="submit"
                className="h-8 px-2.5 rounded-lg bg-[var(--surface-raised)] hover:bg-[var(--surface-overlay)] border border-[var(--border-default)] text-xs font-medium text-[var(--content-primary)] cursor-pointer whitespace-nowrap"
              >
                Save
              </button>
              {registryContractAddress && (
                <button
                  type="button"
                  onClick={() => {
                    setContractInput('');
                    onChangeRegistryContract('');
                  }}
                  className="h-8 px-2 rounded-lg text-xs text-[var(--content-tertiary)] hover:text-[var(--status-danger)] cursor-pointer"
                >
                  Clear
                </button>
              )}
            </form>
          </div>
        </section>
        {/* Bramble-Inspired "Plain Words" Clear Signing Review Drawer */}
        {plainWordsReviewOpen && anchorableCount > 0 && (
          <section
            aria-label="Plain Words Starknet Transaction Review"
            className="p-5 rounded-xl bg-[var(--accent-muted)]/45 border border-[var(--accent)]/40 space-y-4"
          >
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <FileCheck2 className="w-4 h-4 text-[var(--accent)]" />
                <h2 className="font-display text-sm font-semibold text-[var(--content-primary)]">
                  Plain Words Transaction Review (No Blind Signing)
                </h2>
              </div>
              <span className="font-mono text-[11px] text-[var(--accent)]">
                Starknet Sepolia · Cairo Registry
              </span>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-3 gap-3 text-xs">
              <div className="p-3 rounded-lg bg-[var(--surface-base)] border border-[var(--border-subtle)]">
                <div className="text-[11px] text-[var(--content-tertiary)]">What You Are Approving</div>
                <p className="mt-1 text-[var(--content-primary)] leading-relaxed">
                  Anchor <strong>{anchorableCount} sealed note hashes</strong> into a single ZK-STARK Merkle root. Zero plaintext leaves this device.
                </p>
                {excludedCount > 0 && (
                  <p className="mt-1 text-[var(--content-secondary)]">
                    Excludes {excludedCount} sealed {excludedCount === 1 ? 'note' : 'notes'} without a verifiable digest on this device.
                  </p>
                )}
              </div>
              <div className="p-3 rounded-lg bg-[var(--surface-base)] border border-[var(--border-subtle)]">
                <div className="text-[11px] text-[var(--content-tertiary)]">Exact Fee &amp; Paymaster</div>
                <p className="mt-1 font-mono text-[var(--status-success)] font-semibold">
                  {wallet.stakedStrk >= 100
                    ? 'Preview: 0.0000 STRK (SNIP-29 sponsored quote)'
                    : 'Preview: 0.0018 STRK (direct gas quote)'}
                </p>
                <p className="mt-0.5 text-[11px] text-[var(--content-tertiary)]">
                  Real gas is paid by the paymaster service when the Paymaster Gasless Anchor succeeds; this button records a local SLH-DSA preview unless a live on-chain tx hash is returned. Staking is a local preview, not a paymaster quota.
                </p>
              </div>
              <div className="p-3 rounded-lg bg-[var(--surface-base)] border border-[var(--border-subtle)]">
                <div className="text-[11px] text-[var(--content-tertiary)]">Post-Quantum Signer</div>
                <p className="mt-1 font-medium text-[var(--content-primary)]">{activePqScheme}</p>
                <p className="mt-0.5 font-mono text-[11px] text-[var(--content-tertiary)] truncate">
                  {wallet.accountAddress
                    ? `${wallet.accountAddress.slice(0, 14)}…${wallet.accountAddress.slice(-6)}`
                    : 'No Sepolia wallet connected'}
                </p>
              </div>
            </div>

            <div className="flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setPlainWordsReviewOpen(false)}
                className="h-9 px-3.5 rounded-lg bg-[var(--surface-base)] border border-[var(--border-default)] text-xs font-medium text-[var(--content-secondary)] hover:text-[var(--content-primary)] cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleConfirmPlainWordsAnchor}
                className="h-9 px-4 rounded-lg bg-[var(--action-approve)] hover:bg-[var(--action-approve-hover)] text-[var(--action-approve-text)] text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer"
              >
                <ShieldCheck className="w-3.5 h-3.5" />
                Approve &amp; Sign Anchor
              </button>
            </div>
          </section>
        )}

        {/* Clear distinction between real PQ Vault / Sepolia RPC and simulated STRK billing controls */}
        <div className="px-4 py-2.5 rounded-xl bg-[var(--surface-default)] border border-[var(--border-subtle)] flex flex-wrap items-center justify-between gap-2 text-xs">
          <div className="flex items-center gap-2 text-[var(--content-secondary)]">
            <span className="px-2 py-0.5 rounded-md bg-[var(--accent-muted)] text-[var(--accent)] font-mono text-[10.5px] font-semibold uppercase tracking-wide">
              Preview · Simulated
            </span>
            <span>
              STRK compute deposits, staking, STRK20 shielding, and session spend meters below are local UI previews (no tokens move on-chain). PQ ML-KEM-768/SLH-DSA encryption and Sepolia RPC reads are live.
            </span>
          </div>
        </div>

        {/* Top KPI Strip (Flat Single-Elevation Grid) */}
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3.5">
          <div className="p-4 rounded-xl bg-[var(--surface-default)] border border-[var(--border-subtle)] cosmaxis-edge">
            <div className="flex items-center justify-between gap-1 text-[11px] text-[var(--content-tertiary)]">
              <span>Public STRK Compute</span>
              <span className="font-mono text-[10px] text-[var(--content-tertiary)]">Preview</span>
            </div>
            <div className="mt-1.5 font-mono text-xl font-semibold tabular-nums text-[var(--content-primary)]">
              {wallet.balanceStrk.toFixed(4)} <span className="text-xs text-[var(--accent)]">STRK</span>
            </div>
            <div className="mt-1 text-[11px] text-[var(--content-secondary)]">
              ~{Math.floor(wallet.balanceStrk / 0.0035).toLocaleString()} simulated AI reviews
            </div>
          </div>

          <div className="p-4 rounded-xl bg-[var(--surface-default)] border border-[var(--border-subtle)] cosmaxis-edge">
            <div className="flex items-center justify-between text-[11px] text-[var(--content-tertiary)]">
              <span>STRK20 Shielded Pool · Preview</span>
              <button
                type="button"
                onClick={() => setHideShielded((h) => !h)}
                aria-label={hideShielded ? 'Reveal shielded STRK balance' : 'Mask shielded STRK balance'}
                className="text-[var(--content-tertiary)] hover:text-[var(--content-primary)] cursor-pointer"
              >
                {hideShielded ? <Eye size={13} /> : <EyeOff size={13} />}
              </button>
            </div>
            <div className="mt-1.5 font-mono text-xl font-semibold tabular-nums text-[var(--content-primary)]">
              {hideShielded ? '••••' : shieldedBalance.toFixed(2)}{' '}
              <span className="text-xs text-[#a78bfa]">sSTRK</span>
            </div>
            <div className="mt-1 text-[11px] text-[var(--content-secondary)]">
              {viewingKey ? 'Simulated · Viewing key ready' : 'Simulated · No viewing key'}
            </div>
          </div>

          <div className="p-4 rounded-xl bg-[var(--surface-default)] border border-[var(--border-subtle)] cosmaxis-edge">
            <div className="flex items-center justify-between gap-1 text-[11px] text-[var(--content-tertiary)]">
              <span>Paymaster Gas Sponsorship</span>
              <span className="font-mono text-[10px] text-[var(--content-tertiary)]">Preview · UI only</span>
            </div>
            <div className="mt-1.5 font-mono text-xl font-semibold tabular-nums text-[var(--content-primary)]">
              {wallet.stakedStrk.toFixed(1)} <span className="text-xs text-[var(--content-tertiary)]">STRK</span>
            </div>
            <div className="mt-1 text-[11px] text-[var(--content-tertiary)]">
              Local preview of staked STRK. Actual sponsorship comes from the server SNIP-29 paymaster (paymaster_isAvailable) when you run Paymaster Gasless Anchor.
            </div>
          </div>

          <div className="p-4 rounded-xl bg-[var(--surface-default)] border border-[var(--border-subtle)] cosmaxis-edge">
            <div className="flex items-center justify-between gap-1 text-[11px] text-[var(--content-tertiary)]">
              <span>PQ Encrypted Vault</span>
              <span className="font-mono text-[10px] text-[var(--status-success)]">Live</span>
            </div>
            <div className="mt-1.5 font-mono text-xl font-semibold tabular-nums text-[var(--content-primary)]">
              {sealedNotes.length} / {notes.length}
            </div>
            <div className="mt-1 text-[11px] text-[var(--content-secondary)]">
              {batches.length} Starknet {batches.length === 1 ? 'batch' : 'batches'} anchored
            </div>
          </div>
        </div>

        {/* Two-Column Control Plane: Session Keys + STRK20 Shield & Additive PQ Upgrade */}
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
          {/* STRK Account Abstraction, Additive PQ Signature & Session Key */}
          <section className="p-5 rounded-xl bg-[var(--surface-default)] border border-[var(--border-subtle)] space-y-4">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Coins className="w-4 h-4 text-[var(--accent)]" />
                <h2 className="font-display text-sm font-semibold text-[var(--content-primary)]">
                  Starknet Smart Account &amp; Session Key
                </h2>
                <span className="px-1.5 py-0.5 rounded bg-[var(--surface-raised)] border border-[var(--border-subtle)] font-mono text-[10px] text-[var(--content-tertiary)]">
                  Simulated
                </span>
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
                <span className="text-[var(--content-tertiary)]">Account Address</span>
                <span className="font-mono text-[11px] text-[var(--content-secondary)]">
                  {wallet.accountAddress
                    ? `${wallet.accountAddress.slice(0, 12)}…${wallet.accountAddress.slice(-8)}`
                    : 'Not connected'}
                </span>
              </div>

              {/* Additive Post-Quantum Signature Upgrade Selector (Bramble Pattern) */}
              <div className="space-y-1.5 pt-1">
                <label
                  htmlFor="pq-scheme-select"
                  className="text-[11px] text-[var(--content-tertiary)] block"
                >
                  Additive Post-Quantum Account Signature (Upgrade In-Place)
                </label>
                <select
                  id="pq-scheme-select"
                  value={activePqScheme}
                  onChange={(e) =>
                    onChangePqScheme(e.target.value as StarknetPqSignatureScheme)
                  }
                  className="w-full h-9 px-3 rounded-lg bg-[var(--surface-base)] border border-[var(--border-default)] text-xs font-medium text-[var(--content-primary)] outline-none cursor-pointer"
                >
                  {PQ_SCHEMES.map((scheme) => (
                    <option
                      key={scheme}
                      value={scheme}
                      className="bg-[var(--surface-raised)] text-[var(--content-primary)]"
                    >
                      {scheme}
                    </option>
                  ))}
                </select>
              </div>

              <div className="flex items-center justify-between gap-2 pt-1">
                <span className="text-[var(--content-tertiary)]">Weekly Spend Meter</span>
                <span className="font-mono tabular-nums text-[var(--content-primary)]">
                  {wallet.sessionKey.spentThisWeekStrk.toFixed(4)} /{' '}
                  {wallet.sessionKey.weeklyCapStrk.toFixed(2)} STRK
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
                Simulate +10 STRK
              </button>
              <button
                type="button"
                onClick={() => onStakeStrk(25)}
                disabled={wallet.balanceStrk < 25}
                className="h-8 px-3 rounded-lg bg-[var(--surface-raised)] hover:bg-[var(--surface-overlay)] border border-[var(--border-subtle)] text-xs font-medium text-[var(--content-secondary)] hover:text-[var(--content-primary)] disabled:opacity-45 cursor-pointer"
              >
                Simulate Stake +25
              </button>
            </div>
          </section>

          {/* STRK20 Shielded Credits & Local ML-KEM-768 Keypair Panel */}
          <section className="p-5 rounded-xl bg-[var(--surface-default)] border border-[var(--border-subtle)] space-y-4">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <KeyRound className="w-4 h-4 text-[var(--status-success)]" />
                <h2 className="font-display text-sm font-semibold text-[var(--content-primary)]">
                  STRK20 Shielded Privacy &amp; ML-KEM Vault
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

            {/* STRK20 Shield / Unshield Controls */}
            <div className="p-3.5 rounded-lg bg-[var(--surface-base)] border border-[var(--border-subtle)] space-y-2.5">
              <div className="flex items-center justify-between gap-2">
                <div>
                  <div className="text-[11px] text-[var(--content-tertiary)]">
                    STRK20 Private Compute Pool (Simulated)
                  </div>
                  <div className="font-mono text-sm font-semibold text-[var(--content-primary)] tabular-nums">
                    {hideShielded ? '•••• sSTRK (Hidden)' : `${shieldedBalance.toFixed(2)} sSTRK`}
                  </div>
                </div>
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => onShieldStrk(5)}
                    disabled={wallet.balanceStrk < 5}
                    className="h-8 px-2.5 rounded-lg bg-[#a78bfa]/15 hover:bg-[#a78bfa]/25 border border-[#a78bfa]/35 text-xs font-medium text-[#c4b5fd] inline-flex items-center gap-1 cursor-pointer disabled:opacity-45"
                  >
                    <ArrowDownLeft className="w-3.5 h-3.5" />
                    Shield 5
                  </button>
                  <button
                    type="button"
                    onClick={() => onUnshieldStrk(5)}
                    disabled={shieldedBalance < 5}
                    className="h-8 px-2.5 rounded-lg bg-[var(--surface-raised)] hover:bg-[var(--surface-overlay)] border border-[var(--border-default)] text-xs font-medium text-[var(--content-secondary)] hover:text-[var(--content-primary)] inline-flex items-center gap-1 cursor-pointer disabled:opacity-45"
                  >
                    <ArrowUpRight className="w-3.5 h-3.5" />
                    Unshield 5
                  </button>
                </div>
              </div>

              {/* Opt-In Compliance Viewing Key */}
              <div className="pt-2 border-t border-[var(--border-subtle)] flex items-center justify-between gap-2 text-[11px]">
                <span className="text-[var(--content-tertiary)] truncate font-mono">
                  Viewing Key:{' '}
                  {!viewingKey
                    ? 'Not generated'
                    : showViewingKey
                      ? viewingKey
                      : `${viewingKey.slice(0, 14)}••••••••`}
                </span>
                {viewingKey && (
                  <div className="flex items-center gap-1 shrink-0">
                    <button
                      type="button"
                      onClick={() => setShowViewingKey((v) => !v)}
                      className="h-6 px-2 rounded bg-[var(--surface-default)] border border-[var(--border-subtle)] text-[var(--content-secondary)] hover:text-[var(--content-primary)] cursor-pointer"
                    >
                      {showViewingKey ? 'Hide' : 'Reveal'}
                    </button>
                    <button
                      type="button"
                      onClick={handleCopyViewingKey}
                      className="h-6 px-2 rounded bg-[var(--surface-default)] border border-[var(--border-subtle)] text-[var(--content-secondary)] hover:text-[var(--content-primary)] inline-flex items-center gap-1 cursor-pointer"
                    >
                      {copiedVk ? <Check size={10} /> : <Copy size={10} />}
                      <span>{copiedVk ? 'Copied' : 'Copy'}</span>
                    </button>
                  </div>
                )}
              </div>
            </div>

            {keyPair ? (
              <div className="space-y-2 text-xs">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[var(--content-tertiary)]">Local KEM (NIST FIPS 203)</span>
                  <span className="font-mono text-[11.5px] text-[var(--status-success)]">
                    {keyPair.fips203Verified ? 'ML-KEM-768 · Real 1088B CT' : keyPair.algorithm}
                  </span>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[var(--content-tertiary)]">PQ Signer (NIST FIPS 205)</span>
                  <span className="font-mono text-[11px] text-[var(--content-primary)]">
                    {keyPair.signingAlgorithm || 'SLH-DSA-SHAKE-128f'}
                  </span>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[var(--content-tertiary)]">Active Key ID</span>
                  <span className="font-mono text-[11.5px] text-[var(--accent)]">
                    {keyPair.keyId}
                  </span>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[var(--content-tertiary)]">Public Fingerprint</span>
                  <span className="font-mono text-[11px] text-[var(--content-secondary)]">
                    {keyPair.publicKeyFingerprint}
                  </span>
                </div>
              </div>
            ) : (
              <p className="text-xs text-[var(--content-tertiary)]">
                Initializing NIST FIPS 203 ML-KEM-768 keypair…
              </p>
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
          <div className="flex flex-wrap items-center gap-2 text-[11px]">
            <span
              className={`px-2 py-0.5 rounded-md font-mono text-[10px] font-semibold uppercase tracking-wide ${
                wallet.walletConnected && registryContractAddress.trim()
                  ? 'bg-[var(--status-success-muted)] text-[var(--status-success)]'
                  : 'bg-[var(--accent-muted)] text-[var(--accent)]'
              }`}
            >
              {wallet.walletConnected && registryContractAddress.trim()
                ? 'Live On-Chain available · Wallet or SNIP-29 Paymaster'
                : 'Local SLH-DSA Proof Preview only'}
            </span>
            <span className="text-[var(--content-tertiary)]">
              {wallet.walletConnected && registryContractAddress.trim()
                ? 'Anchoring submits anchor_merkle_root to the deployed registry (gas paid by the paymaster, or by the wallet with direct invoke).'
                : 'Connect a Starknet wallet and set the registry contract to anchor on-chain; until then anchors stay local SLH-DSA Sepolia block-bound proofs.'}
            </span>
          </div>

          {!latestBatch ? (
            <div className="py-5 text-xs text-[var(--content-secondary)] space-y-2">
              <p>
                No Starknet Merkle batch has been anchored yet. First seal your notes with ML-KEM-768 + AES-256-GCM, then click <strong>Anchor Starknet Merkle Batch</strong> to inspect the Plain Words review and commit your root.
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
                  <div className="flex items-center justify-between gap-2 text-[11px] text-[var(--content-tertiary)]">
                    <span className="inline-flex items-center gap-1.5">
                      {(latestBatch.anchorMode === 'sepolia_paymaster_tx' &&
                        latestBatch.paymasterAnchorStatus === 'pending') ? (
                        <span className="px-1.5 py-0.5 rounded bg-[var(--accent-muted)] text-[var(--accent)] font-mono text-[10px] uppercase tracking-wide">
                          Pending · Paymaster Confirmation
                        </span>
                      ) : latestBatch.anchorMode === 'sepolia_paymaster_tx' &&
                        latestBatch.paymasterAnchorStatus === 'dropped' ? (
                        <span className="px-1.5 py-0.5 rounded bg-[var(--status-danger-muted)] text-[var(--status-danger)] font-mono text-[10px] uppercase tracking-wide">
                          Dropped · Not On-Chain
                        </span>
                      ) : latestBatch.anchorMode === 'sepolia_paymaster_tx' &&
                        latestBatch.paymasterAnchorStatus === 'reverted' ? (
                        <span className="px-1.5 py-0.5 rounded bg-[var(--status-danger-muted)] text-[var(--status-danger)] font-mono text-[10px] uppercase tracking-wide">
                          Reverted · Not On-Chain
                        </span>
                      ) : latestBatch.anchorMode === 'sepolia_paymaster_tx' ? (
                        <span className="px-1.5 py-0.5 rounded bg-[var(--status-success-muted)] text-[var(--status-success)] font-mono text-[10px] uppercase tracking-wide">
                          Live · On-chain (Paymaster)
                        </span>
                      ) : latestBatch.anchorMode === 'sepolia_wallet_tx' ? (
                        <span className="px-1.5 py-0.5 rounded bg-[var(--status-success-muted)] text-[var(--status-success)] font-mono text-[10px] uppercase tracking-wide">
                          Live · On-chain (Wallet)
                        </span>
                      ) : (
                        <span className="px-1.5 py-0.5 rounded bg-[var(--accent-muted)] text-[var(--accent)] font-mono text-[10px] uppercase tracking-wide">
                          Local SLH-DSA Preview
                        </span>
                      )}
                      <span>
                        {latestBatch.anchorMode === 'sepolia_paymaster_tx' &&
                        latestBatch.paymasterAnchorStatus === 'pending'
                          ? `Waiting for SNIP-29 paymaster tracking confirmation${latestBatch.paymasterTrackingId ? ` (${latestBatch.paymasterTrackingId.slice(0, 14)}…)` : ''}`
                          : latestBatch.anchorMode === 'sepolia_paymaster_tx' &&
                              latestBatch.paymasterAnchorStatus === 'dropped'
                            ? 'Paymaster reported the transaction dropped; this root is not on-chain (local SLH-DSA proof retained)'
                            : latestBatch.anchorMode === 'sepolia_paymaster_tx' &&
                                latestBatch.paymasterAnchorStatus === 'reverted'
                              ? 'Transaction included but reverted on-chain; this root is not anchored (local SLH-DSA proof retained)'
                              : latestBatch.anchorMode === 'sepolia_paymaster_tx'
                              ? `Gasless anchoring on ${latestBatch.network} via SNIP-29 paymaster`
                              : latestBatch.anchorMode === 'sepolia_wallet_tx'
                                ? `${latestBatch.network} On-Chain TX`
                                : `${latestBatch.network} Block-Bound Receipt${latestBatch.sepoliaBlockNumber ? ` · #${latestBatch.sepoliaBlockNumber.toLocaleString()}` : ''} (not on-chain)`}
                      </span>
                    </span>
                    {latestBatch.explorerUrl && (
                      <a
                        href={latestBatch.explorerUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex items-center gap-1 text-[var(--accent)] hover:underline"
                      >
                        Voyager <ExternalLink className="w-3 h-3" />
                      </a>
                    )}
                  </div>
                  <div className="mt-0.5 font-mono text-[11.5px] text-[var(--content-secondary)] break-all">
                    {latestBatch.txHash}
                  </div>
                </div>
                <div className="md:col-span-2 pt-2 border-t border-[var(--border-subtle)] space-y-2">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-[11px] text-[var(--content-tertiary)]">
                      On-chain registry proof: query <code className="font-mono">get_root_timestamp</code> on{' '}
                      <code className="font-mono">LattisIntegrityRegistry</code>
                    </span>
                    <div className="flex flex-wrap items-center gap-2">
                    {latestBatch.anchorMode === 'sepolia_paymaster_tx' &&
                      latestBatch.paymasterAnchorStatus === 'pending' &&
                      onRefreshPaymasterStatus && (
                        <button
                          type="button"
                          onClick={onRefreshPaymasterStatus}
                          className="h-8 px-3 rounded-lg bg-[var(--surface-raised)] hover:bg-[var(--surface-overlay)] border border-[var(--border-default)] text-xs font-medium text-[var(--content-primary)] inline-flex items-center gap-1.5 cursor-pointer"
                        >
                          <Loader2 className="w-3.5 h-3.5 text-[var(--accent)]" />
                          Refresh paymaster status
                        </button>
                      )}
                    <button
                      type="button"
                      disabled={!onVerifyRegistryRoot || !registryContractAddress.trim() || onChainRootResult?.checking}
                      onClick={() => void handleCheckRegistryRoot(latestBatch)}
                      className="h-8 px-3 rounded-lg bg-[var(--surface-raised)] hover:bg-[var(--surface-overlay)] border border-[var(--border-default)] text-xs font-medium text-[var(--content-primary)] inline-flex items-center gap-1.5 disabled:opacity-50 cursor-pointer"
                    >
                      {onChainRootResult?.checking ? (
                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      ) : (
                        <ShieldCheck className="w-3.5 h-3.5 text-[var(--accent)]" />
                      )}
                      Verify root on-chain
                    </button>
                    </div>
                  </div>
                  {onChainRootResult && onChainRootResult.batchId === latestBatch.batchId && !onChainRootResult.checking && (
                    <div
                      role="status"
                      className={`p-3 rounded-lg border text-xs space-y-1 ${
                        onChainRootResult.error
                          ? 'bg-[var(--status-danger-muted)] border-[var(--status-danger)]/30 text-[var(--status-danger)]'
                          : onChainRootResult.result?.found
                            ? 'bg-[var(--status-success-muted)] border-[var(--status-success)]/30 text-[var(--status-success)]'
                            : 'bg-[var(--surface-raised)] border-[var(--border-default)] text-[var(--content-secondary)]'
                      }`}
                    >
                      {onChainRootResult.error ? (
                        <span>{onChainRootResult.error}</span>
                      ) : onChainRootResult.result?.found ? (
                        <>
                          <div className="font-semibold">
                            Root found on-chain · anchored at {new Date(onChainRootResult.result.anchoredAt * 1000).toLocaleString()} · {onChainRootResult.result.leafCount} leaves
                          </div>
                          <div className="font-mono text-[11px] break-all">
                            {onChainRootResult.result.contractAddress} · {onChainRootResult.result.explorerUrl}
                          </div>
                        </>
                      ) : (
                        <span>
                          This root is not anchored in the configured registry contract for {onChainRootResult.result?.owner || 'this account'} — this batch is a local SLH-DSA preview until a wallet or paymaster transaction anchors it.
                        </span>
                      )}
                    </div>
                  )}
                </div>
                {latestBatch.pqSignatureAlg && (
                  <div className="md:col-span-2 pt-2 border-t border-[var(--border-subtle)] flex flex-wrap items-center justify-between gap-2">
                    <span className="text-[11px] text-[var(--status-success)] font-medium">
                      Signed with {latestBatch.pqSignatureAlg}
                    </span>
                    <span className="font-mono text-[11px] text-[var(--content-tertiary)]">
                      PK: {latestBatch.pqPublicKeyHex?.slice(0, 20)}… · Sig:{' '}
                      {latestBatch.pqSignatureHex ? `${Math.round(latestBatch.pqSignatureHex.length / 2).toLocaleString()}B` : ''}
                    </span>
                  </div>
                )}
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
                    verifyResult.result.unavailable
                      ? 'bg-[var(--surface-raised)] border-[var(--border-default)] text-[var(--content-secondary)]'
                      : verifyResult.result.valid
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
                      {verifyResult.result.unavailable
                        ? 'Verification unavailable'
                        : verifyResult.result.valid
                        ? `Verified: "${verifyResult.noteTitle}"`
                        : `Tamper Detected on "${verifyResult.noteTitle}"`}
                    </span>
                  </div>
                  <p className="opacity-90">{verifyResult.result.reason}</p>
                  {!verifyResult.result.unavailable && (
                    <div className="font-mono text-[11px] opacity-85 break-all">
                      Computed Root: {verifyResult.result.computedRoot}
                    </div>
                  )}
                </div>
              )}
            </div>
          )}
        </section>

        {/* Itemized STRK Compute & Integrity Ledger */}
        <section className="rounded-xl bg-[var(--surface-default)] border border-[var(--border-subtle)] overflow-hidden">
          <div className="px-5 py-3.5 border-b border-[var(--border-subtle)] flex items-center justify-between">
            <h2 className="font-display text-sm font-semibold text-[var(--content-primary)]">
              STRK Compute &amp; Integrity Ledger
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
                {wallet.ledger.slice(0, 14).map((entry) => (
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
