import React, { useState } from 'react';
import {
  Inbox,
  Layers,
  LayoutDashboard,
  Pin,
  Sparkles,
  Plus,
  Sun,
  Moon,
  Search,
  Hash,
  X,
  PowerOff,
  Trash2,
  Copy,
  Filter,
  FolderPlus,
  ArrowUpDown,
} from 'lucide-react';
import {
  ALL_CATEGORIES,
  AiEngineConfig,
  NoteCategory,
  NoteFilterView,
  StrkWalletState,
  UserAccountState,
  WorkspaceSection,
} from '../types';
import {
  CategoryIcon,
  CosmaxisLogo,
  GoogleLogo,
  ProviderLogo,
  StarknetLogo,
} from './BrandIcons';
import { ContextMenu, ContextMenuState } from './ContextMenu';
import { PWAInstallButton } from './PwaControls';

interface SidebarProps {
  section: WorkspaceSection;
  onSelectSection: (section: WorkspaceSection) => void;
  activeFilter: NoteFilterView;
  onSelectFilter: (filter: NoteFilterView) => void;
  activeTag: string | null;
  onSelectTag: (tag: string | null) => void;
  onDeleteTagGlobally: (tag: string) => void;
  onCreateNoteInCategory: (category: NoteCategory) => void;
  onCopyTag?: (tag: string) => void;
  counts: {
    all: number;
    pinned: number;
    raw: number;
    pendingInbox: number;
    sealed: number;
    trashed: number;
    byCategory: Record<NoteCategory, number>;
  };
  topTags: Array<{ tag: string; count: number }>;
  wallet: StrkWalletState;
  aiConfig: AiEngineConfig;
  account: UserAccountState;
  isDark: boolean;
  onToggleTheme: () => void;
  onOpenCapture: () => void;
  onOpenCommandSearch: () => void;
  onOpenImportExport: () => void;
  onPwaInstalled?: () => void;
  onOpenAiSettings: (tab?: 'engine' | 'cli') => void;
  onOpenAccountModal: () => void;
  onDropNoteToCategory: (noteId: string, category: NoteCategory) => void;
  onDropNoteToPin: (noteId: string) => void;
  onDropNoteToSeal: (noteId: string) => void;
  onDropNoteToAiInbox: (noteId: string) => void;
  mobileOpen: boolean;
  onCloseMobile: () => void;
}

export const CosmaxisMark: React.FC<{ className?: string }> = ({ className = 'w-6 h-6' }) => (
  <CosmaxisLogo className={className} size={22} />
);

