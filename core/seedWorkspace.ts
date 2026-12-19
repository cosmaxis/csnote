import {
  AiReviewProposal,
  Note,
  NoteCategory,
  StrkWalletState,
} from '../types';

export const WELCOME_NOTE_ID = 'note-welcome-lattis';

export function createWelcomeNotes(): Note[] {
  const now = Date.now();
  return [
    {
      id: WELCOME_NOTE_ID,
      title: 'Welcome to Cosmaxis Lattis',
      content: `## Quick Start
- Press **N** to capture a new note or paste code without triple backticks.
- Press **⌘K** (or **Ctrl+K**) for instant local search across titles, tags, and content.
- Click **Encrypt** in any note to seal it locally with **NIST ML-KEM-768 + AES-256-GCM** before cloud sync.
- Sign in with Google from the sidebar to sync notes across devices in real time.

## Tips
- [ ] Create your first note with Quick Capture
- [ ] Try \`#tags\` or drag notes onto folders in the sidebar
- [ ] Open **Import & Export** anytime to bring in Markdown/JSON notes or load a sample workspace`,
      summary: '',
      category: NoteCategory.REFERENCE,
      tags: ['welcome', 'guide'],
      pinned: true,
      createdAt: now,
      updatedAt: now,
      aiStatus: 'organized',
      security: { sealed: false },
    },
  ];
}

export function createInitialStrkWallet(): StrkWalletState {
  const now = Date.now();
  const day = 24 * 60 * 60 * 1000;
  return {
    accountAddress: '',
    balanceStrk: 0,
    stakedStrk: 0,
    shieldedBalanceStrk: 0,
    shieldedViewingKey: '',
    pqSignatureScheme: 'ECDSA + SLH-DSA (Additive PQ)',
    paymasterMode: 'strk_direct',
    walletConnected: false,
    sessionKey: {
      keyId: 'sk_preview_local',
      pqScheme: 'Starknet AA · ECDSA + SLH-DSA (Additive PQ)',
      weeklyCapStrk: 5.0,
      spentThisWeekStrk: 0,
      expiresAt: now + 7 * day,
      active: true,
    },
    ledger: [],
  };
}

