import React, { useState, useRef, useEffect } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import { Sparkles, X, ArrowUp, RotateCcw } from 'lucide-react';
import { Note } from '../types';
import { askAiAboutNotes } from '../services/geminiService';

interface AiSidebarProps {
  isOpen: boolean;
  onClose: () => void;
  notes: Note[];
}

const SUGGESTED_PROMPTS = [
  'Summarize my open tasks and priorities',
  'What key architecture decisions did I note?',
  'List my recent product ideas',
];

export const AiSidebar: React.FC<AiSidebarProps> = ({ isOpen, onClose, notes }) => {
  const [query, setQuery] = useState('');
  const [history, setHistory] = useState<{ role: 'user' | 'ai'; text: string }[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const bottomRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [history, isLoading]);

  const submitQuestion = async (question: string) => {
    const trimmed = question.trim();
    if (!trimmed || isLoading) return;

    setHistory((prev) => [...prev, { role: 'user', text: trimmed }]);
    setQuery('');
    setIsLoading(true);

    const answer = await askAiAboutNotes(trimmed, notes);

    setHistory((prev) => [...prev, { role: 'ai', text: answer }]);
    setIsLoading(false);
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    submitQuestion(query);
  };

  return (
    <AnimatePresence>
      {isOpen && (
        <>
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.16 }}
            onClick={onClose}
            className="fixed inset-0 bg-slate-950/30 backdrop-blur-[1px] z-40"
          />
          <motion.aside
            initial={{ x: '100%' }}
            animate={{ x: 0 }}
            exit={{ x: '100%' }}
            transition={{ duration: 0.2, ease: [0.16, 1, 0.3, 1] }}
            aria-label="Workspace Assistant"
            className="fixed top-0 right-0 bottom-0 w-full sm:w-[400px] bg-white dark:bg-[#0F1523] border-l border-slate-200 dark:border-slate-800 z-50 shadow-2xl flex flex-col"
          >
            {/* Header */}
            <div className="h-14 px-5 border-b border-slate-200/80 dark:border-slate-800 flex items-center justify-between shrink-0">
              <div className="flex items-center gap-2 min-w-0">
                <Sparkles size={16} className="text-blue-600 dark:text-blue-400 shrink-0" />
                <div className="min-w-0">
                  <h2 className="font-heading font-semibold text-sm text-slate-900 dark:text-slate-100 leading-tight">
                    Workspace Assistant
                  </h2>
                  <p className="text-[11px] text-slate-500 dark:text-slate-400 tabular-nums">
                    Indexing {notes.length} {notes.length === 1 ? 'note' : 'notes'}
                  </p>
                </div>
              </div>

              <div className="flex items-center gap-1">
                {history.length > 0 && (
                  <button
                    type="button"
                    onClick={() => setHistory([])}
                    title="Clear conversation"
                    aria-label="Clear conversation"
                    className="p-1.5 rounded-md text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors"
                  >
                    <RotateCcw size={15} />
                  </button>
                )}
                <button
                  type="button"
                  onClick={onClose}
                  aria-label="Close assistant"
                  className="p-1.5 rounded-md text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors"
                >
                  <X size={17} />
                </button>
              </div>
            </div>

            {/* Messages */}
            <div className="flex-1 overflow-y-auto px-5 py-5 space-y-5">
              {history.length === 0 ? (
                <div className="pt-8 space-y-6">
                  <div>
                    <h3 className="font-heading text-sm font-semibold text-slate-900 dark:text-slate-100 mb-1.5">
                      Ask across your notes
                    </h3>
                    <p className="text-xs text-slate-500 dark:text-slate-400 leading-relaxed">
                      Query past meeting notes, open action items, or saved code snippets in natural language.
                    </p>
                  </div>

                  <div className="space-y-2">
                    <div className="text-[11px] font-medium text-slate-400 dark:text-slate-500">
                      Suggested questions
                    </div>
                    {SUGGESTED_PROMPTS.map((prompt) => (
                      <button
                        key={prompt}
                        type="button"
                        onClick={() => submitQuestion(prompt)}
                        className="w-full text-left px-3.5 py-2.5 rounded-lg border border-slate-200 dark:border-slate-800 text-xs text-slate-700 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800/60 hover:border-slate-300 dark:hover:border-slate-700 transition-colors"
                      >
                        {prompt}
                      </button>
                    ))}
                  </div>
                </div>
              ) : (
                history.map((msg, i) => (
                  <div
                    key={i}
                    className={`flex flex-col ${msg.role === 'user' ? 'items-end' : 'items-start'}`}
                  >
                    <span className="text-[11px] text-slate-400 dark:text-slate-500 mb-1">
                      {msg.role === 'user' ? 'You' : 'Assistant'}
                    </span>
                    <div
                      className={`max-w-[90%] px-3.5 py-2.5 rounded-lg text-sm leading-relaxed whitespace-pre-wrap ${
                        msg.role === 'user'
                          ? 'bg-slate-900 dark:bg-slate-100 text-white dark:text-slate-900'
                          : 'bg-slate-100 dark:bg-slate-800/80 text-slate-800 dark:text-slate-200'
                      }`}
                    >
                      {msg.text}
                    </div>
                  </div>
                ))
              )}

              {isLoading && (
                <div className="flex flex-col items-start">
                  <span className="text-[11px] text-slate-400 dark:text-slate-500 mb-1">
                    Assistant
                  </span>
                  <div className="px-3.5 py-2.5 rounded-lg bg-slate-100 dark:bg-slate-800/80 text-xs text-slate-500 dark:text-slate-400">
                    Reviewing workspace notes...
                  </div>
                </div>
              )}
              <div ref={bottomRef} />
            </div>

            {/* Composer */}
            <form
              onSubmit={handleSubmit}
              className="p-4 border-t border-slate-200/80 dark:border-slate-800 bg-slate-50/70 dark:bg-[#0B0F17]/60 shrink-0"
            >
              <div className="relative flex items-center">
                <input
                  type="text"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder="Ask a question about your notes..."
                  className="w-full bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700/80 rounded-lg py-2.5 pl-3.5 pr-11 text-sm text-slate-900 dark:text-slate-100 placeholder-slate-400 dark:placeholder-slate-500 focus:border-blue-600 focus:outline-none transition-colors"
                />
                <button
                  type="submit"
                  disabled={isLoading || !query.trim()}
                  aria-label="Send question"
                  className="absolute right-1.5 p-1.5 rounded-md bg-slate-900 hover:bg-slate-800 dark:bg-slate-100 dark:hover:bg-white text-white dark:text-slate-900 transition-colors disabled:opacity-35 disabled:cursor-not-allowed"
                >
                  <ArrowUp size={15} />
                </button>
              </div>
            </form>
          </motion.aside>
        </>
      )}
    </AnimatePresence>
  );
};
