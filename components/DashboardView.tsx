import React, { useMemo, useState } from 'react';
import {
  ArrowRight,
  ArrowUpRight,
  Check,
  CheckCheck,
  CheckCircle2,
  Circle,
  Clock,
  GripVertical,
  Inbox,
  Layers,
  Loader2,
  Pin,
  Plus,
  Search,
  Share2,
  Shield,
  ShieldCheck,
  Sparkles,
  Wand2,
} from 'lucide-react';
import {
  AiEngineConfig,
  AiReviewProposal,
  Note,
  NoteCategory,
  StarknetIntegrityBatch,
  StrkWalletState,
  UserAccountState,
} from '../types';
import {
  buildWorkspaceMemoryDigest,
  extractOpenChecklistsFromNotes,
  formatRelativeMemoryTime,
  MemoryFilterGroup,
  MemoryTimelineEvent,
} from '../core/memoryTimeline';
import {
  CATEGORY_STYLE_META,
  CategoryIcon,
  GoogleLogo,
  ProviderLogo,
  StarknetLogo,
} from './BrandIcons';

interface DashboardViewProps {
  notes: Note[];
  proposals: AiReviewProposal[];
  batches: StarknetIntegrityBatch[];
  wallet: StrkWalletState;
  aiConfig: AiEngineConfig;
  account: UserAccountState;
  analyzingNoteId: string | null;
  onOpenCommandSearch: () => void;
  onOpenCapture: () => void;
  onOpenNote: (noteId: string) => void;
  onSelectCategory: (category: NoteCategory) => void;
  onOpenInbox: (proposalId?: string) => void;
  onOpenVault: () => void;
  onOpenAiSettings: (tab?: 'engine' | 'cli') => void;
  onOpenAccountModal: () => void;
  onOpenShareNote: (note: Note) => void;
  onApproveAllProposals: () => void;
  onSuggestNote: (note: Note, instruction?: string) => void;
  onSuggestAllUncategorized: () => void;
  onQuickCategorizeNote: (noteId: string, category: NoteCategory) => void;
  onToggleChecklistDone: (noteId: string, lineIndex: number) => void;
  onSealAllNotes: () => void;
}

const TARGET_CATEGORIES: NoteCategory[] = [
  NoteCategory.ARCHITECTURE,
  NoteCategory.TASKS,
  NoteCategory.IDEAS,
  NoteCategory.CODE,
  NoteCategory.MEETINGS,
  NoteCategory.REFERENCE,
];

const TIMELINE_TABS: Array<{ id: MemoryFilterGroup; label: string }> = [
  { id: 'all', label: 'All Activity' },
  { id: 'notes', label: 'Notes' },
  { id: 'ai', label: 'AI Reviews' },
  { id: 'tasks', label: 'Tasks' },
  { id: 'vault', label: 'PQ & STRK' },
];

function formatProviderShort(config: AiEngineConfig): string {
  if (!config.enabled) return 'AI Disabled';
  switch (config.provider) {
    case 'cosmaxis_omniroute':
      return `OmniRoute · ${config.model || 'pro'}`;
    case 'cosmaxis_gemini':
      return 'Managed Gemini';
    case 'openai':
      return `OpenAI · ${config.model}`;
    case 'anthropic':
      return `Claude · ${config.model}`;
    case 'openrouter':
      return 'OpenRouter BYOK';
    case 'custom_byop':
      return `Custom BYOP · ${config.model || 'pro'}`;
  }
}

function getGreeting(): string {
  const hr = new Date().getHours();
  if (hr < 12) return 'Good morning';
  if (hr < 18) return 'Good afternoon';
  return 'Good evening';
}

