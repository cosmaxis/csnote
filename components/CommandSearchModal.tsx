import React, { useState, useEffect, useRef } from 'react';
import {
  Search,
  Sparkles,
  X,
  CornerDownLeft,
  ShieldCheck,
  Pin,
  Loader2,
  AlertCircle,
} from 'lucide-react';
import { AiAskResponse, Note, SearchQueryResult } from '../types';
import { getSuggestedSearchOperators } from '../core/lattisSearch';
import { HighlightedSegments, formatRelativeTime } from './NoteStream';
import { CategoryIcon } from './BrandIcons';

interface CommandSearchModalProps {
  open: boolean;
  onClose: () => void;
  searchResult: (query: string) => SearchQueryResult;
  onSelectNote: (noteId: string) => void;
  notes: Note[];
  aiEnabled: boolean;
  onAskWorkspaceAi: (question: string) => Promise<AiAskResponse | null>;
  onOpenAiSetup?: () => void;
}

export const CommandSearchModal: React.FC<CommandSearchModalProps> = ({
  open,
  onClose,
  searchResult,
  onSelectNote,
  notes,
  aiEnabled,
  onAskWorkspaceAi,
  onOpenAiSetup,
}) => {
  const [mode, setMode] = useState<'search' | 'ask'>('search');
  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const [aiLoading, setAiLoading] = useState(false);
  const [aiError, setAiError] = useState<string | null>(null);
  const [aiAnswer, setAiAnswer] = useState<AiAskResponse | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!aiEnabled && mode === 'ask') {
      setMode('search');
    }
  }, [aiEnabled, mode]);

  const operators = getSuggestedSearchOperators();
  const result = open && mode === 'search' ? searchResult(query) : null;
  const hits = result?.hits ?? [];

  useEffect(() => {
    if (open) {
      setActiveIndex(0);
      window.setTimeout(() => inputRef.current?.focus(), 30);
    }
  }, [open, mode]);

  useEffect(() => {
    setActiveIndex(0);
  }, [query]);

  if (!open) return null;

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      onClose();
      return;
    }
    if (mode === 'search' && hits.length > 0) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setActiveIndex((prev) => (prev + 1) % hits.length);
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        setActiveIndex((prev) => (prev - 1 + hits.length) % hits.length);
      } else if (e.key === 'Enter') {
        e.preventDefault();
        const chosen = hits[activeIndex];
        if (chosen) {
          onSelectNote(chosen.note.id);
          onClose();
        }
      }
    }
  };

  const handleAskSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = query.trim();
    if (!trimmed || !aiEnabled) return;
    setAiLoading(true);
    setAiError(null);
    try {
      const response = await onAskWorkspaceAi(trimmed);
      if (response) setAiAnswer(response);
    } catch (err: unknown) {
      setAiError(err instanceof Error ? err.message : 'Unable to reach workspace AI.');
    } finally {
      setAiLoading(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center pt-[8vh] px-3 sm:px-4 bg-black/70 backdrop-blur-xs"
      role="dialog"
      aria-modal="true"
      aria-label="Lattis Command Search and Workspace AI"
      onClick={onClose}
      onKeyDown={handleKeyDown}
    >
      <div
        className="w-full max-w-2xl rounded-2xl bg-[var(--surface-default)] border border-[var(--border-default)] cosmaxis-edge shadow-2xl overflow-hidden flex flex-col max-h-[78vh]"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Mode Switcher & Search Input */}
        <div className="px-4 pt-3.5 pb-3 border-b border-[var(--border-subtle)] space-y-3">
          <div className="flex items-center justify-between gap-2">
            <div
              role="tablist"
              aria-label="Search mode"
              className="inline-flex items-center p-0.5 rounded-lg bg-[var(--surface-base)] border border-[var(--border-subtle)]"
            >
              <button
                type="button"
                role="tab"
                aria-selected={mode === 'search'}
                onClick={() => setMode('search')}
                className={`px-3 py-1 rounded-md text-xs font-medium inline-flex items-center gap-1.5 transition-colors cursor-pointer ${
                  mode === 'search'
                    ? 'bg-[var(--surface-raised)] text-[var(--content-primary)]'
                    : 'text-[var(--content-tertiary)] hover:text-[var(--content-primary)]'
                }`}
              >
                <Search className="w-3.5 h-3.5 text-[var(--accent)]" />
                Lattis Instant Search
              </button>
              {aiEnabled && (
                <button
                  type="button"
                  role="tab"
                  aria-selected={mode === 'ask'}
                  onClick={() => setMode('ask')}
                  className={`px-3 py-1 rounded-md text-xs font-medium inline-flex items-center gap-1.5 transition-colors cursor-pointer ${
                    mode === 'ask'
                      ? 'bg-[var(--surface-raised)] text-[var(--content-primary)]'
                      : 'text-[var(--content-tertiary)] hover:text-[var(--content-primary)]'
                  }`}
                >
                  <Sparkles className="w-3.5 h-3.5 text-[var(--accent)]" />
                  Ask Workspace AI
                </button>
              )}
            </div>

            <button
              type="button"
              onClick={onClose}
              aria-label="Close search palette"
              className="w-8 h-8 rounded-lg flex items-center justify-center text-[var(--content-secondary)] hover:text-[var(--content-primary)] hover:bg-[var(--surface-raised)] cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          </div>

          {mode === 'search' ? (
            <div className="relative flex items-center">
              <Search className="w-4 h-4 text-[var(--accent)] absolute left-3 pointer-events-none" />
              <input
                ref={inputRef}
                type="search"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Search titles, content, typos, or operators (e.g. gatewy cat:architecture)…"
                aria-label="Command search query"
                className="w-full h-11 pl-10 pr-24 rounded-xl bg-[var(--surface-base)] border border-[var(--border-default)] focus:border-[var(--accent)] text-sm text-[var(--content-primary)] placeholder:text-[var(--content-tertiary)]"
              />
              {result && (
                <span className="absolute right-3 font-mono text-[11px] tabular-nums text-[var(--content-tertiary)] pointer-events-none">
                  {result.elapsedMs.toFixed(2)}ms
                </span>
              )}
            </div>
          ) : (
            <form onSubmit={handleAskSubmit} className="flex items-center gap-2">
              <input
                ref={inputRef}
                type="text"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Ask a question across all your notes (e.g. What is our p95 sync latency target?)…"
                aria-label="Ask workspace AI question"
                className="flex-1 h-11 px-3.5 rounded-xl bg-[var(--surface-base)] border border-[var(--border-default)] focus:border-[var(--accent)] text-sm text-[var(--content-primary)] placeholder:text-[var(--content-tertiary)]"
              />
              <button
                type="submit"
                disabled={aiLoading || !query.trim()}
                className="h-11 px-4 rounded-xl bg-[var(--accent)] hover:bg-[var(--accent-hover)] text-[var(--content-on-accent)] text-xs font-semibold inline-flex items-center gap-1.5 disabled:opacity-50 cursor-pointer whitespace-nowrap"
              >
                {aiLoading ? <Loader2 className="w-4 h-4 animate-spin" /> : <Sparkles className="w-4 h-4" />}
                Ask
              </button>
            </form>
          )}

          {mode === 'search' && (
            <div className="flex items-center gap-1.5 overflow-x-auto pb-0.5">
              <span className="text-[11px] text-[var(--content-tertiary)] shrink-0">Operators:</span>
              {operators.map((op) => (
                <button
                  key={op.syntax}
                  type="button"
                  onClick={() =>
                    setQuery((prev) =>
                      prev.toLowerCase().includes(op.syntax)
                        ? prev.replace(new RegExp(op.syntax, 'gi'), '').trim()
                        : `${prev.trim()} ${op.syntax}`.trim()
                    )
                  }
                  className="font-mono text-[11px] px-2 py-0.5 rounded bg-[var(--surface-raised)] hover:bg-[var(--surface-overlay)] text-[var(--content-secondary)] hover:text-[var(--accent)] transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                >
                  {op.syntax}
                </button>
              ))}
            </div>
          )}
        </div>

        {/* Body Results */}
        <div className="flex-1 overflow-y-auto">
          {mode === 'search' ? (
            hits.length === 0 ? (
              <div className="py-12 px-6 text-center text-xs text-[var(--content-secondary)]">
                No notes matched <span className="font-mono text-[var(--content-primary)]">{query}</span>. Try a broader term or remove an operator.
              </div>
            ) : (
              <div className="divide-y divide-[var(--border-subtle)]">
                {hits.map((hit, idx) => {
                  const active = idx === activeIndex;
                  return (
                    <button
                      key={hit.note.id}
                      type="button"
                      onMouseEnter={() => setActiveIndex(idx)}
                      onClick={() => {
                        onSelectNote(hit.note.id);
                        onClose();
                      }}
                      className={`w-full text-left px-4 py-3.5 transition-colors cursor-pointer flex items-start justify-between gap-3 ${
                        active ? 'bg-[var(--surface-raised)]' : 'hover:bg-[var(--surface-raised)]/50'
                      }`}
                    >
                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="flex items-center gap-2">
                          <CategoryIcon category={hit.note.category} size={13} />
                          <span className="font-display text-sm font-medium text-[var(--content-primary)] truncate">
                            <HighlightedSegments segments={hit.titleSegments} />
                          </span>
                          {hit.note.pinned && <Pin className="w-3 h-3 text-[var(--accent)] shrink-0" />}
                          {hit.note.security.sealed && (
                            <ShieldCheck className="w-3.5 h-3.5 text-[var(--status-success)] shrink-0" />
                          )}
                        </div>
                        <p className="text-xs text-[var(--content-secondary)] line-clamp-1">
                          <HighlightedSegments segments={hit.snippetSegments} />
                        </p>
                        <div className="text-[11px] text-[var(--content-tertiary)] font-mono tabular-nums">
                          {hit.note.category} · {formatRelativeTime(hit.note.updatedAt)}
                          {hit.fuzzyMatched ? ' · fuzzy match' : ''}
                        </div>
                      </div>
                      {active && (
                        <span className="shrink-0 mt-1 text-[var(--accent)]" aria-hidden="true">
                          <CornerDownLeft className="w-4 h-4" />
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>
            )
          ) : (
            <div className="p-5 space-y-4">
              {aiError && (
                <div
                  role="alert"
                  className="p-3.5 rounded-lg bg-[var(--status-danger-muted)] border border-[var(--status-danger)]/30 text-xs text-[var(--status-danger)] flex items-start justify-between gap-3"
                >
                  <div className="flex items-start gap-2">
                    <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                    <span>{aiError}</span>
                  </div>
                  {onOpenAiSetup && (
                    <button
                      type="button"
                      onClick={() => {
                        onClose();
                        onOpenAiSetup();
                      }}
                      className="shrink-0 px-2.5 py-1 rounded-md bg-[var(--surface-default)] hover:bg-[var(--surface-raised)] border border-[var(--border-strong)] text-[11px] font-semibold text-[var(--content-primary)] cursor-pointer"
                    >
                      Configure AI
                    </button>
                  )}
                </div>
              )}

              {aiAnswer ? (
                <div className="space-y-4">
                  <div className="p-4 rounded-xl bg-[var(--surface-base)] border border-[var(--border-subtle)] text-sm leading-relaxed text-[var(--content-primary)] whitespace-pre-wrap">
                    {aiAnswer.answer}
                  </div>
                  <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-[var(--content-tertiary)]">
                    <span className="font-mono tabular-nums">
                      Metered: {aiAnswer.strkCost.toFixed(4)} STRK · {aiAnswer.tokensUsed} tokens · Stateless (store: false)
                    </span>
                  </div>
                  {aiAnswer.citedNoteIds.length > 0 && (
                    <div className="space-y-2">
                      <div className="text-xs font-medium text-[var(--content-secondary)]">
                        Cited Workspace Notes
                      </div>
                      <div className="flex flex-wrap gap-2">
                        {aiAnswer.citedNoteIds.map((id) => {
                          const target = notes.find((n) => n.id === id);
                          if (!target) return null;
                          return (
                            <button
                              key={id}
                              type="button"
                              onClick={() => {
                                onSelectNote(id);
                                onClose();
                              }}
                              className="px-3 py-1.5 rounded-lg bg-[var(--surface-raised)] hover:bg-[var(--surface-overlay)] border border-[var(--border-subtle)] text-xs text-[var(--accent)] cursor-pointer"
                            >
                              {target.title || 'Untitled Note'}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  )}
                </div>
              ) : (
                <div className="py-8 text-center space-y-2">
                  <p className="text-xs text-[var(--content-secondary)]">
                    Ask natural-language questions grounded strictly in your workspace notes.
                  </p>
                  <p className="text-[11px] font-mono text-[var(--content-tertiary)]">
                    Metered via STRK Session Key (~0.004 STRK / query) · Zero server retention
                  </p>
                </div>
              )}
            </div>
          )}
        </div>

        {/* Quiet Footer Shortcut Bar */}
        <div className="px-4 py-2.5 border-t border-[var(--border-subtle)] bg-[var(--surface-base)] flex items-center justify-between text-[11px] text-[var(--content-tertiary)] font-mono">
          <span>↑↓ Navigate · Enter Open · Esc Close</span>
          <span className="tabular-nums">
            {notes.length} indexed in Lattis Engine
          </span>
        </div>
      </div>
    </div>
  );
};
