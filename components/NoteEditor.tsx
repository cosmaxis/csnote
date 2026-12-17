import React, { useState, useEffect } from 'react';
import {
  Pin,
  Sparkles,
  Shield,
  ShieldCheck,
  Copy,
  Check,
  Trash2,
  ArrowLeft,
  Loader2,
  Inbox,
  Plus,
  X,
} from 'lucide-react';
import {
  ALL_CATEGORIES,
  Note,
  NoteCategory,
} from '../types';
import { formatRelativeTime } from './NoteStream';

interface NoteEditorProps {
  note: Note | null;
  hasPendingProposal: boolean;
  isAnalyzing: boolean;
  isSealing: boolean;
  onUpdateNote: (id: string, patch: Partial<Note>) => void;
  onDeleteNote: (id: string) => void;
  onAnalyzeNote: (note: Note) => void;
  onOpenInboxForNote: (noteId: string) => void;
  onSealNote: (note: Note) => void;
  onBackMobile?: () => void;
  onOpenCapture: () => void;
}

export const NoteEditor: React.FC<NoteEditorProps> = ({
  note,
  hasPendingProposal,
  isAnalyzing,
  isSealing,
  onUpdateNote,
  onDeleteNote,
  onAnalyzeNote,
  onOpenInboxForNote,
  onSealNote,
  onBackMobile,
  onOpenCapture,
}) => {
  const [copied, setCopied] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [newTagInput, setNewTagInput] = useState('');

  useEffect(() => {
    setConfirmDelete(false);
    setNewTagInput('');
  }, [note?.id]);

  if (!note) {
    return (
      <div className="flex-1 h-full flex flex-col items-center justify-center px-6 text-center bg-[var(--surface-base)]">
        <div className="max-w-sm space-y-3">
          <h2 className="font-display text-lg font-semibold text-[var(--content-primary)]">
            Select a note or capture a new thought
          </h2>
          <p className="text-sm text-[var(--content-secondary)] leading-relaxed">
            Dump raw ideas freely—Cosmaxis Lattis queues grammar polish, structure, categorization, and summaries in your AI Review Inbox for approval.
          </p>
          <div className="pt-2">
            <button
              type="button"
              onClick={onOpenCapture}
              className="inline-flex items-center gap-2 px-4 py-2.5 rounded-lg bg-[var(--accent)] hover:bg-[var(--accent-hover)] text-[var(--content-on-accent)] text-sm font-medium transition-colors cursor-pointer"
            >
              <Plus className="w-4 h-4" />
              Quick Capture
            </button>
          </div>
        </div>
      </div>
    );
  }

  const wordCount = note.content.trim() ? note.content.trim().split(/\s+/).length : 0;

  const handleCopyMarkdown = async () => {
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
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      // Clipboard blocked in restricted context
    }
  };

  const handleAddTag = (e: React.FormEvent) => {
    e.preventDefault();
    const cleaned = newTagInput
      .trim()
      .toLowerCase()
      .replace(/^#/, '')
      .replace(/[^a-z0-9-]/g, '-');
    if (!cleaned || note.tags.includes(cleaned)) {
      setNewTagInput('');
      return;
    }
    onUpdateNote(note.id, { tags: [...note.tags, cleaned] });
    setNewTagInput('');
  };

  const handleRemoveTag = (tag: string) => {
    onUpdateNote(note.id, { tags: note.tags.filter((t) => t !== tag) });
  };

  // Interactive checklist toggle when note contains Markdown tasks
  const checklistLines = note.content
    .split('\n')
    .map((line, idx) => ({ line, idx }))
    .filter(({ line }) => /^\s*-\s*\[[ xX]\]\s+/.test(line));

  const toggleChecklistLine = (lineIdx: number) => {
    const lines = note.content.split('\n');
    const target = lines[lineIdx];
    if (!target) return;
    lines[lineIdx] = /^\s*-\s*\[[xX]\]/.test(target)
      ? target.replace(/-\s*\[[xX]\]/, '- [ ]')
      : target.replace(/-\s*\[\s\]/, '- [x]');
    onUpdateNote(note.id, { content: lines.join('\n') });
  };

  return (
    <article className="flex flex-col h-full bg-[var(--surface-base)] overflow-hidden">
      {/* Compact Precision Toolbar */}
      <header className="flex items-center justify-between gap-3 px-4 md:px-6 h-14 border-b border-[var(--border-subtle)] shrink-0">
        <div className="flex items-center gap-2 min-w-0">
          {onBackMobile && (
            <button
              type="button"
              onClick={onBackMobile}
              aria-label="Back to note list"
              className="md:hidden w-9 h-9 -ml-1 rounded-lg flex items-center justify-center text-[var(--content-secondary)] hover:text-[var(--content-primary)] hover:bg-[var(--surface-raised)] cursor-pointer"
            >
              <ArrowLeft className="w-4 h-4" />
            </button>
          )}

          <label htmlFor="editor-category-select" className="sr-only">
            Note category
          </label>
          <select
            id="editor-category-select"
            value={note.category}
            onChange={(e) =>
              onUpdateNote(note.id, { category: e.target.value as NoteCategory })
            }
            className="h-8 pl-2.5 pr-6 rounded-md bg-[var(--surface-default)] border border-[var(--border-subtle)] hover:border-[var(--border-default)] text-xs font-medium text-[var(--content-primary)] cursor-pointer"
          >
            {ALL_CATEGORIES.map((cat) => (
              <option
                key={cat}
                value={cat}
                className="bg-[var(--surface-raised)] text-[var(--content-primary)]"
              >
                {cat}
              </option>
            ))}
          </select>

          <span className="hidden sm:inline text-xs text-[var(--content-tertiary)] font-mono tabular-nums whitespace-nowrap">
            · {wordCount} words · {formatRelativeTime(note.updatedAt)}
          </span>
        </div>

        {/* Right Action Controls */}
        <div className="flex items-center gap-1.5 shrink-0">
          {hasPendingProposal ? (
            <button
              type="button"
              onClick={() => onOpenInboxForNote(note.id)}
              className="h-8 px-3 rounded-lg bg-[var(--accent-muted)] text-[var(--accent)] hover:opacity-90 text-xs font-medium inline-flex items-center gap-1.5 transition-opacity cursor-pointer whitespace-nowrap"
            >
              <Inbox className="w-3.5 h-3.5" />
              Review AI Proposal
            </button>
          ) : (
            <button
              type="button"
              onClick={() => onAnalyzeNote(note)}
              disabled={isAnalyzing}
              className="h-8 px-3 rounded-lg bg-[var(--surface-raised)] hover:bg-[var(--surface-overlay)] border border-[var(--border-default)] text-xs font-medium text-[var(--content-primary)] inline-flex items-center gap-1.5 transition-colors disabled:opacity-60 cursor-pointer whitespace-nowrap"
            >
              {isAnalyzing ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin text-[var(--accent)]" />
              ) : (
                <Sparkles className="w-3.5 h-3.5 text-[var(--accent)]" />
              )}
              {isAnalyzing ? 'Analyzing…' : 'Send to AI Review'}
            </button>
          )}

          <button
            type="button"
            onClick={() => onSealNote(note)}
            disabled={isSealing}
            title={
              note.security.sealed
                ? 'Re-seal updated content with ML-KEM-768 + AES-256-GCM'
                : 'Encrypt & seal with ML-KEM-768 + AES-256-GCM'
            }
            aria-label={note.security.sealed ? 'Re-seal with PQ Vault' : 'Seal with PQ Vault'}
            className={`h-8 px-2.5 rounded-lg border text-xs font-medium inline-flex items-center gap-1.5 transition-colors cursor-pointer whitespace-nowrap ${
              note.security.sealed
                ? 'bg-[var(--status-success-muted)] border-[var(--status-success)]/30 text-[var(--status-success)]'
                : 'bg-[var(--surface-default)] hover:bg-[var(--surface-raised)] border-[var(--border-subtle)] text-[var(--content-secondary)] hover:text-[var(--content-primary)]'
            }`}
          >
            {isSealing ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
            ) : note.security.sealed ? (
              <ShieldCheck className="w-3.5 h-3.5" />
            ) : (
              <Shield className="w-3.5 h-3.5" />
            )}
            <span className="hidden xl:inline">{note.security.sealed ? 'PQ Sealed' : 'Seal'}</span>
          </button>

          <button
            type="button"
            onClick={() => onUpdateNote(note.id, { pinned: !note.pinned })}
            aria-label={note.pinned ? 'Unpin note' : 'Pin note'}
            title={note.pinned ? 'Unpin note' : 'Pin note'}
            className={`w-8 h-8 rounded-lg flex items-center justify-center transition-colors cursor-pointer ${
              note.pinned
                ? 'bg-[var(--accent-muted)] text-[var(--accent)]'
                : 'text-[var(--content-secondary)] hover:text-[var(--content-primary)] hover:bg-[var(--surface-raised)]'
            }`}
          >
            <Pin className="w-3.5 h-3.5" />
          </button>

          <button
            type="button"
            onClick={handleCopyMarkdown}
            aria-label="Copy note as Markdown"
            title="Copy Markdown"
            className="w-8 h-8 rounded-lg flex items-center justify-center text-[var(--content-secondary)] hover:text-[var(--content-primary)] hover:bg-[var(--surface-raised)] transition-colors cursor-pointer"
          >
            {copied ? (
              <Check className="w-3.5 h-3.5 text-[var(--status-success)]" />
            ) : (
              <Copy className="w-3.5 h-3.5" />
            )}
          </button>

          {confirmDelete ? (
            <div className="flex items-center gap-1 pl-1">
              <button
                type="button"
                onClick={() => onDeleteNote(note.id)}
                className="h-8 px-2.5 rounded-lg bg-[var(--status-danger)] text-white text-xs font-medium cursor-pointer whitespace-nowrap"
              >
                Confirm
              </button>
              <button
                type="button"
                onClick={() => setConfirmDelete(false)}
                className="h-8 px-2 rounded-lg bg-[var(--surface-raised)] text-[var(--content-secondary)] text-xs cursor-pointer"
              >
                Cancel
              </button>
            </div>
          ) : (
            <button
              type="button"
              onClick={() => setConfirmDelete(true)}
              aria-label={`Delete ${note.title || 'note'}`}
              title="Delete note"
              className="w-8 h-8 rounded-lg flex items-center justify-center text-[var(--content-secondary)] hover:text-[var(--status-danger)] hover:bg-[var(--status-danger-muted)] transition-colors cursor-pointer"
            >
              <Trash2 className="w-3.5 h-3.5" />
            </button>
          )}
        </div>
      </header>

      {/* Scrollable Writing Canvas */}
      <div className="flex-1 overflow-y-auto px-5 md:px-10 py-7">
        <div className="max-w-[68ch] mx-auto space-y-5">
          {/* Title Input */}
          <input
            type="text"
            value={note.title}
            onChange={(e) => onUpdateNote(note.id, { title: e.target.value })}
            placeholder="Untitled thought…"
            aria-label="Note title"
            className="w-full bg-transparent font-display text-2xl md:text-[28px] font-semibold tracking-tight text-[var(--content-primary)] placeholder:text-[var(--content-tertiary)] focus:outline-none"
          />

          {/* Quiet Inline Metadata & Tags Row */}
          <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1.5 text-xs text-[var(--content-tertiary)] pb-3 border-b border-[var(--border-subtle)]">
            {note.tags.map((tag) => (
              <span
                key={tag}
                className="inline-flex items-center gap-1 text-[var(--content-secondary)] font-mono"
              >
                #{tag}
                <button
                  type="button"
                  onClick={() => handleRemoveTag(tag)}
                  aria-label={`Remove tag ${tag}`}
                  className="hover:text-[var(--status-danger)] cursor-pointer"
                >
                  <X className="w-3 h-3" />
                </button>
              </span>
            ))}
            <form onSubmit={handleAddTag} className="inline-flex items-center">
              <input
                type="text"
                value={newTagInput}
                onChange={(e) => setNewTagInput(e.target.value)}
                placeholder="+ add tag"
                aria-label="Add tag"
                className="w-24 bg-transparent font-mono text-xs text-[var(--content-primary)] placeholder:text-[var(--content-tertiary)] focus:outline-none"
              />
            </form>
            {note.security.sealed && note.security.contentDigest && (
              <span className="ml-auto font-mono text-[11px] tabular-nums text-[var(--status-success)]">
                ML-KEM-768 · {note.security.contentDigest.slice(0, 10)}…
              </span>
            )}
          </div>

          {/* Pending AI Proposal Notice (Hairline card, zero thick left border) */}
          {hasPendingProposal && (
            <div className="p-3.5 rounded-xl bg-[var(--accent-muted)]/60 border border-[var(--accent)]/25 flex flex-wrap items-center justify-between gap-3">
              <div className="text-xs text-[var(--content-primary)]">
                <span className="font-medium text-[var(--accent)]">AI Review Ready</span>
                <span className="text-[var(--content-secondary)]">
                  {' '}— grammar fixes, structure, category, and summary are waiting for your approval.
                </span>
              </div>
              <button
                type="button"
                onClick={() => onOpenInboxForNote(note.id)}
                className="px-3 py-1.5 rounded-lg bg-[var(--accent)] hover:bg-[var(--accent-hover)] text-[var(--content-on-accent)] text-xs font-semibold transition-colors cursor-pointer whitespace-nowrap"
              >
                Open Review Diff
              </button>
            </div>
          )}

          {/* Executive Summary Block (if organized/approved) */}
          {note.summary && (
            <div className="p-3.5 rounded-xl bg-[var(--surface-default)] border border-[var(--border-subtle)] cosmaxis-edge space-y-1">
              <div className="text-[11px] font-medium text-[var(--accent)]">
                Approved Summary
              </div>
              <p className="text-[13.5px] leading-relaxed text-[var(--content-secondary)]">
                {note.summary}
              </p>
            </div>
          )}

          {/* Quick Interactive Checklist Strip when Markdown checkboxes exist */}
          {checklistLines.length > 0 && (
            <div className="p-3.5 rounded-xl bg-[var(--surface-default)] border border-[var(--border-subtle)] space-y-2">
              <div className="flex items-center justify-between text-[11px] text-[var(--content-tertiary)]">
                <span>Interactive Checklist</span>
                <span className="font-mono tabular-nums">
                  {checklistLines.filter(({ line }) => /^\s*-\s*\[[xX]\]/.test(line)).length}/
                  {checklistLines.length} done
                </span>
              </div>
              <div className="space-y-1.5">
                {checklistLines.map(({ line, idx }) => {
                  const checked = /^\s*-\s*\[[xX]\]/.test(line);
                  const label = line.replace(/^\s*-\s*\[[ xX]\]\s*/, '');
                  return (
                    <label
                      key={idx}
                      className="flex items-start gap-2.5 text-[13.5px] cursor-pointer group"
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() => toggleChecklistLine(idx)}
                        className="mt-1 rounded border-[var(--border-strong)] accent-[var(--accent)] cursor-pointer"
                      />
                      <span
                        className={
                          checked
                            ? 'line-through text-[var(--content-tertiary)]'
                            : 'text-[var(--content-primary)]'
                        }
                      >
                        {label}
                      </span>
                    </label>
                  );
                })}
              </div>
            </div>
          )}

          {/* Main Distraction-Free Prose / Code Editor */}
          <textarea
            value={note.content}
            onChange={(e) => onUpdateNote(note.id, { content: e.target.value })}
            placeholder="Dump your thoughts freely—Cosmaxis Lattis can polish grammar, organize categories, and summarize on command…"
            aria-label="Note content"
            rows={18}
            className={`w-full min-h-[360px] bg-transparent resize-y focus:outline-none text-[15px] leading-[1.7] text-[var(--content-primary)] placeholder:text-[var(--content-tertiary)] ${
              note.category === NoteCategory.CODE ? 'font-mono text-[13.5px]' : ''
            }`}
          />
        </div>
      </div>
    </article>
  );
};
