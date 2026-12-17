import React, { useState, useMemo } from 'react';
import {
  Check,
  CheckCheck,
  X,
  Undo2,
  Sparkles,
  Loader2,
  ArrowRight,
  AlertCircle,
  ExternalLink,
} from 'lucide-react';
import {
  AiReviewProposal,
  Note,
  ProposalFieldSelection,
  UndoBatchSnapshot,
} from '../types';
import { computeWordDiff } from '../core/diffUtils';

interface AiReviewInboxProps {
  proposals: AiReviewProposal[];
  notes: Note[];
  rawNotesCount: number;
  selectedProposalId: string | null;
  onSelectProposal: (id: string) => void;
  onToggleField: (proposalId: string, field: keyof ProposalFieldSelection) => void;
  onApproveProposal: (proposalId: string) => void;
  onRejectProposal: (proposalId: string) => void;
  onApproveAllPending: () => void;
  onScanRawNotes: () => void;
  isBatchScanning: boolean;
  scanError: string | null;
  onDismissError: () => void;
  lastUndoBatch: UndoBatchSnapshot | null;
  onUndoLastBatch: () => void;
  onOpenNoteInEditor: (noteId: string) => void;
}

type DiffViewMode = 'unified' | 'split' | 'polished';

export const AiReviewInbox: React.FC<AiReviewInboxProps> = ({
  proposals,
  notes,
  rawNotesCount,
  selectedProposalId,
  onSelectProposal,
  onToggleField,
  onApproveProposal,
  onRejectProposal,
  onApproveAllPending,
  onScanRawNotes,
  isBatchScanning,
  scanError,
  onDismissError,
  lastUndoBatch,
  onUndoLastBatch,
  onOpenNoteInEditor,
}) => {
  const [diffMode, setDiffMode] = useState<DiffViewMode>('split');

  const pendingProposals = useMemo(
    () => proposals.filter((p) => p.status === 'pending'),
    [proposals]
  );

  const activeProposal = useMemo(() => {
    if (pendingProposals.length === 0) return null;
    return (
      pendingProposals.find((p) => p.id === selectedProposalId) ?? pendingProposals[0]
    );
  }, [pendingProposals, selectedProposalId]);

  const diffTokens = useMemo(() => {
    if (!activeProposal) return [];
    return computeWordDiff(
      activeProposal.originalSnapshot.content,
      activeProposal.proposedContent
    );
  }, [activeProposal]);

  const totalPendingStrk = useMemo(
    () => pendingProposals.reduce((acc, p) => acc + p.strkCost, 0),
    [pendingProposals]
  );

  const noteExistsMap = useMemo(() => {
    const m = new Map<string, Note>();
    notes.forEach((n) => m.set(n.id, n));
    return m;
  }, [notes]);

  return (
    <div className="flex flex-col h-full bg-[var(--surface-base)] overflow-hidden">
      {/* Top Inbox Header */}
      <header className="px-5 md:px-7 py-4 border-b border-[var(--border-subtle)] flex flex-wrap items-center justify-between gap-3 shrink-0">
        <div className="min-w-0">
          <h1 className="font-display text-lg font-semibold tracking-tight text-[var(--content-primary)]">
            AI Review Inbox
          </h1>
          <p className="text-xs text-[var(--content-secondary)] mt-0.5">
            Approve grammar fixes, formatting, categories, and summaries before they touch your notes.
            {pendingProposals.length > 0 && (
              <span className="font-mono tabular-nums text-[var(--content-tertiary)]">
                {' '}
                · {pendingProposals.length} pending · {totalPendingStrk.toFixed(4)} STRK metered
              </span>
            )}
          </p>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          {rawNotesCount > 0 && (
            <button
              type="button"
              onClick={onScanRawNotes}
              disabled={isBatchScanning}
              className="h-9 px-3.5 rounded-lg bg-[var(--surface-raised)] hover:bg-[var(--surface-overlay)] border border-[var(--border-default)] text-xs font-medium text-[var(--content-primary)] inline-flex items-center gap-1.5 transition-colors disabled:opacity-60 cursor-pointer whitespace-nowrap"
            >
              {isBatchScanning ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin text-[var(--accent)]" />
              ) : (
                <Sparkles className="w-3.5 h-3.5 text-[var(--accent)]" />
              )}
              {isBatchScanning
                ? 'Analyzing drafts…'
                : `Analyze ${rawNotesCount} Unorganized`}
            </button>
          )}

          {pendingProposals.length > 0 && (
            <button
              type="button"
              onClick={onApproveAllPending}
              className="h-9 px-4 rounded-lg bg-[var(--accent)] hover:bg-[var(--accent-hover)] text-[var(--content-on-accent)] text-xs font-semibold inline-flex items-center gap-1.5 transition-colors cursor-pointer whitespace-nowrap"
            >
              <CheckCheck className="w-4 h-4" />
              Approve All ({pendingProposals.length})
            </button>
          )}
        </div>
      </header>

      {/* Error Alert */}
      {scanError && (
        <div
          role="alert"
          className="mx-5 md:mx-7 mt-4 px-4 py-3 rounded-lg bg-[var(--status-danger-muted)] border border-[var(--status-danger)]/30 flex items-start justify-between gap-3 text-xs text-[var(--status-danger)]"
        >
          <div className="flex items-start gap-2">
            <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
            <span>{scanError}</span>
          </div>
          <button
            type="button"
            onClick={onDismissError}
            aria-label="Dismiss AI error"
            className="hover:opacity-75 cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {/* Undo Last Batch Safety Banner */}
      {lastUndoBatch && (
        <div className="mx-5 md:mx-7 mt-4 px-4 py-2.5 rounded-lg bg-[var(--surface-default)] border border-[var(--border-default)] flex items-center justify-between gap-3 text-xs">
          <span className="text-[var(--content-secondary)]">
            Applied <strong className="text-[var(--content-primary)]">{lastUndoBatch.label}</strong>
          </span>
          <button
            type="button"
            onClick={onUndoLastBatch}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md bg-[var(--surface-raised)] hover:bg-[var(--surface-overlay)] border border-[var(--border-subtle)] text-[var(--accent)] font-medium transition-colors cursor-pointer whitespace-nowrap"
          >
            <Undo2 className="w-3.5 h-3.5" />
            Undo Batch
          </button>
        </div>
      )}

      {/* Main Content Body */}
      {pendingProposals.length === 0 ? (
        <div className="flex-1 flex flex-col items-center justify-center px-6 text-center">
          <div className="max-w-md space-y-3">
            <h2 className="font-display text-lg font-semibold text-[var(--content-primary)]">
              Review inbox is clear
            </h2>
            <p className="text-sm text-[var(--content-secondary)] leading-relaxed">
              Every queued grammar fix, category assignment, and summary has been reviewed.
              {rawNotesCount > 0
                ? ` You have ${rawNotesCount} unorganized raw ${rawNotesCount === 1 ? 'draft' : 'drafts'} ready for AI analysis.`
                : ' Capture a new brain-dump anytime to queue fresh proposals.'}
            </p>
            {rawNotesCount > 0 && (
              <div className="pt-2">
                <button
                  type="button"
                  onClick={onScanRawNotes}
                  disabled={isBatchScanning}
                  className="inline-flex items-center gap-2 px-4 py-2.5 rounded-lg bg-[var(--accent)] hover:bg-[var(--accent-hover)] text-[var(--content-on-accent)] text-xs font-semibold transition-colors cursor-pointer"
                >
                  {isBatchScanning ? (
                    <Loader2 className="w-4 h-4 animate-spin" />
                  ) : (
                    <Sparkles className="w-4 h-4" />
                  )}
                  Analyze {rawNotesCount} Unorganized {rawNotesCount === 1 ? 'Note' : 'Notes'}
                </button>
              </div>
            )}
          </div>
        </div>
      ) : (
        <div className="flex-1 min-h-0 flex flex-col xl:flex-row overflow-hidden">
          {/* Left Queue List */}
          <div className="xl:w-[300px] shrink-0 border-b xl:border-b-0 xl:border-r border-[var(--border-subtle)] overflow-y-auto divide-y divide-[var(--border-subtle)] max-h-[210px] xl:max-h-none">
            {pendingProposals.map((proposal) => {
              const isSelected = activeProposal?.id === proposal.id;
              return (
                <button
                  key={proposal.id}
                  type="button"
                  onClick={() => onSelectProposal(proposal.id)}
                  className={`w-full text-left px-4 py-3.5 transition-colors cursor-pointer block ${
                    isSelected
                      ? 'bg-[var(--surface-raised)]'
                      : 'hover:bg-[var(--surface-default)]'
                  }`}
                >
                  <div className="font-display text-[13px] font-medium text-[var(--content-primary)] line-clamp-1">
                    {proposal.proposedTitle}
                  </div>
                  <div className="mt-1 text-[11.5px] text-[var(--content-tertiary)] line-clamp-1">
                    Was: {proposal.originalSnapshot.title || 'Untitled draft'}
                  </div>
                  <div className="mt-2 flex items-center gap-1.5 text-[11px] text-[var(--content-tertiary)] font-mono tabular-nums">
                    <span className="text-[var(--accent)]">{proposal.proposedCategory}</span>
                    <span aria-hidden="true">·</span>
                    <span>{proposal.grammarFixes.length} fixes</span>
                    <span aria-hidden="true">·</span>
                    <span>{proposal.strkCost.toFixed(4)} STRK</span>
                  </div>
                </button>
              );
            })}
          </div>

          {/* Right Detailed Diff & Approval Panel */}
          {activeProposal && (
            <div className="flex-1 overflow-y-auto px-5 md:px-8 py-6">
              <div className="max-w-3xl mx-auto space-y-6">
                {/* Title Transformation & Action Row */}
                <div className="flex flex-wrap items-start justify-between gap-4 pb-5 border-b border-[var(--border-subtle)]">
                  <div className="space-y-1.5 min-w-0 flex-1">
                    <div className="text-xs text-[var(--content-tertiary)] flex items-center gap-1.5 flex-wrap">
                      <span className="line-through opacity-75">
                        {activeProposal.originalSnapshot.title || 'Untitled draft'}
                      </span>
                      <ArrowRight className="w-3 h-3 shrink-0" />
                      <span className="text-[var(--accent)] font-medium">Proposed Title</span>
                    </div>
                    <h2 className="font-display text-xl font-semibold text-[var(--content-primary)]">
                      {activeProposal.proposedTitle}
                    </h2>
                    <div className="flex items-center flex-wrap gap-2 text-xs text-[var(--content-tertiary)] font-mono tabular-nums">
                      <span>{activeProposal.strkCost.toFixed(4)} STRK</span>
                      <span aria-hidden="true">·</span>
                      <span>{activeProposal.tokensUsed} tokens</span>
                      {noteExistsMap.has(activeProposal.noteId) && (
                        <>
                          <span aria-hidden="true">·</span>
                          <button
                            type="button"
                            onClick={() => onOpenNoteInEditor(activeProposal.noteId)}
                            className="inline-flex items-center gap-1 text-[var(--accent)] hover:underline font-sans cursor-pointer"
                          >
                            Open original note
                            <ExternalLink className="w-3 h-3" />
                          </button>
                        </>
                      )}
                    </div>
                  </div>

                  <div className="flex items-center gap-2 shrink-0">
                    <button
                      type="button"
                      onClick={() => onRejectProposal(activeProposal.id)}
                      className="h-9 px-3.5 rounded-lg bg-[var(--surface-default)] hover:bg-[var(--status-danger-muted)] border border-[var(--border-default)] text-xs font-medium text-[var(--content-secondary)] hover:text-[var(--status-danger)] inline-flex items-center gap-1.5 transition-colors cursor-pointer"
                    >
                      <X className="w-3.5 h-3.5" />
                      Reject
                    </button>
                    <button
                      type="button"
                      onClick={() => onApproveProposal(activeProposal.id)}
                      className="h-9 px-4 rounded-lg bg-[var(--accent)] hover:bg-[var(--accent-hover)] text-[var(--content-on-accent)] text-xs font-semibold inline-flex items-center gap-1.5 transition-colors cursor-pointer"
                    >
                      <Check className="w-4 h-4 stroke-[2.25]" />
                      Approve Selected
                    </button>
                  </div>
                </div>

                {/* Granular Approval Field Checkboxes */}
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                  <label className="p-3.5 rounded-xl bg-[var(--surface-default)] border border-[var(--border-subtle)] flex items-start gap-2.5 cursor-pointer hover:border-[var(--border-default)] transition-colors">
                    <input
                      type="checkbox"
                      checked={activeProposal.selectedFields.grammarAndFormat}
                      onChange={() => onToggleField(activeProposal.id, 'grammarAndFormat')}
                      className="mt-0.5 rounded accent-[var(--accent)] cursor-pointer"
                    />
                    <div className="min-w-0">
                      <div className="text-xs font-medium text-[var(--content-primary)]">
                        Grammar & Formatting
                      </div>
                      <div className="text-[11px] text-[var(--content-tertiary)] mt-0.5">
                        Title polish + {activeProposal.grammarFixes.length} fixes
                      </div>
                    </div>
                  </label>

                  <label className="p-3.5 rounded-xl bg-[var(--surface-default)] border border-[var(--border-subtle)] flex items-start gap-2.5 cursor-pointer hover:border-[var(--border-default)] transition-colors">
                    <input
                      type="checkbox"
                      checked={activeProposal.selectedFields.organization}
                      onChange={() => onToggleField(activeProposal.id, 'organization')}
                      className="mt-0.5 rounded accent-[var(--accent)] cursor-pointer"
                    />
                    <div className="min-w-0">
                      <div className="text-xs font-medium text-[var(--content-primary)]">
                        Category & Tags
                      </div>
                      <div className="text-[11px] text-[var(--content-tertiary)] mt-0.5 truncate">
                        {activeProposal.proposedCategory} · {activeProposal.proposedTags.length} tags
                      </div>
                    </div>
                  </label>

                  <label className="p-3.5 rounded-xl bg-[var(--surface-default)] border border-[var(--border-subtle)] flex items-start gap-2.5 cursor-pointer hover:border-[var(--border-default)] transition-colors">
                    <input
                      type="checkbox"
                      checked={activeProposal.selectedFields.summary}
                      onChange={() => onToggleField(activeProposal.id, 'summary')}
                      className="mt-0.5 rounded accent-[var(--accent)] cursor-pointer"
                    />
                    <div className="min-w-0">
                      <div className="text-xs font-medium text-[var(--content-primary)]">
                        Executive Summary
                      </div>
                      <div className="text-[11px] text-[var(--content-tertiary)] mt-0.5">
                        Pinned above note body
                      </div>
                    </div>
                  </label>
                </div>

                {/* Proposed Summary & Organization Metadata */}
                <div className="p-4 rounded-xl bg-[var(--surface-default)] border border-[var(--border-subtle)] space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                    <span className="font-medium text-[var(--content-primary)]">
                      Proposed Summary & Filing
                    </span>
                    <span className="text-[var(--content-secondary)]">
                      {activeProposal.proposedCategory}
                      {activeProposal.proposedTags.length > 0 && (
                        <span className="font-mono text-[var(--content-tertiary)]">
                          {' '}
                          · {activeProposal.proposedTags.map((t) => `#${t}`).join(' ')}
                        </span>
                      )}
                    </span>
                  </div>
                  <p className="text-sm leading-relaxed text-[var(--content-secondary)]">
                    {activeProposal.proposedSummary}
                  </p>
                </div>

                {/* Diff Mode Switcher & Body Comparison */}
                <div className="space-y-3">
                  <div className="flex items-center justify-between gap-3">
                    <h3 className="font-display text-sm font-medium text-[var(--content-primary)]">
                      Grammar & Structure Comparison
                    </h3>
                    <div
                      role="tablist"
                      aria-label="Diff view mode"
                      className="inline-flex items-center p-0.5 rounded-lg bg-[var(--surface-default)] border border-[var(--border-subtle)]"
                    >
                      {(
                        [
                          { id: 'unified', label: 'Inline Diff' },
                          { id: 'split', label: 'Side by Side' },
                          { id: 'polished', label: 'Polished' },
                        ] as const
                      ).map((tab) => (
                        <button
                          key={tab.id}
                          type="button"
                          role="tab"
                          aria-selected={diffMode === tab.id}
                          onClick={() => setDiffMode(tab.id)}
                          className={`px-2.5 py-1 rounded-md text-xs font-medium transition-colors cursor-pointer whitespace-nowrap ${
                            diffMode === tab.id
                              ? 'bg-[var(--surface-raised)] text-[var(--content-primary)]'
                              : 'text-[var(--content-tertiary)] hover:text-[var(--content-primary)]'
                          }`}
                        >
                          {tab.label}
                        </button>
                      ))}
                    </div>
                  </div>

                  {diffMode === 'unified' && (
                    <div className="p-4 rounded-xl bg-[var(--surface-default)] border border-[var(--border-subtle)] text-sm leading-[1.7] whitespace-pre-wrap">
                      {diffTokens.map((tok, i) => {
                        if (tok.type === 'removed') {
                          return (
                            <del
                              key={i}
                              className="bg-[var(--status-danger-muted)] text-[var(--status-danger)] no-underline line-through px-0.5 rounded-xs"
                            >
                              {tok.value}
                            </del>
                          );
                        }
                        if (tok.type === 'added') {
                          return (
                            <ins
                              key={i}
                              className="bg-[var(--status-success-muted)] text-[var(--status-success)] no-underline px-0.5 rounded-xs"
                            >
                              {tok.value}
                            </ins>
                          );
                        }
                        return (
                          <span key={i} className="text-[var(--content-secondary)]">
                            {tok.value}
                          </span>
                        );
                      })}
                    </div>
                  )}

                  {diffMode === 'split' && (
                    <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                      <div className="p-4 rounded-xl bg-[var(--surface-default)] border border-[var(--border-subtle)] space-y-2">
                        <div className="text-[11px] font-medium text-[var(--content-tertiary)]">
                          Original Raw Capture
                        </div>
                        <pre className="font-sans text-[13.5px] leading-relaxed text-[var(--content-secondary)] whitespace-pre-wrap">
                          {activeProposal.originalSnapshot.content}
                        </pre>
                      </div>
                      <div className="p-4 rounded-xl bg-[var(--surface-default)] border border-[var(--accent)]/30 space-y-2">
                        <div className="text-[11px] font-medium text-[var(--accent)]">
                          Polished Proposal
                        </div>
                        <pre className="font-sans text-[13.5px] leading-relaxed text-[var(--content-primary)] whitespace-pre-wrap">
                          {activeProposal.proposedContent}
                        </pre>
                      </div>
                    </div>
                  )}

                  {diffMode === 'polished' && (
                    <div className="p-4 rounded-xl bg-[var(--surface-default)] border border-[var(--border-subtle)] text-sm leading-[1.7] text-[var(--content-primary)] whitespace-pre-wrap">
                      {activeProposal.proposedContent}
                    </div>
                  )}
                </div>

                {/* Explained Grammar Fixes */}
                {activeProposal.grammarFixes.length > 0 && (
                  <div className="space-y-2.5">
                    <h3 className="font-display text-sm font-medium text-[var(--content-primary)]">
                      Key Corrections Explained
                    </h3>
                    <div className="divide-y divide-[var(--border-subtle)] rounded-xl bg-[var(--surface-default)] border border-[var(--border-subtle)]">
                      {activeProposal.grammarFixes.map((fix, idx) => (
                        <div key={idx} className="p-3.5 text-xs space-y-1">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="line-through text-[var(--status-danger)]">
                              {fix.original}
                            </span>
                            <ArrowRight className="w-3 h-3 text-[var(--content-tertiary)] shrink-0" />
                            <span className="text-[var(--status-success)] font-medium">
                              {fix.corrected}
                            </span>
                          </div>
                          <p className="text-[var(--content-tertiary)]">{fix.reason}</p>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
};
