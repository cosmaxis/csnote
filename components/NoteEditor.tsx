import React, { useState, useEffect, useMemo, useRef } from 'react';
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
  Share2,
  Wand2,
  CornerDownRight,
  Code2,
  FileText,
  Braces,
} from 'lucide-react';
import { ALL_CATEGORIES, Note, NoteCategory, WordSuggestion } from '../types';
import { formatRelativeTime } from './NoteStream';
import { CategoryIcon } from './BrandIcons';
import { applyWordSuggestion, getWordSuggestions } from '../core/wordSuggest';
import {
  ALL_CODE_LANGUAGES,
  CodeToken,
  DetectedLanguage,
  DocumentBlock,
  getLanguageLabel,
  parseNoteBlocksAuto,
  tokenizeCode,
} from '../core/codeAutoDetect';

interface NoteEditorProps {
  note: Note | null;
  allNotes: Note[];
  aiEnabled: boolean;
  hasPendingProposal: boolean;
  isAnalyzing: boolean;
  isSealing: boolean;
  onUpdateNote: (id: string, patch: Partial<Note>) => void;
  onDeleteNote: (id: string) => void;
  onAnalyzeNote: (note: Note, instruction?: string) => void;
  onOpenInboxForNote: (noteId: string) => void;
  onOpenShareNote: (note: Note) => void;
  onOpenAiSettings: () => void;
  onSealNote: (note: Note) => void;
  onBackMobile?: () => void;
  onOpenCapture: () => void;
}

const REFINE_PRESETS = [
  'Fix grammar & polish clarity',
  'Make more concise',
  'Extract action checklist (- [ ])',
  'Format with crisp section headings',
];

const TOKEN_COLOR_MAP: Record<CodeToken['type'], string> = {
  keyword: 'text-[#8ebff6] font-medium',
  string: 'text-[#80c99f]',
  comment: 'text-[var(--content-tertiary)] italic',
  number: 'text-[#e8ba72]',
  type: 'text-[#c4b5fd]',
  operator: 'text-[var(--content-secondary)]',
  plain: 'text-[var(--content-primary)]',
};