export const DashboardView: React.FC<DashboardViewProps> = ({
  notes,
  proposals,
  batches,
  wallet,
  aiConfig,
  account,
  analyzingNoteId,
  onOpenCommandSearch,
  onOpenCapture,
  onOpenNote,
  onSelectCategory,
  onOpenInbox,
  onOpenVault,
  onOpenAiSettings,
  onOpenAccountModal,
  onOpenShareNote,
  onApproveAllProposals,
  onSuggestNote,
  onSuggestAllUncategorized,
  onQuickCategorizeNote,
  onToggleChecklistDone,
  onSealAllNotes,
}) => {
  const [timelineFilter, setTimelineFilter] = useState<MemoryFilterGroup>('all');
  const [timelineQuery, setTimelineQuery] = useState('');
  const [dragOverCategory, setDragOverCategory] = useState<NoteCategory | null>(null);
  const [customInstruction, setCustomInstruction] = useState<Record<string, string>>({});
  const [expandedTimeline, setExpandedTimeline] = useState(false);

  const memoryDigest = useMemo(
    () =>
      buildWorkspaceMemoryDigest({
        notes,
        proposals,
        batches,
        ledger: wallet.ledger,
      }),
    [notes, proposals, batches, wallet.ledger]
  );

  const pendingProposals = useMemo(
    () => proposals.filter((p) => p.status === 'pending'),
    [proposals]
  );

  const uncategorizedNotes = useMemo(
    () =>
      notes
        .filter((n) => n.aiStatus === 'raw' || n.category === NoteCategory.UNCATEGORIZED)
        .sort((a, b) => b.updatedAt - a.updatedAt),
    [notes]
  );

  const openChecklists = useMemo(() => extractOpenChecklistsFromNotes(notes), [notes]);

  const pinnedNotes = useMemo(
    () => notes.filter((n) => n.pinned).sort((a, b) => b.updatedAt - a.updatedAt),
    [notes]
  );

  const categoryCounts = useMemo(() => {
    const map: Record<NoteCategory, number> = {
      [NoteCategory.ARCHITECTURE]: 0,
      [NoteCategory.TASKS]: 0,
      [NoteCategory.IDEAS]: 0,
      [NoteCategory.CODE]: 0,
      [NoteCategory.MEETINGS]: 0,
      [NoteCategory.REFERENCE]: 0,
      [NoteCategory.UNCATEGORIZED]: 0,
    };
    notes.forEach((n) => {
      map[n.category] = (map[n.category] || 0) + 1;
    });
    return map;
  }, [notes]);

  // Filter timeline groups cleanly
  const filteredGroups = useMemo(() => {
    const q = timelineQuery.trim().toLowerCase();
    const limit = expandedTimeline ? 36 : 12;
    let count = 0;

    return memoryDigest.groups
      .map((group) => {
        const matched = group.events.filter((ev) => {
          if (timelineFilter !== 'all' && ev.filterGroup !== timelineFilter) return false;
          if (!q) return true;
          return (
            ev.title.toLowerCase().includes(q) ||
            ev.subtitle.toLowerCase().includes(q) ||
            ev.actionLabel.toLowerCase().includes(q) ||
            ev.metaText.toLowerCase().includes(q)
          );
        });
        const sliced: MemoryTimelineEvent[] = [];
        for (const item of matched) {
          if (count >= limit) break;
          sliced.push(item);
          count += 1;
        }
        return { ...group, events: sliced };
      })
      .filter((g) => g.events.length > 0);
  }, [memoryDigest.groups, timelineFilter, timelineQuery, expandedTimeline]);

  const totalMatchingEvents = useMemo(() => {
    const q = timelineQuery.trim().toLowerCase();
    return memoryDigest.allEvents.filter((ev) => {
      if (timelineFilter !== 'all' && ev.filterGroup !== timelineFilter) return false;
      if (!q) return true;
      return (
        ev.title.toLowerCase().includes(q) ||
        ev.subtitle.toLowerCase().includes(q) ||
        ev.actionLabel.toLowerCase().includes(q) ||
        ev.metaText.toLowerCase().includes(q)
      );
    }).length;
  }, [memoryDigest.allEvents, timelineFilter, timelineQuery]);

  const maxPulseCount = useMemo(
    () => Math.max(1, ...memoryDigest.pulse7Days.map((p) => p.count)),
    [memoryDigest.pulse7Days]
  );

  const handleTimelineEventClick = (ev: MemoryTimelineEvent) => {
    if (ev.targetSection === 'inbox') {
      onOpenInbox(ev.proposalId);
      return;
    }
    if (ev.targetSection === 'vault') {
      onOpenVault();
      return;
    }
    if (ev.noteId) {
      onOpenNote(ev.noteId);
    }
  };

  const handleDragStartNote = (e: React.DragEvent, noteId: string) => {
    e.dataTransfer.setData('text/lattis-note-id', noteId);
    e.dataTransfer.effectAllowed = 'move';
  };

  const handleDropOnCategory = (e: React.DragEvent, category: NoteCategory) => {
    e.preventDefault();
    setDragOverCategory(null);
    const noteId = e.dataTransfer.getData('text/lattis-note-id');
    if (noteId) {
      onQuickCategorizeNote(noteId, category);
    }
  };

  const resume = memoryDigest.resumeAnchor;
  const unsealedCount = Math.max(0, memoryDigest.stats.totalNotes - memoryDigest.stats.sealedNotes);

  return (
    <div className="flex-1 h-full overflow-y-auto bg-[var(--surface-base)]">
      <div className="max-w-[1360px] mx-auto px-5 md:px-8 py-6 md:py-7 space-y-6">
        {/* Top Command Header */}
        <header className="flex flex-col lg:flex-row lg:items-end justify-between gap-4 pb-5 border-b border-[var(--border-subtle)]">
          <div className="space-y-1.5 min-w-0">
            <div className="flex items-center gap-2 text-[11px] font-mono uppercase tracking-[0.08em] text-[var(--content-tertiary)]">
              <span>Memory &amp; Command Deck</span>
              <span aria-hidden="true">·</span>
              <span className="text-[var(--accent)]">
                {new Date().toLocaleDateString(undefined, {
                  weekday: 'short',
                  month: 'short',
                  day: 'numeric',
                })}
              </span>
            </div>
            <h1 className="font-display text-2xl md:text-[28px] font-semibold tracking-tight text-[var(--content-primary)] leading-tight">
              {getGreeting()}
              {account?.displayName ? `, ${account.displayName.split(' ')[0]}` : ''}
            </h1>
            <p className="text-xs md:text-[13px] text-[var(--content-secondary)] font-mono tabular-nums">
              {memoryDigest.recapLine}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={onOpenCommandSearch}
              className="h-9 px-3 rounded-lg bg-[var(--surface-default)] hover:bg-[var(--surface-raised)] border border-[var(--border-default)] text-xs text-[var(--content-secondary)] hover:text-[var(--content-primary)] inline-flex items-center gap-2 transition-colors cursor-pointer whitespace-nowrap"
            >
              <Search className="w-3.5 h-3.5 text-[var(--accent)]" />
              <span>Search</span>
              <kbd className="font-mono text-[10px] text-[var(--content-tertiary)] px-1 py-0.5 rounded bg-[var(--surface-base)] border border-[var(--border-subtle)]">
                ⌘K
              </kbd>
            </button>

            <button
              type="button"
              onClick={() => onOpenAiSettings('engine')}
              className="h-9 px-3 rounded-lg bg-[var(--surface-default)] hover:bg-[var(--surface-raised)] border border-[var(--border-default)] text-xs text-[var(--content-primary)] inline-flex items-center gap-2 transition-colors cursor-pointer whitespace-nowrap"
              title="Configure AI Provider, OmniRoute, or BYOP"
            >
              <ProviderLogo provider={aiConfig.provider} size={14} />
              <span className="font-medium max-w-[155px] truncate">
                {formatProviderShort(aiConfig)}
              </span>
            </button>

            <button
              type="button"
              onClick={onOpenAccountModal}
              className="h-9 px-3 rounded-lg bg-[var(--surface-default)] hover:bg-[var(--surface-raised)] border border-[var(--border-default)] text-xs text-[var(--content-primary)] inline-flex items-center gap-2 transition-colors cursor-pointer whitespace-nowrap"
            >
              {account?.photoURL ? (
                <img
                  src={account.photoURL}
                  alt={account.displayName}
                  className="w-4 h-4 rounded-full object-cover"
                />
              ) : (
                <GoogleLogo size={14} />
              )}
              <span className="font-medium max-w-[110px] truncate">
                {account ? account.displayName.split(' ')[0] : 'Sign in'}
              </span>
            </button>

            <button
              type="button"
              onClick={onOpenCapture}
              className="h-9 px-4 rounded-lg bg-[var(--accent)] hover:bg-[var(--accent-hover)] text-[var(--content-on-accent)] text-xs font-semibold inline-flex items-center gap-1.5 transition-colors cursor-pointer whitespace-nowrap"
            >
              <Plus className="w-4 h-4 stroke-[2.25]" />
              <span>Quick Dump</span>
            </button>
          </div>
        </header>

        {/* Hero Memory Stage: Continue Where You Left Off + 7-Day Memory Pulse */}
        <section
          aria-label="Continue where you left off"
          className="grid grid-cols-1 lg:grid-cols-12 gap-5"
        >
          {/* Left 7 Cols: Focal Resume Memory Card */}
          <div className="lg:col-span-7 rounded-2xl bg-[var(--surface-default)] border border-[var(--border-default)] cosmaxis-edge flex flex-col justify-between overflow-hidden">
            {resume ? (
              <>
                <div className="p-5 md:p-6 space-y-4">
                  <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] font-mono tabular-nums text-[var(--content-tertiary)]">
                    <div className="inline-flex items-center gap-2">
                      <Clock className="w-3.5 h-3.5 text-[var(--accent)]" />
                      <span className="uppercase tracking-[0.06em] text-[var(--accent)] font-semibold">
                        Where You Left Off
                      </span>
                      <span aria-hidden="true">·</span>
                      <span>{resume.relativeTime}</span>
                    </div>
                    <div className="inline-flex items-center gap-2">
                      <CategoryIcon category={resume.note.category} size={12} />
                      <span className={CATEGORY_STYLE_META[resume.note.category].colorClass}>
                        {resume.note.category}
                      </span>
                      {resume.note.security.sealed && (
                        <>
                          <span aria-hidden="true">·</span>
                          <span className="text-[var(--status-success)] inline-flex items-center gap-1">
                            <ShieldCheck className="w-3 h-3" />
                            ML-KEM-768
                          </span>
                        </>
                      )}
                    </div>
                  </div>

                  <div className="space-y-2">
                    <h2 className="font-display text-xl md:text-[22px] font-semibold tracking-tight text-[var(--content-primary)] leading-snug">
                      {resume.note.title || 'Untitled draft'}
                    </h2>
                    <p className="text-sm text-[var(--content-secondary)] leading-relaxed line-clamp-2">
                      {resume.snippet}
                    </p>
                  </div>

                  <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
                    <div className="flex flex-wrap items-center gap-2.5 text-xs font-mono tabular-nums text-[var(--content-tertiary)]">
                      <span>{resume.wordCount} words</span>
                      {(resume.openTaskCount > 0 || resume.doneTaskCount > 0) && (
                        <>
                          <span aria-hidden="true">·</span>
                          <span>
                            {resume.doneTaskCount}/{resume.openTaskCount + resume.doneTaskCount}{' '}
                            tasks done
                          </span>
                        </>
                      )}
                      {resume.note.tags.length > 0 && (
                        <>
                          <span aria-hidden="true">·</span>
                          <span className="truncate max-w-[200px]">
                            {resume.note.tags
                              .slice(0, 3)
                              .map((t) => `#${t}`)
                              .join(' ')}
                          </span>
                        </>
                      )}
                    </div>

                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        onClick={() => onOpenShareNote(resume.note)}
                        className="h-8 px-3 rounded-lg bg-[var(--surface-raised)] hover:bg-[var(--surface-overlay)] border border-[var(--border-subtle)] text-xs font-medium text-[var(--content-secondary)] hover:text-[var(--content-primary)] inline-flex items-center gap-1.5 transition-colors cursor-pointer whitespace-nowrap"
                      >
                        <Share2 className="w-3.5 h-3.5" />
                        <span>Share OTP</span>
                      </button>

                      {resume.hasPendingProposal && aiConfig.enabled && (
                        <button
                          type="button"
                          onClick={() => onOpenInbox()}
                          className="h-8 px-3 rounded-lg bg-[var(--surface-raised)] hover:bg-[var(--surface-overlay)] border border-[var(--accent)]/40 text-xs font-medium text-[var(--accent)] inline-flex items-center gap-1.5 transition-colors cursor-pointer whitespace-nowrap"
                        >
                          <Sparkles className="w-3.5 h-3.5" />
                          <span>Review Diff</span>
                        </button>
                      )}

                      <button
                        type="button"
                        onClick={() => onOpenNote(resume.note.id)}
                        className="h-8 px-3.5 rounded-lg bg-[var(--accent)] hover:bg-[var(--accent-hover)] text-[var(--content-on-accent)] text-xs font-semibold inline-flex items-center gap-1.5 transition-colors cursor-pointer whitespace-nowrap"
                      >
                        <span>Resume Note</span>
                        <ArrowRight className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>
                </div>

                {/* Secondary Quick-Jump Recent Strip */}
                {memoryDigest.secondaryRecentNotes.length > 0 && (
                  <div className="px-5 md:px-6 py-3 border-t border-[var(--border-subtle)] bg-[var(--surface-base)]/50 flex flex-col sm:flex-row sm:items-center gap-2 sm:gap-4">
                    <span className="text-[11px] font-mono uppercase tracking-[0.06em] text-[var(--content-tertiary)] shrink-0">
                      Also recent
                    </span>
                    <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 min-w-0">
                      {memoryDigest.secondaryRecentNotes.map((n) => (
                        <button
                          key={n.id}
                          type="button"
                          onClick={() => onOpenNote(n.id)}
                          className="inline-flex items-center gap-1.5 text-xs text-[var(--content-secondary)] hover:text-[var(--accent)] transition-colors cursor-pointer max-w-[210px]"
                        >
                          <CategoryIcon category={n.category} size={12} />
                          <span className="truncate font-medium">{n.title || 'Untitled'}</span>
                          <span className="text-[10.5px] font-mono tabular-nums text-[var(--content-tertiary)] shrink-0">
                            {formatRelativeMemoryTime(n.updatedAt)}
                          </span>
                        </button>
                      ))}
                    </div>
                  </div>
                )}
              </>
            ) : (
              <div className="p-6 flex flex-col items-start justify-center space-y-3">
                <h2 className="font-display text-lg font-semibold text-[var(--content-primary)]">
                  Start your first memory anchor
                </h2>
                <p className="text-xs text-[var(--content-secondary)]">
                  Capture a raw thought, meeting recap, or architecture snippet — Lattis will index it locally and build your activity timeline automatically.
                </p>
                <button
                  type="button"
                  onClick={onOpenCapture}
                  className="h-9 px-4 rounded-lg bg-[var(--accent)] text-[var(--content-on-accent)] text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer"
                >
                  <Plus className="w-4 h-4" />
                  Create First Note
                </button>
              </div>
            )}
          </div>

          {/* Right 5 Cols: Real 7-Day Memory Pulse + Clickable Counters */}
          <div className="lg:col-span-5 rounded-2xl bg-[var(--surface-default)] border border-[var(--border-default)] flex flex-col justify-between overflow-hidden">
            {/* 4 Clean Tabular Metric Cells */}
            <div className="grid grid-cols-2 divide-x divide-y divide-[var(--border-subtle)] border-b border-[var(--border-subtle)]">
              <button
                type="button"
                onClick={() => onSelectCategory(NoteCategory.ARCHITECTURE)}
                className="p-4 text-left hover:bg-[var(--surface-raised)]/60 transition-colors cursor-pointer"
              >
                <div className="text-[11px] text-[var(--content-tertiary)] flex items-center justify-between">
                  <span>Indexed Notes</span>
                  <Layers className="w-3.5 h-3.5 text-[var(--content-tertiary)]" />
                </div>
                <div className="mt-1.5 font-display text-2xl font-semibold tabular-nums text-[var(--content-primary)]">
                  {memoryDigest.stats.totalNotes}
                </div>
                <div className="mt-0.5 text-[11px] font-mono tabular-nums text-[var(--content-tertiary)]">
                  {memoryDigest.stats.touchedLast7d} active this week
                </div>
              </button>

              <button
                type="button"
                onClick={() => onOpenInbox()}
                className="p-4 text-left hover:bg-[var(--surface-raised)]/60 transition-colors cursor-pointer"
              >
                <div className="text-[11px] text-[var(--content-tertiary)] flex items-center justify-between">
                  <span>AI Review Queue</span>
                  <Inbox className="w-3.5 h-3.5 text-[var(--accent)]" />
                </div>
                <div className="mt-1.5 font-display text-2xl font-semibold tabular-nums text-[var(--content-primary)]">
                  {memoryDigest.stats.pendingProposals}
                </div>
                <div className="mt-0.5 text-[11px] font-mono tabular-nums text-[var(--content-tertiary)]">
                  {memoryDigest.stats.uncategorizedCount} raw drafts
                </div>
              </button>

              <button
                type="button"
                onClick={() => setTimelineFilter('tasks')}
                className="p-4 text-left hover:bg-[var(--surface-raised)]/60 transition-colors cursor-pointer"
              >
                <div className="text-[11px] text-[var(--content-tertiary)] flex items-center justify-between">
                  <span>Open Checklists</span>
                  <CheckCircle2 className="w-3.5 h-3.5 text-[var(--status-success)]" />
                </div>
                <div className="mt-1.5 font-display text-2xl font-semibold tabular-nums text-[var(--content-primary)]">
                  {memoryDigest.stats.openTasks}
                </div>
                <div className="mt-0.5 text-[11px] font-mono tabular-nums text-[var(--content-tertiary)]">
                  {memoryDigest.stats.completedTasks} completed
                </div>
              </button>

              <button
                type="button"
                onClick={onOpenVault}
                className="p-4 text-left hover:bg-[var(--surface-raised)]/60 transition-colors cursor-pointer"
              >
                <div className="text-[11px] text-[var(--content-tertiary)] flex items-center justify-between">
                  <span>PQ Vault &amp; STRK</span>
                  <Shield className="w-3.5 h-3.5 text-[var(--status-success)]" />
                </div>
                <div className="mt-1.5 font-display text-2xl font-semibold tabular-nums text-[var(--content-primary)]">
                  {memoryDigest.stats.sealedNotes}/{memoryDigest.stats.totalNotes}
                </div>
                <div className="mt-0.5 text-[11px] font-mono tabular-nums text-[var(--content-tertiary)]">
                  {memoryDigest.stats.anchoredBatches} Sepolia{' '}
                  {memoryDigest.stats.anchoredBatches === 1 ? 'anchor' : 'anchors'}
                </div>
              </button>
            </div>

            {/* Real 7-Day Memory Rhythm Sparkline */}
            <div className="px-4 py-3.5 flex items-end justify-between gap-4">
              <div className="space-y-1 shrink-0">
                <div className="text-[11px] font-medium text-[var(--content-primary)]">
                  7-Day Activity Rhythm
                </div>
                <div className="text-[11px] font-mono tabular-nums text-[var(--content-tertiary)]">
                  {memoryDigest.pulse7Days.reduce((sum, p) => sum + p.count, 0)} logged events
                </div>
              </div>

              <div
                className="flex items-end gap-2 h-11 flex-1 justify-end"
                aria-label="7-day workspace activity bars"
              >
                {memoryDigest.pulse7Days.map((day) => {
                  const pct = day.count > 0 ? Math.max(22, Math.round((day.count / maxPulseCount) * 100)) : 8;
                  return (
                    <div
                      key={day.dateKey}
                      className="flex flex-col items-center gap-1 min-w-[22px]"
                      title={`${day.shortDay} (${day.dateKey}): ${day.count} events`}
                    >
                      <div className="w-3.5 h-7 flex items-end justify-center">
                        <div
                          style={{ height: `${pct}%` }}
                          className={`w-full rounded-[3px] transition-all ${
                            day.isToday
                              ? 'bg-[var(--accent)]'
                              : day.count > 0
                                ? 'bg-[var(--content-tertiary)]/55'
                                : 'bg-[var(--border-subtle)]'
                          }`}
                        />
                      </div>
                      <span
                        className={`text-[9.5px] font-mono tabular-nums ${
                          day.isToday
                            ? 'text-[var(--accent)] font-semibold'
                            : 'text-[var(--content-tertiary)]'
                        }`}
                      >
                        {day.shortDay.slice(0, 2)}
                      </span>
                    </div>
                  );
                })}
              </div>
            </div>
          </div>
        </section>

        {/* Main 2-Column Workspace: Memory & Activity Timeline (Left 7) + Action-First Triage (Right 5) */}
        <section className="grid grid-cols-1 xl:grid-cols-12 gap-6 items-start">
          {/* LEFT 7 COLS: Chronological Memory & Activity Timeline */}
          <div className="xl:col-span-7 rounded-2xl bg-[var(--surface-default)] border border-[var(--border-subtle)] overflow-hidden">
            {/* Timeline Header & Filter Controls */}
            <div className="px-5 py-4 border-b border-[var(--border-subtle)] flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div>
                <h2 className="font-display text-[15px] font-semibold text-[var(--content-primary)]">
                  Memory &amp; Activity Timeline
                </h2>
                <p className="text-[11.5px] text-[var(--content-tertiary)] mt-0.5">
                  Chronological trail of notes edited, AI proposals reviewed, tasks, and Starknet anchors
                </p>
              </div>

              <div className="relative sm:w-[190px]">
                <Search className="w-3.5 h-3.5 text-[var(--content-tertiary)] absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  type="text"
                  value={timelineQuery}
                  onChange={(e) => setTimelineQuery(e.target.value)}
                  placeholder="Filter timeline…"
                  aria-label="Filter memory timeline"
                  className="w-full h-8 pl-8 pr-2.5 rounded-lg bg-[var(--surface-base)] border border-[var(--border-subtle)] focus:border-[var(--accent)] text-xs text-[var(--content-primary)] outline-none"
                />
              </div>
            </div>

            {/* Segmented Filter Tabs */}
            <div
              role="tablist"
              aria-label="Filter timeline activity type"
              className="px-5 py-2.5 border-b border-[var(--border-subtle)] bg-[var(--surface-base)]/40 flex items-center gap-1 overflow-x-auto"
            >
              {TIMELINE_TABS.map((tab) => {
                const active = timelineFilter === tab.id;
                return (
                  <button
                    key={tab.id}
                    type="button"
                    role="tab"
                    aria-selected={active}
                    onClick={() => setTimelineFilter(tab.id)}
                    className={`px-2.5 py-1 rounded-md text-xs font-medium transition-colors cursor-pointer whitespace-nowrap ${
                      active
                        ? 'bg-[var(--surface-raised)] text-[var(--content-primary)] border border-[var(--border-default)]'
                        : 'text-[var(--content-tertiary)] hover:text-[var(--content-primary)] border border-transparent'
                    }`}
                  >
                    {tab.label}
                  </button>
                );
              })}
              <span className="ml-auto text-[11px] font-mono tabular-nums text-[var(--content-tertiary)] pl-2 shrink-0">
                {totalMatchingEvents} {totalMatchingEvents === 1 ? 'event' : 'events'}
              </span>
            </div>

            {/* Grouped Timeline Feed */}
            <div className="p-5 space-y-6">
              {filteredGroups.length === 0 ? (
                <div className="py-10 text-center space-y-2">
                  <p className="text-sm font-medium text-[var(--content-primary)]">
                    No matching memory events
                  </p>
                  <p className="text-xs text-[var(--content-tertiary)]">
                    Clear your filter or capture a new note to record activity on your timeline.
                  </p>
                  {(timelineFilter !== 'all' || timelineQuery) && (
                    <button
                      type="button"
                      onClick={() => {
                        setTimelineFilter('all');
                        setTimelineQuery('');
                      }}
                      className="mt-1 h-8 px-3 rounded-lg bg-[var(--surface-raised)] border border-[var(--border-default)] text-xs text-[var(--accent)] font-medium cursor-pointer"
                    >
                      Reset timeline filter
                    </button>
                  )}
                </div>
              ) : (
                filteredGroups.map((group) => (
                  <div key={group.bucket} className="space-y-3">
                    <div className="flex items-center gap-3">
                      <span className="text-[11px] font-mono font-semibold uppercase tracking-[0.07em] text-[var(--content-secondary)]">
                        {group.label}
                      </span>
                      <div className="flex-1 h-px bg-[var(--border-subtle)]" />
                      <span className="text-[10.5px] font-mono tabular-nums text-[var(--content-tertiary)]">
                        {group.events.length}
                      </span>
                    </div>

                    <ol className="relative border-l border-[var(--border-subtle)] ml-2 space-y-1">
                      {group.events.map((ev) => {
                        const dotColor =
                          ev.kind === 'vault_seal' || ev.kind === 'starknet_anchor'
                            ? 'bg-[var(--status-success)]'
                            : ev.kind === 'ai_pending' || ev.kind === 'ai_approved'
                              ? 'bg-[var(--accent)]'
                              : ev.kind === 'task_open'
                                ? 'bg-[var(--status-warning)]'
                                : 'bg-[var(--content-tertiary)]';

                        return (
                          <li key={ev.id} className="relative pl-5">
                            <span
                              aria-hidden="true"
                              className={`absolute -left-[4.5px] top-[15px] w-2 h-2 rounded-full ring-4 ring-[var(--surface-default)] ${dotColor}`}
                            />
                            <button
                              type="button"
                              onClick={() => handleTimelineEventClick(ev)}
                              className="w-full text-left px-3 py-2.5 rounded-xl hover:bg-[var(--surface-raised)]/80 transition-colors cursor-pointer group flex items-start justify-between gap-3"
                            >
                              <div className="min-w-0 flex-1 space-y-1">
                                <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px]">
                                  <span className="font-medium text-[var(--accent)]">
                                    {ev.actionLabel}
                                  </span>
                                  <span className="text-[var(--content-tertiary)]" aria-hidden="true">
                                    ·
                                  </span>
                                  <span className="font-mono tabular-nums text-[var(--content-tertiary)]">
                                    {formatRelativeMemoryTime(ev.timestamp)}
                                  </span>
                                </div>

                                <div className="font-display text-[13.5px] font-medium text-[var(--content-primary)] group-hover:text-[var(--accent)] transition-colors line-clamp-1">
                                  {ev.title}
                                </div>

                                <p className="text-xs text-[var(--content-secondary)] line-clamp-1">
                                  {ev.subtitle}
                                </p>

                                <div className="flex items-center gap-1.5 text-[11px] font-mono tabular-nums text-[var(--content-tertiary)]">
                                  {ev.category ? (
                                    <CategoryIcon category={ev.category} size={11} />
                                  ) : ev.kind === 'starknet_anchor' || ev.kind === 'strk_ledger' ? (
                                    <StarknetLogo size={11} />
                                  ) : null}
                                  <span className="truncate">{ev.metaText}</span>
                                </div>
                              </div>

                              <ArrowUpRight className="w-4 h-4 text-[var(--content-tertiary)] opacity-0 group-hover:opacity-100 group-hover:text-[var(--accent)] transition-opacity shrink-0 mt-1" />
                            </button>
                          </li>
                        );
                      })}
                    </ol>
                  </div>
                ))
              )}

              {totalMatchingEvents > 12 && (
                <div className="pt-1 border-t border-[var(--border-subtle)] flex justify-center">
                  <button
                    type="button"
                    onClick={() => setExpandedTimeline((prev) => !prev)}
                    className="h-8 px-3.5 rounded-lg text-xs font-medium text-[var(--accent)] hover:bg-[var(--surface-raised)] transition-colors cursor-pointer"
                  >
                    {expandedTimeline
                      ? 'Show fewer events'
                      : `Show all ${totalMatchingEvents} timeline events`}
                  </button>
                </div>
              )}
            </div>
          </div>

          {/* RIGHT 5 COLS: Action-First Triage (Pending AI + Uncategorized + 1-Click Tasks) */}
          <div className="xl:col-span-5 space-y-5">
            {/* 1. AI & Uncategorized Triage Panel */}
            <div className="rounded-2xl bg-[var(--surface-default)] border border-[var(--border-subtle)] overflow-hidden">
              <div className="px-5 py-4 border-b border-[var(--border-subtle)] flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h2 className="font-display text-[15px] font-semibold text-[var(--content-primary)]">
                    Action-First Triage
                  </h2>
                  <p className="text-[11.5px] text-[var(--content-tertiary)] mt-0.5 font-mono tabular-nums">
                    {pendingProposals.length} pending AI · {uncategorizedNotes.length} uncategorized
                  </p>
                </div>

                <div className="flex items-center gap-1.5 shrink-0">
                  {aiConfig.enabled && uncategorizedNotes.length > 0 && (
                    <button
                      type="button"
                      onClick={onSuggestAllUncategorized}
                      disabled={Boolean(analyzingNoteId)}
                      className="h-8 px-2.5 rounded-lg bg-[var(--surface-raised)] hover:bg-[var(--surface-overlay)] border border-[var(--border-default)] text-[11.5px] font-medium text-[var(--accent)] inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50 whitespace-nowrap"
                    >
                      {analyzingNoteId ? (
                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      ) : (
                        <Wand2 className="w-3.5 h-3.5" />
                      )}
                      <span>Suggest Entire</span>
                    </button>
                  )}

                  {aiConfig.enabled && pendingProposals.length > 0 && (
                    <button
                      type="button"
                      onClick={onApproveAllProposals}
                      className="h-8 px-2.5 rounded-lg bg-[var(--action-approve)] hover:bg-[var(--action-approve-hover)] text-[var(--action-approve-text)] text-[11.5px] font-semibold inline-flex items-center gap-1.5 cursor-pointer whitespace-nowrap"
                    >
                      <CheckCheck className="w-3.5 h-3.5" />
                      <span>Approve All</span>
                    </button>
                  )}
                </div>
              </div>

              <div className="divide-y divide-[var(--border-subtle)]">
                {/* Pending AI Proposals */}
                {aiConfig.enabled &&
                  pendingProposals.slice(0, 3).map((p) => (
                    <div
                      key={p.id}
                      className="px-5 py-3.5 flex items-start justify-between gap-3 hover:bg-[var(--surface-raised)]/40 transition-colors"
                    >
                      <button
                        type="button"
                        onClick={() => onOpenInbox(p.id)}
                        className="min-w-0 flex-1 text-left cursor-pointer group"
                      >
                        <div className="text-[13px] font-medium text-[var(--content-primary)] group-hover:text-[var(--accent)] line-clamp-1">
                          {p.proposedTitle}
                        </div>
                        <div className="mt-1 flex items-center gap-1.5 text-[11px] font-mono tabular-nums text-[var(--content-tertiary)]">
                          <CategoryIcon category={p.proposedCategory} size={11} />
                          <span className="text-[var(--accent)]">{p.proposedCategory}</span>
                          <span aria-hidden="true">·</span>
                          <span>{p.grammarFixes.length} fixes</span>
                          <span aria-hidden="true">·</span>
                          <span>{p.strkCost.toFixed(4)} STRK</span>
                        </div>
                      </button>
                      <button
                        type="button"
                        onClick={() => onOpenInbox(p.id)}
                        className="h-7 px-2.5 rounded-md bg-[var(--surface-raised)] hover:bg-[var(--surface-overlay)] border border-[var(--border-subtle)] text-[11px] font-medium text-[var(--content-primary)] shrink-0 cursor-pointer"
                      >
                        Review
                      </button>
                    </div>
                  ))}

                {/* Uncategorized / Raw Drafts (Draggable + Quick Instruction) */}
                {uncategorizedNotes.slice(0, 3).map((note) => {
                  const busy = analyzingNoteId === note.id;
                  return (
                    <div
                      key={note.id}
                      draggable
                      onDragStart={(e) => handleDragStartNote(e, note.id)}
                      className="px-5 py-3.5 space-y-2.5 hover:bg-[var(--surface-raised)]/30 transition-colors"
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div className="flex items-start gap-2 min-w-0 flex-1">
                          <GripVertical
                            className="w-4 h-4 text-[var(--content-tertiary)] mt-0.5 shrink-0 cursor-grab"
                            aria-hidden="true"
                          />
                          <button
                            type="button"
                            onClick={() => onOpenNote(note.id)}
                            className="min-w-0 text-left cursor-pointer group"
                          >
                            <div className="text-[13px] font-medium text-[var(--content-primary)] group-hover:text-[var(--accent)] line-clamp-1">
                              {note.title || 'Untitled raw draft'}
                            </div>
                            <div className="text-[11px] text-[var(--content-tertiary)] line-clamp-1 mt-0.5">
                              Drag onto any category below, or instruct AI to organize
                            </div>
                          </button>
                        </div>
                      </div>

                      {aiConfig.enabled && (
                        <form
                          onSubmit={(e) => {
                            e.preventDefault();
                            onSuggestNote(note, customInstruction[note.id]);
                          }}
                          className="flex items-center gap-2 pl-6"
                        >
                          <input
                            type="text"
                            value={customInstruction[note.id] || ''}
                            onChange={(e) =>
                              setCustomInstruction((prev) => ({
                                ...prev,
                                [note.id]: e.target.value,
                              }))
                            }
                            placeholder="Optional instruction (e.g. turn into checklist)…"
                            className="flex-1 h-7 px-2.5 rounded-md bg-[var(--surface-base)] border border-[var(--border-subtle)] focus:border-[var(--accent)] text-[11.5px] text-[var(--content-primary)] outline-none min-w-0"
                          />
                          <button
                            type="submit"
                            disabled={busy}
                            className="h-7 px-2.5 rounded-md bg-[var(--surface-raised)] hover:bg-[var(--surface-overlay)] border border-[var(--border-default)] text-[11px] font-medium text-[var(--accent)] inline-flex items-center gap-1 cursor-pointer disabled:opacity-50 whitespace-nowrap shrink-0"
                          >
                            {busy ? (
                              <Loader2 className="w-3 h-3 animate-spin" />
                            ) : (
                              <Sparkles className="w-3 h-3" />
                            )}
                            <span>{busy ? 'Running…' : 'Suggest'}</span>
                          </button>
                        </form>
                      )}
                    </div>
                  );
                })}

                {pendingProposals.length === 0 && uncategorizedNotes.length === 0 && (
                  <div className="px-5 py-6 text-center space-y-1.5">
                    <div className="inline-flex items-center gap-1.5 text-xs font-medium text-[var(--status-success)]">
                      <Check className="w-4 h-4" />
                      <span>All notes categorized &amp; inbox clear</span>
                    </div>
                    {unsealedCount > 0 && (
                      <div className="pt-1">
                        <button
                          type="button"
                          onClick={onSealAllNotes}
                          className="text-xs text-[var(--accent)] hover:underline cursor-pointer"
                        >
                          Seal remaining {unsealedCount} notes with ML-KEM-768 →
                        </button>
                      </div>
                    )}
                  </div>
                )}
              </div>
            </div>

            {/* 2. Open Checklists — 1-Click Done */}
            <div className="rounded-2xl bg-[var(--surface-default)] border border-[var(--border-subtle)] overflow-hidden">
              <div className="px-5 py-4 border-b border-[var(--border-subtle)] flex items-center justify-between gap-2">
                <div>
                  <h2 className="font-display text-[15px] font-semibold text-[var(--content-primary)]">
                    Unfinished Tasks
                  </h2>
                  <p className="text-[11.5px] text-[var(--content-tertiary)] mt-0.5">
                    Single-click any checkbox to mark complete directly in the source note
                  </p>
                </div>
                <span className="font-mono tabular-nums text-xs text-[var(--content-tertiary)]">
                  {openChecklists.length} open
                </span>
              </div>

              {openChecklists.length === 0 ? (
                <div className="px-5 py-6 text-center text-xs text-[var(--content-tertiary)]">
                  Zero pending checklist items across your workspace.
                </div>
              ) : (
                <div className="divide-y divide-[var(--border-subtle)]">
                  {openChecklists.slice(0, 6).map((item) => (
                    <div
                      key={`${item.noteId}-${item.lineIndex}`}
                      className="px-5 py-3 flex items-start gap-3 hover:bg-[var(--surface-raised)]/40 transition-colors group"
                    >
                      <button
                        type="button"
                        onClick={() => onToggleChecklistDone(item.noteId, item.lineIndex)}
                        aria-label={`Mark "${item.text}" as done`}
                        className="mt-0.5 text-[var(--content-tertiary)] hover:text-[var(--status-success)] transition-colors cursor-pointer shrink-0"
                      >
                        <Circle className="w-4 h-4" />
                      </button>
                      <div className="min-w-0 flex-1">
                        <div className="text-[13px] text-[var(--content-primary)] leading-snug">
                          {item.text}
                        </div>
                        <button
                          type="button"
                          onClick={() => onOpenNote(item.noteId)}
                          className="mt-1 inline-flex items-center gap-1.5 text-[11px] text-[var(--content-tertiary)] hover:text-[var(--accent)] transition-colors cursor-pointer"
                        >
                          <CategoryIcon category={item.category} size={11} />
                          <span className="truncate max-w-[230px]">{item.noteTitle}</span>
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </section>

        {/* Bottom Interactive Drag-and-Drop Category Deck */}
        <section aria-label="Workspace categories" className="space-y-3">
          <div className="flex items-center justify-between gap-2">
            <div>
              <h2 className="font-display text-sm font-semibold text-[var(--content-primary)]">
                Interactive Knowledge Folders
              </h2>
              <p className="text-[11.5px] text-[var(--content-tertiary)]">
                Click any folder to filter notes, or drop any uncategorized draft card here to re-file instantly
              </p>
            </div>
            {unsealedCount > 0 && (
              <button
                type="button"
                onClick={onSealAllNotes}
                className="text-xs font-medium text-[var(--status-success)] hover:underline inline-flex items-center gap-1.5 cursor-pointer whitespace-nowrap"
              >
                <ShieldCheck className="w-3.5 h-3.5" />
                <span>Seal {unsealedCount} unsealed</span>
              </button>
            )}
          </div>

          <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3">
            {TARGET_CATEGORIES.map((category) => {
              const isOver = dragOverCategory === category;
              const style = CATEGORY_STYLE_META[category];
              return (
                <button
                  key={category}
                  type="button"
                  onClick={() => onSelectCategory(category)}
                  onDragOver={(e) => {
                    e.preventDefault();
                    e.dataTransfer.dropEffect = 'move';
                    if (dragOverCategory !== category) setDragOverCategory(category);
                  }}
                  onDragLeave={() => setDragOverCategory(null)}
                  onDrop={(e) => handleDropOnCategory(e, category)}
                  className={`p-3.5 rounded-xl border text-left transition-all cursor-pointer ${
                    isOver
                      ? 'bg-[var(--accent-subtle)] border-[var(--accent)] scale-[1.01]'
                      : 'bg-[var(--surface-default)] hover:bg-[var(--surface-raised)] border-[var(--border-subtle)] hover:border-[var(--border-default)]'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <CategoryIcon category={category} size={16} />
                    <span className="font-mono tabular-nums text-xs font-semibold text-[var(--content-primary)]">
                      {categoryCounts[category] || 0}
                    </span>
                  </div>
                  <div className="mt-2.5 font-display text-xs font-semibold text-[var(--content-primary)]">
                    {category}
                  </div>
                  <div className="mt-0.5 text-[11px] text-[var(--content-tertiary)] line-clamp-1">
                    {style.shortDesc}
                  </div>
                </button>
              );
            })}
          </div>
        </section>

        {/* Pinned Notes Quick Strip */}
        {pinnedNotes.length > 0 && (
          <section aria-label="Pinned knowledge" className="space-y-3 pb-4">
            <div className="flex items-center gap-2 text-xs font-semibold text-[var(--content-secondary)]">
              <Pin className="w-3.5 h-3.5 text-[var(--accent)]" />
              <span>Pinned References</span>
            </div>
            <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
              {pinnedNotes.slice(0, 3).map((note) => (
                <button
                  key={note.id}
                  type="button"
                  draggable
                  onDragStart={(e) => handleDragStartNote(e, note.id)}
                  onClick={() => onOpenNote(note.id)}
                  className="p-4 rounded-xl bg-[var(--surface-default)] hover:bg-[var(--surface-raised)] border border-[var(--border-subtle)] hover:border-[var(--border-default)] text-left transition-colors cursor-pointer space-y-1.5"
                >
                  <div className="flex items-center justify-between gap-2 text-[11px] font-mono tabular-nums text-[var(--content-tertiary)]">
                    <span className="inline-flex items-center gap-1.5">
                      <CategoryIcon category={note.category} size={12} />
                      <span>{note.category}</span>
                    </span>
                    <span>{formatRelativeMemoryTime(note.updatedAt)}</span>
                  </div>
                  <div className="font-display text-[13.5px] font-semibold text-[var(--content-primary)] line-clamp-1">
                    {note.title}
                  </div>
                  <p className="text-xs text-[var(--content-secondary)] line-clamp-2 leading-relaxed">
                    {note.summary || note.content}
                  </p>
                </button>
              ))}
            </div>
          </section>
        )}
      </div>
    </div>
  );
};
