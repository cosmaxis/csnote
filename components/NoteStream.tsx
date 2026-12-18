import React, { useState } from 'react';
import {
  Search,
  X,
  Pin,
  Shield,
  ShieldCheck,
  Sparkles,
  Clock,
  SlidersHorizontal,
  Plus,
  GripVertical,
  Copy,
  Share2,
  Trash2,
  FolderOpen,
} from 'lucide-react';
import { ALL_CATEGORIES, Note, NoteCategory, SearchHit, SearchSegment, SortOrder } from '../types';
import { getSuggestedSearchOperators } from '../core/lattisSearch';
import { CategoryIcon } from './BrandIcons';
import { ContextMenu, ContextMenuState } from './ContextMenu';

interface NoteStreamProps {
  heading: string;
  query: string;
  onQueryChange: (q: string) => void;
  sortOrder: SortOrder;
  onSortOrderChange: (sort: SortOrder) => void;
  hits: SearchHit[];
  elapsedMs: number;
  selectedNoteId: string | null;
  onSelectNote: (id: string) => void;
  onReorderNote: (draggedId: string, targetId: string) => void;
  onTogglePinNote: (note: Note) => void;
  onMoveNoteCategory: (noteId: string, category: NoteCategory) => void;
  onSealNote: (note: Note) => void;
  onShareNote: (note: Note) => void;
  onDeleteNote: (id: string) => void;
  onCopyNote?: (note: Note) => void;
  aiEnabled: boolean;
  onOpenCommandSearch: () => void;
  onOpenCapture: () => void;
  activeTag: string | null;
  onClearTag: () => void;
}

export const HighlightedSegments: React.FC<{ segments: SearchSegment[] }> = ({ segments }) => (
  <>
    {segments.map((seg, idx) =>
      seg.matched ? (
        <mark key={idx} className="lattis-hit">
          {seg.text}
        </mark>
      ) : (
        <React.Fragment key={idx}>{seg.text}</React.Fragment>
      )
    )}
  </>
);

