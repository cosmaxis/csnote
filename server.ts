import 'dotenv/config';
import crypto from 'node:crypto';
import express, { type ErrorRequestHandler, type RequestHandler } from 'express';
import http from 'http';
import path from 'path';
import { fileURLToPath } from 'url';
import { GoogleGenAI } from '@google/genai';
import firebaseConfig from './firebase-applet-config.json';
import {
  MAX_NOTE_CATEGORY_CHARS,
  MAX_NOTE_SUMMARY_CHARS,
  MAX_NOTE_TAG_CHARS,
  MAX_NOTE_TAGS_COUNT,
  MAX_NOTE_TITLE_CHARS,
  validateNoteLimits,
} from './core/noteLimits.ts';
import { canonicalizeSealedContent } from './core/noteSync.ts';
import { requireAuth, type AuthRequest } from './src/middleware/auth.ts';
import { isDatabaseConfigured } from './src/db/config.ts';
import { checkDatabaseHealth, closeDatabasePool } from './src/db/index.ts';
import {
  decodeNoteCursor,
  deleteNoteForUid,
  deleteOtpSharePg,
  getNoteForUid,
  getOtpSharePg,
  getStarknetBatchPg,
  listNotesForUid,
  listOtpSharesForUid,
  listStarknetBatchesForUid,
  MAX_NOTE_CONTENT_CHARS,
  MAX_OTP_SHARE_PAYLOAD_CHARS,
  NoteLimitError,
  NoteTombstonedError,
  NoteVersionConflictError,
  OtpShareConflictError,
  OtpShareLimitError,
  type PersistedStarknetBatchInput,
  saveOtpSharePg,
  saveStarknetBatchPg,
  StarknetBatchConflictError,
  upsertNoteForUid,
  upsertUserRecord,
} from './src/db/repository.ts';
import { getObjectStorageConfig } from './src/lib/objectStorage.ts';
import {
  createRateLimitMiddleware,
  createSecurityHeadersMiddleware,
  resolveFrameAncestors,
  resolveTrustProxy,
} from './src/middleware/security.ts';
import { postJsonPinnedHttps, validateCustomByopEndpoint } from './src/lib/ssrf.ts';
import {
  getSepoliaNetworkStatus,
  getSepoliaStrkBalance,
  getSepoliaTxReceipt,
  isValidStarknetHex,
} from './src/lib/starknetRpc.ts';
import {
  buildPaymasterTransaction,
  checkPaymasterAvailable,
  executePaymasterTransaction,
  getPaymasterStatus,
  getPaymasterTrackingStatus,
  resolveRegistryAddress,
  validateAnchorOnlyCalls,
  validateSignedOutsideExecutionCalls,
  parsePaymasterBuildRequest,
  parsePaymasterExecuteRequest,
  parsePaymasterNetwork,
  verifyRegistryRoot,
  PaymasterError,
  type PaymasterNetwork,
} from './src/lib/starknetPaymaster.ts';
import { isManagedAiAdmin, isManagedAiProvider } from './src/lib/aiAccess.ts';
import { RealtimeSyncHub, type RealtimeSyncHubOptions } from './src/lib/realtimeHub.ts';
import {
  FallbackRateLimiter,
  InMemoryAttemptTracker,
  InMemoryRateLimiterAdapter,
  PgAttemptTracker,
  PgFixedWindowRateLimiter,
  PgSyncBus,
  type AttemptTracker,
} from './src/lib/sharedState.ts';
import { registerProductionSite } from './src/lib/staticSite.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT || 3000);
const isProduction = process.env.NODE_ENV === 'production';

type ExternalProviderId =
  | 'cosmaxis_omniroute'
  | 'openai'
  | 'anthropic'
  | 'openrouter'
  | 'custom_byop';
type AllProviderId = 'cosmaxis_gemini' | ExternalProviderId;

// Hardcoded allowlisted external provider HTTPS endpoints
const EXTERNAL_PROVIDER_ENDPOINTS: Record<Exclude<ExternalProviderId, 'custom_byop'>, string> = {
  cosmaxis_omniroute: 'https://omniroute.cosmaxis.com/v1/chat/completions',
  openai: 'https://api.openai.com/v1/chat/completions',
  anthropic: 'https://api.anthropic.com/v1/messages',
  openrouter: 'https://openrouter.ai/api/v1/chat/completions',
};

const DEFAULT_PROVIDER_MODELS: Record<ExternalProviderId, string> = {
  cosmaxis_omniroute: 'pro',
  openai: 'gpt-4o-mini',
  anthropic: 'claude-3-5-sonnet-latest',
  openrouter: 'openai/gpt-4o-mini',
  custom_byop: 'pro',
};

function getGeminiClient(): GoogleGenAI | null {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) return null;
  return new GoogleGenAI({
    apiKey,
    httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
  });
}

function estimateStrkCost(charCount: number): { tokensUsed: number; strkCost: number } {
  const tokensUsed = Math.max(120, Math.round(charCount / 3.4));
  const strkCost = Number((tokensUsed * 0.0000092).toFixed(4));
  return { tokensUsed, strkCost };
}

function extractJsonObject(raw: string): Record<string, unknown> {
  const trimmed = raw.trim();
  try {
    return JSON.parse(trimmed);
  } catch {
    const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
    if (fenced && fenced[1]) {
      return JSON.parse(fenced[1].trim());
    }
    const start = trimmed.indexOf('{');
    const end = trimmed.lastIndexOf('}');
    if (start >= 0 && end > start) {
      return JSON.parse(trimmed.slice(start, end + 1));
    }
    throw new Error('Model response did not contain valid JSON.');
  }
}

