import React, { useEffect, useState } from 'react';
import {
  Check,
  Cloud,
  Copy,
  ExternalLink,
  KeyRound,
  Lock,
  LogOut,
  RefreshCw,
  Share2,
  ShieldCheck,
  Trash2,
  Unlock,
  X,
} from 'lucide-react';
import { Note, OtpShareRecord, SharedNotePayload, UserAccountState } from '../types';
import { decryptOtpShare, encryptNoteForOtpShare, hashOtp } from '../core/otpShare';
import {
  fetchOtpShare,
  loadLocalOtpShares,
  revokeOtpShare,
  saveLocalOtpShare,
  saveOtpShareToFirestore,
  unlockOtpShareFromCloud,
} from '../services/firebase';
import { CategoryIcon, CosmaxisLogo, GoogleLogo } from './BrandIcons';

/* -------------------------------------------------------------------------- */
/* 1. Google Account & Registration Modal                                     */
/* -------------------------------------------------------------------------- */

interface AccountModalProps {
  isOpen: boolean;
  onClose: () => void;
  account: UserAccountState;
  hasPendingSealedUploads: boolean;
  pqKeyFingerprint: string;
  activeShares: OtpShareRecord[];
  authBusy: boolean;
  authError: string | null;
  onGoogleSignIn: () => void;
  onSignOut: () => void;
  onSyncNow: () => void;
  onRevokeShare: (share: OtpShareRecord) => void;
  onTestUnlockShare: (shareId: string) => void;
}

