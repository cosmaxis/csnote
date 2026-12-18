import React, { useEffect, useRef, useState } from 'react';
import { Check, ChevronDown } from 'lucide-react';
import { ALL_CATEGORIES, NoteCategory } from '../types';
import { CATEGORY_STYLE_META, CategoryIcon } from './BrandIcons';

interface CategoryDropdownProps {
  value: NoteCategory;
  onChange: (category: NoteCategory) => void;
  ariaLabel?: string;
  compact?: boolean;
}

export const CategoryDropdown: React.FC<CategoryDropdownProps> = ({
  value,
  onChange,
  ariaLabel = 'Choose note category',
  compact = false,
}) => {
  const [open, setOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;

    const handlePointerDown = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setOpen(false);
      }
    };

    window.addEventListener('mousedown', handlePointerDown);
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('mousedown', handlePointerDown);
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [open]);

  return (
    <div ref={containerRef} className="relative inline-block">
      <button
        type="button"
        onClick={() => setOpen((prev) => !prev)}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={ariaLabel}
        className={`inline-flex items-center gap-1.5 rounded-lg bg-[var(--surface-default)] hover:bg-[var(--surface-raised)] border border-[var(--border-subtle)] hover:border-[var(--border-default)] text-xs font-medium text-[var(--content-primary)] transition-colors cursor-pointer whitespace-nowrap ${
          compact ? 'h-8 px-2.5' : 'h-8 px-2.5'
        }`}
      >
        <CategoryIcon category={value} size={14} />
        <span>{value}</span>
        <ChevronDown
          className={`w-3.5 h-3.5 text-[var(--content-tertiary)] transition-transform ${
            open ? 'rotate-180' : ''
          }`}
        />
      </button>

      {open && (
        <div
          role="listbox"
          aria-label="Note categories"
          className="absolute left-0 top-full mt-1.5 z-50 w-60 rounded-xl bg-[var(--surface-raised)] border border-[var(--border-default)] cosmaxis-edge shadow-2xl p-1.5"
        >
          <div className="px-2.5 py-1 text-[10.5px] font-medium text-[var(--content-tertiary)]">
            Choose category
          </div>
          <div className="space-y-0.5">
            {ALL_CATEGORIES.map((cat) => {
              const isSelected = cat === value;
              const meta = CATEGORY_STYLE_META[cat];
              return (
                <button
                  key={cat}
                  type="button"
                  role="option"
                  aria-selected={isSelected}
                  onClick={() => {
                    onChange(cat);
                    setOpen(false);
                  }}
                  className={`w-full flex items-center justify-between gap-2.5 px-2.5 py-2 rounded-lg text-left transition-colors cursor-pointer ${
                    isSelected
                      ? 'bg-[var(--accent-muted)] text-[var(--content-primary)]'
                      : 'text-[var(--content-secondary)] hover:bg-[var(--surface-overlay)] hover:text-[var(--content-primary)]'
                  }`}
                >
                  <span className="flex items-center gap-2.5 min-w-0">
                    <span
                      className={`w-7 h-7 rounded-lg flex items-center justify-center shrink-0 ${meta.bgTintClass}`}
                    >
                      <CategoryIcon category={cat} size={15} />
                    </span>
                    <span className="min-w-0">
                      <span className="block text-xs font-medium text-[var(--content-primary)] leading-tight truncate">
                        {cat}
                      </span>
                      <span className="block text-[10.5px] text-[var(--content-tertiary)] leading-tight truncate mt-0.5">
                        {meta.shortDesc}
                      </span>
                    </span>
                  </span>
                  {isSelected && (
                    <Check className="w-3.5 h-3.5 text-[var(--action-approve)] shrink-0 stroke-[2.5]" />
                  )}
                </button>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
};
