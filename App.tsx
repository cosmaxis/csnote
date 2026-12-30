import React, { useState, useEffect, useMemo, useCallback, useRef, lazy, Suspense } from 'react';
import {
  Menu,
  Search,
  Plus,
  Inbox,
  Shield,
  ShieldCheck,
  Layers,
  LayoutDashboard,
  X,
  CheckCircle2,
  Sparkles,
  AlertTriangle,
  AlertCircle,
  Info,
  Trash2,
} from 'lucide-react';
import {
  ALL_CATEGORIES,
  AiAskResponse,
  AiEngineConfig,
  AiReviewProposal,
  Note,
  NoteCategory,
  NoteFilterView,
  OtpShareRecord,
  PqKeyPairMeta,
  ProposalFieldSelection,
  SharedNotePayload,
  SortOrder,
  StarknetIntegrityBatch,
  StarknetPqSignatureScheme,
  StrkWalletState,
  UndoBatchSnapshot,
  UserAccountState,
  WorkspaceSection,
} from './types';
import { LattisSearchEngine } from './core/lattisSearch';
import {
  buildStarknetMerkleBatch,
  generatePqWorkspaceKeyPair,
  isNoteEligibleForStarknetBatch,
  sealNoteWithPqVault,
  verifyNoteAgainstStarknetBatch,
} from './core/pqVault';
import {
  mergeRecoveredNoteForKeyImport,
  mergeResealedNoteForKeyImport,
  noteNeedsResealForKeyImport,
  recoverLockedNoteWithImportedKey,
  RecoveredKeyImportNote,
} from './core/pqKeyBackup';
import {
  buildConflictCopyNote,
  createReconnectNoteDownload,
  mergeRemoteNoteIdempotent,
  parseCloudNote,
  removeExpiredCloudNotes,
  removeTombstonedNotes,
} from './core/noteSync';
import { NoteSaveQueue } from './core/noteSaveQueue';
import {
  flushSyncOutbox,
  RetryBackoff,
  SyncConflictError,
  SyncOutbox,
  SyncRejectedError,
  SyncTombstonedError,
} from './core/syncOutbox';
import { TRASH_RETENTION_MS } from './core/trashRetention';
import {
  decryptWorkspaceKeyBackup,
  exportWorkspaceKeyBackup,
  loadWorkspaceKeyPair,
  rotateWorkspaceKeyPair,
  subscribeToWorkspaceKeyChanges,
  withCurrentWorkspaceKey,
  WorkspaceKeyChangedError,
} from './services/pqKeyStorage';
import {
  WELCOME_NOTE_ID,
  createInitialStrkWallet,
  createSeedNotes,
  createSeedProposals,
  createWelcomeNotes,
} from './core/seedWorkspace';
import {
  AiCapabilities,
  AiSetupReason,
  DEFAULT_AI_CAPABILITIES,
  PendingAiAction,
  dispatchPendingAiAction,
  getAiReadiness,
  isManagedProviderId,
  mapAiErrorCodeToSetupReason,
  reconcileAiConfigForCapabilities,
  sanitizeAiConfig,
} from './core/aiReadiness';
import {
  AiApiError,
  analyzeNoteViaApi,
  askWorkspaceAiViaApi,
  fetchAiCapabilities,
} from './services/aiClient';
import {
  deleteNoteFromCloud,
  listUserOtpShares,
  loadLocalOtpShares,
  loadUserSyncedNotes,
  registerOrUpdateUserProfile,
  revokeOtpShare,
  signInWithGoogleAccount,
  signOutAccount,
  subscribeAuthState,
  syncNoteToCloud,
} from './services/firebase';
import {
  connectSepoliaBrowserWallet,
  ConnectedStarknetWallet,
  fetchSepoliaNetworkStatus,
  fetchSepoliaStrkBalance,
  loadPersistedStarknetBatches,
  persistStarknetBatchToCloud,
  SepoliaLiveStatus,
} from './services/starknetSepolia';
import {
  getClientDeviceId,
  RealtimeSyncClient,
} from './services/realtimeSync';
import {
  ANCHOR_MERKLE_ROOT_SELECTOR,
  buildPaymasterTransaction,
  executePaymasterTransaction,
  fetchPaymasterStatus,
  fetchPaymasterTracking,
  leafCountToFelt,
  merkleRootToFelt,
  verifyRegistryRootOnChain,
  type PaymasterNetwork,
  type RegistryRootVerification,
} from './services/starknetPaymaster';
import { Sidebar, CosmaxisMark } from './components/Sidebar';
import { DashboardView } from './components/DashboardView';
import { NoteStream } from './components/NoteStream';
import { NoteEditor } from './components/NoteEditor';
import { AiReviewInbox } from './components/AiReviewInbox';
import { CommandSearchModal } from './components/CommandSearchModal';
import { CaptureModal } from './components/CaptureModal';
import { TrashView } from './components/TrashView';
import { OfflineIndicator } from './components/PwaControls';
import { ImportedNoteDraft } from './core/workspacePortability';
import {
  createIndexedDbWorkspaceBackend,
  loadAndMigrateWorkspace,
  mergePreHydrationNotes,
  readLegacyWorkspaceValue,
  WorkspaceKey,
  WorkspacePersistenceQueue,
} from './services/workspaceStorage';

// Heavy modals and the vault console load on demand. The component modules keep
// their named exports (tests import them directly); the default-export mapping
// React.lazy needs happens only at these call sites.
const VaultStrkConsole = lazy(() =>
  import('./components/VaultStrkConsole').then((m) => ({ default: m.VaultStrkConsole }))
);
const AiSettingsModal = lazy(() =>
  import('./components/AiSettingsModal').then((m) => ({ default: m.AiSettingsModal }))
);
const AiSetupDialog = lazy(() =>
  import('./components/AiSetupDialog').then((m) => ({ default: m.AiSetupDialog }))
);
const AccountModal = lazy(() =>
  import('./components/AccountModal').then((m) => ({ default: m.AccountModal }))
);
const OtpShareModal = lazy(() =>
  import('./components/AccountShareModals').then((m) => ({ default: m.OtpShareModal }))
);
const OtpUnlockModal = lazy(() =>
  import('./components/AccountShareModals').then((m) => ({ default: m.OtpUnlockModal }))
);
const ImportExportModal = lazy(() =>
  import('./components/ImportExportModal').then((m) => ({ default: m.ImportExportModal }))
);

const STORAGE_KEYS = {
  notes: 'cosmaxis-lattis-notes-v1',
  proposals: 'cosmaxis-lattis-proposals-v1',
  batches: 'cosmaxis-lattis-starknet-batches-v1',
  wallet: 'cosmaxis-lattis-strk-wallet-v1',
  theme: 'cosmaxis-lattis-theme-v1',
  aiConfig: 'cosmaxis-lattis-ai-config-v1',
  registryContract: 'cosmaxis-lattis-sepolia-registry-v1',
} as const;

function getLocalStorage(): Storage | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

function loadJson<T>(key: string, fallback: () => T): T {
  try {
    const raw = localStorage.getItem(key);
    if (raw) return JSON.parse(raw) as T;
  } catch {
    // Fallback cleanly if storage is unavailable or corrupted
  }
  return fallback();
}

const DEFAULT_AI_CONFIG: AiEngineConfig = {
  enabled: true,
  provider: 'cosmaxis_omniroute',
  model: 'pro',
};

interface ErrorBoundaryProps {
  children: React.ReactNode;
}

interface ErrorBoundaryState {
  error: Error | null;
}

