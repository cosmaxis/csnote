import { Note, WordSuggestion } from '../types';

const BASE_VOCABULARY: string[] = [
  'architecture',
  'authentication',
  'benchmark',
  'category',
  'checklist',
  'ciphertext',
  'confirmation',
  'cosmaxis',
  'cryptography',
  'dashboard',
  'database',
  'decision',
  'deployment',
  'encryption',
  'engineering',
  'firestore',
  'framework',
  'governance',
  'implementation',
  'infrastructure',
  'integrity',
  'interface',
  'keyboard',
  'latency',
  'lattis',
  'markdown',
  'meeting',
  'merkle',
  'migration',
  'milestone',
  'navigation',
  'notification',
  'optimization',
  'organization',
  'paymaster',
  'performance',
  'pipeline',
  'post-quantum',
  'priority',
  'production',
  'proposal',
  'protocol',
  'quantum',
  'recommendation',
  'refactor',
  'reference',
  'release',
  'requirements',
  'roadmap',
  'schedule',
  'security',
  'session',
  'signature',
  'specification',
  'starknet',
  'strategy',
  'summary',
  'synchronization',
  'timeline',
  'typescript',
  'verification',
  'workflow',
  'workspace',
];

const CURATED_BIGRAMS: Record<string, string[]> = {
  action: ['items', 'plan', 'required'],
  ai: ['review', 'proposal', 'summary', 'engine'],
  api: ['endpoint', 'latency', 'gateway', 'token'],
  check: ['status', 'before', 'integrity', 'logs'],
  core: ['engine', 'architecture', 'workflow'],
  cross: ['platform', 'device', 'sync'],
  data: ['protection', 'integrity', 'pipeline'],
  draft: ['proposal', 'summary', 'checklist'],
  follow: ['up', 'through', 'checklist'],
  key: ['decisions', 'takeaways', 'rotation', 'milestones'],
  low: ['latency', 'overhead', 'memory'],
  merkle: ['root', 'proof', 'batch', 'anchor'],
  need: ['to', 'review', 'approval', 'confirmation'],
  next: ['steps', 'milestone', 'sprint', 'release'],
  open: ['questions', 'tasks', 'blockers', 'items'],
  post: ['quantum', 'mortem', 'release'],
  review: ['inbox', 'checklist', 'proposal', 'notes'],
  rust: ['core', 'engine', 'bindings', 'wasm'],
  security: ['audit', 'rules', 'vault', 'proof'],
  share: ['with', 'link', 'otp'],
  starknet: ['proof', 'paymaster', 'session', 'strk'],
  sync: ['across', 'notes', 'devices', 'status'],
  we: ['should', 'need', 'must', 'will'],
  zero: ['latency', 'knowledge', 'trust'],
};