async function callExternalByokProvider(params: {
  provider: ExternalProviderId;
  apiKey: string;
  model: string;
  customBaseUrl?: string;
  systemInstruction: string;
  userPrompt: string;
}): Promise<{ text: string; resolvedModel: string }> {
  const validatedCustom =
    params.provider === 'custom_byop'
      ? await validateCustomByopEndpoint(params.customBaseUrl || '')
      : null;
  const endpoint = validatedCustom
    ? validatedCustom.endpoint
    : EXTERNAL_PROVIDER_ENDPOINTS[params.provider as Exclude<ExternalProviderId, 'custom_byop'>];
  const safeModel =
    params.model && /^[a-zA-Z0-9._:/-]{2,80}$/.test(params.model)
      ? params.model
      : DEFAULT_PROVIDER_MODELS[params.provider];

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 30000);

  try {
    if (params.provider === 'anthropic') {
      const resp = await fetch(endpoint, {
        method: 'POST',
        redirect: 'manual',
        signal: controller.signal,
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': params.apiKey,
          'anthropic-version': '2023-06-01',
        },
        body: JSON.stringify({
          model: safeModel,
          max_tokens: 2048,
          system: `${params.systemInstruction}\nReturn strictly valid JSON only without markdown fences.`,
          messages: [{ role: 'user', content: params.userPrompt }],
        }),
      });
      if (resp.status >= 300 && resp.status < 400) {
        await resp.body?.cancel();
        throw new Error('Redirects are not allowed for external AI endpoints.');
      }
      const json = (await resp.json().catch(() => ({}))) as {
        model?: string;
        error?: { message?: string };
        content?: Array<{ type?: string; text?: string }>;
      };
      if (!resp.ok) {
        throw new Error(json.error?.message || `Anthropic API error (${resp.status})`);
      }
      const textBlock = json.content?.find((c) => c.type === 'text')?.text ?? '';
      return { text: textBlock.trim(), resolvedModel: json.model || safeModel };
    }

    // Cosmaxis OmniRoute, OpenAI, OpenRouter & Custom BYOP (OpenAI-compatible Chat Completions)
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${params.apiKey}`,
    };
    if (params.provider === 'openrouter' || params.provider === 'cosmaxis_omniroute') {
      headers['X-Title'] = 'Cosmaxis Lattis';
    }

    const requestBody: Record<string, unknown> = {
      model: safeModel,
      temperature: 0.2,
      messages: [
        {
          role: 'system',
          content: `${params.systemInstruction}\nReturn strictly valid JSON matching the required keys without markdown fences.`,
        },
        { role: 'user', content: params.userPrompt },
      ],
    };

    // Standard OpenAI & OpenRouter support json_object; keep OmniRoute flexible across routed backends
    if (params.provider === 'openai' || params.provider === 'openrouter') {
      requestBody.response_format = { type: 'json_object' };
    }

    let ok: boolean;
    let status: number;
    let json: {
      model?: string;
      error?: { message?: string };
      choices?: Array<{ message?: { content?: string } }>;
    };

    if (validatedCustom) {
      const pinnedResp = await postJsonPinnedHttps({
        url: validatedCustom.endpoint,
        resolvedAddress: validatedCustom.resolvedAddress,
        resolvedFamily: validatedCustom.resolvedFamily,
        headers,
        body: JSON.stringify(requestBody),
        signal: controller.signal,
      });
      ok = pinnedResp.ok;
      status = pinnedResp.status;
      try {
        json = JSON.parse(pinnedResp.bodyText) as typeof json;
      } catch {
        json = {};
      }
    } else {
      const resp = await fetch(endpoint, {
        method: 'POST',
        redirect: 'manual',
        signal: controller.signal,
        headers,
        body: JSON.stringify(requestBody),
      });
      if (resp.status >= 300 && resp.status < 400) {
        await resp.body?.cancel();
        throw new Error('Redirects are not allowed for external AI endpoints.');
      }
      ok = resp.ok;
      status = resp.status;
      json = (await resp.json().catch(() => ({}))) as typeof json;
    }

    if (!ok) {
      throw new Error(json.error?.message || `${params.provider} API error (${status})`);
    }
    return {
      text: (json.choices?.[0]?.message?.content ?? '').trim(),
      resolvedModel: json.model || safeModel,
    };
  } finally {
    clearTimeout(timeout);
  }
}

const ANALYZE_RESPONSE_SCHEMA = {
  type: 'object',
  properties: {
    proposedTitle: {
      type: 'string',
      description: 'A clear, concise, professional title for the note.',
    },
    proposedContent: {
      type: 'string',
      description:
        'The grammar-corrected, cleanly formatted note content preserving all facts, code, and meaning. Use crisp headings, bullet lists, or - [ ] checklists where helpful.',
    },
    proposedSummary: {
      type: 'string',
      description: 'A crisp 1-2 sentence executive summary of the note.',
    },
    proposedCategory: {
      type: 'string',
      description:
        'Best single category from: Architecture, Tasks, Ideas, Code, Meetings, Reference.',
    },
    proposedTags: {
      type: 'array',
      items: { type: 'string' },
      description: '2 to 4 concise lowercase kebab-case tags without leading #.',
    },
    grammarFixes: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          original: { type: 'string', description: 'Original snippet before fix.' },
          corrected: { type: 'string', description: 'Improved snippet after fix.' },
          reason: { type: 'string', description: 'Short explanation of the grammar or clarity improvement.' },
        },
        required: ['original', 'corrected', 'reason'],
      },
      description: 'Up to 4 concrete grammar, spelling, or clarity fixes applied.',
    },
  },
  required: [
    'proposedTitle',
    'proposedContent',
    'proposedSummary',
    'proposedCategory',
    'proposedTags',
    'grammarFixes',
  ],
};

const ASK_RESPONSE_SCHEMA = {
  type: 'object',
  properties: {
    answer: {
      type: 'string',
      description: 'Concise, direct answer grounded strictly in the provided workspace notes.',
    },
    citedNoteIds: {
      type: 'array',
      items: { type: 'string' },
      description: 'Array of note IDs directly referenced to form the answer.',
    },
  },
  required: ['answer', 'citedNoteIds'],
};

function parseProviderHeader(
  req: express.Request,
  allowServerManagedAccess = false
): {
  provider: AllProviderId;
  model: string;
  byokKey: string;
  customBaseUrl: string;
  autoFallback: boolean;
} {
  const rawProvider = String(req.header('x-ai-provider') || 'cosmaxis_omniroute').toLowerCase();
  let provider: AllProviderId =
    rawProvider === 'cosmaxis_omniroute' ||
    rawProvider === 'openai' ||
    rawProvider === 'anthropic' ||
    rawProvider === 'openrouter' ||
    rawProvider === 'custom_byop'
      ? rawProvider
      : 'cosmaxis_gemini';
  let model = String(req.header('x-ai-model') || '').trim();
  const headerKey = String(req.header('x-ai-key') || '').trim();
  const customBaseUrl = String(req.header('x-ai-base-url') || '').trim();
  let autoFallback = false;

  // Cosmaxis Managed infrastructure (OmniRoute / Managed Gemini) strictly uses server secrets
  // and is only available to verified workspace admins (never accepts client-supplied OmniRoute keys).
  const serverOmniKey = allowServerManagedAccess ? (process.env.OMNIROUTE_API_KEY?.trim() || '') : '';
  if (allowServerManagedAccess && serverOmniKey) {
    if (provider === 'cosmaxis_gemini' && !process.env.GEMINI_API_KEY?.trim()) {
      provider = 'cosmaxis_omniroute';
      model = 'pro';
      autoFallback = true;
    } else if (
      provider === 'custom_byop' &&
      !headerKey &&
      (!customBaseUrl || /^https:\/\/omniroute\.cosmaxis\.com(\/|$)/i.test(customBaseUrl))
    ) {
      provider = 'cosmaxis_omniroute';
      model = model || 'pro';
      autoFallback = true;
    }
  }

  const byokKey =
    provider === 'cosmaxis_omniroute'
      ? serverOmniKey
      : provider === 'cosmaxis_gemini'
        ? ''
        : headerKey;
  return { provider, model, byokKey, customBaseUrl, autoFallback };
}

function validateAiRequestAccess(params: {
  provider: AllProviderId;
  byokKey: string;
  customBaseUrl: string;
  managedAdmin: boolean;
}): { status: number; code: string; error: string } | null {
  const { provider, byokKey, customBaseUrl, managedAdmin } = params;
  if (isManagedAiProvider(provider)) {
    if (!managedAdmin) {
      return {
        status: 403,
        code: 'MANAGED_AI_RESTRICTED',
        error:
          'Cosmaxis Managed AI is currently reserved for authorized workspace admins. Connect your own provider (OpenAI, Anthropic, OpenRouter, or Custom BYOP) in AI Setup.',
      };
    }
    if (provider === 'cosmaxis_omniroute' && !byokKey) {
      return {
        status: 503,
        code: 'MANAGED_AI_UNAVAILABLE',
        error:
          'Cosmaxis Managed OmniRoute is not enabled on this server yet. Connect a BYOK/BYOP provider for now, or configure server-side managed credentials.',
      };
    }
    if (provider === 'cosmaxis_gemini' && !getGeminiClient()) {
      return {
        status: 503,
        code: 'MANAGED_AI_UNAVAILABLE',
        error:
          'Cosmaxis Managed Gemini is not enabled on this server yet. Connect a BYOK/BYOP provider for now, or configure server-side managed credentials.',
      };
    }
    return null;
  }

  if (provider === 'custom_byop' && !customBaseUrl) {
    return {
      status: 400,
      code: 'AI_SETUP_REQUIRED',
      error: 'Enter your Custom Provider HTTPS Base URL in AI Setup to use BYOP mode.',
    };
  }
  if (!byokKey) {
    return {
      status: 400,
      code: 'AI_SETUP_REQUIRED',
      error:
        provider === 'custom_byop'
          ? 'Connect your Custom Provider API key in AI Setup to use BYOP mode.'
          : `Connect your ${provider.toUpperCase()} API key in AI Setup to use BYOK mode.`,
    };
  }
  return null;
}

const OTP_HASH_HEX_RE = /^[a-f0-9]{64}$/i;

function timingSafeHexEqual(a: string, b: string): boolean {
  if (!OTP_HASH_HEX_RE.test(a) || !OTP_HASH_HEX_RE.test(b)) return false;
  const bufA = Buffer.from(a.toLowerCase(), 'hex');
  const bufB = Buffer.from(b.toLowerCase(), 'hex');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function toPublicShareMetadata<T extends {
  shareId: string;
  ownerUid: string;
  ownerName: string;
  titleHint: string;
  saltHex: string;
  expiresAtMs: number;
  createdAt?: Date | string;
}>(row: T) {
  return {
    shareId: row.shareId,
    ownerUid: row.ownerUid,
    ownerName: row.ownerName,
    titleHint: row.titleHint,
    saltHex: row.saltHex,
    expiresAtMs: row.expiresAtMs,
    createdAt: row.createdAt,
  };
}

function stripOtpHash<T extends { otpHash?: unknown }>(row: T): Omit<T, 'otpHash'> {
  const { otpHash: _omitted, ...safe } = row;
  return safe;
}

const SHARE_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const NEW_SHARE_ID_RE = /^[A-Za-z0-9_-]{6,64}$/;
const SHARE_SALT_HEX_RE = /^[a-f0-9]{16,128}$/i;
const SHARE_IV_BASE64_RE = /^[A-Za-z0-9+/]{12,64}={0,2}$/;
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const MAX_SHARE_TTL_MS = 30 * 86_400_000;

const STARKNET_BATCH_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const INT4_MAX = 2_147_483_647;

function optionalString(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function parseStarknetAnchorBody(
  b: Record<string, unknown>
): Omit<PersistedStarknetBatchInput, 'ownerUid'> | null {
  const leafCount = b.leafCount ?? 0;
  const strkFee = b.strkFee ?? 0;
  const anchoredAtMs = b.anchoredAt ?? Date.now();
  const blockNumber = b.sepoliaBlockNumber ?? null;
  const proofs = b.proofs ?? {};
  if (
    typeof b.batchId !== 'string' || !STARKNET_BATCH_ID_RE.test(b.batchId) ||
    typeof b.merkleRoot !== 'string' || !b.merkleRoot || b.merkleRoot.length > 132 ||
    typeof b.txHash !== 'string' || !b.txHash || b.txHash.length > 132 ||
    typeof leafCount !== 'number' || !Number.isInteger(leafCount) || leafCount < 0 ||
    typeof strkFee !== 'number' || !Number.isFinite(strkFee) || strkFee < 0 ||
    typeof anchoredAtMs !== 'number' || !Number.isSafeInteger(Math.round(anchoredAtMs)) || anchoredAtMs <= 0 ||
    (blockNumber !== null &&
      (typeof blockNumber !== 'number' || !Number.isInteger(blockNumber) ||
        blockNumber < 0 || blockNumber > INT4_MAX)) ||
    typeof proofs !== 'object' || proofs === null || Array.isArray(proofs)
  ) {
    return null;
  }

  return {
    batchId: b.batchId,
    merkleRoot: b.merkleRoot,
    leafCount,
    txHash: b.txHash,
    network: typeof b.network === 'string' ? b.network : 'Starknet Sepolia Testnet',
    algorithm:
      typeof b.algorithm === 'string'
        ? b.algorithm
        : 'ML-KEM-768 (FIPS 203) + SLH-DSA (FIPS 205) + ZK-STARK Merkle',
    anchorMode: typeof b.anchorMode === 'string' ? b.anchorMode : 'sepolia_block_bound',
    sepoliaBlockNumber: typeof blockNumber === 'number' ? blockNumber : null,
    sepoliaBlockHash: optionalString(b.sepoliaBlockHash),
    explorerUrl: optionalString(b.explorerUrl),
    pqSignatureAlg: optionalString(b.pqSignatureAlg),
    pqSignatureHex: optionalString(b.pqSignatureHex),
    pqPublicKeyHex: optionalString(b.pqPublicKeyHex),
    signerAddress: optionalString(b.signerAddress),
    strkFee,
    sponsoredByPaymaster: Boolean(b.sponsoredByPaymaster),
    proofs: proofs as Record<string, unknown>,
    anchoredAtMs,
  };
}

interface AskContextNote {
  id: string;
  title: string;
  category: string;
  tags: string[];
  summary: string;
  content: string;
}

function parseAskContextNotes(payloadNotes: unknown[]): AskContextNote[] {
  const notes: AskContextNote[] = [];
  for (const raw of payloadNotes) {
    if (notes.length >= 40) break;
    if (!raw || typeof raw !== 'object') continue;
    const n = raw as Record<string, unknown>;
    if (typeof n.id !== 'string' || !n.id) continue;
    notes.push({
      id: n.id.slice(0, 128),
      title: typeof n.title === 'string' ? n.title.slice(0, 240) : '',
      category: typeof n.category === 'string' ? n.category.slice(0, 48) : 'Uncategorized',
      tags: Array.isArray(n.tags)
        ? n.tags.filter((t): t is string => typeof t === 'string').slice(0, 12).map((t) => t.slice(0, 48))
        : [],
      summary: typeof n.summary === 'string' ? n.summary.slice(0, 600) : '',
      content: typeof n.content === 'string' ? n.content.slice(0, 900) : '',
    });
  }
  return notes;
}

const apiErrorHandler: ErrorRequestHandler = (err, _req, res, next) => {
  if (res.headersSent) {
    next(err);
    return;
  }
  const type = (err as { type?: unknown } | null)?.type;
  const status = (err as { status?: unknown } | null)?.status;
  if (type === 'entity.parse.failed') {
    res.status(400).json({ error: 'Request body is not valid JSON.' });
  } else if (type === 'entity.too.large') {
    res.status(413).json({ error: 'Request body is too large.' });
  } else if (typeof status === 'number' && status >= 400 && status < 500) {
    res.status(status).json({ error: 'Request could not be processed.' });
  } else {
    console.error('Unhandled API error:', err);
    res.status(500).json({ error: 'Internal server error.' });
  }
};

export interface CreateAppOptions {
  trustProxy?: boolean | number | string;
  authMiddleware?: RequestHandler;
  production?: boolean;
  frameAncestors?: string;
  syncHub?: RealtimeSyncHubOptions;
  generalApiMaxRequests?: number;
  aiApiMaxRequests?: number;
  aiUserMaxRequests?: number;
  starknetMaxRequests?: number;
  paymasterUserMaxRequests?: number;
  /** Test seam: environment and fetch used for paymaster proxy calls (defaults to process.env/fetch). */
  paymasterEnv?: Record<string, string | undefined>;
  paymasterFetch?: typeof fetch;
  paymasterVerifyRoot?: typeof verifyRegistryRoot;
  /** Test seam: Starknet receipt lookup used to verify an accepted paymaster transaction executed. */
  paymasterReceipt?: (
    network: PaymasterNetwork,
    txHash: string
  ) => Promise<{ execution_status?: string; finality_status?: string } | null>;
  shareLookupMaxRequests?: number;
  shareUnlockMaxRequests?: number;
  shareFailedAttemptLimit?: number;
  /**
   * Horizontal scaling: 'postgres' backs rate limits, OTP lockouts, and realtime fan-out with
   * the shared database every replica already uses. Defaults to SHARED_STATE_STORE env or
   * 'memory' (single-instance in-memory behavior).
   */
  sharedStateStore?: 'memory' | 'postgres';
  /** Test seam for the OTP unlock lockout; defaults follow sharedStateStore. */
  attemptTracker?: AttemptTracker;
  otpShareDeps?: {
    saveOtpShare?: typeof saveOtpSharePg;
    getOtpShare?: typeof getOtpSharePg;
    listOtpShares?: typeof listOtpSharesForUid;
    deleteOtpShare?: typeof deleteOtpSharePg;
  };
}

export function createApp(options: CreateAppOptions = {}) {
  const app = express();
  const trustProxy =
    options.trustProxy !== undefined
      ? options.trustProxy
      : resolveTrustProxy(process.env.TRUST_PROXY);
  app.set('trust proxy', trustProxy);
  app.disable('x-powered-by');
  app.use(
    createSecurityHeadersMiddleware({
      production: options.production ?? isProduction,
      frameAncestors: options.frameAncestors ?? resolveFrameAncestors(process.env.FRAME_ANCESTORS),
      authDomain: firebaseConfig.authDomain,
    })
  );

  const authMiddleware: RequestHandler = options.authMiddleware ?? requireAuth;
  const paymasterEnv = options.paymasterEnv ?? process.env;
  // Leave undefined for the built-in fetch so callPaymasterRpc performs DNS resolution checks.
  const paymasterFetch = options.paymasterFetch;
  const paymasterVerifyRoot = options.paymasterVerifyRoot ?? verifyRegistryRoot;
  const paymasterReceipt = options.paymasterReceipt;
  const saveOtpShare = options.otpShareDeps?.saveOtpShare ?? saveOtpSharePg;
  const getOtpShare = options.otpShareDeps?.getOtpShare ?? getOtpSharePg;
  const listOtpShares = options.otpShareDeps?.listOtpShares ?? listOtpSharesForUid;
  const deleteOtpShare = options.otpShareDeps?.deleteOtpShare ?? deleteOtpSharePg;

  const sharedStateStore =
    options.sharedStateStore ??
    (process.env.SHARED_STATE_STORE?.trim().toLowerCase() === 'postgres' ? 'postgres' : 'memory');
  const useSharedState = sharedStateStore === 'postgres' && isDatabaseConfigured();
  if (sharedStateStore === 'postgres' && !isDatabaseConfigured()) {
    console.warn(
      'SHARED_STATE_STORE=postgres requested but no database is configured; falling back to in-memory single-instance state.'
    );
  }
  const sharedLimiter = (windowMs: number, maxRequests: number, scope: string) =>
    useSharedState
      ? new FallbackRateLimiter(
          new PgFixedWindowRateLimiter({ windowMs, maxRequests, scope }),
          new InMemoryRateLimiterAdapter({ windowMs, maxRequests })
        )
      : undefined;

  const syncHub = new RealtimeSyncHub(options.syncHub);
  if (useSharedState) {
    const fanoutBus = new PgSyncBus();
    syncHub.attachFanoutBus(fanoutBus, {
      resolveNote: (uid, noteId) => getNoteForUid(uid, noteId),
      resolveBatch: (uid, batchId) => getStarknetBatchPg(uid, batchId),
    });
    // The listener connects in the background; publishes go through the pool immediately.
    void fanoutBus.connect().catch((err) => console.error('Sync fan-out listener failed to connect:', err));
  }
  const generalApiLimiter = createRateLimitMiddleware({
    windowMs: 60_000,
    maxRequests: options.generalApiMaxRequests ?? 240,
    scope: 'api',
    limiter: sharedLimiter(60_000, options.generalApiMaxRequests ?? 240, 'api'),
  });
  const aiApiLimiter = createRateLimitMiddleware({
    windowMs: 60_000,
    maxRequests: options.aiApiMaxRequests ?? 40,
    scope: 'ai',
    limiter: sharedLimiter(60_000, options.aiApiMaxRequests ?? 40, 'ai'),
  });
  // Server-side AI keys are shared by every account, so one account must not be able to spend
  // them from many addresses at once.
  const aiUserLimiter = createRateLimitMiddleware({
    windowMs: 60_000,
    maxRequests: options.aiUserMaxRequests ?? 30,
    scope: 'ai-user',
    keyFn: (req) => (req as AuthRequest).user?.uid,
    limiter: sharedLimiter(60_000, options.aiUserMaxRequests ?? 30, 'ai-user'),
  });
  const starknetLimiter = createRateLimitMiddleware({
    windowMs: 60_000,
    maxRequests: options.starknetMaxRequests ?? 60,
    scope: 'starknet',
    limiter: sharedLimiter(60_000, options.starknetMaxRequests ?? 60, 'starknet'),
  });
  // The paymaster endpoint is a shared, paid resource: limit per account, not only per address.
  const paymasterUserLimiter = createRateLimitMiddleware({
    windowMs: 60_000,
    maxRequests: options.paymasterUserMaxRequests ?? 20,
    scope: 'starknet-paymaster-user',
    keyFn: (req) => (req as AuthRequest).user?.uid,
    limiter: sharedLimiter(60_000, options.paymasterUserMaxRequests ?? 20, 'starknet-paymaster-user'),
  });
  const shareLookupLimiter = createRateLimitMiddleware({
    windowMs: 60_000,
    maxRequests: options.shareLookupMaxRequests ?? 40,
    scope: 'otp-share',
    limiter: sharedLimiter(60_000, options.shareLookupMaxRequests ?? 40, 'otp-share'),
  });
  const shareUnlockLimiter = createRateLimitMiddleware({
    windowMs: 15 * 60_000,
    maxRequests: options.shareUnlockMaxRequests ?? 15,
    scope: 'otp-share-unlock',
    limiter: sharedLimiter(15 * 60_000, options.shareUnlockMaxRequests ?? 15, 'otp-share-unlock'),
  });
  const shareFailedAttempts: AttemptTracker =
    options.attemptTracker ??
    (useSharedState
      ? new PgAttemptTracker({
          windowMs: 15 * 60_000,
          maxAttempts: options.shareFailedAttemptLimit ?? 5,
        })
      : new InMemoryAttemptTracker({
          windowMs: 15 * 60_000,
          maxAttempts: options.shareFailedAttemptLimit ?? 5,
        }));

  // Liveness: answers without touching dependencies or rate limits, so neither a database
  // outage nor a traffic spike makes an orchestrator restart a working process.
  app.get('/api/health/live', (_req, res) => {
    res.json({ status: 'ok' });
  });

  // Throttle before parsing so a flood of large bodies is rejected cheaply.
  app.use('/api', generalApiLimiter);
  app.use(express.json({ limit: '2mb' }));
  app.use('/api/ai', aiApiLimiter, authMiddleware, aiUserLimiter);
  app.use('/api/starknet', starknetLimiter);
  app.use('/api/starknet/paymaster', authMiddleware);
  app.use('/api/starknet/paymaster', paymasterUserLimiter);

  app.get('/api/health', async (_req, res) => {
    const r2 = getObjectStorageConfig();
    const wsStats = syncHub.getStats();
    const dbHealth = await checkDatabaseHealth();
    if (!dbHealth.ok && dbHealth.configured && dbHealth.error) {
      console.error('Database health check failed:', dbHealth.error);
    }

    const statusCode = dbHealth.ok ? 200 : 503;
    res.status(statusCode).json({
      status: dbHealth.ok ? 'ok' : 'degraded',
      engine: 'Cosmaxis Lattis PQ Engine',
      pqStandard: 'NIST FIPS 203 (ML-KEM-768) + FIPS 205 (SLH-DSA)',
      databaseEngine: 'postgresql',
      database: {
        status: dbHealth.ok ? 'connected' : dbHealth.configured ? 'unreachable' : 'unconfigured',
        configured: dbHealth.configured,
        latencyMs: dbHealth.latencyMs,
      },
      realtimeSync: 'websocket',
      activeSyncConnections: wsStats.totalConnections,
      objectStorageConfigured: r2.configured,
      aiConfigured: Boolean(process.env.GEMINI_API_KEY?.trim()),
      omnirouteConfigured: Boolean(process.env.OMNIROUTE_API_KEY?.trim()),
      starknetNetwork: 'Starknet Sepolia Testnet',
      supportedProviders: [
        'cosmaxis_omniroute',
        'cosmaxis_gemini',
        'openai',
        'anthropic',
        'openrouter',
        'custom_byop',
      ],
    });
  });

  /* ------------------------------------------------------------------------ */
  /* Live Starknet Sepolia Testnet RPC & Persisted Integrity Batch Routes     */
  /* ------------------------------------------------------------------------ */

  app.get('/api/starknet/sepolia/status', async (req, res) => {
    const force = req.query.refresh === '1';
    const status = await getSepoliaNetworkStatus(force);
    res.json(status);
  });

  app.get('/api/starknet/sepolia/balance', async (req, res) => {
    const address = String(req.query.address || '').trim();
    if (!address || !isValidStarknetHex(address)) {
      res.status(400).json({ error: 'Valid 0x Starknet Sepolia address is required.' });
      return;
    }
    try {
      const balance = await getSepoliaStrkBalance(address);
      res.json(balance);
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : 'Failed to fetch Sepolia STRK balance.';
      res.status(502).json({ error: message });
    }
  });

  app.get('/api/starknet/sepolia/tx/:txHash', async (req, res) => {
    const txHash = String(req.params.txHash || '').trim();
    if (!txHash || !isValidStarknetHex(txHash)) {
      res.status(400).json({ error: 'Valid 0x Starknet transaction hash is required.' });
      return;
    }
    try {
      const receipt = await getSepoliaTxReceipt(txHash);
      res.json(receipt);
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : 'Failed to verify Sepolia TX.';
      res.status(502).json({ error: message });
    }
  });

  app.get('/api/starknet/sepolia/batches', authMiddleware, async (req: AuthRequest, res) => {
    try {
      const rows = await listStarknetBatchesForUid(req.user!.uid, 25);
      res.json({ batches: rows });
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : 'Failed to load Starknet batches.';
      res.status(500).json({ error: message });
    }
  });

  app.post('/api/starknet/sepolia/anchor', authMiddleware, async (req: AuthRequest, res) => {
    try {
      const uid = req.user!.uid;
      const batch =
        req.body && typeof req.body === 'object' ? parseStarknetAnchorBody(req.body) : null;
      if (!batch) {
        res.status(400).json({ error: 'Invalid Starknet Merkle batch payload.' });
        return;
      }

      const saved = await saveStarknetBatchPg({ ...batch, ownerUid: uid });

      const originDeviceId = String(req.header('x-lattis-device-id') || '').trim() || undefined;
      syncHub.broadcastToUser(uid, {
        type: 'batch:anchored',
        originDeviceId,
        payload: saved,
        serverTime: Date.now(),
      });

      res.json({ batch: saved });
    } catch (error: unknown) {
      if (error instanceof StarknetBatchConflictError) {
        res.status(409).json({ error: error.message });
        return;
      }
      const message = error instanceof Error ? error.message : 'Failed to save Starknet anchor.';
      res.status(500).json({ error: message });
    }
  });

  /* ------------------------------------------------------------------------ */
  /* SNIP-29 Paymaster proxy (gasless anchoring) & on-chain registry checks   */
  /* ------------------------------------------------------------------------ */

  const sendPaymasterError = (res: import('express').Response, error: unknown, fallback: string) => {
    if (error instanceof PaymasterError) {
      res.status(error.status).json({ error: error.message, code: error.code });
      return;
    }
    const message = error instanceof Error ? error.message : fallback;
    res.status(500).json({ error: message });
  };

  app.get('/api/starknet/paymaster/status', async (req: AuthRequest, res) => {
    const network = parsePaymasterNetwork(req.query.network);
    if (!network) {
      res.status(400).json({ error: 'Unsupported paymaster network. Use sepolia or mainnet.' });
      return;
    }
    const status = getPaymasterStatus(network, paymasterEnv);
    let available = false;
    let error: string | undefined;
    if (status.configured) {
      try {
        available = (await checkPaymasterAvailable(network, { env: paymasterEnv, fetchImpl: paymasterFetch })).available;
      } catch (err) {
        error = err instanceof Error ? err.message : 'Paymaster is unavailable.';
      }
    }
    res.json({
      ...status,
      available,
      registryAddress: resolveRegistryAddress(network, paymasterEnv),
      ...(error ? { error } : {}),
    });
  });

  app.post('/api/starknet/paymaster/is-available', async (req: AuthRequest, res) => {
    const network = parsePaymasterNetwork(req.body?.network);
    if (!network) {
      res.status(400).json({ error: 'Unsupported paymaster network. Use sepolia or mainnet.' });
      return;
    }
    try {
      const status = getPaymasterStatus(network, paymasterEnv);
      const available = status.configured
        ? (await checkPaymasterAvailable(network, { env: paymasterEnv, fetchImpl: paymasterFetch })).available
        : false;
      res.json({ ...status, available, registryAddress: resolveRegistryAddress(network, paymasterEnv) });
    } catch (error) {
      sendPaymasterError(res, error, 'Failed to check paymaster availability.');
    }
  });

  app.post('/api/starknet/paymaster/build', async (req: AuthRequest, res) => {
    try {
      const request = parsePaymasterBuildRequest(req.body);
      validateAnchorOnlyCalls(request.network, request.calls, paymasterEnv);
      const built = await buildPaymasterTransaction(request, { env: paymasterEnv, fetchImpl: paymasterFetch });
      res.json({
        type: built.type,
        typedData: built.typedData ?? null,
        parameters: built.parameters ?? null,
        fee: built.fee ?? null,
      });
    } catch (error) {
      sendPaymasterError(res, error, 'Failed to build paymaster transaction.');
    }
  });

  app.post('/api/starknet/paymaster/execute', async (req: AuthRequest, res) => {
    try {
      const request = parsePaymasterExecuteRequest(req.body);
      validateSignedOutsideExecutionCalls(request.network, request.typedData, paymasterEnv);
      const executed = await executePaymasterTransaction(request, { env: paymasterEnv, fetchImpl: paymasterFetch });
      res.json(executed);
    } catch (error) {
      sendPaymasterError(res, error, 'Failed to execute paymaster transaction.');
    }
  });

  app.post('/api/starknet/paymaster/tracking', async (req: AuthRequest, res) => {
    const network = parsePaymasterNetwork(req.body?.network);
    if (!network) {
      res.status(400).json({ error: 'Unsupported paymaster network. Use sepolia or mainnet.' });
      return;
    }
    try {
      const trackingId = String(req.body?.trackingId || '').trim();
      const result = await getPaymasterTrackingStatus(network, trackingId, {
        env: paymasterEnv,
        fetchImpl: paymasterFetch,
        ...(paymasterReceipt ? { receiptCall: (txHash: string) => paymasterReceipt(network, txHash) } : {}),
      });
      res.json(result);
    } catch (error) {
      sendPaymasterError(res, error, 'Failed to read paymaster tracking status.');
    }
  });

  app.get('/api/starknet/paymaster/verify-root', async (req: AuthRequest, res) => {
    const network = parsePaymasterNetwork(req.query.network);
    if (!network) {
      res.status(400).json({ error: 'Unsupported paymaster network. Use sepolia or mainnet.' });
      return;
    }
    const contractAddress = String(req.query.contractAddress || '').trim();
    const merkleRoot = String(req.query.merkleRoot || '').trim();
    const owner = String(req.query.owner || '').trim();
    try {
      const result = await paymasterVerifyRoot({
        network,
        contractAddress,
        merkleRoot,
        owner,
        env: paymasterEnv,
      });
      res.json(result);
    } catch (error) {
      sendPaymasterError(res, error, 'Failed to verify the anchored root on-chain.');
    }
  });

  /* ------------------------------------------------------------------------ */
  /* Authenticated Cloud SQL PostgreSQL + R2/S3 Blob-Tiered Data Routes       */
  /* ------------------------------------------------------------------------ */

  app.post('/api/account/profile', authMiddleware, async (req: AuthRequest, res) => {
    try {
      const uid = req.user!.uid;
      const email = req.user!.email ?? '';
      const displayName =
        typeof req.body?.displayName === 'string'
          ? req.body.displayName
          : req.user!.name || email.split('@')[0];
      const photoUrl =
        typeof req.body?.photoURL === 'string' ? req.body.photoURL : req.user!.picture || null;
      const pqPublicKeyFingerprint =
        typeof req.body?.pqPublicKeyFingerprint === 'string'
          ? req.body.pqPublicKeyFingerprint
          : 'pending-pq-key';

      const userRow = await upsertUserRecord({
        uid,
        email,
        displayName,
        photoUrl,
        pqPublicKeyFingerprint,
      });

      res.json({
        uid: userRow.uid,
        email: userRow.email,
        displayName: userRow.displayName,
        shardBucket: userRow.shardBucket,
      });
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : 'Failed to sync user profile.';
      res.status(500).json({ error: message });
    }
  });

  app.get('/api/notes', authMiddleware, async (req: AuthRequest, res) => {
    try {
      const uid = req.user!.uid;
      const email = req.user!.email ?? '';
      const rawCursor = typeof req.query.cursor === 'string' ? req.query.cursor : '';
      const cursor = rawCursor ? decodeNoteCursor(rawCursor) : null;
      const limit = req.query.limit === undefined ? 100 : Number(req.query.limit);
      if ((rawCursor && !cursor) || !Number.isInteger(limit) || limit < 1 || limit > 200) {
        res.status(400).json({ error: 'Invalid notes page request.' });
        return;
      }
      if (!cursor) await upsertUserRecord({ uid, email });
      res.json(await listNotesForUid(uid, { limit, cursor }));
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : 'Failed to load synced notes.';
      res.status(500).json({ error: message });
    }
  });

  app.put('/api/notes/:id', authMiddleware, async (req: AuthRequest, res) => {
    try {
      const uid = req.user!.uid;
      const email = req.user!.email ?? '';
      const noteId = String(req.params.id || '').trim();
      if (!noteId) {
        res.status(400).json({ error: 'Note ID is required.' });
        return;
      }

      const body = req.body ?? {};
      const sealed = Boolean(body.sealed);
      const deletedAt = typeof body.deletedAt === 'number' ? new Date(body.deletedAt) : undefined;
      if (body.deletedAt != null && (!deletedAt || !Number.isFinite(deletedAt.getTime()))) {
        res.status(400).json({ error: 'deletedAt must be a valid Unix timestamp in milliseconds or null.' });
        return;
      }
      const content = sealed
        ? canonicalizeSealedContent(body.content)
        : typeof body.content === 'string' ? body.content : '';
      if (content === null) {
        res.status(400).json({ error: 'Sealed notes require a valid PQ ciphertext envelope.' });
        return;
      }
      const title = !sealed && typeof body.title === 'string' ? body.title : '';
      const summary = !sealed && typeof body.summary === 'string' ? body.summary : '';
      const category = !sealed && typeof body.category === 'string' ? body.category : 'Uncategorized';
      const tags = !sealed && Array.isArray(body.tags) ? body.tags.map(String) : [];

      const limitError = validateNoteLimits({
        title,
        content,
        summary,
        category,
        tags,
        sealed,
      });
      if (limitError) {
        res.status(413).json({ error: limitError });
        return;
      }

      let expectedVersion: number | null | undefined = undefined;
      if (body.expectedVersion !== undefined) {
        if (
          body.expectedVersion === null ||
          (typeof body.expectedVersion === 'number' &&
            Number.isInteger(body.expectedVersion) &&
            body.expectedVersion >= 0)
        ) {
          expectedVersion = body.expectedVersion;
        } else {
          res.status(400).json({ error: 'expectedVersion must be a non-negative integer or null.' });
          return;
        }
      }

      const saved = await upsertNoteForUid(uid, email, {
        id: noteId,
        title,
        content,
        summary,
        category,
        tags,
        pinned: Boolean(body.pinned),
        aiStatus: typeof body.aiStatus === 'string' ? body.aiStatus : 'organized',
        sortRank: typeof body.sortRank === 'number' ? body.sortRank : null,
        sealed,
        contentDigest: !sealed && typeof body.contentDigest === 'string' ? body.contentDigest : null,
        deletedAt: body.deletedAt === null ? null : deletedAt,
        expectedVersion,
      });

      const originDeviceId = String(req.header('x-lattis-device-id') || '').trim() || undefined;
      syncHub.broadcastToUser(uid, {
        type: 'note:upserted',
        originDeviceId,
        payload: saved,
        serverTime: Date.now(),
      });

      res.json({ note: saved });
    } catch (error: unknown) {
      if (error instanceof NoteLimitError) {
        res.status(413).json({ error: error.message });
        return;
      }
      if (error instanceof NoteTombstonedError) {
        res.status(410).json({
          error: error.message,
          code: 'NOTE_DELETED',
          deletedAt: error.deletedAt.toISOString(),
        });
        return;
      }
      if (error instanceof NoteVersionConflictError) {
        res.status(409).json({
          error: error.message,
          code: 'VERSION_CONFLICT',
          note: error.currentNote,
        });
        return;
      }
      const message = error instanceof Error ? error.message : 'Failed to save note.';
      res.status(500).json({ error: message });
    }
  });

  app.delete('/api/notes/:id', authMiddleware, async (req: AuthRequest, res) => {
    try {
      const uid = req.user!.uid;
      const noteId = String(req.params.id || '').trim();
      if (!noteId) {
        res.status(400).json({ error: 'Note ID is required.' });
        return;
      }
      await deleteNoteForUid(uid, noteId);
      const originDeviceId = String(req.header('x-lattis-device-id') || '').trim() || undefined;
      syncHub.broadcastToUser(uid, {
        type: 'note:deleted',
        originDeviceId,
        payload: { id: noteId },
        serverTime: Date.now(),
      });
      res.json({ deleted: true });
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : 'Failed to delete note.';
      res.status(500).json({ error: message });
    }
  });

  app.post('/api/shares', authMiddleware, async (req: AuthRequest, res) => {
    try {
      const uid = req.user!.uid;
      const b = req.body ?? {};
      const now = Date.now();
      if (
        typeof b.shareId !== 'string' ||
        !NEW_SHARE_ID_RE.test(b.shareId) ||
        typeof b.otpHash !== 'string' ||
        !OTP_HASH_HEX_RE.test(b.otpHash) ||
        typeof b.saltHex !== 'string' ||
        !SHARE_SALT_HEX_RE.test(b.saltHex) ||
        typeof b.ivBase64 !== 'string' ||
        !SHARE_IV_BASE64_RE.test(b.ivBase64) ||
        typeof b.encryptedPayload !== 'string' ||
        !BASE64_RE.test(b.encryptedPayload) ||
        typeof b.expiresAtMs !== 'number' ||
        !Number.isFinite(b.expiresAtMs) ||
        b.expiresAtMs <= now ||
        b.expiresAtMs > now + MAX_SHARE_TTL_MS
      ) {
        res.status(400).json({ error: 'Invalid encrypted share payload.' });
        return;
      }
      // Truncating ciphertext would store a share that can never be decrypted.
      if (b.encryptedPayload.length > MAX_OTP_SHARE_PAYLOAD_CHARS) {
        res.status(413).json({ error: 'This note is too large to share with an OTP link.' });
        return;
      }

      const saved = await saveOtpShare({
        shareId: b.shareId,
        ownerUid: uid,
        ownerName: typeof b.ownerName === 'string' ? b.ownerName : 'Cosmaxis User',
        titleHint: typeof b.titleHint === 'string' ? b.titleHint : 'Encrypted Note',
        otpHash: b.otpHash.toLowerCase(),
        saltHex: b.saltHex,
        ivBase64: b.ivBase64,
        encryptedPayload: b.encryptedPayload,
        expiresAtMs: b.expiresAtMs,
      });

      res.json({ share: stripOtpHash(saved) });
    } catch (error: unknown) {
      if (error instanceof OtpShareConflictError) {
        res.status(403).json({ error: error.message });
        return;
      }
      if (error instanceof OtpShareLimitError) {
        res.status(409).json({ error: error.message });
        return;
      }
      const message = error instanceof Error ? error.message : 'Failed to create encrypted share.';
      res.status(500).json({ error: message });
    }
  });

  app.get('/api/shares', authMiddleware, async (req: AuthRequest, res) => {
    try {
      const rows = await listOtpShares(req.user!.uid);
      res.json({ shares: rows.map((row) => stripOtpHash(row)) });
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : 'Failed to list shares.';
      res.status(500).json({ error: message });
    }
  });

  // Public metadata lookup for OTP unlock links (?share=<shareId>); never exposes otpHash or ciphertext
  app.get('/api/shares/:shareId', shareLookupLimiter, async (req, res) => {
    try {
      const shareId = String(req.params.shareId || '').trim();
      if (!SHARE_ID_RE.test(shareId)) {
        res.status(400).json({ error: 'Invalid share ID.' });
        return;
      }
      const row = await getOtpShare(shareId);
      if (!row) {
        res.status(404).json({ error: 'Share not found or revoked.' });
        return;
      }
      if (Date.now() > row.expiresAtMs) {
        res.status(410).json({ error: 'This OTP share link has expired.' });
        return;
      }
      res.json({ share: toPublicShareMetadata(row) });
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : 'Failed to fetch encrypted share.';
      res.status(500).json({ error: message });
    }
  });

  // Server-verified OTP unlock: releases ciphertext only after verifying PBKDF2 otpHash with lockout
  app.post('/api/shares/:shareId/unlock', shareUnlockLimiter, async (req, res) => {
    try {
      const shareId = String(req.params.shareId || '').trim();
      if (!SHARE_ID_RE.test(shareId)) {
        res.status(400).json({ error: 'Invalid share ID.' });
        return;
      }
      const candidateHash = typeof req.body?.otpHash === 'string' ? req.body.otpHash.trim() : '';
      if (!OTP_HASH_HEX_RE.test(candidateHash)) {
        res.status(400).json({ error: 'Invalid OTP verification payload.' });
        return;
      }

      const row = await getOtpShare(shareId);
      if (!row) {
        res.status(404).json({ error: 'Share not found or revoked.' });
        return;
      }
      if (Date.now() > row.expiresAtMs) {
        res.status(410).json({ error: 'This OTP share link has expired.' });
        return;
      }

      const attemptBudget = await shareFailedAttempts.peek(row.shareId);
      if (!attemptBudget.allowed) {
        res.setHeader('Retry-After', String(attemptBudget.retryAfterSec));
        res.status(429).json({
          error: `Too many invalid OTP attempts for this share. Retry in ${attemptBudget.retryAfterSec}s.`,
        });
        return;
      }

      if (!timingSafeHexEqual(candidateHash, row.otpHash)) {
        await shareFailedAttempts.record(row.shareId);
        res.status(401).json({ error: 'Invalid 6-digit OTP code. Please verify with the sender.' });
        return;
      }

      await shareFailedAttempts.reset(row.shareId);
      res.json({ share: stripOtpHash(row) });
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : 'Failed to unlock encrypted share.';
      res.status(500).json({ error: message });
    }
  });

  app.delete('/api/shares/:shareId', authMiddleware, async (req: AuthRequest, res) => {
    try {
      const shareId = String(req.params.shareId || '').trim();
      if (!SHARE_ID_RE.test(shareId)) {
        res.status(400).json({ error: 'Invalid share ID.' });
        return;
      }
      await deleteOtpShare(req.user!.uid, shareId);
      res.json({ deleted: true });
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : 'Failed to revoke share.';
      res.status(500).json({ error: message });
    }
  });

  /* ------------------------------------------------------------------------ */
  /* AI Intelligence & Live Provider Connectivity Routes                      */
  /* ------------------------------------------------------------------------ */

  app.get('/api/ai/capabilities', (req: AuthRequest, res) => {
    const managedAccess = isManagedAiAdmin(req.user);
    const managedOmnirouteReady = managedAccess && Boolean(process.env.OMNIROUTE_API_KEY?.trim());
    const managedGeminiReady = managedAccess && Boolean(process.env.GEMINI_API_KEY?.trim());
    res.json({
      managedAccess,
      managedOmnirouteReady,
      managedGeminiReady,
      managedReady: managedOmnirouteReady || managedGeminiReady,
      supportedByokProviders: ['openai', 'anthropic', 'openrouter', 'custom_byop'],
    });
  });

  app.post('/api/ai/test', async (req: AuthRequest, res) => {
    const startedAt = Date.now();
    const managedAdmin = isManagedAiAdmin(req.user);
    const { provider, model, byokKey, customBaseUrl } = parseProviderHeader(req, managedAdmin);
    const accessError = validateAiRequestAccess({ provider, byokKey, customBaseUrl, managedAdmin });
    if (accessError) {
      res.status(accessError.status).json({ code: accessError.code, error: accessError.error });
      return;
    }

    try {
      if (provider === 'cosmaxis_gemini') {
        const ai = getGeminiClient()!;
        const interaction = await ai.interactions.create({
          model: 'gemini-4-hydrogen',
          input: 'Reply with JSON {"status":"ok","message":"Ready"}',
          generation_config: { thinking_level: 'low' },
          store: false,
        });
        res.json({
          ok: true,
          provider,
          resolvedModel: 'gemini-4-hydrogen',
          latencyMs: Date.now() - startedAt,
          preview: (interaction.output_text || 'Ready').slice(0, 120),
        });
        return;
      }

      const result = await callExternalByokProvider({
        provider,
        apiKey: byokKey,
        model,
        customBaseUrl,
        systemInstruction: 'Return strictly valid JSON with keys status and message.',
        userPrompt: 'Ping test from Cosmaxis Lattis. Confirm readiness concisely.',
      });

      res.json({
        ok: true,
        provider,
        resolvedModel: result.resolvedModel,
        latencyMs: Date.now() - startedAt,
        preview: result.text.slice(0, 140),
      });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Connection test failed.';
      console.error(`[/api/ai/test] provider=${provider} error:`, message);
      res.status(502).json({ error: message });
    }
  });

  // POST /api/ai/analyze — Grammar correction, beautification, auto-organization, summary, and custom refinement
  app.post('/api/ai/analyze', async (req: AuthRequest, res) => {
    const { title = '', content = '', instruction = '' } = req.body ?? {};
    const trimmedContent = typeof content === 'string' ? content.trim().slice(0, 40000) : '';
    const trimmedTitle = typeof title === 'string' ? title.trim().slice(0, 240) : '';
    const trimmedInstruction =
      typeof instruction === 'string' ? instruction.trim().slice(0, 600) : '';

    if (!trimmedContent && !trimmedTitle) {
      res.status(400).json({ error: 'Provide note content or a title to analyze.' });
      return;
    }

    const managedAdmin = isManagedAiAdmin(req.user);
    const { provider, model, byokKey, customBaseUrl } = parseProviderHeader(req, managedAdmin);
    const accessError = validateAiRequestAccess({ provider, byokKey, customBaseUrl, managedAdmin });
    if (accessError) {
      res.status(accessError.status).json({ code: accessError.code, error: accessError.error });
      return;
    }

    const systemInstruction =
      'You are the Cosmaxis Lattis editorial intelligence engine. Your job is to take raw, unstructured human notes and prepare a reviewable proposal: fix grammar and spelling, beautify structure cleanly (use headings, bullet points, or "- [ ]" checklists where appropriate, preserve code snippets accurately), choose the single best category (Architecture, Tasks, Ideas, Code, Meetings, or Reference), suggest 2-4 lowercase kebab-case tags, and write a sharp 1-2 sentence executive summary. Never invent facts not present in the note. If the user provides a custom refinement instruction, follow it faithfully while preserving factual accuracy.';

    const promptInput = `Analyze and organize this user note for the Cosmaxis Lattis AI Review Inbox.
