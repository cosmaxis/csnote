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
  locked?: boolean;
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
  deletedAt?: number;
  sortRank?: number;
  syncVersion?: number;
  syncAccountUid?: string;
  syncContentIncomplete?: boolean;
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
  lastInstruction?: string;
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
  /** Real NIST FIPS 203 ML-KEM-768 public key (1,184 bytes, base64) */
  kemPublicKeyBase64?: string;
  /** Real NIST FIPS 203 ML-KEM-768 secret key (2,400 bytes, base64, stays strictly local) */
  kemSecretKeyBase64?: string;
  /** Real NIST FIPS 205 SLH-DSA-SHAKE-128f public key (32 bytes, hex) */
  slhPublicKeyHex?: string;
  /** Real NIST FIPS 205 SLH-DSA-SHAKE-128f secret key (64 bytes, hex, stays strictly local) */
  slhSecretKeyHex?: string;
  signingAlgorithm?: string;
  fips203Verified?: boolean;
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
  sepoliaBlockNumber?: number;
  sepoliaBlockHash?: string;
  /** sepolia_wallet_tx = wallet or paymaster tx on Sepolia; sepolia_paymaster_tx = SNIP-29 paymaster tx; sepolia_block_bound = local SLH-DSA preview. */
  anchorMode?: 'sepolia_wallet_tx' | 'sepolia_paymaster_tx' | 'sepolia_block_bound';
  /** SNIP-29 paymaster tracking id while a sponsored anchor is waiting for confirmation. */
  paymasterTrackingId?: string;
  /** Paymaster anchor confirmation state: pending until tracking accepts and the receipt succeeds. */
  paymasterAnchorStatus?: 'pending' | 'accepted' | 'dropped' | 'reverted';
  explorerUrl?: string;
  pqSignatureAlg?: string;
  pqSignatureHex?: string;
  pqPublicKeyHex?: string;
  signerAddress?: string;
}

export interface StrkLedgerEntry {
  id: string;
  timestamp: number;
  type: 'ai_analyze' | 'ai_ask' | 'merkle_anchor' | 'top_up' | 'stake' | 'shield' | 'unshield';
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

export type StarknetPqSignatureScheme =
  | 'ECDSA + SLH-DSA (Additive PQ)'
  | 'Falcon-512 Lattice (NIST PQ)'
  | 'Standard ECDSA (Stark Curve)';

export interface StrkWalletState {
  accountAddress: string;
  balanceStrk: number;
  stakedStrk: number;
  shieldedBalanceStrk?: number;
  shieldedViewingKey?: string;
  pqSignatureScheme?: StarknetPqSignatureScheme;
  paymasterMode: 'sponsored' | 'strk_direct';
  sessionKey: StrkSessionKey;
  ledger: StrkLedgerEntry[];
  walletConnected?: boolean;
  walletProviderName?: string;
  liveSepoliaBalanceStrk?: number | null;
}

export type WorkspaceSection = 'dashboard' | 'workspace' | 'inbox' | 'vault' | 'trash';

export type NoteFilterView = 'all' | 'pinned' | 'raw' | NoteCategory;

export type SortOrder = 'manual' | 'updated' | 'created' | 'title';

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

export type AiProviderId =
  | 'cosmaxis_gemini'
  | 'cosmaxis_omniroute'
  | 'openai'
  | 'anthropic'
  | 'openrouter'
  | 'custom_byop';

export interface AiEngineConfig {
  enabled: boolean;
  provider: AiProviderId;
  model: string;
  /** Optional HTTPS OpenAI-compatible base URL for custom BYOP endpoints (e.g. https://api.groq.com/openai/v1) */
  customBaseUrl?: string;
  /** External BYOK key (OmniRoute/OpenAI/Anthropic/OpenRouter/Custom). Held in memory/session only, never localStorage. */
  byokKey?: string;
}

export interface SharedNotePayload {
  title: string;
  content: string;
  summary: string;
  category: NoteCategory;
  tags: string[];
  sharedBy: string;
  sharedAtMs: number;
}

export interface OtpShareRecord {
  shareId: string;
  ownerId: string;
  ownerName: string;
  titleHint: string;
  otpHash: string;
  saltHex: string;
  ivBase64: string;
  encryptedPayload: string;
  expiresAtMs: number;
  createdAtMs: number;
  storageMode?: 'postgres' | 'firestore' | 'local';
}

export interface UserAccountState {
  uid: string;
  email: string;
  displayName: string;
  photoURL?: string;
  emailVerified: boolean;
  syncStatus: 'idle' | 'syncing' | 'synced' | 'error';
  lastSyncedAt?: number;
}

export interface WordSuggestion {
  word: string;
  label: string;
  kind: 'completion' | 'next' | 'tag';
}

export interface OpenChecklistItem {
  noteId: string;
  noteTitle: string;
  category: NoteCategory;
  lineIndex: number;
  text: string;
}