export function createSeedNotes(): Note[] {
  const now = Date.now();
  const min = 60 * 1000;
  const hour = 60 * min;
  const day = 24 * hour;

  return [
    {
      id: 'note-raw-starknet-sync',
      title: 'sre sync abt starknet merkle batching',
      content: `just got off call w/ sre & crypto team we gotta make sure p95 sync latency stay under 120ms across tokyo frankfurt us-east.
also remember:
- ml-kem-768 key rotation should happen evry 30 days on client side not server
- anchor merkle roots to starknet every 50 encrypted commits so gas cost stays tiny with snip-29 paymaster
- check w/ elena on falcon signature upgrade path for pq account abstraction before friday release`,
      summary: '',
      category: NoteCategory.UNCATEGORIZED,
      tags: [],
      pinned: true,
      createdAt: now - 18 * min,
      updatedAt: now - 12 * min,
      aiStatus: 'pending_review',
      security: { sealed: false },
    },
    {
      id: 'note-raw-strk-pricing',
      title: 'strk ai compute metering rough idea',
      content: `instead of charging 20$ month subscription for notes ai what if user deposit STRK into session key vault?
each grammar fix + auto categorize costs like 0.003 STRK and user sets weekly cap e.g. 5 STRK so no annoying wallet popup every click.
if user stakes 100 STRK we sponsor all starknet merkle proof gas fees via paymaster. need validate unit economics with finance next tue.`,
      summary: '',
      category: NoteCategory.UNCATEGORIZED,
      tags: [],
      pinned: false,
      createdAt: now - 42 * min,
      updatedAt: now - 35 * min,
      aiStatus: 'pending_review',
      security: { sealed: false },
    },
    {
      id: 'note-raw-rust-uniffi',
      title: 'rust core uniffi mobile notes',
      content: `remember to keep lattis-core crate completely no_std friendly where possible and use zeroize on all aes-256-gcm and ml-kem secret buffers.
ios swiftui binds via uniffi, android kotlin binds same binary, macos win linux uses tauri v2, web compiles to wasm32. one search engine everywhere no drift.`,
      summary: '',
      category: NoteCategory.UNCATEGORIZED,
      tags: [],
      pinned: false,
      createdAt: now - 2 * hour,
      updatedAt: now - 95 * min,
      aiStatus: 'raw',
      security: { sealed: false },
    },
    {
      id: 'note-arch-gateway',
      title: 'Q4 Regional Edge Sync Gateway Architecture',
      content: `Summary of engineering review for the zero-knowledge CRDT sync layer.

Key Decisions
1. Terminate client delta streams over QUIC/WebSockets at regional edge relays to keep global p95 replication below 120ms.
2. Enforce zero-knowledge payload isolation: servers relay encrypted AES-256-GCM frames and never observe plaintext or search indexes.
3. Introduce schema contract verification in CI before deploying relay protocol upgrades.

Open Questions
- Confirm regional failover budget with SRE before Friday.
- Benchmark cold-start WASM search hydration at 50,000 indexed documents.`,
      summary:
        'Regional QUIC/WebSocket edge relays will target sub-120ms p95 encrypted CRDT replication with strict zero-knowledge server isolation.',
      category: NoteCategory.ARCHITECTURE,
      tags: ['architecture', 'sync', 'edge-gateway', 'q4'],
      pinned: true,
      createdAt: now - 5 * hour,
      updatedAt: now - 3 * hour,
      aiStatus: 'organized',
      security: { sealed: false },
    },
    {
      id: 'note-launch-tasks',
      title: 'Lattis v1.0 Pre-Release Engineering Checklist',
      content: `- [x] Audit Cosmaxis Graphite and Ion Blue contrast ratios across dark and light modes
- [x] Verify keyboard-only navigation across Command Search (⌘K) and AI Review Inbox
- [x] Benchmark BM25F + trigram fuzzy search latency under 5ms p99
- [ ] Complete third-party audit of ML-KEM-768 key encapsulation wrapper
- [ ] Publish Starknet Sepolia Cairo integrity registry contract address`,
      summary:
        'Pre-release checklist tracking UI accessibility, sub-5ms search benchmarks, ML-KEM-768 audit, and Starknet Sepolia registry deployment.',
      category: NoteCategory.TASKS,
      tags: ['release', 'checklist', 'starknet', 'security'],
      pinned: false,
      createdAt: now - 1 * day,
      updatedAt: now - 6 * hour,
      aiStatus: 'organized',
      security: { sealed: false },
    },
    {
      id: 'note-code-bm25',
      title: 'Hybrid BM25F Field Weighting Reference',
      content: `// Canonical field multipliers mirrored between Phase 1 TS and Phase 2 Rust (lattis-core)
pub const FIELD_WEIGHTS: [(&str, f32); 5] = [
    ("title", 3.0),
    ("tags", 2.5),
    ("summary", 2.0),
    ("category", 1.8),
    ("content", 1.0),
];

pub fn bm25_tf_norm(tf: f32, doc_len: f32, avg_len: f32) -> f32 {
    const K1: f32 = 1.2;
    const B: f32 = 0.75;
    (tf * (K1 + 1.0)) / (tf + K1 * (1.0 - B + B * (doc_len / avg_len.max(1.0))))
}`,
      summary:
        'Canonical BM25F field weights and term-frequency saturation formula shared between TypeScript and the Rust lattis-core crate.',
      category: NoteCategory.CODE,
      tags: ['rust', 'search-engine', 'bm25f', 'lattis-core'],
      pinned: false,
      createdAt: now - 2 * day,
      updatedAt: now - 14 * hour,
      aiStatus: 'organized',
      security: { sealed: false },
    },
    {
      id: 'note-design-cosmaxis',
      title: 'Cosmaxis Design System Alignment — Brand & Ergonomics',
      content: `Notes from visual system review with the product design team.

Core Visual Principles
- Anchor the workspace on official Cosmaxis Graphite surfaces (#0c0e12, #14171b, #1f2126) with glacial Ion Blue (#8ebff6) reserved strictly for active intent.
- Keep metadata quiet and unboxed with typographic middot separators instead of heavy badge clusters.
- Enforce tabular numerals across search timings, STRK metering balances, and cryptographic hashes to eliminate layout shift.

Mobile Ergonomics
- Maintain a 44px minimum touch target on every control and keep aggregate sticky chrome under 15% of viewport height.`,
      summary:
        'Establishes Cosmaxis Graphite/Ion Blue tokens, quiet unboxed metadata discipline, tabular numerals, and 44px mobile touch ergonomics.',
      category: NoteCategory.MEETINGS,
      tags: ['cosmaxis', 'design-system', 'mobile', 'ux'],
      pinned: false,
      createdAt: now - 3 * day,
      updatedAt: now - 1 * day,
      aiStatus: 'organized',
      security: { sealed: false },
    },
    {
      id: 'note-ref-pqc',
      title: 'Post-Quantum Cryptographic Standards Reference',
      content: `Key NIST & Starknet primitives adopted by Cosmaxis Lattis:

- NIST FIPS 203 (ML-KEM-768): Module-lattice key encapsulation protecting local Data Encryption Keys against Shor's algorithm.
- AES-256-GCM: Authenticated symmetric encryption maintaining 128-bit effective security against Grover's algorithm.
- ZK-STARK Hash Proofs (Starknet): Transparent hash-based integrity proofs with zero elliptic-curve pairing assumptions.
- SNIP-29 & Native Account Abstraction: Upgradable smart accounts enabling future Falcon/ML-DSA wallet verification and sponsored STRK compute paymasters.`,
      summary:
        'Reference summary of NIST FIPS 203 ML-KEM-768, AES-256-GCM, Starknet ZK-STARK hash proofs, and SNIP-29 Account Abstraction.',
      category: NoteCategory.REFERENCE,
      tags: ['post-quantum', 'ml-kem-768', 'starknet', 'cryptography'],
      pinned: false,
      createdAt: now - 5 * day,
      updatedAt: now - 2 * day,
      aiStatus: 'organized',
      security: { sealed: false },
    },
  ];
}

