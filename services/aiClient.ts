import { AiAskResponse, AiEngineConfig, GrammarFix, Note, NoteCategory } from '../types';
import { normalizeCategory } from '../core/lattisSearch';
import { authFetch } from './firebase';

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
  if (config.provider !== 'cosmaxis_gemini' && config.byokKey?.trim()) {
    headers['x-ai-key'] = config.byokKey.trim();
  }
  return headers;
}

export async function analyzeNoteViaApi(
  title: string,
  content: string,
  config: AiEngineConfig,
  instruction?: string
): Promise<AnalyzeNoteApiResult> {
  if (!config.enabled) {
    throw new Error('AI features are currently disabled. Enable AI in Engine Settings to run analysis.');
  }

  const response = await authFetch('/api/ai/analyze', {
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
    throw new Error(
      typeof payload.error === 'string'
        ? payload.error
        : `AI analysis request failed (${response.status}).`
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
    throw new Error('AI features are currently disabled. Enable AI in Engine Settings to ask AI.');
  }

  const response = await authFetch('/api/ai/ask', {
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
    throw new Error(
      typeof payload.error === 'string'
        ? payload.error
        : `Workspace AI request failed (${response.status}).`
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
  const response = await authFetch('/api/ai/test', {
    method: 'POST',
    headers: buildAiHeaders(config),
    body: JSON.stringify({}),
  });

  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(
      typeof payload.error === 'string'
        ? payload.error
        : `Connection test failed (${response.status}).`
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

