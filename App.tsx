import React, { useState, useEffect, useMemo, useRef } from 'react';
import { Search, Menu, X, Plus, SlidersHorizontal } from 'lucide-react';
import { Note, NoteType, SortOrder, WorkspaceView } from './types';
import { Sidebar } from './components/Sidebar';
import { NoteCard } from './components/NoteCard';
import { NoteEditor } from './components/NoteEditor';
import { CaptureModal } from './components/Modals';
import { AiSidebar } from './components/AiSidebar';

const STORAGE_KEY = 'hypernote-workspace-v2';
const THEME_KEY = 'hypernote-theme';

const createSeedNotes = (): Note[] => {
  const now = Date.now();
  const hour = 3600 * 1000;
  const day = 24 * hour;

  return [
    {
      id: 'note-arch-review',
      title: 'Q4 Platform Architecture Review',
      content: `Summary of engineering sync with backend and infrastructure teams.

Key Decisions
1. Consolidate event ingestion behind a single regional gateway to reduce p95 latency below 120ms.
2. Migrate session tokens to short-lived signed JWTs with rotating refresh tokens stored in HttpOnly cookies.
3. Introduce schema contract checks in CI before merging database migrations.

Open Questions
- Confirm read-replica failover budget with SRE before Friday.
- Benchmark cold-start times on the new container image under peak load.`,
      createdAt: now - 3 * hour,
      updatedAt: now - 45 * 60 * 1000,
      type: NoteType.TEXT,
      pinned: true,
      tags: ['architecture', 'engineering', 'q4'],
    },
    {
      id: 'note-launch-checklist',
      title: 'Release 2.4 Pre-Launch Checklist',
      content: `- [x] Finalize design token audit across light and dark themes
- [x] Verify keyboard navigation for command palette and editor
- [ ] Run accessibility contrast pass on data tables and empty states
- [ ] Review changelog draft with product marketing
- [ ] Schedule staged rollout to 10% of workspaces on Tuesday morning`,
      createdAt: now - 1 * day,
      updatedAt: now - 2 * hour,
      type: NoteType.TASK,
      pinned: true,
      tags: ['release', 'checklist'],
    },
    {
      id: 'note-debounce-hook',
      title: 'useDebouncedValue TypeScript Hook',
      content: `import { useEffect, useState } from 'react';

export function useDebouncedValue<T>(value: T, delayMs = 200): T {
  const [debounced, setDebounced] = useState<T>(value);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setDebounced(value);
    }, delayMs);

    return () => window.clearTimeout(timer);
  }, [value, delayMs]);

  return debounced;
}`,
      createdAt: now - 2 * day,
      updatedAt: now - 5 * hour,
      type: NoteType.CODE,
      pinned: false,
      tags: ['typescript', 'react', 'snippets'],
    },
    {
      id: 'note-design-sync',
      title: 'Design System Sync — Sarah & Product Team',
      content: `Notes from weekly component review.

Typography & Hierarchy
- Keep metadata inline with subtle typographic separators rather than boxed badges.
- Use tabular numerals across all counts, timestamps, and analytics panels to eliminate layout shift.

Next Steps
- Share updated modal spacing specifications in Figma by Thursday.
- Audit mobile drawer touch targets to ensure minimum 44px hit areas.`,
      createdAt: now - 3 * day,
      updatedAt: now - 1 * day,
      type: NoteType.TEXT,
      pinned: false,
      tags: ['design-system', 'meetings'],
    },
    {
      id: 'note-idea-timeline',
      title: 'Contextual Backlinks & Document Outline',
      content: `Concept for helping heavy researchers connect notes without manual folder maintenance.

Core Flow
- Detect matching note titles or #tags as the user types and suggest lightweight inline links.
- Surface a subtle "Referenced by" footer at the bottom of any linked document.
- Keep the graph completely optional—never force users out of a linear writing workflow.`,
      createdAt: now - 4 * day,
      updatedAt: now - 2 * day,
      type: NoteType.IDEA,
      pinned: false,
      tags: ['product', 'knowledge-base'],
    },
    {
      id: 'note-sql-query',
      title: 'Active Workspace Retention Query',
      content: `WITH weekly_active AS (
  SELECT
    workspace_id,
    DATE_TRUNC('week', occurred_at) AS active_week
  FROM workspace_events
  WHERE event_type IN ('note_created', 'note_updated')
  GROUP BY 1, 2
)
SELECT
  active_week,
  COUNT(DISTINCT workspace_id) AS active_workspaces
FROM weekly_active
WHERE active_week >= NOW() - INTERVAL '12 weeks'
GROUP BY 1
ORDER BY 1 DESC;`,
      createdAt: now - 6 * day,
      updatedAt: now - 4 * day,
      type: NoteType.CODE,
      pinned: false,
      tags: ['sql', 'analytics'],
    },
    {
      id: 'note-sprint-tasks',
      title: 'Weekly Engineering Follow-ups',
      content: `- [x] Send updated API rate-limit documentation to partner team
- [ ] Pair with Alex on optimistic save conflict resolution
- [ ] Prepare 5-minute demo of Markdown export for Friday all-hands
- [ ] Clean up stale feature flags from Q3 experiments`,
      createdAt: now - 8 * day,
      updatedAt: now - 5 * day,
      type: NoteType.TASK,
      pinned: false,
      tags: ['engineering', 'sprint'],
    },
    {
      id: 'note-reading-list',
      title: 'Reading & Reference Notes',
      content: `Books and essays worth revisiting this quarter:

- Designing Data-Intensive Applications — Martin Kleppmann (Chapters 7 & 9 on transactions and consistency)
- The Timeless Way of Building — Christopher Alexander
- Staff Engineer: Leadership Beyond the Management Track — Will Larson
- Local-First Software: You Own Your Data, in spite of the Cloud — Ink & Switch`,
      createdAt: now - 11 * day,
      updatedAt: now - 9 * day,
      type: NoteType.IDEA,
      pinned: false,
      tags: ['reading', 'reference'],
    },
  ];
};