export function createSeedProposals(notes: Note[]): AiReviewProposal[] {
  const now = Date.now();
  const min = 60 * 1000;
  const note1 = notes.find((n) => n.id === 'note-raw-starknet-sync');
  const note2 = notes.find((n) => n.id === 'note-raw-strk-pricing');
  const proposals: AiReviewProposal[] = [];

  if (note1) {
    proposals.push({
      id: 'prop-seed-starknet-sync',
      noteId: note1.id,
      createdAt: now - 10 * min,
      status: 'pending',
      originalSnapshot: {
        title: note1.title,
        content: note1.content,
        summary: note1.summary,
        category: note1.category,
        tags: [...note1.tags],
        aiStatus: 'raw',
      },
      proposedTitle: 'SRE & Cryptography Sync — Starknet Merkle Batching & PQ Rotation',
      proposedContent: `Follow-up decisions from the SRE and cryptography engineering sync.

Performance & Security Targets
- Maintain p95 cross-region sync latency under 120ms across Tokyo, Frankfurt, and US-East.
- Rotate client-side ML-KEM-768 keys every 30 days—never store or rotate private key material on servers.
- Batch and anchor encrypted Merkle roots to Starknet every 50 commits using a SNIP-29 Paymaster to minimize fees.

Action Items
- [ ] Confirm the Falcon signature upgrade path for post-quantum Account Abstraction with Elena before Friday's release.`,
      proposedSummary:
        'Sets a sub-120ms multi-region sync target, 30-day client ML-KEM-768 key rotation, 50-commit Starknet Merkle batching, and a Falcon AA check with Elena.',
      proposedCategory: NoteCategory.MEETINGS,
      proposedTags: ['starknet', 'sre', 'ml-kem-768', 'merkle-batching'],
      grammarFixes: [
        {
          original: 'w/ sre & crypto team we gotta make sure p95 sync latency stay under 120ms',
          corrected: 'from the SRE and cryptography engineering sync — maintain p95 cross-region sync latency under 120ms',
          reason: 'Clarified phrasing, capitalized acronyms, and corrected subject-verb agreement.',
        },
        {
          original: 'evry 30 days',
          corrected: 'every 30 days',
          reason: 'Fixed spelling typo.',
        },
        {
          original: 'check w/ elena on falcon signature upgrade path',
          corrected: 'Convert into an actionable checklist item with clear deadline.',
          reason: 'Structured follow-up into an interactive task item.',
        },
      ],
      selectedFields: {
        grammarAndFormat: true,
        organization: true,
        summary: true,
      },
      strkCost: 0.0038,
      tokensUsed: 412,
    });
  }

  if (note2) {
    proposals.push({
      id: 'prop-seed-strk-pricing',
      noteId: note2.id,
      createdAt: now - 30 * min,
      status: 'pending',
      originalSnapshot: {
        title: note2.title,
        content: note2.content,
        summary: note2.summary,
        category: note2.category,
        tags: [...note2.tags],
        aiStatus: 'raw',
      },
      proposedTitle: 'STRK Pay-As-You-Think AI Compute Metering Model',
      proposedContent: `Concept for replacing fixed monthly AI subscriptions with transparent, usage-based STRK micro-billing.

Core Mechanics
- Users deposit STRK into a scoped Session Key vault with a configurable weekly spending cap (e.g., 5 STRK/week) to eliminate repetitive wallet prompts.
- Individual AI grammar, formatting, and categorization runs settle automatically at ~0.003 STRK per note.
- Staking 100+ STRK unlocks SNIP-29 Paymaster sponsorship covering all Starknet Merkle integrity anchoring fees.

Next Steps
- [ ] Validate per-token STRK unit economics with Finance next Tuesday.`,
      proposedSummary:
        'Proposes replacing $20/mo subscriptions with Session Key STRK micro-billing (~0.003 STRK/note) and paymaster-sponsored Merkle anchoring for 100+ STRK stakers.',
      proposedCategory: NoteCategory.IDEAS,
      proposedTags: ['strk', 'tokenomics', 'ai-metering', 'snip-29'],
      grammarFixes: [
        {
          original: 'charging 20$ month subscription',
          corrected: 'fixed monthly AI subscriptions',
          reason: 'Corrected currency notation and tightened executive phrasing.',
        },
        {
          original: 'user deposit STRK ... user sets weekly cap',
          corrected: 'Users deposit STRK ... with a configurable weekly spending cap',
          reason: 'Fixed plural agreement and structured mechanics into scannable bullets.',
        },
        {
          original: 'need validate unit economics with finance next tue',
          corrected: 'Validate per-token STRK unit economics with Finance next Tuesday.',
          reason: 'Expanded shorthand and added missing infinitive verb.',
        },
      ],
      selectedFields: {
        grammarAndFormat: true,
        organization: true,
        summary: true,
      },
      strkCost: 0.0034,
      tokensUsed: 368,
    });
  }

  return proposals;
}

