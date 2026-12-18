import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';

export interface ContextMenuItem {
  id: string;
  label: string;
  icon?: React.ReactNode;
  shortcut?: string;
  tone?: 'default' | 'accent' | 'success' | 'danger';
  dividerBefore?: boolean;
  disabled?: boolean;
  onSelect: () => void;
}

export interface ContextMenuState {
  x: number;
  y: number;
  header?: string;
  items: ContextMenuItem[];
}

interface ContextMenuProps {
  menu: ContextMenuState | null;
  onClose: () => void;
}

export const ContextMenu: React.FC<ContextMenuProps> = ({ menu, onClose }) => {
  const menuRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number }>({ left: 0, top: 0 });

  useLayoutEffect(() => {
    if (!menu) return;
    const width = menuRef.current?.offsetWidth ?? 228;
    const height = menuRef.current?.offsetHeight ?? 260;
    const pad = 10;
    const left = Math.min(Math.max(pad, menu.x), window.innerWidth - width - pad);
    const top = Math.min(Math.max(pad, menu.y), window.innerHeight - height - pad);
    setPos({ left, top });
  }, [menu]);

  useEffect(() => {
    if (!menu) return;
    const handleClose = () => onClose();
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('mousedown', handleClose);
    window.addEventListener('scroll', handleClose, true);
    window.addEventListener('resize', handleClose);
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('mousedown', handleClose);
      window.removeEventListener('scroll', handleClose, true);
      window.removeEventListener('resize', handleClose);
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [menu, onClose]);

  if (!menu) return null;

  return (
    <div
      ref={menuRef}
      role="menu"
      aria-label={menu.header || 'Context actions'}
      style={{ left: `${pos.left}px`, top: `${pos.top}px` }}
      onMouseDown={(e) => e.stopPropagation()}
      onContextMenu={(e) => e.preventDefault()}
      className="fixed z-[70] min-w-[216px] max-w-[260px] rounded-xl bg-[var(--surface-raised)] border border-[var(--border-default)] cosmaxis-edge shadow-2xl p-1.5"
    >
      {menu.header && (
        <div className="px-2.5 py-1.5 text-[11px] font-medium text-[var(--content-tertiary)] truncate border-b border-[var(--border-subtle)] mb-1">
          {menu.header}
        </div>
      )}
      <div className="space-y-0.5">
        {menu.items.map((item) => {
          const toneClass =
            item.tone === 'danger'
              ? 'text-[var(--status-danger)] hover:bg-[var(--status-danger-muted)]'
              : item.tone === 'success'
              ? 'text-[var(--status-success)] hover:bg-[var(--status-success-muted)]'
              : item.tone === 'accent'
              ? 'text-[var(--accent)] hover:bg-[var(--accent-muted)]'
              : 'text-[var(--content-primary)] hover:bg-[var(--surface-overlay)]';

          return (
            <React.Fragment key={item.id}>
              {item.dividerBefore && (
                <div className="my-1 border-t border-[var(--border-subtle)]" />
              )}
              <button
                type="button"
                role="menuitem"
                disabled={item.disabled}
                onClick={() => {
                  item.onSelect();
                  onClose();
                }}
                className={`w-full flex items-center justify-between gap-2.5 px-2.5 py-1.5 rounded-lg text-xs font-medium transition-colors cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed ${toneClass}`}
              >
                <span className="flex items-center gap-2 min-w-0">
                  {item.icon && <span className="shrink-0 flex items-center">{item.icon}</span>}
                  <span className="truncate">{item.label}</span>
                </span>
                {item.shortcut && (
                  <kbd className="font-mono text-[10px] text-[var(--content-tertiary)] shrink-0">
                    {item.shortcut}
                  </kbd>
                )}
              </button>
            </React.Fragment>
          );
        })}
      </div>
    </div>
  );
};