const loadInitialNotes = (): Note[] => {
  try {
    const saved = localStorage.getItem(STORAGE_KEY);
    if (saved) {
      const parsed = JSON.parse(saved);
      if (Array.isArray(parsed)) {
        return parsed.map((n) => ({
          id: String(n.id || `note-${Date.now()}`),
          title: typeof n.title === 'string' ? n.title : '',
          content: typeof n.content === 'string' ? n.content : '',
          createdAt: typeof n.createdAt === 'number' ? n.createdAt : Date.now(),
          updatedAt:
            typeof n.updatedAt === 'number'
              ? n.updatedAt
              : typeof n.createdAt === 'number'
                ? n.createdAt
                : Date.now(),
          type: Object.values(NoteType).includes(n.type) ? n.type : NoteType.TEXT,
          pinned: Boolean(n.pinned),
          tags: Array.isArray(n.tags) ? n.tags : [],
        }));
      }
    }
  } catch {
    // Fallback to clean seed workspace if storage is corrupted
  }
  return createSeedNotes();
};

const VIEW_LABELS: Record<WorkspaceView, string> = {
  all: 'All Notes',
  pinned: 'Pinned',
  recent: 'Last 7 Days',
  [NoteType.TEXT]: 'Notes',
  [NoteType.TASK]: 'Tasks',
  [NoteType.IDEA]: 'Ideas',
  [NoteType.CODE]: 'Code',
};

