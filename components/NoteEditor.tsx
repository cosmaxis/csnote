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
  Code2,
  PenLine,
  Braces,
  Eye,
  Filter,
  Hash,
  Heading2,
  CheckSquare,
  Bold,
  Quote,
  Minus,
} from 'lucide-react';
import { Note, NoteCategory } from '../types';
import { formatRelativeTime } from './NoteStream';
import { CategoryDropdown } from './CategoryDropdown';
import { GhostSuggestTextarea } from './GhostSuggestTextarea';
import { HighlightCopyPopover } from './HighlightCopyPopover';
import { ContextMenu, ContextMenuState } from './ContextMenu';
import {
  ALL_CODE_LANGUAGES,
  CodeToken,
  DetectedLanguage,
  DocumentBlock,
  getLanguageLabel,
  parseNoteBlocksAuto,
  tokenizeCode,
} from '../core/codeAutoDetect';
import {
  hasRichMarkdownStructure,
  InlineSpan,
  parseMarkdownProseLines,
} from '../core/markdownFormat';
import {
  MAX_NOTE_SUMMARY_CHARS,
  MAX_NOTE_TAG_CHARS,
  MAX_NOTE_TAGS_COUNT,
  MAX_NOTE_TITLE_CHARS,
  validateNoteLimits,
} from '../core/noteLimits';

interface NoteEditorProps {
  note: Note | null;
  allNotes: Note[];
  aiEnabled: boolean;
  hasPendingProposal: boolean;
  isAnalyzing: boolean;
  isSealing: boolean;
  onUpdateNote: (id: string, patch: Partial<Note>) => void;
  onDeleteNote: (id: string) => void;
  onDeleteTagGlobally: (tag: string) => void;
  onSelectTagFilter: (tag: string) => void;
  onAnalyzeNote: (note: Note, instruction?: string) => void;
  onOpenInboxForNote: (noteId: string) => void;
  onOpenShareNote: (note: Note) => void;
  onOpenAiSettings: () => void;
  onSealNote: (note: Note) => void;
  onShowToast?: (message: string, tone?: 'success' | 'security' | 'ai' | 'warning' | 'danger' | 'info') => void;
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

const InlineMarkdownSpans: React.FC<{
  spans: InlineSpan[];
  onClickTag?: (tag: string) => void;
}> = ({ spans, onClickTag }) => (
  <>
    {spans.map((span, idx) => {
      switch (span.type) {
        case 'bold':
          return (
            <strong key={idx} className="font-semibold text-[var(--content-primary)]">
              {span.text}
            </strong>
          );
        case 'italic':
          return (
            <em key={idx} className="italic text-[var(--content-primary)]/90">
              {span.text}
            </em>
          );
        case 'strike':
          return (
            <del key={idx} className="line-through text-[var(--content-tertiary)]">
              {span.text}
            </del>
          );
        case 'code':
          return (
            <code
              key={idx}
              className="font-mono text-[0.86em] px-1.5 py-0.5 rounded-md bg-[var(--surface-raised)] border border-[var(--border-subtle)] text-[#a78bfa]"
            >
              {span.text}
            </code>
          );
        case 'tag': {
          const cleanTag = span.text.replace(/^#/, '');
          return (
            <button
              key={idx}
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onClickTag?.(cleanTag);
              }}
              className="font-mono text-[0.88em] text-[var(--accent)] hover:underline cursor-pointer"
            >
              {span.text}
            </button>
          );
        }
        case 'link':
          return (
            <a
              key={idx}
              href={span.href}
              target="_blank"
              rel="noopener noreferrer"
              onClick={(e) => e.stopPropagation()}
              className="text-[var(--accent)] underline underline-offset-2 hover:opacity-85"
            >
              {span.label}
            </a>
          );
        default:
          return <React.Fragment key={idx}>{span.text}</React.Fragment>;
      }
    })}
  </>
);

