import { AiAskResponse, GrammarFix, Note, NoteCategory } from '../types';
import { normalizeCategory } from '../core/lattisSearch';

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

export async function analyzeNoteViaApi(
  title: string,
  content: string
): Promise<AnalyzeNoteApiResult> {
  const response = await fetch('/api/ai/analyze', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ title, content }),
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
  notes: Note[]
): Promise<AiAskResponse> {
  const response = await fetch('/api/ai/ask', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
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