export default function App() {
  const [notes, setNotes] = useState<Note[]>(loadInitialNotes);
  const [activeView, setActiveView] = useState<WorkspaceView>('all');
  const [activeTag, setActiveTag] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [sortOrder, setSortOrder] = useState<SortOrder>('updated');
  const [selectedNoteId, setSelectedNoteId] = useState<string | null>(() => {
    const initial = loadInitialNotes();
    return initial[0]?.id ?? null;
  });

  const [isCaptureOpen, setIsCaptureOpen] = useState(false);
  const [isAiOpen, setIsAiOpen] = useState(false);
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [mobileShowEditor, setMobileShowEditor] = useState(false);
  const [isDark, setIsDark] = useState<boolean>(() => {
    try {
      return localStorage.getItem(THEME_KEY) === 'dark';
    } catch {
      return false;
    }
  });

  const searchInputRef = useRef<HTMLInputElement>(null);

  // Sync dark mode class on <html>
  useEffect(() => {
    document.documentElement.classList.toggle('dark', isDark);
    try {
      localStorage.setItem(THEME_KEY, isDark ? 'dark' : 'light');
    } catch {
      // Ignore storage errors
    }
  }, [isDark]);

  // Persist workspace notes
  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(notes));
    } catch {
      // Ignore storage errors
    }
  }, [notes]);

  // Global keyboard shortcuts
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setIsCaptureOpen((open) => !open);
        return;
      }

      const target = e.target as HTMLElement | null;
      const isTyping =
        target?.tagName === 'INPUT' ||
        target?.tagName === 'TEXTAREA' ||
        target?.tagName === 'SELECT' ||
        target?.isContentEditable;

      if (isTyping || isCaptureOpen) return;

      if (e.key === '/') {
        e.preventDefault();
        searchInputRef.current?.focus();
      } else if (e.key.toLowerCase() === 'n' && !e.metaKey && !e.ctrlKey && !e.altKey) {
        e.preventDefault();
        handleCreateBlankNote();
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isCaptureOpen, activeView, activeTag]);

  // Derived counts & tag index
  const counts = useMemo(() => {
    const sevenDaysAgo = Date.now() - 7 * 24 * 3600 * 1000;
    const byType: Record<NoteType, number> = {
      [NoteType.TEXT]: 0,
      [NoteType.TASK]: 0,
      [NoteType.IDEA]: 0,
      [NoteType.CODE]: 0,
    };
    let pinned = 0;
    let recent = 0;

    for (const note of notes) {
      byType[note.type] += 1;
      if (note.pinned) pinned += 1;
      if ((note.updatedAt || note.createdAt) >= sevenDaysAgo) recent += 1;
    }

    return { all: notes.length, pinned, recent, byType };
  }, [notes]);

  const tagsIndex = useMemo(() => {
    const map = new Map<string, number>();
    for (const note of notes) {
      for (const tag of note.tags) {
        map.set(tag, (map.get(tag) || 0) + 1);
      }
    }
    return Array.from(map.entries())
      .map(([name, count]) => ({ name, count }))
      .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
  }, [notes]);

  // Filtered and sorted notes for the middle list
  const visibleNotes = useMemo(() => {
    const sevenDaysAgo = Date.now() - 7 * 24 * 3600 * 1000;
    const q = searchQuery.trim().toLowerCase();

    const filtered = notes.filter((note) => {
      if (activeTag) {
        if (!note.tags.includes(activeTag)) return false;
      } else if (activeView === 'pinned') {
        if (!note.pinned) return false;
      } else if (activeView === 'recent') {
        if ((note.updatedAt || note.createdAt) < sevenDaysAgo) return false;
      } else if (activeView !== 'all') {
        if (note.type !== activeView) return false;
      }

      if (!q) return true;
      return (
        note.title.toLowerCase().includes(q) ||
        note.content.toLowerCase().includes(q) ||
        note.tags.some((t) => t.toLowerCase().includes(q))
      );
    });

    return [...filtered].sort((a, b) => {
      if (activeView === 'all' && !activeTag && sortOrder === 'updated') {
        if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
      }
      if (sortOrder === 'title') {
        return (a.title || 'Untitled').localeCompare(b.title || 'Untitled');
      }
      if (sortOrder === 'created') {
        return b.createdAt - a.createdAt;
      }
      return (b.updatedAt || b.createdAt) - (a.updatedAt || a.createdAt);
    });
  }, [notes, activeView, activeTag, searchQuery, sortOrder]);

  const selectedNote = useMemo(
    () => notes.find((n) => n.id === selectedNoteId) ?? null,
    [notes, selectedNoteId]
  );

  // Keep selection sensible if current note is deleted or list changes
  useEffect(() => {
    if (selectedNoteId && !notes.some((n) => n.id === selectedNoteId)) {
      setSelectedNoteId(visibleNotes[0]?.id ?? null);
    }
  }, [notes, selectedNoteId, visibleNotes]);

  // Actions
  const handleCreateBlankNote = () => {
    const now = Date.now();
    const initialType: NoteType =
      activeView === NoteType.TASK ||
      activeView === NoteType.IDEA ||
      activeView === NoteType.CODE ||
      activeView === NoteType.TEXT
        ? activeView
        : NoteType.TEXT;

    const newNote: Note = {
      id: `note-${now}`,
      title: '',
      content: '',
      createdAt: now,
      updatedAt: now,
      type: initialType,
      pinned: activeView === 'pinned',
      tags: activeTag ? [activeTag] : [],
    };
    setNotes((prev) => [newNote, ...prev]);
    setSelectedNoteId(newNote.id);
    setMobileShowEditor(true);
  };

  const handleQuickCaptureSave = (
    title: string,
    content: string,
    type: NoteType,
    tags: string[]
  ) => {
    const now = Date.now();
    const newNote: Note = {
      id: `note-${now}`,
      title,
      content,
      createdAt: now,
      updatedAt: now,
      type,
      pinned: false,
      tags,
    };
    setNotes((prev) => [newNote, ...prev]);
    setActiveTag(null);
    setActiveView('all');
    setSearchQuery('');
    setSelectedNoteId(newNote.id);
    setMobileShowEditor(true);
  };

  const handleUpdateNote = (
    id: string,
    patch: Partial<Pick<Note, 'title' | 'content' | 'type' | 'tags'>>
  ) => {
    setNotes((prev) =>
      prev.map((n) => (n.id === id ? { ...n, ...patch, updatedAt: Date.now() } : n))
    );
  };

  const handleTogglePin = (id: string) => {
    setNotes((prev) => prev.map((n) => (n.id === id ? { ...n, pinned: !n.pinned } : n)));
  };

  const handleDeleteNote = (id: string) => {
    const currentIndex = visibleNotes.findIndex((n) => n.id === id);
    const nextNote = visibleNotes[currentIndex + 1] ?? visibleNotes[currentIndex - 1] ?? null;
    setNotes((prev) => prev.filter((n) => n.id !== id));
    setSelectedNoteId(nextNote?.id ?? null);
    if (!nextNote) setMobileShowEditor(false);
  };

  const handleSelectNote = (note: Note) => {
    setSelectedNoteId(note.id);
    setMobileShowEditor(true);
  };

  const currentHeading = activeTag ? `#${activeTag}` : VIEW_LABELS[activeView];

  return (
    <div className="h-screen w-full flex overflow-hidden bg-white dark:bg-[#0B0F17] text-slate-900 dark:text-slate-100">
      {/* Left Navigation Sidebar */}
      <Sidebar
        activeView={activeView}
        activeTag={activeTag}
        onSelectView={(view) => {
          setActiveView(view);
          setMobileShowEditor(false);
        }}
        onSelectTag={(tag) => {
          setActiveTag(tag);
          setMobileShowEditor(false);
        }}
        counts={counts}
        tags={tagsIndex}
        onQuickCapture={() => setIsCaptureOpen(true)}
        onNewNote={handleCreateBlankNote}
        onOpenAi={() => setIsAiOpen(true)}
        isDark={isDark}
        onToggleTheme={() => setIsDark((prev) => !prev)}
        mobileOpen={mobileNavOpen}
        onCloseMobile={() => setMobileNavOpen(false)}
      />

      {/* Middle Note List Pane */}
      <section
        aria-label="Notes list"
        className={`${
          mobileShowEditor ? 'hidden md:flex' : 'flex'
        } flex-col w-full md:w-[320px] xl:w-[348px] shrink-0 h-full bg-[#FCFDFE] dark:bg-[#0D1320] border-r border-slate-200 dark:border-slate-800/90`}
      >
        {/* List Header */}
        <div className="h-14 px-4 border-b border-slate-200/80 dark:border-slate-800/80 flex items-center justify-between gap-2 shrink-0">
          <div className="flex items-center gap-2 min-w-0">
            <button
              type="button"
              onClick={() => setMobileNavOpen(true)}
              aria-label="Open navigation menu"
              className="lg:hidden p-1.5 -ml-1.5 rounded-md text-slate-500 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100 hover:bg-slate-200/60 dark:hover:bg-slate-800 transition-colors shrink-0"
            >
              <Menu size={18} />
            </button>
            <h1 className="font-heading text-sm font-semibold text-slate-900 dark:text-slate-100 truncate">
              {currentHeading}
            </h1>
            <span className="font-mono text-xs text-slate-400 dark:text-slate-500 tabular-nums shrink-0">
              {visibleNotes.length}
            </span>
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            <label className="relative inline-flex items-center text-slate-500 dark:text-slate-400">
              <SlidersHorizontal size={12} className="pointer-events-none mr-1" />
              <select
                aria-label="Sort notes"
                value={sortOrder}
                onChange={(e) => setSortOrder(e.target.value as SortOrder)}
                className="bg-transparent text-xs font-medium text-slate-600 dark:text-slate-300 focus:outline-none cursor-pointer pr-1"
              >
                <option value="updated" className="bg-white dark:bg-slate-900">
                  Updated
                </option>
                <option value="created" className="bg-white dark:bg-slate-900">
                  Created
                </option>
                <option value="title" className="bg-white dark:bg-slate-900">
                  Title
                </option>
              </select>
            </label>

            <button
              type="button"
              onClick={handleCreateBlankNote}
              aria-label="Create new note"
              title="New Note"
              className="md:hidden p-1.5 rounded-md bg-slate-900 dark:bg-slate-100 text-white dark:text-slate-900"
            >
              <Plus size={15} />
            </button>
          </div>
        </div>

        {/* Search Input */}
        <div className="px-3 py-2.5 border-b border-slate-200/75 dark:border-slate-800/75 shrink-0">
          <div className="relative">
            <Search
              size={14}
              className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400 dark:text-slate-500 pointer-events-none"
            />
            <input
              ref={searchInputRef}
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search notes..."
              aria-label="Search notes"
              className="w-full bg-slate-100/80 dark:bg-slate-900/90 border border-transparent focus:border-slate-300 dark:focus:border-slate-700 focus:bg-white dark:focus:bg-slate-900 rounded-lg py-1.5 pl-8 pr-8 text-xs text-slate-900 dark:text-slate-100 placeholder-slate-400 dark:placeholder-slate-500 focus:outline-none transition-colors"
            />
            {searchQuery ? (
              <button
                type="button"
                onClick={() => setSearchQuery('')}
                aria-label="Clear search"
                className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-700 dark:hover:text-slate-200"
              >
                <X size={13} />
              </button>
            ) : (
              <span className="hidden sm:inline absolute right-2.5 top-1/2 -translate-y-1/2 font-mono text-[10px] text-slate-400 dark:text-slate-600 pointer-events-none">
                /
              </span>
            )}
          </div>
        </div>

        {/* Notes Feed */}
        <div className="flex-1 overflow-y-auto">
          {visibleNotes.length === 0 ? (
            <div className="px-6 py-14 text-center">
              <p className="font-heading text-sm font-medium text-slate-700 dark:text-slate-300 mb-1">
                {searchQuery ? 'No matching notes' : 'Nothing here yet'}
              </p>
              <p className="text-xs text-slate-500 dark:text-slate-400 mb-4 leading-relaxed">
                {searchQuery
                  ? `No entries matched "${searchQuery}".`
                  : 'Create a note to capture ideas, checklists, or snippets in this view.'}
              </p>
              {searchQuery ? (
                <button
                  type="button"
                  onClick={() => setSearchQuery('')}
                  className="px-3.5 py-1.5 rounded-md border border-slate-200 dark:border-slate-700 text-xs font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors"
                >
                  Clear search
                </button>
              ) : (
                <button
                  type="button"
                  onClick={handleCreateBlankNote}
                  className="px-3.5 py-1.5 rounded-md bg-slate-900 dark:bg-slate-100 text-white dark:text-slate-900 text-xs font-medium hover:bg-slate-800 dark:hover:bg-white transition-colors"
                >
                  Create Note
                </button>
              )}
            </div>
          ) : (
            <div>
              {visibleNotes.map((note) => (
                <NoteCard
                  key={note.id}
                  note={note}
                  isSelected={note.id === selectedNoteId}
                  onSelect={handleSelectNote}
                />
              ))}
            </div>
          )}
        </div>
      </section>

      {/* Right Document Editor Canvas */}
      <main
        className={`${
          mobileShowEditor ? 'flex' : 'hidden md:flex'
        } flex-1 h-full min-w-0`}
      >
        <NoteEditor
          note={selectedNote}
          breadcrumbSection={currentHeading}
          onUpdate={handleUpdateNote}
          onTogglePin={handleTogglePin}
          onDelete={handleDeleteNote}
          onCreateNew={handleCreateBlankNote}
          onQuickCapture={() => setIsCaptureOpen(true)}
          onOpenAi={() => setIsAiOpen(true)}
          onBackToList={() => setMobileShowEditor(false)}
        />
      </main>

      {/* Quick Capture Command Dialog */}
      <CaptureModal
        isOpen={isCaptureOpen}
        onClose={() => setIsCaptureOpen(false)}
        onSave={handleQuickCaptureSave}
      />

      {/* Slide-Over AI Assistant */}
      <AiSidebar isOpen={isAiOpen} onClose={() => setIsAiOpen(false)} notes={notes} />
    </div>
  );
}
