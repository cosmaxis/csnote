import {
  AiReviewProposal,
  Note,
  NoteCategory,
  OpenChecklistItem,
  StarknetIntegrityBatch,
  StrkLedgerEntry,
} from '../types';

export type MemoryFilterGroup = 'all' | 'notes' | 'ai' | 'tasks' | 'vault';

export type MemoryEventKind =
  | 'note_edit'
  | 'note_create'
  | 'ai_pending'
  | 'ai_approved'
  | 'task_open'
  | 'vault_seal'
  | 'starknet_anchor'
  | 'strk_ledger';

export interface MemoryTimelineEvent {
  id: string;
  timestamp: number;
  kind: MemoryEventKind;
  filterGroup: Exclude<MemoryFilterGroup, 'all'>;
  actionLabel: string;
  title: string;
  subtitle: string;
  metaText: string;
  category?: NoteCategory;
  noteId?: string;
  proposalId?: string;
  targetSection: 'workspace' | 'inbox' | 'vault';
}

export type TimelineBucket = 'today' | 'yesterday' | 'this_week' | 'earlier';

export interface MemoryTimelineGroup {
  bucket: TimelineBucket;
  label: string;
  events: MemoryTimelineEvent[];
}

export interface DailyMemoryPulsePoint {
  dateKey: string;
  shortDay: string;
  count: number;
  isToday: boolean;
}

export interface ResumeMemoryAnchor {
  note: Note;
  snippet: string;
  wordCount: number;
  openTaskCount: number;
  doneTaskCount: number;
  hasPendingProposal: boolean;
  relativeTime: string;
}

export interface WorkspaceMemoryDigest {
  resumeAnchor: ResumeMemoryAnchor | null;
  secondaryRecentNotes: Note[];
  groups: MemoryTimelineGroup[];
  allEvents: MemoryTimelineEvent[];
  pulse7Days: DailyMemoryPulsePoint[];
  stats: {
    touchedLast24h: number;
    touchedLast7d: number;
    totalNotes: number;
    sealedNotes: number;
    openTasks: number;
    completedTasks: number;
    pendingProposals: number;
    uncategorizedCount: number;
    anchoredBatches: number;
  };
  recapLine: string;
}

const DAY_MS = 86_400_000;
const SHORT_DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const SHORT_MONTHS = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
];

