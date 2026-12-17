import React, { useState, useEffect, useMemo } from 'react';
import {
  Pin,
  Trash2,
  Copy,
  Check,
  Download,
  Plus,
  X,
  ArrowLeft,
  Sparkles,
  Square,
  CheckSquare,
} from 'lucide-react';
import { Note, NoteType } from '../types';

interface NoteEditorProps {
  note: Note | null;
  breadcrumbSection: string;
  onUpdate: (id: string, patch: Partial<Pick<Note, 'title' | 'content' | 'type' | 'tags'>>) => void;
  onTogglePin: (id: string) => void;
  onDelete: (id: string) => void;
  onCreateNew: () => void;
  onQuickCapture: () => void;
  onOpenAi: () => void;
  onBackToList?: () => void;
}

const NOTE_TYPES: { id: NoteType; label: string }[] = [
  { id: NoteType.TEXT, label: 'Note' },
  { id: NoteType.TASK, label: 'Task' },
  { id: NoteType.IDEA, label: 'Idea' },
  { id: NoteType.CODE, label: 'Code' },
];

export const NoteEditor: React.FC<NoteEditorProps> = ({
  note,
  breadcrumbSection,
  onUpdate,
  onTogglePin,
  onDelete,
  onCreateNew,
  onQuickCapture,
  onOpenAi,
  onBackToList,
}) => {
  const [copied, setCopied] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [isAddingTag, setIsAddingTag] = useState(false);
  const [tagDraft, setTagDraft] = useState('');
  const [taskMode, setTaskMode] = useState<'checklist' | 'write'>('checklist');
  const [newTaskLine, setNewTaskLine] = useState('');

  useEffect(() => {
    setConfirmDelete(false);
    setIsAddingTag(false);
    setTagDraft('');
    setCopied(false);
    setNewTaskLine('');
  }, [note?.id]);

  const wordCount = useMemo(() => {
    if (!note) return 0;
    const text = `${note.title} ${note.content}`.trim();
    if (!text) return 0;
    return text.split(/\s+/).length;
  }, [note]);

  const readMinutes = Math.max(1, Math.ceil(wordCount / 220));

  const parsedTaskLines = useMemo(() => {
    if (!note || note.type !== NoteType.TASK) return [];
    return note.content.split('\n').map((raw, index) => {
      const checkedMatch = raw.match(/^\s*-\s*\[([xX ])\]\s*(.*)$/);
      if (checkedMatch) {
        return {
          index,
          isTask: true,
          checked: checkedMatch[1].toLowerCase() === 'x',
          text: checkedMatch[2],
          raw,
        };
      }
      return { index, isTask: false, checked: false, text: raw, raw };
    });
  }, [note]);

  const hasChecklistItems = parsedTaskLines.some((item) => item.isTask);

  const handleCopy = async () => {
    if (!note) return;
    const payload = note.type === NoteType.CODE ? note.content : `${note.title}\n\n${note.content}`;
    try {
      await navigator.clipboard.writeText(payload);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      // Clipboard may be unavailable in restricted contexts
    }
  };

  const handleExportMarkdown = () => {
    if (!note) return;
    const safeFilename = (note.title.trim() || 'untitled-note')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '');
    const tagsLine = note.tags.length ? `Tags: ${note.tags.map((t) => `#${t}`).join(' ')}\n\n` : '';
    const body =
      note.type === NoteType.CODE
        ? `# ${note.title || 'Untitled Snippet'}\n\n${tagsLine}\`\`\`\n${note.content}\n\`\`\`\n`
        : `# ${note.title || 'Untitled Note'}\n\n${tagsLine}${note.content}\n`;

    const blob = new Blob([body], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `${safeFilename || 'note'}.md`;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  };

  const handleAddTag = (e: React.FormEvent) => {
    e.preventDefault();
    if (!note) return;
    const cleaned = tagDraft.trim().toLowerCase().replace(/^#/, '').replace(/\s+/g, '-');
    if (cleaned && !note.tags.includes(cleaned)) {
      onUpdate(note.id, { tags: [...note.tags, cleaned] });
    }
    setTagDraft('');
    setIsAddingTag(false);
  };

  const handleRemoveTag = (tagToRemove: string) => {
    if (!note) return;
    onUpdate(note.id, { tags: note.tags.filter((t) => t !== tagToRemove) });
  };

  const toggleTaskLine = (lineIndex: number) => {
    if (!note) return;
    const lines = note.content.split('\n');
    const target = lines[lineIndex];
    if (/^\s*-\s*\[ \]/.test(target)) {
      lines[lineIndex] = target.replace(/^(\s*-\s*)\[ \]/, '$1[x]');
    } else if (/^\s*-\s*\[[xX]\]/.test(target)) {
      lines[lineIndex] = target.replace(/^(\s*-\s*)\[[xX]\]/, '$1[ ]');
    }
    onUpdate(note.id, { content: lines.join('\n') });
  };

  const handleAppendTask = (e: React.FormEvent) => {
    e.preventDefault();
    if (!note || !newTaskLine.trim()) return;
    const prefix = note.content.trim().length > 0 ? `${note.content.trimEnd()}\n` : '';
    onUpdate(note.id, { content: `${prefix}- [ ] ${newTaskLine.trim()}` });
    setNewTaskLine('');
  };

  if (!note) {
    return (
      <section className="flex-1 flex flex-col bg-white dark:bg-[#0B0F17] min-w-0">
        <header className="h-14 px-6 border-b border-slate-200/80 dark:border-slate-800/80 flex items-center justify-between gap-4 shrink-0">
          <div className="text-xs text-slate-500 dark:text-slate-400 truncate">
            Workspace <span className="mx-1.5 text-slate-300 dark:text-slate-600">/</span>{' '}
            <span className="text-slate-900 dark:text-slate-200 font-medium">{breadcrumbSection}</span>
          </div>
          <button
            type="button"
            onClick={onOpenAi}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md text-xs font-medium text-slate-700 dark:text-slate-300 border border-slate-200 dark:border-slate-800 hover:bg-slate-50 dark:hover:bg-slate-800/80 transition-colors whitespace-nowrap shrink-0"
          >
            <Sparkles size={13} className="text-blue-600 dark:text-blue-400" />
            <span>Assistant</span>
          </button>
        </header>

        <div className="flex-1 flex flex-col items-center justify-center px-6 text-center">
          <div className="max-w-sm">
            <h2 className="font-heading text-lg font-semibold text-slate-900 dark:text-slate-100 mb-2">
              No note selected
            </h2>
            <p className="text-sm text-slate-500 dark:text-slate-400 mb-6 leading-relaxed">
              Choose an entry from the list to read or edit, or create a new document to start writing.
            </p>
            <div className="flex items-center justify-center gap-3">
              <button
                type="button"
                onClick={onCreateNew}
                className="px-4 py-2 rounded-lg bg-slate-900 hover:bg-slate-800 dark:bg-slate-100 dark:hover:bg-white text-white dark:text-slate-900 text-sm font-medium transition-colors whitespace-nowrap"
              >
                New Note
              </button>
              <button
                type="button"
                onClick={onQuickCapture}
                className="px-4 py-2 rounded-lg border border-slate-200 dark:border-slate-800 text-slate-700 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800/70 text-sm font-medium transition-colors whitespace-nowrap"
              >
                Quick Capture
              </button>
            </div>
          </div>
        </div>
      </section>
    );
  }

  return (
    <section className="flex-1 flex flex-col bg-white dark:bg-[#0B0F17] min-w-0 h-full">
      {/* Contextual Top Bar */}
      <header className="h-14 px-4 sm:px-6 border-b border-slate-200/80 dark:border-slate-800/80 flex items-center justify-between gap-4 shrink-0">
        <div className="flex items-center gap-2 min-w-0">
          {onBackToList && (
            <button
              type="button"
              onClick={onBackToList}
              aria-label="Back to notes list"
              className="md:hidden p-1.5 -ml-1 rounded-md text-slate-500 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors shrink-0"
            >
              <ArrowLeft size={17} />
            </button>
          )}
          <div className="flex items-center gap-1.5 text-xs text-slate-500 dark:text-slate-400 min-w-0">
            <span className="hidden sm:inline shrink-0">Workspace</span>
            <span className="hidden sm:inline text-slate-300 dark:text-slate-700 shrink-0">/</span>
            <span className="shrink-0">{breadcrumbSection}</span>
            <span className="text-slate-300 dark:text-slate-700 shrink-0">/</span>
            <span className="text-slate-900 dark:text-slate-200 font-medium truncate">
              {note.title.trim() || 'Untitled Note'}
            </span>
          </div>
        </div>

        <div className="flex items-center gap-1 shrink-0">
          <button
            type="button"
            onClick={() => onTogglePin(note.id)}
            aria-label={note.pinned ? 'Unpin note' : 'Pin note'}
            title={note.pinned ? 'Unpin note' : 'Pin note'}
            className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-md text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
              note.pinned
                ? 'bg-blue-50 dark:bg-blue-950/60 text-blue-700 dark:text-blue-300'
                : 'text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800 hover:text-slate-900 dark:hover:text-slate-100'
            }`}
          >
            <Pin size={14} />
            <span className="hidden sm:inline">{note.pinned ? 'Pinned' : 'Pin'}</span>
          </button>

          <button
            type="button"
            onClick={handleCopy}
            aria-label="Copy note content"
            title="Copy to clipboard"
            className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-md text-xs font-medium text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800 hover:text-slate-900 dark:hover:text-slate-100 transition-colors whitespace-nowrap shrink-0"
          >
            {copied ? <Check size={14} className="text-emerald-600 dark:text-emerald-400" /> : <Copy size={14} />}
            <span className="hidden xl:inline">{copied ? 'Copied' : 'Copy'}</span>
          </button>

          <button
            type="button"
            onClick={handleExportMarkdown}
            aria-label="Export note as Markdown"
            title="Export as Markdown"
            className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-md text-xs font-medium text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800 hover:text-slate-900 dark:hover:text-slate-100 transition-colors whitespace-nowrap shrink-0"
          >
            <Download size={14} />
            <span className="hidden xl:inline">Export</span>
          </button>

          {confirmDelete ? (
            <div className="flex items-center gap-1 ml-1">
              <button
                type="button"
                onClick={() => onDelete(note.id)}
                className="px-2.5 py-1.5 rounded-md bg-red-600 hover:bg-red-700 text-white text-xs font-medium transition-colors whitespace-nowrap shrink-0"
              >
                Confirm Delete
              </button>
              <button
                type="button"
                onClick={() => setConfirmDelete(false)}
                className="px-2 py-1.5 rounded-md text-xs text-slate-500 hover:text-slate-900 dark:hover:text-slate-200 transition-colors whitespace-nowrap shrink-0"
              >
                Cancel
              </button>
            </div>
          ) : (
            <button
              type="button"
              onClick={() => setConfirmDelete(true)}
              aria-label="Delete note"
              title="Delete note"
              className="p-2 rounded-md text-slate-500 dark:text-slate-400 hover:bg-red-50 dark:hover:bg-red-950/50 hover:text-red-600 dark:hover:text-red-400 transition-colors shrink-0"
            >
              <Trash2 size={14} />
            </button>
          )}

          <div className="w-px h-4 bg-slate-200 dark:bg-slate-800 mx-1 hidden sm:block" />

          <button
            type="button"
            onClick={onOpenAi}
            className="hidden sm:inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md text-xs font-medium text-slate-700 dark:text-slate-200 border border-slate-200 dark:border-slate-700/80 hover:bg-slate-50 dark:hover:bg-slate-800/80 transition-colors whitespace-nowrap shrink-0"
          >
            <Sparkles size={13} className="text-blue-600 dark:text-blue-400" />
            <span>Assistant</span>
          </button>
        </div>
      </header>

      {/* Main Document Canvas */}
      <div className="flex-1 overflow-y-auto">
        <div className="max-w-3xl mx-auto px-5 sm:px-10 py-8 sm:py-10">
          {/* Category & Task Mode Toolbar */}
          <div className="flex flex-wrap items-center justify-between gap-3 mb-6">
            <div
              role="group"
              aria-label="Note category"
              className="inline-flex items-center gap-0.5 p-0.5 bg-slate-100 dark:bg-slate-900 border border-slate-200/80 dark:border-slate-800 rounded-lg"
            >
              {NOTE_TYPES.map((item) => {
                const active = note.type === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => onUpdate(note.id, { type: item.id })}
                    className={`px-3 py-1 text-xs font-medium rounded-md transition-colors whitespace-nowrap ${
                      active
                        ? 'bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 shadow-xs'
                        : 'text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
                    }`}
                  >
                    {item.label}
                  </button>
                );
              })}
            </div>

            {note.type === NoteType.TASK && (
              <div
                role="group"
                aria-label="Task view mode"
                className="inline-flex items-center gap-0.5 p-0.5 bg-slate-100 dark:bg-slate-900 border border-slate-200/80 dark:border-slate-800 rounded-lg"
              >
                <button
                  type="button"
                  onClick={() => setTaskMode('checklist')}
                  className={`px-2.5 py-1 text-xs font-medium rounded-md transition-colors whitespace-nowrap ${
                    taskMode === 'checklist'
                      ? 'bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 shadow-xs'
                      : 'text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
                  }`}
                >
                  Checklist
                </button>
                <button
                  type="button"
                  onClick={() => setTaskMode('write')}
                  className={`px-2.5 py-1 text-xs font-medium rounded-md transition-colors whitespace-nowrap ${
                    taskMode === 'write'
                      ? 'bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 shadow-xs'
                      : 'text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
                  }`}
                >
                  Plain Text
                </button>
              </div>
            )}
          </div>

          {/* Document Title */}
          <input
            type="text"
            value={note.title}
            onChange={(e) => onUpdate(note.id, { title: e.target.value })}
            placeholder="Untitled Note"
            aria-label="Note title"
            className="w-full bg-transparent border-0 outline-none focus-visible:outline-none font-heading text-2xl sm:text-3xl font-bold tracking-tight text-slate-950 dark:text-white placeholder-slate-300 dark:placeholder-slate-700 mb-3"
          />

          {/* Quiet Unboxed Metadata */}
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-slate-500 dark:text-slate-400 tabular-nums pb-4 border-b border-slate-200/80 dark:border-slate-800/80">
            <span>
              Updated{' '}
              {new Date(note.updatedAt || note.createdAt).toLocaleString(undefined, {
                month: 'short',
                day: 'numeric',
                year: 'numeric',
                hour: 'numeric',
                minute: '2-digit',
              })}
            </span>
            <span aria-hidden="true">·</span>
            <span>{wordCount} {wordCount === 1 ? 'word' : 'words'}</span>
            <span aria-hidden="true">·</span>
            <span>{readMinutes} min read</span>
          </div>

          {/* Inline Tags Strip (Unboxed Editorial Text Tags) */}
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 py-3 mb-5 border-b border-slate-100 dark:border-slate-800/60">
            {note.tags.map((tag) => (
              <span
                key={tag}
                className="group inline-flex items-center gap-1 text-xs font-mono text-slate-500 dark:text-slate-400"
              >
                <span>#{tag}</span>
                <button
                  type="button"
                  onClick={() => handleRemoveTag(tag)}
                  aria-label={`Remove tag ${tag}`}
                  className="opacity-50 group-hover:opacity-100 hover:text-slate-900 dark:hover:text-slate-100 transition-opacity"
                >
                  <X size={11} />
                </button>
              </span>
            ))}

            {isAddingTag ? (
              <form onSubmit={handleAddTag} className="inline-flex items-center gap-1">
                <span className="text-xs font-mono text-slate-400">#</span>
                <input
                  type="text"
                  autoFocus
                  value={tagDraft}
                  onChange={(e) => setTagDraft(e.target.value)}
                  onBlur={() => {
                    if (!tagDraft.trim()) setIsAddingTag(false);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Escape') {
                      setTagDraft('');
                      setIsAddingTag(false);
                    }
                  }}
                  placeholder="tag-name"
                  className="w-28 bg-transparent text-xs font-mono text-slate-900 dark:text-slate-100 placeholder-slate-400 border-b border-slate-300 dark:border-slate-700 focus:border-blue-600 focus:outline-none py-0.5"
                />
              </form>
            ) : (
              <button
                type="button"
                onClick={() => setIsAddingTag(true)}
                className="inline-flex items-center gap-1 text-xs text-slate-400 hover:text-slate-700 dark:text-slate-500 dark:hover:text-slate-300 transition-colors"
              >
                <Plus size={12} />
                <span>Add tag</span>
              </button>
            )}
          </div>

          {/* Content Area: Code / Task Checklist / Standard Editorial Prose */}
          {note.type === NoteType.CODE ? (
            <div className="rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-[#0F1523] overflow-hidden">
              <div className="px-4 py-2 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between text-xs text-slate-500 dark:text-slate-400">
                <span className="font-mono tabular-nums">
                  {note.content.split('\n').length} lines
                </span>
                <button
                  type="button"
                  onClick={handleCopy}
                  className="inline-flex items-center gap-1.5 text-xs font-medium text-slate-600 dark:text-slate-300 hover:text-slate-950 dark:hover:text-white transition-colors"
                >
                  {copied ? <Check size={13} className="text-emerald-600 dark:text-emerald-400" /> : <Copy size={13} />}
                  <span>{copied ? 'Copied snippet' : 'Copy snippet'}</span>
                </button>
              </div>
              <textarea
                value={note.content}
                onChange={(e) => onUpdate(note.id, { content: e.target.value })}
                placeholder="// Paste or write code snippet..."
                spellCheck={false}
                aria-label="Code snippet content"
                className="w-full min-h-[420px] p-5 bg-transparent border-0 outline-none focus-visible:outline-none resize-y font-mono text-[13px] leading-6 text-slate-800 dark:text-slate-200 placeholder-slate-400 dark:placeholder-slate-600"
              />
            </div>
          ) : note.type === NoteType.TASK && taskMode === 'checklist' ? (
            <div className="space-y-4">
              {hasChecklistItems ? (
                <div className="divide-y divide-slate-100 dark:divide-slate-800/70">
                  {parsedTaskLines.map((line) =>
                    line.isTask ? (
                      <label
                        key={line.index}
                        className="flex items-start gap-3 py-2.5 cursor-pointer group"
                      >
                        <button
                          type="button"
                          onClick={() => toggleTaskLine(line.index)}
                          aria-label={line.checked ? 'Mark task incomplete' : 'Mark task complete'}
                          className="mt-0.5 text-slate-400 group-hover:text-blue-600 dark:group-hover:text-blue-400 transition-colors shrink-0"
                        >
                          {line.checked ? (
                            <CheckSquare size={17} className="text-blue-600 dark:text-blue-400" />
                          ) : (
                            <Square size={17} />
                          )}
                        </button>
                        <span
                          onClick={() => toggleTaskLine(line.index)}
                          className={`text-[15px] leading-relaxed ${
                            line.checked
                              ? 'line-through text-slate-400 dark:text-slate-500'
                              : 'text-slate-800 dark:text-slate-200'
                          }`}
                        >
                          {line.text || 'Untitled task'}
                        </span>
                      </label>
                    ) : line.text.trim() ? (
                      <p
                        key={line.index}
                        className="py-2 text-sm text-slate-600 dark:text-slate-400 leading-relaxed"
                      >
                        {line.text}
                      </p>
                    ) : null
                  )}
                </div>
              ) : (
                <p className="text-sm text-slate-500 dark:text-slate-400">
                  No checklist items yet. Add one below or switch to Plain Text to write freely.
                </p>
              )}

              <form onSubmit={handleAppendTask} className="flex items-center gap-2 pt-2">
                <input
                  type="text"
                  value={newTaskLine}
                  onChange={(e) => setNewTaskLine(e.target.value)}
                  placeholder="Add a task item and press Enter..."
                  className="flex-1 bg-slate-50 dark:bg-slate-900/70 border border-slate-200 dark:border-slate-800 rounded-lg px-3.5 py-2 text-sm text-slate-900 dark:text-slate-100 placeholder-slate-400 dark:placeholder-slate-500 focus:border-blue-600 focus:outline-none transition-colors"
                />
                <button
                  type="submit"
                  className="px-4 py-2 rounded-lg bg-slate-900 hover:bg-slate-800 dark:bg-slate-100 dark:hover:bg-white text-white dark:text-slate-900 text-xs font-medium transition-colors whitespace-nowrap shrink-0"
                >
                  Add Task
                </button>
              </form>
            </div>
          ) : (
            <textarea
              value={note.content}
              onChange={(e) => onUpdate(note.id, { content: e.target.value })}
              placeholder="Start writing..."
              aria-label="Note body"
              className="w-full min-h-[460px] bg-transparent border-0 outline-none focus-visible:outline-none resize-none text-[15px] sm:text-base leading-[1.75] text-slate-800 dark:text-slate-200 placeholder-slate-400 dark:placeholder-slate-600"
            />
          )}
        </div>
      </div>
    </section>
  );
};