export const AccountModal: React.FC<AccountModalProps> = ({
  isOpen,
  onClose,
  account,
  hasPendingSealedUploads,
  pqKeyFingerprint,
  activeShares,
  authBusy,
  authError,
  onGoogleSignIn,
  onSignOut,
  onSyncNow,
  onRevokeShare,
  onTestUnlockShare,
}) => {
  const [copiedId, setCopiedId] = useState<string | null>(null);

  if (!isOpen) return null;

  const copyShareUrl = (shareId: string) => {
    const url = `${window.location.origin}${window.location.pathname}?share=${shareId}`;
    void navigator.clipboard?.writeText(url);
    setCopiedId(shareId);
    setTimeout(() => setCopiedId(null), 1800);
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/65 backdrop-blur-xs p-4"
      onClick={onClose}
    >
      <div
        className="w-full max-w-lg rounded-2xl bg-[var(--bg-surface)] border border-[var(--border-strong)] shadow-2xl overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="px-5 py-4 border-b border-[var(--border-subtle)] flex items-center justify-between">
          <div className="flex items-center gap-2.5">
            <CosmaxisLogo size={18} className="text-[var(--accent-primary)]" />
            <h2 className="font-display text-base font-semibold text-[var(--text-primary)]">
              Account &amp; Cloud Sync
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 rounded-lg text-[var(--text-tertiary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-raised)] cursor-pointer"
            aria-label="Close account modal"
          >
            <X size={16} />
          </button>
        </div>

        <div className="p-5 space-y-5 max-h-[75vh] overflow-y-auto">
          {!account ? (
            <div className="rounded-xl bg-[var(--bg-canvas)] border border-[var(--border-default)] p-5 text-center space-y-4">
              <div className="w-12 h-12 rounded-xl bg-[var(--bg-surface)] border border-[var(--border-default)] mx-auto flex items-center justify-center">
                <GoogleLogo size={24} />
              </div>
              <div>
                <h3 className="font-display text-base font-semibold text-[var(--text-primary)]">
                  Sign in or Register with Google
                </h3>
                <p className="text-xs text-[var(--text-secondary)] mt-1 leading-relaxed">
                  First-time Google sign-in automatically registers your Cosmaxis Lattis profile,
                  syncs your workspace across devices, and enables cloud-hosted 6-digit OTP note shares.
                </p>
              </div>

              {authError && (
                <div className="p-2.5 rounded-lg bg-[var(--semantic-danger)]/12 border border-[var(--semantic-danger)]/30 text-xs text-[var(--semantic-danger)] text-left">
                  {authError}
                </div>
              )}

              <button
                type="button"
                onClick={onGoogleSignIn}
                disabled={authBusy}
                className="w-full h-11 rounded-xl bg-white hover:bg-neutral-100 text-neutral-900 font-medium text-sm flex items-center justify-center gap-2.5 border border-neutral-300 transition-colors cursor-pointer disabled:opacity-60"
              >
                <GoogleLogo size={18} />
                <span>{authBusy ? 'Connecting to Google…' : 'Continue with Google'}</span>
              </button>

              <p className="text-[11px] text-[var(--text-tertiary)]">
                Google OAuth only · Your ML-KEM-768 vault secret stays strictly on this device.
              </p>
            </div>
          ) : (
            <div className="rounded-xl bg-[var(--bg-canvas)] border border-[var(--border-default)] p-4 space-y-3">
              <div className="flex items-center justify-between gap-3">
                <div className="flex items-center gap-3 min-w-0">
                  {account.photoURL ? (
                    <img
                      src={account.photoURL}
                      alt={account.displayName}
                      className="w-10 h-10 rounded-full object-cover border border-[var(--border-strong)]"
                    />
                  ) : (
                    <div className="w-10 h-10 rounded-full bg-[var(--accent-muted)] text-[var(--accent-primary)] flex items-center justify-center font-semibold">
                      {account.displayName.slice(0, 1).toUpperCase()}
                    </div>
                  )}
                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5">
                      <p className="text-sm font-semibold text-[var(--text-primary)] truncate">
                        {account.displayName}
                      </p>
                      <GoogleLogo size={13} />
                    </div>
                    <p className="text-xs text-[var(--text-secondary)] truncate">{account.email}</p>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={onSignOut}
                  className="h-8 px-2.5 rounded-lg border border-[var(--border-default)] hover:bg-[var(--bg-raised)] text-xs text-[var(--text-secondary)] hover:text-[var(--text-primary)] flex items-center gap-1.5 cursor-pointer"
                >
                  <LogOut size={13} />
                  <span>Sign Out</span>
                </button>
              </div>

              <div className="pt-3 border-t border-[var(--border-subtle)] flex flex-wrap items-center justify-between gap-2 text-xs">
                <div className="flex items-center gap-2 text-[var(--text-secondary)]">
                  <Cloud size={14} className="text-[var(--semantic-success)]" />
                  <span>
                    {account.syncStatus === 'syncing'
                      ? 'Syncing workspace…'
                      : hasPendingSealedUploads
                      ? 'Sealed notes pending — use Sync Now to retry'
                      : account.syncStatus === 'error'
                      ? 'Sync paused (retry to reconnect)'
                      : 'Cloud Workspace Registered & Synced'}
                  </span>
                </div>
                <button
                  type="button"
                  onClick={onSyncNow}
                  className="text-[var(--accent-primary)] hover:underline font-medium flex items-center gap-1 cursor-pointer"
                >
                  <RefreshCw size={12} />
                  <span>Sync Now</span>
                </button>
              </div>

              <div className="text-[11px] font-mono text-[var(--text-tertiary)] truncate">
                Device PQ Key: {pqKeyFingerprint}
              </div>
            </div>
          )}

          {/* Active OTP Shares Management */}
          <div className="space-y-2.5">
            <div className="flex items-center justify-between">
              <h3 className="text-xs font-semibold uppercase tracking-wider text-[var(--text-tertiary)]">
                Active OTP Encrypted Shares ({activeShares.length})
              </h3>
            </div>

            {activeShares.length === 0 ? (
              <p className="text-xs text-[var(--text-tertiary)] py-3 text-center rounded-lg border border-dashed border-[var(--border-default)]">
                No active OTP shares yet. Open any note and click <strong>Share OTP</strong> to create one.
              </p>
            ) : (
              <div className="space-y-2">
                {activeShares.map((share) => {
                  const expired = Date.now() > share.expiresAtMs;
                  return (
                    <div
                      key={share.shareId}
                      className="p-3 rounded-lg bg-[var(--bg-canvas)] border border-[var(--border-subtle)] flex items-center justify-between gap-2"
                    >
                      <div className="min-w-0">
                        <p className="text-xs font-semibold text-[var(--text-primary)] truncate">
                          {share.titleHint}
                        </p>
                        <p className="text-[11px] font-mono text-[var(--text-tertiary)] mt-0.5">
                          ID: {share.shareId} · {share.storageMode === 'local' ? 'Local' : 'Cloud'}{' '}
                          · {expired ? 'Expired' : `Expires ${new Date(share.expiresAtMs).toLocaleDateString()}`}
                        </p>
                      </div>
                      <div className="flex items-center gap-1 shrink-0">
                        <button
                          type="button"
                          onClick={() => copyShareUrl(share.shareId)}
                          className="h-7 px-2 rounded bg-[var(--bg-surface)] hover:bg-[var(--bg-raised)] border border-[var(--border-default)] text-[11px] text-[var(--text-primary)] flex items-center gap-1 cursor-pointer"
                        >
                          {copiedId === share.shareId ? <Check size={11} /> : <Copy size={11} />}
                          <span>{copiedId === share.shareId ? 'Copied' : 'Link'}</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            onClose();
                            onTestUnlockShare(share.shareId);
                          }}
                          className="h-7 px-2 rounded bg-[var(--bg-surface)] hover:bg-[var(--bg-raised)] border border-[var(--border-default)] text-[11px] text-[var(--accent-primary)] flex items-center gap-1 cursor-pointer"
                          title="Open OTP unlock view"
                        >
                          <ExternalLink size={11} />
                        </button>
                        <button
                          type="button"
                          onClick={() => onRevokeShare(share)}
                          className="h-7 px-2 rounded hover:bg-[var(--semantic-danger)]/15 text-[var(--text-tertiary)] hover:text-[var(--semantic-danger)] cursor-pointer"
                          title="Revoke share link"
                        >
                          <Trash2 size={12} />
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};

/* -------------------------------------------------------------------------- */
/* 2. Create OTP Encrypted Share Modal                                        */
/* -------------------------------------------------------------------------- */

interface OtpShareModalProps {
  note: Note | null;
  account: UserAccountState;
  onClose: () => void;
  onShareCreated: (record: OtpShareRecord) => void;
  onOpenUnlockPreview: (shareId: string) => void;
}

const TTL_OPTIONS = [
  { label: '15 minutes', ms: 15 * 60 * 1000 },
  { label: '24 hours', ms: 24 * 60 * 60 * 1000 },
  { label: '7 days', ms: 7 * 24 * 60 * 60 * 1000 },
];

export const OtpShareModal: React.FC<OtpShareModalProps> = ({
  note,
  account,
  onClose,
  onShareCreated,
  onOpenUnlockPreview,
}) => {
  const [ttlMs, setTtlMs] = useState<number>(TTL_OPTIONS[1].ms);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [created, setCreated] = useState<{ record: OtpShareRecord; otp: string } | null>(null);
  const [cloudSaveError, setCloudSaveError] = useState<string | null>(null);
  const [copiedField, setCopiedField] = useState<'otp' | 'link' | null>(null);

  useEffect(() => {
    setCreated(null);
    setError(null);
    setCloudSaveError(null);
  }, [note?.id]);

  if (!note) return null;

  const shareUrl = created
    ? `${window.location.origin}${window.location.pathname}?share=${created.record.shareId}`
    : '';

  const handleGenerate = async () => {
    setBusy(true);
    setError(null);
    setCloudSaveError(null);
    try {
      const ownerId = account?.uid || 'local-device';
      const ownerName = account?.displayName || 'Local Cosmaxis User';
      const { record, otp } = await encryptNoteForOtpShare({
        note,
        ownerId,
        ownerName,
        ttlMs,
      });

      let storedRecord: OtpShareRecord = { ...record, storageMode: 'local' };
      saveLocalOtpShare(storedRecord);

      if (account?.emailVerified) {
        try {
          storedRecord = await saveOtpShareToFirestore(record);
        } catch (err) {
          // Keep local share available if Firestore write fails
          setCloudSaveError(err instanceof Error ? err.message : 'The cloud copy could not be saved.');
        }
      }

      setCreated({ record: storedRecord, otp });
      onShareCreated(storedRecord);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to create encrypted OTP share.');
    } finally {
      setBusy(false);
    }
  };

  const copyText = (text: string, field: 'otp' | 'link') => {
    void navigator.clipboard?.writeText(text);
    setCopiedField(field);
    setTimeout(() => setCopiedField(null), 1800);
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/65 backdrop-blur-xs p-4"
      onClick={onClose}
    >
      <div
        className="w-full max-w-md rounded-2xl bg-[var(--bg-surface)] border border-[var(--border-strong)] shadow-2xl overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="px-5 py-4 border-b border-[var(--border-subtle)] flex items-center justify-between">
          <div className="flex items-center gap-2">
            <Share2 size={17} className="text-[var(--accent-primary)]" />
            <h2 className="font-display text-base font-semibold text-[var(--text-primary)]">
              Share Note with 6-Digit OTP
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 rounded-lg text-[var(--text-tertiary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-raised)] cursor-pointer"
            aria-label="Close share modal"
          >
            <X size={16} />
          </button>
        </div>

        <div className="p-5 space-y-4">
          <div className="p-3 rounded-xl bg-[var(--bg-canvas)] border border-[var(--border-subtle)] flex items-center gap-2.5">
            <CategoryIcon category={note.category} size={16} />
            <div className="min-w-0">
              <p className="text-sm font-semibold text-[var(--text-primary)] truncate">
                {note.title || 'Untitled Note'}
              </p>
              <p className="text-[11px] text-[var(--text-tertiary)]">
                Encrypted client-side with AES-256-GCM derived from a one-time 6-digit code
              </p>
            </div>
          </div>

          {!created ? (
            <>
              <div className="space-y-1.5">
                <label className="text-xs font-medium text-[var(--text-secondary)]">
                  Link Expiration
                </label>
                <div className="grid grid-cols-3 gap-2">
                  {TTL_OPTIONS.map((opt) => (
                    <button
                      key={opt.label}
                      type="button"
                      onClick={() => setTtlMs(opt.ms)}
                      className={`h-9 rounded-lg text-xs font-medium border transition-colors cursor-pointer ${
                        ttlMs === opt.ms
                          ? 'bg-[var(--accent-muted)] border-[var(--accent-primary)] text-[var(--accent-primary)]'
                          : 'bg-[var(--bg-canvas)] border-[var(--border-default)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]'
                      }`}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              </div>

              {!account && (
                <p className="text-[11px] text-[var(--semantic-warning)] bg-[var(--semantic-warning)]/10 border border-[var(--semantic-warning)]/25 rounded-lg p-2.5">
                  You are signed out: share will work on this browser for testing. Sign in with Google to host cross-device cloud OTP links.
                </p>
              )}

              {error && (
                <p className="text-xs text-[var(--semantic-danger)]">{error}</p>
              )}

              <button
                type="button"
                onClick={handleGenerate}
                disabled={busy}
                className="w-full h-10 rounded-xl bg-[var(--accent-primary)] hover:bg-[var(--accent-hover)] text-[var(--accent-on)] text-sm font-medium flex items-center justify-center gap-2 transition-colors cursor-pointer disabled:opacity-60"
              >
                <Lock size={15} />
                <span>{busy ? 'Encrypting with AES-256-GCM…' : 'Generate Encrypted OTP Link'}</span>
              </button>
            </>
          ) : (
            <div className="space-y-4">
              <div className="rounded-xl bg-[var(--bg-canvas)] border border-[var(--accent-primary)]/40 p-4 text-center space-y-2">
                <p className="text-[11px] font-medium uppercase tracking-wider text-[var(--text-tertiary)]">
                  One-Time 6-Digit Unlock Code
                </p>
                <div className="font-mono text-3xl font-bold tracking-[0.28em] text-[var(--accent-primary)] tabular-nums">
                  {created.otp}
                </div>
                <button
                  type="button"
                  onClick={() => copyText(created.otp, 'otp')}
                  className="inline-flex items-center gap-1.5 h-8 px-3 rounded-lg bg-[var(--bg-surface)] hover:bg-[var(--bg-raised)] border border-[var(--border-default)] text-xs font-medium text-[var(--text-primary)] cursor-pointer"
                >
                  {copiedField === 'otp' ? <Check size={13} /> : <Copy size={13} />}
                  <span>{copiedField === 'otp' ? 'OTP Copied' : 'Copy 6-Digit OTP'}</span>
                </button>
              </div>

              <div className="space-y-1.5">
                <label className="text-xs font-medium text-[var(--text-secondary)]">
                  Encrypted Share URL ({created.record.storageMode === 'local' ? 'Local Preview' : 'Cloud Synced'})
                </label>
                <div className="flex items-center gap-2">
                  <input
                    type="text"
                    readOnly
                    value={shareUrl}
                    className="flex-1 h-9 px-3 rounded-lg bg-[var(--bg-canvas)] border border-[var(--border-default)] font-mono text-xs text-[var(--text-secondary)] outline-none"
                  />
                  <button
                    type="button"
                    onClick={() => copyText(shareUrl, 'link')}
                    className="h-9 px-3 rounded-lg bg-[var(--bg-raised)] hover:bg-[var(--bg-overlay)] border border-[var(--border-strong)] text-xs font-medium text-[var(--text-primary)] flex items-center gap-1.5 cursor-pointer"
                  >
                    {copiedField === 'link' ? <Check size={13} /> : <Copy size={13} />}
                    <span>{copiedField === 'link' ? 'Copied' : 'Copy'}</span>
                  </button>
                </div>
              </div>

              {cloudSaveError && (
                <p
                  role="alert"
                  className="text-[11px] text-[var(--semantic-warning)] bg-[var(--semantic-warning)]/10 border border-[var(--semantic-warning)]/25 rounded-lg p-2.5"
                >
                  This link only opens in this browser because the cloud copy was not saved. {cloudSaveError}
                </p>
              )}

              <div className="flex items-center justify-between gap-2 pt-1">
                <button
                  type="button"
                  onClick={() => {
                    const id = created.record.shareId;
                    onClose();
                    onOpenUnlockPreview(id);
                  }}
                  className="h-9 px-3.5 rounded-lg bg-[var(--accent-muted)] hover:bg-[var(--accent-primary)]/25 text-[var(--accent-primary)] text-xs font-medium flex items-center gap-1.5 cursor-pointer"
                >
                  <Unlock size={13} />
                  <span>Test OTP Unlock</span>
                </button>
                <button
                  type="button"
                  onClick={onClose}
                  className="h-9 px-4 rounded-lg bg-[var(--bg-raised)] text-xs font-medium text-[var(--text-primary)] cursor-pointer"
                >
                  Done
                </button>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};

/* -------------------------------------------------------------------------- */
/* 3. OTP Unlock View Modal (?share=<shareId>)                                */
/* -------------------------------------------------------------------------- */

interface OtpUnlockModalProps {
  shareId: string | null;
  onClose: () => void;
  onImportSharedNote: (payload: SharedNotePayload) => void;
}

export const OtpUnlockModal: React.FC<OtpUnlockModalProps> = ({
  shareId,
  onClose,
  onImportSharedNote,
}) => {
  const [record, setRecord] = useState<OtpShareRecord | null>(null);
  const [loading, setLoading] = useState(false);
  const [otpInput, setOtpInput] = useState('');
  const [unlocking, setUnlocking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [unlocked, setUnlocked] = useState<SharedNotePayload | null>(null);

  useEffect(() => {
    if (!shareId) {
      setRecord(null);
      setUnlocked(null);
      setOtpInput('');
      setError(null);
      return;
    }

    let cancelled = false;
    setLoading(true);
    setError(null);
    setUnlocked(null);
    setOtpInput('');

    fetchOtpShare(shareId)
      .then((found) => {
        if (cancelled) return;
        if (!found) {
          setError('Shared note not found or has been revoked.');
        } else {
          setRecord(found);
        }
      })
      .catch((err) => {
        if (cancelled) return;
        const localFallback = loadLocalOtpShares().find((s) => s.shareId === shareId);
        if (localFallback) {
          setRecord(localFallback);
        } else {
          setError(
            err instanceof Error ? err.message : 'Could not retrieve encrypted share record.'
          );
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [shareId]);

  if (!shareId) return null;

  const handleUnlock = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!record) return;
    setUnlocking(true);
    setError(null);
    try {
      let targetRecord = record;
      if (record.storageMode === 'postgres' && !record.encryptedPayload) {
        const cleanOtp = otpInput.replace(/\s+/g, '').trim();
        if (!/^\d{6}$/.test(cleanOtp)) {
          throw new Error('Enter a valid 6-digit OTP code.');
        }
        const verifier = await hashOtp(cleanOtp, record.saltHex);
        targetRecord = await unlockOtpShareFromCloud(record.shareId, verifier);
      }
      const payload = await decryptOtpShare(targetRecord, otpInput);
      setUnlocked(payload);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to unlock note.');
    } finally {
      setUnlocking(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 backdrop-blur-xs p-4"
      onClick={onClose}
    >
      <div
        className="w-full max-w-lg rounded-2xl bg-[var(--bg-surface)] border border-[var(--border-strong)] shadow-2xl overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="px-5 py-4 border-b border-[var(--border-subtle)] flex items-center justify-between">
          <div className="flex items-center gap-2">
            <KeyRound size={17} className="text-[var(--accent-primary)]" />
            <h2 className="font-display text-base font-semibold text-[var(--text-primary)]">
              {unlocked ? 'Decrypted Shared Note' : 'Unlock OTP-Encrypted Note'}
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 rounded-lg text-[var(--text-tertiary)] hover:text-[var(--text-primary)] hover:bg-[var(--bg-raised)] cursor-pointer"
            aria-label="Close unlock dialog"
          >
            <X size={16} />
          </button>
        </div>

        <div className="p-5 space-y-4 max-h-[75vh] overflow-y-auto">
          {loading ? (
            <p className="text-sm text-[var(--text-secondary)] text-center py-6">
              Retrieving encrypted payload…
            </p>
          ) : !record ? (
            <div className="p-4 rounded-xl bg-[var(--semantic-danger)]/10 border border-[var(--semantic-danger)]/30 text-sm text-[var(--semantic-danger)]">
              {error || 'Share link unavailable.'}
            </div>
          ) : !unlocked ? (
            <form onSubmit={handleUnlock} className="space-y-4">
              <div className="p-3.5 rounded-xl bg-[var(--bg-canvas)] border border-[var(--border-subtle)] space-y-1">
                <p className="text-xs text-[var(--text-tertiary)]">
                  Shared by <strong className="text-[var(--text-primary)]">{record.ownerName}</strong>
                </p>
                <p className="text-sm font-semibold text-[var(--text-primary)]">{record.titleHint}</p>
                <p className="text-[11px] font-mono text-[var(--text-tertiary)]">
                  AES-256-GCM · Share ID: {record.shareId}
                </p>
              </div>

              <div className="space-y-1.5">
                <label
                  htmlFor="otp-unlock-input"
                  className="text-xs font-medium text-[var(--text-secondary)]"
                >
                  Enter 6-Digit OTP Code
                </label>
                <input
                  id="otp-unlock-input"
                  type="text"
                  inputMode="numeric"
                  maxLength={6}
                  autoFocus
                  placeholder="000000"
                  value={otpInput}
                  onChange={(e) => setOtpInput(e.target.value.replace(/\D/g, '').slice(0, 6))}
                  className="w-full h-12 px-4 rounded-xl bg-[var(--bg-canvas)] border border-[var(--border-strong)] focus:border-[var(--accent-primary)] font-mono text-2xl tracking-[0.35em] text-center text-[var(--text-primary)] outline-none tabular-nums"
                />
              </div>

              {error && (
                <div className="p-2.5 rounded-lg bg-[var(--semantic-danger)]/12 border border-[var(--semantic-danger)]/30 text-xs text-[var(--semantic-danger)]">
                  {error}
                </div>
              )}

              <button
                type="submit"
                disabled={unlocking || otpInput.length !== 6}
                className="w-full h-10 rounded-xl bg-[var(--accent-primary)] hover:bg-[var(--accent-hover)] text-[var(--accent-on)] text-sm font-medium flex items-center justify-center gap-2 transition-colors cursor-pointer disabled:opacity-50"
              >
                <Unlock size={15} />
                <span>{unlocking ? 'Verifying & Decrypting…' : 'Decrypt Shared Note'}</span>
              </button>
            </form>
          ) : (
            <div className="space-y-4">
              <div className="flex items-center gap-2 text-xs text-[var(--semantic-success)]">
                <ShieldCheck size={15} />
                <span>Verified 6-digit OTP and decrypted client-side</span>
              </div>

              <div className="rounded-xl bg-[var(--bg-canvas)] border border-[var(--border-default)] p-4 space-y-2.5">
                <div className="flex items-center gap-2 text-xs text-[var(--text-secondary)]">
                  <CategoryIcon category={unlocked.category} size={14} />
                  <span>{unlocked.category}</span>
                  <span>·</span>
                  <span>From {unlocked.sharedBy}</span>
                </div>
                <h3 className="font-display text-lg font-semibold text-[var(--text-primary)]">
                  {unlocked.title}
                </h3>
                {unlocked.summary && (
                  <p className="text-xs text-[var(--text-secondary)] italic border-l-2 border-[var(--border-strong)] pl-2.5">
                    {unlocked.summary}
                  </p>
                )}
                <pre className="whitespace-pre-wrap font-sans text-sm text-[var(--text-primary)] leading-relaxed pt-2 border-t border-[var(--border-subtle)]">
                  {unlocked.content}
                </pre>
              </div>

              <div className="flex items-center justify-end gap-2">
                <button
                  type="button"
                  onClick={onClose}
                  className="h-9 px-3.5 rounded-lg border border-[var(--border-default)] text-xs font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)] cursor-pointer"
                >
                  Close
                </button>
                <button
                  type="button"
                  onClick={() => {
                    onImportSharedNote(unlocked);
                    onClose();
                  }}
                  className="h-9 px-4 rounded-lg bg-[var(--accent-primary)] hover:bg-[var(--accent-hover)] text-[var(--accent-on)] text-xs font-medium flex items-center gap-1.5 cursor-pointer"
                >
                  <Check size={14} />
                  <span>Save Copy to My Workspace</span>
                </button>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};

export { revokeOtpShare };