export const NoteEditor: React.FC<NoteEditorProps> = ({
  note,
  allNotes,
  aiEnabled,
  hasPendingProposal,
  isAnalyzing,
  isSealing,
  onUpdateNote,
  onDeleteNote,
  onDeleteTagGlobally,
  onSelectTagFilter,
  onAnalyzeNote,
  onOpenInboxForNote,
  onOpenShareNote,
  onOpenAiSettings,
  onSealNote,
  onShowToast,
  onBackMobile,
  onOpenCapture,
}) => {
  const [copied, setCopied] = useState(false);
  const [copiedBlockId, setCopiedBlockId] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [newTagInput, setNewTagInput] = useState('');
  const [refineOpen, setRefineOpen] = useState(false);
  const [refineInstruction, setRefineInstruction] = useState('');
  const [editorMode, setEditorMode] = useState<'write' | 'blocks'>('blocks');
  const [langOverrides, setLangOverrides] = useState<Record<string, DetectedLanguage>>({});
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const canvasRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setConfirmDelete(false);
    setNewTagInput('');
    setRefineOpen(false);
    setRefineInstruction('');
    setLangOverrides({});
    setContextMenu(null);

    if (!note) {
      setEditorMode('write');
      return;
    }

    const blocks = parseNoteBlocksAuto(note.content);
    const hasCode = blocks.some((b) => b.kind === 'code');
    // Auto-open in Smart View whenever a note has Markdown structure (checklists, headings, bold, lists, or code)
    const shouldRenderFormatted =
      note.category === NoteCategory.CODE || hasRichMarkdownStructure(note.content, hasCode);
    setEditorMode(shouldRenderFormatted ? 'blocks' : 'write');
  }, [note?.id]);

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
            Dump raw ideas or paste code freely—Cosmaxis Lattis auto-formats Markdown checklists, headings, and code in any language without triple backticks.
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
      onShowToast?.('Copied full note as Markdown', 'success');
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      // Clipboard blocked in restricted context
    }
  };

  const handleCopyCodeBlock = async (blockId: string, code: string) => {
    try {
      await navigator.clipboard.writeText(code);
      setCopiedBlockId(blockId);
      onShowToast?.('Code snippet copied to clipboard', 'success');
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
    onShowToast?.(`Saved explicit \`\`\`${lang} Markdown block`, 'success');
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
    if (note.tags.length >= MAX_NOTE_TAGS_COUNT) {
      onShowToast?.(`Notes support up to ${MAX_NOTE_TAGS_COUNT} tags for cloud sync.`, 'warning');
      return;
    }
    if (cleaned.length > MAX_NOTE_TAG_CHARS) {
      onShowToast?.(`Tags must be ${MAX_NOTE_TAG_CHARS} characters or fewer.`, 'warning');
      return;
    }
    onUpdateNote(note.id, { tags: [...note.tags, cleaned] });
    setNewTagInput('');
  };

  const handleRemoveTag = (tag: string) => {
    onUpdateNote(note.id, { tags: note.tags.filter((t) => t !== tag) });
    onShowToast?.(`Removed #${tag} from note`, 'info');
  };

  const handleOpenTagContextMenu = (e: React.MouseEvent, tag: string) => {
    e.preventDefault();
    e.stopPropagation();
    setContextMenu({
      x: e.clientX,
      y: e.clientY,
      header: `Tag #${tag}`,
      items: [
        {
          id: 'filter-tag',
          label: `Filter notes by #${tag}`,
          icon: <Filter className="w-3.5 h-3.5 text-[var(--accent)]" />,
          onSelect: () => onSelectTagFilter(tag),
        },
        {
          id: 'copy-tag',
          label: `Copy #${tag}`,
          icon: <Copy className="w-3.5 h-3.5 text-[var(--content-secondary)]" />,
          onSelect: () => {
            void navigator.clipboard.writeText(`#${tag}`).catch(() => undefined);
            onShowToast?.(`Copied #${tag}`, 'success');
          },
        },
        {
          id: 'remove-from-note',
          label: 'Remove from this note',
          icon: <X className="w-3.5 h-3.5 text-[var(--status-warning)]" />,
          dividerBefore: true,
          onSelect: () => handleRemoveTag(tag),
        },
        {
          id: 'delete-globally',
          label: `Delete #${tag} from all notes`,
          icon: <Trash2 className="w-3.5 h-3.5" />,
          tone: 'danger',
          onSelect: () => onDeleteTagGlobally(tag),
        },
      ],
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
    .filter(({ line }) => /^\s*[-*]\s*\[[ xX]\]\s+/.test(line));

  const toggleChecklistLine = (lineIdx: number) => {
    const lines = note.content.split('\n');
    const target = lines[lineIdx];
    if (!target) return;
    lines[lineIdx] = /^\s*[-*]\s*\[[xX]\]/.test(target)
      ? target.replace(/([-*]\s*)\[[xX]\]/, '$1[ ]')
      : target.replace(/([-*]\s*)\[\s\]/, '$1[x]');
    onUpdateNote(note.id, { content: lines.join('\n') });
  };

  const handleAddHighlightAsTask = (snippet: string) => {
    const clean = snippet.replace(/\s+/g, ' ').trim();
    if (!clean) return;
    const prefix = note.content.trimEnd();
    const nextContent = prefix ? `${prefix}\n- [ ] ${clean}` : `- [ ] ${clean}`;
    onUpdateNote(note.id, { content: nextContent });
    onShowToast?.('Added highlighted text as a checklist task', 'success');
  };

  const switchToWriteAndFocus = () => {
    setEditorMode('write');
    window.setTimeout(() => {
      textareaRef.current?.focus();
    }, 30);
  };

  const applyQuickFormat = (
    kind: 'heading' | 'task' | 'bold' | 'code' | 'quote' | 'divider'
  ) => {
    const el = textareaRef.current;
    const text = note.content;
    const start = el ? el.selectionStart : text.length;
    const end = el ? el.selectionEnd : text.length;
    const selected = text.slice(start, end);

    let replacement = '';
    let nextCursorStart = start;
    let nextCursorEnd = start;

    const afterText = text.slice(end);
    const trailingNewline = afterText.length > 0 && !afterText.startsWith('\n') ? '\n' : '';

    switch (kind) {
      case 'heading': {
        const lineStart = text.lastIndexOf('\n', start - 1) + 1;
        const prefix = lineStart === start ? '## ' : '\n## ';
        const inner = selected || 'Section Heading';
        replacement = `${prefix}${inner}${trailingNewline}`;
        nextCursorStart = start + prefix.length;
        nextCursorEnd = nextCursorStart + inner.length;
        break;
      }
      case 'task': {
        const lineStart = text.lastIndexOf('\n', start - 1) + 1;
        const prefix = lineStart === start ? '- [ ] ' : '\n- [ ] ';
        const inner = selected || 'Action item';
        replacement = `${prefix}${inner}${trailingNewline}`;
        nextCursorStart = start + prefix.length;
        nextCursorEnd = nextCursorStart + inner.length;
        break;
      }
      case 'bold': {
        const inner = selected || 'bold text';
        replacement = `**${inner}**`;
        nextCursorStart = start + 2;
        nextCursorEnd = nextCursorStart + inner.length;
        break;
      }
      case 'code': {
        if (selected.includes('\n')) {
          replacement = `\`\`\`\n${selected}\n\`\`\``;
          nextCursorStart = start + 4;
          nextCursorEnd = nextCursorStart + selected.length;
        } else {
          const inner = selected || 'code';
          replacement = `\`${inner}\``;
          nextCursorStart = start + 1;
          nextCursorEnd = nextCursorStart + inner.length;
        }
        break;
      }
      case 'quote': {
        const lineStart = text.lastIndexOf('\n', start - 1) + 1;
        const prefix = lineStart === start ? '> ' : '\n> ';
        const inner = selected || 'Key takeaway';
        replacement = `${prefix}${inner}${trailingNewline}`;
        nextCursorStart = start + prefix.length;
        nextCursorEnd = nextCursorStart + inner.length;
        break;
      }
      case 'divider': {
        replacement = '\n---\n';
        nextCursorStart = start + replacement.length;
        nextCursorEnd = nextCursorStart;
        break;
      }
    }

    const nextValue = text.slice(0, start) + replacement + afterText;
    onUpdateNote(note.id, { content: nextValue });

    window.setTimeout(() => {
      if (!textareaRef.current) return;
      textareaRef.current.focus();
      textareaRef.current.setSelectionRange(nextCursorStart, nextCursorEnd);
    }, 10);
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

          {/* Icon-Rich Custom Category Dropdown */}
          <CategoryDropdown
            value={note.category}
            onChange={(cat) => onUpdateNote(note.id, { category: cat })}
            ariaLabel="Note category"
          />

          {/* Smart View (Auto-Formatted Markdown + Code) vs Write (Cursor Tab) */}
          <div
            role="tablist"
            aria-label="Editor view mode"
            className="inline-flex items-center p-0.5 rounded-lg bg-[var(--surface-default)] border border-[var(--border-subtle)] shrink-0"
          >
            <button
              type="button"
              role="tab"
              aria-label={`Smart View${detectedCodeBlocks.length > 0 ? ` (${detectedCodeBlocks.length} code)` : ''}`}
              aria-selected={editorMode === 'blocks'}
              onClick={() => setEditorMode('blocks')}
              title="Smart View: auto-formats Markdown headings, interactive checklists, bold text, and syntax-highlighted code blocks without ``` fences"
              className={`h-7 px-2.5 rounded-md text-xs font-medium inline-flex items-center gap-1.5 transition-colors cursor-pointer whitespace-nowrap shrink-0 ${
                editorMode === 'blocks'
                  ? 'bg-[var(--surface-raised)] text-[var(--accent)]'
                  : 'text-[var(--content-tertiary)] hover:text-[var(--content-primary)]'
              }`}
            >
              <Eye className="w-3.5 h-3.5 shrink-0" />
              <span>Smart View</span>
              {detectedCodeBlocks.length > 0 && (
                <span className="font-mono text-[10px] tabular-nums opacity-85">
                  ({detectedCodeBlocks.length})
                </span>
              )}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={editorMode === 'write'}
              onClick={() => setEditorMode('write')}
              title="Write mode: edit raw Markdown with Cursor-style inline Tab ghost autocomplete"
              className={`h-7 px-2.5 rounded-md text-xs font-medium inline-flex items-center gap-1.5 transition-colors cursor-pointer whitespace-nowrap shrink-0 ${
                editorMode === 'write'
                  ? 'bg-[var(--surface-raised)] text-[var(--content-primary)]'
                  : 'text-[var(--content-tertiary)] hover:text-[var(--content-primary)]'
              }`}
            >
              <PenLine className="w-3.5 h-3.5 shrink-0" />
              <span>Write</span>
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
                ? 'Post-Quantum Encrypted (ML-KEM-768 + AES-256-GCM). Click to re-encrypt updated content for tamper-proof Starknet anchoring.'
                : 'PQ Seal: Encrypts this note locally with ML-KEM-768 + AES-256-GCM so cloud servers cannot read it, and hashes it for Starknet tamper-proof verification.'
            }
            aria-label={note.security.sealed ? 'Re-encrypt with PQ Seal' : 'Encrypt with PQ Seal'}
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
            <span className="hidden 2xl:inline">
              {note.security.sealed ? 'PQ Sealed' : 'Encrypt'}
            </span>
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
            onClick={() => void handleCopyMarkdown()}
            aria-label="Copy note as Markdown"
            title="Copy full note as Markdown"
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

      {/* Scrollable Writing & Smart Formatted Canvas */}
      <div ref={canvasRef} className="flex-1 overflow-y-auto px-5 md:px-10 py-7">
        <div className="max-w-[68ch] mx-auto space-y-5">
          {(() => {
            const limitError = validateNoteLimits({
              title: note.title,
              content: note.content,
              summary: note.summary,
              category: note.category,
              tags: note.tags,
              sealed: note.security.sealed,
            });
            return limitError ? (
              <div
                role="alert"
                className="px-3.5 py-2.5 rounded-xl bg-[var(--status-danger-muted)] border border-[var(--status-danger)]/35 text-xs text-[var(--status-danger)]"
              >
                {limitError} Shorten it before syncing to cloud.
              </div>
            ) : null;
          })()}

          {/* Title Input */}
          <div className="space-y-1">
            <input
              type="text"
              value={note.title}
              onChange={(e) => onUpdateNote(note.id, { title: e.target.value })}
              placeholder="Untitled thought…"
              aria-label="Note title"
              className="w-full bg-transparent font-display text-2xl md:text-[28px] font-semibold tracking-tight text-[var(--content-primary)] placeholder:text-[var(--content-tertiary)] focus:outline-none"
            />
            {!note.security.sealed && note.title.length >= MAX_NOTE_TITLE_CHARS - 40 && (
              <div
                className={`text-[11px] font-mono tabular-nums ${
                  note.title.length > MAX_NOTE_TITLE_CHARS
                    ? 'text-[var(--status-danger)]'
                    : 'text-[var(--content-tertiary)]'
                }`}
              >
                Title: {note.title.length} / {MAX_NOTE_TITLE_CHARS}
              </div>
            )}
          </div>

          {/* Interactive Tags & PQ Digest Row (Right-click or click × to delete) */}
          <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1.5 text-xs text-[var(--content-tertiary)] pb-3 border-b border-[var(--border-subtle)]">
            {note.tags.map((tag) => (
              <span
                key={tag}
                onContextMenu={(e) => handleOpenTagContextMenu(e, tag)}
                title="Click × to remove, or right-click for more tag actions"
                className="group/tag inline-flex items-center gap-1 text-[var(--content-secondary)] hover:text-[var(--content-primary)] font-mono transition-colors"
              >
                <button
                  type="button"
                  onClick={() => onSelectTagFilter(tag)}
                  className="inline-flex items-center gap-0.5 hover:text-[var(--accent)] cursor-pointer"
                >
                  <Hash className="w-3 h-3 opacity-60" />
                  <span>{tag}</span>
                </button>
                <button
                  type="button"
                  onClick={() => handleRemoveTag(tag)}
                  aria-label={`Remove tag ${tag}`}
                  title={`Remove #${tag} from note`}
                  className="w-4 h-4 rounded flex items-center justify-center text-[var(--content-tertiary)] hover:text-[var(--status-danger)] hover:bg-[var(--status-danger-muted)] transition-colors cursor-pointer"
                >
                  <X className="w-3 h-3" />
                </button>
              </span>
            ))}
            {note.tags.length < MAX_NOTE_TAGS_COUNT ? (
              <form onSubmit={handleAddTag} className="inline-flex items-center">
                <input
                  type="text"
                  value={newTagInput}
                  maxLength={MAX_NOTE_TAG_CHARS + 1}
                  onChange={(e) => setNewTagInput(e.target.value)}
                  placeholder="+ add tag"
                  aria-label="Add tag"
                  className="w-24 bg-transparent font-mono text-xs text-[var(--content-primary)] placeholder:text-[var(--content-tertiary)] focus:outline-none"
                />
              </form>
            ) : (
              <span className="font-mono text-[11px] text-[var(--content-tertiary)]">
                {note.tags.length}/{MAX_NOTE_TAGS_COUNT} tags
              </span>
            )}
            {note.security.sealed && note.security.contentDigest && (
              <span
                className="ml-auto inline-flex items-center gap-1 font-mono text-[11px] tabular-nums text-[var(--status-success)]"
                title="Encrypted locally with Post-Quantum ML-KEM-768 + AES-256-GCM"
              >
                <ShieldCheck className="w-3 h-3 shrink-0" />
                <span>ML-KEM-768 · {note.security.contentDigest.slice(0, 10)}…</span>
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

          {/* Executive Summary Block (editable & clearable so oversized summaries can always be fixed) */}
          {note.summary && (
            <div className="p-3.5 rounded-xl bg-[var(--surface-default)] border border-[var(--border-subtle)] cosmaxis-edge space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[11px] font-medium text-[var(--accent)]">
                  Approved Summary
                </span>
                <div className="flex items-center gap-2">
                  {!note.security.sealed && note.summary.length >= MAX_NOTE_SUMMARY_CHARS - 200 && (
                    <span
                      className={`text-[11px] font-mono tabular-nums ${
                        note.summary.length > MAX_NOTE_SUMMARY_CHARS
                          ? 'text-[var(--status-danger)]'
                          : 'text-[var(--content-tertiary)]'
                      }`}
                    >
                      {note.summary.length} / {MAX_NOTE_SUMMARY_CHARS}
                    </span>
                  )}
                  <button
                    type="button"
                    onClick={() => onUpdateNote(note.id, { summary: '' })}
                    aria-label="Clear summary"
                    className="text-[11px] text-[var(--content-tertiary)] hover:text-[var(--status-danger)] cursor-pointer"
                  >
                    Clear
                  </button>
                </div>
              </div>
              <textarea
                value={note.summary}
                onChange={(e) => onUpdateNote(note.id, { summary: e.target.value })}
                aria-label="Approved summary"
                rows={Math.min(6, Math.max(2, Math.ceil(note.summary.length / 90)))}
                className="w-full bg-transparent text-[13.5px] leading-relaxed text-[var(--content-secondary)] focus:text-[var(--content-primary)] focus:outline-none resize-y"
              />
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
                Open Smart View
              </button>
            </div>
          )}

          {editorMode === 'write' ? (
            <div className="space-y-3">
              {/* Permanent Zero-Shift Quick Markdown Format Bar */}
              <div
                role="toolbar"
                aria-label="Quick Markdown formatting"
                className="flex flex-wrap items-center justify-between gap-1.5 px-2.5 py-1.5 rounded-xl bg-[var(--surface-default)] border border-[var(--border-subtle)]"
              >
                <div className="flex flex-wrap items-center gap-1">
                  <button
                    type="button"
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => applyQuickFormat('heading')}
                    title="Insert Heading (##)"
                    className="h-7 px-2 rounded-md hover:bg-[var(--surface-raised)] text-[11.5px] font-medium text-[var(--content-secondary)] hover:text-[var(--content-primary)] inline-flex items-center gap-1 cursor-pointer"
                  >
                    <Heading2 className="w-3.5 h-3.5 text-[var(--accent)]" />
                    <span>H2</span>
                  </button>
                  <button
                    type="button"
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => applyQuickFormat('task')}
                    title="Insert Checklist Task (- [ ])"
                    className="h-7 px-2 rounded-md hover:bg-[var(--surface-raised)] text-[11.5px] font-medium text-[var(--content-secondary)] hover:text-[var(--content-primary)] inline-flex items-center gap-1 cursor-pointer"
                  >
                    <CheckSquare className="w-3.5 h-3.5 text-[var(--action-approve)]" />
                    <span>Task</span>
                  </button>
                  <button
                    type="button"
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => applyQuickFormat('bold')}
                    title="Bold (**text**)"
                    className="h-7 px-2 rounded-md hover:bg-[var(--surface-raised)] text-[11.5px] font-medium text-[var(--content-secondary)] hover:text-[var(--content-primary)] inline-flex items-center gap-1 cursor-pointer"
                  >
                    <Bold className="w-3.5 h-3.5" />
                    <span>Bold</span>
                  </button>
                  <button
                    type="button"
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => applyQuickFormat('code')}
                    title="Inline or Block Code"
                    className="h-7 px-2 rounded-md hover:bg-[var(--surface-raised)] text-[11.5px] font-medium text-[var(--content-secondary)] hover:text-[var(--content-primary)] inline-flex items-center gap-1 cursor-pointer"
                  >
                    <Code2 className="w-3.5 h-3.5 text-[#a78bfa]" />
                    <span>Code</span>
                  </button>
                  <button
                    type="button"
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => applyQuickFormat('quote')}
                    title="Insert Quote (>)"
                    className="h-7 px-2 rounded-md hover:bg-[var(--surface-raised)] text-[11.5px] font-medium text-[var(--content-secondary)] hover:text-[var(--content-primary)] inline-flex items-center gap-1 cursor-pointer"
                  >
                    <Quote className="w-3.5 h-3.5" />
                    <span>Quote</span>
                  </button>
                  <button
                    type="button"
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => applyQuickFormat('divider')}
                    title="Insert Divider (---)"
                    className="h-7 px-2 rounded-md hover:bg-[var(--surface-raised)] text-[11.5px] font-medium text-[var(--content-secondary)] hover:text-[var(--content-primary)] inline-flex items-center gap-1 cursor-pointer"
                  >
                    <Minus className="w-3.5 h-3.5" />
                  </button>
                </div>

                <button
                  type="button"
                  onClick={() => setEditorMode('blocks')}
                  className="h-7 px-2.5 rounded-md bg-[var(--surface-raised)] hover:bg-[var(--surface-overlay)] border border-[var(--border-subtle)] text-[11px] font-medium text-[var(--accent)] inline-flex items-center gap-1 cursor-pointer whitespace-nowrap"
                >
                  <Eye className="w-3 h-3" />
                  <span>Preview Smart View</span>
                </button>
              </div>

              <GhostSuggestTextarea
                textareaRef={textareaRef}
                value={note.content}
                onChange={(nextVal) => onUpdateNote(note.id, { content: nextVal })}
                allNotes={allNotes}
                isMono={note.category === NoteCategory.CODE}
                rows={18}
                ariaLabel="Note content"
                placeholder="Dump your thoughts or paste code in any language—no ``` needed (press Tab to accept inline ghost suggestions)…"
              />
            </div>
          ) : (
            /* Smart View: Rich Formatted Markdown (Headings, Interactive Checklists, Bold/Code) + Auto-Detected Code Blocks */
            <div className="space-y-4" aria-label="Smart View formatted note">
              {parsedBlocks.length === 0 ? (
                <div className="py-8 text-center space-y-2 rounded-xl border border-dashed border-[var(--border-subtle)]">
                  <p className="text-sm text-[var(--content-tertiary)]">
                    Empty note. Start writing with Cursor-style Tab autocomplete.
                  </p>
                  <button
                    type="button"
                    onClick={switchToWriteAndFocus}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[var(--surface-raised)] hover:bg-[var(--surface-overlay)] border border-[var(--border-default)] text-xs font-medium text-[var(--content-primary)] cursor-pointer"
                  >
                    <PenLine className="w-3.5 h-3.5 text-[var(--accent)]" />
                    Start Writing
                  </button>
                </div>
              ) : (
                parsedBlocks.map((block) => {
                  if (block.kind === 'prose') {
                    const mdLines = parseMarkdownProseLines(block.content, block.startLine);
                    return (
                      <div
                        key={block.id}
                        onDoubleClick={switchToWriteAndFocus}
                        title="Double-click anywhere to edit in Write mode"
                        className="space-y-1.5"
                      >
                        {mdLines.map((node) => {
                          switch (node.kind) {
                            case 'blank':
                              return <div key={node.lineIndex} className="h-2" />;
                            case 'divider':
                              return (
                                <hr
                                  key={node.lineIndex}
                                  className="my-4 border-[var(--border-subtle)]"
                                />
                              );
                            case 'heading': {
                              const sizeClass =
                                node.level === 1
                                  ? 'text-xl font-semibold mt-4 mb-1.5'
                                  : node.level === 2
                                  ? 'text-[17px] font-semibold mt-4 mb-1'
                                  : 'text-[15px] font-semibold mt-3 mb-0.5 text-[var(--content-primary)]/95';
                              return (
                                <div
                                  key={node.lineIndex}
                                  className={`font-display tracking-tight text-[var(--content-primary)] ${sizeClass}`}
                                >
                                  <InlineMarkdownSpans
                                    spans={node.spans}
                                    onClickTag={onSelectTagFilter}
                                  />
                                </div>
                              );
                            }
                            case 'checkbox':
                              return (
                                <div
                                  key={node.lineIndex}
                                  className="flex items-start gap-2.5 py-1 px-2 -mx-2 rounded-lg hover:bg-[var(--surface-default)] transition-colors group/chk"
                                >
                                  <button
                                    type="button"
                                    role="checkbox"
                                    aria-checked={node.checked}
                                    aria-label={node.text}
                                    onClick={() => toggleChecklistLine(node.lineIndex)}
                                    className={`mt-0.5 w-[18px] h-[18px] rounded-[5px] border flex items-center justify-center shrink-0 transition-all cursor-pointer ${
                                      node.checked
                                        ? 'bg-[var(--action-approve)] border-[var(--action-approve)] text-[var(--action-approve-text)]'
                                        : 'border-[var(--border-strong)] bg-[var(--surface-default)] hover:border-[var(--action-approve)]'
                                    }`}
                                  >
                                    {node.checked && <Check className="w-3 h-3 stroke-[3]" />}
                                  </button>
                                  <span
                                    className={`text-[15px] leading-[1.6] select-text ${
                                      node.checked
                                        ? 'line-through text-[var(--content-tertiary)]'
                                        : 'text-[var(--content-primary)]'
                                    }`}
                                  >
                                    <InlineMarkdownSpans
                                      spans={node.spans}
                                      onClickTag={onSelectTagFilter}
                                    />
                                  </span>
                                </div>
                              );
                            case 'bullet':
                              return (
                                <div
                                  key={node.lineIndex}
                                  className="flex items-start gap-2.5 pl-1 text-[15px] leading-[1.7] text-[var(--content-primary)]"
                                >
                                  <span
                                    aria-hidden="true"
                                    className="mt-[10px] w-1.5 h-1.5 rounded-full bg-[var(--accent)]/80 shrink-0"
                                  />
                                  <span className="flex-1">
                                    <InlineMarkdownSpans
                                      spans={node.spans}
                                      onClickTag={onSelectTagFilter}
                                    />
                                  </span>
                                </div>
                              );
                            case 'numbered':
                              return (
                                <div
                                  key={node.lineIndex}
                                  className="flex items-start gap-2.5 pl-1 text-[15px] leading-[1.7] text-[var(--content-primary)]"
                                >
                                  <span className="font-mono text-xs tabular-nums text-[var(--accent)] mt-1 shrink-0 min-w-[1.25rem]">
                                    {node.marker}
                                  </span>
                                  <span className="flex-1">
                                    <InlineMarkdownSpans
                                      spans={node.spans}
                                      onClickTag={onSelectTagFilter}
                                    />
                                  </span>
                                </div>
                              );
                            case 'blockquote':
                              return (
                                <blockquote
                                  key={node.lineIndex}
                                  className="px-3.5 py-2 rounded-lg bg-[var(--surface-default)] border border-[var(--border-subtle)] text-[14.5px] leading-relaxed text-[var(--content-secondary)] italic"
                                >
                                  <InlineMarkdownSpans
                                    spans={node.spans}
                                    onClickTag={onSelectTagFilter}
                                  />
                                </blockquote>
                              );
                            default:
                              return (
                                <p
                                  key={node.lineIndex}
                                  className="text-[15px] leading-[1.75] text-[var(--content-primary)]"
                                >
                                  <InlineMarkdownSpans
                                    spans={node.spans}
                                    onClickTag={onSelectTagFilter}
                                  />
                                </p>
                              );
                          }
                        })}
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

              <div className="pt-3 border-t border-[var(--border-subtle)] flex flex-wrap items-center justify-between gap-2 text-xs text-[var(--content-tertiary)]">
                <span>Double-click any text to edit · Highlight to copy</span>
                <button
                  type="button"
                  onClick={switchToWriteAndFocus}
                  className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-[var(--surface-default)] hover:bg-[var(--surface-raised)] border border-[var(--border-subtle)] text-[var(--accent)] font-medium cursor-pointer"
                >
                  <PenLine className="w-3.5 h-3.5" />
                  Edit in Write mode
                </button>
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Floating Highlight-to-Copy Selection Bar */}
      <HighlightCopyPopover
        containerRef={canvasRef}
        onCopied={(snippet) =>
          onShowToast?.(
            `Copied "${snippet.length > 36 ? `${snippet.slice(0, 36)}…` : snippet}"`,
            'success'
          )
        }
        onAddAsTask={handleAddHighlightAsTask}
      />

      {/* Right-Click Context Menu for Editor Tags */}
      <ContextMenu menu={contextMenu} onClose={() => setContextMenu(null)} />
    </article>
  );
};
