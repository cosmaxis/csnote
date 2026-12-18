import React, { useState, useEffect, useRef } from 'react';
import { X, Sparkles, Plus, Shield } from 'lucide-react';
import { Note } from '../types';
import { GhostSuggestTextarea } from './GhostSuggestTextarea';

interface CaptureModalProps {
  open: boolean;
  onClose: () => void;
  onSubmit: (payload: {
    title: string;
    content: string;
    queueForAi: boolean;
    sealImmediately: boolean;
  }) => Promise<boolean>;
  sessionKeyActive: boolean;
  aiEnabled: boolean;
  allNotes: Note[];
}

export const CaptureModal: React.FC<CaptureModalProps> = ({
  open,
  onClose,
  onSubmit,
  sessionKeyActive,
  aiEnabled,
  allNotes,
}) => {
  const [title, setTitle] = useState('');
  const [content, setContent] = useState('');
  const [queueForAi, setQueueForAi] = useState(aiEnabled);
  const [sealImmediately, setSealImmediately] = useState(true);
  const [validationError, setValidationError] = useState('');
  const [saving, setSaving] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    setQueueForAi(aiEnabled);
  }, [aiEnabled]);

  useEffect(() => {
    if (open) {
      setValidationError('');
      window.setTimeout(() => textareaRef.current?.focus(), 40);
    }
  }, [open]);

  if (!open) return null;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (saving) return;
    const trimmedContent = content.trim();
    const trimmedTitle = title.trim();

    if (!trimmedContent && !trimmedTitle) {
      setValidationError('Enter at least a brief thought or title before saving.');
      return;
    }

    setSaving(true);
    try {
      const saved = await onSubmit({
        title: trimmedTitle,
        content: trimmedContent,
        queueForAi: aiEnabled && queueForAi,
        sealImmediately,
      });
      if (!saved) {
        setValidationError('Could not seal this note. Nothing was saved or synced.');
        return;
      }
    } finally {
      setSaving(false);
    }

    setTitle('');
    setContent('');
    setValidationError('');
    onClose();
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-end sm:items-center justify-center p-0 sm:p-4 bg-black/65 backdrop-blur-xs"
      role="dialog"
      aria-modal="true"
      aria-labelledby="capture-modal-title"
      onClick={onClose}
    >
      <div
        className="w-full sm:max-w-xl rounded-t-2xl sm:rounded-2xl bg-[var(--surface-default)] border border-[var(--border-default)] cosmaxis-edge shadow-2xl overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between px-5 py-4 border-b border-[var(--border-subtle)]">
          <div>
            <h2
              id="capture-modal-title"
              className="font-display font-semibold text-base text-[var(--content-primary)]"
            >
              Quick Brain-Dump Capture
            </h2>
            <p className="text-xs text-[var(--content-tertiary)] mt-0.5">
              {aiEnabled
                ? 'Type raw thoughts freely—Lattis prepares grammar, structure, and summaries for your approval.'
                : 'Local offline capture mode—instant word suggestions & post-quantum sealing active.'}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close capture dialog"
            className="w-9 h-9 rounded-lg flex items-center justify-center text-[var(--content-secondary)] hover:text-[var(--content-primary)] hover:bg-[var(--surface-raised)] cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="p-5 space-y-4">
          <div>
            <label htmlFor="capture-title-input" className="sr-only">
              Optional title
            </label>
            <input
              id="capture-title-input"
              type="text"
              value={title}
              onChange={(e) => {
                setTitle(e.target.value);
                if (validationError) setValidationError('');
              }}
              placeholder={
                aiEnabled
                  ? 'Optional title (or leave blank for AI to name it)…'
                  : 'Optional title…'
              }
              className="w-full px-3.5 py-2.5 rounded-lg bg-[var(--surface-base)] border border-[var(--border-subtle)] focus:border-[var(--accent)] text-sm font-display font-medium text-[var(--content-primary)] placeholder:text-[var(--content-tertiary)]"
            />
          </div>

          <div>
            <label htmlFor="capture-content-input" className="sr-only">
              Raw thought content
            </label>
            <GhostSuggestTextarea
              id="capture-content-input"
              textareaRef={textareaRef}
              value={content}
              onChange={(nextVal) => {
                setContent(nextVal);
                if (validationError) setValidationError('');
              }}
              allNotes={allNotes}
              compact
              rows={6}
              ariaLabel="Raw thought content"
              placeholder="Dump whatever you remember—press Tab to accept inline ghost suggestions…"
            />
          </div>

          {validationError && (
            <p role="alert" className="text-xs text-[var(--status-danger)]">
              {validationError}
            </p>
          )}

          {/* Post-Capture Pipeline Toggles */}
          <div className="space-y-2.5 pt-1">
            {aiEnabled && (
              <label className="flex items-start gap-2.5 text-xs text-[var(--content-secondary)] cursor-pointer">
                <input
                  type="checkbox"
                  checked={queueForAi}
                  onChange={(e) => setQueueForAi(e.target.checked)}
                  className="mt-0.5 rounded accent-[var(--accent)] cursor-pointer"
                />
                <span>
                  <span className="font-medium text-[var(--content-primary)] inline-flex items-center gap-1">
                    <Sparkles className="w-3.5 h-3.5 text-[var(--accent)]" />
                    Queue in AI Review Inbox
                  </span>{' '}
                  — fixes grammar, organizes category/tags, and summarizes (~0.0035 STRK via{' '}
                  {sessionKeyActive ? 'Session Key' : 'manual auth'})
                </span>
              </label>
            )}

            <label className="flex items-start gap-2.5 text-xs text-[var(--content-secondary)] cursor-pointer">
              <input
                type="checkbox"
                checked={sealImmediately}
                onChange={(e) => setSealImmediately(e.target.checked)}
                className="mt-0.5 rounded accent-[var(--accent)] cursor-pointer"
              />
              <span>
                <span className="font-medium text-[var(--content-primary)] inline-flex items-center gap-1">
                  <Shield className="w-3.5 h-3.5 text-[var(--status-success)]" />
                  Seal locally with ML-KEM-768 + AES-256-GCM
                </span>{' '}
                — encrypts note immediately on save
              </span>
            </label>
          </div>

          <div className="flex items-center justify-end gap-2.5 pt-2 border-t border-[var(--border-subtle)]">
            <button
              type="button"
              onClick={onClose}
              className="px-4 py-2 rounded-lg text-xs font-medium text-[var(--content-secondary)] hover:text-[var(--content-primary)] hover:bg-[var(--surface-raised)] cursor-pointer"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={saving}
              className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg text-xs font-semibold bg-[var(--accent)] hover:bg-[var(--accent-hover)] text-[var(--content-on-accent)] transition-colors cursor-pointer"
            >
              <Plus className="w-3.5 h-3.5 stroke-[2.25]" />
              {aiEnabled && queueForAi ? 'Save & Queue AI Review' : 'Save Draft'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
