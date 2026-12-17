import React, { useState, useEffect, useMemo, useCallback } from 'react';
import {
  Menu,
  Search,
  Plus,
  Inbox,
  Shield,
  Layers,
  X,
} from 'lucide-react';
import {
  ALL_CATEGORIES,
  AiAskResponse,
  AiReviewProposal,
  Note,
  NoteCategory,
  NoteFilterView,
  PqKeyPairMeta,
  ProposalFieldSelection,
  SortOrder,
  StarknetIntegrityBatch,
  StrkWalletState,
  UndoBatchSnapshot,
  WorkspaceSection,
} from './types';
import { LattisSearchEngine } from './core/lattisSearch';
import {
  buildStarknetMerkleBatch,
  generatePqWorkspaceKeyPair,
  sealNoteWithPqVault,
  verifyNoteAgainstStarknetBatch,
} from './core/pqVault';
import {
  createSeedNotes,
  createSeedProposals,
  createSeedStrkWallet,
} from './core/seedWorkspace';
import { analyzeNoteViaApi, askWorkspaceAiViaApi } from './services/aiClient';
import { Sidebar, CosmaxisMark } from './components/Sidebar';
import { NoteStream } from './components/NoteStream';
import { NoteEditor } from './components/NoteEditor';
import { AiReviewInbox } from './components/AiReviewInbox';
import { VaultStrkConsole } from './components/VaultStrkConsole';
import { CommandSearchModal } from './components/CommandSearchModal';
import { CaptureModal } from './components/CaptureModal';

const STORAGE_KEYS = {
  notes: 'cosmaxis-lattis-notes-v1',
  proposals: 'cosmaxis-lattis-proposals-v1',
  keypair: 'cosmaxis-lattis-pq-key-v1',
  batches: 'cosmaxis-lattis-starknet-batches-v1',
  wallet: 'cosmaxis-lattis-strk-wallet-v1',
  theme: 'cosmaxis-lattis-theme-v1',
} as const;

function loadJson<T>(key: string, fallback: () => T): T {
  try {
    const raw = localStorage.getItem(key);
    if (raw) return JSON.parse(raw) as T;
  } catch {
    // Fallback cleanly if storage is unavailable or corrupted
  }
  return fallback();
}

