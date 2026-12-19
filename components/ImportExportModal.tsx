import React, { useRef, useState } from 'react';
import {
  X,
  Download,
  Upload,
  FileJson,
  FileText,
  CheckCircle2,
  AlertCircle,
  Sparkles,
} from 'lucide-react';
import { Note } from '../types';
import {
  exportWorkspaceAsJson,
  exportWorkspaceAsMarkdownBundle,
  ImportedNoteDraft,
  parseImportedJsonBackup,
  parseImportedMarkdownBundle,
} from '../core/workspacePortability';

interface ImportExportModalProps {
  open: boolean;
  notes: Note[];
  onClose: () => void;
  onImportDrafts: (drafts: ImportedNoteDraft[]) => void;
  onLoadDemoWorkspace?: () => void;
  onShowToast: (
    message: string,
    tone?: 'success' | 'security' | 'ai' | 'warning' | 'danger' | 'info'
  ) => void;
}

function triggerFileDownload(filename: string, content: string, mimeType: string) {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export const ImportExportModal: React.FC<ImportExportModalProps> = ({
  open,
  notes,
  onClose,
  onImportDrafts,
  onLoadDemoWorkspace,
  onShowToast,
}) => {
  const [dragOver, setDragOver] = useState(false);
  const [statusMessage, setStatusMessage] = useState<{
    kind: 'success' | 'error';
    text: string;
  } | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  if (!open) return null;

  const activeNotes = notes.filter((n) => !n.deletedAt);
  const hasLockedNotes = activeNotes.some((n) => n.security.locked);
  const dateStamp = new Date().toISOString().slice(0, 10);

  const handleExportJson = () => {
    const json = exportWorkspaceAsJson(activeNotes);
    triggerFileDownload(
      `cosmaxis-lattis-backup-${dateStamp}.json`,
      json,
      'application/json;charset=utf-8'
    );
    onShowToast(`Exported ${activeNotes.length} notes as JSON backup`, 'success');
    setStatusMessage({
      kind: 'success',
      text: `Downloaded JSON backup (${activeNotes.length} notes).`,
    });
  };

  const handleExportMarkdown = () => {
    const md = exportWorkspaceAsMarkdownBundle(activeNotes);
    triggerFileDownload(
      `cosmaxis-lattis-notes-${dateStamp}.md`,
      md,
      'text/markdown;charset=utf-8'
    );
    onShowToast(`Exported ${activeNotes.length} notes as Markdown`, 'success');
    setStatusMessage({
      kind: 'success',
      text: `Downloaded Markdown bundle (${activeNotes.length} notes).`,
    });
  };

  const processFiles = async (fileList: FileList | File[]) => {
    const files = Array.from(fileList);
    if (files.length === 0) return;

    const collected: ImportedNoteDraft[] = [];
    const errors: string[] = [];

    for (const file of files) {
      try {
        const text = await file.text();
        if (/\.json$/i.test(file.name)) {
          collected.push(...parseImportedJsonBackup(text));
        } else {
          collected.push(...parseImportedMarkdownBundle(file.name, text));
        }
      } catch (err) {
        errors.push(`${file.name}: ${err instanceof Error ? err.message : 'Invalid file'}`);
      }
    }

    if (collected.length > 0) {
      onImportDrafts(collected);
      setStatusMessage({
        kind: 'success',
        text: `Imported ${collected.length} ${collected.length === 1 ? 'note' : 'notes'} into your workspace.`,
      });
    } else if (errors.length > 0) {
      setStatusMessage({
        kind: 'error',
        text: errors[0],
      });
      onShowToast(errors[0], 'danger');
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/65 backdrop-blur-xs"
      role="dialog"
      aria-modal="true"
      aria-labelledby="import-export-title"
      onClick={onClose}
    >
      <div
        className="w-full max-w-lg rounded-2xl bg-[var(--surface-default)] border border-[var(--border-default)] cosmaxis-edge shadow-2xl overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between px-5 py-4 border-b border-[var(--border-subtle)]">
          <div>
            <h2
              id="import-export-title"
              className="font-display font-semibold text-base text-[var(--content-primary)]"
            >
              Import &amp; Export Workspace
            </h2>
            <p className="text-xs text-[var(--content-tertiary)] mt-0.5">
              Zero lock-in — bring in Notion/Obsidian <code className="font-mono text-[var(--content-secondary)]">.md</code> files or download a full backup.
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close import and export modal"
            className="w-8 h-8 rounded-lg flex items-center justify-center text-[var(--content-secondary)] hover:text-[var(--content-primary)] hover:bg-[var(--surface-raised)] cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-5 space-y-5">
          {/* Export Section */}
          <div className="space-y-2.5">
            <div className="flex items-center justify-between">
              <h3 className="text-xs font-semibold text-[var(--content-primary)]">
                Export Active Workspace
              </h3>
              <span className="font-mono text-[11px] tabular-nums text-[var(--content-tertiary)]">
                {activeNotes.length} {activeNotes.length === 1 ? 'note' : 'notes'}
              </span>
            </div>
            {hasLockedNotes && (
              <p className="text-xs text-[var(--content-secondary)]">
                This workspace contains locked notes. Export on a device that can decrypt them.
              </p>
            )}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
              <button
                type="button"
                onClick={handleExportJson}
                disabled={activeNotes.length === 0 || hasLockedNotes}
                className="p-3.5 rounded-xl bg-[var(--surface-raised)] hover:bg-[var(--surface-overlay)] border border-[var(--border-subtle)] hover:border-[var(--accent)]/40 text-left transition-colors disabled:opacity-50 cursor-pointer space-y-1.5"
              >
                <div className="flex items-center justify-between">
                  <FileJson className="w-4 h-4 text-[var(--accent)]" />
                  <Download className="w-3.5 h-3.5 text-[var(--content-tertiary)]" />
                </div>
                <div className="text-xs font-semibold text-[var(--content-primary)]">
                  Full JSON Backup
                </div>
                <div className="text-[11px] text-[var(--content-tertiary)]">
                  Preserves categories, tags, summaries &amp; PQ metadata
                </div>
              </button>

              <button
                type="button"
                onClick={handleExportMarkdown}
                disabled={activeNotes.length === 0 || hasLockedNotes}
                className="p-3.5 rounded-xl bg-[var(--surface-raised)] hover:bg-[var(--surface-overlay)] border border-[var(--border-subtle)] hover:border-[var(--accent)]/40 text-left transition-colors disabled:opacity-50 cursor-pointer space-y-1.5"
              >
                <div className="flex items-center justify-between">
                  <FileText className="w-4 h-4 text-[var(--status-success)]" />
                  <Download className="w-3.5 h-3.5 text-[var(--content-tertiary)]" />
                </div>
                <div className="text-xs font-semibold text-[var(--content-primary)]">
                  Markdown Bundle (.md)
                </div>
                <div className="text-[11px] text-[var(--content-tertiary)]">
                  Portable YAML frontmatter for Obsidian / Git / Notion
                </div>
              </button>
            </div>
          </div>

          {/* Import Dropzone */}
          <div className="space-y-2.5">
            <h3 className="text-xs font-semibold text-[var(--content-primary)]">
              Import Notes (.md, .txt, .json)
            </h3>
            <div
              onDragOver={(e) => {
                e.preventDefault();
                setDragOver(true);
              }}
              onDragLeave={() => setDragOver(false)}
              onDrop={(e) => {
                e.preventDefault();
                setDragOver(false);
                void processFiles(e.dataTransfer.files);
              }}
              onClick={() => fileInputRef.current?.click()}
              role="button"
              tabIndex={0}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  fileInputRef.current?.click();
                }
              }}
              className={`p-6 rounded-xl border border-dashed text-center transition-colors cursor-pointer space-y-2 ${
                dragOver
                  ? 'border-[var(--accent)] bg-[var(--accent-muted)]/40'
                  : 'border-[var(--border-default)] bg-[var(--surface-base)] hover:border-[var(--accent)]/60'
              }`}
            >
              <Upload className="w-5 h-5 mx-auto text-[var(--accent)]" />
              <div className="text-xs font-medium text-[var(--content-primary)]">
                Drop Markdown, Text, or Lattis JSON files here
              </div>
              <div className="text-[11px] text-[var(--content-tertiary)]">
                or click to browse — supports multiple files at once
              </div>
              <input
                ref={fileInputRef}
                type="file"
                multiple
                accept=".md,.markdown,.txt,.json,text/markdown,text/plain,application/json"
                onChange={(e) => {
                  if (e.target.files) {
                    void processFiles(e.target.files);
                    e.target.value = '';
                  }
                }}
                className="hidden"
              />
            </div>
          </div>

          {onLoadDemoWorkspace && (
            <div className="pt-3 border-t border-[var(--border-subtle)] flex flex-wrap items-center justify-between gap-3">
              <div>
                <div className="text-xs font-semibold text-[var(--content-primary)]">
                  Explore Sample Workspace
                </div>
                <div className="text-[11px] text-[var(--content-tertiary)]">
                  Add sample engineering notes and AI review diffs to test Lattis features.
                </div>
              </div>
              <button
                type="button"
                onClick={() => {
                  onLoadDemoWorkspace();
                  setStatusMessage({
                    kind: 'success',
                    text: 'Loaded sample demo notes and AI review proposals.',
                  });
                }}
                className="h-8 px-3 rounded-lg bg-[var(--surface-raised)] hover:bg-[var(--surface-overlay)] border border-[var(--border-default)] text-xs font-medium text-[var(--content-primary)] inline-flex items-center gap-1.5 cursor-pointer whitespace-nowrap"
              >
                <Sparkles className="w-3.5 h-3.5 text-[var(--accent)]" />
                Load Demo Workspace
              </button>
            </div>
          )}

          {statusMessage && (
            <div
              className={`px-3.5 py-2.5 rounded-xl border text-xs flex items-center gap-2 ${
                statusMessage.kind === 'success'
                  ? 'bg-[var(--status-success-muted)] border-[var(--status-success)]/35 text-[var(--status-success)]'
                  : 'bg-[var(--status-danger-muted)] border-[var(--status-danger)]/35 text-[var(--status-danger)]'
              }`}
            >
              {statusMessage.kind === 'success' ? (
                <CheckCircle2 className="w-4 h-4 shrink-0" />
              ) : (
                <AlertCircle className="w-4 h-4 shrink-0" />
              )}
              <span>{statusMessage.text}</span>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