function startOfLocalDay(ms: number): number {
  const d = new Date(ms);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

function toLocalDateKey(ms: number): string {
  const d = new Date(ms);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export function formatRelativeMemoryTime(ts: number, nowMs = Date.now()): string {
  const diff = Math.max(0, nowMs - ts);
  const mins = Math.floor(diff / 60_000);
  if (mins < 1) return 'Just now';
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;

  const todayStart = startOfLocalDay(nowMs);
  const yesterdayStart = todayStart - DAY_MS;
  const d = new Date(ts);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');

  if (ts >= yesterdayStart && ts < todayStart) {
    return `Yesterday · ${hh}:${mm}`;
  }
  const days = Math.floor(diff / DAY_MS);
  if (days < 7) {
    return `${SHORT_DAYS[d.getDay()]} · ${hh}:${mm}`;
  }
  return `${SHORT_MONTHS[d.getMonth()]} ${d.getDate()}`;
}

export function extractCleanSnippet(content: string, maxLen = 155): string {
  const cleaned = content
    .replace(/```[\s\S]*?```/g, ' [code] ')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^-\s*\[[ xX]\]\s*/gm, '• ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return 'Empty draft — open to start writing.';
  if (cleaned.length <= maxLen) return cleaned;
  return `${cleaned.slice(0, maxLen - 1).trimEnd()}…`;
}

export function countNoteChecklistStats(content: string): { open: number; done: number } {
  const lines = content.split('\n');
  let open = 0;
  let done = 0;
  for (const line of lines) {
    if (/^\s*-\s*\[\s\]\s+.+/.test(line)) open += 1;
    else if (/^\s*-\s*\[[xX]\]\s+.+/.test(line)) done += 1;
  }
  return { open, done };
}

export function extractOpenChecklistsFromNotes(notes: Note[]): OpenChecklistItem[] {
  const items: OpenChecklistItem[] = [];
  for (const note of notes) {
    const lines = note.content.split('\n');
    lines.forEach((line, lineIndex) => {
      const match = line.match(/^\s*-\s*\[\s\]\s+(.+)$/);
      if (match && match[1].trim()) {
        items.push({
          noteId: note.id,
          noteTitle: note.title || 'Untitled Note',
          category: note.category,
          lineIndex,
          text: match[1].trim(),
        });
      }
    });
  }
  return items;
}

export function classifyTimelineBucket(ts: number, nowMs = Date.now()): TimelineBucket {
  const todayStart = startOfLocalDay(nowMs);
  const yesterdayStart = todayStart - DAY_MS;
  const weekStart = todayStart - 6 * DAY_MS;

  if (ts >= todayStart) return 'today';
  if (ts >= yesterdayStart) return 'yesterday';
  if (ts >= weekStart) return 'this_week';
  return 'earlier';
}

const BUCKET_META: Array<{ bucket: TimelineBucket; label: string }> = [
  { bucket: 'today', label: 'Today' },
  { bucket: 'yesterday', label: 'Yesterday' },
  { bucket: 'this_week', label: 'This Week' },
  { bucket: 'earlier', label: 'Earlier' },
];

export function buildWorkspaceMemoryDigest(params: {
  notes: Note[];
  proposals: AiReviewProposal[];
  batches: StarknetIntegrityBatch[];
  ledger?: StrkLedgerEntry[];
  nowMs?: number;
  maxEvents?: number;
}): WorkspaceMemoryDigest {
  const { notes, proposals, batches, ledger = [], nowMs = Date.now(), maxEvents = 40 } = params;

  const sortedNotes = [...notes].sort((a, b) => b.updatedAt - a.updatedAt);
  const pendingProposals = proposals.filter((p) => p.status === 'pending');
  const pendingNoteIds = new Set(pendingProposals.map((p) => p.noteId));

  // Build "Continue Where You Left Off" hero anchor
  let resumeAnchor: ResumeMemoryAnchor | null = null;
  if (sortedNotes.length > 0) {
    const top = sortedNotes[0];
    const taskCounts = countNoteChecklistStats(top.content);
    const wordCount = top.content.trim() ? top.content.trim().split(/\s+/).length : 0;
    resumeAnchor = {
      note: top,
      snippet: top.summary?.trim() || extractCleanSnippet(top.content, 165),
      wordCount,
      openTaskCount: taskCounts.open,
      doneTaskCount: taskCounts.done,
      hasPendingProposal: pendingNoteIds.has(top.id),
      relativeTime: formatRelativeMemoryTime(top.updatedAt, nowMs),
    };
  }

  // Build unified chronological memory events
  const events: MemoryTimelineEvent[] = [];

  let openTasks = 0;
  let completedTasks = 0;
  let sealedNotes = 0;
  let uncategorizedCount = 0;

  for (const note of sortedNotes) {
    const taskStats = countNoteChecklistStats(note.content);
    openTasks += taskStats.open;
    completedTasks += taskStats.done;
    if (note.security.sealed) sealedNotes += 1;
    if (note.aiStatus === 'raw' || note.category === NoteCategory.UNCATEGORIZED) {
      uncategorizedCount += 1;
    }

    const wasEditedAfterCreate = note.updatedAt - note.createdAt > 120_000;
    const tagPreview =
      note.tags.length > 0 ? ` · ${note.tags.slice(0, 2).map((t) => `#${t}`).join(' ')}` : '';
    const sealLabel = note.security.sealed ? ' · PQ Sealed' : '';

    events.push({
      id: `mem-note-${note.id}`,
      timestamp: note.updatedAt,
      kind: wasEditedAfterCreate ? 'note_edit' : 'note_create',
      filterGroup: 'notes',
      actionLabel: wasEditedAfterCreate ? 'Edited note' : 'Captured draft',
      title: note.title || 'Untitled draft',
      subtitle: note.summary?.trim() || extractCleanSnippet(note.content, 118),
      metaText: `${note.category}${tagPreview}${sealLabel}`,
      category: note.category,
      noteId: note.id,
      targetSection: 'workspace',
    });

    if (taskStats.open > 0) {
      events.push({
        id: `mem-task-${note.id}`,
        timestamp: note.updatedAt - 1000,
        kind: 'task_open',
        filterGroup: 'tasks',
        actionLabel: `${taskStats.open} open ${taskStats.open === 1 ? 'task' : 'tasks'}`,
        title: note.title || 'Untitled draft',
        subtitle:
          taskStats.done > 0
            ? `${taskStats.done} completed · ${taskStats.open} remaining in checklist`
            : `${taskStats.open} unchecked action ${taskStats.open === 1 ? 'item' : 'items'} waiting`,
        metaText: `${note.category} · Checklist`,
        category: note.category,
        noteId: note.id,
        targetSection: 'workspace',
      });
    }

    if (note.security.sealed && note.security.sealedAt) {
      events.push({
        id: `mem-seal-${note.id}`,
        timestamp: note.security.sealedAt,
        kind: 'vault_seal',
        filterGroup: 'vault',
        actionLabel: 'Sealed with ML-KEM-768',
        title: note.title || 'Untitled draft',
        subtitle: note.security.merkleBatchId
          ? `FIPS 203 ciphertext anchored in batch ${note.security.merkleBatchId.slice(0, 12)}`
          : 'Encrypted client-side with NIST FIPS 203 ML-KEM-768 + AES-256-GCM',
        metaText: `PQ Vault · ${note.category}`,
        category: note.category,
        noteId: note.id,
        targetSection: 'vault',
      });
    }
  }

  for (const proposal of proposals) {
    if (proposal.status === 'rejected') continue;
    const isPending = proposal.status === 'pending';
    events.push({
      id: `mem-prop-${proposal.id}`,
      timestamp: proposal.createdAt,
      kind: isPending ? 'ai_pending' : 'ai_approved',
      filterGroup: 'ai',
      actionLabel: isPending ? 'AI review queued' : 'AI polish approved',
      title: proposal.proposedTitle,
      subtitle: proposal.proposedSummary || `${proposal.grammarFixes.length} grammar improvements prepared`,
      metaText: `${proposal.proposedCategory} · ${proposal.grammarFixes.length} fixes · ${proposal.strkCost.toFixed(4)} STRK`,
      category: proposal.proposedCategory,
      noteId: proposal.noteId,
      proposalId: proposal.id,
      targetSection: isPending ? 'inbox' : 'workspace',
    });
  }

  for (const batch of batches) {
    events.push({
      id: `mem-batch-${batch.batchId}`,
      timestamp: batch.anchoredAt,
      kind: 'starknet_anchor',
      filterGroup: 'vault',
      actionLabel: 'Anchored Starknet Merkle root',
      title: `${batch.leafCount} sealed ${batch.leafCount === 1 ? 'note' : 'notes'} committed`,
      subtitle: batch.sepoliaBlockNumber
        ? `Bound to Sepolia block #${batch.sepoliaBlockNumber.toLocaleString()} · Root ${batch.merkleRoot.slice(0, 14)}…`
        : `Merkle root ${batch.merkleRoot.slice(0, 16)}… signed with SLH-DSA`,
      metaText: `${batch.network} · ${batch.sponsoredByPaymaster ? 'Gasless Paymaster' : `${batch.strkFee.toFixed(4)} STRK`}`,
      targetSection: 'vault',
    });
  }

  for (const tx of ledger.slice(0, 8)) {
    if (tx.type === 'merkle_anchor') continue; // Already represented by Starknet batch event
    events.push({
      id: `mem-tx-${tx.id}`,
      timestamp: tx.timestamp,
      kind: 'strk_ledger',
      filterGroup: 'vault',
      actionLabel:
        tx.type === 'shield'
          ? 'STRK20 Shielded'
          : tx.type === 'unshield'
            ? 'STRK20 Unshielded'
            : tx.type === 'stake'
              ? 'STRK Staked'
              : tx.type === 'top_up'
                ? 'Compute Funded'
                : 'AI Compute Metered',
      title: tx.description,
      subtitle: `Tx ${tx.txRef}${tx.sponsored ? ' · Sponsored by SNIP-29 Paymaster' : ''}`,
      metaText: `${tx.amountStrk >= 0 ? '+' : ''}${tx.amountStrk.toFixed(4)} STRK`,
      targetSection: 'vault',
    });
  }

  events.sort((a, b) => b.timestamp - a.timestamp);
  const trimmedEvents = events.slice(0, maxEvents);

  // Group into Today / Yesterday / This Week / Earlier
  const bucketMap = new Map<TimelineBucket, MemoryTimelineEvent[]>();
  for (const ev of trimmedEvents) {
    const b = classifyTimelineBucket(ev.timestamp, nowMs);
    const list = bucketMap.get(b) ?? [];
    list.push(ev);
    bucketMap.set(b, list);
  }

  const groups: MemoryTimelineGroup[] = BUCKET_META.map(({ bucket, label }) => ({
    bucket,
    label,
    events: bucketMap.get(bucket) ?? [],
  })).filter((g) => g.events.length > 0);

  // Compute real 7-day Memory Pulse from all real timestamps (notes + proposals + batches)
  const dayCounts = new Map<string, number>();
  const pulseSources = [
    ...notes.map((n) => n.updatedAt),
    ...proposals.map((p) => p.createdAt),
    ...batches.map((b) => b.anchoredAt),
  ];
  for (const ts of pulseSources) {
    const key = toLocalDateKey(ts);
    dayCounts.set(key, (dayCounts.get(key) ?? 0) + 1);
  }

  const todayStart = startOfLocalDay(nowMs);
  const pulse7Days: DailyMemoryPulsePoint[] = [];
  for (let offset = 6; offset >= 0; offset -= 1) {
    const dayTs = todayStart - offset * DAY_MS;
    const d = new Date(dayTs);
    const dateKey = toLocalDateKey(dayTs);
    pulse7Days.push({
      dateKey,
      shortDay: SHORT_DAYS[d.getDay()],
      count: dayCounts.get(dateKey) ?? 0,
      isToday: offset === 0,
    });
  }

  const touchedLast24h = notes.filter((n) => nowMs - n.updatedAt <= DAY_MS).length;
  const touchedLast7d = notes.filter((n) => nowMs - n.updatedAt <= 7 * DAY_MS).length;

  // Build crisp factual memory recap sentence
  const parts: string[] = [];
  if (touchedLast24h > 0) {
    parts.push(`${touchedLast24h} ${touchedLast24h === 1 ? 'note' : 'notes'} updated in the last 24h`);
  } else if (touchedLast7d > 0) {
    parts.push(`${touchedLast7d} ${touchedLast7d === 1 ? 'note' : 'notes'} active this week`);
  } else {
    parts.push(`${notes.length} workspace ${notes.length === 1 ? 'note' : 'notes'} indexed`);
  }
  if (openTasks > 0) {
    parts.push(`${openTasks} open ${openTasks === 1 ? 'task' : 'tasks'}`);
  }
  if (pendingProposals.length > 0) {
    parts.push(`${pendingProposals.length} AI ${pendingProposals.length === 1 ? 'proposal' : 'proposals'} ready to review`);
  }
  if (sealedNotes > 0) {
    parts.push(`${sealedNotes}/${notes.length} PQ sealed`);
  }

  return {
    resumeAnchor,
    secondaryRecentNotes: sortedNotes.slice(1, 4),
    groups,
    allEvents: trimmedEvents,
    pulse7Days,
    stats: {
      touchedLast24h,
      touchedLast7d,
      totalNotes: notes.length,
      sealedNotes,
      openTasks,
      completedTasks,
      pendingProposals: pendingProposals.length,
      uncategorizedCount,
      anchoredBatches: batches.length,
    },
    recapLine: parts.join(' · '),
  };
}