export function formatRelativeTime(timestamp: number): string {
  const diffSec = Math.max(1, Math.floor((Date.now() - timestamp) / 1000));
  if (diffSec < 60) return 'just now';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDay = Math.floor(diffHr / 24);
  if (diffDay < 30) return `${diffDay}d ago`;
  return new Date(timestamp).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

export const NoteStream: React.FC<NoteStreamProps> = ({
  heading,
  query,
  onQueryChange,
  sortOrder,
  onSortOrderChange,
  hits,
  elapsedMs,
  selectedNoteId,
  onSelectNote,
  onReorderNote,
  onTogglePinNote,
  onMoveNoteCategory,
  onSealNote,
  onShareNote,
  onDeleteNote,
  onCopyNote,
  aiEnabled,
  onOpenCommandSearch,
  onOpenCapture,
  activeTag,
  onClearTag,
}) => {
  const operators = getSuggestedSearchOperators();
  const [draggingId, setDraggingId] = useState<string | null>(null);
  const [dragOverId, setDragOverId] = useState<string | null>(null);
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);

  const openNoteContextMenu = (e: React.MouseEvent, note: Note) => {
    e.preventDefault();
    e.stopPropagation();

    const moveTargets = ALL_CATEGORIES.filter((cat) => cat !== note.category).slice(0, 5);

    setContextMenu({
      x: e.clientX,
      y: e.clientY,
      header: note.title || 'Untitled Note',
      items: [
        {
          id: 'open',
          label: 'Open Note',
          icon: <FolderOpen className="w-3.5 h-3.5 text-[var(--accent)]" />,
          onSelect: () => onSelectNote(note.id),
        },
        {
          id: 'pin',
          label: note.pinned ? 'Unpin Note' : 'Pin Note',
          icon: <Pin className="w-3.5 h-3.5 text-[var(--accent)]" />,
          onSelect: () => onTogglePinNote(note),
        },
        {
          id: 'seal',
          label: note.security.sealed ? 'Re-encrypt (PQ Seal)' : 'Encrypt (PQ Seal)',
          icon: note.security.sealed ? (
            <ShieldCheck className="w-3.5 h-3.5 text-[var(--status-success)]" />
          ) : (
            <Shield className="w-3.5 h-3.5 text-[var(--status-success)]" />
          ),
          tone: 'success',
          onSelect: () => onSealNote(note),
        },
        {
          id: 'share',
          label: 'Share with 6-digit OTP',
          icon: <Share2 className="w-3.5 h-3.5 text-[var(--accent)]" />,
          onSelect: () => onShareNote(note),
        },
        {
          id: 'copy',
          label: 'Copy Markdown',
          icon: <Copy className="w-3.5 h-3.5 text-[var(--content-secondary)]" />,
          onSelect: () => onCopyNote?.(note),
        },
        ...moveTargets.map((cat, idx) => ({
          id: `move-${cat}`,
          label: `Move to ${cat}`,
          icon: <CategoryIcon category={cat} size={14} />,
          dividerBefore: idx === 0,
          onSelect: () => onMoveNoteCategory(note.id, cat),
        })),
        {
          id: 'delete',
          label: 'Delete Note',
          icon: <Trash2 className="w-3.5 h-3.5" />,
          tone: 'danger',
          dividerBefore: true,
          disabled: note.security.locked,
          onSelect: () => onDeleteNote(note.id),
        },
      ],
    });
  };

  return (
    <section
      aria-label="Notes list and search"
      className="flex flex-col h-full bg-[var(--surface-base)] border-r border-[var(--border-subtle)]"
    >
      {/* Stream Header & Instant Lattis Search Input */}
      <div className="px-4 pt-3.5 pb-3 border-b border-[var(--border-subtle)] space-y-2.5 shrink-0">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <h1 className="font-display font-semibold text-base tracking-tight truncate">
              {heading}
            </h1>
            {activeTag && (
              <button
                type="button"
                onClick={onClearTag}
                className="inline-flex items-center gap-1 text-xs text-[var(--accent)] hover:underline whitespace-nowrap shrink-0 cursor-pointer"
                aria-label={`Clear tag filter ${activeTag}`}
              >
                #{activeTag}
                <X className="w-3 h-3" />
              </button>
            )}
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            <SlidersHorizontal
              className="w-3.5 h-3.5 text-[var(--content-tertiary)]"
              aria-hidden="true"
            />
            <label htmlFor="note-sort-select" className="sr-only">
              Sort notes
            </label>
            <select
              id="note-sort-select"
              value={sortOrder}
              onChange={(e) => onSortOrderChange(e.target.value as SortOrder)}
              className="bg-transparent text-xs text-[var(--content-secondary)] hover:text-[var(--content-primary)] focus:outline-none cursor-pointer"
            >
              <option value="updated" className="bg-[var(--surface-raised)] text-[var(--content-primary)]">
                Recent
              </option>
              <option value="manual" className="bg-[var(--surface-raised)] text-[var(--content-primary)]">
                Custom Order
              </option>
              <option value="created" className="bg-[var(--surface-raised)] text-[var(--content-primary)]">
                Newest
              </option>
              <option value="title" className="bg-[var(--surface-raised)] text-[var(--content-primary)]">
                Title A–Z
              </option>
            </select>
          </div>
        </div>

        {/* Instant Search Input */}
        <div className="relative">
          <Search
            className="w-4 h-4 text-[var(--content-tertiary)] absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none"
            aria-hidden="true"
          />
          <input
            type="search"
            value={query}
            onChange={(e) => onQueryChange(e.target.value)}
            placeholder="Search notes, typos, or operators…"
            aria-label="Search notes"
            className="w-full h-10 pl-9 pr-16 rounded-lg bg-[var(--surface-default)] border border-[var(--border-default)] focus:border-[var(--accent)] text-sm text-[var(--content-primary)] placeholder:text-[var(--content-tertiary)] transition-colors"
          />
          <div className="absolute right-2 top-1/2 -translate-y-1/2 flex items-center gap-1">
            {query ? (
              <button
                type="button"
                onClick={() => onQueryChange('')}
                aria-label="Clear search query"
                className="w-7 h-7 rounded-md flex items-center justify-center text-[var(--content-tertiary)] hover:text-[var(--content-primary)] hover:bg-[var(--surface-overlay)] cursor-pointer"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            ) : (
              <button
                type="button"
                onClick={onOpenCommandSearch}
                aria-label="Open command search palette"
                className="px-1.5 py-0.5 rounded bg-[var(--surface-raised)] border border-[var(--border-subtle)] font-mono text-[11px] text-[var(--content-tertiary)] hover:text-[var(--content-primary)] cursor-pointer"
              >
                ⌘K
              </button>
            )}
          </div>
        </div>

        {/* Clean Stacked Status + Wrapped Quick Filters (Zero Horizontal Scrollbar!) */}
        <div className="space-y-1.5">
          <div className="flex items-center justify-between gap-2 text-[11px] text-[var(--content-tertiary)]">
            <span className="font-mono tabular-nums truncate">
              {hits.length} {hits.length === 1 ? 'note' : 'notes'}
              {query.trim() ? ` · ${elapsedMs.toFixed(2)}ms` : ' · Drag or right-click'}
            </span>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            {operators.slice(0, 3).map((op) => {
              const active = query.toLowerCase().includes(op.syntax);
              return (
                <button
                  key={op.syntax}
                  type="button"
                  onClick={() =>
                    onQueryChange(
                      active
                        ? query.replace(new RegExp(op.syntax, 'gi'), '').trim()
                        : `${query.trim()} ${op.syntax}`.trim()
                    )
                  }
                  className={`font-mono text-[11px] px-2 py-0.5 rounded-md border transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                    active
                      ? 'bg-[var(--accent-muted)] border-[var(--accent)]/40 text-[var(--accent)]'
                      : 'bg-[var(--surface-default)] border-[var(--border-subtle)] hover:bg-[var(--surface-raised)] text-[var(--content-tertiary)] hover:text-[var(--content-primary)]'
                  }`}
                >
                  {op.syntax}
                </button>
              );
            })}
          </div>
        </div>
      </div>

      {/* Note List Stream (Draggable + Right-Click Context Menu) */}
      <div className="flex-1 overflow-y-auto divide-y divide-[var(--border-subtle)]">
        {hits.length === 0 ? (
          <div className="px-6 py-14 text-center space-y-3">
            <p className="font-display text-sm font-medium text-[var(--content-primary)]">
              {query.trim() ? 'No matching notes found' : 'No notes in this view yet'}
            </p>
            <p className="text-xs text-[var(--content-secondary)] leading-relaxed max-w-[260px] mx-auto">
              {query.trim()
                ? 'Try removing an operator filter or search with a shorter phrase.'
                : 'Capture a raw thought or drag any note into this category from the sidebar.'}
            </p>
            <div className="pt-1 flex items-center justify-center gap-2">
              {query.trim() ? (
                <button
                  type="button"
                  onClick={() => onQueryChange('')}
                  className="px-3 py-1.5 rounded-lg text-xs font-medium bg-[var(--surface-raised)] hover:bg-[var(--surface-overlay)] border border-[var(--border-default)] text-[var(--content-primary)] cursor-pointer"
                >
                  Clear search
                </button>
              ) : (
                <button
                  type="button"
                  onClick={onOpenCapture}
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg text-xs font-medium bg-[var(--accent)] hover:bg-[var(--accent-hover)] text-[var(--content-on-accent)] cursor-pointer"
                >
                  <Plus className="w-3.5 h-3.5" />
                  Capture Thought
                </button>
              )}
            </div>
          </div>
        ) : (
          hits.map((hit) => {
            const { note } = hit;
            const isSelected = note.id === selectedNoteId;
            const isDropOver = dragOverId === note.id && draggingId !== note.id;

            return (
              <div
                key={note.id}
                draggable
                onContextMenu={(e) => openNoteContextMenu(e, note)}
                onDragStart={(e) => {
                  e.dataTransfer.setData('text/lattis-note-id', note.id);
                  e.dataTransfer.effectAllowed = 'move';
                  setDraggingId(note.id);
                }}
                onDragEnd={() => {
                  setDraggingId(null);
                  setDragOverId(null);
                }}
                onDragOver={(e) => {
                  if (e.dataTransfer.types.includes('text/lattis-note-id')) {
                    e.preventDefault();
                    e.dataTransfer.dropEffect = 'move';
                    if (dragOverId !== note.id) setDragOverId(note.id);
                  }
                }}
                onDragLeave={() => {
                  if (dragOverId === note.id) setDragOverId(null);
                }}
                onDrop={(e) => {
                  e.preventDefault();
                  const sourceId = e.dataTransfer.getData('text/lattis-note-id');
                  setDragOverId(null);
                  setDraggingId(null);
                  if (sourceId && sourceId !== note.id) {
                    onReorderNote(sourceId, note.id);
                  }
                }}
                className={`relative group transition-all ${
                  draggingId === note.id ? 'opacity-45' : ''
                } ${isDropOver ? 'ring-2 ring-inset ring-[var(--accent)] bg-[var(--accent-muted)]/30' : ''}`}
              >
                <button
                  type="button"
                  onClick={() => onSelectNote(note.id)}
                  className={`w-full text-left px-3.5 py-3.5 transition-colors cursor-pointer flex items-start gap-2 ${
                    isSelected
                      ? 'bg-[var(--surface-raised)]'
                      : 'hover:bg-[var(--surface-default)]'
                  }`}
                >
                  <GripVertical
                    size={14}
                    className="mt-0.5 shrink-0 text-[var(--content-tertiary)] opacity-40 group-hover:opacity-100 cursor-grab transition-opacity"
                    aria-hidden="true"
                  />

                  <div className="min-w-0 flex-1">
                    <div className="flex items-start justify-between gap-2">
                      <h2
                        className={`font-display text-[13.5px] leading-snug line-clamp-1 ${
                          isSelected
                            ? 'font-semibold text-[var(--content-primary)]'
                            : 'font-medium text-[var(--content-primary)]'
                        }`}
                      >
                        <HighlightedSegments segments={hit.titleSegments} />
                      </h2>
                      <div className="flex items-center gap-1.5 shrink-0 pt-0.5">
                        {note.pinned && (
                          <Pin className="w-3 h-3 text-[var(--accent)]" aria-label="Pinned" />
                        )}
                        {note.security.sealed && (
                          <ShieldCheck
                            className="w-3.5 h-3.5 text-[var(--status-success)]"
                            aria-label="PQ Sealed"
                          />
                        )}
                        {aiEnabled && note.aiStatus === 'pending_review' && (
                          <Sparkles
                            className="w-3.5 h-3.5 text-[var(--accent)]"
                            aria-label="Pending AI Review"
                          />
                        )}
                      </div>
                    </div>

                    <p className="mt-1 text-[12.5px] leading-relaxed text-[var(--content-secondary)] line-clamp-2">
                      <HighlightedSegments segments={hit.snippetSegments} />
                    </p>

                    <div className="mt-2 flex items-center flex-wrap gap-x-1.5 gap-y-0.5 text-[11px] text-[var(--content-tertiary)]">
                      <span className="inline-flex items-center gap-1 text-[var(--content-secondary)]">
                        <CategoryIcon category={note.category} size={11} />
                        <span>{note.category}</span>
                      </span>
                      <span aria-hidden="true">·</span>
                      <span className="inline-flex items-center gap-1 font-mono tabular-nums">
                        <Clock className="w-2.5 h-2.5" aria-hidden="true" />
                        {formatRelativeTime(note.updatedAt)}
                      </span>
                      {aiEnabled && note.aiStatus === 'pending_review' && (
                        <>
                          <span aria-hidden="true">·</span>
                          <span className="text-[var(--accent)]">Review ready</span>
                        </>
                      )}
                      {note.aiStatus === 'raw' && (
                        <>
                          <span aria-hidden="true">·</span>
                          <span className="text-[var(--status-warning)]">Raw draft</span>
                        </>
                      )}
                      {hit.fuzzyMatched && query.trim() && (
                        <>
                          <span aria-hidden="true">·</span>
                          <span className="font-mono text-[var(--accent)]">fuzzy</span>
                        </>
                      )}
                    </div>
                  </div>
                </button>
              </div>
            );
          })
        )}
      </div>

      {/* Right-Click Context Menu for Note Cards */}
      <ContextMenu menu={contextMenu} onClose={() => setContextMenu(null)} />
    </section>
  );
};