export function createSeedStrkWallet(): StrkWalletState {
  const now = Date.now();
  const min = 60 * 1000;
  const day = 24 * 60 * min;

  return {
    accountAddress: '0x04a8f19c7e2b54d0912c8e33a701d9e442f1b68c3d90e7a21c5b8f401a9c3e21',
    balanceStrk: 24.5,
    stakedStrk: 120.0,
    shieldedBalanceStrk: 15.0,
    shieldedViewingKey: 'vk_strk20_8d4f9a21c6e03b71a5590f12e8b4d7c2',
    pqSignatureScheme: 'ECDSA + SLH-DSA (Additive PQ)',
    paymasterMode: 'sponsored',
    sessionKey: {
      keyId: 'sk_pq_7f3a9c21',
      pqScheme: 'Starknet AA · ECDSA + SLH-DSA (Additive PQ)',
      weeklyCapStrk: 5.0,
      spentThisWeekStrk: 0.0072,
      expiresAt: now + 7 * day,
      active: true,
    },
    ledger: [
      {
        id: 'tx-seed-1',
        timestamp: now - 10 * min,
        type: 'ai_analyze',
        description: 'AI Review Proposal · SRE Starknet Sync (412 tok)',
        amountStrk: -0.0038,
        txRef: '0x06e4a9...c18f',
      },
      {
        id: 'tx-seed-2',
        timestamp: now - 30 * min,
        type: 'ai_analyze',
        description: 'AI Review Proposal · STRK Compute Model (368 tok)',
        amountStrk: -0.0034,
        txRef: '0x03b1d2...94a0',
      },
      {
        id: 'tx-seed-3',
        timestamp: now - 2 * day,
        type: 'top_up',
        description: 'STRK AI Compute Vault Deposit',
        amountStrk: 24.5072,
        txRef: '0x07c920...1f4e',
      },
    ],
  };
}
