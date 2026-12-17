import React from 'react';
import {
  FileText,
  Pin,
  Clock,
  CheckSquare,
  Lightbulb,
  Code2,
  Hash,
  Plus,
  Sparkles,
  Sun,
  Moon,
  X,
  Layers,
} from 'lucide-react';
import { NoteType, WorkspaceView } from '../types';

interface SidebarProps {
  activeView: WorkspaceView;
  activeTag: string | null;
  onSelectView: (view: WorkspaceView) => void;
  onSelectTag: (tag: string | null) => void;
  counts: {
    all: number;
    pinned: number;
    recent: number;
    byType: Record<NoteType, number>;
  };
  tags: { name: string; count: number }[];
  onQuickCapture: () => void;
  onNewNote: () => void;
  onOpenAi: () => void;
  isDark: boolean;
  onToggleTheme: () => void;
  mobileOpen: boolean;
  onCloseMobile: () => void;
}

export const Sidebar: React.FC<SidebarProps> = ({
  activeView,
  activeTag,
  onSelectView,
  onSelectTag,
  counts,
  tags,
  onQuickCapture,
  onNewNote,
  onOpenAi,
  isDark,
  onToggleTheme,
  mobileOpen,
  onCloseMobile,
}) => {
  const handleViewClick = (view: WorkspaceView) => {
    onSelectTag(null);
    onSelectView(view);
    onCloseMobile();
  };

  const handleTagClick = (tag: string) => {
    onSelectTag(activeTag === tag ? null : tag);
    onCloseMobile();
  };

  const primaryItems: {
    id: WorkspaceView;
    label: string;
    count: number;
    icon: React.ReactNode;
  }[] = [
    { id: 'all', label: 'All Notes', count: counts.all, icon: <Layers size={15} /> },
    { id: 'pinned', label: 'Pinned', count: counts.pinned, icon: <Pin size={15} /> },
    { id: 'recent', label: 'Last 7 Days', count: counts.recent, icon: <Clock size={15} /> },
  ];

  const categoryItems: {
    id: NoteType;
    label: string;
    count: number;
    icon: React.ReactNode;
  }[] = [
    { id: NoteType.TEXT, label: 'Notes', count: counts.byType[NoteType.TEXT], icon: <FileText size={15} /> },
    { id: NoteType.TASK, label: 'Tasks', count: counts.byType[NoteType.TASK], icon: <CheckSquare size={15} /> },
    { id: NoteType.IDEA, label: 'Ideas', count: counts.byType[NoteType.IDEA], icon: <Lightbulb size={15} /> },
    { id: NoteType.CODE, label: 'Code', count: counts.byType[NoteType.CODE], icon: <Code2 size={15} /> },
  ];

  const content = (
    <aside className="flex flex-col h-full w-[248px] bg-[#F8FAFC] dark:bg-[#0F1523] border-r border-slate-200 dark:border-slate-800/90 select-none">
      {/* Brand Header */}
      <div className="h-14 px-4 flex items-center justify-between border-b border-slate-200/80 dark:border-slate-800/80 shrink-0">
        <div className="flex items-center gap-2.5 min-w-0">
          <div className="w-6 h-6 rounded-md bg-slate-900 dark:bg-slate-100 text-white dark:text-slate-900 flex items-center justify-center font-heading font-bold text-xs shrink-0">
            H
          </div>
          <span className="font-heading font-semibold text-[15px] tracking-tight text-slate-900 dark:text-slate-100 whitespace-nowrap truncate">
            HyperNote
          </span>
        </div>
        <button
          type="button"
          onClick={onCloseMobile}
          aria-label="Close navigation"
          className="lg:hidden p-1.5 rounded-md text-slate-500 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-100 hover:bg-slate-200/60 dark:hover:bg-slate-800 transition-colors"
        >
          <X size={18} />
        </button>
      </div>

      {/* Primary Capture Actions */}
      <div className="p-3 space-y-1.5 shrink-0">
        <button
          type="button"
          onClick={() => {
            onNewNote();
            onCloseMobile();
          }}
          className="w-full flex items-center justify-between px-3 py-2 rounded-lg bg-slate-900 hover:bg-slate-800 dark:bg-slate-100 dark:hover:bg-white text-white dark:text-slate-900 text-sm font-medium transition-colors whitespace-nowrap"
        >
          <span className="flex items-center gap-2">
            <Plus size={15} strokeWidth={2.2} />
            <span>New Note</span>
          </span>
          <span className="font-mono text-[11px] opacity-60 tabular-nums">N</span>
        </button>

        <button
          type="button"
          onClick={() => {
            onQuickCapture();
            onCloseMobile();
          }}
          className="w-full flex items-center justify-between px-3 py-1.5 rounded-lg text-slate-600 dark:text-slate-300 hover:bg-slate-200/60 dark:hover:bg-slate-800/80 text-xs font-medium transition-colors whitespace-nowrap"
        >
          <span>Quick Capture</span>
          <span className="font-mono text-[11px] text-slate-400 dark:text-slate-500 tabular-nums">
            ⌘K
          </span>
        </button>
      </div>

      {/* Scrollable Navigation Sections */}
      <nav className="flex-1 overflow-y-auto px-3 py-2 space-y-6" aria-label="Workspace views">
        {/* Views */}
        <div>
          <div className="px-2.5 mb-1.5 text-[11px] font-medium text-slate-400 dark:text-slate-500 tracking-wide">
            Workspace
          </div>
          <ul className="space-y-0.5">
            {primaryItems.map((item) => {
              const isActive = !activeTag && activeView === item.id;
              return (
                <li key={item.id}>
                  <button
                    type="button"
                    onClick={() => handleViewClick(item.id)}
                    className={`w-full flex items-center justify-between px-2.5 py-1.5 rounded-md text-sm transition-colors ${
                      isActive
                        ? 'bg-slate-200/80 dark:bg-slate-800 text-slate-900 dark:text-slate-50 font-medium'
                        : 'text-slate-600 dark:text-slate-400 hover:bg-slate-200/50 dark:hover:bg-slate-800/50 hover:text-slate-900 dark:hover:text-slate-200'
                    }`}
                  >
                    <span className="flex items-center gap-2.5 truncate">
                      <span className={isActive ? 'text-blue-600 dark:text-blue-400' : 'text-slate-400 dark:text-slate-500'}>
                        {item.icon}
                      </span>
                      <span className="truncate">{item.label}</span>
                    </span>
                    <span className="font-mono text-xs text-slate-400 dark:text-slate-500 tabular-nums ml-2">
                      {item.count}
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
        </div>

        {/* Categories */}
        <div>
          <div className="px-2.5 mb-1.5 text-[11px] font-medium text-slate-400 dark:text-slate-500 tracking-wide">
            Categories
          </div>
          <ul className="space-y-0.5">
            {categoryItems.map((item) => {
              const isActive = !activeTag && activeView === item.id;
              return (
                <li key={item.id}>
                  <button
                    type="button"
                    onClick={() => handleViewClick(item.id)}
                    className={`w-full flex items-center justify-between px-2.5 py-1.5 rounded-md text-sm transition-colors ${
                      isActive
                        ? 'bg-slate-200/80 dark:bg-slate-800 text-slate-900 dark:text-slate-50 font-medium'
                        : 'text-slate-600 dark:text-slate-400 hover:bg-slate-200/50 dark:hover:bg-slate-800/50 hover:text-slate-900 dark:hover:text-slate-200'
                    }`}
                  >
                    <span className="flex items-center gap-2.5 truncate">
                      <span className={isActive ? 'text-blue-600 dark:text-blue-400' : 'text-slate-400 dark:text-slate-500'}>
                        {item.icon}
                      </span>
                      <span className="truncate">{item.label}</span>
                    </span>
                    <span className="font-mono text-xs text-slate-400 dark:text-slate-500 tabular-nums ml-2">
                      {item.count}
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
        </div>

        {/* Tags */}
        {tags.length > 0 && (
          <div>
            <div className="px-2.5 mb-1.5 flex items-center justify-between">
              <span className="text-[11px] font-medium text-slate-400 dark:text-slate-500 tracking-wide">
                Tags
              </span>
              {activeTag && (
                <button
                  type="button"
                  onClick={() => onSelectTag(null)}
                  className="text-[11px] text-blue-600 dark:text-blue-400 hover:underline"
                >
                  Clear
                </button>
              )}
            </div>
            <ul className="space-y-0.5">
              {tags.map((tag) => {
                const isActive = activeTag === tag.name;
                return (
                  <li key={tag.name}>
                    <button
                      type="button"
                      onClick={() => handleTagClick(tag.name)}
                      className={`w-full flex items-center justify-between px-2.5 py-1.5 rounded-md text-sm transition-colors ${
                        isActive
                          ? 'bg-slate-200/80 dark:bg-slate-800 text-slate-900 dark:text-slate-50 font-medium'
                          : 'text-slate-600 dark:text-slate-400 hover:bg-slate-200/50 dark:hover:bg-slate-800/50 hover:text-slate-900 dark:hover:text-slate-200'
                      }`}
                    >
                      <span className="flex items-center gap-2 truncate">
                        <Hash size={13} className={isActive ? 'text-blue-600 dark:text-blue-400' : 'text-slate-400 dark:text-slate-500'} />
                        <span className="truncate">{tag.name}</span>
                      </span>
                      <span className="font-mono text-xs text-slate-400 dark:text-slate-500 tabular-nums ml-2">
                        {tag.count}
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
          </div>
        )}
      </nav>

      {/* Bottom Utility Bar */}
      <div className="p-3 border-t border-slate-200/80 dark:border-slate-800/80 flex items-center justify-between gap-2 shrink-0">
        <button
          type="button"
          onClick={() => {
            onOpenAi();
            onCloseMobile();
          }}
          className="flex-1 flex items-center gap-2 px-2.5 py-1.5 rounded-md text-xs font-medium text-slate-700 dark:text-slate-300 hover:bg-slate-200/60 dark:hover:bg-slate-800 transition-colors whitespace-nowrap"
        >
          <Sparkles size={14} className="text-blue-600 dark:text-blue-400 shrink-0" />
          <span>Ask Assistant</span>
        </button>

        <button
          type="button"
          onClick={onToggleTheme}
          aria-label={isDark ? 'Switch to light theme' : 'Switch to dark theme'}
          title={isDark ? 'Switch to light theme' : 'Switch to dark theme'}
          className="p-2 rounded-md text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100 hover:bg-slate-200/60 dark:hover:bg-slate-800 transition-colors shrink-0"
        >
          {isDark ? <Sun size={15} /> : <Moon size={15} />}
        </button>
      </div>
    </aside>
  );

  return (
    <>
      {/* Desktop Permanent Sidebar */}
      <div className="hidden lg:block h-full shrink-0">{content}</div>

      {/* Mobile Drawer */}
      {mobileOpen && (
        <div className="fixed inset-0 z-50 lg:hidden flex">
          <div
            onClick={onCloseMobile}
            className="fixed inset-0 bg-slate-950/40 backdrop-blur-[1px]"
            aria-hidden="true"
          />
          <div className="relative z-10 h-full shadow-xl">{content}</div>
        </div>
      )}
    </>
  );
};
