import React, { useEffect, useState } from 'react';
import { Check, Copy, ListPlus } from 'lucide-react';

interface HighlightCopyPopoverProps {
  containerRef: React.RefObject<HTMLElement | null>;
  onCopied?: (snippet: string) => void;
  onAddAsTask?: (snippet: string) => void;
}

interface SelectionOverlayState {
  text: string;
  left: number;
  top: number;
}

export const HighlightCopyPopover: React.FC<HighlightCopyPopoverProps> = ({
  containerRef,
  onCopied,
  onAddAsTask,
}) => {
  const [selection, setSelection] = useState<SelectionOverlayState | null>(null);
  const [copiedNow, setCopiedNow] = useState(false);

  useEffect(() => {
    const readSelection = (pointerEvent?: MouseEvent) => {
      const container = containerRef.current;
      if (!container) {
        setSelection(null);
        return;
      }

      // Case 1: Selection inside a <textarea> or <input> within container
      const activeEl = document.activeElement;
      if (
        activeEl &&
        (activeEl instanceof HTMLTextAreaElement || activeEl instanceof HTMLInputElement) &&
        container.contains(activeEl)
      ) {
        const start = activeEl.selectionStart ?? 0;
        const end = activeEl.selectionEnd ?? 0;
        if (end > start) {
          const selectedText = activeEl.value.slice(start, end).trim();
          if (selectedText.length > 0) {
            const rect = activeEl.getBoundingClientRect();
            const rawLeft = pointerEvent ? pointerEvent.clientX : rect.left + rect.width / 2;
            const rawTop = pointerEvent ? pointerEvent.clientY - 46 : rect.top + 12;
            setSelection({
              text: selectedText,
              left: Math.min(Math.max(88, rawLeft), window.innerWidth - 120),
              top: Math.max(58, Math.min(rawTop, window.innerHeight - 64)),
            });
            setCopiedNow(false);
            return;
          }
        }
      }

      // Case 2: Standard DOM text selection (Smart View prose, checklists, code blocks)
      const domSel = window.getSelection();
      if (!domSel || domSel.isCollapsed || domSel.rangeCount === 0) {
        setSelection(null);
        return;
      }

      const selectedText = domSel.toString().trim();
      if (!selectedText) {
        setSelection(null);
        return;
      }

      const range = domSel.getRangeAt(0);
      const ancestor = range.commonAncestorContainer;
      if (!container.contains(ancestor)) {
        setSelection(null);
        return;
      }

      const rect = range.getBoundingClientRect();
      if (rect.width === 0 && rect.height === 0) {
        setSelection(null);
        return;
      }

      const rawLeft = rect.left + rect.width / 2;
      const rawTop = rect.top - 46;
      setSelection({
        text: selectedText,
        left: Math.min(Math.max(88, rawLeft), window.innerWidth - 120),
        top: Math.max(58, rawTop < 56 ? rect.bottom + 10 : rawTop),
      });
      setCopiedNow(false);
    };

    const handleMouseUp = (e: MouseEvent) => {
      if (e.button !== 0) return;
      const targetEl = e.target as HTMLElement | null;
      if (targetEl?.closest('button, [role="toolbar"], [data-highlight-copy-popover="true"]')) {
        return;
      }
      const container = containerRef.current;
      if (!container || !container.contains(e.target as Node)) return;
      window.setTimeout(() => readSelection(e), 12);
    };

    const handleKeyUp = (e: KeyboardEvent) => {
      if (e.shiftKey || e.metaKey || e.ctrlKey) {
        window.setTimeout(() => readSelection(), 12);
      } else if (e.key === 'Escape') {
        setSelection(null);
      }
    };

    const handleMouseDown = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null;
      if (target?.closest('[data-highlight-copy-popover="true"]')) return;
      setSelection(null);
    };

    const handleContextMenu = () => setSelection(null);
    const handleScroll = () => setSelection(null);

    document.addEventListener('mouseup', handleMouseUp);
    document.addEventListener('keyup', handleKeyUp);
    document.addEventListener('mousedown', handleMouseDown);
    document.addEventListener('contextmenu', handleContextMenu);
    window.addEventListener('scroll', handleScroll, true);

    return () => {
      document.removeEventListener('mouseup', handleMouseUp);
      document.removeEventListener('keyup', handleKeyUp);
      document.removeEventListener('mousedown', handleMouseDown);
      document.removeEventListener('contextmenu', handleContextMenu);
      window.removeEventListener('scroll', handleScroll, true);
    };
  }, [containerRef]);

  if (!selection) return null;

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(selection.text);
      setCopiedNow(true);
      onCopied?.(selection.text);
      window.setTimeout(() => {
        setSelection(null);
        setCopiedNow(false);
      }, 650);
    } catch {
      onCopied?.(selection.text);
      setSelection(null);
    }
  };

  return (
    <div
      data-highlight-copy-popover="true"
      role="toolbar"
      aria-label="Selection quick actions"
      style={{
        left: `${selection.left}px`,
        top: `${selection.top}px`,
        transform: 'translateX(-50%)',
      }}
      className="fixed z-[65] inline-flex items-center gap-1 p-1 rounded-xl bg-[var(--surface-raised)] border border-[var(--accent)]/40 cosmaxis-edge shadow-2xl"
    >
      <button
        type="button"
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => void handleCopy()}
        className={`h-7 px-2.5 rounded-lg text-xs font-semibold inline-flex items-center gap-1.5 transition-colors cursor-pointer whitespace-nowrap ${
          copiedNow
            ? 'bg-[var(--action-approve)] text-[var(--action-approve-text)]'
            : 'bg-[var(--accent)] hover:bg-[var(--accent-hover)] text-[var(--content-on-accent)]'
        }`}
      >
        {copiedNow ? <Check className="w-3.5 h-3.5 stroke-[2.5]" /> : <Copy className="w-3.5 h-3.5" />}
        <span>{copiedNow ? 'Copied!' : 'Copy'}</span>
      </button>

      {onAddAsTask && selection.text.length <= 160 && !selection.text.includes('\n') && (
        <button
          type="button"
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => {
            onAddAsTask(selection.text);
            setSelection(null);
          }}
          title="Turn highlighted text into a checklist task"
          className="h-7 px-2 rounded-lg text-xs font-medium text-[var(--content-primary)] hover:bg-[var(--surface-overlay)] inline-flex items-center gap-1 transition-colors cursor-pointer whitespace-nowrap"
        >
          <ListPlus className="w-3.5 h-3.5 text-[var(--status-success)]" />
          <span>+ Task</span>
        </button>
      )}
    </div>
  );
};