function tokenizeWords(input: string): string[] {
  return input
    .toLowerCase()
    .replace(/[^a-z0-9\-_']+/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 2 && w.length <= 32);
}

export function getWordSuggestions(
  text: string,
  cursorPos: number,
  notes: Note[],
  maxResults = 5
): WordSuggestion[] {
  const safePos = Math.max(0, Math.min(cursorPos, text.length));
  const beforeCursor = text.slice(0, safePos);

  // 1. Tag completion when typing #prefix
  const tagMatch = beforeCursor.match(/(?:^|\s)#([a-z0-9\-_]*)$/i);
  if (tagMatch) {
    const tagPrefix = tagMatch[1].toLowerCase();
    const tagCounts = new Map<string, number>();
    for (const note of notes) {
      for (const tag of note.tags) {
        const clean = tag.toLowerCase();
        tagCounts.set(clean, (tagCounts.get(clean) ?? 0) + 1);
      }
    }
    const candidates = Array.from(tagCounts.entries())
      .filter(([tag]) => tag.startsWith(tagPrefix) && tag !== tagPrefix)
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, maxResults)
      .map(([tag]) => ({
        word: `#${tag}`,
        label: `#${tag}`,
        kind: 'tag' as const,
      }));
    return candidates;
  }

  // Build workspace frequency and bigram maps quickly (sub-ms for hundreds of notes)
  const wordFreq = new Map<string, number>();
  const bigrams = new Map<string, Map<string, number>>();

  for (const w of BASE_VOCABULARY) {
    wordFreq.set(w, 1);
  }

  for (const note of notes) {
    const tokens = tokenizeWords(`${note.title} ${note.summary} ${note.content}`);
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i];
      wordFreq.set(tok, (wordFreq.get(tok) ?? 0) + 2);
      if (i + 1 < tokens.length) {
        const nextTok = tokens[i + 1];
        if (!bigrams.has(tok)) bigrams.set(tok, new Map());
        const map = bigrams.get(tok)!;
        map.set(nextTok, (map.get(nextTok) ?? 0) + 1);
      }
    }
  }

  // 2. Prefix completion when cursor is at the end of a word of length >= 2
  const wordMatch = beforeCursor.match(/(?:^|[\s([{-])([a-zA-Z][a-zA-Z0-9\-]{1,24})$/);
  if (wordMatch) {
    const rawPrefix = wordMatch[1];
    const prefix = rawPrefix.toLowerCase();
    const isCapitalized = rawPrefix[0] >= 'A' && rawPrefix[0] <= 'Z';

    const matches = Array.from(wordFreq.entries())
      .filter(([word]) => word.startsWith(prefix) && word !== prefix && word.length > prefix.length)
      .sort((a, b) => b[1] - a[1] || a[0].length - b[0].length)
      .slice(0, maxResults)
      .map(([word]) => {
        const formatted = isCapitalized ? word[0].toUpperCase() + word.slice(1) : word;
        return {
          word: formatted,
          label: formatted,
          kind: 'completion' as const,
        };
      });

    return matches;
  }

  // 3. Next-word suggestion when cursor is right after whitespace following a word
  const prevWordMatch = beforeCursor.match(/([a-zA-Z][a-zA-Z0-9\-]{1,24})\s+$/);
  if (prevWordMatch) {
    const prev = prevWordMatch[1].toLowerCase();
    const scores = new Map<string, number>();

    const curated = CURATED_BIGRAMS[prev];
    if (curated) {
      curated.forEach((w, idx) => scores.set(w, (scores.get(w) ?? 0) + (10 - idx)));
    }

    const learned = bigrams.get(prev);
    if (learned) {
      for (const [nextWord, count] of learned.entries()) {
        if (nextWord !== prev) {
          scores.set(nextWord, (scores.get(nextWord) ?? 0) + count * 3);
        }
      }
    }

    return Array.from(scores.entries())
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, maxResults)
      .map(([word]) => ({
        word,
        label: word,
        kind: 'next' as const,
      }));
  }

  return [];
}

export function applyWordSuggestion(
  text: string,
  cursorPos: number,
  suggestion: WordSuggestion
): { nextText: string; nextCursorPos: number } {
  const safePos = Math.max(0, Math.min(cursorPos, text.length));
  const before = text.slice(0, safePos);
  const after = text.slice(safePos);

  if (suggestion.kind === 'tag') {
    const replaced = before.replace(/(^|\s)#[a-z0-9\-_]*$/i, `$1${suggestion.word} `);
    return {
      nextText: replaced + after,
      nextCursorPos: replaced.length,
    };
  }

  if (suggestion.kind === 'completion') {
    const replaced = before.replace(/(^|[\s([{-])[a-zA-Z][a-zA-Z0-9\-]{1,24}$/, `$1${suggestion.word} `);
    return {
      nextText: replaced + after,
      nextCursorPos: replaced.length,
    };
  }

  // Next-word insertion
  const inserted = `${before}${suggestion.word} `;
  return {
    nextText: inserted + after,
    nextCursorPos: inserted.length,
  };
}
