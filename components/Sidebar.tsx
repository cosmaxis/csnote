import React from 'react';
import {
  Inbox,
  Layers,
  Pin,
  Sparkles,
  Shield,
  Plus,
  Sun,
  Moon,
  Search,
  Hash,
  FileText,
  X,
} from 'lucide-react';
import {
  ALL_CATEGORIES,
  NoteCategory,
  NoteFilterView,
  StrkWalletState,
  WorkspaceSection,
} from '../types';

interface SidebarProps {
  section: WorkspaceSection;
  onSelectSection: (section: WorkspaceSection) => void;
  activeFilter: NoteFilterView;
  onSelectFilter: (filter: NoteFilterView) => void;
  activeTag: string | null;
  onSelectTag: (tag: string | null) => void;
  counts: {
    all: number;
    pinned: number;
    raw: number;
    pendingInbox: number;
    sealed: number;
    byCategory: Record<NoteCategory, number>;
  };
  topTags: Array<{ tag: string; count: number }>;
  wallet: StrkWalletState;
  isDark: boolean;
  onToggleTheme: () => void;
  onOpenCapture: () => void;
  onOpenCommandSearch: () => void;
  mobileOpen: boolean;
  onCloseMobile: () => void;
}

export const CosmaxisMark: React.FC<{ className?: string }> = ({ className = 'w-6 h-6' }) => (
  <svg
    viewBox="0 0 28 28"
    fill="none"
    xmlns="http://www.w3.org/2000/svg"
    className={className}
    aria-hidden="true"
  >
    <rect
      x="1.5"
      y="1.5"
      width="25"
      height="25"
      rx="7"
      stroke="currentColor"
      strokeOpacity="0.22"
      strokeWidth="1.25"
    />
    <path
      d="M7.5 14C7.5 10.6 10.1 8.5 12.6 11L15.4 13.8C17.9 16.3 20.5 14.2 20.5 10.8"
      stroke="var(--accent)"
      strokeWidth="2"
      strokeLinecap="round"
    />
    <path
      d="M7.5 17.2C7.5 13.8 10.1 11.7 12.6 14.2L15.4 17C17.9 19.5 20.5 17.4 20.5 14"
      stroke="currentColor"
      strokeOpacity="0.88"
      strokeWidth="1.75"
      strokeLinecap="round"
    />
  </svg>
);

