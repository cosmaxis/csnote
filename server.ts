import express from 'express';
import path from 'path';
import { fileURLToPath } from 'url';
import { GoogleGenAI } from '@google/genai';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT || 3000);
const isProduction = process.env.NODE_ENV === 'production';

// Standard server-side Gemini client with required telemetry header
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
  // Transparent micro-pricing: ~0.0000092 STRK per token (approx 0.003–0.006 STRK per note)
  const strkCost = Number((tokensUsed * 0.0000092).toFixed(4));
  return { tokensUsed, strkCost };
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

async function startServer() {
  const app = express();
  app.use(express.json({ limit: '2mb' }));

  app.get('/api/health', (_req, res) => {
    res.json({
      status: 'ok',
      engine: 'Cosmaxis Lattis PQ Engine',
      aiConfigured: Boolean(process.env.GEMINI_API_KEY?.trim()),
    });
  });

  // POST /api/ai/analyze — Grammar correction, beautification, auto-organization, and summary
  app.post('/api/ai/analyze', async (req, res) => {
    const ai = getGeminiClient();
    if (!ai) {
      res.status(503).json({
        error:
          'Gemini API key is not configured on the server. Add GEMINI_API_KEY in Settings > Secrets to run live AI analysis.',
      });
      return;
    }

    const { title = '', content = '' } = req.body ?? {};
    const trimmedContent = typeof content === 'string' ? content.trim() : '';
    const trimmedTitle = typeof title === 'string' ? title.trim() : '';

    if (!trimmedContent && !trimmedTitle) {
      res.status(400).json({ error: 'Provide note content or a title to analyze.' });
      return;
    }

    const promptInput = `Analyze and organize this raw user note for the Cosmaxis Lattis AI Review Inbox.

Original Title: ${trimmedTitle || '(none)'}
Original Content:
${trimmedContent}`;

    try {
      const interaction = await ai.interactions.create({
        model: 'gemini-4-hydrogen',
        input: promptInput,
        system_instruction:
          'You are the Cosmaxis Lattis editorial intelligence engine. Your job is to take raw, unstructured human notes and prepare a reviewable proposal: fix grammar and spelling, beautify structure cleanly (use headings, bullet points, or "- [ ]" checklists where appropriate, preserve code snippets accurately), choose the single best category (Architecture, Tasks, Ideas, Code, Meetings, or Reference), suggest 2-4 lowercase kebab-case tags, and write a sharp 1-2 sentence executive summary. Never invent facts not present in the note.',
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

      const rawText = interaction.output_text?.trim();
      if (!rawText) {
        res.status(502).json({ error: 'AI returned an empty analysis payload.' });
        return;
      }

      const parsed = JSON.parse(rawText);
      const metering = estimateStrkCost(
        promptInput.length + (parsed.proposedContent?.length ?? 0) + (parsed.proposedSummary?.length ?? 0)
      );

      res.json({
        ...parsed,
        ...metering,
      });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Failed to analyze note with Gemini.';
      console.error('[/api/ai/analyze] Gemini error:', message);
      res.status(502).json({
        error: `AI analysis failed: ${message}`,
      });
    }
  });

  // POST /api/ai/ask — Grounded Q&A across workspace notes
  app.post('/api/ai/ask', async (req, res) => {
    const ai = getGeminiClient();
    if (!ai) {
      res.status(503).json({
        error:
          'Gemini API key is not configured on the server. Add GEMINI_API_KEY in Settings > Secrets to ask AI across your workspace.',
      });
      return;
    }

    const { query, notes } = req.body ?? {};
    if (typeof query !== 'string' || !query.trim()) {
      res.status(400).json({ error: 'Provide a non-empty question.' });
      return;
    }
    if (!Array.isArray(notes)) {
      res.status(400).json({ error: 'Workspace notes payload is required.' });
      return;
    }

    const contextBlock = notes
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

    const promptInput = `Question: ${query.trim()}\n\nWorkspace Notes:\n${contextBlock}`;

    try {
      const interaction = await ai.interactions.create({
        model: 'gemini-4-hydrogen',
        input: promptInput,
        system_instruction:
          'You are the Cosmaxis Lattis Knowledge Assistant. Answer the user question concisely and accurately using ONLY the provided workspace notes. Cite the exact note IDs you used in citedNoteIds. If the workspace notes do not contain the answer, state that clearly and return an empty citedNoteIds array.',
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

      const rawText = interaction.output_text?.trim();
      if (!rawText) {
        res.status(502).json({ error: 'AI returned an empty answer.' });
        return;
      }

      const parsed = JSON.parse(rawText);
      const metering = estimateStrkCost(promptInput.length + (parsed.answer?.length ?? 0));

      res.json({
        answer: parsed.answer || 'No response generated.',
        citedNoteIds: Array.isArray(parsed.citedNoteIds) ? parsed.citedNoteIds : [],
        ...metering,
      });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : 'Failed to query Gemini.';
      console.error('[/api/ai/ask] Gemini error:', message);
      res.status(502).json({ error: `AI query failed: ${message}` });
    }
  });

  if (!isProduction) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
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

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Cosmaxis Lattis server listening on http://0.0.0.0:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Fatal server startup error:', err);
  process.exit(1);
});
