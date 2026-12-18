import React, { useMemo, useRef, useState } from 'react';
import { Note, WordSuggestion } from '../types';
import { applyWordSuggestion, computeInlineGhostCompletion } from '../core/wordSuggest';

interface GhostSuggestTextareaProps {
  id?: string;
  value: string;
  onChange: (nextValue: string) => void;
  allNotes: Note[];
  placeholder?: string;
  ariaLabel?: string;
  rows?: number;
  isMono?: boolean;
  /** Compact variant for modals like CaptureModal */
  compact?: boolean;
  textareaRef?: React.RefObject<HTMLTextAreaElement | null>;
}

/**
 * Cursor-style inline ghost text autocomplete textarea.
 * - Renders ghost suffix inline right at the caret via a scroll-synced mirror layer.
 * - Zero layout shift: no popup bar above the editor; fixed-height 28px hint rail below.
 * - Tab or ArrowRight (at EOL) accepts inline; Esc dismisses; Alt+] cycles alternatives.
 */
export const GhostSuggestTextarea: React.FC<GhostSuggestTextareaProps> = ({
  id,
  value,
  onChange,
  allNotes,
  placeholder,
  ariaLabel = 'Note content',
  rows = 16,
  isMono = false,
  compact = false,
  textareaRef: externalRef,
}) => {
  const internalRef = useRef<HTMLTextAreaElement>(null);
  const textareaRef = externalRef ?? internalRef;
  const mirrorRef = useRef<HTMLDivElement>(null);

  const [cursorPos, setCursorPos] = useState(0);
  const [isFocused, setIsFocused] = useState(false);
  const [dismissedAtPos, setDismissedAtPos] = useState<number | null>(null);
  const [selectedIndex, setSelectedIndex] = useState(0);

  const syncScroll = () => {
    if (mirrorRef.current && textareaRef.current) {
      mirrorRef.current.scrollTop = textareaRef.current.scrollTop;
      mirrorRef.current.scrollLeft = textareaRef.current.scrollLeft;
    }
  };

  const ghost = useMemo(() => {
    if (!isFocused) return null;
    if (dismissedAtPos === cursorPos) return null;
    return computeInlineGhostCompletion(value, cursorPos, allNotes, selectedIndex);
  }, [isFocused, dismissedAtPos, cursorPos, value, allNotes, selectedIndex]);

  const acceptSuggestion = (suggestion: WordSuggestion) => {
    const { nextText, nextCursorPos } = applyWordSuggestion(value, cursorPos, suggestion);
    onChange(nextText);
    setCursorPos(nextCursorPos);
    setSelectedIndex(0);
    setDismissedAtPos(null);
    window.requestAnimationFrame(() => {
      if (textareaRef.current) {
        textareaRef.current.focus();
        textareaRef.current.setSelectionRange(nextCursorPos, nextCursorPos);
        syncScroll();
      }
    });
  };

  const beforeCursor = value.slice(0, cursorPos);
  const afterCursor = value.slice(cursorPos);

  const typographyClasses = compact
    ? 'px-3.5 py-3 text-sm leading-[1.65]'
    : isMono
      ? 'px-1 py-1 font-mono text-[13.5px] leading-[1.7]'
      : 'px-1 py-1 text-[15px] leading-[1.7]';

  const containerClasses = compact
    ? 'rounded-lg bg-[var(--surface-base)] border border-[var(--border-subtle)] focus-within:border-[var(--accent)] transition-colors'
    : 'rounded-lg border border-transparent focus-within:border-[var(--border-subtle)] transition-colors';

  const minHeightClass = compact ? 'min-h-[156px]' : 'min-h-[360px]';

  return (
    <div className="w-full space-y-1.5">
      {/* Synchronized Mirror + Transparent Textarea Wrapper — 0px layout shift */}
      <div className={`relative w-full overflow-hidden ${containerClasses}`}>
        {/* Mirrored Ghost Text Backdrop (strictly matches textarea font, padding, line-height & scroll) */}
        <div
          ref={mirrorRef}
          aria-hidden="true"
          className={`pointer-events-none select-none absolute inset-0 overflow-hidden whitespace-pre-wrap break-words ${typographyClasses}`}
        >
          <span className="text-transparent">{beforeCursor}</span>
          {ghost && (
            <span className="text-[var(--content-tertiary)] opacity-60">
              {ghost.suffix}
              <span className="ml-1.5 inline-flex items-center px-1 py-[0.5px] rounded text-[9.5px] font-mono leading-none align-baseline bg-[var(--surface-raised)] border border-[var(--border-default)] text-[var(--content-tertiary)]">
                Tab
              </span>
            </span>
          )}
          <span className="text-transparent">{afterCursor}</span>
          {/* Trailing sentinel ensures identical bottom scroll height on trailing newlines */}
          <span className="text-transparent">{'\u200b'}</span>
        </div>

        {/* Interactive Transparent-Background Textarea */}
        <textarea
          ref={textareaRef}
          id={id}
          value={value}
          rows={rows}
          spellCheck={false}
          aria-label={ariaLabel}
          placeholder={placeholder}
          onFocus={(e) => {
            setIsFocused(true);
            setCursorPos(e.currentTarget.selectionStart ?? value.length);
            syncScroll();
          }}
          onBlur={() => {
            setIsFocused(false);
          }}
          onScroll={syncScroll}
          onChange={(e) => {
            const nextVal = e.target.value;
            const nextPos = e.target.selectionStart ?? nextVal.length;
            onChange(nextVal);
            setCursorPos(nextPos);
            setDismissedAtPos(null);
            setSelectedIndex(0);
            window.requestAnimationFrame(syncScroll);
          }}
          onClick={(e) => {
            setCursorPos(e.currentTarget.selectionStart ?? value.length);
            setSelectedIndex(0);
            syncScroll();
          }}
          onKeyUp={(e) => {
            if (e.key !== 'Escape') {
              setCursorPos(e.currentTarget.selectionStart ?? value.length);
            }
            syncScroll();
          }}
          onKeyDown={(e) => {
            if (ghost && e.key === 'Tab') {
              e.preventDefault();
              acceptSuggestion(ghost.suggestion);
              return;
            }
            if (
              ghost &&
              e.key === 'ArrowRight' &&
              e.currentTarget.selectionStart === e.currentTarget.selectionEnd &&
              (afterCursor.length === 0 || afterCursor[0] === '\n')
            ) {
              e.preventDefault();
              acceptSuggestion(ghost.suggestion);
              return;
            }
            if (ghost && e.key === 'Escape') {
              e.preventDefault();
              setDismissedAtPos(cursorPos);
              return;
            }
            if (ghost && e.altKey && (e.key === ']' || e.key === '[')) {
              e.preventDefault();
              setSelectedIndex((prev) => prev + (e.key === ']' ? 1 : -1));
            }
          }}
          className={`relative z-10 block w-full ${minHeightClass} bg-transparent caret-[var(--accent)] text-[var(--content-primary)] placeholder:text-[var(--content-tertiary)] focus:outline-none whitespace-pre-wrap break-words ${
            compact ? 'resize-none' : 'resize-y'
          } ${typographyClasses}`}
        />
      </div>

      {/* Permanent Fixed-Height Footer Hint Rail (ALWAYS h-7 -> GUARANTEED 0px layout shift!) */}
      <div
        aria-live="polite"
        className="h-7 px-1 flex items-center justify-between gap-2 text-[11px] text-[var(--content-tertiary)] overflow-hidden"
      >
        {ghost ? (
          <div className="flex items-center gap-1.5 min-w-0 overflow-x-auto">
            <span className="font-mono text-[10px] px-1.5 py-0.5 rounded bg-[var(--surface-raised)] border border-[var(--border-subtle)] text-[var(--accent)] shrink-0">
              Tab
            </span>
            <span className="truncate text-[var(--content-secondary)]">
              Accept <strong className="font-mono text-[var(--content-primary)]">{ghost.suggestion.label}</strong>
            </span>
            {ghost.alternatives.length > 1 && (
              <>
                <span aria-hidden="true" className="opacity-45">·</span>
                <div className="hidden sm:flex items-center gap-1">
                  {ghost.alternatives.slice(1, 4).map((alt) => (
                    <button
                      key={`${alt.kind}-${alt.word}`}
                      type="button"
                      onMouseDown={(e) => {
                        e.preventDefault();
                        acceptSuggestion(alt);
                      }}
                      className="px-1.5 py-0.5 rounded bg-[var(--surface-default)] hover:bg-[var(--surface-raised)] border border-[var(--border-subtle)] font-mono text-[10.5px] text-[var(--content-secondary)] hover:text-[var(--content-primary)] transition-colors cursor-pointer whitespace-nowrap"
                    >
                      {alt.label}
                    </button>
                  ))}
                </div>
              </>
            )}
          </div>
        ) : (
          <span className="truncate opacity-70">
            Inline Tab autocomplete active · Esc to dismiss · Alt+] to cycle
          </span>
        )}
      </div>
    </div>
  );
};
