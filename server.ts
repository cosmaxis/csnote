import 'dotenv/config';
import express from 'express';
import http from 'http';
import path from 'path';
import { fileURLToPath } from 'url';
import { GoogleGenAI } from '@google/genai';
import { canonicalizeSealedContent } from './core/noteSync.ts';
import { requireAuth, type AuthRequest } from './src/middleware/auth.ts';
import { checkDatabaseHealth } from './src/db/index.ts';
import {
  deleteNoteForUid,
  deleteOtpSharePg,
  getOtpSharePg,
  listNotesForUid,
  listOtpSharesForUid,
  listStarknetBatchesForUid,
  saveOtpSharePg,
  saveStarknetBatchPg,
  upsertNoteForUid,
  upsertUserRecord,
} from './src/db/repository.ts';
import { getObjectStorageConfig } from './src/lib/objectStorage.ts';
import {
  createRateLimitMiddleware,
  securityHeadersMiddleware,
} from './src/middleware/security.ts';
import {
  getSepoliaNetworkStatus,
  getSepoliaStrkBalance,
  getSepoliaTxReceipt,
  isValidStarknetHex,
} from './src/lib/starknetRpc.ts';
import { RealtimeSyncHub } from './src/lib/realtimeHub.ts';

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

function validateCustomByopEndpoint(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new Error('Enter your Custom BYOP Base URL (HTTPS) in AI Engine Settings.');
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('Custom BYOP URL must be a valid HTTPS URL.');
  }
  if (parsed.protocol !== 'https:') {
    throw new Error('Custom BYOP endpoint must use HTTPS.');
  }
  const host = parsed.hostname.toLowerCase();
  const isBlockedHost =
    host === 'localhost' ||
    host === '0.0.0.0' ||
    host === '::1' ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host.startsWith('127.') ||
    host.startsWith('10.') ||
    host.startsWith('169.254.') ||
    host.startsWith('192.168.') ||
    /^172\.(1[6-9]|2\d|3[0-1])\./.test(host) ||
    /^\[?(fc|fd|fe80)/i.test(host);
  if (isBlockedHost) {
    throw new Error('Private/local network addresses are blocked for security.');
  }
  const normalizedPath = parsed.pathname.replace(/\/+$/, '');
  if (normalizedPath.endsWith('/chat/completions')) {
    return `${parsed.origin}${normalizedPath}`;
  }
  return `${parsed.origin}${normalizedPath}/chat/completions`;
}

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
  const endpoint =
    params.provider === 'custom_byop'
      ? validateCustomByopEndpoint(params.customBaseUrl || '')
      : EXTERNAL_PROVIDER_ENDPOINTS[params.provider];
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

    // Cosmaxis OmniRoute, OpenAI & OpenRouter (OpenAI-compatible Chat Completions)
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

    const resp = await fetch(endpoint, {
      method: 'POST',
      signal: controller.signal,
      headers,
      body: JSON.stringify(requestBody),
    });

    const json = (await resp.json().catch(() => ({}))) as {
      model?: string;
      error?: { message?: string };
      choices?: Array<{ message?: { content?: string } }>;
    };
    if (!resp.ok) {
      throw new Error(json.error?.message || `${params.provider} API error (${resp.status})`);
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
  allowServerOmnirouteFallback = true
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

  // Seamless fallback:
  // 1) Managed Gemini requested when GEMINI_API_KEY is unset -> route via server OmniRoute ("pro")
  // 2) Custom BYOP with empty key + empty URL or pointing to omniroute.cosmaxis.com -> use server OmniRoute secret
  const serverOmniKey = process.env.OMNIROUTE_API_KEY?.trim() || '';
  if (allowServerOmnirouteFallback && serverOmniKey) {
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
      ? headerKey || serverOmniKey
      : headerKey;
  return { provider, model, byokKey, customBaseUrl, autoFallback };
}

async function startServer() {
  const app = express();
  app.set('trust proxy', 1);
  app.use(securityHeadersMiddleware);
  app.use(express.json({ limit: '2mb' }));

  const syncHub = new RealtimeSyncHub();
  const generalApiLimiter = createRateLimitMiddleware({
    windowMs: 60_000,
    maxRequests: 240,
    scope: 'api',
  });
  const aiApiLimiter = createRateLimitMiddleware({
    windowMs: 60_000,
    maxRequests: 40,
    scope: 'ai',
  });
  const shareLookupLimiter = createRateLimitMiddleware({
    windowMs: 60_000,
    maxRequests: 40,
    scope: 'otp-share',
  });

  app.use('/api', generalApiLimiter);
  app.use('/api/ai', aiApiLimiter);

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

  app.get('/api/starknet/sepolia/batches', requireAuth, async (req: AuthRequest, res) => {
    try {
      const rows = await listStarknetBatchesForUid(req.user!.uid, 25);
      res.json({ batches: rows });
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : 'Failed to load Starknet batches.';
      res.status(500).json({ error: message });
    }
  });

  app.post('/api/starknet/sepolia/anchor', requireAuth, async (req: AuthRequest, res) => {
    try {
      const uid = req.user!.uid;
      const b = req.body ?? {};
      if (
        typeof b.batchId !== 'string' ||
        typeof b.merkleRoot !== 'string' ||
        typeof b.txHash !== 'string'
      ) {
        res.status(400).json({ error: 'Invalid Starknet Merkle batch payload.' });
        return;
      }

      const saved = await saveStarknetBatchPg({
        batchId: b.batchId,
        ownerUid: uid,
        merkleRoot: b.merkleRoot,
        leafCount: Number(b.leafCount || 0),
        txHash: b.txHash,
        network: typeof b.network === 'string' ? b.network : 'Starknet Sepolia Testnet',
        algorithm:
          typeof b.algorithm === 'string'
            ? b.algorithm
            : 'ML-KEM-768 (FIPS 203) + SLH-DSA (FIPS 205) + ZK-STARK Merkle',
        anchorMode: typeof b.anchorMode === 'string' ? b.anchorMode : 'sepolia_block_bound',
        sepoliaBlockNumber:
          typeof b.sepoliaBlockNumber === 'number' ? b.sepoliaBlockNumber : null,
        sepoliaBlockHash: typeof b.sepoliaBlockHash === 'string' ? b.sepoliaBlockHash : null,
        explorerUrl: typeof b.explorerUrl === 'string' ? b.explorerUrl : null,
        pqSignatureAlg: typeof b.pqSignatureAlg === 'string' ? b.pqSignatureAlg : null,
        pqSignatureHex: typeof b.pqSignatureHex === 'string' ? b.pqSignatureHex : null,
        pqPublicKeyHex: typeof b.pqPublicKeyHex === 'string' ? b.pqPublicKeyHex : null,
        signerAddress: typeof b.signerAddress === 'string' ? b.signerAddress : null,
        strkFee: Number(b.strkFee || 0),
        sponsoredByPaymaster: Boolean(b.sponsoredByPaymaster),
        proofs: typeof b.proofs === 'object' && b.proofs !== null ? b.proofs : {},
        anchoredAtMs: Number(b.anchoredAt || Date.now()),
      });

      const originDeviceId = String(req.header('x-lattis-device-id') || '').trim() || undefined;
      syncHub.broadcastToUser(uid, {
        type: 'batch:anchored',
        originDeviceId,
        payload: saved,
        serverTime: Date.now(),
      });

      res.json({ batch: saved });
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : 'Failed to save Starknet anchor.';
      res.status(500).json({ error: message });
    }
  });

  /* ------------------------------------------------------------------------ */
  /* Authenticated Cloud SQL PostgreSQL + R2/S3 Blob-Tiered Data Routes       */
  /* ------------------------------------------------------------------------ */

  app.post('/api/account/profile', requireAuth, async (req: AuthRequest, res) => {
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

  app.get('/api/notes', requireAuth, async (req: AuthRequest, res) => {
    try {
      const uid = req.user!.uid;
      const email = req.user!.email ?? '';
      await upsertUserRecord({ uid, email });
      const rows = await listNotesForUid(uid, 100);
      res.json({ notes: rows });
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : 'Failed to load synced notes.';
      res.status(500).json({ error: message });
    }
  });

  app.put('/api/notes/:id', requireAuth, async (req: AuthRequest, res) => {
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
      const content = sealed
        ? canonicalizeSealedContent(body.content)
        : typeof body.content === 'string' ? body.content : '';
      if (content === null) {
        res.status(400).json({ error: 'Sealed notes require a valid PQ ciphertext envelope.' });
        return;
      }
      const saved = await upsertNoteForUid(uid, email, {
        id: noteId,
        title: !sealed && typeof body.title === 'string' ? body.title : '',
        content,
        summary: !sealed && typeof body.summary === 'string' ? body.summary : '',
        category: !sealed && typeof body.category === 'string' ? body.category : 'Uncategorized',
        tags: !sealed && Array.isArray(body.tags) ? body.tags.map(String) : [],
        pinned: Boolean(body.pinned),
        aiStatus: typeof body.aiStatus === 'string' ? body.aiStatus : 'organized',
        sortRank: typeof body.sortRank === 'number' ? body.sortRank : null,
        sealed,
        contentDigest: typeof body.contentDigest === 'string' && /^[a-f0-9]{64}$/i.test(body.contentDigest) ? body.contentDigest : null,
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
      const message = error instanceof Error ? error.message : 'Failed to save note.';
      res.status(500).json({ error: message });
    }
  });

  app.delete('/api/notes/:id', requireAuth, async (req: AuthRequest, res) => {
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

  app.post('/api/shares', requireAuth, async (req: AuthRequest, res) => {
    try {
      const uid = req.user!.uid;
      const b = req.body ?? {};
      if (
        typeof b.shareId !== 'string' ||
        typeof b.otpHash !== 'string' ||
        typeof b.saltHex !== 'string' ||
        typeof b.ivBase64 !== 'string' ||
        typeof b.encryptedPayload !== 'string' ||
        typeof b.expiresAtMs !== 'number'
      ) {
        res.status(400).json({ error: 'Invalid encrypted share payload.' });
        return;
      }

      const saved = await saveOtpSharePg({
        shareId: b.shareId,
        ownerUid: uid,
        ownerName: typeof b.ownerName === 'string' ? b.ownerName : 'Cosmaxis User',
        titleHint: typeof b.titleHint === 'string' ? b.titleHint : 'Encrypted Note',
        otpHash: b.otpHash,
        saltHex: b.saltHex,
        ivBase64: b.ivBase64,
        encryptedPayload: b.encryptedPayload,
        expiresAtMs: b.expiresAtMs,
      });

      res.json({ share: saved });
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : 'Failed to create encrypted share.';
      res.status(500).json({ error: message });
    }
  });

  app.get('/api/shares', requireAuth, async (req: AuthRequest, res) => {
    try {
      const rows = await listOtpSharesForUid(req.user!.uid);
      res.json({ shares: rows });
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : 'Failed to list shares.';
      res.status(500).json({ error: message });
    }
  });

  // Public ciphertext lookup for OTP unlock links (?share=<shareId>) with rate limiting
  app.get('/api/shares/:shareId', shareLookupLimiter, async (req, res) => {
    try {
      const shareId = String(req.params.shareId || '').trim();
      if (!shareId || shareId.length > 64) {
        res.status(400).json({ error: 'Invalid share ID.' });
        return;
      }
      const row = await getOtpSharePg(shareId);
      if (!row) {
        res.status(404).json({ error: 'Share not found or revoked.' });
        return;
      }
      res.json({ share: row });
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : 'Failed to fetch encrypted share.';
      res.status(500).json({ error: message });
    }
  });

  app.delete('/api/shares/:shareId', requireAuth, async (req: AuthRequest, res) => {
    try {
      const shareId = String(req.params.shareId || '').trim();
      await deleteOtpSharePg(req.user!.uid, shareId);
      res.json({ deleted: true });
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : 'Failed to revoke share.';
      res.status(500).json({ error: message });
    }
  });

  /* ------------------------------------------------------------------------ */
  /* AI Intelligence & Live Provider Connectivity Routes                      */
  /* ------------------------------------------------------------------------ */

  app.post('/api/ai/test', async (req, res) => {
    const startedAt = Date.now();
    const { provider, model, byokKey, customBaseUrl } = parseProviderHeader(req, true);

    try {
      if (provider === 'cosmaxis_gemini') {
        const ai = getGeminiClient();
        if (!ai) {
          res.status(503).json({
            error:
              'Cosmaxis Managed Gemini is not configured yet. Add GEMINI_API_KEY in Settings > Secrets, or switch to Cosmaxis OmniRoute / Custom BYOP.',
          });
          return;
        }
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

      if (!byokKey) {
        res.status(400).json({
          error:
            provider === 'cosmaxis_omniroute'
              ? 'Enter your OmniRoute API key above (or configure OMNIROUTE_API_KEY in server secrets).'
              : `Enter your ${provider.toUpperCase()} API key to test connectivity.`,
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
  app.post('/api/ai/analyze', async (req, res) => {
    const { title = '', content = '', instruction = '' } = req.body ?? {};
    const trimmedContent = typeof content === 'string' ? content.trim().slice(0, 40000) : '';
    const trimmedTitle = typeof title === 'string' ? title.trim().slice(0, 240) : '';
    const trimmedInstruction =
      typeof instruction === 'string' ? instruction.trim().slice(0, 600) : '';

    if (!trimmedContent && !trimmedTitle) {
      res.status(400).json({ error: 'Provide note content or a title to analyze.' });
      return;
    }

    const { provider, model, byokKey, customBaseUrl } = parseProviderHeader(req, true);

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
        if (!byokKey) {
          res.status(400).json({
            error:
              provider === 'cosmaxis_omniroute'
                ? 'Provide your Cosmaxis OmniRoute API key in AI Engine Settings (or set OMNIROUTE_API_KEY in server secrets).'
                : provider === 'custom_byop'
                  ? 'Enter your Custom Provider API key in AI Engine Settings (or select Cosmaxis OmniRoute for zero-setup server routing).'
                  : `Enter your ${provider.toUpperCase()} API key in AI Engine Settings to use BYOK mode.`,
          });
          return;
        }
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
        const ai = getGeminiClient();
        if (!ai) {
          res.status(503).json({
            error:
              'Cosmaxis Managed Gemini is not configured on the server yet. Add GEMINI_API_KEY in Settings > Secrets, or configure Cosmaxis OmniRoute / BYOK in AI Engine Settings.',
          });
          return;
        }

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
      const proposedContent = typeof parsed.proposedContent === 'string' ? parsed.proposedContent : '';
      const proposedSummary = typeof parsed.proposedSummary === 'string' ? parsed.proposedSummary : '';
      const metering = estimateStrkCost(
        promptInput.length + proposedContent.length + proposedSummary.length
      );

      res.json({
        ...parsed,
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
  app.post('/api/ai/ask', async (req, res) => {
    const { query, notes: payloadNotes } = req.body ?? {};
    if (typeof query !== 'string' || !query.trim()) {
      res.status(400).json({ error: 'Provide a non-empty question.' });
      return;
    }
    if (!Array.isArray(payloadNotes)) {
      res.status(400).json({ error: 'Workspace notes payload is required.' });
      return;
    }

    const { provider, model, byokKey, customBaseUrl } = parseProviderHeader(req, true);

    const contextBlock = payloadNotes
      .slice(0, 40)
      .map(
        (n: {
          id: string;
          title: string;
          category?: string;
          tags?: string[];
          summary?: string;
          content?: string;
        }) => {
          const tags = Array.isArray(n.tags) && n.tags.length > 0 ? ` #${n.tags.join(' #')}` : '';
          return `[ID: ${n.id}] (${n.category ?? 'Uncategorized'}${tags})\nTitle: ${n.title}\nSummary: ${n.summary ?? ''}\nContent: ${String(n.content ?? '').slice(0, 900)}`;
        }
      )
      .join('\n\n---\n\n');

    const systemInstruction =
      'You are the Cosmaxis Lattis Knowledge Assistant. Answer the user question concisely and accurately using ONLY the provided workspace notes. Cite the exact note IDs you used in citedNoteIds. If the workspace notes do not contain the answer, state that clearly and return an empty citedNoteIds array.';

    const promptInput = `Question: ${query.trim().slice(0, 1000)}\n\nWorkspace Notes:\n${contextBlock}\n\nReturn JSON with keys: answer (string), citedNoteIds (array of string IDs).`;

    try {
      let rawText = '';

      if (provider !== 'cosmaxis_gemini') {
        if (!byokKey) {
          res.status(400).json({
            error:
              provider === 'cosmaxis_omniroute'
                ? 'Provide your Cosmaxis OmniRoute API key in AI Engine Settings (or set OMNIROUTE_API_KEY in server secrets).'
                : provider === 'custom_byop'
                  ? 'Enter your Custom Provider API key in AI Engine Settings (or select Cosmaxis OmniRoute for zero-setup server routing).'
                  : `Enter your ${provider.toUpperCase()} API key in AI Engine Settings to use BYOK mode.`,
          });
          return;
        }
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
        const ai = getGeminiClient();
        if (!ai) {
          res.status(503).json({
            error:
              'Cosmaxis Managed Gemini is not configured on the server yet. Add GEMINI_API_KEY in Settings > Secrets, or configure Cosmaxis OmniRoute / BYOK in AI Engine Settings.',
          });
          return;
        }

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

  const httpServer = http.createServer(app);
  // Attach real-time WebSocket sync hub strictly on /ws/sync (leaves Vite HMR upgrades intact)
  syncHub.attachToHttpServer(httpServer);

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
    const distPath = path.resolve(__dirname, 'dist');
    app.use(express.static(distPath));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  httpServer.listen(PORT, '0.0.0.0', () => {
    console.log(`Cosmaxis Lattis server listening on http://0.0.0.0:${PORT}`);
  });

  const gracefulShutdown = (signal: string) => {
    console.log(`Received ${signal}, shutting down Cosmaxis Lattis server cleanly...`);
    syncHub.closeAll();
    httpServer.close(() => {
      process.exit(0);
    });
    setTimeout(() => process.exit(1), 5000).unref();
  };

  process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
  process.on('SIGINT', () => gracefulShutdown('SIGINT'));
}

startServer().catch((err) => {
  console.error('Fatal server startup error:', err);
  process.exit(1);
});