export const Sidebar: React.FC<SidebarProps> = ({
  section,
  onSelectSection,
  activeFilter,
  onSelectFilter,
  activeTag,
  onSelectTag,
  counts,
  topTags,
  wallet,
  isDark,
  onToggleTheme,
  onOpenCapture,
  onOpenCommandSearch,
  mobileOpen,
  onCloseMobile,
}) => {
  const handlePickView = (filter: NoteFilterView) => {
    onSelectSection('workspace');
    onSelectFilter(filter);
    onSelectTag(null);
    onCloseMobile();
  };

  const handlePickSection = (next: WorkspaceSection) => {
    onSelectSection(next);
    onCloseMobile();
  };

  const handlePickTag = (tag: string) => {
    onSelectSection('workspace');
    onSelectFilter('all');
    onSelectTag(activeTag === tag ? null : tag);
    onCloseMobile();
  };

  const navContent = (
    <div className="flex h-full flex-col bg-[var(--surface-default)] text-[var(--content-primary)] border-r border-[var(--border-subtle)] select-none">
      {/* Brand Header */}
      <div className="flex items-center justify-between px-4 h-14 border-b border-[var(--border-subtle)] shrink-0">
        <div className="flex items-center gap-2.5 min-w-0">
          <CosmaxisMark className="w-6 h-6 shrink-0 text-[var(--content-primary)]" />
          <span className="font-display font-semibold text-[15px] tracking-tight whitespace-nowrap truncate">
            Cosmaxis <span className="cosmaxis-metal-text">Lattis</span>
          </span>
        </div>
        <div className="flex items-center gap-1 shrink-0">
          <button
            type="button"
            onClick={onToggleTheme}
            aria-label={isDark ? 'Switch to light theme' : 'Switch to dark theme'}
            title={isDark ? 'Switch to light theme' : 'Switch to dark theme'}
            className="w-8 h-8 rounded-lg flex items-center justify-center text-[var(--content-secondary)] hover:text-[var(--content-primary)] hover:bg-[var(--surface-overlay)] transition-colors"
          >
            {isDark ? <Sun className="w-4 h-4" /> : <Moon className="w-4 h-4" />}
          </button>
          <button
            type="button"
            onClick={onCloseMobile}
            aria-label="Close navigation menu"
            className="lg:hidden w-8 h-8 rounded-lg flex items-center justify-center text-[var(--content-secondary)] hover:text-[var(--content-primary)] hover:bg-[var(--surface-overlay)] transition-colors"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      </div>

      {/* Primary Actions */}
      <div className="px-3 pt-3 pb-2 space-y-2 shrink-0">
        <button
          type="button"
          onClick={() => {
            onOpenCapture();
            onCloseMobile();
          }}
          className="w-full h-10 px-3.5 rounded-lg bg-[var(--accent)] hover:bg-[var(--accent-hover)] text-[var(--content-on-accent)] font-medium text-sm flex items-center justify-between transition-colors cursor-pointer whitespace-nowrap"
        >
          <span className="flex items-center gap-2">
            <Plus className="w-4 h-4 stroke-[2.25]" />
            Quick Capture
          </span>
          <kbd className="font-mono text-[11px] opacity-75 px-1.5 py-0.5 rounded bg-black/10">N</kbd>
        </button>

        <button
          type="button"
          onClick={() => {
            onOpenCommandSearch();
            onCloseMobile();
          }}
          className="w-full h-9 px-3 rounded-lg bg-[var(--surface-raised)] hover:bg-[var(--surface-overlay)] border border-[var(--border-subtle)] text-[var(--content-secondary)] hover:text-[var(--content-primary)] text-xs flex items-center justify-between transition-colors cursor-pointer whitespace-nowrap"
        >
          <span className="flex items-center gap-2">
            <Search className="w-3.5 h-3.5" />
            Lattis Search
          </span>
          <kbd className="font-mono text-[11px] text-[var(--content-tertiary)]">⌘K</kbd>
        </button>
      </div>

      {/* Scrollable Navigation */}
      <nav aria-label="Workspace navigation" className="flex-1 overflow-y-auto px-2.5 py-2 space-y-5">
        {/* Core Views */}
        <div className="space-y-0.5">
          <button
            type="button"
            onClick={() => handlePickView('all')}
            className={`w-full flex items-center justify-between px-2.5 py-2 rounded-lg text-[13px] transition-colors cursor-pointer ${
              section === 'workspace' && activeFilter === 'all' && !activeTag
                ? 'bg-[var(--surface-raised)] text-[var(--content-primary)] font-medium cosmaxis-edge'
                : 'text-[var(--content-secondary)] hover:text-[var(--content-primary)] hover:bg-[var(--surface-raised)]/60'
            }`}
          >
            <span className="flex items-center gap-2.5 whitespace-nowrap">
              <Layers className="w-4 h-4 shrink-0 text-[var(--accent)]" />
              All Notes
            </span>
            <span className="font-mono text-xs tabular-nums text-[var(--content-tertiary)]">
              {counts.all}
            </span>
          </button>

          <button
            type="button"
            onClick={() => handlePickSection('inbox')}
            className={`w-full flex items-center justify-between px-2.5 py-2 rounded-lg text-[13px] transition-colors cursor-pointer ${
              section === 'inbox'
                ? 'bg-[var(--accent-muted)] text-[var(--accent)] font-medium'
                : 'text-[var(--content-secondary)] hover:text-[var(--content-primary)] hover:bg-[var(--surface-raised)]/60'
            }`}
          >
            <span className="flex items-center gap-2.5 whitespace-nowrap">
              <Inbox className="w-4 h-4 shrink-0" />
              AI Review Inbox
            </span>
            <span
              className={`font-mono text-xs tabular-nums ${
                counts.pendingInbox > 0 ? 'text-[var(--accent)] font-semibold' : 'text-[var(--content-tertiary)]'
              }`}
            >
              {counts.pendingInbox}
            </span>
          </button>

          <button
            type="button"
            onClick={() => handlePickView('raw')}
            className={`w-full flex items-center justify-between px-2.5 py-2 rounded-lg text-[13px] transition-colors cursor-pointer ${
              section === 'workspace' && activeFilter === 'raw'
                ? 'bg-[var(--surface-raised)] text-[var(--content-primary)] font-medium cosmaxis-edge'
                : 'text-[var(--content-secondary)] hover:text-[var(--content-primary)] hover:bg-[var(--surface-raised)]/60'
            }`}
          >
            <span className="flex items-center gap-2.5 whitespace-nowrap">
              <Sparkles className="w-4 h-4 shrink-0 text-[var(--status-warning)]" />
              Unorganized
            </span>
            <span className="font-mono text-xs tabular-nums text-[var(--content-tertiary)]">
              {counts.raw}
            </span>
          </button>

          <button
            type="button"
            onClick={() => handlePickView('pinned')}
            className={`w-full flex items-center justify-between px-2.5 py-2 rounded-lg text-[13px] transition-colors cursor-pointer ${
              section === 'workspace' && activeFilter === 'pinned'
                ? 'bg-[var(--surface-raised)] text-[var(--content-primary)] font-medium cosmaxis-edge'
                : 'text-[var(--content-secondary)] hover:text-[var(--content-primary)] hover:bg-[var(--surface-raised)]/60'
            }`}
          >
            <span className="flex items-center gap-2.5 whitespace-nowrap">
              <Pin className="w-4 h-4 shrink-0" />
              Pinned
            </span>
            <span className="font-mono text-xs tabular-nums text-[var(--content-tertiary)]">
              {counts.pinned}
            </span>
          </button>

          <button
            type="button"
            onClick={() => handlePickSection('vault')}
            className={`w-full flex items-center justify-between px-2.5 py-2 rounded-lg text-[13px] transition-colors cursor-pointer ${
              section === 'vault'
                ? 'bg-[var(--surface-raised)] text-[var(--content-primary)] font-medium cosmaxis-edge'
                : 'text-[var(--content-secondary)] hover:text-[var(--content-primary)] hover:bg-[var(--surface-raised)]/60'
            }`}
          >
            <span className="flex items-center gap-2.5 whitespace-nowrap">
              <Shield className="w-4 h-4 shrink-0 text-[var(--status-success)]" />
              PQ Vault & STRK
            </span>
            <span className="font-mono text-xs tabular-nums text-[var(--content-tertiary)]">
              {counts.sealed}/{counts.all}
            </span>
          </button>
        </div>

        {/* Categories */}
        <div>
          <div className="px-2.5 mb-1.5 text-[11px] font-medium text-[var(--content-tertiary)]">
            Categories
          </div>
          <div className="space-y-0.5">
            {ALL_CATEGORIES.filter((c) => c !== NoteCategory.UNCATEGORIZED || counts.byCategory[c] > 0).map(
              (cat) => {
                const count = counts.byCategory[cat] ?? 0;
                const active = section === 'workspace' && activeFilter === cat && !activeTag;
                return (
                  <button
                    key={cat}
                    type="button"
                    onClick={() => handlePickView(cat)}
                    className={`w-full flex items-center justify-between px-2.5 py-1.5 rounded-lg text-[13px] transition-colors cursor-pointer ${
                      active
                        ? 'bg-[var(--surface-raised)] text-[var(--content-primary)] font-medium'
                        : 'text-[var(--content-secondary)] hover:text-[var(--content-primary)] hover:bg-[var(--surface-raised)]/60'
                    }`}
                  >
                    <span className="flex items-center gap-2 truncate">
                      <FileText className="w-3.5 h-3.5 shrink-0 opacity-65" />
                      <span className="truncate">{cat}</span>
                    </span>
                    <span className="font-mono text-xs tabular-nums text-[var(--content-tertiary)]">
                      {count}
                    </span>
                  </button>
                );
              }
            )}
          </div>
        </div>

        {/* Tags */}
        {topTags.length > 0 && (
          <div>
            <div className="px-2.5 mb-1.5 text-[11px] font-medium text-[var(--content-tertiary)]">
              Tags
            </div>
            <div className="space-y-0.5">
              {topTags.slice(0, 10).map(({ tag, count }) => {
                const active = section === 'workspace' && activeTag === tag;
                return (
                  <button
                    key={tag}
                    type="button"
                    onClick={() => handlePickTag(tag)}
                    className={`w-full flex items-center justify-between px-2.5 py-1.5 rounded-lg text-[12.5px] transition-colors cursor-pointer ${
                      active
                        ? 'bg-[var(--accent-muted)] text-[var(--accent)] font-medium'
                        : 'text-[var(--content-secondary)] hover:text-[var(--content-primary)] hover:bg-[var(--surface-raised)]/60'
                    }`}
                  >
                    <span className="flex items-center gap-2 truncate">
                      <Hash className="w-3 h-3 shrink-0 opacity-60" />
                      <span className="truncate">{tag}</span>
                    </span>
                    <span className="font-mono text-[11px] tabular-nums text-[var(--content-tertiary)]">
                      {count}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>
        )}
      </nav>

      {/* Compact STRK Compute Meter Footer */}
      <div className="p-3 border-t border-[var(--border-subtle)] shrink-0">
        <button
          type="button"
          onClick={() => handlePickSection('vault')}
          className="w-full text-left p-2.5 rounded-lg bg-[var(--surface-raised)] hover:bg-[var(--surface-overlay)] border border-[var(--border-subtle)] transition-colors cursor-pointer"
        >
          <div className="flex items-center justify-between text-[11px] text-[var(--content-tertiary)]">
            <span>STRK AI Credits</span>
            <span className="text-[var(--status-success)]">
              {wallet.sessionKey.active ? 'Session Active' : 'Session Paused'}
            </span>
          </div>
          <div className="mt-1 flex items-baseline justify-between">
            <span className="font-mono text-sm font-semibold tabular-nums text-[var(--content-primary)]">
              {wallet.balanceStrk.toFixed(4)} <span className="text-[11px] text-[var(--accent)]">STRK</span>
            </span>
            <span className="font-mono text-[11px] tabular-nums text-[var(--content-tertiary)]">
              ML-KEM-768
            </span>
          </div>
        </button>
      </div>
    </div>
  );

  return (
    <>
      {/* Desktop Permanent Rail */}
      <aside className="hidden lg:block w-[256px] shrink-0 h-full">{navContent}</aside>

      {/* Mobile/Tablet Slide-Over Drawer */}
      {mobileOpen && (
        <div className="fixed inset-0 z-50 lg:hidden flex">
          <div
            className="fixed inset-0 bg-black/60 backdrop-blur-xs"
            onClick={onCloseMobile}
            aria-hidden="true"
          />
          <aside className="relative z-10 w-[272px] max-w-[85vw] h-full shadow-2xl">
            {navContent}
          </aside>
        </div>
      )}
    </>
  );
};