class AppErrorBoundary extends React.Component<ErrorBoundaryProps, ErrorBoundaryState> {
  declare props: ErrorBoundaryProps;
  state: ErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { error };
  }

  render() {
    if (this.state.error) {
      return (
        <div className="min-h-screen flex items-center justify-center bg-[var(--surface-base)] text-[var(--content-primary)] p-6">
          <div className="max-w-md w-full rounded-2xl bg-[var(--surface-default)] border border-[var(--border-strong)] p-6 space-y-3">
            <h1 className="font-display text-lg font-semibold">Workspace Recovery</h1>
            <p className="text-xs text-[var(--content-secondary)] leading-relaxed">
              An unexpected error occurred in the interface. Your local notes remain safely stored.
            </p>
            <button
              type="button"
              onClick={() => window.location.reload()}
              className="h-9 px-4 rounded-lg bg-[var(--accent)] text-[var(--content-on-accent)] text-xs font-semibold cursor-pointer"
            >
              Reload Workspace
            </button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

function LattisWorkspaceApp() {
  const [notes, setNotes] = useState<Note[]>(() => {
    const loaded = readLegacyWorkspaceValue(getLocalStorage(), 'notes', createWelcomeNotes);
    const cutoff = Date.now() - TRASH_RETENTION_MS;
    return loaded.filter((n) => !n.deletedAt || n.deletedAt > cutoff);
  });
  const [proposals, setProposals] = useState<AiReviewProposal[]>(() =>
    readLegacyWorkspaceValue(getLocalStorage(), 'proposals', () => [])
  );
  const [wallet, setWallet] = useState<StrkWalletState>(() =>
    readLegacyWorkspaceValue(getLocalStorage(), 'wallet', createInitialStrkWallet)
  );
  const [batches, setBatches] = useState<StarknetIntegrityBatch[]>(() =>
    readLegacyWorkspaceValue(getLocalStorage(), 'batches', () => [])
  );
  const [keyPair, setKeyPair] = useState<PqKeyPairMeta | null>(null);
  const rotatingKeyRef = useRef(false);
  const [isDark, setIsDark] = useState<boolean>(() => {
    try {
      const saved = localStorage.getItem(STORAGE_KEYS.theme);
      return saved ? saved === 'dark' : true;
    } catch {
      return true;
    }
  });

  // AI Engine Config (non-secret settings in localStorage; BYOK key in tab-scoped sessionStorage so reloads keep it)
  const [aiConfig, setAiConfig] = useState<AiEngineConfig>(() => {
    const saved = loadJson<Partial<AiEngineConfig>>(STORAGE_KEYS.aiConfig, () => ({}));
    let sessionKey: string | undefined;
    try {
      const rawKey = window.sessionStorage.getItem('cosmaxis-lattis-session-byok-v1');
      if (rawKey && rawKey.trim()) sessionKey = rawKey.trim();
    } catch {
      // ignore restricted sessionStorage
    }
    const provider =
      saved.provider === 'cosmaxis_omniroute' ||
      saved.provider === 'openai' ||
      saved.provider === 'anthropic' ||
      saved.provider === 'openrouter' ||
      saved.provider === 'custom_byop' ||
      saved.provider === 'cosmaxis_gemini'
        ? saved.provider
        : DEFAULT_AI_CONFIG.provider;
    return sanitizeAiConfig({
      enabled: typeof saved.enabled === 'boolean' ? saved.enabled : DEFAULT_AI_CONFIG.enabled,
      provider,
      model: typeof saved.model === 'string' && saved.model ? saved.model : DEFAULT_AI_CONFIG.model,
      customBaseUrl: typeof saved.customBaseUrl === 'string' ? saved.customBaseUrl : undefined,
      byokKey: sessionKey,
    });
  });
  const [aiCapabilities, setAiCapabilities] = useState<AiCapabilities>(DEFAULT_AI_CAPABILITIES);
  const [aiSetupPrompt, setAiSetupPrompt] = useState<{
    reason: AiSetupReason;
    actionLabel?: string;
  } | null>(null);
  const pendingAiActionRef = useRef<PendingAiAction | null>(null);

  // Navigation & workspace state (Default to flagship Dashboard!)
  const [section, setSection] = useState<WorkspaceSection>('dashboard');
  const [activeFilter, setActiveFilter] = useState<NoteFilterView>('all');
  const [activeTag, setActiveTag] = useState<string | null>(null);
  const [sortOrder, setSortOrder] = useState<SortOrder>('updated');
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedNoteId, setSelectedNoteId] = useState<string | null>(
    () => notes.find((n) => !n.deletedAt)?.id ?? null
  );
  const [selectedProposalId, setSelectedProposalId] = useState<string | null>(
    () => proposals.find((p) => p.status === 'pending')?.id ?? null
  );
  const [mobileShowEditor, setMobileShowEditor] = useState(false);
  const [mobileDrawerOpen, setMobileDrawerOpen] = useState(false);

  // Modals
  const [captureOpen, setCaptureOpen] = useState(false);
  const [commandOpen, setCommandOpen] = useState(false);
  const [importExportOpen, setImportExportOpen] = useState(false);
  const [aiSettingsOpen, setAiSettingsOpen] = useState(false);
  const [aiSettingsTab, setAiSettingsTab] = useState<'engine' | 'cli'>('engine');
  const [accountModalOpen, setAccountModalOpen] = useState(false);
  const [shareTargetNote, setShareTargetNote] = useState<Note | null>(null);
  const [unlockShareId, setUnlockShareId] = useState<string | null>(() => {
    try {
      const params = new URLSearchParams(window.location.search);
      return params.get('share');
    } catch {
      return null;
    }
  });

  // Firebase Account & OTP Shares
  const [account, setAccount] = useState<UserAccountState>(null);
  const [authBusy, setAuthBusy] = useState(false);
  const [authError, setAuthError] = useState<string | null>(null);
  const [activeShares, setActiveShares] = useState<OtpShareRecord[]>(() =>
    loadLocalOtpShares()
  );
  const [noteSaveQueue] = useState(() => new NoteSaveQueue(1200));
  const [syncOutbox] = useState(() => new SyncOutbox(getLocalStorage()));
  // Every cloud download goes through this tracker so a note deleted while a download is in
  // flight is not re-added from that download's older snapshot.
  const [noteDownloads] = useState(() =>
    createReconnectNoteDownload<Note, { id: string; updatedAt: number }, { id: string; deletedAt: number }>()
  );
  const [outboxFlushRequest, setOutboxFlushRequest] = useState(0);
  const requestOutboxFlush = useCallback(() => setOutboxFlushRequest((n) => n + 1), []);
  const [outboxRetry] = useState(() => new RetryBackoff(() => setOutboxFlushRequest((n) => n + 1)));
  const notesRef = useRef(notes);
  const confirmedVersionsRef = useRef<Map<string, number>>(new Map());
  const conflictEpochRef = useRef<Map<string, number>>(new Map());
  const tabEditedNotesRef = useRef<Map<string, number>>(new Map());
  const scheduleCloudNoteSyncRef = useRef<((note: Note, syncKeyPair?: PqKeyPairMeta | null) => void) | null>(null);
  const flushingOutboxRef = useRef(false);
  const flushOutboxAgainRef = useRef(false);
  const storageWarningShownRef = useRef(false);
  const [pendingSealedUploads] = useState(() => {
    try {
      return new Map<string, number>(JSON.parse(sessionStorage.getItem('lattis-pending-sealed-uploads') ?? '[]'));
    } catch {
      return new Map<string, number>();
    }
  });

  const trackSealedUpload = useCallback((uid: string, note: Note, uploaded: boolean) => {
    const id = `${uid}:${note.id}`;
    const pending = pendingSealedUploads.get(id);
    if (uploaded) {
      if (pending === undefined || pending > note.updatedAt) return;
      pendingSealedUploads.delete(id);
    } else {
      if (!note.security.sealed || (pending !== undefined && pending >= note.updatedAt)) return;
      pendingSealedUploads.set(id, note.updatedAt);
    }
    try {
      sessionStorage.setItem('lattis-pending-sealed-uploads', JSON.stringify([...pendingSealedUploads]));
    } catch {
      // Still track pending uploads in this tab when storage is unavailable.
    }
  }, [pendingSealedUploads]);

  // Async action states
  const [analyzingNoteIds, setAnalyzingNoteIds] = useState<Set<string>>(new Set());
  const [refiningProposalId, setRefiningProposalId] = useState<string | null>(null);
  const [isBatchScanning, setIsBatchScanning] = useState(false);
  const [scanError, setScanError] = useState<string | null>(null);
  const [isSealingNoteId, setIsSealingNoteId] = useState<string | null>(null);
  const [isSealingAll, setIsSealingAll] = useState(false);
  const [isAnchoring, setIsAnchoring] = useState(false);
  const [lastUndoBatch, setLastUndoBatch] = useState<UndoBatchSnapshot | null>(null);
  const [toast, setToast] = useState<{
    message: string;
    tone: 'success' | 'security' | 'ai' | 'warning' | 'danger' | 'info';
    actionLabel?: string;
    onAction?: () => void;
  } | null>(null);

  // Optional deployed Cairo 2.x Sepolia Registry Contract address
  const [registryContractAddress, setRegistryContractAddress] = useState<string>(() => {
    try {
      const saved = localStorage.getItem(STORAGE_KEYS.registryContract);
      if (saved !== null) return saved;
    } catch {
      // ignore
    }
    const envObj = (import.meta as unknown as { env?: Record<string, string | undefined> }).env;
    return envObj?.VITE_STARKNET_REGISTRY_CONTRACT || '';
  });

  // Live Starknet Sepolia Testnet + Real-Time WebSocket Sync State
  const [sepoliaStatus, setSepoliaStatus] = useState<SepoliaLiveStatus | null>(null);
  const [sepoliaLoading, setSepoliaLoading] = useState(false);
  const connectedStarknetWalletRef = useRef<ConnectedStarknetWallet | null>(null);
  const deviceIdRef = useRef<string>(getClientDeviceId());
  const realtimeClientRef = useRef<RealtimeSyncClient | null>(null);

  const showToast = useCallback(
    (
      msg: string,
      explicitTone?: 'success' | 'security' | 'ai' | 'warning' | 'danger' | 'info',
      action?: { label: string; onClick: () => void }
    ) => {
      let tone: 'success' | 'security' | 'ai' | 'warning' | 'danger' | 'info' =
        explicitTone || 'info';
      if (!explicitTone) {
        const lower = msg.toLowerCase();
        if (
          lower.includes('sealed') ||
          lower.includes('ml-kem') ||
          lower.includes('encrypt') ||
          lower.includes('anchored') ||
          lower.includes('merkle') ||
          lower.includes('otp')
        ) {
          tone = 'security';
        } else if (
          lower.includes('fail') ||
          lower.includes('error') ||
          lower.includes('deleted') ||
          lower.includes('rejected') ||
          lower.includes('revoked') ||
          lower.includes('missing')
        ) {
          tone = 'danger';
        } else if (
          lower.includes('disabled') ||
          lower.includes('offline') ||
          lower.includes('warning') ||
          lower.includes('provide')
        ) {
          tone = 'warning';
        } else if (
          lower.includes('ai ') ||
          lower.includes('proposal') ||
          lower.includes('refined') ||
          lower.includes('queu')
        ) {
          tone = 'ai';
        } else if (
          lower.includes('approved') ||
          lower.includes('done') ||
          lower.includes('copied') ||
          lower.includes('saved') ||
          lower.includes('synced') ||
          lower.includes('moved') ||
          lower.includes('signed in') ||
          lower.includes('verified')
        ) {
          tone = 'success';
        }
      }
      setToast({
        message: msg,
        tone,
        actionLabel: action?.label,
        onAction: action?.onClick,
      });
    },
    []
  );

  useEffect(() => {
    if (!toast) return;
    const duration = toast.actionLabel ? 6500 : 3600;
    const t = window.setTimeout(() => setToast(null), duration);
    return () => window.clearTimeout(t);
  }, [toast]);

  // IndexedDB workspace persistence (Issue #15): migrate legacy localStorage once on mount
  // and debounce serialized writes instead of blocking keystrokes on 5 MB localStorage.
  const [workspaceHydrated, setWorkspaceHydrated] = useState(false);
  const [unreadStorageKeys, setUnreadStorageKeys] = useState<WorkspaceKey[]>([]);
  const [hydrationAttempt, setHydrationAttempt] = useState(0);
  const workspaceHydratedRef = useRef(false);
  const initialNotesRef = useRef(notes);
  const initialProposalsRef = useRef(proposals);
  const initialWalletRef = useRef(wallet);
  const initialBatchesRef = useRef(batches);
  const proposalsRef = useRef(proposals);
  const walletRef = useRef(wallet);
  const batchesRef = useRef(batches);
  const preHydrationMutatedIdsRef = useRef<Set<string>>(new Set());
  const preHydrationDeletedIdsRef = useRef<Set<string>>(new Set());
  const preHydrationDirtyKeysRef = useRef<Set<WorkspaceKey>>(new Set());
  const loadedSnapshotRef = useRef<{
    notes: Note[] | null;
    proposals: AiReviewProposal[] | null;
    wallet: StrkWalletState | null;
    batches: StarknetIntegrityBatch[] | null;
  }>({ notes: null, proposals: null, wallet: null, batches: null });

  const [workspaceStorage] = useState(() => {
    const idb = createIndexedDbWorkspaceBackend();
    const queue = new WorkspacePersistenceQueue(
      idb,
      getLocalStorage(),
      150,
      (key) => {
        if (key === 'notes' && !storageWarningShownRef.current) {
          storageWarningShownRef.current = true;
          showToast(
            'This browser is out of storage space, so new changes are not being saved on this device. Export your workspace or free up space.',
            'danger'
          );
        }
      },
      (key) => {
        if (key === 'notes') {
          storageWarningShownRef.current = false;
        }
      }
    );
    return { idb, queue };
  });

  useEffect(() => {
    let cancelled = false;
    setUnreadStorageKeys([]);
    void loadAndMigrateWorkspace({
      idb: workspaceStorage.idb,
      legacyStorage: getLocalStorage(),
      fallbacks: {
        notes: createWelcomeNotes,
        proposals: () => [],
        batches: () => [],
        wallet: createInitialStrkWallet,
      },
    }).then((result) => {
      if (cancelled) return;
      workspaceStorage.queue.setKeyBackends(result.keyBackends);
      const unreadSet = new Set(result.unreadKeys);

      if (!unreadSet.has('notes')) {
        const cutoff = Date.now() - TRASH_RETENTION_MS;
        const persistedNotes = result.snapshot.notes.filter((n) => !n.deletedAt || n.deletedAt > cutoff);
        const expiredTrashRemoved = persistedNotes.length !== result.snapshot.notes.length;
        const hadNotePreMutations =
          preHydrationMutatedIdsRef.current.size > 0 || preHydrationDeletedIdsRef.current.size > 0;
        const mergedNotes = mergePreHydrationNotes(
          persistedNotes,
          notesRef.current,
          preHydrationMutatedIdsRef.current,
          preHydrationDeletedIdsRef.current
        );
        // Mark notes dirty when expired trash was pruned or pre-hydration edits were merged so storage updates.
        loadedSnapshotRef.current.notes = hadNotePreMutations || expiredTrashRemoved ? null : mergedNotes;
        notesRef.current = mergedNotes;
        setNotes(mergedNotes);
        setSelectedNoteId((currentId) => {
          if (currentId && mergedNotes.some((n) => !n.deletedAt && n.id === currentId)) return currentId;
          return mergedNotes.find((n) => !n.deletedAt)?.id ?? null;
        });
      }

      if (!unreadSet.has('proposals') && !preHydrationDirtyKeysRef.current.has('proposals')) {
        loadedSnapshotRef.current.proposals = result.snapshot.proposals;
        proposalsRef.current = result.snapshot.proposals;
        setProposals(result.snapshot.proposals);
        setSelectedProposalId((currentId) => {
          if (currentId && result.snapshot.proposals.some((p) => p.status === 'pending' && p.id === currentId)) {
            return currentId;
          }
          return result.snapshot.proposals.find((p) => p.status === 'pending')?.id ?? null;
        });
      }

      if (!unreadSet.has('batches') && !preHydrationDirtyKeysRef.current.has('batches')) {
        loadedSnapshotRef.current.batches = result.snapshot.batches;
        batchesRef.current = result.snapshot.batches;
        setBatches(result.snapshot.batches);
      }

      if (!unreadSet.has('wallet') && !preHydrationDirtyKeysRef.current.has('wallet')) {
        loadedSnapshotRef.current.wallet = result.snapshot.wallet;
        walletRef.current = result.snapshot.wallet;
        setWallet(result.snapshot.wallet);
      }

      // If IndexedDB exists in this browser but reading any collection failed with no localStorage copy,
      // pause hydration with a recoverable screen rather than replacing unread data with defaults.
      if (result.unreadKeys.length > 0 && typeof indexedDB !== 'undefined') {
        setUnreadStorageKeys(result.unreadKeys);
        return;
      }

      workspaceHydratedRef.current = true;
      setWorkspaceHydrated(true);
    });

    const flushPendingWrites = () => {
      if (workspaceHydratedRef.current) {
        void workspaceStorage.queue.flushAll();
      }
    };
    const handleVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        flushPendingWrites();
      }
    };
    window.addEventListener('pagehide', flushPendingWrites);
    document.addEventListener('visibilitychange', handleVisibilityChange);

    return () => {
      cancelled = true;
      window.removeEventListener('pagehide', flushPendingWrites);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      flushPendingWrites();
    };
  }, [workspaceStorage, hydrationAttempt]);

  // Fetch authenticated AI capabilities whenever the signed-in account changes.
  // Only verified admin accounts unlock Cosmaxis-managed OmniRoute/Gemini; regular users default to BYOK.
  useEffect(() => {
    if (!account) {
      setAiCapabilities(DEFAULT_AI_CAPABILITIES);
      return;
    }
    let cancelled = false;
    void fetchAiCapabilities(account.uid)
      .then((caps) => {
        if (cancelled) return;
        setAiCapabilities(caps);
        setAiConfig((prev) => reconcileAiConfigForCapabilities(prev, caps));
        if (caps.managedAccess && caps.managedReady) {
          setScanError(null);
        }
      })
      .catch(() => {
        // Keep current capabilities while offline
      });
    return () => {
      cancelled = true;
    };
  }, [account?.uid]);

  // Sync theme to document root
  useEffect(() => {
    const root = document.documentElement;
    if (isDark) root.classList.add('dark');
    else root.classList.remove('dark');
    try {
      localStorage.setItem(STORAGE_KEYS.theme, isDark ? 'dark' : 'light');
    } catch {
      // ignore
    }
  }, [isDark]);

  // Persist non-secret AI settings in localStorage, and keep BYOK key in tab-scoped sessionStorage (survives reload, clears on tab close)
  useEffect(() => {
    try {
      localStorage.setItem(
        STORAGE_KEYS.aiConfig,
        JSON.stringify({
          enabled: aiConfig.enabled,
          provider: aiConfig.provider,
          model: aiConfig.model,
          customBaseUrl: aiConfig.customBaseUrl,
        })
      );
      if (!isManagedProviderId(aiConfig.provider) && aiConfig.byokKey?.trim()) {
        window.sessionStorage.setItem('cosmaxis-lattis-session-byok-v1', aiConfig.byokKey.trim());
      } else {
        window.sessionStorage.removeItem('cosmaxis-lattis-session-byok-v1');
      }
    } catch {
      // ignore
    }
  }, [aiConfig.enabled, aiConfig.provider, aiConfig.model, aiConfig.customBaseUrl, aiConfig.byokKey]);

  useEffect(() => {
    let active = true;
    loadWorkspaceKeyPair()
      .then((storedKeyPair) => {
        if (active) setKeyPair(storedKeyPair);
      })
      .catch(() => {
        if (active) showToast('Could not open secure workspace key storage. The PQ Vault is unavailable.');
      });
    return () => { active = false; };
  }, [showToast]);

  const showStaleWorkspaceKeyNotice = useCallback(() => {
    showToast('The workspace key changed in another tab. Copy any unsaved draft before reloading, then use Sync Now to retry pending sealed uploads.', 'warning');
  }, [showToast]);

  useEffect(() => {
    if (!keyPair) return;
    return subscribeToWorkspaceKeyChanges((keyId) => {
      if (keyId !== keyPair.keyId) showStaleWorkspaceKeyNotice();
    });
  }, [keyPair, showStaleWorkspaceKeyNotice]);

  const reportWorkspaceKeyError = useCallback((error: unknown, fallback: string) => {
    if (error instanceof WorkspaceKeyChangedError) showStaleWorkspaceKeyNotice();
    else showToast(fallback, 'danger');
  }, [showStaleWorkspaceKeyNotice, showToast]);

  // Fetch live Starknet Sepolia Testnet block height when visiting PQ Vault
  const refreshSepoliaStatus = useCallback(async (force = false) => {
    setSepoliaLoading(true);
    try {
      const status = await fetchSepoliaNetworkStatus(force);
      setSepoliaStatus(status);
    } catch {
      // Keep last known state
    } finally {
      setSepoliaLoading(false);
    }
  }, []);

  useEffect(() => {
    if (section === 'vault' && !sepoliaStatus) {
      void refreshSepoliaStatus(false);
    }
  }, [section, sepoliaStatus, refreshSepoliaStatus]);

  const bumpNoteSyncEpoch = useCallback(
    (uid: string, noteId: string) => {
      const key = `${uid}:${noteId}`;
      conflictEpochRef.current.set(key, (conflictEpochRef.current.get(key) ?? 0) + 1);
      noteSaveQueue.cancelPending(key);
    },
    [noteSaveQueue]
  );

  const mergeCloudNote = useCallback(
    (uid: string, localNotes: Note[], remoteNote: Note, nowMs: number) => {
      const existingLocal = localNotes.find((n) => n.id === remoteNote.id);
      const pendingUpsertAt = syncOutbox.pendingUpsertUpdatedAt(uid, remoteNote.id);
      const localDirtyAt = syncOutbox.localDirtyUpdatedAt(remoteNote.id);
      const tabEditedAt = tabEditedNotesRef.current.get(remoteNote.id);
      // Only protect a draft actually held by this tab (not another tab's unpushed edit).
      const hasPendingLocalEdit = Boolean(
        existingLocal &&
        (
          (tabEditedAt !== undefined && existingLocal.updatedAt === tabEditedAt) ||
          (pendingUpsertAt !== undefined && existingLocal.updatedAt === pendingUpsertAt) ||
          (localDirtyAt !== undefined && existingLocal.updatedAt === localDirtyAt)
        )
      );
      const merged = mergeRemoteNoteIdempotent(
        localNotes,
        remoteNote,
        pendingSealedUploads.get(`${uid}:${remoteNote.id}`),
        { hasPendingLocalEdit }
      );
      if (!hasPendingLocalEdit && typeof remoteNote.syncVersion === 'number') {
        const mergedNote = merged.find((n) => n.id === remoteNote.id);
        const sameAccount = !mergedNote?.syncAccountUid || mergedNote.syncAccountUid === uid;
        if (
          sameAccount &&
          !mergedNote?.syncContentIncomplete &&
          mergedNote?.syncVersion === remoteNote.syncVersion
        ) {
          const key = `${uid}:${remoteNote.id}`;
          confirmedVersionsRef.current.set(
            key,
            Math.max(confirmedVersionsRef.current.get(key) ?? 0, remoteNote.syncVersion)
          );
        }
      }
      if (merged === localNotes || !remoteNote.deletedAt || remoteNote.deletedAt > nowMs - TRASH_RETENTION_MS) {
        return merged;
      }
      confirmedVersionsRef.current.delete(`${uid}:${remoteNote.id}`);
      return merged.filter((note) => note.id !== remoteNote.id);
    },
    [pendingSealedUploads, syncOutbox]
  );

  const mergeCloudSnapshot = useCallback(
    (
      uid: string,
      {
        notes: cloudNotes,
        expiredTrash,
        tombstones = [],
      }: {
        notes: Note[];
        expiredTrash: { id: string; updatedAt: number }[];
        tombstones?: { id: string; deletedAt: number }[];
      }
    ) => {
      const now = Date.now();
      const tombstoneIds = new Set(tombstones.map((entry) => entry.id));
      for (const entry of tombstones) {
        confirmedVersionsRef.current.delete(`${uid}:${entry.id}`);
        tabEditedNotesRef.current.delete(entry.id);
        bumpNoteSyncEpoch(uid, entry.id);
        syncOutbox.dropUpsert(uid, entry.id);
        syncOutbox.dropLocalDirty(entry.id);
        noteDownloads.recordDeletion(entry.id);
      }
      // A note whose permanent delete has not reached the cloud yet must not come back.
      const pendingDeletes = new Set(syncOutbox.pendingDeletes(uid));
      const remoteNotes = cloudNotes.filter(
        (note) => !pendingDeletes.has(note.id) && !tombstoneIds.has(note.id)
      );
      if (remoteNotes.length || expiredTrash.length || tombstones.length) {
        setNotes((localNotes) => {
          const isUntouchedWelcomeOnly =
            remoteNotes.length > 0 &&
            localNotes.length === 1 &&
            localNotes[0].id === WELCOME_NOTE_ID &&
            localNotes[0].createdAt === localNotes[0].updatedAt;
          const baseLocal = isUntouchedWelcomeOnly ? [] : localNotes;
          const withRemote = remoteNotes.reduce(
            (merged, remoteNote) => mergeCloudNote(uid, merged, remoteNote, now),
            baseLocal
          );
          return removeTombstonedNotes(
            removeExpiredCloudNotes(withRemote, expiredTrash),
            tombstones
          );
        });
        if (tombstoneIds.size > 0) {
          setProposals((prev) => {
            const next = prev.filter((p) => !tombstoneIds.has(p.noteId));
            return next.length === prev.length ? prev : next;
          });
        }
      }
    },
    [bumpNoteSyncEpoch, mergeCloudNote, noteDownloads, syncOutbox]
  );

  // Firebase Auth listener + PostgreSQL hydration + Real-Time WebSocket Sync
  useEffect(() => {
    if (!workspaceHydrated) return;
    let authRevision = 0;
    let hydrationRetry: RetryBackoff | null = null;
    const unsub = subscribeAuthState(async (user) => {
      const revision = ++authRevision;
      hydrationRetry?.reset();
      hydrationRetry = null;
      if (!user) {
        realtimeClientRef.current?.stop();
        realtimeClientRef.current = null;
        confirmedVersionsRef.current.clear();
        conflictEpochRef.current.clear();
        setAccount(null);
        setActiveShares(loadLocalOtpShares());
        return;
      }

      const nextAccount: NonNullable<UserAccountState> = {
        uid: user.uid,
        email: user.email || '',
        displayName: user.displayName || user.email?.split('@')[0] || 'Cosmaxis User',
        photoURL: user.photoURL || undefined,
        emailVerified: Boolean(user.emailVerified),
        syncStatus: 'syncing',
      };
      const applyCloudNotes = (snapshot: {
        notes: Note[];
        expiredTrash: { id: string; updatedAt: number }[];
        tombstones?: { id: string; deletedAt: number }[];
      }) => {
        if (revision !== authRevision) return;
        mergeCloudSnapshot(user.uid, snapshot);
        requestOutboxFlush();
      };
      setAccount(nextAccount);

      // The first download fails when the app starts offline or the API is unavailable; it is
      // repeated with backoff, and immediately once sync connects.
      let hydrationPending = false;
      let hydrating = false;
      const retryHydration = new RetryBackoff(() => void hydrate());
      hydrationRetry = retryHydration;
      const hydrate = async () => {
        if (revision !== authRevision || hydrating) return;
        hydrating = true;
        try {
          await registerOrUpdateUserProfile(
            user,
            keyPair?.publicKeyFingerprint || 'pending-pq-key'
          );
          const [, cloudShares, cloudBatches] = await Promise.all([
            noteDownloads.load(() => loadUserSyncedNotes(user.uid, keyPair), applyCloudNotes),
            listUserOtpShares(user.uid),
            loadPersistedStarknetBatches().catch(() => [] as StarknetIntegrityBatch[]),
          ]);

          if (revision !== authRevision) return;

          if (cloudBatches.length > 0) {
            setBatches((localBatches) => {
              const merged = new Map<string, StarknetIntegrityBatch>();
              localBatches.forEach((b) => merged.set(b.batchId, b));
              cloudBatches.forEach((cb) => merged.set(cb.batchId, cb));
              return Array.from(merged.values()).sort((a, b) => b.anchoredAt - a.anchoredAt);
            });
          }

          const localShares = loadLocalOtpShares();
          const combinedShares = new Map<string, OtpShareRecord>();
          localShares.forEach((s) => combinedShares.set(s.shareId, s));
          cloudShares.forEach((s) => combinedShares.set(s.shareId, s));
          setActiveShares(Array.from(combinedShares.values()));

          hydrationPending = false;
          retryHydration.reset();
          setAccount((prev) =>
            prev ? { ...prev, syncStatus: 'synced', lastSyncedAt: Date.now() } : null
          );
        } catch {
          if (revision !== authRevision) return;
          hydrationPending = true;
          retryHydration.schedule();
          setAccount((prev) => (prev ? { ...prev, syncStatus: 'error' } : null));
        } finally {
          hydrating = false;
        }
      };

      // Start authenticated multi-device WebSocket sync (/ws/sync)
      realtimeClientRef.current?.stop();
      const wsClient = new RealtimeSyncClient({
        onStatusChange: (status) => {
          if (status !== 'connected' || revision !== authRevision) return;
          if (hydrationPending) {
            retryHydration.reset();
            void hydrate();
            return;
          }
          setAccount((prev) =>
            prev ? { ...prev, syncStatus: 'synced', lastSyncedAt: Date.now() } : null
          );
        },
        onRemoteNoteUpserted: async (row) => {
          const remoteNote = await parseCloudNote(row, keyPair, user.uid);
          const now = Date.now();
          if (revision === authRevision && !syncOutbox.hasPendingDelete(user.uid, remoteNote.id)) {
            setNotes((prev) => mergeCloudNote(user.uid, prev, remoteNote, now));
          }
        },
        onRemoteNoteDeleted: (deletedId) => {
          if (revision !== authRevision) return;
          confirmedVersionsRef.current.delete(`${user.uid}:${deletedId}`);
          tabEditedNotesRef.current.delete(deletedId);
          bumpNoteSyncEpoch(user.uid, deletedId);
          noteDownloads.recordDeletion(deletedId);
          syncOutbox.dropUpsert(user.uid, deletedId);
          syncOutbox.dropLocalDirty(deletedId);
          setNotes((prev) => prev.filter((n) => n.id !== deletedId));
          setProposals((prev) => prev.filter((p) => p.noteId !== deletedId));
        },
        onReconnect: () => {
          void noteDownloads.load(() => loadUserSyncedNotes(user.uid, keyPair), applyCloudNotes)
            .catch(() => undefined);
        },
        onRemoteBatchAnchored: (remoteBatch) => {
          setBatches((prev) =>
            prev.some((b) => b.batchId === remoteBatch.batchId) ? prev : [remoteBatch, ...prev]
          );
        },
      });
      realtimeClientRef.current = wsClient;
      wsClient.start();

      await hydrate();
    });

    return () => {
      authRevision++;
      hydrationRetry?.reset();
      unsub();
      realtimeClientRef.current?.stop();
    };
  }, [bumpNoteSyncEpoch, keyPair?.publicKeyFingerprint, mergeCloudNote, mergeCloudSnapshot, noteDownloads, requestOutboxFlush, syncOutbox, workspaceHydrated]);

  // Persist workspace state locally via debounced IndexedDB queue (with localStorage fallback)
  useEffect(() => {
    const prevNotes = notesRef.current;
    notesRef.current = notes;
    if (!workspaceHydrated) {
      if (notes !== initialNotesRef.current) {
        const prevById = new Map(prevNotes.map((n) => [n.id, n]));
        const nextIds = new Set(notes.map((n) => n.id));
        for (const note of notes) {
          const prev = prevById.get(note.id);
          if (!prev || prev !== note) {
            preHydrationMutatedIdsRef.current.add(note.id);
            preHydrationDeletedIdsRef.current.delete(note.id);
          }
        }
        for (const prev of prevNotes) {
          if (!nextIds.has(prev.id)) {
            preHydrationDeletedIdsRef.current.add(prev.id);
            preHydrationMutatedIdsRef.current.delete(prev.id);
          }
        }
      }
      return;
    }
    if (loadedSnapshotRef.current.notes === notes) return;
    loadedSnapshotRef.current.notes = null;
    workspaceStorage.queue.schedule('notes', notes);
  }, [notes, workspaceHydrated, workspaceStorage]);

  useEffect(() => {
    proposalsRef.current = proposals;
    if (!workspaceHydrated) {
      if (proposals !== initialProposalsRef.current) {
        preHydrationDirtyKeysRef.current.add('proposals');
      }
      return;
    }
    if (loadedSnapshotRef.current.proposals === proposals) return;
    loadedSnapshotRef.current.proposals = null;
    workspaceStorage.queue.schedule('proposals', proposals);
  }, [proposals, workspaceHydrated, workspaceStorage]);

  useEffect(() => {
    walletRef.current = wallet;
    if (!workspaceHydrated) {
      if (wallet !== initialWalletRef.current) {
        preHydrationDirtyKeysRef.current.add('wallet');
      }
      return;
    }
    if (loadedSnapshotRef.current.wallet === wallet) return;
    loadedSnapshotRef.current.wallet = null;
    workspaceStorage.queue.schedule('wallet', wallet);
  }, [wallet, workspaceHydrated, workspaceStorage]);

  useEffect(() => {
    batchesRef.current = batches;
    if (!workspaceHydrated) {
      if (batches !== initialBatchesRef.current) {
        preHydrationDirtyKeysRef.current.add('batches');
      }
      return;
    }
    if (loadedSnapshotRef.current.batches === batches) return;
    loadedSnapshotRef.current.batches = null;
    workspaceStorage.queue.schedule('batches', batches);
  }, [batches, workspaceHydrated, workspaceStorage]);

  const applySyncedNoteVersion = useCallback(
    (uid: string, note: Note, result: { version?: number }) => {
      if (typeof result.version !== 'number') return;
      const key = `${uid}:${note.id}`;
      const nextVersion = Math.max(confirmedVersionsRef.current.get(key) ?? 0, result.version);
      confirmedVersionsRef.current.set(key, nextVersion);
      setNotes((prev) => {
        let changed = false;
        const next = prev.map((item) => {
          if (item.id !== note.id) return item;
          // Versions are independent per cloud account: reset when adopting a different account's lineage.
          if (item.syncAccountUid === uid && (item.syncVersion ?? 0) >= nextVersion) return item;
          changed = true;
          return { ...item, syncVersion: nextVersion, syncAccountUid: uid };
        });
        return changed ? next : prev;
      });
    },
    []
  );

  const handleNoteTombstoned = useCallback(
    (uid: string, note: Note) => {
      confirmedVersionsRef.current.delete(`${uid}:${note.id}`);
      tabEditedNotesRef.current.delete(note.id);
      bumpNoteSyncEpoch(uid, note.id);
      noteDownloads.recordDeletion(note.id);
      syncOutbox.dropUpsert(uid, note.id);
      syncOutbox.dropLocalDirty(note.id);
      trackSealedUpload(uid, note, true);
      setNotes((prev) => prev.filter((item) => item.id !== note.id));
      setProposals((prev) => prev.filter((p) => p.noteId !== note.id));
      showToast('A note was permanently deleted on another device and removed locally.', 'warning');
    },
    [bumpNoteSyncEpoch, noteDownloads, showToast, syncOutbox, trackSealedUpload]
  );

  const handleNoteVersionConflict = useCallback(
    (uid: string, attemptedNote: Note, serverNote: Note, syncKeyPair: PqKeyPairMeta | null) => {
      if (syncOutbox.hasPendingDelete(uid, attemptedNote.id)) return;
      const now = Date.now();
      const key = `${uid}:${attemptedNote.id}`;
      const localCandidate = notesRef.current.find((item) => item.id === attemptedNote.id) ?? attemptedNote;
      const conflictCopy = buildConflictCopyNote(localCandidate, serverNote, now);
      const serverExpired = Boolean(serverNote.deletedAt && serverNote.deletedAt <= now - TRASH_RETENTION_MS);

      // Invalidate any queued pre-conflict drafts for this note ID so they cannot run against
      // the newly adopted server version and overwrite the other device's edits.
      bumpNoteSyncEpoch(uid, attemptedNote.id);
      tabEditedNotesRef.current.delete(attemptedNote.id);
      if (!serverExpired && !serverNote.syncContentIncomplete && typeof serverNote.syncVersion === 'number') {
        confirmedVersionsRef.current.set(key, serverNote.syncVersion);
      } else {
        confirmedVersionsRef.current.delete(key);
      }
      syncOutbox.dropUpsert(uid, attemptedNote.id);
      syncOutbox.dropLocalDirty(attemptedNote.id);
      trackSealedUpload(uid, localCandidate, true);

      setNotes((prev) => {
        let updated: Note[];
        if (serverExpired) {
          updated = prev.filter((item) => item.id !== serverNote.id);
        } else {
          const exists = prev.some((item) => item.id === serverNote.id);
          updated = exists
            ? prev.map((item) =>
                item.id === serverNote.id
                  ? { ...item, ...serverNote, syncContentIncomplete: serverNote.syncContentIncomplete }
                  : item
              )
            : [serverNote, ...prev];
        }
        if (!conflictCopy) return updated;
        return updated.some((item) => item.id === conflictCopy.id)
          ? updated
          : [conflictCopy, ...updated];
      });

      if (conflictCopy) {
        scheduleCloudNoteSyncRef.current?.(conflictCopy, syncKeyPair);
        showToast(
          `Sync conflict on "${serverNote.title || 'Untitled Note'}" — saved your edits as "${conflictCopy.title}".`,
          'warning',
          {
            label: 'Open Copy',
            onClick: () => {
              setSection('workspace');
              setActiveFilter('all');
              setActiveTag(null);
              setSelectedNoteId(conflictCopy.id);
              setMobileShowEditor(true);
            },
          }
        );
      }
    },
    [bumpNoteSyncEpoch, showToast, syncOutbox, trackSealedUpload]
  );

  const uploadNoteWithSyncV2 = useCallback(
    async (
      uid: string,
      note: Note,
      syncKeyPair: PqKeyPairMeta | null,
      expectedEpoch: number
    ): Promise<'synced' | 'tombstoned' | 'conflict' | 'skipped'> => {
      const key = `${uid}:${note.id}`;
      if (
        (conflictEpochRef.current.get(key) ?? 0) !== expectedEpoch ||
        syncOutbox.hasPendingDelete(uid, note.id)
      ) {
        return 'skipped';
      }
      // If this copy is only a truncated offloaded preview, send expectedVersion = 0 so it
      // triggers a 409 Conflict instead of overwriting the full cloud body.
      const localVersionForAccount =
        !note.syncAccountUid || note.syncAccountUid === uid ? note.syncVersion : undefined;
      const expectedVersion = note.syncContentIncomplete
        ? 0
        : (confirmedVersionsRef.current.get(key) ?? localVersionForAccount);
      return noteDownloads.track(async (wasDeleted) => {
        try {
          const result = await syncNoteToCloud(
            uid,
            note,
            syncKeyPair,
            deviceIdRef.current,
            expectedVersion
          );
          if (
            wasDeleted(note.id) ||
            syncOutbox.hasPendingDelete(uid, note.id) ||
            (conflictEpochRef.current.get(key) ?? 0) !== expectedEpoch
          ) {
            return 'skipped';
          }
          applySyncedNoteVersion(uid, note, result);
          trackSealedUpload(uid, note, true);
          syncOutbox.clearUpsert(uid, note.id, note.updatedAt);
          syncOutbox.clearLocalDirty(note.id, note.updatedAt);
          if (tabEditedNotesRef.current.get(note.id) === note.updatedAt) {
            tabEditedNotesRef.current.delete(note.id);
          }
          return 'synced';
        } catch (error) {
          if (error instanceof SyncTombstonedError) {
            handleNoteTombstoned(uid, note);
            return 'tombstoned';
          }
          if (error instanceof SyncConflictError) {
            if (
              wasDeleted(note.id) ||
              syncOutbox.hasPendingDelete(uid, note.id) ||
              (conflictEpochRef.current.get(key) ?? 0) !== expectedEpoch
            ) {
              return 'skipped';
            }
            handleNoteVersionConflict(uid, note, error.serverNote, syncKeyPair);
            return 'conflict';
          }
          throw error;
        }
      });
    },
    [applySyncedNoteVersion, handleNoteTombstoned, handleNoteVersionConflict, noteDownloads, syncOutbox, trackSealedUpload]
  );

  // Debounced cloud sync helper for signed-in Google users (>= 1.2s debounce)
  const scheduleCloudNoteSync = useCallback(
    (note: Note, syncKeyPair = keyPair) => {
      if (note.security.locked) return;
      // Record local edits independently of auth state so signed-out changes sync after sign-in,
      // and track this tab's exact draft timestamp so sibling tabs do not discard broadcasts.
      tabEditedNotesRef.current.set(note.id, note.updatedAt);
      syncOutbox.markLocalDirty(note.id, note.updatedAt);
      if (!account?.emailVerified) return;
      trackSealedUpload(account.uid, note, false);
      const { uid } = account;
      const key = `${uid}:${note.id}`;
      const scheduledEpoch = conflictEpochRef.current.get(key) ?? 0;
      // Recorded before the upload so a failed or interrupted save is retried later.
      syncOutbox.markUpsert(uid, note.id, note.updatedAt);
      noteSaveQueue.schedule(key, async () => {
        if ((conflictEpochRef.current.get(key) ?? 0) !== scheduledEpoch) return;
        setAccount((prev) => prev?.uid === uid ? { ...prev, syncStatus: 'syncing' } : prev);
        try {
          await uploadNoteWithSyncV2(uid, note, syncKeyPair, scheduledEpoch);
          setAccount((prev) =>
            prev?.uid === uid ? { ...prev, syncStatus: 'synced', lastSyncedAt: Date.now() } : prev
          );
        } catch (error) {
          setAccount((prev) => prev?.uid === uid ? { ...prev, syncStatus: 'error' } : prev);
          if (error instanceof WorkspaceKeyChangedError) {
            showStaleWorkspaceKeyNotice();
          } else if (error instanceof SyncRejectedError) {
            syncOutbox.clearUpsert(uid, note.id, note.updatedAt);
            showToast(error.message, 'danger');
          } else {
            outboxRetry.schedule();
          }
        }
      });
    },
    [account, keyPair, noteSaveQueue, outboxRetry, showStaleWorkspaceKeyNotice, showToast, syncOutbox, trackSealedUpload, uploadNoteWithSyncV2]
  );
  scheduleCloudNoteSyncRef.current = scheduleCloudNoteSync;

  // Send changes that never reached the cloud (offline edits, failed saves, bulk imports)
  useEffect(() => {
    if (outboxFlushRequest === 0 || !account?.emailVerified) return;
    if (flushingOutboxRef.current) {
      flushOutboxAgainRef.current = true;
      return;
    }
    const { uid } = account;
    if (syncOutbox.isEmpty(uid)) return;

    flushingOutboxRef.current = true;
    setAccount((prev) => prev?.uid === uid ? { ...prev, syncStatus: 'syncing' } : prev);
    void flushSyncOutbox({
      outbox: syncOutbox,
      uid,
      getNote: (noteId) => notesRef.current.find((note) => note.id === noteId),
      canUpload: (note) => !note.security.locked,
      upload: (note) => {
        const key = `${uid}:${note.id}`;
        const scheduledEpoch = conflictEpochRef.current.get(key) ?? 0;
        return noteSaveQueue.run(key, async () => {
          await uploadNoteWithSyncV2(uid, note, keyPair, scheduledEpoch);
        });
      },
      remove: (noteId) => noteSaveQueue.run(`${uid}:${noteId}`, async () => {
        await deleteNoteFromCloud(uid, noteId, deviceIdRef.current);
        confirmedVersionsRef.current.delete(`${uid}:${noteId}`);
        noteDownloads.recordDeletion(noteId);
      }),
    }).then((result) => {
      if (result.failed > 0) outboxRetry.schedule();
      else outboxRetry.reset();
      setAccount((prev) => {
        if (prev?.uid !== uid) return prev;
        return result.failed > 0
          ? { ...prev, syncStatus: 'error' }
          : { ...prev, syncStatus: 'synced', lastSyncedAt: Date.now() };
      });
      if (result.rejected.length > 0) showToast(result.rejected[0].message, 'danger');
    }).finally(() => {
      flushingOutboxRef.current = false;
      if (flushOutboxAgainRef.current) {
        flushOutboxAgainRef.current = false;
        requestOutboxFlush();
      }
    });
  }, [outboxFlushRequest]);

  useEffect(() => {
    window.addEventListener('online', requestOutboxFlush);
    return () => {
      window.removeEventListener('online', requestOutboxFlush);
      outboxRetry.reset();
    };
  }, [outboxRetry, requestOutboxFlush]);

  const handleSyncAllToCloud = async () => {
    if (!account?.emailVerified) return;
    setAccount((prev) => (prev ? { ...prev, syncStatus: 'syncing' } : null));
    try {
      const { uid } = account;
      const isPending = (note: Note) => Number(pendingSealedUploads.get(`${uid}:${note.id}`) === note.updatedAt);
      for (const noteId of syncOutbox.pendingDeletes(uid)) {
        await noteSaveQueue.run(`${uid}:${noteId}`, () => deleteNoteFromCloud(uid, noteId, deviceIdRef.current));
        confirmedVersionsRef.current.delete(`${uid}:${noteId}`);
        noteDownloads.recordDeletion(noteId);
        syncOutbox.clearDelete(uid, noteId);
      }
      // Upload only what the cloud is missing, holds an older version of, or has a pending local edit for.
      const cloudUpdatedAt = new Map<string, number>();
      const cloudVersions = new Map<string, number>();
      const expiredTrashAt = new Map<string, number>();
      const tombstonedIds = new Set<string>();
      await noteDownloads.load(() => loadUserSyncedNotes(uid, keyPair), (cloud) => {
        cloud.notes.forEach((note) => {
          cloudUpdatedAt.set(note.id, note.updatedAt);
          if (typeof note.syncVersion === 'number') cloudVersions.set(note.id, note.syncVersion);
        });
        cloud.expiredTrash.forEach((entry) => expiredTrashAt.set(entry.id, entry.updatedAt));
        cloud.tombstones?.forEach((entry) => tombstonedIds.add(entry.id));
        mergeCloudSnapshot(uid, cloud);
      });
      const syncableNotes = notesRef.current
        .filter((note) => {
          if (note.security.locked || tombstonedIds.has(note.id)) return false;
          if (note.updatedAt <= (expiredTrashAt.get(note.id) ?? -Infinity)) return false;
          const pendingUpsertAt = syncOutbox.pendingUpsertUpdatedAt(uid, note.id);
          const localDirtyAt = syncOutbox.localDirtyUpdatedAt(note.id);
          const tabEditedAt = tabEditedNotesRef.current.get(note.id);
          const holdsLocalEdit =
            isPending(note) === 1 ||
            (tabEditedAt !== undefined && note.updatedAt === tabEditedAt) ||
            (pendingUpsertAt !== undefined && note.updatedAt === pendingUpsertAt) ||
            (localDirtyAt !== undefined && note.updatedAt === localDirtyAt);
          if (holdsLocalEdit) return true;
          const cloudVersion = cloudVersions.get(note.id);
          const sameAccountLineage = !note.syncAccountUid || note.syncAccountUid === uid;
          if (cloudVersion !== undefined && typeof note.syncVersion === 'number' && sameAccountLineage) {
            return note.syncVersion > cloudVersion;
          }
          return note.updatedAt > (cloudUpdatedAt.get(note.id) ?? -Infinity);
        })
        .sort((a, b) => isPending(b) - isPending(a));
      let staleKeyError: WorkspaceKeyChangedError | undefined;
      let syncedCount = 0;
      let handledEvents = 0;
      await noteSaveQueue.runBatch(syncableNotes.map((note) => {
        const key = `${uid}:${note.id}`;
        const scheduledEpoch = conflictEpochRef.current.get(key) ?? 0;
        return {
          key,
          save: async () => {
            try {
              const outcome = await uploadNoteWithSyncV2(uid, note, keyPair, scheduledEpoch);
              if (outcome === 'synced') syncedCount += 1;
              else if (outcome === 'conflict' || outcome === 'tombstoned') handledEvents += 1;
            } catch (error) {
              if (!(error instanceof WorkspaceKeyChangedError)) throw error;
              trackSealedUpload(uid, note, false);
              staleKeyError = error;
            }
          },
        };
      }));
      if (staleKeyError) throw staleKeyError;
      outboxRetry.reset();
      setAccount((prev) =>
        prev ? { ...prev, syncStatus: 'synced', lastSyncedAt: Date.now() } : null
      );
      if (handledEvents === 0) {
        showToast(
          syncedCount > 0
            ? `Synced ${syncedCount} ${syncedCount === 1 ? 'note' : 'notes'} to cloud workspace`
            : 'Cloud workspace is already up to date'
        );
      }
    } catch (error) {
      setAccount((prev) => (prev ? { ...prev, syncStatus: 'error' } : null));
      if (error instanceof SyncRejectedError) showToast(error.message, 'danger');
      else reportWorkspaceKeyError(error, 'Cloud sync failed. Please check your connection and try again.');
    }
  };

  const handleGoogleSignIn = async () => {
    setAuthBusy(true);
    setAuthError(null);
    try {
      await signInWithGoogleAccount();
      showToast('Signed in with Google — Cloud Sync active');
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Google sign-in was cancelled.';
      setAuthError(msg);
    } finally {
      setAuthBusy(false);
    }
  };

  const handleSignOut = async () => {
    await signOutAccount();
    setAccount(null);
    showToast('Signed out — local workspace preserved');
  };

  // Global keyboard shortcuts (Cmd/Ctrl+K for search, N for quick capture)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setCommandOpen((prev) => !prev);
        return;
      }
      const target = e.target as HTMLElement | null;
      const isEditing =
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable);

      if (
        !isEditing &&
        !commandOpen &&
        !captureOpen &&
        !importExportOpen &&
        !aiSettingsOpen &&
        !aiSetupPrompt &&
        !accountModalOpen &&
        !shareTargetNote &&
        !unlockShareId &&
        e.key.toLowerCase() === 'n'
      ) {
        e.preventDefault();
        setCaptureOpen(true);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [commandOpen, captureOpen, importExportOpen, aiSettingsOpen, aiSetupPrompt, accountModalOpen, shareTargetNote, unlockShareId]);

  const activeNotes = useMemo(() => notes.filter((n) => !n.deletedAt), [notes]);
  const trashedNotes = useMemo(() => notes.filter((n) => Boolean(n.deletedAt)), [notes]);
  const activeNoteIds = useMemo(() => new Set(activeNotes.map((n) => n.id)), [activeNotes]);
  const activeProposals = useMemo(
    () => proposals.filter((p) => activeNoteIds.has(p.noteId)),
    [proposals, activeNoteIds]
  );

  // Build in-memory Lattis Search Engine over active (non-trashed) notes
  const searchEngine = useMemo(() => new LattisSearchEngine(activeNotes), [activeNotes]);

  // Compute filtered & ranked notes for NoteStream
  const streamSearchResult = useMemo(() => {
    const res = searchEngine.search(searchQuery, 200);
    let filtered = res.hits;

    if (activeTag) {
      filtered = filtered.filter((h) => h.note.tags.includes(activeTag));
    } else if (activeFilter === 'pinned') {
      filtered = filtered.filter((h) => h.note.pinned);
    } else if (activeFilter === 'raw') {
      filtered = filtered.filter(
        (h) => h.note.aiStatus === 'raw' || h.note.category === NoteCategory.UNCATEGORIZED
      );
    } else if (activeFilter !== 'all') {
      filtered = filtered.filter((h) => h.note.category === activeFilter);
    }

    if (!searchQuery.trim()) {
      filtered = [...filtered].sort((a, b) => {
        if (sortOrder === 'manual') {
          const rankA = a.note.sortRank ?? Number.MAX_SAFE_INTEGER;
          const rankB = b.note.sortRank ?? Number.MAX_SAFE_INTEGER;
          if (rankA !== rankB) return rankA - rankB;
          return b.note.updatedAt - a.note.updatedAt;
        }
        if (a.note.pinned !== b.note.pinned) return a.note.pinned ? -1 : 1;
        if (sortOrder === 'title') {
          return (a.note.title || '').localeCompare(b.note.title || '');
        }
        if (sortOrder === 'created') {
          return b.note.createdAt - a.note.createdAt;
        }
        return b.note.updatedAt - a.note.updatedAt;
      });
    }

    return {
      ...res,
      hits: filtered,
    };
  }, [searchEngine, searchQuery, activeFilter, activeTag, sortOrder]);

  // Counts and top tags for Sidebar
  const sidebarStats = useMemo(() => {
    const byCategory = {} as Record<NoteCategory, number>;
    ALL_CATEGORIES.forEach((c) => {
      byCategory[c] = 0;
    });
    const tagMap = new Map<string, number>();

    let pinned = 0;
    let raw = 0;
    let sealed = 0;

    for (const n of activeNotes) {
      byCategory[n.category] = (byCategory[n.category] ?? 0) + 1;
      if (n.pinned) pinned++;
      if (n.aiStatus === 'raw' || n.category === NoteCategory.UNCATEGORIZED) raw++;
      if (n.security.sealed) sealed++;
      for (const t of n.tags) {
        tagMap.set(t, (tagMap.get(t) ?? 0) + 1);
      }
    }

    const topTags = Array.from(tagMap.entries())
      .map(([tag, count]) => ({ tag, count }))
      .sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag));

    const pendingInbox = activeProposals.filter((p) => p.status === 'pending').length;

    return {
      counts: {
        all: activeNotes.length,
        pinned,
        raw,
        pendingInbox,
        sealed,
        trashed: trashedNotes.length,
        byCategory,
      },
      topTags,
    };
  }, [activeNotes, trashedNotes.length, activeProposals]);

  const selectedNote = useMemo(
    () => activeNotes.find((n) => n.id === selectedNoteId) ?? null,
    [activeNotes, selectedNoteId]
  );

  const debitStrkCompute = useCallback(
    (
      type: 'ai_analyze' | 'ai_ask' | 'merkle_anchor',
      amountStrk: number,
      description: string,
      sponsored = false
    ) => {
      const effectiveCost = sponsored ? 0 : amountStrk;
      const randRef = `0x0${Math.random().toString(16).slice(2, 8)}…${Math.random()
        .toString(16)
        .slice(2, 6)}`;

      setWallet((prev) => ({
        ...prev,
        balanceStrk: Number(Math.max(0, prev.balanceStrk - effectiveCost).toFixed(4)),
        sessionKey: {
          ...prev.sessionKey,
          spentThisWeekStrk: Number(
            (prev.sessionKey.spentThisWeekStrk + effectiveCost).toFixed(4)
          ),
        },
        ledger: [
          {
            id: `tx-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
            timestamp: Date.now(),
            type,
            description,
            amountStrk: effectiveCost === 0 ? 0 : -effectiveCost,
            txRef: randRef,
            sponsored,
          },
          ...prev.ledger,
        ],
      }));
    },
    []
  );

  const openAiSetup = useCallback(
    (
      reason: AiSetupReason,
      actionLabel?: string,
      pendingAction?: PendingAiAction
    ) => {
      pendingAiActionRef.current = pendingAction ?? null;
      setCommandOpen(false);
      setAiSetupPrompt({ reason, actionLabel });
    },
    []
  );

  const handleAnalyzeSingleNote = useCallback(
    async (
      note: Note,
      quiet = false,
      instruction?: string,
      configOverride?: AiEngineConfig
    ): Promise<boolean> => {
      if (note.security.locked) return false;
      const effectiveConfig = configOverride ?? aiConfig;
      const readiness = getAiReadiness({
        config: effectiveConfig,
        signedIn: Boolean(account),
        capabilities: aiCapabilities,
      });
      if (!readiness.ready) {
        if (!quiet) {
          openAiSetup(
            readiness.reason!,
            instruction ? 'refine this proposal' : 'analyze this note',
            { type: 'analyze_note', note, quiet, instruction }
          );
        }
        return false;
      }

      setAnalyzingNoteIds((prev) => new Set(prev).add(note.id));
      setScanError(null);

      try {
        const res = await analyzeNoteViaApi(note.title, note.content, effectiveConfig, instruction);
        const proposal: AiReviewProposal = {
          id: `prop-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          noteId: note.id,
          createdAt: Date.now(),
          status: 'pending',
          originalSnapshot: {
            title: note.title,
            content: note.content,
            summary: note.summary,
            category: note.category,
            tags: [...note.tags],
            aiStatus: note.aiStatus,
          },
          proposedTitle: res.proposedTitle,
          proposedContent: res.proposedContent,
          proposedSummary: res.proposedSummary,
          proposedCategory: res.proposedCategory,
          proposedTags: res.proposedTags,
          grammarFixes: res.grammarFixes,
          selectedFields: {
            grammarAndFormat: true,
            organization: true,
            summary: true,
          },
          strkCost: res.strkCost,
          tokensUsed: res.tokensUsed,
          lastInstruction: instruction?.trim() || undefined,
        };

        setProposals((prev) => [
          proposal,
          ...prev.filter((p) => !(p.noteId === note.id && p.status === 'pending')),
        ]);
        setNotes((prev) =>
          prev.map((n) => (n.id === note.id ? { ...n, aiStatus: 'pending_review' } : n))
        );
        setSelectedProposalId(proposal.id);

        debitStrkCompute(
          'ai_analyze',
          res.strkCost,
          `AI Review Proposal · ${res.proposedTitle.slice(0, 28)} (${res.tokensUsed} tok)`
        );

        if (!quiet) {
          showToast(
            instruction
              ? `Refined proposal ready in AI Review Inbox`
              : `Proposal ready in AI Review Inbox (${res.strkCost.toFixed(4)} STRK)`
          );
        }
        return true;
      } catch (err: unknown) {
        if (err instanceof AiApiError) {
          const setupReason = mapAiErrorCodeToSetupReason(err.code);
          if (setupReason) {
            openAiSetup(
              setupReason,
              quiet
                ? 'scan raw notes'
                : instruction
                  ? 'refine this proposal'
                  : 'analyze this note',
              quiet
                ? { type: 'scan_raw' }
                : { type: 'analyze_note', note, quiet, instruction }
            );
            return false;
          }
        }
        const message = err instanceof Error ? err.message : 'AI analysis failed.';
        setScanError(message);
        if (!quiet) showToast(message);
        return false;
      } finally {
        setAnalyzingNoteIds((prev) => {
          const next = new Set(prev);
          next.delete(note.id);
          return next;
        });
      }
    },
    [account, aiCapabilities, aiConfig, debitStrkCompute, openAiSetup, showToast]
  );

  const handleRefineProposal = async (
    proposal: AiReviewProposal,
    instruction: string,
    configOverride?: AiEngineConfig
  ) => {
    const effectiveConfig = configOverride ?? aiConfig;
    const readiness = getAiReadiness({
      config: effectiveConfig,
      signedIn: Boolean(account),
      capabilities: aiCapabilities,
    });
    if (!readiness.ready) {
      openAiSetup(readiness.reason!, 'refine this proposal', {
        type: 'refine_proposal',
        proposal,
        instruction,
      });
      return;
    }

    setRefiningProposalId(proposal.id);
    setScanError(null);
    try {
      const res = await analyzeNoteViaApi(
        proposal.originalSnapshot.title,
        proposal.originalSnapshot.content,
        effectiveConfig,
        instruction.trim() || 'Refine clarity, grammar, and organization cleanly.'
      );

      setProposals((prev) =>
        prev.map((p) =>
          p.id === proposal.id
            ? {
                ...p,
                proposedTitle: res.proposedTitle,
                proposedContent: res.proposedContent,
                proposedSummary: res.proposedSummary,
                proposedCategory: res.proposedCategory,
                proposedTags: res.proposedTags,
                grammarFixes: res.grammarFixes,
                strkCost: res.strkCost,
                tokensUsed: res.tokensUsed,
                lastInstruction: instruction.trim() || 'Retried polish',
              }
            : p
        )
      );

      debitStrkCompute(
        'ai_analyze',
        res.strkCost,
        `AI Refine · ${res.proposedTitle.slice(0, 26)}`
      );
      showToast('Proposal refined with your instruction');
    } catch (err: unknown) {
      if (err instanceof AiApiError) {
        const setupReason = mapAiErrorCodeToSetupReason(err.code);
        if (setupReason) {
          openAiSetup(setupReason, 'refine this proposal', {
            type: 'refine_proposal',
            proposal,
            instruction,
          });
          return;
        }
      }
      const message = err instanceof Error ? err.message : 'Refinement failed.';
      setScanError(message);
      showToast(message);
    } finally {
      setRefiningProposalId(null);
    }
  };

  const handleScanRawNotes = async (configOverride?: AiEngineConfig) => {
    const rawList = activeNotes.filter(
      (n) => !n.security.locked && (n.aiStatus === 'raw' || n.category === NoteCategory.UNCATEGORIZED)
    );
    if (rawList.length === 0) return;

    const effectiveConfig = configOverride ?? aiConfig;
    const readiness = getAiReadiness({
      config: effectiveConfig,
      signedIn: Boolean(account),
      capabilities: aiCapabilities,
    });
    if (!readiness.ready) {
      openAiSetup(readiness.reason!, 'scan raw notes', { type: 'scan_raw' });
      return;
    }

    setIsBatchScanning(true);
    setScanError(null);
    let succeeded = 0;

    for (const rawNote of rawList) {
      const ok = await handleAnalyzeSingleNote(rawNote, true, undefined, effectiveConfig);
      if (ok) succeeded++;
      else break;
    }

    setIsBatchScanning(false);
    if (succeeded > 0) {
      showToast(`Queued ${succeeded} ${succeeded === 1 ? 'proposal' : 'proposals'} in AI Review Inbox`);
    }
  };

  const handleCreateNote = async ({
    title,
    content,
    queueForAi,
    sealImmediately,
  }: {
    title: string;
    content: string;
    queueForAi: boolean;
    sealImmediately: boolean;
  }) => {
    const now = Date.now();
    let newNote: Note = {
      id: `note-${now}-${Math.random().toString(36).slice(2, 6)}`,
      title: title || content.split('\n')[0].slice(0, 56),
      content,
      summary: '',
      category: NoteCategory.UNCATEGORIZED,
      tags: [],
      pinned: false,
      createdAt: now,
      updatedAt: now,
      aiStatus: 'raw',
      security: { sealed: false },
    };

    if (sealImmediately) {
      try {
        if (!keyPair) throw new Error('The workspace key is unavailable.');
        const security = await withCurrentWorkspaceKey(keyPair.keyId, () => sealNoteWithPqVault(newNote, keyPair));
        newNote = { ...newNote, security };
      } catch (error) {
        if (error instanceof WorkspaceKeyChangedError) showStaleWorkspaceKeyNotice();
        return false;
      }
    }

    setNotes((prev) => [newNote, ...prev]);
    scheduleCloudNoteSync(newNote);
    setSelectedNoteId(newNote.id);
    setSection('workspace');
    setActiveFilter('all');
    setActiveTag(null);
    setMobileShowEditor(true);

    if (queueForAi && aiConfig.enabled) {
      showToast('Saved locally — queuing AI Review proposal…');
      void handleAnalyzeSingleNote(newNote, false);
    } else {
      showToast(
        newNote.security.sealed
          ? 'Saved & sealed locally with ML-KEM-768'
          : 'Saved draft locally'
      );
    }
    return true;
  };

  const handleUpdateNote = useCallback(
    (id: string, patch: Partial<Note>) => {
      // Read the clock once, outside the updater: React may run updaters twice, and the
      // timestamp handed to cloud sync must be the one stored in state.
      const updatedAt = Date.now();
      setNotes((prev) =>
        prev.map((n) => {
          if (n.id !== id || n.security.locked) return n;
          const updated: Note = {
            ...n,
            ...patch,
            updatedAt,
          };
          scheduleCloudNoteSync(updated);
          return updated;
        })
      );
    },
    [scheduleCloudNoteSync]
  );

  const handleRestoreNote = useCallback(
    (id: string) => {
      const target = notes.find((note) => note.id === id);
      if (!target || target.security.locked) return;
      const restoredTitle = target.title || 'Untitled Note';
      const updatedAt = Date.now();
      setNotes((prev) =>
        prev.map((n) => {
          if (n.id !== id || n.security.locked) return n;
          const restored: Note = {
            ...n,
            deletedAt: undefined,
            updatedAt,
          };
          scheduleCloudNoteSync(restored);
          return restored;
        })
      );
      setSelectedNoteId(id);
      showToast(`Restored "${restoredTitle}"`, 'success');
    },
    [notes, scheduleCloudNoteSync, showToast]
  );

  const handleDeleteNote = useCallback(
    (id: string) => {
      const target = notes.find((n) => n.id === id);
      if (!target || target.security.locked) return;
      const deletedTitle = target.title || 'Untitled Note';
      const deletedAt = Date.now();

      setNotes((prev) => {
        const next = prev.map((n) => {
          if (n.id !== id || n.security.locked) return n;
          const trashed: Note = { ...n, deletedAt, updatedAt: deletedAt };
          scheduleCloudNoteSync(trashed);
          return trashed;
        });
        if (selectedNoteId === id) {
          const nextActive = next.find((n) => !n.deletedAt);
          setSelectedNoteId(nextActive?.id ?? null);
        }
        return next;
      });
      setMobileShowEditor(false);
      showToast(`Moved "${deletedTitle}" to Trash`, 'danger', {
        label: 'Undo',
        onClick: () => handleRestoreNote(id),
      });
    },
    [notes, selectedNoteId, scheduleCloudNoteSync, showToast, handleRestoreNote]
  );

  const handleRestoreAllTrash = useCallback(() => {
    const count = trashedNotes.filter((note) => !note.security.locked).length;
    if (count === 0) return;
    const now = Date.now();
    setNotes((prev) =>
      prev.map((n) => {
        if (!n.deletedAt || n.security.locked) return n;
        const restored: Note = { ...n, deletedAt: undefined, updatedAt: now };
        scheduleCloudNoteSync(restored);
        return restored;
      })
    );
    showToast(`Restored ${count} ${count === 1 ? 'note' : 'notes'} from Trash`, 'success');
  }, [trashedNotes, scheduleCloudNoteSync, showToast]);

  const deleteCloudNote = useCallback((id: string) => {
    tabEditedNotesRef.current.delete(id);
    syncOutbox.dropLocalDirty(id);
    noteDownloads.recordDeletion(id);
    if (!account?.emailVerified) return;
    const { uid } = account;
    const key = `${uid}:${id}`;
    confirmedVersionsRef.current.delete(key);
    bumpNoteSyncEpoch(uid, id);
    // Kept until the cloud confirms, so a failed delete is retried and the note cannot come back.
    syncOutbox.markDelete(uid, id);
    void noteSaveQueue.run(key, () => deleteNoteFromCloud(uid, id, deviceIdRef.current)).then(
      () => {
        noteDownloads.recordDeletion(id);
        syncOutbox.clearDelete(uid, id);
      },
      () => outboxRetry.schedule()
    );
  }, [account, bumpNoteSyncEpoch, noteDownloads, noteSaveQueue, outboxRetry, syncOutbox]);

  const handlePermanentDeleteNote = useCallback(
    (id: string) => {
      setNotes((prev) => prev.filter((n) => n.id !== id));
      setProposals((prev) => prev.filter((p) => p.noteId !== id));
      deleteCloudNote(id);
      showToast('Permanently deleted note', 'danger');
    },
    [deleteCloudNote, showToast]
  );

  const handleEmptyTrash = useCallback(() => {
    const ids = trashedNotes.map((n) => n.id);
    if (ids.length === 0) return;
    const idSet = new Set(ids);
    setNotes((prev) => prev.filter((n) => !idSet.has(n.id)));
    setProposals((prev) => prev.filter((p) => !idSet.has(p.noteId)));
    ids.forEach(deleteCloudNote);
    showToast(`Emptied Trash (${ids.length} ${ids.length === 1 ? 'note' : 'notes'} purged)`, 'danger');
  }, [trashedNotes, deleteCloudNote, showToast]);

  const handleImportDrafts = useCallback(
    (drafts: ImportedNoteDraft[]) => {
      if (drafts.length === 0) return;
      const now = Date.now();
      const created: Note[] = drafts.map((d, idx) => ({
        id: `note-import-${now}-${idx}-${Math.random().toString(36).slice(2, 6)}`,
        title: d.title,
        content: d.content,
        summary: d.summary,
        category: d.category,
        tags: d.tags,
        pinned: Boolean(d.pinned),
        createdAt: d.createdAt ?? now - idx * 1000,
        updatedAt: d.updatedAt ?? now - idx * 1000,
        aiStatus: d.category === NoteCategory.UNCATEGORIZED ? 'raw' : 'organized',
        security: { sealed: false },
      }));

      setNotes((prev) => [...created, ...prev]);
      for (const item of created) {
        tabEditedNotesRef.current.set(item.id, item.updatedAt);
        syncOutbox.markLocalDirty(item.id, item.updatedAt);
      }
      if (account?.emailVerified) {
        // Queue every imported note; the outbox uploads them one at a time within rate limits.
        for (const item of created) {
          syncOutbox.markUpsert(account.uid, item.id, item.updatedAt);
        }
        requestOutboxFlush();
      }
      setSelectedNoteId(created[0].id);
      setSection('workspace');
      setActiveFilter('all');
      setActiveTag(null);
      setImportExportOpen(false);
      showToast(
        `Imported ${created.length} ${created.length === 1 ? 'note' : 'notes'} into workspace`,
        'success'
      );
    },
    [account, requestOutboxFlush, showToast, syncOutbox]
  );

  const handleChangeRegistryContract = useCallback(
    (address: string) => {
      const cleaned = address.trim();
      if (cleaned && !/^0x[0-9a-fA-F]{1,64}$/.test(cleaned)) {
        showToast('Enter a valid Starknet Sepolia 0x contract address', 'warning');
        return;
      }
      setRegistryContractAddress(cleaned);
      try {
        if (cleaned) localStorage.setItem(STORAGE_KEYS.registryContract, cleaned);
        else localStorage.removeItem(STORAGE_KEYS.registryContract);
      } catch {
        // ignore
      }
      showToast(
        cleaned
          ? `Saved Sepolia Registry Contract (${cleaned.slice(0, 10)}…)`
          : 'Cleared Sepolia Registry Contract — using SNIP-12 / SLH-DSA block proofs',
        cleaned ? 'security' : 'info'
      );
    },
    [showToast]
  );

  const handleDeleteTagGlobally = useCallback(
    (tag: string) => {
      const affected = notes.filter((n) => n.tags.includes(tag)).length;
      const updatedAt = Date.now();
      setNotes((prev) =>
        prev.map((n) => {
          if (!n.tags.includes(tag)) return n;
          const updated: Note = {
            ...n,
            tags: n.tags.filter((t) => t !== tag),
            updatedAt,
          };
          scheduleCloudNoteSync(updated);
          return updated;
        })
      );
      if (activeTag === tag) {
        setActiveTag(null);
      }
      showToast(
        `Deleted #${tag} from ${affected} ${affected === 1 ? 'note' : 'notes'}`,
        'danger'
      );
    },
    [notes, activeTag, scheduleCloudNoteSync, showToast]
  );

  const handleCreateNoteInCategory = useCallback(
    (category: NoteCategory) => {
      const now = Date.now();
      const newNote: Note = {
        id: `note-${now}-${Math.random().toString(36).slice(2, 6)}`,
        title: '',
        content: '',
        summary: '',
        category,
        tags: [],
        pinned: false,
        createdAt: now,
        updatedAt: now,
        aiStatus: category === NoteCategory.UNCATEGORIZED ? 'raw' : 'organized',
        security: { sealed: false },
      };
      setNotes((prev) => [newNote, ...prev]);
      scheduleCloudNoteSync(newNote);
      setSelectedNoteId(newNote.id);
      setActiveFilter(category);
      setActiveTag(null);
      setSection('workspace');
      setMobileShowEditor(true);
      showToast(`Created new note in ${category}`, 'success');
    },
    [scheduleCloudNoteSync, showToast]
  );

  const handleCopyNoteMarkdown = useCallback(
    async (note: Note) => {
      const md = [
        `# ${note.title || 'Untitled Note'}`,
        note.summary ? `> ${note.summary}` : '',
        note.tags.length > 0 ? `Tags: ${note.tags.map((t) => `#${t}`).join(' ')}` : '',
        '',
        note.content,
      ]
        .filter(Boolean)
        .join('\n');
      try {
        await navigator.clipboard.writeText(md);
      } catch {
        // ignore clipboard restriction
      }
      showToast(`Copied "${note.title || 'Untitled Note'}" as Markdown`, 'success');
    },
    [showToast]
  );

  // Interactive Drag & Drop + Action-First Dashboard Handlers
  const handleQuickCategorizeNote = useCallback(
    (noteId: string, category: NoteCategory) => {
      const target = notes.find((n) => n.id === noteId);
      if (!target) return;
      handleUpdateNote(noteId, {
        category,
        aiStatus:
          category !== NoteCategory.UNCATEGORIZED && target.aiStatus === 'raw'
            ? 'organized'
            : target.aiStatus,
      });
      showToast(`Moved "${target.title || 'Note'}" to ${category}`, 'success');
    },
    [notes, handleUpdateNote, showToast]
  );

  const handleDropNoteToPin = useCallback(
    (noteId: string) => {
      const target = notes.find((n) => n.id === noteId);
      if (!target) return;
      handleUpdateNote(noteId, { pinned: true });
      showToast(`Pinned "${target.title || 'Note'}"`);
    },
    [notes, handleUpdateNote, showToast]
  );

  const handleDropNoteToSeal = useCallback(
    async (noteId: string) => {
      const target = notes.find((n) => n.id === noteId);
      if (!target || target.security.locked || !keyPair) return;
      try {
        const security = await withCurrentWorkspaceKey(keyPair.keyId, () => sealNoteWithPqVault(target, keyPair));
        handleUpdateNote(noteId, { security });
        showToast(`Sealed "${target.title || 'Note'}" with ML-KEM-768`);
      } catch (error) {
        reportWorkspaceKeyError(error, 'Could not seal the note.');
      }
    },
    [notes, keyPair, handleUpdateNote, showToast, reportWorkspaceKeyError]
  );

  const handleDropNoteToAiInbox = useCallback(
    (noteId: string) => {
      const target = notes.find((n) => n.id === noteId);
      if (!target) return;
      const readiness = getAiReadiness({
        config: aiConfig,
        signedIn: Boolean(account),
        capabilities: aiCapabilities,
      });
      if (!readiness.ready) {
        openAiSetup(readiness.reason!, 'analyze this note', {
          type: 'analyze_note',
          note: target,
          quiet: false,
        });
        return;
      }
      showToast(`Queuing "${target.title || 'Note'}" for AI Review…`);
      void handleAnalyzeSingleNote(target, false);
    },
    [account, aiCapabilities, aiConfig, notes, handleAnalyzeSingleNote, openAiSetup, showToast]
  );

  const handleReorderNote = useCallback(
    (draggedId: string, targetId: string) => {
      setSortOrder('manual');
      setNotes((prev) => {
        const list = [...prev].sort((a, b) => {
          const rA = a.sortRank ?? Number.MAX_SAFE_INTEGER;
          const rB = b.sortRank ?? Number.MAX_SAFE_INTEGER;
          if (rA !== rB) return rA - rB;
          return b.updatedAt - a.updatedAt;
        });
        const fromIdx = list.findIndex((n) => n.id === draggedId);
        const toIdx = list.findIndex((n) => n.id === targetId);
        if (fromIdx < 0 || toIdx < 0 || fromIdx === toIdx) return prev;
        const [moved] = list.splice(fromIdx, 1);
        list.splice(toIdx, 0, moved);
        return list.map((n, idx) => ({ ...n, sortRank: idx }));
      });
      showToast('Reordered notes (Custom Order)');
    },
    [showToast]
  );

  const handleToggleChecklistDone = useCallback(
    (noteId: string, lineIndex: number) => {
      const target = notes.find((n) => n.id === noteId);
      if (!target) return;
      const lines = target.content.split('\n');
      if (!lines[lineIndex]) return;
      lines[lineIndex] = lines[lineIndex].replace(/-\s*\[\s\]/, '- [x]');
      handleUpdateNote(noteId, { content: lines.join('\n') });
      showToast('Task marked done');
    },
    [notes, handleUpdateNote, showToast]
  );

  const handleImportSharedNote = (payload: SharedNotePayload) => {
    const now = Date.now();
    const imported: Note = {
      id: `note-shared-${now}-${Math.random().toString(36).slice(2, 5)}`,
      title: payload.title,
      content: payload.content,
      summary: payload.summary,
      category: payload.category,
      tags: payload.tags,
      pinned: false,
      createdAt: now,
      updatedAt: now,
      aiStatus: 'organized',
      security: { sealed: false },
    };
    setNotes((prev) => [imported, ...prev]);
    scheduleCloudNoteSync(imported);
    setSelectedNoteId(imported.id);
    setSection('workspace');
    setMobileShowEditor(true);
    showToast(`Saved shared note "${imported.title}" to your workspace`);
  };

  // Dedicated AI Review Inbox Handlers
  const handleToggleProposalField = (
    proposalId: string,
    field: keyof ProposalFieldSelection
  ) => {
    setProposals((prev) =>
      prev.map((p) =>
        p.id === proposalId
          ? {
              ...p,
              selectedFields: {
                ...p.selectedFields,
                [field]: !p.selectedFields[field],
              },
            }
          : p
      )
    );
  };

  const applyProposalsBatch = useCallback(
    (targetProposals: AiReviewProposal[], label: string) => {
      if (targetProposals.length === 0) return;

      const previousNotes: Record<string, AiReviewProposal['originalSnapshot']> = {};
      const byNoteId = new Map<string, AiReviewProposal>();

      for (const prop of targetProposals) {
        byNoteId.set(prop.noteId, prop);
      }

      const updatedAt = Date.now();
      setNotes((prevNotes) =>
        prevNotes.map((n) => {
          const prop = byNoteId.get(n.id);
          if (!prop || n.security.locked) return n;

          previousNotes[n.id] = {
            title: n.title,
            content: n.content,
            summary: n.summary,
            category: n.category,
            tags: [...n.tags],
            aiStatus: n.aiStatus,
          };

          const { grammarAndFormat, organization, summary } = prop.selectedFields;
          const updated: Note = {
            ...n,
            title: grammarAndFormat ? prop.proposedTitle : n.title,
            content: grammarAndFormat ? prop.proposedContent : n.content,
            category: organization ? prop.proposedCategory : n.category,
            tags: organization ? prop.proposedTags : n.tags,
            summary: summary ? prop.proposedSummary : n.summary,
            aiStatus: 'organized',
            updatedAt,
          };
          scheduleCloudNoteSync(updated);
          return updated;
        })
      );

      const approvedIds = new Set(targetProposals.map((p) => p.id));
      setProposals((prev) =>
        prev.map((p) => (approvedIds.has(p.id) ? { ...p, status: 'approved' } : p))
      );

      setLastUndoBatch({
        batchId: `undo-${Date.now()}`,
        appliedAt: Date.now(),
        label,
        previousNotes,
        proposalIds: targetProposals.map((p) => p.id),
      });

      showToast(`Approved ${label}`);
    },
    [scheduleCloudNoteSync, showToast]
  );

  const handleApproveProposal = (proposalId: string) => {
    const prop = proposals.find((p) => p.id === proposalId && p.status === 'pending');
    if (!prop) return;
    applyProposalsBatch([prop], `"${prop.proposedTitle}"`);
  };

  const handleApproveAllPending = () => {
    const pending = proposals.filter((p) => p.status === 'pending');
    if (pending.length === 0) return;
    applyProposalsBatch(
      pending,
      `${pending.length} ${pending.length === 1 ? 'proposal' : 'proposals'}`
    );
  };

  const handleRejectProposal = (proposalId: string) => {
    const prop = proposals.find((p) => p.id === proposalId);
    if (!prop) return;
    setProposals((prev) =>
      prev.map((p) => (p.id === proposalId ? { ...p, status: 'rejected' } : p))
    );
    setNotes((prev) =>
      prev.map((n) =>
        n.id === prop.noteId && n.aiStatus === 'pending_review'
          ? { ...n, aiStatus: 'raw' }
          : n
      )
    );
    showToast('Proposal rejected — original note untouched');
  };

  const handleUndoLastBatch = () => {
    if (!lastUndoBatch) return;
    const { previousNotes, proposalIds } = lastUndoBatch;
    const idSet = new Set(proposalIds);

    const updatedAt = Date.now();
    setNotes((prev) =>
      prev.map((n) => {
        const snap = previousNotes[n.id];
        if (!snap || n.security.locked) return n;
        const updated = {
          ...n,
          ...snap,
          updatedAt,
        };
        scheduleCloudNoteSync(updated);
        return updated;
      })
    );
    setProposals((prev) =>
      prev.map((p) => (idSet.has(p.id) ? { ...p, status: 'pending' } : p))
    );
    setLastUndoBatch(null);
    showToast('Reverted last approval batch');
  };

  // Post-Quantum Vault & Starknet Merkle Handlers
  const handleSealSingleNote = async (note: Note) => {
    if (!keyPair || note.security.locked) return;
    setIsSealingNoteId(note.id);
    try {
      const security = await withCurrentWorkspaceKey(keyPair.keyId, () => sealNoteWithPqVault(note, keyPair));
      handleUpdateNote(note.id, { security });
      showToast('Note sealed locally with ML-KEM-768 + AES-256-GCM');
    } catch (error) {
      reportWorkspaceKeyError(error, 'Could not seal the note.');
    } finally {
      setIsSealingNoteId(null);
    }
  };

  const handleSealAllNotes = async () => {
    const sealableNotes = activeNotes.filter((note) => !note.security.locked);
    if (!keyPair || sealableNotes.length === 0) return;
    setIsSealingAll(true);
    try {
      const sealed = await withCurrentWorkspaceKey(keyPair.keyId, () => Promise.all(
        sealableNotes.map(async (note) => ({
          id: note.id,
          security: await sealNoteWithPqVault(note, keyPair),
        }))
      ));
      sealed.forEach(({ id, security }) => handleUpdateNote(id, { security }));
      showToast(`Sealed ${sealed.length} notes with ML-KEM-768 + AES-256-GCM`);
    } catch (error) {
      reportWorkspaceKeyError(error, 'Could not seal the notes.');
    } finally {
      setIsSealingAll(false);
    }
  };

  const handleRotateKeyPair = async () => {
    if (!keyPair || rotatingKeyRef.current) return;
    rotatingKeyRef.current = true;
    try {
      const freshKey = await generatePqWorkspaceKeyPair();
      const rewrapped = await Promise.all(
        notes.filter((n) => n.security.sealed && !n.security.locked).map(async (n) => ({
          ...n,
          security: await sealNoteWithPqVault(n, freshKey),
          updatedAt: Date.now(),
        }))
      );
      await rotateWorkspaceKeyPair(freshKey, keyPair.keyId);
      const updated = new Map(rewrapped.map((n) => [n.id, n]));
      setNotes((prev) => prev.map((n) => updated.get(n.id) ?? n));
      setKeyPair(freshKey);
      rewrapped.forEach((note) => scheduleCloudNoteSync(note, freshKey));
      showToast(`Rotated ML-KEM-768 keypair to ${freshKey.keyId}`);
    } catch (error) {
      reportWorkspaceKeyError(error, 'Could not rotate the workspace key. The existing key was kept.');
    } finally {
      rotatingKeyRef.current = false;
    }
  };

  // Zero-knowledge encrypted backup: the passphrase and plaintext keys never leave this device.
  const handleExportKeyBackup = useCallback(
    async (passphrase: string) => {
      if (!keyPair) throw new Error('The workspace key is unavailable.');
      const json = await exportWorkspaceKeyBackup(keyPair, passphrase);
      return { json, keyId: keyPair.keyId };
    },
    [keyPair]
  );

  const handleImportKeyBackup = useCallback(
    async (bundleJson: string, passphrase: string) => {
      if (!keyPair) throw new Error('The workspace key is unavailable.');
      const imported = await decryptWorkspaceKeyBackup(bundleJson, passphrase);

      // Mirror the key-rotation model before the retiring key is discarded: every readable
      // note still sealed under a different key is re-sealed with the imported key and
      // re-uploaded, or its cloud copy becomes unrecoverable once the old key is gone.
      const snapshot = notesRef.current;
      const resealedAt = Date.now();
      const rewrapped = new Map<string, { snapshotNote: Note; resealed: Note }>();
      for (const note of snapshot) {
        if (!noteNeedsResealForKeyImport(note, imported.keyId)) continue;
        rewrapped.set(note.id, {
          snapshotNote: note,
          resealed: {
            ...note,
            security: await sealNoteWithPqVault(note, imported),
            updatedAt: resealedAt,
          },
        });
      }

      // The original key is present again: re-decrypt notes that arrived locked from other devices.
      const recovered = new Map<string, RecoveredKeyImportNote>();
      for (const note of snapshot) {
        if (!(note.security.locked && note.security.sealed && note.security.cipherPayload)) continue;
        const recovery = await recoverLockedNoteWithImportedKey(note, imported);
        if (recovery) recovered.set(note.id, recovery);
      }

      await rotateWorkspaceKeyPair(imported, keyPair.keyId);

      setNotes((prev) =>
        prev.map((n) => {
          const hit = recovered.get(n.id);
          if (hit) {
            const merged = mergeRecoveredNoteForKeyImport(n, hit);
            if (merged !== n) return merged;
          }
          const rw = rewrapped.get(n.id);
          if (rw) return mergeResealedNoteForKeyImport(n, rw.snapshotNote, rw.resealed);
          return n;
        })
      );
      setKeyPair(imported);
      rewrapped.forEach(({ resealed }) => scheduleCloudNoteSync(resealed, imported));
      return { keyId: imported.keyId, recoveredCount: recovered.size };
    },
    [keyPair, scheduleCloudNoteSync]
  );

  const handleConnectSepoliaWallet = async () => {
    try {
      const connected = await connectSepoliaBrowserWallet();
      connectedStarknetWalletRef.current = connected;
      const balanceRes = await fetchSepoliaStrkBalance(connected.address).catch(() => null);
      setWallet((prev) => ({
        ...prev,
        accountAddress: connected.address,
        walletConnected: true,
        walletProviderName: connected.providerName,
        liveSepoliaBalanceStrk: balanceRes ? balanceRes.balanceStrk : prev.liveSepoliaBalanceStrk,
      }));
      showToast(
        `Connected ${connected.providerName} on Starknet Sepolia (${connected.address.slice(0, 10)}…)`
      );
    } catch (err: unknown) {
      showToast(err instanceof Error ? err.message : 'Unable to connect Starknet Sepolia wallet.');
    }
  };

  const handleLookupSepoliaAddress = async (address: string) => {
    try {
      const res = await fetchSepoliaStrkBalance(address);
      setWallet((prev) => ({
        ...prev,
        accountAddress: res.address,
        liveSepoliaBalanceStrk: res.balanceStrk,
      }));
      showToast(`Live Sepolia balance: ${res.balanceStrk.toFixed(4)} STRK (${res.rpcHost})`);
    } catch (err: unknown) {
      showToast(err instanceof Error ? err.message : 'Unable to read Starknet Sepolia balance.');
    }
  };

  const handleAnchorStarknetBatch = async () => {
    setIsAnchoring(true);
    try {
      const sponsored = wallet.stakedStrk >= 100;
      const liveTip = await fetchSepoliaNetworkStatus(true).catch(() => sepoliaStatus);
      if (liveTip) setSepoliaStatus(liveTip);

      // Build Merkle batch + real NIST FIPS 205 SLH-DSA signature bound to live Sepolia block hash
      let onChainTxHash: string | undefined;
      const prelimBatch = await buildStarknetMerkleBatch(activeNotes, sponsored, {
        keyPair,
        sepoliaBlockNumber: liveTip?.blockNumber ?? undefined,
        sepoliaBlockHash: liveTip?.blockHash ?? undefined,
        signerAddress: wallet.accountAddress,
      });

      // If a real Starknet Sepolia wallet AND deployed Cairo registry contract are configured, submit live on-chain invoke
      if (
        registryContractAddress &&
        connectedStarknetWalletRef.current?.invokeAnchorOnSepoliaContract
      ) {
        try {
          const invoked = await connectedStarknetWalletRef.current.invokeAnchorOnSepoliaContract(
            prelimBatch.merkleRoot,
            prelimBatch.leafCount,
            registryContractAddress
          );
          if (invoked.txHash) {
            onChainTxHash = invoked.txHash;
          }
        } catch {
          showToast(
            'On-chain registry invoke canceled — falling back to local SLH-DSA Sepolia block proof.',
            'warning'
          );
        }
      } else if (connectedStarknetWalletRef.current?.signAnchorRoot && liveTip?.blockNumber) {
        // Otherwise request SNIP-12 typed-data signature from connected wallet
        try {
          const signed = await connectedStarknetWalletRef.current.signAnchorRoot(
            prelimBatch.merkleRoot,
            liveTip.blockNumber
          );
          if (signed.txHash) {
            onChainTxHash = signed.txHash;
          }
        } catch {
          showToast('Wallet signature canceled — fell back to local SLH-DSA Sepolia block proof.');
        }
      }

      const batch = onChainTxHash
        ? await buildStarknetMerkleBatch(activeNotes, sponsored, {
            keyPair,
            sepoliaBlockNumber: liveTip?.blockNumber ?? undefined,
            sepoliaBlockHash: liveTip?.blockHash ?? undefined,
            onChainTxHash,
            signerAddress: wallet.accountAddress,
          })
        : prelimBatch;

      setBatches((prev) => [batch, ...prev]);
      setNotes((prev) =>
        prev.map((n) =>
          batch.proofs[n.id]
            ? { ...n, security: { ...n.security, merkleBatchId: batch.batchId } }
            : n
        )
      );

      if (account?.emailVerified) {
        persistStarknetBatchToCloud(batch, deviceIdRef.current).catch(() => {
          // Local copy remains intact if offline
        });
      }

      debitStrkCompute(
        'merkle_anchor',
        batch.strkFee,
        `Starknet Sepolia Merkle Anchor (${batch.leafCount} notes${batch.sepoliaBlockNumber ? ` · #${batch.sepoliaBlockNumber}` : ''})`,
        sponsored
      );
      showToast(
        `Signed with SLH-DSA & anchored ${batch.leafCount} notes (Sepolia${batch.sepoliaBlockNumber ? ` #${batch.sepoliaBlockNumber}` : ''})`
      );
    } catch (err: unknown) {
      showToast(err instanceof Error ? err.message : 'Unable to anchor Merkle batch.');
    } finally {
      setIsAnchoring(false);
    }
  };

  // SNIP-29 Paymaster path: the paymaster service pays gas, the wallet signs the outside-execution
  // typed data returned by paymaster_buildTransaction, and the server proxy executes it. Falls back
  // to the local SLH-DSA preview when the paymaster is not configured or the wallet cancels.
  const handleAnchorViaPaymaster = async () => {
    setIsAnchoring(true);
    try {
      const walletConnection = connectedStarknetWalletRef.current;
      if (!walletConnection?.address || !walletConnection.signPaymasterTypedData) {
        showToast('Connect a Starknet wallet to sign the SNIP-29 outside-execution payload.', 'warning');
        return;
      }
      // Pick the network from the server's paymaster status: use 'mainnet' when only Mainnet is
      // configured, otherwise 'sepolia' (the default network for this app).
      const sepoliaStatus = await fetchPaymasterStatus('sepolia').catch(() => null);
      let network: PaymasterNetwork = 'sepolia';
      let paymasterStatus = sepoliaStatus;
      if (!sepoliaStatus?.configured) {
        const mainnetStatus = await fetchPaymasterStatus('mainnet').catch(() => null);
        if (mainnetStatus?.configured) {
          network = 'mainnet';
          paymasterStatus = mainnetStatus;
        }
      }
      if (!paymasterStatus?.configured) {
        showToast('SNIP-29 paymaster is not configured on the server; use the local SLH-DSA preview.', 'warning');
        return;
      }
      if (!paymasterStatus.available) {
        showToast(`SNIP-29 paymaster is not available for ${network} right now; use the wallet or local preview.`, 'warning');
        return;
      }
      const contractAddress = (registryContractAddress.trim() || paymasterStatus.registryAddress || '').trim();
      if (!contractAddress) {
        showToast('Set the deployed LattisIntegrityRegistry contract address first.', 'warning');
        return;
      }
      const liveTip = await fetchSepoliaNetworkStatus(true).catch(() => sepoliaStatus);
      if (liveTip) setSepoliaStatus(liveTip);
      const eligible = activeNotes.filter(isNoteEligibleForStarknetBatch);
      if (eligible.length === 0) {
        showToast('Seal at least one note before anchoring.', 'warning');
        return;
      }
      const preview = await buildStarknetMerkleBatch(eligible, false, {
        keyPair,
        sepoliaBlockNumber: liveTip?.blockNumber ?? undefined,
        sepoliaBlockHash: liveTip?.blockHash ?? undefined,
        signerAddress: walletConnection.address,
      });
      const built = await buildPaymasterTransaction({
        network,
        userAddress: walletConnection.address,
        calls: [
          {
            to: contractAddress,
            selector: ANCHOR_MERKLE_ROOT_SELECTOR,
            calldata: [merkleRootToFelt(preview.merkleRoot), leafCountToFelt(preview.leafCount)],
          },
        ],
        feeMode: { mode: 'sponsored' },
      });
      if (!built.typedData) {
        showToast('Paymaster build response did not include typed data to sign.', 'warning');
        return;
      }
      const { signature } = await walletConnection.signPaymasterTypedData(built.typedData);
      const executed = await executePaymasterTransaction({
        network,
        userAddress: walletConnection.address,
        typedData: built.typedData,
        signature,
        parameters: built.parameters ?? undefined,
      });
      const builtBatch = await buildStarknetMerkleBatch(eligible, true, {
        keyPair,
        sepoliaBlockNumber: network === 'sepolia' ? liveTip?.blockNumber ?? undefined : undefined,
        sepoliaBlockHash: network === 'sepolia' ? liveTip?.blockHash ?? undefined : undefined,
        onChainTxHash: executed.transactionHash,
        paymasterSponsored: true,
        signerAddress: walletConnection.address,
      });
      // Keep the batch pending with its tracking id until paymaster_trackingIdToLatestHash accepts
      // the transaction; a dropped or replaced request must not be recorded as a live anchor.
      const createdBatch: StarknetIntegrityBatch = {
        ...builtBatch,
        ...(network === 'mainnet'
          ? { network: 'Starknet Mainnet', explorerUrl: `https://voyager.online/tx/${executed.transactionHash}` }
          : {}),
        paymasterTrackingId: executed.trackingId,
        paymasterAnchorStatus: 'pending',
      };
      setBatches((prev) => [createdBatch, ...prev]);

      const { batch: trackedBatch, outcome, trackingErrors } = await pollPaymasterTracking(createdBatch, 15);
      if (trackedBatch.txHash !== createdBatch.txHash || trackedBatch.paymasterAnchorStatus !== createdBatch.paymasterAnchorStatus) {
        setBatches((prev) => prev.map((b) => (b.batchId === trackedBatch.batchId ? trackedBatch : b)));
      }
      if (outcome === 'dropped') {
        showToast(
          'Paymaster reported the anchor transaction dropped; it was not recorded as on-chain. You can retry.',
          'warning'
        );
        return;
      }
      if (outcome === 'reverted') {
        showToast(
          'The anchor transaction was included but reverted on-chain; it was not recorded as an anchor. Retry with the current registry and inputs.',
          'danger'
        );
        return;
      }
      if (outcome !== 'accepted') {
        showToast(
          trackingErrors > 0
            ? 'Paymaster tracking could not be reached; the anchor stays marked Pending and will be checked again on reload.'
            : 'Paymaster anchor is still pending confirmation; it stays marked Pending and will be checked again on reload.',
          'warning'
        );
        return;
      }
      finalizePaymasterAnchor(trackedBatch);
      showToast(
        `Paymaster confirmed ${trackedBatch.leafCount} notes gasless on ${network === 'mainnet' ? 'Starknet Mainnet' : 'Starknet Sepolia'} (${trackedBatch.txHash.slice(0, 12)}…)`
      );
    } catch (err: unknown) {
      showToast(
        `${err instanceof Error ? err.message : 'Paymaster anchoring failed.'} — kept the local SLH-DSA preview.`,
        'warning'
      );
    } finally {
      setIsAnchoring(false);
    }
  };

  // Batch network recorded on the batch itself ("Starknet Mainnet" vs the Sepolia default).
  const recordedNetwork = (batch: StarknetIntegrityBatch): PaymasterNetwork =>
    /mainnet/i.test(batch.network || '') && !/sepolia/i.test(batch.network || '')
      ? 'mainnet'
      : 'sepolia';

  // Applies a confirmed paymaster anchor: links the batch's notes, persists to cloud and debits
  // the (sponsored, zero-cost) compute ledger entry. Idempotent for a batch already accepted.
  const finalizePaymasterAnchor = useCallback(
    (confirmedBatch: StarknetIntegrityBatch) => {
      setNotes((prev) =>
        prev.map((n) =>
          confirmedBatch.proofs[n.id]
            ? { ...n, security: { ...n.security, merkleBatchId: confirmedBatch.batchId } }
            : n
        )
      );
      if (account?.emailVerified) {
        persistStarknetBatchToCloud(confirmedBatch, deviceIdRef.current).catch(() => {
          // Local copy remains intact if offline
        });
      }
      debitStrkCompute(
        'merkle_anchor',
        0,
        `SNIP-29 Paymaster Merkle Anchor (${confirmedBatch.leafCount} notes · ${confirmedBatch.txHash.slice(0, 12)}…)`,
        true
      );
    },
    [account?.emailVerified, debitStrkCompute]
  );

  // In-flight tracking per batch, so the initial poll, the on-load resume and the manual refresh
  // never poll the same tracking id concurrently (which would double-finalize or burn rate limit).
  const trackingBatchesRef = useRef<Set<string>>(new Set());

  // Polls SNIP-29 tracking for one pending batch until it is accepted, dropped, or the attempt
  // budget runs out. Hidden when another poller already tracks this batch. Returns `skipped`
  // in that case so callers know nothing was finalized by them.
  const pollPaymasterTracking = useCallback(
    async (
      batch: StarknetIntegrityBatch,
      attempts = 15
    ): Promise<{
      batch: StarknetIntegrityBatch;
      outcome: 'accepted' | 'dropped' | 'reverted' | 'pending';
      trackingErrors: number;
      skipped?: true;
    }> => {
      const network = recordedNetwork(batch);
      const trackingId = batch.paymasterTrackingId;
      if (!trackingId) return { batch, outcome: 'pending', trackingErrors: 0 };
      if (trackingBatchesRef.current.has(batch.batchId)) {
        return { batch, outcome: 'pending', trackingErrors: 0, skipped: true };
      }
      trackingBatchesRef.current.add(batch.batchId);
      let current = batch;
      let trackingErrors = 0;
      try {
        for (let attempt = 0; attempt < attempts; attempt += 1) {
          const delay = Promise.withResolvers<void>();
          setTimeout(delay.resolve, attempt === 0 ? 2000 : 3000);
          await delay.promise;
          let tracked;
          try {
            tracked = await fetchPaymasterTracking(network, trackingId);
          } catch {
            trackingErrors += 1;
            continue;
          }
          if (tracked.transactionHash && tracked.transactionHash.toLowerCase() !== current.txHash.toLowerCase()) {
            const hash = tracked.transactionHash;
            current = {
              ...current,
              txHash: hash,
              explorerUrl: network === 'mainnet'
                ? `https://voyager.online/tx/${hash}`
                : `https://sepolia.voyager.online/tx/${hash}`,
            };
          }
          if (tracked.status === 'accepted' && tracked.executionStatus === 'SUCCEEDED') {
            current = { ...current, paymasterAnchorStatus: 'accepted' };
            return { batch: current, outcome: 'accepted', trackingErrors };
          }
          if (tracked.status === 'accepted' && tracked.executionStatus === 'REVERTED') {
            current = { ...current, paymasterAnchorStatus: 'reverted' };
            return { batch: current, outcome: 'reverted', trackingErrors };
          }
          // Accepted on L2 without a successful receipt yet: keep polling; never finalize on
          // acceptance alone.
          if (tracked.status === 'dropped') {
            current = { ...current, paymasterAnchorStatus: 'dropped' };
            return { batch: current, outcome: 'dropped', trackingErrors };
          }
        }
        return { batch: current, outcome: 'pending', trackingErrors };
      } finally {
        trackingBatchesRef.current.delete(batch.batchId);
      }
    },
    []
  );

  // Reconciles pending paymaster batches after a reload or when the console asks: resumes
  // tracking for batches that were left Pending (polling window ended or the page reloaded)
  // and finalizes any that tracking confirms. Never resubmits the transaction and never polls a
  // batch another poller is already tracking.
  const resumePendingPaymasterAnchors = useCallback(
    async (batchIds?: string[]) => {
      const wanted = batchIds ? new Set(batchIds) : null;
      const pending = batchesRef.current.filter(
        (b) =>
          b.anchorMode === 'sepolia_paymaster_tx' &&
          b.paymasterAnchorStatus === 'pending' &&
          b.paymasterTrackingId &&
          (!wanted || wanted.has(b.batchId))
      );
      for (const batch of pending) {
        const { batch: updated, outcome, trackingErrors, skipped } = await pollPaymasterTracking(batch, 5);
        if (skipped) continue;
        const changed =
          updated.paymasterAnchorStatus !== batch.paymasterAnchorStatus ||
          updated.txHash !== batch.txHash ||
          updated.explorerUrl !== batch.explorerUrl;
        if (changed) {
          setBatches((prev) => prev.map((b) => (b.batchId === updated.batchId ? updated : b)));
        }
        if (outcome === 'accepted') {
          finalizePaymasterAnchor(updated);
          showToast(
            `Paymaster confirmed ${updated.leafCount} notes gasless on ${updated.network} (${updated.txHash.slice(0, 12)}…)`
          );
        } else if (outcome === 'dropped') {
          showToast(
            'Paymaster reported a pending anchor transaction dropped; it was not recorded as on-chain. You can retry.',
            'warning'
          );
        } else if (outcome === 'reverted') {
          showToast(
            'A pending anchor transaction was included but reverted on-chain; it is not an anchor. Retry with the current registry and inputs.',
            'danger'
          );
        } else if (trackingErrors > 0) {
          showToast(
            'Paymaster anchor is still pending confirmation; use Refresh paymaster status in the Vault console to check again.',
            'warning'
          );
        }
      }
    },
    [finalizePaymasterAnchor, pollPaymasterTracking, showToast]
  );

  // On load (after hydration settles), resume tracking for pending batches that were already in
  // the workspace before this session. The batch IDs are captured at the first hydrated render
  // and resumed only once, so a batch created by this session's own anchor handler (which polls
  // it itself) is never picked up here.
  const initialPendingIdsRef = useRef<string[] | null>(null);
  const resumedPendingRef = useRef(false);
  useEffect(() => {
    if (!workspaceHydrated || resumedPendingRef.current) return;
    if (initialPendingIdsRef.current === null) {
      initialPendingIdsRef.current = batches
        .filter((b) => b.anchorMode === 'sepolia_paymaster_tx' && b.paymasterAnchorStatus === 'pending' && b.paymasterTrackingId)
        .map((b) => b.batchId);
      return;
    }
    if (initialPendingIdsRef.current.length === 0) {
      resumedPendingRef.current = true;
      return;
    }
    resumedPendingRef.current = true;
    void resumePendingPaymasterAnchors(initialPendingIdsRef.current);
  }, [batches, workspaceHydrated, resumePendingPaymasterAnchors]);

  const handleVerifyRegistryRoot = async (
    batch: StarknetIntegrityBatch
  ): Promise<RegistryRootVerification> => {
    const contractAddress = registryContractAddress.trim();
    const owner = batch.signerAddress || wallet.accountAddress || '';
    if (!contractAddress) throw new Error('Set the deployed LattisIntegrityRegistry contract address first.');
    if (!owner) throw new Error('Connect the wallet that anchored this batch to look up its on-chain root.');
    // Use the chain recorded on the batch, independent of the current paymaster configuration.
    const recordedNetwork = /mainnet/i.test(batch.network || '') && !/sepolia/i.test(batch.network || '') ? 'mainnet' : 'sepolia';
    const network: PaymasterNetwork = recordedNetwork;
    return verifyRegistryRootOnChain({ network, contractAddress, merkleRoot: batch.merkleRoot, owner });
  };

  const handleVerifyNoteProof = async (
    note: Note,
    batch: StarknetIntegrityBatch,
    tamper: boolean
  ) => {
    return verifyNoteAgainstStarknetBatch(
      note,
      batch,
      tamper ? `${note.content}\u200B` : undefined
    );
  };

  const handleTopUpStrk = (amount: number) => {
    setWallet((prev) => ({
      ...prev,
      balanceStrk: Number((prev.balanceStrk + amount).toFixed(4)),
      ledger: [
        {
          id: `tx-topup-${Date.now()}`,
          timestamp: Date.now(),
          type: 'top_up',
          description: `STRK Compute Vault Deposit (+${amount} STRK)`,
          amountStrk: amount,
          txRef: `0x0${Math.random().toString(16).slice(2, 8)}…deposit`,
        },
        ...prev.ledger,
      ],
    }));
    showToast(`Deposited +${amount} STRK to AI Compute Vault`);
  };

  const handleStakeStrk = (amount: number) => {
    if (wallet.balanceStrk < amount) return;
    setWallet((prev) => ({
      ...prev,
      balanceStrk: Number((prev.balanceStrk - amount).toFixed(4)),
      stakedStrk: Number((prev.stakedStrk + amount).toFixed(2)),
      paymasterMode: prev.stakedStrk + amount >= 100 ? 'sponsored' : prev.paymasterMode,
      ledger: [
        {
          id: `tx-stake-${Date.now()}`,
          timestamp: Date.now(),
          type: 'stake',
          description: `Staked ${amount} STRK for SNIP-29 Paymaster`,
          amountStrk: -amount,
          txRef: `0x0${Math.random().toString(16).slice(2, 8)}…stake`,
        },
        ...prev.ledger,
      ],
    }));
    showToast(`Staked ${amount} STRK`);
  };

  const handleShieldStrk = (amount: number) => {
    if (wallet.balanceStrk < amount) return;
    setWallet((prev) => ({
      ...prev,
      balanceStrk: Number((prev.balanceStrk - amount).toFixed(4)),
      shieldedBalanceStrk: Number(((prev.shieldedBalanceStrk ?? 0) + amount).toFixed(4)),
      ledger: [
        {
          id: `tx-shield-${Date.now()}`,
          timestamp: Date.now(),
          type: 'shield',
          description: `STRK20 Shielded ${amount} STRK into Private Pool (Preview)`,
          amountStrk: -amount,
          txRef: `0x0${Math.random().toString(16).slice(2, 8)}…strk20`,
        },
        ...prev.ledger,
      ],
    }));
    showToast(`Simulated shielding ${amount} STRK into STRK20 pool`);
  };

  const handleUnshieldStrk = (amount: number) => {
    const currentShielded = wallet.shieldedBalanceStrk ?? 0;
    if (currentShielded < amount) return;
    setWallet((prev) => ({
      ...prev,
      balanceStrk: Number((prev.balanceStrk + amount).toFixed(4)),
      shieldedBalanceStrk: Number(((prev.shieldedBalanceStrk ?? 0) - amount).toFixed(4)),
      ledger: [
        {
          id: `tx-unshield-${Date.now()}`,
          timestamp: Date.now(),
          type: 'unshield',
          description: `STRK20 Unshielded ${amount} STRK to Compute Vault (Preview)`,
          amountStrk: amount,
          txRef: `0x0${Math.random().toString(16).slice(2, 8)}…unshld`,
        },
        ...prev.ledger,
      ],
    }));
    showToast(`Simulated unshielding ${amount} STRK back to compute balance`);
  };

  const handleLoadDemoWorkspace = () => {
    const sampleNotes = createSeedNotes();
    const sampleProposals = createSeedProposals(sampleNotes);
    setNotes((prev) => {
      const existingIds = new Set(prev.map((n) => n.id));
      const additions = sampleNotes.filter((n) => !existingIds.has(n.id));
      return additions.length > 0 ? [...additions, ...prev] : prev;
    });
    setProposals((prev) => {
      const existingIds = new Set(prev.map((p) => p.id));
      const additions = sampleProposals.filter((p) => !existingIds.has(p.id));
      return additions.length > 0 ? [...additions, ...prev] : prev;
    });
    if (sampleNotes[0]) {
      setSelectedNoteId(sampleNotes[0].id);
    }
    showToast('Loaded sample demo workspace notes & AI review proposals', 'ai');
  };

  const handleChangePqScheme = (scheme: StarknetPqSignatureScheme) => {
    setWallet((prev) => ({
      ...prev,
      pqSignatureScheme: scheme,
      sessionKey: {
        ...prev.sessionKey,
        pqScheme: `Starknet AA · ${scheme}`,
      },
    }));
    showToast(`Updated Starknet signer to ${scheme} (same account address)`);
  };

  const handleAskWorkspaceAi = async (question: string): Promise<AiAskResponse | null> => {
    const readiness = getAiReadiness({
      config: aiConfig,
      signedIn: Boolean(account),
      capabilities: aiCapabilities,
    });
    if (!readiness.ready) {
      openAiSetup(readiness.reason!, 'ask Workspace AI', { type: 'open_command_palette' });
      return null;
    }
    try {
      const res = await askWorkspaceAiViaApi(question, activeNotes, aiConfig);
      debitStrkCompute(
        'ai_ask',
        res.strkCost,
        `Workspace AI Query (${res.tokensUsed} tok)`
      );
      return res;
    } catch (err: unknown) {
      if (err instanceof AiApiError) {
        const setupReason = mapAiErrorCodeToSetupReason(err.code);
        if (setupReason) {
          openAiSetup(setupReason, 'ask Workspace AI', { type: 'open_command_palette' });
          return null;
        }
      }
      throw err;
    }
  };

  const handleRevokeShare = async (share: OtpShareRecord) => {
    try {
      await revokeOtpShare(share.shareId, share.storageMode);
      setActiveShares((prev) => prev.filter((s) => s.shareId !== share.shareId));
      showToast('OTP share link revoked');
    } catch {
      showToast('Could not revoke the share link. It is still active, so try again.', 'danger');
    }
  };

  const streamHeading = activeTag
    ? `Tag: #${activeTag}`
    : activeFilter === 'all'
      ? 'All Notes'
      : activeFilter === 'pinned'
        ? 'Pinned'
        : activeFilter === 'raw'
          ? 'Unorganized Drafts'
          : activeFilter;

  const selectedNoteHasPending = selectedNote
    ? proposals.some((p) => p.noteId === selectedNote.id && p.status === 'pending')
    : false;

  const activeAnalyzingId = useMemo(
    () => (analyzingNoteIds.size > 0 ? Array.from(analyzingNoteIds)[0] : null),
    [analyzingNoteIds]
  );

  if (unreadStorageKeys.length > 0) {
    return (
      <div className="h-[100dvh] w-full flex items-center justify-center bg-[var(--surface-base)] text-[var(--content-primary)] p-6">
        <div className="max-w-md w-full p-6 rounded-2xl bg-[var(--surface-default)] border border-[var(--border-default)] space-y-4 text-center">
          <div className="flex justify-center">
            <CosmaxisMark className="w-8 h-8 text-[var(--accent)]" />
          </div>
          <h1 className="font-display text-base font-semibold">
            Unable to read local workspace storage
          </h1>
          <p className="text-xs text-[var(--content-secondary)] leading-relaxed">
            IndexedDB could not read {unreadStorageKeys.join(', ')} on this device. To protect stored workspace data from being replaced with defaults, loading was paused.
          </p>
          <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
            <button
              type="button"
              onClick={() => setHydrationAttempt((n) => n + 1)}
              className="h-9 px-4 rounded-lg bg-[var(--accent)] hover:bg-[var(--accent-hover)] text-[var(--content-on-accent)] text-xs font-semibold cursor-pointer"
            >
              Retry Loading
            </button>
            <button
              type="button"
              onClick={() => {
                const fallbackOverrides: Partial<Record<WorkspaceKey, 'localStorage'>> = {};
                for (const key of unreadStorageKeys) {
                  fallbackOverrides[key] = 'localStorage';
                  if (key === 'notes') loadedSnapshotRef.current.notes = notesRef.current;
                  if (key === 'proposals') loadedSnapshotRef.current.proposals = proposalsRef.current;
                  if (key === 'batches') loadedSnapshotRef.current.batches = batchesRef.current;
                  if (key === 'wallet') loadedSnapshotRef.current.wallet = walletRef.current;
                }
                workspaceStorage.queue.setKeyBackends(fallbackOverrides);
                setUnreadStorageKeys([]);
                workspaceHydratedRef.current = true;
                setWorkspaceHydrated(true);
              }}
              className="h-9 px-3.5 rounded-lg bg-[var(--surface-raised)] hover:bg-[var(--surface-overlay)] border border-[var(--border-default)] text-xs font-medium text-[var(--content-secondary)] cursor-pointer"
            >
              Continue with Browser Storage
            </button>
          </div>
        </div>
      </div>
    );
  }

  if (!workspaceHydrated) {
    return (
      <div className="h-[100dvh] w-full flex items-center justify-center bg-[var(--surface-base)] text-[var(--content-secondary)]">
        <div className="flex items-center gap-2.5 text-xs font-medium">
          <CosmaxisMark className="w-5 h-5 text-[var(--accent)] animate-pulse" />
          <span>Loading workspace…</span>
        </div>
      </div>
    );
  }

  return (
    <div className="h-[100dvh] w-full flex flex-col bg-[var(--surface-base)] text-[var(--content-primary)] overflow-hidden">
      {/* Compact Mobile Top Bar (52px) */}
      <header className="lg:hidden h-[52px] px-3.5 border-b border-[var(--border-subtle)] bg-[var(--surface-default)] flex items-center justify-between gap-2 shrink-0">
        <div className="flex items-center gap-2 min-w-0">
          <button
            type="button"
            onClick={() => setMobileDrawerOpen(true)}
            aria-label="Open navigation menu"
            className="w-10 h-10 -ml-1 rounded-lg flex items-center justify-center text-[var(--content-secondary)] hover:text-[var(--content-primary)] cursor-pointer"
          >
            <Menu className="w-5 h-5" />
          </button>
          <CosmaxisMark className="w-5 h-5 shrink-0 text-[var(--accent)]" />
          <span className="font-display font-semibold text-sm tracking-tight truncate">
            Cosmaxis <span className="cosmaxis-metal-text">Lattis</span>
          </span>
        </div>

        <button
          type="button"
          onClick={() => setCommandOpen(true)}
          aria-label="Open Lattis Search"
          className="h-9 px-3 rounded-lg bg-[var(--surface-raised)] border border-[var(--border-subtle)] text-xs text-[var(--content-secondary)] inline-flex items-center gap-1.5 cursor-pointer whitespace-nowrap"
        >
          <Search className="w-3.5 h-3.5 text-[var(--accent)]" />
          Search
        </button>
      </header>

      {/* Main Responsive Shell */}
      <div className="flex-1 min-h-0 flex overflow-hidden">
        <Sidebar
          section={section}
          onSelectSection={(next) => {
            setSection(next);
            setMobileShowEditor(false);
          }}
          activeFilter={activeFilter}
          onSelectFilter={(f) => {
            setActiveFilter(f);
            setMobileShowEditor(false);
          }}
          activeTag={activeTag}
          onSelectTag={(t) => {
            setActiveTag(t);
            setMobileShowEditor(false);
          }}
          onDeleteTagGlobally={handleDeleteTagGlobally}
          onCreateNoteInCategory={handleCreateNoteInCategory}
          onCopyTag={(t) => showToast(`Copied #${t}`, 'success')}
          counts={sidebarStats.counts}
          topTags={sidebarStats.topTags}
          wallet={wallet}
          aiConfig={aiConfig}
          account={account}
          isDark={isDark}
          onToggleTheme={() => setIsDark((d) => !d)}
          onOpenCapture={() => setCaptureOpen(true)}
          onOpenCommandSearch={() => setCommandOpen(true)}
          onOpenImportExport={() => setImportExportOpen(true)}
          onPwaInstalled={() =>
            showToast('Cosmaxis Lattis installed as a standalone offline app', 'success')
          }
          onOpenAiSettings={(tab = 'engine') => {
            setAiSettingsTab(tab);
            setAiSettingsOpen(true);
          }}
          onOpenAccountModal={() => setAccountModalOpen(true)}
          onDropNoteToCategory={handleQuickCategorizeNote}
          onDropNoteToPin={handleDropNoteToPin}
          onDropNoteToSeal={(id) => void handleDropNoteToSeal(id)}
          onDropNoteToAiInbox={handleDropNoteToAiInbox}
          mobileOpen={mobileDrawerOpen}
          onCloseMobile={() => setMobileDrawerOpen(false)}
        />

        {/* Workspace Main Content Area */}
        <main className="flex-1 min-w-0 min-h-0 flex overflow-hidden pb-[58px] lg:pb-0">
          {section === 'dashboard' && (
            <DashboardView
              notes={activeNotes}
              proposals={activeProposals}
              batches={batches}
              wallet={wallet}
              aiConfig={aiConfig}
              account={account}
              analyzingNoteId={activeAnalyzingId}
              onOpenCommandSearch={() => setCommandOpen(true)}
              onOpenCapture={() => setCaptureOpen(true)}
              onOpenNote={(noteId) => {
                setSelectedNoteId(noteId);
                setSection('workspace');
                setMobileShowEditor(true);
              }}
              onSelectCategory={(cat) => {
                setActiveFilter(cat);
                setActiveTag(null);
                setSection('workspace');
                setMobileShowEditor(false);
              }}
              onOpenInbox={(proposalId) => {
                if (proposalId) setSelectedProposalId(proposalId);
                setSection('inbox');
              }}
              onOpenVault={() => setSection('vault')}
              onOpenAiSettings={(tab = 'engine') => {
                setAiSettingsTab(tab);
                setAiSettingsOpen(true);
              }}
              onOpenAccountModal={() => setAccountModalOpen(true)}
              onOpenShareNote={(n) => setShareTargetNote(n)}
              onApproveAllProposals={handleApproveAllPending}
              onSuggestNote={(n, instr) => void handleAnalyzeSingleNote(n, false, instr)}
              onSuggestAllUncategorized={() => void handleScanRawNotes()}
              onQuickCategorizeNote={handleQuickCategorizeNote}
              onToggleChecklistDone={handleToggleChecklistDone}
              onSealAllNotes={() => void handleSealAllNotes()}
            />
          )}

          {section === 'workspace' && (
            <>
              <div
                className={`${
                  mobileShowEditor ? 'hidden md:block' : 'block'
                } w-full md:w-[350px] xl:w-[385px] shrink-0 h-full`}
              >
                <NoteStream
                  heading={streamHeading}
                  query={searchQuery}
                  onQueryChange={setSearchQuery}
                  sortOrder={sortOrder}
                  onSortOrderChange={setSortOrder}
                  hits={streamSearchResult.hits}
                  elapsedMs={streamSearchResult.elapsedMs}
                  selectedNoteId={selectedNoteId}
                  onSelectNote={(id) => {
                    setSelectedNoteId(id);
                    setMobileShowEditor(true);
                  }}
                  onReorderNote={handleReorderNote}
                  onTogglePinNote={(n) => {
                    handleUpdateNote(n.id, { pinned: !n.pinned });
                    showToast(
                      n.pinned
                        ? `Unpinned "${n.title || 'Note'}"`
                        : `Pinned "${n.title || 'Note'}"`,
                      'info'
                    );
                  }}
                  onMoveNoteCategory={handleQuickCategorizeNote}
                  onSealNote={(n) => void handleSealSingleNote(n)}
                  onShareNote={(n) => setShareTargetNote(n)}
                  onDeleteNote={handleDeleteNote}
                  onCopyNote={(n) => void handleCopyNoteMarkdown(n)}
                  aiEnabled={aiConfig.enabled}
                  onOpenCommandSearch={() => setCommandOpen(true)}
                  onOpenCapture={() => setCaptureOpen(true)}
                  activeTag={activeTag}
                  onClearTag={() => setActiveTag(null)}
                />
              </div>

              <div
                className={`${
                  mobileShowEditor ? 'flex' : 'hidden md:flex'
                } flex-1 min-w-0 h-full flex-col`}
              >
                {selectedNote?.security.locked ? (
                  <div className="p-6 text-sm">
                    <button className="mb-4 underline md:hidden" onClick={() => setMobileShowEditor(false)}>
                      Back to notes
                    </button>
                    <p>This sealed note cannot be decrypted on this device. Open it on the device that sealed it.</p>
                  </div>
                ) : <NoteEditor
                  note={selectedNote}
                  allNotes={activeNotes}
                  aiEnabled={aiConfig.enabled}
                  hasPendingProposal={selectedNoteHasPending}
                  isAnalyzing={selectedNote ? analyzingNoteIds.has(selectedNote.id) : false}
                  isSealing={selectedNote ? isSealingNoteId === selectedNote.id : false}
                  onUpdateNote={handleUpdateNote}
                  onDeleteNote={handleDeleteNote}
                  onDeleteTagGlobally={handleDeleteTagGlobally}
                  onSelectTagFilter={(tag) => {
                    setActiveTag(tag);
                    setActiveFilter('all');
                    setSection('workspace');
                  }}
                  onAnalyzeNote={(n, instr) => void handleAnalyzeSingleNote(n, false, instr)}
                  onOpenInboxForNote={(noteId) => {
                    const match = activeProposals.find(
                      (p) => p.noteId === noteId && p.status === 'pending'
                    );
                    if (match) setSelectedProposalId(match.id);
                    setSection('inbox');
                  }}
                  onOpenShareNote={(n) => setShareTargetNote(n)}
                  onOpenAiSettings={() => {
                    setAiSettingsTab('engine');
                    setAiSettingsOpen(true);
                  }}
                  onSealNote={(n) => void handleSealSingleNote(n)}
                  onShowToast={showToast}
                  onBackMobile={() => setMobileShowEditor(false)}
                  onOpenCapture={() => setCaptureOpen(true)}
                />}
              </div>
            </>
          )}

          {section === 'inbox' && (
            <div className="flex-1 min-w-0 h-full">
              <AiReviewInbox
                proposals={activeProposals}
                notes={activeNotes}
                rawNotesCount={sidebarStats.counts.raw}
                aiEnabled={aiConfig.enabled}
                selectedProposalId={selectedProposalId}
                refiningProposalId={refiningProposalId}
                onSelectProposal={setSelectedProposalId}
                onToggleField={handleToggleProposalField}
                onApproveProposal={handleApproveProposal}
                onRejectProposal={handleRejectProposal}
                onRefineProposal={(prop, instr) => void handleRefineProposal(prop, instr)}
                onApproveAllPending={handleApproveAllPending}
                onScanRawNotes={() => void handleScanRawNotes()}
                onOpenAiSettings={() => {
                  setAiSettingsTab('engine');
                  setAiSettingsOpen(true);
                }}
                isBatchScanning={isBatchScanning}
                scanError={scanError}
                onDismissError={() => setScanError(null)}
                lastUndoBatch={lastUndoBatch}
                onUndoLastBatch={handleUndoLastBatch}
                onOpenNoteInEditor={(noteId) => {
                  setSelectedNoteId(noteId);
                  setSection('workspace');
                  setMobileShowEditor(true);
                }}
              />
            </div>
          )}

          {section === 'vault' && (
            <div className="flex-1 min-w-0 h-full">
              <Suspense
                fallback={
                  <div className="flex-1 h-full flex items-center justify-center text-xs text-[var(--content-tertiary)]">
                    Loading vault console…
                  </div>
                }
              >
                <VaultStrkConsole
                  notes={activeNotes}
                  keyPair={keyPair}
                  batches={batches}
                  wallet={wallet}
                  sepoliaStatus={sepoliaStatus}
                  sepoliaLoading={sepoliaLoading}
                  isSealingAll={isSealingAll}
                  isAnchoring={isAnchoring}
                  onRefreshSepolia={() => void refreshSepoliaStatus(true)}
                  onConnectSepoliaWallet={() => void handleConnectSepoliaWallet()}
                  onLookupSepoliaAddress={(addr) => void handleLookupSepoliaAddress(addr)}
                  onSealAllNotes={() => void handleSealAllNotes()}
                  onRotateKeyPair={() => void handleRotateKeyPair()}
                  onAnchorStarknetBatch={() => void handleAnchorStarknetBatch()}
                  onAnchorViaPaymaster={() => void handleAnchorViaPaymaster()}
                  onRefreshPaymasterStatus={() => void resumePendingPaymasterAnchors()}
                  onVerifyRegistryRoot={handleVerifyRegistryRoot}
                  onVerifyNoteProof={handleVerifyNoteProof}
                  onTopUpStrk={handleTopUpStrk}
                  onStakeStrk={handleStakeStrk}
                  onShieldStrk={handleShieldStrk}
                  onUnshieldStrk={handleUnshieldStrk}
                  onChangePqScheme={handleChangePqScheme}
                  onToggleSessionKey={() =>
                    setWallet((prev) => ({
                      ...prev,
                      sessionKey: { ...prev.sessionKey, active: !prev.sessionKey.active },
                    }))
                  }
                  onUpdateWeeklyCap={(cap) =>
                    setWallet((prev) => ({
                      ...prev,
                      sessionKey: { ...prev.sessionKey, weeklyCapStrk: cap },
                    }))
                  }
                  registryContractAddress={registryContractAddress}
                  onChangeRegistryContract={handleChangeRegistryContract}
                />
              </Suspense>
            </div>
          )}

          {section === 'trash' && (
            <div className="flex-1 min-w-0 h-full">
              <TrashView
                trashedNotes={trashedNotes}
                onRestoreNote={handleRestoreNote}
                onRestoreAll={handleRestoreAllTrash}
                onPermanentDelete={handlePermanentDeleteNote}
                onEmptyTrash={handleEmptyTrash}
              />
            </div>
          )}
        </main>
      </div>

      {/* Mobile Fixed Thumb-Zone Bottom Tab Bar (58px; 52+58=110px < 15% of 844px) */}
      <nav
        aria-label="Mobile navigation"
        className="lg:hidden fixed bottom-0 left-0 right-0 z-40 h-[58px] bg-[var(--surface-default)]/95 backdrop-blur-md border-t border-[var(--border-subtle)] grid grid-cols-5 items-center px-1"
      >
        <button
          type="button"
          onClick={() => {
            setSection('dashboard');
            setMobileShowEditor(false);
          }}
          className={`h-full min-h-[44px] flex flex-col items-center justify-center gap-0.5 text-[10px] font-medium cursor-pointer ${
            section === 'dashboard'
              ? 'text-[var(--accent)]'
              : 'text-[var(--content-tertiary)]'
          }`}
        >
          <LayoutDashboard className="w-[18px] h-[18px]" />
          Home
        </button>

        <button
          type="button"
          onClick={() => {
            setSection('workspace');
            setMobileShowEditor(false);
          }}
          className={`h-full min-h-[44px] flex flex-col items-center justify-center gap-0.5 text-[10px] font-medium cursor-pointer ${
            section === 'workspace'
              ? 'text-[var(--accent)]'
              : 'text-[var(--content-tertiary)]'
          }`}
        >
          <Layers className="w-[18px] h-[18px]" />
          Notes
        </button>

        <button
          type="button"
          onClick={() => setCaptureOpen(true)}
          aria-label="Quick capture"
          className="h-full min-h-[44px] flex flex-col items-center justify-center gap-0.5 text-[10px] font-medium text-[var(--accent)] cursor-pointer"
        >
          <span className="w-8 h-8 rounded-full bg-[var(--accent)] text-[var(--content-on-accent)] flex items-center justify-center">
            <Plus className="w-4 h-4 stroke-[2.5]" />
          </span>
        </button>

        <button
          type="button"
          onClick={() => setSection('inbox')}
          className={`relative h-full min-h-[44px] flex flex-col items-center justify-center gap-0.5 text-[10px] font-medium cursor-pointer ${
            section === 'inbox'
              ? 'text-[var(--accent)]'
              : 'text-[var(--content-tertiary)]'
          }`}
        >
          <Inbox className="w-[18px] h-[18px]" />
          <span>
            Inbox
            {aiConfig.enabled && sidebarStats.counts.pendingInbox > 0
              ? ` (${sidebarStats.counts.pendingInbox})`
              : ''}
          </span>
        </button>

        <button
          type="button"
          onClick={() => setSection('vault')}
          className={`h-full min-h-[44px] flex flex-col items-center justify-center gap-0.5 text-[10px] font-medium cursor-pointer ${
            section === 'vault'
              ? 'text-[var(--accent)]'
              : 'text-[var(--content-tertiary)]'
          }`}
        >
          <Shield className="w-[18px] h-[18px]" />
          Vault
        </button>
      </nav>

      {/* Modals */}
      <CaptureModal
        open={captureOpen}
        onClose={() => setCaptureOpen(false)}
        onSubmit={handleCreateNote}
        sessionKeyActive={wallet.sessionKey.active}
        aiEnabled={aiConfig.enabled}
        allNotes={activeNotes}
      />

      <CommandSearchModal
        open={commandOpen}
        onClose={() => setCommandOpen(false)}
        searchResult={(q) => searchEngine.search(q, 25)}
        onSelectNote={(noteId) => {
          setSelectedNoteId(noteId);
          setSection('workspace');
          setMobileShowEditor(true);
        }}
        notes={activeNotes}
        aiEnabled={aiConfig.enabled}
        onAskWorkspaceAi={handleAskWorkspaceAi}
        onOpenAiSetup={() => {
          const readiness = getAiReadiness({
            config: aiConfig,
            signedIn: Boolean(account),
            capabilities: aiCapabilities,
          });
          openAiSetup(readiness.reason ?? 'byok_key_missing', 'ask Workspace AI', {
            type: 'open_command_palette',
          });
        }}
      />

      {importExportOpen && (
        <Suspense fallback={null}>
          <ImportExportModal
            open={importExportOpen}
            notes={activeNotes}
            onClose={() => setImportExportOpen(false)}
            onImportDrafts={handleImportDrafts}
            onLoadDemoWorkspace={handleLoadDemoWorkspace}
            onShowToast={showToast}
          />
        </Suspense>
      )}

      {aiSetupPrompt && (
        <Suspense fallback={null}>
          <AiSetupDialog
            isOpen={Boolean(aiSetupPrompt)}
            reason={aiSetupPrompt?.reason ?? null}
            actionLabel={aiSetupPrompt?.actionLabel}
            config={aiConfig}
            signedIn={Boolean(account)}
            accountEmail={account?.email}
            authBusy={authBusy}
            capabilities={aiCapabilities}
            onSignIn={handleGoogleSignIn}
            onSaveAndContinue={(nextConfig) => {
              const sanitizedConfig = sanitizeAiConfig(nextConfig);
              setAiConfig(sanitizedConfig);
              setScanError(null);
              setAiSetupPrompt(null);
              const pending = pendingAiActionRef.current;
              pendingAiActionRef.current = null;
              showToast(
                isManagedProviderId(sanitizedConfig.provider)
                  ? 'Connected to Cosmaxis Managed AI'
                  : 'AI provider saved for this session',
                'ai'
              );
              if (pending) {
                dispatchPendingAiAction(pending, sanitizedConfig, {
                  analyzeNote: (note, quiet, instruction, configOverride) => {
                    const latestNote = notesRef.current.find((n) => n.id === note.id) ?? note;
                    void handleAnalyzeSingleNote(latestNote, quiet, instruction, configOverride);
                  },
                  refineProposal: (proposal, instruction, configOverride) => {
                    const latestProposal = proposals.find((p) => p.id === proposal.id) ?? proposal;
                    void handleRefineProposal(latestProposal, instruction, configOverride);
                  },
                  scanRaw: (configOverride) => {
                    void handleScanRawNotes(configOverride);
                  },
                  openCommandPalette: () => {
                    setCommandOpen(true);
                  },
                });
              }
            }}
            onDisableAi={() => {
              pendingAiActionRef.current = null;
              setAiSetupPrompt(null);
              setAiConfig((prev) => ({ ...prev, enabled: false }));
              showToast('AI disabled — running in 100% local offline mode');
            }}
            onOpenFullSettings={() => {
              pendingAiActionRef.current = null;
              setAiSetupPrompt(null);
              setAiSettingsTab('engine');
              setAiSettingsOpen(true);
            }}
            onClose={() => {
              pendingAiActionRef.current = null;
              setAiSetupPrompt(null);
            }}
          />
        </Suspense>
      )}

      {aiSettingsOpen && (
        <Suspense fallback={null}>
          <AiSettingsModal
            isOpen={aiSettingsOpen}
            initialTab={aiSettingsTab}
            config={aiConfig}
            signedIn={Boolean(account)}
            accountEmail={account?.email}
            capabilities={aiCapabilities}
            onSignIn={() => void handleGoogleSignIn()}
            onChangeConfig={(next) => {
              const sanitized = sanitizeAiConfig(next);
              setAiConfig(sanitized);
              if (!sanitized.enabled && aiConfig.enabled) {
                showToast('AI completely disabled — running in 100% local offline mode');
              } else if (sanitized.enabled && !aiConfig.enabled) {
                showToast('AI intelligence re-enabled');
              }
            }}
            onClose={() => setAiSettingsOpen(false)}
          />
        </Suspense>
      )}

      {accountModalOpen && (
        <Suspense fallback={null}>
          <AccountModal
            isOpen={accountModalOpen}
            onClose={() => setAccountModalOpen(false)}
            account={account}
            hasPendingSealedUploads={Boolean(account && notes.some((note) =>
              !note.security.locked && pendingSealedUploads.get(`${account.uid}:${note.id}`) === note.updatedAt
            ))}
            pqKeyFingerprint={keyPair?.publicKeyFingerprint || 'Initializing…'}
            pqKeyAvailable={Boolean(keyPair)}
            activeShares={activeShares}
            authBusy={authBusy}
            authError={authError}
            onGoogleSignIn={() => void handleGoogleSignIn()}
            onSignOut={() => void handleSignOut()}
            onSyncNow={() => void handleSyncAllToCloud()}
            onRevokeShare={(s) => void handleRevokeShare(s)}
            onTestUnlockShare={(shareId) => setUnlockShareId(shareId)}
            onExportKeyBackup={handleExportKeyBackup}
            onImportKeyBackup={handleImportKeyBackup}
          />
        </Suspense>
      )}

      {shareTargetNote && (
        <Suspense fallback={null}>
          <OtpShareModal
            note={shareTargetNote}
            account={account}
            onClose={() => setShareTargetNote(null)}
            onShareCreated={(record) => {
              setActiveShares((prev) => [
                record,
                ...prev.filter((s) => s.shareId !== record.shareId),
              ]);
              showToast('Encrypted 6-digit OTP share created');
            }}
            onOpenUnlockPreview={(shareId) => setUnlockShareId(shareId)}
          />
        </Suspense>
      )}

      {unlockShareId && (
        <Suspense fallback={null}>
          <OtpUnlockModal
            shareId={unlockShareId}
            onClose={() => {
              setUnlockShareId(null);
              try {
                const url = new URL(window.location.href);
                if (url.searchParams.has('share')) {
                  url.searchParams.delete('share');
                  window.history.replaceState({}, '', url.toString());
                }
              } catch {
                // ignore
              }
            }}
            onImportSharedNote={handleImportSharedNote}
          />
        </Suspense>
      )}

      {/* Rich Semantic Toast Feedback — colored icon badge + border, bottom-right */}
      {toast && (() => {
        const toneMeta = {
          security: {
            wrap: 'border-emerald-500/45 bg-[var(--surface-raised)]',
            badge: 'bg-emerald-500/15 text-emerald-500 dark:text-emerald-400',
            icon: <ShieldCheck className="w-4 h-4 shrink-0" />,
          },
          success: {
            wrap: 'border-emerald-500/40 bg-[var(--surface-raised)]',
            badge: 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400',
            icon: <CheckCircle2 className="w-4 h-4 shrink-0" />,
          },
          ai: {
            wrap: 'border-[#5b9df9]/45 bg-[var(--surface-raised)]',
            badge: 'bg-[#5b9df9]/15 text-[#1d5bbf] dark:text-[#8ebff6]',
            icon: <Sparkles className="w-4 h-4 shrink-0" />,
          },
          warning: {
            wrap: 'border-amber-500/45 bg-[var(--surface-raised)]',
            badge: 'bg-amber-500/15 text-amber-600 dark:text-amber-400',
            icon: <AlertTriangle className="w-4 h-4 shrink-0" />,
          },
          danger: {
            wrap: 'border-rose-500/45 bg-[var(--surface-raised)]',
            badge: 'bg-rose-500/15 text-rose-600 dark:text-rose-400',
            icon: toast.message.toLowerCase().includes('delet') ? (
              <Trash2 className="w-4 h-4 shrink-0" />
            ) : (
              <AlertCircle className="w-4 h-4 shrink-0" />
            ),
          },
          info: {
            wrap: 'border-[var(--accent)]/40 bg-[var(--surface-raised)]',
            badge: 'bg-[var(--accent-muted)] text-[var(--accent)]',
            icon: <Info className="w-4 h-4 shrink-0" />,
          },
        }[toast.tone];

        return (
          <div
            role="status"
            aria-live="polite"
            className={`fixed bottom-[70px] lg:bottom-5 right-4 lg:right-5 z-50 max-w-md pl-2.5 pr-3 py-2.5 rounded-xl border cosmaxis-edge shadow-2xl text-xs text-[var(--content-primary)] flex items-center gap-2.5 ${toneMeta.wrap}`}
          >
            <span
              className={`w-7 h-7 rounded-lg flex items-center justify-center shrink-0 ${toneMeta.badge}`}
              aria-hidden="true"
            >
              {toneMeta.icon}
            </span>
            <span className="flex-1 font-medium leading-snug">{toast.message}</span>
            {toast.actionLabel && toast.onAction && (
              <button
                type="button"
                onClick={() => {
                  const fn = toast.onAction;
                  setToast(null);
                  fn?.();
                }}
                className="h-7 px-2.5 rounded-lg bg-[var(--action-approve)] hover:bg-[var(--action-approve-hover)] text-[var(--action-approve-text)] text-[11px] font-semibold cursor-pointer shrink-0 whitespace-nowrap"
              >
                {toast.actionLabel}
              </button>
            )}
            <button
              type="button"
              onClick={() => setToast(null)}
              aria-label="Dismiss notification"
              className="w-6 h-6 rounded-md flex items-center justify-center text-[var(--content-tertiary)] hover:text-[var(--content-primary)] hover:bg-[var(--surface-overlay)] cursor-pointer shrink-0"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        );
      })()}

      {/* PWA Offline Indicator */}
      <OfflineIndicator />
    </div>
  );
}

export default function App() {
  return (
    <AppErrorBoundary>
      <LattisWorkspaceApp />
    </AppErrorBoundary>
  );
}