export default function App() {
  const [notes, setNotes] = useState<Note[]>(() =>
    loadJson(STORAGE_KEYS.notes, createSeedNotes)
  );
  const [proposals, setProposals] = useState<AiReviewProposal[]>(() =>
    loadJson(STORAGE_KEYS.proposals, () => createSeedProposals(createSeedNotes()))
  );
  const [wallet, setWallet] = useState<StrkWalletState>(() =>
    loadJson(STORAGE_KEYS.wallet, createSeedStrkWallet)
  );
  const [batches, setBatches] = useState<StarknetIntegrityBatch[]>(() =>
    loadJson(STORAGE_KEYS.batches, () => [])
  );
  const [keyPair, setKeyPair] = useState<PqKeyPairMeta | null>(() =>
    loadJson<PqKeyPairMeta | null>(STORAGE_KEYS.keypair, () => null)
  );
  const [isDark, setIsDark] = useState<boolean>(() => {
    try {
      const saved = localStorage.getItem(STORAGE_KEYS.theme);
      return saved ? saved === 'dark' : true; // Cosmaxis signature dark default
    } catch {
      return true;
    }
  });

  // Navigation & workspace state
  const [section, setSection] = useState<WorkspaceSection>('workspace');
  const [activeFilter, setActiveFilter] = useState<NoteFilterView>('all');
  const [activeTag, setActiveTag] = useState<string | null>(null);
  const [sortOrder, setSortOrder] = useState<SortOrder>('updated');
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedNoteId, setSelectedNoteId] = useState<string | null>(
    () => notes[0]?.id ?? null
  );
  const [selectedProposalId, setSelectedProposalId] = useState<string | null>(
    () => proposals.find((p) => p.status === 'pending')?.id ?? null
  );
  const [mobileShowEditor, setMobileShowEditor] = useState(false);
  const [mobileDrawerOpen, setMobileDrawerOpen] = useState(false);
  const [captureOpen, setCaptureOpen] = useState(false);
  const [commandOpen, setCommandOpen] = useState(false);

  // Async action states
  const [analyzingNoteIds, setAnalyzingNoteIds] = useState<Set<string>>(new Set());
  const [isBatchScanning, setIsBatchScanning] = useState(false);
  const [scanError, setScanError] = useState<string | null>(null);
  const [isSealingNoteId, setIsSealingNoteId] = useState<string | null>(null);
  const [isSealingAll, setIsSealingAll] = useState(false);
  const [isAnchoring, setIsAnchoring] = useState(false);
  const [lastUndoBatch, setLastUndoBatch] = useState<UndoBatchSnapshot | null>(null);
  const [toastMessage, setToastMessage] = useState<string | null>(null);

  const showToast = useCallback((msg: string) => {
    setToastMessage(msg);
  }, []);

  useEffect(() => {
    if (!toastMessage) return;
    const t = window.setTimeout(() => setToastMessage(null), 3200);
    return () => window.clearTimeout(t);
  }, [toastMessage]);

  // Sync theme to document root
  useEffect(() => {
    const root = document.documentElement;
    if (isDark) {
      root.classList.add('dark');
    } else {
      root.classList.remove('dark');
    }
    try {
      localStorage.setItem(STORAGE_KEYS.theme, isDark ? 'dark' : 'light');
    } catch {
      // Ignore storage quota issues
    }
  }, [isDark]);

  // Initialize ML-KEM-768 keypair on first run
  useEffect(() => {
    if (!keyPair) {
      generatePqWorkspaceKeyPair().then((kp) => setKeyPair(kp));
    }
  }, [keyPair]);

  // Persist workspace state locally
  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_KEYS.notes, JSON.stringify(notes));
    } catch {
      // ignore
    }
  }, [notes]);

  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_KEYS.proposals, JSON.stringify(proposals));
    } catch {
      // ignore
    }
  }, [proposals]);

  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_KEYS.wallet, JSON.stringify(wallet));
    } catch {
      // ignore
    }
  }, [wallet]);

  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_KEYS.batches, JSON.stringify(batches));
    } catch {
      // ignore
    }
  }, [batches]);

  useEffect(() => {
    if (!keyPair) return;
    try {
      localStorage.setItem(STORAGE_KEYS.keypair, JSON.stringify(keyPair));
    } catch {
      // ignore
    }
  }, [keyPair]);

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

      if (!isEditing && !commandOpen && !captureOpen && e.key.toLowerCase() === 'n') {
        e.preventDefault();
        setCaptureOpen(true);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [commandOpen, captureOpen]);

  // Build in-memory Lattis Search Engine over current notes
  const searchEngine = useMemo(() => new LattisSearchEngine(notes), [notes]);

  // Compute filtered & ranked notes for NoteStream
  const streamSearchResult = useMemo(() => {
    const res = searchEngine.search(searchQuery, 200);
    let filtered = res.hits;

    if (activeTag) {
      filtered = filtered.filter((h) => h.note.tags.includes(activeTag));
    } else if (activeFilter === 'pinned') {
      filtered = filtered.filter((h) => h.note.pinned);
    } else if (activeFilter === 'raw') {
      filtered = filtered.filter((h) => h.note.aiStatus === 'raw');
    } else if (activeFilter !== 'all') {
      filtered = filtered.filter((h) => h.note.category === activeFilter);
    }

    // Apply user sort order when no free-text query is ranking by BM25F score
    if (!searchQuery.trim()) {
      filtered = [...filtered].sort((a, b) => {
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

    for (const n of notes) {
      byCategory[n.category] = (byCategory[n.category] ?? 0) + 1;
      if (n.pinned) pinned++;
      if (n.aiStatus === 'raw') raw++;
      if (n.security.sealed) sealed++;
      for (const t of n.tags) {
        tagMap.set(t, (tagMap.get(t) ?? 0) + 1);
      }
    }

    const topTags = Array.from(tagMap.entries())
      .map(([tag, count]) => ({ tag, count }))
      .sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag));

    const pendingInbox = proposals.filter((p) => p.status === 'pending').length;

    return {
      counts: {
        all: notes.length,
        pinned,
        raw,
        pendingInbox,
        sealed,
        byCategory,
      },
      topTags,
    };
  }, [notes, proposals]);

  const selectedNote = useMemo(
    () => notes.find((n) => n.id === selectedNoteId) ?? null,
    [notes, selectedNoteId]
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

  const checkSessionCanSpend = useCallback(
    (estimatedCost = 0.004): string | null => {
      if (!wallet.sessionKey.active) {
        return 'STRK Session Key is paused. Re-enable it in PQ Vault & STRK to authorize AI compute.';
      }
      if (wallet.balanceStrk < estimatedCost) {
        return 'Insufficient STRK AI Compute balance. Deposit STRK in PQ Vault & STRK.';
      }
      if (wallet.sessionKey.spentThisWeekStrk + estimatedCost > wallet.sessionKey.weeklyCapStrk) {
        return 'STRK weekly Session Key cap reached. Increase your cap in PQ Vault & STRK.';
      }
      return null;
    },
    [wallet]
  );

  const handleAnalyzeSingleNote = useCallback(
    async (note: Note, quiet = false): Promise<boolean> => {
      const guardErr = checkSessionCanSpend(0.004);
      if (guardErr) {
        setScanError(guardErr);
        if (!quiet) showToast(guardErr);
        return false;
      }

      setAnalyzingNoteIds((prev) => new Set(prev).add(note.id));
      setScanError(null);

      try {
        const res = await analyzeNoteViaApi(note.title, note.content);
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
          showToast(`Proposal ready in AI Review Inbox (${res.strkCost.toFixed(4)} STRK)`);
        }
        return true;
      } catch (err: unknown) {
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
    [checkSessionCanSpend, debitStrkCompute, showToast]
  );

  const handleScanRawNotes = async () => {
    const rawList = notes.filter((n) => n.aiStatus === 'raw');
    if (rawList.length === 0) return;

    setIsBatchScanning(true);
    setScanError(null);
    let succeeded = 0;

    for (const rawNote of rawList) {
      const ok = await handleAnalyzeSingleNote(rawNote, true);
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

    if (sealImmediately && keyPair) {
      try {
        const security = await sealNoteWithPqVault(newNote, keyPair);
        newNote = { ...newNote, security };
      } catch {
        // Proceed unsealed if Web Crypto throws
      }
    }

    setNotes((prev) => [newNote, ...prev]);
    setSelectedNoteId(newNote.id);
    setSection('workspace');
    setActiveFilter('all');
    setActiveTag(null);
    setMobileShowEditor(true);

    if (queueForAi) {
      showToast('Saved locally — queuing AI Review proposal…');
      void handleAnalyzeSingleNote(newNote, false);
    } else {
      showToast(
        newNote.security.sealed
          ? 'Saved & sealed locally with ML-KEM-768'
          : 'Saved raw draft locally'
      );
    }
  };

  const handleUpdateNote = useCallback((id: string, patch: Partial<Note>) => {
    setNotes((prev) =>
      prev.map((n) =>
        n.id === id
          ? {
              ...n,
              ...patch,
              updatedAt: Date.now(),
            }
          : n
      )
    );
  }, []);

  const handleDeleteNote = useCallback(
    (id: string) => {
      setNotes((prev) => {
        const remaining = prev.filter((n) => n.id !== id);
        if (selectedNoteId === id) {
          setSelectedNoteId(remaining[0]?.id ?? null);
        }
        return remaining;
      });
      setProposals((prev) => prev.filter((p) => p.noteId !== id));
      setMobileShowEditor(false);
      showToast('Note deleted');
    },
    [selectedNoteId, showToast]
  );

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

      setNotes((prevNotes) =>
        prevNotes.map((n) => {
          const prop = byNoteId.get(n.id);
          if (!prop) return n;

          previousNotes[n.id] = {
            title: n.title,
            content: n.content,
            summary: n.summary,
            category: n.category,
            tags: [...n.tags],
            aiStatus: n.aiStatus,
          };

          const { grammarAndFormat, organization, summary } = prop.selectedFields;
          return {
            ...n,
            title: grammarAndFormat ? prop.proposedTitle : n.title,
            content: grammarAndFormat ? prop.proposedContent : n.content,
            category: organization ? prop.proposedCategory : n.category,
            tags: organization ? prop.proposedTags : n.tags,
            summary: summary ? prop.proposedSummary : n.summary,
            aiStatus: 'organized',
            updatedAt: Date.now(),
          };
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
    [showToast]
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

    setNotes((prev) =>
      prev.map((n) => {
        const snap = previousNotes[n.id];
        if (!snap) return n;
        return {
          ...n,
          ...snap,
          updatedAt: Date.now(),
        };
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
    if (!keyPair) return;
    setIsSealingNoteId(note.id);
    try {
      const security = await sealNoteWithPqVault(note, keyPair);
      setNotes((prev) =>
        prev.map((n) => (n.id === note.id ? { ...n, security } : n))
      );
      showToast('Note sealed locally with ML-KEM-768 + AES-256-GCM');
    } finally {
      setIsSealingNoteId(null);
    }
  };

  const handleSealAllNotes = async () => {
    if (!keyPair || notes.length === 0) return;
    setIsSealingAll(true);
    try {
      const updated = await Promise.all(
        notes.map(async (n) => ({
          ...n,
          security: await sealNoteWithPqVault(n, keyPair),
        }))
      );
      setNotes(updated);
      showToast(`Sealed all ${updated.length} notes with ML-KEM-768 + AES-256-GCM`);
    } finally {
      setIsSealingAll(false);
    }
  };

  const handleRotateKeyPair = async () => {
    const freshKey = await generatePqWorkspaceKeyPair();
    setKeyPair(freshKey);
    const rewrapped = await Promise.all(
      notes.map(async (n) =>
        n.security.sealed
          ? { ...n, security: await sealNoteWithPqVault(n, freshKey) }
          : n
      )
    );
    setNotes(rewrapped);
    showToast(`Rotated ML-KEM-768 keypair to ${freshKey.keyId}`);
  };

  const handleAnchorStarknetBatch = async () => {
    setIsAnchoring(true);
    try {
      const sponsored = wallet.stakedStrk >= 100;
      const batch = await buildStarknetMerkleBatch(notes, sponsored);
      setBatches((prev) => [batch, ...prev]);
      setNotes((prev) =>
        prev.map((n) =>
          batch.proofs[n.id]
            ? { ...n, security: { ...n.security, merkleBatchId: batch.batchId } }
            : n
        )
      );
      debitStrkCompute(
        'merkle_anchor',
        batch.strkFee,
        `Starknet Merkle Anchor (${batch.leafCount} sealed notes)`,
        sponsored
      );
      showToast(
        `Anchored ${batch.leafCount} notes to Starknet root ${batch.merkleRoot.slice(0, 12)}…`
      );
    } catch (err: unknown) {
      showToast(err instanceof Error ? err.message : 'Unable to anchor Merkle batch.');
    } finally {
      setIsAnchoring(false);
    }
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

  const handleAskWorkspaceAi = async (question: string): Promise<AiAskResponse> => {
    const guardErr = checkSessionCanSpend(0.004);
    if (guardErr) throw new Error(guardErr);
    const res = await askWorkspaceAiViaApi(question, notes);
    debitStrkCompute(
      'ai_ask',
      res.strkCost,
      `Workspace AI Query (${res.tokensUsed} tok)`
    );
    return res;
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

  return (
    <div className="h-[100dvh] w-full flex flex-col bg-[var(--surface-base)] text-[var(--content-primary)] overflow-hidden">
      {/* Compact Mobile Top Bar (52px — strictly within 15% mobile sticky cap with bottom tabs) */}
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
          <CosmaxisMark className="w-5 h-5 shrink-0" />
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
          counts={sidebarStats.counts}
          topTags={sidebarStats.topTags}
          wallet={wallet}
          isDark={isDark}
          onToggleTheme={() => setIsDark((d) => !d)}
          onOpenCapture={() => setCaptureOpen(true)}
          onOpenCommandSearch={() => setCommandOpen(true)}
          mobileOpen={mobileDrawerOpen}
          onCloseMobile={() => setMobileDrawerOpen(false)}
        />

        {/* Workspace Main Content Area */}
        <main className="flex-1 min-w-0 min-h-0 flex overflow-hidden pb-[58px] lg:pb-0">
          {section === 'workspace' && (
            <>
              {/* Center Note Stream (hidden on mobile only when viewing a selected note) */}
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
                  onOpenCommandSearch={() => setCommandOpen(true)}
                  onOpenCapture={() => setCaptureOpen(true)}
                  activeTag={activeTag}
                  onClearTag={() => setActiveTag(null)}
                />
              </div>

              {/* Right Focus Editor */}
              <div
                className={`${
                  mobileShowEditor ? 'flex' : 'hidden md:flex'
                } flex-1 min-w-0 h-full flex-col`}
              >
                <NoteEditor
                  note={selectedNote}
                  hasPendingProposal={selectedNoteHasPending}
                  isAnalyzing={selectedNote ? analyzingNoteIds.has(selectedNote.id) : false}
                  isSealing={selectedNote ? isSealingNoteId === selectedNote.id : false}
                  onUpdateNote={handleUpdateNote}
                  onDeleteNote={handleDeleteNote}
                  onAnalyzeNote={(n) => void handleAnalyzeSingleNote(n, false)}
                  onOpenInboxForNote={(noteId) => {
                    const match = proposals.find(
                      (p) => p.noteId === noteId && p.status === 'pending'
                    );
                    if (match) setSelectedProposalId(match.id);
                    setSection('inbox');
                  }}
                  onSealNote={(n) => void handleSealSingleNote(n)}
                  onBackMobile={() => setMobileShowEditor(false)}
                  onOpenCapture={() => setCaptureOpen(true)}
                />
              </div>
            </>
          )}

          {section === 'inbox' && (
            <div className="flex-1 min-w-0 h-full">
              <AiReviewInbox
                proposals={proposals}
                notes={notes}
                rawNotesCount={sidebarStats.counts.raw}
                selectedProposalId={selectedProposalId}
                onSelectProposal={setSelectedProposalId}
                onToggleField={handleToggleProposalField}
                onApproveProposal={handleApproveProposal}
                onRejectProposal={handleRejectProposal}
                onApproveAllPending={handleApproveAllPending}
                onScanRawNotes={() => void handleScanRawNotes()}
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
              <VaultStrkConsole
                notes={notes}
                keyPair={keyPair}
                batches={batches}
                wallet={wallet}
                isSealingAll={isSealingAll}
                isAnchoring={isAnchoring}
                onSealAllNotes={() => void handleSealAllNotes()}
                onRotateKeyPair={() => void handleRotateKeyPair()}
                onAnchorStarknetBatch={() => void handleAnchorStarknetBatch()}
                onVerifyNoteProof={handleVerifyNoteProof}
                onTopUpStrk={handleTopUpStrk}
                onStakeStrk={handleStakeStrk}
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
          onClick={() => setCommandOpen(true)}
          className="h-full min-h-[44px] flex flex-col items-center justify-center gap-0.5 text-[10px] font-medium text-[var(--content-tertiary)] cursor-pointer"
        >
          <Search className="w-[18px] h-[18px]" />
          Search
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
            {sidebarStats.counts.pendingInbox > 0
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
        onSubmit={(payload) => void handleCreateNote(payload)}
        sessionKeyActive={wallet.sessionKey.active}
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
        notes={notes}
        onAskWorkspaceAi={handleAskWorkspaceAi}
      />

      {/* Quiet Toast Feedback */}
      {toastMessage && (
        <div
          role="status"
          aria-live="polite"
          className="fixed bottom-[68px] lg:bottom-auto lg:top-4 right-4 z-50 max-w-sm px-4 py-2.5 rounded-xl bg-[var(--surface-raised)] border border-[var(--border-default)] cosmaxis-edge shadow-xl text-xs text-[var(--content-primary)] flex items-center gap-3"
        >
          <span className="flex-1">{toastMessage}</span>
          <button
            type="button"
            onClick={() => setToastMessage(null)}
            aria-label="Dismiss notification"
            className="text-[var(--content-tertiary)] hover:text-[var(--content-primary)] cursor-pointer"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}
    </div>
  );
}