export const Sidebar: React.FC<SidebarProps> = ({
  section,
  onSelectSection,
  activeFilter,
  onSelectFilter,
  activeTag,
  onSelectTag,
  onDeleteTagGlobally,
  onCreateNoteInCategory,
  onCopyTag,
  counts,
  topTags,
  wallet,
  aiConfig,
  account,
  isDark,
  onToggleTheme,
  onOpenCapture,
  onOpenCommandSearch,
  onOpenImportExport,
  onPwaInstalled,
  onOpenAiSettings,
  onOpenAccountModal,
  onDropNoteToCategory,
  onDropNoteToPin,
  onDropNoteToSeal,
  onDropNoteToAiInbox,
  mobileOpen,
  onCloseMobile,
}) => {
  const [dropTarget, setDropTarget] = useState<string | null>(null);
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);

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

  const openTagContextMenu = (e: React.MouseEvent, tag: string, count: number) => {
    e.preventDefault();
    e.stopPropagation();
    setContextMenu({
      x: e.clientX,
      y: e.clientY,
      header: `#${tag} · ${count} ${count === 1 ? 'note' : 'notes'}`,
      items: [
        {
          id: 'filter-tag',
          label: `Filter by #${tag}`,
          icon: <Filter className="w-3.5 h-3.5 text-[var(--accent)]" />,
          onSelect: () => handlePickTag(tag),
        },
        {
          id: 'copy-tag',
          label: `Copy #${tag}`,
          icon: <Copy className="w-3.5 h-3.5 text-[var(--content-secondary)]" />,
          onSelect: () => {
            void navigator.clipboard.writeText(`#${tag}`).catch(() => undefined);
            onCopyTag?.(tag);
          },
        },
        {
          id: 'delete-tag',
          label: `Delete #${tag} from all notes`,
          icon: <Trash2 className="w-3.5 h-3.5" />,
          tone: 'danger',
          dividerBefore: true,
          onSelect: () => onDeleteTagGlobally(tag),
        },
      ],
    });
  };

  const openCategoryContextMenu = (e: React.MouseEvent, cat: NoteCategory) => {
    e.preventDefault();
    e.stopPropagation();
    setContextMenu({
      x: e.clientX,
      y: e.clientY,
      header: `Category · ${cat}`,
      items: [
        {
          id: 'open-cat',
          label: `View ${cat}`,
          icon: <CategoryIcon category={cat} size={14} />,
          onSelect: () => handlePickView(cat),
        },
        {
          id: 'new-in-cat',
          label: `New note in ${cat}`,
          icon: <FolderPlus className="w-3.5 h-3.5 text-[var(--status-success)]" />,
          tone: 'success',
          onSelect: () => {
            onCreateNoteInCategory(cat);
            onCloseMobile();
          },
        },
      ],
    });
  };

  const makeDropHandlers = (targetKey: string, action: (noteId: string) => void) => ({
    onDragOver: (e: React.DragEvent) => {
      if (e.dataTransfer.types.includes('text/lattis-note-id')) {
        e.preventDefault();
        e.dataTransfer.dropEffect = 'move';
        if (dropTarget !== targetKey) setDropTarget(targetKey);
      }
    },
    onDragLeave: () => {
      if (dropTarget === targetKey) setDropTarget(null);
    },
    onDrop: (e: React.DragEvent) => {
      e.preventDefault();
      const noteId = e.dataTransfer.getData('text/lattis-note-id');
      setDropTarget(null);
      if (noteId) action(noteId);
    },
  });

  const navContent = (
    <div className="flex h-full flex-col bg-[var(--surface-default)] text-[var(--content-primary)] border-r border-[var(--border-subtle)] select-none">
      {/* Brand Header */}
      <div className="flex items-center justify-between px-4 h-14 border-b border-[var(--border-subtle)] shrink-0">
        <button
          type="button"
          onClick={() => handlePickSection('dashboard')}
          className="flex items-center gap-2.5 min-w-0 cursor-pointer"
        >
          <CosmaxisLogo className="shrink-0 text-[var(--accent)]" size={22} />
          <span className="font-display font-semibold text-[15px] tracking-tight whitespace-nowrap truncate">
            Cosmaxis <span className="cosmaxis-metal-text">Lattis</span>
          </span>
        </button>
        <div className="flex items-center gap-1 shrink-0">
          <button
            type="button"
            onClick={onToggleTheme}
            aria-label={isDark ? 'Switch to light theme' : 'Switch to dark theme'}
            title={isDark ? 'Switch to light theme' : 'Switch to dark theme'}
            className="w-8 h-8 rounded-lg flex items-center justify-center text-[var(--content-secondary)] hover:text-[var(--content-primary)] hover:bg-[var(--surface-overlay)] transition-colors cursor-pointer"
          >
            {isDark ? <Sun className="w-4 h-4" /> : <Moon className="w-4 h-4" />}
          </button>
          <button
            type="button"
            onClick={onCloseMobile}
            aria-label="Close navigation menu"
            className="lg:hidden w-8 h-8 rounded-lg flex items-center justify-center text-[var(--content-secondary)] hover:text-[var(--content-primary)] hover:bg-[var(--surface-overlay)] transition-colors cursor-pointer"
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
            <Search className="w-3.5 h-3.5 text-[var(--accent)]" />
            Lattis Search
          </span>
          <kbd className="font-mono text-[11px] text-[var(--content-tertiary)]">⌘K</kbd>
        </button>
      </div>

      {/* Scrollable Navigation */}
      <nav aria-label="Workspace navigation" className="flex-1 overflow-y-auto px-2.5 py-2 space-y-4">
        {/* Core Views */}
        <div className="space-y-0.5">
          <button
            type="button"
            onClick={() => handlePickSection('dashboard')}
            className={`w-full flex items-center justify-between px-2.5 py-2 rounded-lg text-[13px] transition-colors cursor-pointer ${
              section === 'dashboard'
                ? 'bg-[var(--surface-raised)] text-[var(--content-primary)] font-medium cosmaxis-edge'
                : 'text-[var(--content-secondary)] hover:text-[var(--content-primary)] hover:bg-[var(--surface-raised)]/60'
            }`}
          >
            <span className="flex items-center gap-2.5 whitespace-nowrap">
              <LayoutDashboard className="w-4 h-4 shrink-0 text-[var(--accent)]" />
              Dashboard
            </span>
          </button>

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
            {...makeDropHandlers('inbox', (noteId) => onDropNoteToAiInbox(noteId))}
            className={`w-full flex items-center justify-between px-2.5 py-2 rounded-lg text-[13px] transition-all cursor-pointer ${
              dropTarget === 'inbox'
                ? 'bg-[var(--accent-muted)] text-[var(--accent)] ring-1 ring-[var(--accent)]'
                : section === 'inbox'
                ? 'bg-[var(--accent-muted)] text-[var(--accent)] font-medium'
                : 'text-[var(--content-secondary)] hover:text-[var(--content-primary)] hover:bg-[var(--surface-raised)]/60'
            }`}
            title="Drop any note here to queue AI grammar & organization review"
          >
            <span className="flex items-center gap-2.5 whitespace-nowrap">
              <Inbox className="w-4 h-4 shrink-0" />
              AI Review Inbox
            </span>
            <span
              className={`font-mono text-xs tabular-nums ${
                !aiConfig.enabled
                  ? 'text-[var(--content-tertiary)]'
                  : counts.pendingInbox > 0
                  ? 'text-[var(--accent)] font-semibold'
                  : 'text-[var(--content-tertiary)]'
              }`}
            >
              {aiConfig.enabled ? counts.pendingInbox : 'OFF'}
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
            {...makeDropHandlers('pinned', (noteId) => onDropNoteToPin(noteId))}
            className={`w-full flex items-center justify-between px-2.5 py-2 rounded-lg text-[13px] transition-all cursor-pointer ${
              dropTarget === 'pinned'
                ? 'bg-[var(--accent-muted)] text-[var(--accent)] ring-1 ring-[var(--accent)]'
                : section === 'workspace' && activeFilter === 'pinned'
                ? 'bg-[var(--surface-raised)] text-[var(--content-primary)] font-medium cosmaxis-edge'
                : 'text-[var(--content-secondary)] hover:text-[var(--content-primary)] hover:bg-[var(--surface-raised)]/60'
            }`}
            title="Drop any note here to pin it"
          >
            <span className="flex items-center gap-2.5 whitespace-nowrap">
              <Pin className="w-4 h-4 shrink-0 text-[var(--accent)]" />
              Pinned
            </span>
            <span className="font-mono text-xs tabular-nums text-[var(--content-tertiary)]">
              {counts.pinned}
            </span>
          </button>

          <button
            type="button"
            onClick={() => handlePickSection('vault')}
            {...makeDropHandlers('vault', (noteId) => onDropNoteToSeal(noteId))}
            className={`w-full flex items-center justify-between px-2.5 py-2 rounded-lg text-[13px] transition-all cursor-pointer ${
              dropTarget === 'vault'
                ? 'bg-[var(--status-success-muted)] text-[var(--status-success)] ring-1 ring-[var(--status-success)]'
                : section === 'vault'
                ? 'bg-[var(--surface-raised)] text-[var(--content-primary)] font-medium cosmaxis-edge'
                : 'text-[var(--content-secondary)] hover:text-[var(--content-primary)] hover:bg-[var(--surface-raised)]/60'
            }`}
            title="Drop any note here to encrypt (PQ Seal) with ML-KEM-768"
          >
            <span className="flex items-center gap-2.5 whitespace-nowrap">
              <StarknetLogo size={16} className="shrink-0 text-[var(--status-success)]" />
              PQ Vault &amp; STRK
            </span>
            <span className="font-mono text-xs tabular-nums text-[var(--content-tertiary)]">
              {counts.sealed}/{counts.all}
            </span>
          </button>

          <button
            type="button"
            onClick={() => handlePickSection('trash')}
            className={`w-full flex items-center justify-between px-2.5 py-2 rounded-lg text-[13px] transition-colors cursor-pointer ${
              section === 'trash'
                ? 'bg-[var(--surface-raised)] text-[var(--content-primary)] font-medium cosmaxis-edge'
                : 'text-[var(--content-secondary)] hover:text-[var(--content-primary)] hover:bg-[var(--surface-raised)]/60'
            }`}
          >
            <span className="flex items-center gap-2.5 whitespace-nowrap">
              <Trash2 className="w-4 h-4 shrink-0 text-[var(--content-tertiary)]" />
              Trash
            </span>
            <span
              className={`font-mono text-xs tabular-nums ${
                counts.trashed > 0 ? 'text-[var(--status-danger)] font-medium' : 'text-[var(--content-tertiary)]'
              }`}
            >
              {counts.trashed}
            </span>
          </button>
        </div>

        {/* Categories (Interactive Drag-and-Drop + Right-Click Targets with Official Icons) */}
        <div>
          <div className="px-2.5 mb-1.5 flex items-center justify-between text-[11px] font-medium text-[var(--content-tertiary)]">
            <span>Categories</span>
            <span className="text-[10px] opacity-75">Drop to file</span>
          </div>
          <div className="space-y-0.5">
            {ALL_CATEGORIES.map((cat) => {
              const count = counts.byCategory[cat] ?? 0;
              if (cat === NoteCategory.UNCATEGORIZED && count === 0 && !dropTarget) return null;
              const active = section === 'workspace' && activeFilter === cat && !activeTag;
              const isDrop = dropTarget === `cat:${cat}`;
              return (
                <button
                  key={cat}
                  type="button"
                  onClick={() => handlePickView(cat)}
                  onContextMenu={(e) => openCategoryContextMenu(e, cat)}
                  {...makeDropHandlers(`cat:${cat}`, (noteId) =>
                    onDropNoteToCategory(noteId, cat)
                  )}
                  className={`w-full flex items-center justify-between px-2.5 py-1.5 rounded-lg text-[13px] transition-all cursor-pointer ${
                    isDrop
                      ? 'bg-[var(--accent-muted)] text-[var(--accent)] ring-1 ring-[var(--accent)] font-medium'
                      : active
                      ? 'bg-[var(--surface-raised)] text-[var(--content-primary)] font-medium'
                      : 'text-[var(--content-secondary)] hover:text-[var(--content-primary)] hover:bg-[var(--surface-raised)]/60'
                  }`}
                >
                  <span className="flex items-center gap-2 truncate">
                    <CategoryIcon category={cat} size={14} />
                    <span className="truncate">{cat}</span>
                  </span>
                  <span className="font-mono text-xs tabular-nums text-[var(--content-tertiary)]">
                    {count}
                  </span>
                </button>
              );
            })}
          </div>
        </div>

        {/* Tags (Hover × to Delete + Right-Click Context Menu) */}
        {topTags.length > 0 && (
          <div>
            <div className="px-2.5 mb-1.5 flex items-center justify-between text-[11px] font-medium text-[var(--content-tertiary)]">
              <span>Tags</span>
              <span className="text-[10px] opacity-75">Right-click</span>
            </div>
            <div className="space-y-0.5">
              {topTags.slice(0, 10).map(({ tag, count }) => {
                const active = section === 'workspace' && activeTag === tag;
                return (
                  <div
                    key={tag}
                    onContextMenu={(e) => openTagContextMenu(e, tag, count)}
                    className={`group/tagrow flex items-center justify-between rounded-lg text-[12.5px] transition-colors ${
                      active
                        ? 'bg-[var(--accent-muted)] text-[var(--accent)] font-medium'
                        : 'text-[var(--content-secondary)] hover:text-[var(--content-primary)] hover:bg-[var(--surface-raised)]/60'
                    }`}
                  >
                    <button
                      type="button"
                      onClick={() => handlePickTag(tag)}
                      className="flex-1 min-w-0 flex items-center gap-2 px-2.5 py-1.5 text-left cursor-pointer"
                    >
                      <Hash className="w-3 h-3 shrink-0 opacity-60" />
                      <span className="truncate">{tag}</span>
                    </button>
                    <div className="flex items-center gap-1 pr-2 shrink-0">
                      <span className="font-mono text-[11px] tabular-nums text-[var(--content-tertiary)] group-hover/tagrow:hidden">
                        {count}
                      </span>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          onDeleteTagGlobally(tag);
                        }}
                        aria-label={`Delete tag #${tag} from all notes`}
                        title={`Delete #${tag} from all notes`}
                        className="hidden group-hover/tagrow:flex w-5 h-5 rounded items-center justify-center text-[var(--content-tertiary)] hover:text-[var(--status-danger)] hover:bg-[var(--status-danger-muted)] transition-colors cursor-pointer"
                      >
                        <X className="w-3 h-3" />
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </nav>

      {/* Compact Footer: Backup/PWA + AI Engine + Google Account + STRK Meter */}
      <div className="p-2.5 border-t border-[var(--border-subtle)] space-y-1.5 shrink-0">
        <div className="grid grid-cols-2 gap-1.5">
          <button
            type="button"
            onClick={() => {
              onOpenImportExport();
              onCloseMobile();
            }}
            className="h-8 px-2.5 rounded-lg bg-[var(--surface-raised)] hover:bg-[var(--surface-overlay)] border border-[var(--border-subtle)] text-[11.5px] font-medium text-[var(--content-primary)] flex items-center justify-center gap-1.5 truncate transition-colors cursor-pointer"
            aria-label="Import and Export Workspace"
            title="Import Markdown/JSON or Export workspace backup"
          >
            <ArrowUpDown className="w-3.5 h-3.5 text-[var(--accent)] shrink-0" />
            <span className="truncate">Backup</span>
          </button>
          <PWAInstallButton onInstalled={onPwaInstalled} />
        </div>

        <div className="grid grid-cols-2 gap-1.5">
          <button
            type="button"
            onClick={() => {
              onOpenAiSettings('engine');
              onCloseMobile();
            }}
            className="h-9 px-2.5 rounded-lg bg-[var(--surface-raised)] hover:bg-[var(--surface-overlay)] border border-[var(--border-subtle)] text-[11.5px] font-medium text-[var(--content-primary)] flex items-center gap-1.5 truncate transition-colors cursor-pointer"
            title="AI Engine, BYOK Provider & CLI/API Settings"
          >
            {aiConfig.enabled ? (
              <ProviderLogo provider={aiConfig.provider} size={14} className="shrink-0" />
            ) : (
              <PowerOff size={13} className="shrink-0 text-[var(--content-tertiary)]" />
            )}
            <span className="truncate">
              {aiConfig.enabled ? 'AI Engine' : 'AI Off'}
            </span>
          </button>

          <button
            type="button"
            onClick={() => {
              onOpenAccountModal();
              onCloseMobile();
            }}
            className="h-9 px-2.5 rounded-lg bg-[var(--surface-raised)] hover:bg-[var(--surface-overlay)] border border-[var(--border-subtle)] text-[11.5px] font-medium text-[var(--content-primary)] flex items-center gap-1.5 truncate transition-colors cursor-pointer"
            title="Google Account, Cloud Sync & OTP Shares"
          >
            {account?.photoURL ? (
              <img
                src={account.photoURL}
                alt={account.displayName}
                className="w-4 h-4 rounded-full object-cover shrink-0"
              />
            ) : (
              <GoogleLogo size={14} className="shrink-0" />
            )}
            <span className="truncate">
              {account ? account.displayName.split(' ')[0] : 'Sign in'}
            </span>
          </button>
        </div>

        <button
          type="button"
          onClick={() => handlePickSection('vault')}
          className="w-full text-left px-2.5 py-2 rounded-lg bg-[var(--surface-raised)] hover:bg-[var(--surface-overlay)] border border-[var(--border-subtle)] transition-colors cursor-pointer"
        >
          <div className="flex items-center justify-between text-[11px] text-[var(--content-tertiary)]">
            <span className="inline-flex items-center gap-1">
              <StarknetLogo size={12} className="text-[var(--accent)]" />
              <span>STRK Credits</span>
            </span>
            <span className="font-mono text-[11px] tabular-nums text-[var(--content-primary)] font-semibold">
              {wallet.balanceStrk.toFixed(3)} STRK
            </span>
          </div>
        </button>
      </div>

      {/* Right-Click Context Menu for Sidebar Tags & Categories */}
      <ContextMenu menu={contextMenu} onClose={() => setContextMenu(null)} />
    </div>
  );

  return (
    <>
      <aside className="hidden lg:block w-[260px] shrink-0 h-full">{navContent}</aside>

      {mobileOpen && (
        <div className="fixed inset-0 z-50 lg:hidden flex">
          <div
            className="fixed inset-0 bg-black/60 backdrop-blur-xs"
            onClick={onCloseMobile}
            aria-hidden="true"
          />
          <aside className="relative z-10 w-[276px] max-w-[85vw] h-full shadow-2xl">
            {navContent}
          </aside>
        </div>
      )}
    </>
  );
};
