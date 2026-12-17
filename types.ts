export enum NoteCategory {
  ARCHITECTURE = 'Architecture',
  TASKS = 'Tasks',
  IDEAS = 'Ideas',
  CODE = 'Code',
  MEETINGS = 'Meetings',
  REFERENCE = 'Reference',
  UNCATEGORIZED = 'Uncategorized',
}

export const ALL_CATEGORIES: NoteCategory[] = [
  NoteCategory.ARCHITECTURE,
  NoteCategory.TASKS,
  NoteCategory.IDEAS,
  NoteCategory.CODE,
  NoteCategory.MEETINGS,
  NoteCategory.REFERENCE,
  NoteCategory.UNCATEGORIZED,
];

export type AiNoteStatus = 'raw' | 'pending_review' | 'organized';

export interface NoteSecurityMeta {
  sealed: boolean;
  cipherPayload?: string;
  ivBase64?: string;
  kemCiphertext?: string;
  kemKeyId?: string;
  contentDigest?: string;
  merkleBatchId?: string;
  sealedAt?: number;
}

export interface Note {
  id: string;
  title: string;
  content: string;
  summary: string;
  category: NoteCategory;
  tags: string[];
  pinned: boolean;
  createdAt: number;
  updatedAt: number;
  aiStatus: AiNoteStatus;
  security: NoteSecurityMeta;
}

export interface GrammarFix {
  original: string;
  corrected: string;
  reason: string;
}

export interface ProposalFieldSelection {
  grammarAndFormat: boolean;
  organization: boolean;
  summary: boolean;
}

export interface NoteSnapshot {
  title: string;
  content: string;
  summary: string;
  category: NoteCategory;
  tags: string[];
  aiStatus: AiNoteStatus;
}

export interface AiReviewProposal {
  id: string;
  noteId: string;
  createdAt: number;
  status: 'pending' | 'approved' | 'rejected';
  originalSnapshot: NoteSnapshot;
  proposedTitle: string;
  proposedContent: string;
  proposedSummary: string;
  proposedCategory: NoteCategory;
  proposedTags: string[];
  grammarFixes: GrammarFix[];
  selectedFields: ProposalFieldSelection;
  strkCost: number;
  tokensUsed: number;
}

export interface UndoBatchSnapshot {
  batchId: string;
  appliedAt: number;
  label: string;
  previousNotes: Record<string, NoteSnapshot>;
  proposalIds: string[];
}

export interface PqKeyPairMeta {
  keyId: string;
  algorithm: string;
  publicKeyFingerprint: string;
  createdAt: number;
  secretSeedHex: string;
}

export interface MerkleSibling {
  hash: string;
  position: 'left' | 'right';
}

export interface StarknetMerkleProof {
  noteId: string;
  leafHash: string;
  siblings: MerkleSibling[];
}

export interface StarknetIntegrityBatch {
  batchId: string;
  merkleRoot: string;
  leafCount: number;
  anchoredAt: number;
  txHash: string;
  network: string;
  algorithm: string;
  strkFee: number;
  sponsoredByPaymaster: boolean;
  proofs: Record<string, StarknetMerkleProof>;
}

export interface StrkLedgerEntry {
  id: string;
  timestamp: number;
  type: 'ai_analyze' | 'ai_ask' | 'merkle_anchor' | 'top_up' | 'stake';
  description: string;
  amountStrk: number; // negative for spend, positive for credit
  txRef: string;
  sponsored?: boolean;
}

export interface StrkSessionKey {
  keyId: string;
  pqScheme: string;
  weeklyCapStrk: number;
  spentThisWeekStrk: number;
  expiresAt: number;
  active: boolean;
}

export interface StrkWalletState {
  accountAddress: string;
  balanceStrk: number;
  stakedStrk: number;
  paymasterMode: 'sponsored' | 'strk_direct';
  sessionKey: StrkSessionKey;
  ledger: StrkLedgerEntry[];
}

export type WorkspaceSection = 'workspace' | 'inbox' | 'vault';

export type NoteFilterView = 'all' | 'pinned' | 'raw' | NoteCategory;

export type SortOrder = 'updated' | 'created' | 'title';

export interface SearchSegment {
  text: string;
  matched: boolean;
}

export interface SearchHit {
  note: Note;
  score: number;
  matchedFields: string[];
  titleSegments: SearchSegment[];
  snippetSegments: SearchSegment[];
  fuzzyMatched: boolean;
}

export interface SearchQueryResult {
  hits: SearchHit[];
  elapsedMs: number;
  totalIndexed: number;
  parsedOperators: string[];
  queryTerms: string[];
}

export interface AiAskResponse {
  answer: string;
  citedNoteIds: string[];
  strkCost: number;
  tokensUsed: number;
}
