import React, { useState } from 'react';
import {
  Check,
  Cloud,
  Copy,
  Download,
  ExternalLink,
  KeyRound,
  LogOut,
  RefreshCw,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import { OtpShareRecord, UserAccountState } from '../types';
import { validateBackupPassphrase } from '../core/pqKeyBackup';
import { CosmaxisLogo, GoogleLogo } from './BrandIcons';

interface KeyBackupExportResult {
  json: string;
  keyId: string;
}

interface KeyBackupImportResult {
  keyId: string;
  recoveredCount: number;
}

interface AccountModalProps {
  isOpen: boolean;
  onClose: () => void;
  account: UserAccountState;
  hasPendingSealedUploads: boolean;
  pqKeyFingerprint: string;
  pqKeyAvailable: boolean;
  activeShares: OtpShareRecord[];
  authBusy: boolean;
  authError: string | null;
  onGoogleSignIn: () => void;
  onSignOut: () => void;
  onSyncNow: () => void;
  onRevokeShare: (share: OtpShareRecord) => void;
  onTestUnlockShare: (shareId: string) => void;
  onExportKeyBackup: (passphrase: string) => Promise<KeyBackupExportResult>;
  onImportKeyBackup: (bundleJson: string, passphrase: string) => Promise<KeyBackupImportResult>;
}

type PassphraseStrength = 'weak' | 'fair' | 'strong';

function ratePassphrase(passphrase: string): { strength: PassphraseStrength; problem: string | null } {
  const problem = validateBackupPassphrase(passphrase);
  if (!passphrase) return { strength: 'weak', problem: null };
  if (problem) return { strength: 'weak', problem };
  const strong = passphrase.length >= 16 && /[^a-zA-Z0-9]/.test(passphrase);
  return { strength: strong ? 'strong' : 'fair', problem: null };
}

function downloadKeyBackupFile(json: string, keyId: string) {
  const blob = new Blob([json], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = `lattis-pq-key-${keyId}.lattis-key.json`;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  URL.revokeObjectURL(url);
}

export const AccountModal: React.FC<AccountModalProps> = ({
  isOpen,
  onClose,
  account,
  hasPendingSealedUploads,
  pqKeyFingerprint,
  pqKeyAvailable,
  activeShares,
  authBusy,
  authError,
  onGoogleSignIn,
  onSignOut,
  onSyncNow,
  onRevokeShare,
  onTestUnlockShare,
  onExportKeyBackup,
  onImportKeyBackup,
}) => {
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const [exportPassphrase, setExportPassphrase] = useState('');
  const [exportConfirm, setExportConfirm] = useState('');
  const [exportBusy, setExportBusy] = useState(false);
  const [exportError, setExportError] = useState<string | null>(null);
  const [exportDone, setExportDone] = useState(false);

  const [importFileName, setImportFileName] = useState<string | null>(null);
  const [importBundle, setImportBundle] = useState<string | null>(null);
  const [importPassphrase, setImportPassphrase] = useState('');
  const [importBusy, setImportBusy] = useState(false);
  const [importError, setImportError] = useState<string | null>(null);
  const [importResult, setImportResult] = useState<KeyBackupImportResult | null>(null);

  if (!isOpen) return null;

  const copyShareUrl = (shareId: string) => {
    const url = `${window.location.origin}${window.location.pathname}?share=${shareId}`;
    void navigator.clipboard?.writeText(url);
    setCopiedId(shareId);
    setTimeout(() => setCopiedId(null), 1800);
  };

  const exportRating = ratePassphrase(exportPassphrase);
  const exportMismatch = exportConfirm.length > 0 && exportConfirm !== exportPassphrase;
  const canExport =
    pqKeyAvailable &&
    !exportBusy &&
    exportPassphrase.length > 0 &&
    !exportRating.problem &&
    exportConfirm === exportPassphrase;

  const handleExport = async () => {
    if (!canExport) return;
    setExportBusy(true);
    setExportError(null);
    setExportDone(false);
    try {
      const { json, keyId } = await onExportKeyBackup(exportPassphrase);
      downloadKeyBackupFile(json, keyId);
      setExportDone(true);
    } catch (err) {
      setExportError(err instanceof Error ? err.message : 'Could not create the encrypted key backup.');
    } finally {
      setExportBusy(false);
      setExportPassphrase('');
      setExportConfirm('');
    }
  };

  const handleImportFilePicked = (fileList: FileList | null) => {
    const file = fileList?.[0];
    setImportError(null);
    setImportResult(null);
    if (!file) {
      setImportFileName(null);
      setImportBundle(null);
      return;
    }
    file
      .text()
      .then((text) => {
        setImportFileName(file.name);
        setImportBundle(text);
      })
      .catch(() => {
        setImportFileName(null);
        setImportBundle(null);
        setImportError('Could not read the selected backup file.');
      });
  };

  const canImport = pqKeyAvailable && !importBusy && Boolean(importBundle) && importPassphrase.length > 0;

  const handleImport = async () => {
    if (!canImport || !importBundle) return;
    setImportBusy(true);
    setImportError(null);
    setImportResult(null);
    try {
      const result = await onImportKeyBackup(importBundle, importPassphrase);
      setImportResult(result);
      setImportBundle(null);
      setImportFileName(null);
    } catch (err) {
      setImportError(err instanceof Error ? err.message : 'Could not install the key backup.');
    } finally {
      setImportBusy(false);
      setImportPassphrase('');
    }
  };

  const inputClass =
    'w-full h-9 px-3 rounded-lg bg-[var(--bg-canvas)] border border-[var(--border-default)] text-xs text-[var(--text-primary)] outline-none focus:border-[var(--accent-primary)] placeholder:text-[var(--text-tertiary)]';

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

          {/* PQ Workspace Key Backup & Recovery (zero-knowledge, device-local) */}
          <div className="space-y-2.5">
            <div className="flex items-center gap-1.5">
              <KeyRound size={13} className="text-[var(--accent-primary)]" />
              <h3 className="text-xs font-semibold uppercase tracking-wider text-[var(--text-tertiary)]">
                Workspace Key Backup &amp; Recovery
              </h3>
            </div>
            <p className="text-[11px] text-[var(--text-tertiary)] leading-relaxed">
              Your ML-KEM-768 + SLH-DSA vault key exists only in this browser. Export a
              passphrase-encrypted backup to recover sealed notes on another device or after clearing
              site data. The passphrase is never stored and never leaves this device.
            </p>

            {/* Export */}
            <div className="rounded-xl bg-[var(--bg-canvas)] border border-[var(--border-subtle)] p-3.5 space-y-2.5">
              <p className="text-xs font-semibold text-[var(--text-primary)] flex items-center gap-1.5">
                <Download size={12} />
                Export Encrypted Key Backup
              </p>
              <input
                type="password"
                autoComplete="new-password"
                placeholder="Backup passphrase (min 12 characters)"
                value={exportPassphrase}
                onChange={(e) => {
                  setExportPassphrase(e.target.value);
                  setExportDone(false);
                  setExportError(null);
                }}
                className={inputClass}
              />
              <input
                type="password"
                autoComplete="new-password"
                placeholder="Confirm backup passphrase"
                value={exportConfirm}
                onChange={(e) => {
                  setExportConfirm(e.target.value);
                  setExportDone(false);
                  setExportError(null);
                }}
                className={inputClass}
              />
              {exportPassphrase && (
                <p
                  className={`text-[11px] ${
                    exportRating.strength === 'weak'
                      ? 'text-[var(--semantic-danger)]'
                      : exportRating.strength === 'fair'
                      ? 'text-[var(--semantic-warning)]'
                      : 'text-[var(--semantic-success)]'
                  }`}
                >
                  Passphrase strength: {exportRating.strength}
                  {exportRating.problem ? ` — ${exportRating.problem}` : ''}
                </p>
              )}
              {exportMismatch && (
                <p className="text-[11px] text-[var(--semantic-danger)]">
                  The confirmation does not match the passphrase.
                </p>
              )}
              {exportError && (
                <p role="alert" className="text-[11px] text-[var(--semantic-danger)]">
                  {exportError}
                </p>
              )}
              {exportDone && (
                <p className="text-[11px] text-[var(--semantic-success)]">
                  Encrypted backup downloaded as .lattis-key.json — store it somewhere safe. Anyone
                  with the file and passphrase can decrypt your sealed notes.
                </p>
              )}
              <button
                type="button"
                onClick={() => void handleExport()}
                disabled={!canExport}
                className="w-full h-9 rounded-lg bg-[var(--accent-primary)] hover:bg-[var(--accent-hover)] text-[var(--accent-on)] text-xs font-medium flex items-center justify-center gap-1.5 transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
              >
                <Download size={13} />
                <span>{exportBusy ? 'Encrypting with PBKDF2 + AES-256-GCM…' : 'Download Encrypted Backup'}</span>
              </button>
            </div>

            {/* Import */}
            <div className="rounded-xl bg-[var(--bg-canvas)] border border-[var(--border-subtle)] p-3.5 space-y-2.5">
              <p className="text-xs font-semibold text-[var(--text-primary)] flex items-center gap-1.5">
                <Upload size={12} />
                Import Key Backup
              </p>
              <input
                type="file"
                accept=".json,application/json"
                aria-label="Choose key backup file"
                onChange={(e) => handleImportFilePicked(e.target.files)}
                className="block w-full text-[11px] text-[var(--text-secondary)] file:mr-2 file:h-8 file:px-3 file:rounded-lg file:border file:border-[var(--border-default)] file:bg-[var(--bg-surface)] file:text-[var(--text-primary)] file:text-[11px] file:cursor-pointer"
              />
              {importFileName && (
                <p className="text-[11px] font-mono text-[var(--text-tertiary)] truncate">
                  Selected: {importFileName}
                </p>
              )}
              <input
                type="password"
                autoComplete="off"
                placeholder="Passphrase used during export"
                value={importPassphrase}
                onChange={(e) => {
                  setImportPassphrase(e.target.value);
                  setImportError(null);
                  setImportResult(null);
                }}
                className={inputClass}
              />
              {importError && (
                <p role="alert" className="text-[11px] text-[var(--semantic-danger)]">
                  {importError}
                </p>
              )}
              {importResult && (
                <p className="text-[11px] text-[var(--semantic-success)]">
                  Installed workspace key {importResult.keyId} on this device
                  {importResult.recoveredCount > 0
                    ? ` and decrypted ${importResult.recoveredCount} previously locked note${
                        importResult.recoveredCount === 1 ? '' : 's'
                      }`
                    : ''}
                  .
                </p>
              )}
              <button
                type="button"
                onClick={() => void handleImport()}
                disabled={!canImport}
                className="w-full h-9 rounded-lg bg-[var(--accent-primary)] hover:bg-[var(--accent-hover)] text-[var(--accent-on)] text-xs font-medium flex items-center justify-center gap-1.5 transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
              >
                <Upload size={13} />
                <span>{importBusy ? 'Decrypting & installing key…' : 'Install Key Backup'}</span>
              </button>
              {!pqKeyAvailable && (
                <p className="text-[11px] text-[var(--semantic-warning)]">
                  The workspace key is still initializing — backup actions unlock once it is ready.
                </p>
              )}
            </div>
          </div>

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