${trimmedInstruction ? `\nCustom User Refinement Instruction:\n${trimmedInstruction}\n` : ''}
Original Title: ${trimmedTitle || '(none)'}
Original Content:
${trimmedContent}

Return JSON with keys: proposedTitle, proposedContent, proposedSummary, proposedCategory, proposedTags (array), grammarFixes (array of {original, corrected, reason}).`;

    try {
      let rawText = '';

      if (provider !== 'cosmaxis_gemini') {
        const out = await callExternalByokProvider({
          provider,
          apiKey: byokKey,
          model,
          customBaseUrl,
          systemInstruction,
          userPrompt: promptInput,
        });
        rawText = out.text;
      } else {
        const ai = getGeminiClient()!;
        const interaction = await ai.interactions.create({
          model: 'gemini-4-hydrogen',
          input: promptInput,
          system_instruction: systemInstruction,
          generation_config: {
            thinking_level: 'low',
          },
          response_format: {
            type: 'text',
            mime_type: 'application/json',
            schema: ANALYZE_RESPONSE_SCHEMA,
          },
          store: false,
        });

        rawText = interaction.output_text?.trim() || '';
      }

      if (!rawText) {
        res.status(502).json({ error: 'AI returned an empty analysis payload.' });
        return;
      }

      const parsed = extractJsonObject(rawText);
      const proposedTitle =
        typeof parsed.proposedTitle === 'string'
          ? parsed.proposedTitle.slice(0, MAX_NOTE_TITLE_CHARS)
          : parsed.proposedTitle;
      const proposedContent = typeof parsed.proposedContent === 'string' ? parsed.proposedContent : '';
      const proposedSummary =
        typeof parsed.proposedSummary === 'string'
          ? parsed.proposedSummary.slice(0, MAX_NOTE_SUMMARY_CHARS)
          : '';
      const proposedCategory =
        typeof parsed.proposedCategory === 'string'
          ? parsed.proposedCategory.slice(0, MAX_NOTE_CATEGORY_CHARS)
          : parsed.proposedCategory;
      const proposedTags = Array.isArray(parsed.proposedTags)
        ? parsed.proposedTags
            .map((t) => String(t).slice(0, MAX_NOTE_TAG_CHARS))
            .slice(0, MAX_NOTE_TAGS_COUNT)
        : parsed.proposedTags;
      const metering = estimateStrkCost(
        promptInput.length + proposedContent.length + proposedSummary.length
      );

      res.json({
        ...parsed,
        ...(proposedTitle !== undefined ? { proposedTitle } : {}),
        proposedSummary,
        ...(proposedCategory !== undefined ? { proposedCategory } : {}),
        ...(proposedTags !== undefined ? { proposedTags } : {}),
        ...metering,
        providerUsed: provider,
      });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Failed to analyze note.';
      console.error(`[/api/ai/analyze] provider=${provider} error:`, message);
      res.status(502).json({
        error: `AI analysis failed: ${message}`,
      });
    }
  });

  // POST /api/ai/ask — Grounded Q&A across workspace notes
  app.post('/api/ai/ask', async (req: AuthRequest, res) => {
    const { query, notes: payloadNotes } = req.body ?? {};
    if (typeof query !== 'string' || !query.trim()) {
      res.status(400).json({ error: 'Provide a non-empty question.' });
      return;
    }
    if (!Array.isArray(payloadNotes)) {
      res.status(400).json({ error: 'Workspace notes payload is required.' });
      return;
    }

    const managedAdmin = isManagedAiAdmin(req.user);
    const { provider, model, byokKey, customBaseUrl } = parseProviderHeader(req, managedAdmin);
    const accessError = validateAiRequestAccess({ provider, byokKey, customBaseUrl, managedAdmin });
    if (accessError) {
      res.status(accessError.status).json({ code: accessError.code, error: accessError.error });
      return;
    }

    const contextBlock = parseAskContextNotes(payloadNotes)
      .map((n) => {
        const tags = n.tags.length > 0 ? ` #${n.tags.join(' #')}` : '';
        return `[ID: ${n.id}] (${n.category}${tags})\nTitle: ${n.title}\nSummary: ${n.summary}\nContent: ${n.content}`;
      })
      .join('\n\n---\n\n');

    const systemInstruction =
      'You are the Cosmaxis Lattis Knowledge Assistant. Answer the user question concisely and accurately using ONLY the provided workspace notes. Cite the exact note IDs you used in citedNoteIds. If the workspace notes do not contain the answer, state that clearly and return an empty citedNoteIds array.';

    const promptInput = `Question: ${query.trim().slice(0, 1000)}\n\nWorkspace Notes:\n${contextBlock}\n\nReturn JSON with keys: answer (string), citedNoteIds (array of string IDs).`;

    try {
      let rawText = '';

      if (provider !== 'cosmaxis_gemini') {
        const out = await callExternalByokProvider({
          provider,
          apiKey: byokKey,
          model,
          customBaseUrl,
          systemInstruction,
          userPrompt: promptInput,
        });
        rawText = out.text;
      } else {
        const ai = getGeminiClient()!;
        const interaction = await ai.interactions.create({
          model: 'gemini-4-hydrogen',
          input: promptInput,
          system_instruction: systemInstruction,
          generation_config: {
            thinking_level: 'low',
          },
          response_format: {
            type: 'text',
            mime_type: 'application/json',
            schema: ASK_RESPONSE_SCHEMA,
          },
          store: false,
        });

        rawText = interaction.output_text?.trim() || '';
      }

      if (!rawText) {
        res.status(502).json({ error: 'AI returned an empty answer.' });
        return;
      }

      const parsed = extractJsonObject(rawText);
      const answer = typeof parsed.answer === 'string' ? parsed.answer : 'No response generated.';
      const metering = estimateStrkCost(promptInput.length + answer.length);

      res.json({
        answer,
        citedNoteIds: Array.isArray(parsed.citedNoteIds) ? parsed.citedNoteIds : [],
        ...metering,
      });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Failed to query AI provider.';
      console.error(`[/api/ai/ask] provider=${provider} error:`, message);
      res.status(502).json({ error: `AI query failed: ${message}` });
    }
  });

  app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'API route not found.' });
  });
  app.use('/api', apiErrorHandler);

  return { app, syncHub };
}

