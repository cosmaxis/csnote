import React, { useState, useEffect, useRef } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import { X, CornerDownLeft } from 'lucide-react';
import { NoteType } from '../types';

interface CaptureModalProps {
  isOpen: boolean;
  onClose: () => void;
  onSave: (title: string, content: string, type: NoteType, tags: string[]) => void;
}

const TYPE_OPTIONS: { id: NoteType; label: string }[] = [
  { id: NoteType.TEXT, label: 'Note' },
  { id: NoteType.TASK, label: 'Task' },
  { id: NoteType.IDEA, label: 'Idea' },
  { id: NoteType.CODE, label: 'Code' },
];

export const CaptureModal: React.FC<CaptureModalProps> = ({ isOpen, onClose, onSave }) => {
  const [title, setTitle] = useState('');
  const [content, setContent] = useState('');
  const [tagsInput, setTagsInput] = useState('');
  const [type, setType] = useState<NoteType>(NoteType.TEXT);
  const titleInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (isOpen) {
      setTitle('');
      setContent('');
      setTagsInput('');
      setType(NoteType.TEXT);
      setTimeout(() => titleInputRef.current?.focus(), 60);
    }
  }, [isOpen]);

  const handleSave = () => {
    if (!title.trim() && !content.trim()) return;
    const derivedTitle =
      title.trim() ||
      content
        .trim()
        .split('\n')[0]
        .replace(/^\s*-\s*\[[ xX]\]\s*/, '')
        .slice(0, 72);

    const parsedTags = tagsInput
      .split(',')
      .map((t) => t.trim().toLowerCase().replace(/^#/, '').replace(/\s+/g, '-'))
      .filter(Boolean);

    const finalContent =
      type === NoteType.TASK && content.trim() && !/^\s*-\s*\[/.test(content.trim())
        ? content
            .split('\n')
            .filter((l) => l.trim())
            .map((l) => `- [ ] ${l.trim()}`)
            .join('\n')
        : content;

    onSave(derivedTitle, finalContent, type, Array.from(new Set(parsedTags)));
    onClose();
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      handleSave();
    }
    if (e.key === 'Escape') {
      e.preventDefault();
      onClose();
    }
  };

  const canSave = Boolean(title.trim() || content.trim());

  return (
    <AnimatePresence>
      {isOpen && (
        <div
          className="fixed inset-0 z-50 flex items-start justify-center pt-[10vh] px-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="quick-capture-title"
          onKeyDown={handleKeyDown}
        >
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.15 }}
            onClick={onClose}
            className="fixed inset-0 bg-slate-950/45 backdrop-blur-[2px]"
          />

          <motion.div
            initial={{ opacity: 0, y: -8, scale: 0.99 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: -8, scale: 0.99 }}
            transition={{ duration: 0.16, ease: [0.16, 1, 0.3, 1] }}
            className="relative z-10 w-full max-w-xl bg-white dark:bg-[#111827] border border-slate-200 dark:border-slate-800 rounded-xl shadow-2xl overflow-hidden"
          >
            {/* Header */}
            <div className="px-5 py-3.5 border-b border-slate-200/80 dark:border-slate-800 flex items-center justify-between gap-4">
              <div className="flex items-center gap-3">
                <h2
                  id="quick-capture-title"
                  className="font-heading text-sm font-semibold text-slate-900 dark:text-slate-100 whitespace-nowrap"
                >
                  Quick Capture
                </h2>
                <div className="inline-flex items-center gap-0.5 p-0.5 bg-slate-100 dark:bg-slate-900 rounded-md border border-slate-200/70 dark:border-slate-800">
                  {TYPE_OPTIONS.map((opt) => (
                    <button
                      key={opt.id}
                      type="button"
                      onClick={() => setType(opt.id)}
                      className={`px-2.5 py-0.5 text-xs font-medium rounded transition-colors whitespace-nowrap ${
                        type === opt.id
                          ? 'bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 shadow-xs'
                          : 'text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
                      }`}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              </div>

              <button
                type="button"
                onClick={onClose}
                aria-label="Close quick capture"
                className="p-1 rounded-md text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors"
              >
                <X size={17} />
              </button>
            </div>

            {/* Body */}
            <div className="p-5 space-y-3">
              <input
                ref={titleInputRef}
                type="text"
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder="Note title"
                className="w-full bg-transparent border-0 outline-none focus-visible:outline-none font-heading text-lg font-semibold text-slate-950 dark:text-white placeholder-slate-400 dark:placeholder-slate-600"
              />

              <textarea
                value={content}
                onChange={(e) => setContent(e.target.value)}
                placeholder={
                  type === NoteType.TASK
                    ? 'Write one task per line...'
                    : type === NoteType.CODE
                      ? 'Paste or type code snippet...'
                      : 'Write your thoughts, meeting notes, or ideas...'
                }
                rows={6}
                className={`w-full bg-transparent border-0 outline-none focus-visible:outline-none resize-none text-sm leading-relaxed text-slate-700 dark:text-slate-200 placeholder-slate-400 dark:placeholder-slate-600 ${
                  type === NoteType.CODE ? 'font-mono text-[13px]' : ''
                }`}
              />

              <div className="pt-2 border-t border-slate-100 dark:border-slate-800/80">
                <input
                  type="text"
                  value={tagsInput}
                  onChange={(e) => setTagsInput(e.target.value)}
                  placeholder="Tags (comma-separated, e.g. engineering, q4-plan)"
                  className="w-full bg-transparent border-0 outline-none focus-visible:outline-none text-xs font-mono text-slate-600 dark:text-slate-300 placeholder-slate-400 dark:placeholder-slate-600"
                />
              </div>
            </div>

            {/* Footer */}
            <div className="px-5 py-3 bg-slate-50 dark:bg-[#0D1320] border-t border-slate-200/80 dark:border-slate-800 flex items-center justify-between gap-4">
              <span className="text-[11px] font-mono text-slate-400 dark:text-slate-500 hidden sm:inline tabular-nums">
                ⌘ + Enter to save · Esc to cancel
              </span>
              <div className="flex items-center gap-2 ml-auto">
                <button
                  type="button"
                  onClick={onClose}
                  className="px-3.5 py-1.5 rounded-lg text-xs font-medium text-slate-600 dark:text-slate-400 hover:bg-slate-200/60 dark:hover:bg-slate-800 transition-colors whitespace-nowrap"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={handleSave}
                  disabled={!canSave}
                  className="inline-flex items-center gap-1.5 px-4 py-1.5 rounded-lg bg-slate-900 hover:bg-slate-800 dark:bg-slate-100 dark:hover:bg-white text-white dark:text-slate-900 text-xs font-medium transition-colors disabled:opacity-40 disabled:cursor-not-allowed whitespace-nowrap"
                >
                  <span>Save Note</span>
                  <CornerDownLeft size={13} />
                </button>
              </div>
            </div>
          </motion.div>
        </div>
      )}
    </AnimatePresence>
  );
};
