import React from 'react';
import { Pin } from 'lucide-react';
import { Note, NoteType } from '../types';

interface NoteCardProps {
  note: Note;
  isSelected: boolean;
  onSelect: (note: Note) => void;
}

const TYPE_LABELS: Record<NoteType, string> = {
  [NoteType.TEXT]: 'Note',
  [NoteType.TASK]: 'Task',
  [NoteType.IDEA]: 'Idea',
  [NoteType.CODE]: 'Code',
};

const formatRelativeDate = (timestamp: number): string => {
  const diffMs = Date.now() - timestamp;
  const diffMins = Math.floor(diffMs / 60000);
  if (diffMins < 1) return 'Just now';
  if (diffMins < 60) return `${diffMins}m ago`;
  const diffHours = Math.floor(diffMins / 60);
  if (diffHours < 24) return `${diffHours}h ago`;
  const diffDays = Math.floor(diffHours / 24);
  if (diffDays < 7) return `${diffDays}d ago`;
  return new Date(timestamp).toLocaleDateString(undefined, {
    month: 'short',
    day: 'numeric',
  });
};

const getTaskProgress = (content: string): string | null => {
  const lines = content.split('\n');
  let total = 0;
  let done = 0;
  for (const line of lines) {
    if (/^\s*-\s*\[[ xX]\]/.test(line)) {
      total += 1;
      if (/^\s*-\s*\[[xX]\]/.test(line)) done += 1;
    }
  }
  return total > 0 ? `${done}/${total} done` : null;
};

const getPreviewText = (content: string, type: NoteType): string => {
  const cleaned = content
    .split('\n')
    .map((line) => line.replace(/^\s*-\s*\[[ xX]\]\s*/, '').trim())
    .filter(Boolean)
    .join(' ');
  if (!cleaned) return type === NoteType.CODE ? 'Empty snippet' : 'No additional text';
  return cleaned;
};

export const NoteCard: React.FC<NoteCardProps> = ({ note, isSelected, onSelect }) => {
  const timestamp = note.updatedAt || note.createdAt;
  const taskProgress = note.type === NoteType.TASK ? getTaskProgress(note.content) : null;
  const preview = getPreviewText(note.content, note.type);

  return (
    <button
      type="button"
      onClick={() => onSelect(note)}
      aria-current={isSelected ? 'true' : undefined}
      className={`w-full text-left px-4 py-3.5 border-b border-slate-200/75 dark:border-slate-800/75 transition-colors duration-150 block focus-visible:outline-inset ${
        isSelected
          ? 'bg-slate-100 dark:bg-slate-800/80'
          : 'bg-transparent hover:bg-slate-50 dark:hover:bg-slate-800/40'
      }`}
    >
      <div className="flex items-start justify-between gap-2 mb-1">
        <h3
          className={`font-heading text-sm font-semibold truncate leading-snug ${
            isSelected
              ? 'text-slate-950 dark:text-white'
              : 'text-slate-900 dark:text-slate-100'
          }`}
        >
          {note.title.trim() || 'Untitled Note'}
        </h3>
        {note.pinned && (
          <Pin
            size={12}
            aria-label="Pinned note"
            className="text-blue-600 dark:text-blue-400 shrink-0 mt-1"
          />
        )}
      </div>

      <p
        className={`text-xs leading-relaxed line-clamp-2 mb-2 ${
          note.type === NoteType.CODE
            ? 'font-mono text-[11px] text-slate-600 dark:text-slate-400'
            : 'text-slate-500 dark:text-slate-400'
        }`}
      >
        {preview}
      </p>

      <div className="flex items-center gap-1.5 text-[11px] text-slate-400 dark:text-slate-500 tabular-nums truncate">
        <span className="font-medium text-slate-500 dark:text-slate-400">
          {TYPE_LABELS[note.type]}
        </span>
        <span aria-hidden="true">·</span>
        <span>{formatRelativeDate(timestamp)}</span>
        {taskProgress && (
          <>
            <span aria-hidden="true">·</span>
            <span>{taskProgress}</span>
          </>
        )}
        {!taskProgress && note.tags.length > 0 && (
          <>
            <span aria-hidden="true">·</span>
            <span className="truncate">#{note.tags[0]}</span>
          </>
        )}
      </div>
    </button>
  );
};