async function startServer() {
  const { app, syncHub } = createApp();
  const httpServer = http.createServer(app);
  // Attach real-time WebSocket sync hub strictly on /ws/sync (leaves Vite HMR upgrades intact)
  syncHub.attachToHttpServer(httpServer, { exclusive: isProduction });

  if (!isProduction) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        allowedHosts: true,
        hmr: {
          server: httpServer,
        },
      },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    registerProductionSite(
      app,
      path.resolve(process.env.STATIC_DIR?.trim() || path.join(__dirname, 'dist'))
    );
    if (!isDatabaseConfigured()) {
      console.warn(
        'No database is configured (DATABASE_URL or SQL_HOST + SQL_DB_NAME): cloud sync, shares, and /api/health readiness will fail.'
      );
    }
  }

  httpServer.listen(PORT, '0.0.0.0', () => {
    const address = httpServer.address();
    const port = typeof address === 'object' && address ? address.port : PORT;
    console.log(`Cosmaxis Lattis server listening on http://0.0.0.0:${port}`);
  });

  let shuttingDown = false;
  const gracefulShutdown = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`Received ${signal}, shutting down Cosmaxis Lattis server cleanly...`);
    syncHub.closeAll();
    httpServer.close(() => {
      void closeDatabasePool()
        .catch((err) => console.error('Failed to close the database pool:', err))
        .finally(() => process.exit(0));
    });
    setTimeout(() => process.exit(1), 5000).unref();
  };

  process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
  process.on('SIGINT', () => gracefulShutdown('SIGINT'));
}

const isMainModule =
  typeof process.argv[1] === 'string' && path.resolve(process.argv[1]) === __filename;

if (isMainModule) {
  startServer().catch((err) => {
    console.error('Fatal server startup error:', err);
    process.exit(1);
  });
}
