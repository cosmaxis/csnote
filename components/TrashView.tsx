import React, { useState } from 'react';
import { Trash2, RotateCcw, AlertTriangle, Clock } from 'lucide-react';
import { Note } from '../types';
import { TRASH_RETENTION_DAYS } from '../core/trashRetention';
import { CategoryIcon } from './BrandIcons';
import { formatRelativeTime } from './NoteStream';

interface TrashViewProps {
  trashedNotes: Note[];
  onRestoreNote: (id: string) => void;
  onRestoreAll: () => void;
  onPermanentDelete: (id: string) => void;
  onEmptyTrash: () => void;
}

export const TrashView: React.FC<TrashViewProps> = ({
  trashedNotes,
  onRestoreNote,
  onRestoreAll,
  onPermanentDelete,
  onEmptyTrash,
}) => {
  const [confirmEmpty, setConfirmEmpty] = useState(false);

  const sorted = [...trashedNotes].sort((a, b) => (b.deletedAt ?? 0) - (a.deletedAt ?? 0));
  const restorableCount = sorted.filter((note) => !note.security.locked).length;

  return (
    <div className="flex flex-col h-full bg-[var(--surface-base)] overflow-y-auto">
      <header className="px-5 md:px-8 py-5 border-b border-[var(--border-subtle)] flex flex-wrap items-center justify-between gap-4 shrink-0">
        <div>
          <div className="flex items-center gap-2">
            <Trash2 className="w-5 h-5 text-[var(--status-danger)]" />
            <h1 className="font-display text-lg font-semibold tracking-tight text-[var(--content-primary)]">
              Trash &amp; Recovery
            </h1>
          </div>
          <p className="text-xs text-[var(--content-secondary)] mt-0.5">
            Deleted notes can be restored for {TRASH_RETENTION_DAYS} days.
          </p>
        </div>

        {sorted.length > 0 && (
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={onRestoreAll}
              disabled={restorableCount === 0}
              title={restorableCount === 0 ? 'Restore sealed notes on a device with their key' : undefined}
              className="h-9 px-3.5 rounded-lg bg-[var(--action-approve)] hover:bg-[var(--action-approve-hover)] text-[var(--action-approve-text)] text-xs font-semibold inline-flex items-center gap-1.5 transition-colors cursor-pointer whitespace-nowrap"
            >
              <RotateCcw className="w-3.5 h-3.5" />
              Restore All ({restorableCount})
            </button>

            {confirmEmpty ? (
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => {
                    setConfirmEmpty(false);
                    onEmptyTrash();
                  }}
                  className="h-9 px-3.5 rounded-lg bg-[var(--status-danger)] text-white text-xs font-semibold cursor-pointer whitespace-nowrap"
                >
                  Confirm Empty
                </button>
                <button
                  type="button"
                  onClick={() => setConfirmEmpty(false)}
                  className="h-9 px-3 rounded-lg bg-[var(--surface-raised)] text-[var(--content-secondary)] text-xs cursor-pointer"
                >
                  Cancel
                </button>
              </div>
            ) : (
              <button
                type="button"
                onClick={() => setConfirmEmpty(true)}
                className="h-9 px-3.5 rounded-lg bg-[var(--surface-default)] hover:bg-[var(--status-danger-muted)] border border-[var(--border-subtle)] hover:border-[var(--status-danger)]/40 text-xs font-medium text-[var(--status-danger)] inline-flex items-center gap-1.5 transition-colors cursor-pointer whitespace-nowrap"
              >
                <Trash2 className="w-3.5 h-3.5" />
                Empty Trash
              </button>
            )}
          </div>
        )}
      </header>

      <div className="flex-1 px-5 md:px-8 py-6 max-w-4xl">
        {sorted.length === 0 ? (
          <div className="py-16 text-center space-y-2.5 rounded-2xl border border-dashed border-[var(--border-subtle)]">
            <Trash2 className="w-7 h-7 mx-auto text-[var(--content-tertiary)] opacity-60" />
            <p className="font-display text-sm font-medium text-[var(--content-primary)]">
              Trash is empty
            </p>
            <p className="text-xs text-[var(--content-secondary)] max-w-sm mx-auto">
              Whenever you delete a note, it moves here first so you can undo or restore it anytime.
            </p>
          </div>
        ) : (
          <div className="space-y-2.5">
            {sorted.map((note) => {
              const deletedAt = note.deletedAt ?? Date.now();
              const elapsedDays = Math.floor((Date.now() - deletedAt) / 86_400_000);
              const daysLeft = Math.max(1, TRASH_RETENTION_DAYS - elapsedDays);

              return (
                <div
                  key={note.id}
                  className="p-4 rounded-xl bg-[var(--surface-default)] border border-[var(--border-subtle)] flex flex-wrap items-start justify-between gap-4"
                >
                  <div className="min-w-0 flex-1 space-y-1">
                    <h2 className="font-display text-sm font-semibold text-[var(--content-primary)] truncate">
                      {note.title || 'Untitled Note'}
                    </h2>
                    <p className="text-xs text-[var(--content-secondary)] line-clamp-2 leading-relaxed">
                      {note.summary || note.content || 'Empty note'}
                    </p>
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-[var(--content-tertiary)] pt-1">
                      <span className="inline-flex items-center gap-1">
                        <CategoryIcon category={note.category} size={11} />
                        {note.category}
                      </span>
                      <span aria-hidden="true">·</span>
                      <span className="inline-flex items-center gap-1 font-mono tabular-nums">
                        <Clock className="w-3 h-3" />
                        Deleted {formatRelativeTime(deletedAt)}
                      </span>
                      <span aria-hidden="true">·</span>
                      <span className="inline-flex items-center gap-1 font-mono tabular-nums text-[var(--status-warning)]">
                        <AlertTriangle className="w-3 h-3" />
                        {daysLeft}d left
                      </span>
                    </div>
                  </div>

                  <div className="flex items-center gap-1.5 shrink-0">
                    <button
                      type="button"
                      onClick={() => onRestoreNote(note.id)}
                      disabled={note.security.locked}
                      title={note.security.locked ? 'Restore this note on a device with its key' : undefined}
                      className="h-8 px-3 rounded-lg bg-[var(--action-approve)] hover:bg-[var(--action-approve-hover)] text-[var(--action-approve-text)] text-xs font-semibold inline-flex items-center gap-1.5 transition-colors cursor-pointer whitespace-nowrap"
                    >
                      <RotateCcw className="w-3.5 h-3.5" />
                      Restore
                    </button>
                    <button
                      type="button"
                      onClick={() => onPermanentDelete(note.id)}
                      title="Delete permanently"
                      aria-label={`Delete ${note.title || 'note'} permanently`}
                      className="h-8 px-2.5 rounded-lg bg-[var(--surface-raised)] hover:bg-[var(--status-danger-muted)] border border-[var(--border-subtle)] text-xs text-[var(--content-secondary)] hover:text-[var(--status-danger)] inline-flex items-center gap-1 transition-colors cursor-pointer whitespace-nowrap"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                      <span>Purge</span>
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
};
