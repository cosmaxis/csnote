import React, { useMemo, useState } from 'react';
import {
  ArrowRight,
  Check,
  CheckCircle2,
  Circle,
  GripVertical,
  Inbox,
  KeyRound,
  Lock,
  Pin,
  Plus,
  Search,
  Share2,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  SparklesIcon,
  Wand2,
} from 'lucide-react';
import {
  ALL_CATEGORIES,
  AiEngineConfig,
  AiReviewProposal,
  Note,
  NoteCategory,
  OpenChecklistItem,
  UserAccountState,
} from '../types';
import {
  AndroidLogo,
  AppleLogo,
  CATEGORY_STYLE_META,
  CategoryIcon,
  CliLogo,
  CosmaxisLogo,
  GoogleLogo,
  LinuxLogo,
  ProviderLogo,
  RustLogo,
  StarknetLogo,
  WindowsLogo,
} from './BrandIcons';

interface DashboardViewProps {
  notes: Note[];
  proposals: AiReviewProposal[];
  aiConfig: AiEngineConfig;
  account: UserAccountState;
  analyzingNoteId: string | null;
  onOpenCommandSearch: () => void;
  onOpenCapture: () => void;
  onOpenNote: (noteId: string) => void;
  onSelectCategory: (category: NoteCategory) => void;
  onOpenInbox: () => void;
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

export const DashboardView: React.FC<DashboardViewProps> = ({
  notes,
  proposals,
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
  const [dragOverCategory, setDragOverCategory] = useState<NoteCategory | null>(null);
  const [draggingNoteId, setDraggingNoteId] = useState<string | null>(null);

  const pendingProposals = useMemo(
    () => proposals.filter((p) => p.status === 'pending'),
    [proposals]
  );

  const uncategorizedOrRaw = useMemo(
    () =>
      notes.filter(
        (n) => n.category === NoteCategory.UNCATEGORIZED || n.aiStatus === 'raw'
      ),
    [notes]
  );

  const openChecklistItems = useMemo<OpenChecklistItem[]>(() => {
    const items: OpenChecklistItem[] = [];
    for (const note of notes) {
      const lines = note.content.split('\n');
      lines.forEach((line, lineIndex) => {
        const match = line.match(/^\s*-\s*\[\s\]\s+(.+)$/);
        if (match && match[1].trim()) {
          items.push({
            noteId: note.id,
            noteTitle: note.title || 'Untitled Note',
            category: note.category,
            lineIndex,
            text: match[1].trim(),
          });
        }
      });
    }
    return items.slice(0, 8);
  }, [notes]);

  const unsealedCount = useMemo(
    () => notes.filter((n) => !n.security.sealed).length,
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
    for (const n of notes) map[n.category] = (map[n.category] || 0) + 1;
    return map;
  }, [notes]);

  const pinnedAndRecent = useMemo(() => {
    return [...notes]
      .sort((a, b) => {
        if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
        return b.updatedAt - a.updatedAt;
      })
      .slice(0, 6);
  }, [notes]);

  const handleNoteDragStart = (e: React.DragEvent, noteId: string) => {
    e.dataTransfer.setData('text/lattis-note-id', noteId);
    e.dataTransfer.effectAllowed = 'move';
    setDraggingNoteId(noteId);
  };

  const handleNoteDragEnd = () => {
    setDraggingNoteId(null);
    setDragOverCategory(null);
  };

  const handleCategoryDrop = (e: React.DragEvent, category: NoteCategory) => {
    e.preventDefault();
    const noteId = e.dataTransfer.getData('text/lattis-note-id');
    setDragOverCategory(null);
    setDraggingNoteId(null);
    if (noteId) {
      onQuickCategorizeNote(noteId, category);
    }
  };

  return (
    <div className="flex-1 h-full overflow-y-auto bg-[var(--bg-canvas)]">
      <div className="max-w-[1160px] mx-auto px-4 sm:px-7 py-6 sm:py-8 space-y-7 pb-24 lg:pb-10">
        {/* Top Command Header */}
        <header className="flex flex-col md:flex-row md:items-end justify-between gap-4 pb-5 border-b border-[var(--border-subtle)]">
          <div>
            <div className="flex items-center gap-2 text-xs font-medium text-[var(--accent-primary)] mb-1.5">
              <CosmaxisLogo size={16} />
              <span>Cosmaxis Lattis Command Center</span>
              <span className="text-[var(--text-tertiary)]">·</span>
              <span className="font-mono text-[11px] text-[var(--text-tertiary)]">
                ML-KEM-768 + STRK
              </span>
            </div>
            <h1 className="font-display text-2xl sm:text-[28px] font-semibold tracking-tight text-[var(--text-primary)]">
              {account
                ? `Welcome back, ${account.displayName.split(' ')[0]}`
                : 'Action-First Knowledge Dashboard'}
            </h1>
            <p className="text-sm text-[var(--text-secondary)] mt-1">
              Triage raw thoughts, complete open tasks in one click, or drag notes into categories below.
            </p>
          </div>

          <div className="flex flex-wrap xl:flex-nowrap items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={onOpenCommandSearch}
              className="h-9 px-3 rounded-lg bg-[var(--bg-surface)] hover:bg-[var(--bg-raised)] border border-[var(--border-default)] text-xs font-medium text-[var(--text-secondary)] flex items-center gap-2 transition-colors cursor-pointer whitespace-nowrap"
            >
              <Search size={14} className="text-[var(--accent-primary)]" />
              <span>Search</span>
              <kbd className="hidden sm:inline font-mono text-[10px] px-1.5 py-0.5 rounded bg-[var(--bg-canvas)] border border-[var(--border-subtle)] text-[var(--text-tertiary)]">
                ⌘K
              </kbd>
            </button>

            <button
              type="button"
              onClick={onOpenCapture}
              className="h-9 px-3.5 rounded-lg bg-[var(--accent-primary)] hover:bg-[var(--accent-hover)] text-[var(--accent-on)] text-xs font-semibold flex items-center gap-1.5 transition-colors cursor-pointer whitespace-nowrap"
            >
              <Plus size={15} />
              <span>Quick Dump</span>
            </button>

            <button
              type="button"
              onClick={() => onOpenAiSettings('engine')}
              className="h-9 px-3 rounded-lg bg-[var(--bg-surface)] hover:bg-[var(--bg-raised)] border border-[var(--border-default)] text-xs font-medium text-[var(--text-primary)] flex items-center gap-1.5 transition-colors cursor-pointer whitespace-nowrap"
              title="Configure AI Provider, BYOK, or Disable AI"
            >
              {aiConfig.enabled ? (
                <>
                  <ProviderLogo provider={aiConfig.provider} size={14} />
                  <span>
                    {aiConfig.provider === 'cosmaxis_gemini'
                      ? 'Gemini AI'
                      : aiConfig.provider === 'cosmaxis_omniroute'
                      ? 'OmniRoute'
                      : aiConfig.provider === 'openai'
                      ? 'OpenAI'
                      : aiConfig.provider === 'anthropic'
                      ? 'Claude'
                      : 'OpenRouter'}
                  </span>
                </>
              ) : (
                <>
                  <SlidersHorizontal size={13} className="text-[var(--text-tertiary)]" />
                  <span className="text-[var(--text-secondary)]">AI Off</span>
                </>
              )}
            </button>

            <button
              type="button"
              onClick={onOpenAccountModal}
              className="h-9 px-3 rounded-lg bg-[var(--bg-surface)] hover:bg-[var(--bg-raised)] border border-[var(--border-default)] text-xs font-medium text-[var(--text-primary)] flex items-center gap-1.5 transition-colors cursor-pointer whitespace-nowrap"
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
              <span>{account ? 'Synced' : 'Sign in'}</span>
            </button>
          </div>
        </header>

        {/* Priority Section 1: Instruction & Suggestions First */}
        <section aria-label="Action-First Triage Queue" className="space-y-4">
          <div className="flex items-center justify-between gap-2">
            <div>
              <h2 className="font-display text-base font-semibold text-[var(--text-primary)]">
                Needs Your Attention First
              </h2>
              <p className="text-xs text-[var(--text-tertiary)]">
                Single-click completion for unfinished tasks, uncategorized drafts, and pending AI suggestions
              </p>
            </div>
            <div className="hidden sm:flex items-center gap-4 text-xs font-mono tabular-nums text-[var(--text-tertiary)]">
              <span>{openChecklistItems.length} open tasks</span>
              <span>·</span>
              <span>{uncategorizedOrRaw.length} uncategorized</span>
              <span>·</span>
              <span>{pendingProposals.length} pending AI</span>
            </div>
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            {/* Open Checklist Tasks — Single-Click Done */}
            <div className="rounded-xl bg-[var(--bg-surface)] border border-[var(--border-default)] p-4 flex flex-col">
              <div className="flex items-center justify-between gap-2 pb-3 mb-3 border-b border-[var(--border-subtle)]">
                <div className="flex items-center gap-2">
                  <CategoryIcon category={NoteCategory.TASKS} size={16} />
                  <h3 className="text-sm font-semibold text-[var(--text-primary)]">
                    Open Tasks (Single-Click Done)
                  </h3>
                </div>
                <span className="font-mono text-xs tabular-nums text-[var(--text-tertiary)]">
                  {openChecklistItems.length} remaining
                </span>
              </div>

              {openChecklistItems.length === 0 ? (
                <div className="flex-1 flex flex-col items-center justify-center py-6 text-center">
                  <CheckCircle2 size={24} className="text-[var(--semantic-success)] mb-2" />
                  <p className="text-sm font-medium text-[var(--text-primary)]">All checklists cleared</p>
                  <p className="text-xs text-[var(--text-tertiary)] mt-0.5">
                    Add <code className="font-mono">- [ ] item</code> to any note to track tasks here.
                  </p>
                </div>
              ) : (
                <ul className="space-y-1.5 flex-1">
                  {openChecklistItems.map((item) => (
                    <li
                      key={`${item.noteId}-${item.lineIndex}`}
                      className="group flex items-start gap-2.5 p-2 rounded-lg hover:bg-[var(--bg-raised)] transition-colors"
                    >
                      <button
                        type="button"
                        onClick={() => onToggleChecklistDone(item.noteId, item.lineIndex)}
                        className="mt-0.5 shrink-0 w-5 h-5 rounded-md border border-[var(--border-strong)] hover:border-[var(--semantic-success)] hover:bg-[var(--semantic-success)]/15 flex items-center justify-center text-transparent hover:text-[var(--semantic-success)] transition-colors cursor-pointer"
                        title="Mark task done in one click"
                        aria-label={`Mark done: ${item.text}`}
                      >
                        <Check size={12} />
                      </button>
                      <div className="min-w-0 flex-1">
                        <p className="text-sm text-[var(--text-primary)] leading-snug">{item.text}</p>
                        <button
                          type="button"
                          onClick={() => onOpenNote(item.noteId)}
                          className="mt-0.5 inline-flex items-center gap-1.5 text-[11px] text-[var(--text-tertiary)] hover:text-[var(--accent-primary)] transition-colors cursor-pointer"
                        >
                          <CategoryIcon category={item.category} size={11} />
                          <span className="truncate max-w-[240px]">{item.noteTitle}</span>
                        </button>
                      </div>
                      <button
                        type="button"
                        onClick={() => onToggleChecklistDone(item.noteId, item.lineIndex)}
                        className="shrink-0 opacity-100 sm:opacity-0 sm:group-hover:opacity-100 px-2 py-1 rounded text-[11px] font-medium bg-[var(--semantic-success)]/12 text-[var(--semantic-success)] hover:bg-[var(--semantic-success)]/20 transition-all cursor-pointer"
                      >
                        Done
                      </button>
                    </li>
                  ))}
                </ul>
              )}

              <div className="mt-4 pt-3 border-t border-[var(--border-subtle)] flex flex-wrap items-center justify-between gap-2 text-[11px] text-[var(--text-tertiary)]">
                <span>Press <kbd className="font-mono px-1 py-0.5 rounded bg-[var(--bg-canvas)] border border-[var(--border-subtle)]">N</kbd> to capture · <kbd className="font-mono px-1 py-0.5 rounded bg-[var(--bg-canvas)] border border-[var(--border-subtle)]">Tab</kbd> for word suggestions</span>
                <button
                  type="button"
                  onClick={() => onSelectCategory(NoteCategory.TASKS)}
                  className="text-[var(--accent-primary)] hover:underline font-medium cursor-pointer"
                >
                  View all tasks
                </button>
              </div>
            </div>

            {/* Uncategorized & AI Suggestions Queue */}
            <div className="rounded-xl bg-[var(--bg-surface)] border border-[var(--border-default)] p-4 flex flex-col gap-3">
              <div className="flex items-center justify-between gap-2 pb-3 border-b border-[var(--border-subtle)]">
                <div className="flex items-center gap-2">
                  <Wand2 size={16} className="text-[var(--accent-primary)]" />
                  <h3 className="text-sm font-semibold text-[var(--text-primary)]">
                    Uncategorized &amp; AI Triage
                  </h3>
                </div>
                {aiConfig.enabled && uncategorizedOrRaw.length > 0 && (
                  <button
                    type="button"
                    onClick={onSuggestAllUncategorized}
                    disabled={Boolean(analyzingNoteId)}
                    className="h-7 px-2.5 rounded-md bg-[var(--accent-muted)] hover:bg-[var(--accent-primary)]/25 text-[var(--accent-primary)] text-xs font-medium flex items-center gap-1.5 transition-colors cursor-pointer disabled:opacity-50"
                  >
                    <Sparkles size={12} />
                    <span>Suggest All</span>
                  </button>
                )}
              </div>

              {/* Pending AI Proposals Quick Approval Strip */}
              {aiConfig.enabled && pendingProposals.length > 0 && (
                <div className="rounded-lg bg-[var(--accent-muted)]/70 border border-[var(--accent-primary)]/25 p-3 flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2.5 min-w-0">
                    <Inbox size={16} className="text-[var(--accent-primary)] shrink-0" />
                    <div className="min-w-0">
                      <p className="text-xs font-semibold text-[var(--text-primary)]">
                        {pendingProposals.length} AI {pendingProposals.length === 1 ? 'proposal' : 'proposals'} ready for approval
                      </p>
                      <p className="text-[11px] text-[var(--text-secondary)] truncate">
                        Grammar fixes, summaries &amp; category assignments queued
                      </p>
                    </div>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      onClick={onOpenInbox}
                      className="h-8 px-2.5 rounded-md border border-[var(--border-strong)] bg-[var(--bg-surface)] text-xs font-medium text-[var(--text-primary)] hover:bg-[var(--bg-raised)] transition-colors cursor-pointer"
                    >
                      Review Diffs
                    </button>
                    <button
                      type="button"
                      onClick={onApproveAllProposals}
                      className="h-8 px-3 rounded-md bg-[var(--accent-primary)] hover:bg-[var(--accent-hover)] text-[var(--accent-on)] text-xs font-medium flex items-center gap-1 transition-colors cursor-pointer"
                    >
                      <Check size={13} />
                      <span>Approve All</span>
                    </button>
                  </div>
                </div>
              )}

              {/* Uncategorized / Raw Draft List */}
              {uncategorizedOrRaw.length === 0 ? (
                <div className="flex-1 flex flex-col items-center justify-center py-4 text-center">
                  <ShieldCheck size={22} className="text-[var(--semantic-success)] mb-1.5" />
                  <p className="text-sm font-medium text-[var(--text-primary)]">
                    Every note is categorized
                  </p>
                  <p className="text-xs text-[var(--text-tertiary)] mt-0.5">
                    Use Quick Dump anytime to capture raw thoughts for one-click organization.
                  </p>
                </div>
              ) : (
                <div className="space-y-2">
                  {uncategorizedOrRaw.slice(0, 4).map((note) => {
                    const isBusy = analyzingNoteId === note.id;
                    return (
                      <div
                        key={note.id}
                        draggable
                        onDragStart={(e) => handleNoteDragStart(e, note.id)}
                        onDragEnd={handleNoteDragEnd}
                        className="p-2.5 rounded-lg bg-[var(--bg-canvas)]/70 border border-[var(--border-subtle)] hover:border-[var(--border-strong)] transition-colors"
                      >
                        <div className="flex items-start justify-between gap-2">
                          <div className="min-w-0 flex-1 flex items-start gap-2">
                            <GripVertical
                              size={14}
                              className="text-[var(--text-tertiary)] mt-0.5 shrink-0 cursor-grab"
                            />
                            <button
                              type="button"
                              onClick={() => onOpenNote(note.id)}
                              className="text-left min-w-0 flex-1 cursor-pointer"
                            >
                              <p className="text-sm font-medium text-[var(--text-primary)] truncate hover:text-[var(--accent-primary)]">
                                {note.title || 'Untitled Raw Draft'}
                              </p>
                              <p className="text-xs text-[var(--text-tertiary)] line-clamp-1 mt-0.5">
                                {note.content}
                              </p>
                            </button>
                          </div>

                          {aiConfig.enabled && (
                            <button
                              type="button"
                              onClick={() => onSuggestNote(note)}
                              disabled={Boolean(analyzingNoteId)}
                              className="shrink-0 h-7 px-2.5 rounded-md bg-[var(--accent-primary)] hover:bg-[var(--accent-hover)] text-[var(--accent-on)] text-[11px] font-medium flex items-center gap-1 transition-colors cursor-pointer disabled:opacity-50"
                            >
                              <SparklesIcon size={11} />
                              <span>{isBusy ? 'Analyzing…' : 'Suggest Entire'}</span>
                            </button>
                          )}
                        </div>

                        {/* Single-click direct category assignment (works even with AI disabled!) */}
                        <div className="mt-2 pl-5 flex flex-wrap items-center gap-1">
                          <span className="text-[10px] text-[var(--text-tertiary)] mr-1">
                            Quick file:
                          </span>
                          {[
                            NoteCategory.ARCHITECTURE,
                            NoteCategory.TASKS,
                            NoteCategory.IDEAS,
                            NoteCategory.MEETINGS,
                          ].map((cat) => (
                            <button
                              key={cat}
                              type="button"
                              onClick={() => onQuickCategorizeNote(note.id, cat)}
                              className="h-6 px-2 rounded text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-primary)] bg-[var(--bg-surface)] hover:bg-[var(--bg-raised)] border border-[var(--border-subtle)] flex items-center gap-1 transition-colors cursor-pointer"
                            >
                              <CategoryIcon category={cat} size={11} />
                              <span>{cat}</span>
                            </button>
                          ))}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}

              {/* PQ Vault Strip */}
              {unsealedCount > 0 && (
                <div className="mt-auto pt-2 border-t border-[var(--border-subtle)] flex items-center justify-between gap-2 text-xs">
                  <div className="flex items-center gap-2 text-[var(--text-secondary)]">
                    <Lock size={13} className="text-[var(--semantic-warning)]" />
                    <span>
                      <strong className="font-mono tabular-nums text-[var(--text-primary)]">
                        {unsealedCount}
                      </strong>{' '}
                      notes not yet sealed in ML-KEM-768 Vault
                    </span>
                  </div>
                  <button
                    type="button"
                    onClick={onSealAllNotes}
                    className="text-[var(--accent-primary)] hover:underline font-medium cursor-pointer whitespace-nowrap"
                  >
                    Seal All Now
                  </button>
                </div>
              )}
            </div>
          </div>
        </section>

        {/* Interactive Drag-and-Drop Category Deck */}
        <section aria-label="Interactive Category Drop Zones" className="space-y-3">
          <div className="flex items-center justify-between gap-2">
            <div>
              <h2 className="font-display text-base font-semibold text-[var(--text-primary)]">
                Categories &amp; Drag-and-Drop Zones
              </h2>
              <p className="text-xs text-[var(--text-tertiary)]">
                Click any category to filter notes, or drag any note card onto a category to re-file instantly
              </p>
            </div>
          </div>

          <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-7 gap-2.5">
            {ALL_CATEGORIES.map((category) => {
              const meta = CATEGORY_STYLE_META[category];
              const isDropActive = dragOverCategory === category;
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
                  onDragLeave={() => {
                    if (dragOverCategory === category) setDragOverCategory(null);
                  }}
                  onDrop={(e) => handleCategoryDrop(e, category)}
                  className={`text-left p-3 rounded-xl border transition-all cursor-pointer ${
                    isDropActive
                      ? 'bg-[var(--accent-muted)] border-[var(--accent-primary)] ring-2 ring-[var(--accent-primary)]/40 scale-[1.02]'
                      : draggingNoteId
                      ? 'bg-[var(--bg-surface)] border-dashed border-[var(--border-strong)] hover:border-[var(--accent-primary)]'
                      : 'bg-[var(--bg-surface)] border-[var(--border-default)] hover:bg-[var(--bg-raised)] hover:border-[var(--border-strong)]'
                  }`}
                >
                  <div className="flex items-center justify-between mb-2">
                    <span className={`w-7 h-7 rounded-lg flex items-center justify-center ${meta.bgTintClass}`}>
                      <CategoryIcon category={category} size={15} />
                    </span>
                    <span className="font-mono text-sm font-semibold tabular-nums text-[var(--text-primary)]">
                      {categoryCounts[category]}
                    </span>
                  </div>
                  <p className="text-xs font-semibold text-[var(--text-primary)] truncate">
                    {category}
                  </p>
                  <p className="text-[10px] text-[var(--text-tertiary)] truncate mt-0.5">
                    {isDropActive ? 'Drop to move here' : meta.shortDesc}
                  </p>
                </button>
              );
            })}
          </div>
        </section>

        {/* Pinned & Recent Draggable Notes */}
        <section aria-label="Pinned and Recent Notes" className="space-y-3">
          <div className="flex items-center justify-between">
            <h2 className="font-display text-base font-semibold text-[var(--text-primary)]">
              Pinned &amp; Recent Notes
            </h2>
            <button
              type="button"
              onClick={() => onSelectCategory(NoteCategory.ARCHITECTURE)}
              className="text-xs text-[var(--accent-primary)] hover:underline flex items-center gap-1 cursor-pointer"
            >
              <span>Open Workspace</span>
              <ArrowRight size={13} />
            </button>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
            {pinnedAndRecent.map((note) => (
              <div
                key={note.id}
                draggable
                onDragStart={(e) => handleNoteDragStart(e, note.id)}
                onDragEnd={handleNoteDragEnd}
                className={`group rounded-xl bg-[var(--bg-surface)] border border-[var(--border-default)] hover:border-[var(--border-strong)] p-4 flex flex-col justify-between transition-all ${
                  draggingNoteId === note.id ? 'opacity-50 scale-[0.98]' : ''
                }`}
              >
                <div>
                  <div className="flex items-center justify-between gap-2 mb-2">
                    <div className="flex items-center gap-1.5 text-xs text-[var(--text-secondary)]">
                      <GripVertical
                        size={14}
                        className="text-[var(--text-tertiary)] cursor-grab shrink-0"
                        title="Drag onto a category to recategorize"
                      />
                      <CategoryIcon category={note.category} size={13} />
                      <span className="font-medium">{note.category}</span>
                      {note.pinned && (
                        <Pin size={11} className="text-[var(--accent-primary)] ml-1" />
                      )}
                    </div>
                    <div className="flex items-center gap-1">
                      {note.security.sealed && (
                        <ShieldCheck
                          size={13}
                          className="text-[var(--semantic-success)]"
                          title="Sealed with ML-KEM-768"
                        />
                      )}
                      <button
                        type="button"
                        onClick={() => onOpenShareNote(note)}
                        className="p-1 rounded hover:bg-[var(--bg-raised)] text-[var(--text-tertiary)] hover:text-[var(--accent-primary)] transition-colors cursor-pointer"
                        title="Share encrypted note with 6-digit OTP"
                        aria-label={`Share ${note.title} with OTP`}
                      >
                        <Share2 size={13} />
                      </button>
                    </div>
                  </div>

                  <button
                    type="button"
                    onClick={() => onOpenNote(note.id)}
                    className="text-left block w-full cursor-pointer"
                  >
                    <h3 className="text-sm font-semibold text-[var(--text-primary)] group-hover:text-[var(--accent-primary)] transition-colors line-clamp-1">
                      {note.title || 'Untitled Note'}
                    </h3>
                    <p className="text-xs text-[var(--text-secondary)] line-clamp-2 mt-1 leading-relaxed">
                      {note.summary || note.content}
                    </p>
                  </button>
                </div>

                <div className="mt-3 pt-2.5 border-t border-[var(--border-subtle)] flex items-center justify-between text-[11px] text-[var(--text-tertiary)]">
                  <span className="truncate">
                    {note.tags.length > 0
                      ? note.tags
                          .slice(0, 3)
                          .map((t) => `#${t}`)
                          .join(' ')
                      : 'No tags'}
                  </span>
                  <button
                    type="button"
                    onClick={() => onOpenNote(note.id)}
                    className="shrink-0 font-medium text-[var(--accent-primary)] hover:underline cursor-pointer"
                  >
                    Open
                  </button>
                </div>
              </div>
            ))}
          </div>
        </section>

        {/* Cross-Platform Rust Engine, Starknet PQ & Native CLI/API Strip */}
        <section className="rounded-xl bg-[var(--bg-surface)] border border-[var(--border-default)] p-4 flex flex-col md:flex-row md:items-center justify-between gap-4">
          <div className="space-y-1.5">
            <div className="flex flex-wrap items-center gap-3 text-xs font-medium text-[var(--text-primary)]">
              <span className="inline-flex items-center gap-1.5">
                <RustLogo size={15} className="text-[#e8ba72]" />
                <span>Rust lattis-core</span>
              </span>
              <span className="text-[var(--border-strong)]">·</span>
              <span className="inline-flex items-center gap-1.5">
                <StarknetLogo size={15} className="text-[var(--accent-primary)]" />
                <span>Starknet PQ Proofs</span>
              </span>
              <span className="text-[var(--border-strong)]">·</span>
              <span className="inline-flex items-center gap-2 text-[var(--text-secondary)]">
                <AppleLogo size={13} />
                <AndroidLogo size={13} />
                <WindowsLogo size={12} />
                <LinuxLogo size={14} />
                <span>Cross-Device Sync</span>
              </span>
            </div>
            <p className="text-xs text-[var(--text-tertiary)]">
              Inspect live REST endpoints, native CLI command reference, or verify Starknet Merkle integrity proofs.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => onOpenAiSettings('cli')}
              className="h-9 px-3 rounded-lg bg-[var(--bg-canvas)] hover:bg-[var(--bg-raised)] border border-[var(--border-default)] text-xs font-medium text-[var(--text-primary)] flex items-center gap-1.5 transition-colors cursor-pointer"
            >
              <CliLogo size={14} className="text-[var(--accent-primary)]" />
              <span>CLI &amp; API Reference</span>
            </button>
            <button
              type="button"
              onClick={onOpenVault}
              className="h-9 px-3 rounded-lg bg-[var(--bg-canvas)] hover:bg-[var(--bg-raised)] border border-[var(--border-default)] text-xs font-medium text-[var(--text-primary)] flex items-center gap-1.5 transition-colors cursor-pointer"
            >
              <KeyRound size={14} className="text-[var(--semantic-success)]" />
              <span>PQ Vault &amp; STRK</span>
            </button>
          </div>
        </section>
      </div>
    </div>
  );
};