export const NoteEditor: React.FC<NoteEditorProps> = ({
  note,
  allNotes,
  aiEnabled,
  hasPendingProposal,
  isAnalyzing,
  isSealing,
  onUpdateNote,
  onDeleteNote,
  onAnalyzeNote,
  onOpenInboxForNote,
  onOpenShareNote,
  onOpenAiSettings,
  onSealNote,
  onBackMobile,
  onOpenCapture,
}) => {
  const [copied, setCopied] = useState(false);
  const [copiedBlockId, setCopiedBlockId] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [newTagInput, setNewTagInput] = useState('');
  const [refineOpen, setRefineOpen] = useState(false);
  const [refineInstruction, setRefineInstruction] = useState('');
  const [cursorPos, setCursorPos] = useState(0);
  const [editorMode, setEditorMode] = useState<'write' | 'blocks'>('write');
  const [langOverrides, setLangOverrides] = useState<Record<string, DetectedLanguage>>({});
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    setConfirmDelete(false);
    setNewTagInput('');
    setRefineOpen(false);
    setRefineInstruction('');
    setCursorPos(0);
    setLangOverrides({});
    // Default to Smart Blocks view for Code notes so syntax highlighting is immediately visible
    setEditorMode(note?.category === NoteCategory.CODE ? 'blocks' : 'write');
  }, [note?.id]);

  const wordSuggestions = useMemo<WordSuggestion[]>(() => {
    if (!note) return [];
    return getWordSuggestions(note.content, cursorPos, allNotes, 5);
  }, [note?.content, cursorPos, allNotes, note]);

  const parsedBlocks = useMemo<DocumentBlock[]>(() => {
    if (!note) return [];
    return parseNoteBlocksAuto(note.content);
  }, [note?.content, note]);

  const detectedCodeBlocks = useMemo(
    () => parsedBlocks.filter((b) => b.kind === 'code'),
    [parsedBlocks]
  );

  if (!note) {
    return (
      <div className="flex-1 h-full flex flex-col items-center justify-center px-6 text-center bg-[var(--surface-base)]">
        <div className="max-w-sm space-y-3">
          <h2 className="font-display text-lg font-semibold text-[var(--content-primary)]">
            Select a note or capture a new thought
          </h2>
          <p className="text-sm text-[var(--content-secondary)] leading-relaxed">
            Dump raw ideas or paste code freely—Cosmaxis Lattis auto-detects code in any language without triple backticks and queues AI polish for your approval.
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

  const handleCopyCodeBlock = async (blockId: string, code: string) => {
    try {
      await navigator.clipboard.writeText(code);
      setCopiedBlockId(blockId);
      window.setTimeout(() => setCopiedBlockId(null), 1600);
    } catch {
      // ignore
    }
  };

  const handleWrapBlockAsMarkdown = (block: DocumentBlock, lang: DetectedLanguage) => {
    if (block.fenced) return;
    const lines = note.content.split('\n');
    const before = lines.slice(0, block.startLine);
    const body = lines.slice(block.startLine, block.endLine + 1);
    const after = lines.slice(block.endLine + 1);
    const next = [...before, `\`\`\`${lang}`, ...body, '```', ...after].join('\n');
    onUpdateNote(note.id, { content: next });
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

  const handleAcceptSuggestion = (suggestion: WordSuggestion) => {
    const { nextText, nextCursorPos } = applyWordSuggestion(
      note.content,
      cursorPos,
      suggestion
    );
    onUpdateNote(note.id, { content: nextText });
    setCursorPos(nextCursorPos);
    window.requestAnimationFrame(() => {
      if (textareaRef.current) {
        textareaRef.current.focus();
        textareaRef.current.setSelectionRange(nextCursorPos, nextCursorPos);
      }
    });
  };

  const handleRunRefine = (instructionText: string) => {
    const trimmed = instructionText.trim();
    onAnalyzeNote(note, trimmed || undefined);
    setRefineOpen(false);
    setRefineInstruction('');
  };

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
      <header className="flex items-center justify-between gap-2 px-4 md:px-6 h-14 border-b border-[var(--border-subtle)] shrink-0">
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

          <div className="inline-flex items-center gap-1.5 h-8 px-2.5 rounded-md bg-[var(--surface-default)] border border-[var(--border-subtle)] hover:border-[var(--border-default)]">
            <CategoryIcon category={note.category} size={14} />
            <label htmlFor="editor-category-select" className="sr-only">
              Note category
            </label>
            <select
              id="editor-category-select"
              value={note.category}
              onChange={(e) =>
                onUpdateNote(note.id, { category: e.target.value as NoteCategory })
              }
              className="bg-transparent text-xs font-medium text-[var(--content-primary)] focus:outline-none cursor-pointer"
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
          </div>

          {/* Write vs Auto-Detected Smart Code Blocks Mode Switch */}
          <div
            role="tablist"
            aria-label="Editor view mode"
            className="inline-flex items-center p-0.5 rounded-lg bg-[var(--surface-default)] border border-[var(--border-subtle)] shrink-0"
          >
            <button
              type="button"
              role="tab"
              aria-selected={editorMode === 'write'}
              onClick={() => setEditorMode('write')}
              className={`h-7 px-2.5 rounded-md text-xs font-medium inline-flex items-center gap-1.5 transition-colors cursor-pointer whitespace-nowrap shrink-0 ${
                editorMode === 'write'
                  ? 'bg-[var(--surface-raised)] text-[var(--content-primary)]'
                  : 'text-[var(--content-tertiary)] hover:text-[var(--content-primary)]'
              }`}
            >
              <FileText className="w-3.5 h-3.5 shrink-0" />
              <span>Write</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-label={`Smart Blocks${detectedCodeBlocks.length > 0 ? ` (${detectedCodeBlocks.length})` : ''}`}
              aria-selected={editorMode === 'blocks'}
              onClick={() => setEditorMode('blocks')}
              className={`h-7 px-2.5 rounded-md text-xs font-medium inline-flex items-center gap-1.5 transition-colors cursor-pointer whitespace-nowrap shrink-0 ${
                editorMode === 'blocks'
                  ? 'bg-[var(--surface-raised)] text-[var(--accent)]'
                  : 'text-[var(--content-tertiary)] hover:text-[var(--content-primary)]'
              }`}
            >
              <Code2 className="w-3.5 h-3.5 shrink-0" />
              <span className="hidden 2xl:inline">Smart Blocks</span>
              <span className="2xl:hidden">Blocks</span>
              {detectedCodeBlocks.length > 0 && (
                <span className="font-mono text-[10px] tabular-nums opacity-85">
                  ({detectedCodeBlocks.length})
                </span>
              )}
            </button>
          </div>

          <span className="hidden 2xl:inline text-xs text-[var(--content-tertiary)] font-mono tabular-nums whitespace-nowrap">
            · {wordCount}w · {formatRelativeTime(note.updatedAt)}
          </span>
        </div>

        {/* Right Action Controls */}
        <div className="flex items-center gap-1.5 shrink-0">
          {aiEnabled ? (
            <>
              {hasPendingProposal ? (
                <button
                  type="button"
                  onClick={() => onOpenInboxForNote(note.id)}
                  className="h-8 px-2.5 rounded-lg bg-[var(--accent-muted)] text-[var(--accent)] hover:opacity-90 text-xs font-medium inline-flex items-center gap-1.5 transition-opacity cursor-pointer whitespace-nowrap"
                >
                  <Inbox className="w-3.5 h-3.5 shrink-0" />
                  <span className="hidden sm:inline">Review</span>
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => onAnalyzeNote(note)}
                  disabled={isAnalyzing}
                  className="h-8 px-2.5 rounded-lg bg-[var(--surface-raised)] hover:bg-[var(--surface-overlay)] border border-[var(--border-default)] text-xs font-medium text-[var(--content-primary)] inline-flex items-center gap-1.5 transition-colors disabled:opacity-60 cursor-pointer whitespace-nowrap"
                >
                  {isAnalyzing ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin text-[var(--accent)] shrink-0" />
                  ) : (
                    <Sparkles className="w-3.5 h-3.5 text-[var(--accent)] shrink-0" />
                  )}
                  <span className="hidden sm:inline">
                    {isAnalyzing ? 'Analyzing…' : 'AI Review'}
                  </span>
                </button>
              )}

              <button
                type="button"
                onClick={() => setRefineOpen((prev) => !prev)}
                disabled={isAnalyzing}
                title="Retry or refine note with custom instruction"
                aria-label="Refine with AI instruction"
                className={`h-8 px-2 rounded-lg border text-xs font-medium inline-flex items-center gap-1.5 transition-colors cursor-pointer whitespace-nowrap ${
                  refineOpen
                    ? 'bg-[var(--accent-muted)] border-[var(--accent)]/40 text-[var(--accent)]'
                    : 'bg-[var(--surface-default)] hover:bg-[var(--surface-raised)] border-[var(--border-subtle)] text-[var(--content-secondary)] hover:text-[var(--content-primary)]'
                }`}
              >
                <Wand2 className="w-3.5 h-3.5 shrink-0" />
                <span className="hidden 2xl:inline">Refine</span>
              </button>
            </>
          ) : (
            <button
              type="button"
              onClick={onOpenAiSettings}
              className="h-8 px-2.5 rounded-lg bg-[var(--surface-default)] hover:bg-[var(--surface-raised)] border border-[var(--border-subtle)] text-[11px] text-[var(--content-tertiary)] hover:text-[var(--content-primary)] cursor-pointer whitespace-nowrap"
              title="AI is currently disabled. Click to configure."
            >
              AI Off
            </button>
          )}

          <button
            type="button"
            onClick={() => onOpenShareNote(note)}
            title="Share encrypted note with 6-digit OTP"
            aria-label="Share note with 6-digit OTP"
            className="h-8 px-2 rounded-lg bg-[var(--surface-default)] hover:bg-[var(--surface-raised)] border border-[var(--border-subtle)] text-xs font-medium text-[var(--content-secondary)] hover:text-[var(--accent)] inline-flex items-center gap-1.5 transition-colors cursor-pointer whitespace-nowrap"
          >
            <Share2 className="w-3.5 h-3.5 shrink-0" />
            <span className="hidden 2xl:inline">Share OTP</span>
          </button>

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
            <span className="hidden 2xl:inline">{note.security.sealed ? 'PQ Sealed' : 'Seal'}</span>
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

      {/* Inline Custom Instruction Refine Drawer */}
      {aiEnabled && refineOpen && (
        <div className="px-5 md:px-10 py-3 bg-[var(--surface-default)] border-b border-[var(--border-subtle)]">
          <div className="max-w-[68ch] mx-auto space-y-2">
            <form
              onSubmit={(e) => {
                e.preventDefault();
                handleRunRefine(refineInstruction);
              }}
              className="flex items-center gap-2"
            >
              <input
                type="text"
                value={refineInstruction}
                onChange={(e) => setRefineInstruction(e.target.value)}
                placeholder="Tell AI how to refine this note (e.g. Make concise, convert to action tasks)…"
                className="flex-1 h-9 px-3 rounded-lg bg-[var(--surface-base)] border border-[var(--border-default)] focus:border-[var(--accent)] text-xs text-[var(--content-primary)] outline-none"
              />
              <button
                type="submit"
                disabled={isAnalyzing}
                className="h-9 px-3.5 rounded-lg bg-[var(--accent)] hover:bg-[var(--accent-hover)] text-[var(--content-on-accent)] text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer whitespace-nowrap disabled:opacity-50"
              >
                <Sparkles className="w-3.5 h-3.5" />
                Run Refine
              </button>
            </form>
            <div className="flex flex-wrap items-center gap-1.5">
              {REFINE_PRESETS.map((preset) => (
                <button
                  key={preset}
                  type="button"
                  onClick={() => handleRunRefine(preset)}
                  className="px-2 py-1 rounded-md bg-[var(--surface-raised)] hover:bg-[var(--surface-overlay)] border border-[var(--border-subtle)] text-[11px] text-[var(--content-secondary)] hover:text-[var(--content-primary)] transition-colors cursor-pointer"
                >
                  {preset}
                </button>
              ))}
            </div>
          </div>
        </div>
      )}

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

          {/* Pending AI Proposal Notice */}
          {aiEnabled && hasPendingProposal && (
            <div className="p-3.5 rounded-xl bg-[var(--accent-muted)]/60 border border-[var(--accent)]/25 flex flex-wrap items-center justify-between gap-3">
              <div className="text-xs text-[var(--content-primary)]">
                <span className="font-medium text-[var(--accent)]">AI Review Ready</span>
                <span className="text-[var(--content-secondary)]">
                  {' '}
                  — grammar fixes, structure, category, and summary are waiting for your approval.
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

          {/* Executive Summary Block */}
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

          {/* Auto-Detected Code Block Notice in Write Mode (No ``` Needed!) */}
          {editorMode === 'write' && detectedCodeBlocks.length > 0 && (
            <div className="px-3.5 py-2.5 rounded-xl bg-[var(--surface-default)] border border-[#a78bfa]/30 flex flex-wrap items-center justify-between gap-2 text-xs">
              <div className="flex items-center gap-2 text-[var(--content-secondary)]">
                <Braces className="w-4 h-4 text-[#a78bfa] shrink-0" />
                <span>
                  Auto-detected{' '}
                  <strong className="text-[var(--content-primary)]">
                    {detectedCodeBlocks.length}{' '}
                    {detectedCodeBlocks
                      .map((b) => getLanguageLabel(langOverrides[b.id] || b.language))
                      .filter((v, idx, arr) => arr.indexOf(v) === idx)
                      .join(' & ')}{' '}
                    {detectedCodeBlocks.length === 1 ? 'code block' : 'code blocks'}
                  </strong>{' '}
                  without requiring <code className="font-mono">```</code>
                </span>
              </div>
              <button
                type="button"
                onClick={() => setEditorMode('blocks')}
                className="h-7 px-2.5 rounded-md bg-[var(--surface-raised)] hover:bg-[var(--surface-overlay)] border border-[var(--border-default)] text-[11px] font-medium text-[var(--accent)] cursor-pointer whitespace-nowrap"
              >
                View Highlighted Blocks
              </button>
            </div>
          )}

          {/* Quick Interactive Checklist Strip */}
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

          {editorMode === 'write' ? (
            <>
              {/* Live Sub-ms Auto-Suggest Words Bar (Works 100% Offline) */}
              {wordSuggestions.length > 0 && (
                <div
                  aria-label="Word auto-suggestions"
                  className="flex flex-wrap items-center gap-1.5 py-1.5 px-2.5 rounded-lg bg-[var(--surface-default)] border border-[var(--border-subtle)]"
                >
                  <span className="text-[11px] text-[var(--content-tertiary)] inline-flex items-center gap-1 mr-1">
                    <CornerDownRight className="w-3 h-3 text-[var(--accent)]" />
                    <span>Suggest:</span>
                  </span>
                  {wordSuggestions.map((sug, idx) => (
                    <button
                      key={`${sug.kind}-${sug.word}`}
                      type="button"
                      onMouseDown={(e) => {
                        e.preventDefault();
                        handleAcceptSuggestion(sug);
                      }}
                      className={`h-6 px-2 rounded text-xs font-mono transition-colors cursor-pointer ${
                        idx === 0
                          ? 'bg-[var(--accent-muted)] text-[var(--accent)] border border-[var(--accent)]/35'
                          : 'bg-[var(--surface-raised)] hover:bg-[var(--surface-overlay)] text-[var(--content-secondary)] hover:text-[var(--content-primary)]'
                      }`}
                    >
                      {sug.label}
                      {idx === 0 && (
                        <span className="ml-1.5 text-[9px] opacity-70 uppercase">Tab</span>
                      )}
                    </button>
                  ))}
                </div>
              )}

              {/* Main Distraction-Free Prose / Code Editor */}
              <textarea
                ref={textareaRef}
                value={note.content}
                onChange={(e) => {
                  onUpdateNote(note.id, { content: e.target.value });
                  setCursorPos(e.target.selectionStart ?? e.target.value.length);
                }}
                onClick={(e) =>
                  setCursorPos(e.currentTarget.selectionStart ?? note.content.length)
                }
                onKeyUp={(e) =>
                  setCursorPos(e.currentTarget.selectionStart ?? note.content.length)
                }
                onKeyDown={(e) => {
                  if (e.key === 'Tab' && wordSuggestions.length > 0) {
                    e.preventDefault();
                    handleAcceptSuggestion(wordSuggestions[0]);
                  }
                }}
                placeholder="Dump your thoughts or paste code in any language—no ``` needed (press Tab for word suggestions)…"
                aria-label="Note content"
                rows={18}
                className={`w-full min-h-[360px] bg-transparent resize-y focus:outline-none text-[15px] leading-[1.7] text-[var(--content-primary)] placeholder:text-[var(--content-tertiary)] ${
                  note.category === NoteCategory.CODE ? 'font-mono text-[13.5px]' : ''
                }`}
              />
            </>
          ) : (
            /* Smart Blocks Mode: Auto-Detected Syntax-Highlighted Code + Prose */
            <div className="space-y-4" aria-label="Smart auto-detected blocks view">
              {parsedBlocks.length === 0 ? (
                <p className="text-sm text-[var(--content-tertiary)] py-6">
                  Empty note. Switch to <strong>Write</strong> to start typing or paste code in any language.
                </p>
              ) : (
                parsedBlocks.map((block) => {
                  if (block.kind === 'prose') {
                    return (
                      <div
                        key={block.id}
                        className="whitespace-pre-wrap text-[15px] leading-[1.75] text-[var(--content-primary)]"
                      >
                        {block.content}
                      </div>
                    );
                  }

                  const activeLang = langOverrides[block.id] || block.language;
                  const tokens = tokenizeCode(block.content, activeLang);

                  return (
                    <div
                      key={block.id}
                      className="rounded-xl bg-[var(--surface-default)] border border-[var(--border-default)] overflow-hidden"
                    >
                      <div className="px-3.5 py-2 border-b border-[var(--border-subtle)] bg-[var(--surface-raised)]/50 flex flex-wrap items-center justify-between gap-2">
                        <div className="flex items-center gap-2">
                          <Code2 className="w-3.5 h-3.5 text-[#a78bfa]" />
                          <select
                            aria-label={`Code block language (${getLanguageLabel(activeLang)})`}
                            value={activeLang}
                            onChange={(e) =>
                              setLangOverrides((prev) => ({
                                ...prev,
                                [block.id]: e.target.value as DetectedLanguage,
                              }))
                            }
                            className="bg-transparent text-xs font-mono font-medium text-[var(--content-primary)] outline-none cursor-pointer"
                          >
                            {ALL_CODE_LANGUAGES.map((l) => (
                              <option
                                key={l.id}
                                value={l.id}
                                className="bg-[var(--surface-raised)] text-[var(--content-primary)]"
                              >
                                {l.label}
                              </option>
                            ))}
                          </select>
                          <span className="text-[11px] text-[var(--content-tertiary)]">
                            {block.fenced ? '· Markdown fence' : '· Auto-detected'}
                          </span>
                        </div>

                        <div className="flex items-center gap-1.5">
                          {!block.fenced && (
                            <button
                              type="button"
                              onClick={() => handleWrapBlockAsMarkdown(block, activeLang)}
                              className="h-7 px-2 rounded-md bg-[var(--surface-base)] hover:bg-[var(--surface-overlay)] border border-[var(--border-subtle)] text-[11px] font-mono text-[var(--content-secondary)] hover:text-[var(--content-primary)] cursor-pointer"
                              title="Persist explicit ``` markdown fence into note text"
                            >
                              Save ```{activeLang}
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => void handleCopyCodeBlock(block.id, block.content)}
                            className="h-7 px-2.5 rounded-md bg-[var(--surface-base)] hover:bg-[var(--surface-overlay)] border border-[var(--border-subtle)] text-[11px] text-[var(--content-primary)] inline-flex items-center gap-1 cursor-pointer"
                          >
                            {copiedBlockId === block.id ? (
                              <Check className="w-3 h-3 text-[var(--status-success)]" />
                            ) : (
                              <Copy className="w-3 h-3" />
                            )}
                            <span>{copiedBlockId === block.id ? 'Copied' : 'Copy'}</span>
                          </button>
                        </div>
                      </div>

                      <pre className="p-4 overflow-x-auto font-mono text-[13px] leading-[1.65]">
                        <code>
                          {tokens.map((tok, tIdx) => (
                            <span key={tIdx} className={TOKEN_COLOR_MAP[tok.type]}>
                              {tok.value}
                            </span>
                          ))}
                        </code>
                      </pre>
                    </div>
                  );
                })
              )}

              <div className="pt-2">
                <button
                  type="button"
                  onClick={() => setEditorMode('write')}
                  className="text-xs text-[var(--accent)] hover:underline cursor-pointer"
                >
                  Switch to Write mode to edit raw text →
                </button>
              </div>
            </div>
          )}
        </div>
      </div>
    </article>
  );
};
