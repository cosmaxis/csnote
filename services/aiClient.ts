import { AiAskResponse, AiEngineConfig, GrammarFix, Note, NoteCategory } from '../types';
import { AiCapabilities, isManagedProviderId } from '../core/aiReadiness';
import { normalizeCategory } from '../core/lattisSearch';
import { authFetch } from './firebase';

export class AiApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string
  ) {
    super(message);
    this.name = 'AiApiError';
  }
}

export interface AnalyzeNoteApiResult {
  proposedTitle: string;
  proposedContent: string;
  proposedSummary: string;
  proposedCategory: NoteCategory;
  proposedTags: string[];
  grammarFixes: GrammarFix[];
  strkCost: number;
  tokensUsed: number;
}

function buildAiHeaders(config: AiEngineConfig): Record<string, string> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'x-ai-provider': config.provider,
  };
  if (config.model) {
    headers['x-ai-model'] = config.model;
  }
  if (config.provider === 'custom_byop' && config.customBaseUrl?.trim()) {
    headers['x-ai-base-url'] = config.customBaseUrl.trim();
  }
  // Never send a client-side API key for Cosmaxis-managed providers (strictly server-side secrets).
  if (!isManagedProviderId(config.provider) && config.byokKey?.trim()) {
    headers['x-ai-key'] = config.byokKey.trim();
  }
  return headers;
}

async function aiAuthFetch(input: string, init: RequestInit, uid?: string): Promise<Response> {
  try {
    return await authFetch(input, init, uid);
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : 'Sign in with Google to use AI features.';
    if (message.includes('User must be signed in')) {
      throw new AiApiError('Sign in with Google to use AI features.', 401, 'AUTH_REQUIRED');
    }
    throw err;
  }
}

export async function fetchAiCapabilities(uid?: string): Promise<AiCapabilities> {
  const response = await aiAuthFetch('/api/ai/capabilities', { method: 'GET' }, uid);
  if (!response.ok) {
    throw new AiApiError('Could not load AI capabilities.', response.status);
  }
  const data = (await response.json().catch(() => ({}))) as Partial<AiCapabilities>;
  return {
    loaded: true,
    managedAccess: Boolean(data.managedAccess),
    managedOmnirouteReady: Boolean(data.managedOmnirouteReady),
    managedGeminiReady: Boolean(data.managedGeminiReady),
    managedReady: Boolean(data.managedReady),
  };
}

export async function analyzeNoteViaApi(
  title: string,
  content: string,
  config: AiEngineConfig,
  instruction?: string
): Promise<AnalyzeNoteApiResult> {
  if (!config.enabled) {
    throw new AiApiError(
      'AI features are currently disabled. Enable AI in Engine Settings to run analysis.',
      400,
      'AI_DISABLED'
    );
  }

  const response = await aiAuthFetch('/api/ai/analyze', {
    method: 'POST',
    headers: buildAiHeaders(config),
    body: JSON.stringify({
      title,
      content,
      instruction: instruction?.trim() || undefined,
    }),
  });

  const payload = await response.json().catch(() => ({}));

  if (!response.ok) {
    throw new AiApiError(
      typeof payload.error === 'string'
        ? payload.error
        : `AI analysis request failed (${response.status}).`,
      response.status,
      typeof payload.code === 'string' ? payload.code : response.status === 401 ? 'AUTH_REQUIRED' : undefined
    );
  }

  return {
    proposedTitle: String(payload.proposedTitle || title || 'Untitled Note').trim(),
    proposedContent: String(payload.proposedContent || content).trim(),
    proposedSummary: String(payload.proposedSummary || '').trim(),
    proposedCategory: normalizeCategory(payload.proposedCategory),
    proposedTags: Array.isArray(payload.proposedTags)
      ? payload.proposedTags
          .map((t: unknown) =>
            String(t)
              .toLowerCase()
              .replace(/^#/, '')
              .replace(/[^a-z0-9-]/g, '-')
              .replace(/-+/g, '-')
              .replace(/^-|-$/g, '')
          )
          .filter(Boolean)
          .slice(0, 5)
      : [],
    grammarFixes: Array.isArray(payload.grammarFixes)
      ? payload.grammarFixes
          .filter(
            (g: unknown) =>
              g && typeof g === 'object' && 'original' in g && 'corrected' in g && 'reason' in g
          )
          .slice(0, 5)
      : [],
    strkCost: typeof payload.strkCost === 'number' ? payload.strkCost : 0.0035,
    tokensUsed: typeof payload.tokensUsed === 'number' ? payload.tokensUsed : 320,
  };
}

export async function askWorkspaceAiViaApi(
  query: string,
  notes: Note[],
  config: AiEngineConfig
): Promise<AiAskResponse> {
  if (!config.enabled) {
    throw new AiApiError(
      'AI features are currently disabled. Enable AI in Engine Settings to ask AI.',
      400,
      'AI_DISABLED'
    );
  }

  const response = await aiAuthFetch('/api/ai/ask', {
    method: 'POST',
    headers: buildAiHeaders(config),
    body: JSON.stringify({
      query,
      notes: notes.map((n) => ({
        id: n.id,
        title: n.title,
        category: n.category,
        tags: n.tags,
        summary: n.summary,
        content: n.content,
      })),
    }),
  });

  const payload = await response.json().catch(() => ({}));

  if (!response.ok) {
    throw new AiApiError(
      typeof payload.error === 'string'
        ? payload.error
        : `Workspace AI request failed (${response.status}).`,
      response.status,
      typeof payload.code === 'string' ? payload.code : response.status === 401 ? 'AUTH_REQUIRED' : undefined
    );
  }

  return {
    answer: String(payload.answer || 'No answer was returned.'),
    citedNoteIds: Array.isArray(payload.citedNoteIds) ? payload.citedNoteIds : [],
    strkCost: typeof payload.strkCost === 'number' ? payload.strkCost : 0.0042,
    tokensUsed: typeof payload.tokensUsed === 'number' ? payload.tokensUsed : 460,
  };
}

export interface AiConnectionTestResult {
  ok: boolean;
  provider: string;
  resolvedModel: string;
  latencyMs: number;
  preview: string;
}

export async function testAiConnectionViaApi(
  config: AiEngineConfig
): Promise<AiConnectionTestResult> {
  const response = await aiAuthFetch('/api/ai/test', {
    method: 'POST',
    headers: buildAiHeaders(config),
    body: JSON.stringify({}),
  });

  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new AiApiError(
      typeof payload.error === 'string'
        ? payload.error
        : `Connection test failed (${response.status}).`,
      response.status,
      typeof payload.code === 'string' ? payload.code : response.status === 401 ? 'AUTH_REQUIRED' : undefined
    );
  }

  return {
    ok: Boolean(payload.ok),
    provider: String(payload.provider || config.provider),
    resolvedModel: String(payload.resolvedModel || config.model),
    latencyMs: typeof payload.latencyMs === 'number' ? payload.latencyMs : 0,
    preview: String(payload.preview || 'Connected'),
  };
}

