import { Note, NoteCategory, SearchHit, SearchQueryResult, SearchSegment } from '../types';

/**
 * Lattis Search Engine (Phase 1 TypeScript contract mirroring `lattis-core` Rust WASM)
 *
 * Hybrid local-first search architecture:
 * 1. Structured Operator Parser (`cat:`, `tag:`, `is:pinned`, `pq:sealed`, `status:raw`)
 * 2. Inverted Token Index + Prefix Lookup + Character Trigram Index
 * 3. BM25F Multi-Field Ranking (Title 3.0x, Tags 2.5x, Summary 2.0x, Category 1.8x, Content 1.0x)
 * 4. Damerau-Levenshtein Fuzzy Tolerance (edit distance <= 2) pruned via trigrams
 * 5. Safe Segment Highlighting (zero raw HTML injection)
 */

interface IndexedDoc {
  note: Note;
  fieldTokens: {
    title: string[];
    tags: string[];
    summary: string[];
    category: string[];
    content: string[];
  };
  termFreqs: {
    title: Map<string, number>;
    tags: Map<string, number>;
    summary: Map<string, number>;
    category: Map<string, number>;
    content: Map<string, number>;
  };
  normalizedFullText: string;
  uniqueTerms: Set<string>;
}

interface ParsedQuery {
  terms: string[];
  phrases: string[];
  operators: {
    category?: string;
    tag?: string;
    pinned?: boolean;
    sealed?: boolean;
    aiStatus?: string;
  };
  operatorLabels: string[];
}

const FIELD_WEIGHTS = {
  title: 3.0,
  tags: 2.5,
  summary: 2.0,
  category: 1.8,
  content: 1.0,
} as const;

type FieldKey = keyof typeof FIELD_WEIGHTS;

const BM25_K1 = 1.2;
const BM25_B = 0.75;

export function tokenize(input: string): string[] {
  if (!input) return [];
  return input
    .toLowerCase()
    .replace(/[`'"“”‘’()[\]{}<>.,;:!?\\/+=|*~]/g, ' ')
    .split(/\s+/)
    .map((t) => t.replace(/^[-_#]+|[-_]+$/g, ''))
    .filter((t) => t.length > 0);
}

function generateTrigrams(token: string): string[] {
  if (token.length < 3) return [token];
  const padded = ` ${token} `;
  const out: string[] = [];
  for (let i = 0; i <= padded.length - 3; i++) {
    out.push(padded.slice(i, i + 3));
  }
  return out;
}

/**
 * Optimal String Alignment / Damerau-Levenshtein distance with early exit threshold.
 */
export function damerauLevenshtein(a: string, b: string, maxDist = 2): number {
  const lenA = a.length;
  const lenB = b.length;
  if (Math.abs(lenA - lenB) > maxDist) return maxDist + 1;
  if (a === b) return 0;
  if (lenA === 0) return lenB;
  if (lenB === 0) return lenA;

  const dp: number[][] = Array.from({ length: lenA + 1 }, () => new Array(lenB + 1).fill(0));
  for (let i = 0; i <= lenA; i++) dp[i][0] = i;
  for (let j = 0; j <= lenB; j++) dp[0][j] = j;

  for (let i = 1; i <= lenA; i++) {
    let rowMin = maxDist + 1;
    for (let j = 1; j <= lenB; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let val = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        val = Math.min(val, dp[i - 2][j - 2] + 1);
      }
      dp[i][j] = val;
      if (val < rowMin) rowMin = val;
    }
    if (rowMin > maxDist) return maxDist + 1;
  }

  return dp[lenA][lenB];
}

export function parseSearchQuery(rawQuery: string): ParsedQuery {
  const operators: ParsedQuery['operators'] = {};
  const operatorLabels: string[] = [];
  const phrases: string[] = [];

  let working = rawQuery.trim();

  // Extract quoted exact phrases
  working = working.replace(/"([^"]+)"/g, (_m, phrase: string) => {
    const clean = phrase.trim().toLowerCase();
    if (clean.length > 0) phrases.push(clean);
    return ' ';
  });

  const rawParts = working.split(/\s+/).filter(Boolean);
  const freeTokens: string[] = [];

  for (const part of rawParts) {
    const lower = part.toLowerCase();
    if (lower.startsWith('cat:') || lower.startsWith('category:')) {
      const val = lower.split(':').slice(1).join(':');
      if (val) {
        operators.category = val;
        operatorLabels.push(`cat:${val}`);
        continue;
      }
    }
    if (lower.startsWith('tag:') || (lower.startsWith('#') && lower.length > 1)) {
      const val = lower.startsWith('#') ? lower.slice(1) : lower.split(':').slice(1).join(':');
      if (val) {
        operators.tag = val;
        operatorLabels.push(`tag:${val}`);
        continue;
      }
    }
    if (lower === 'is:pinned' || lower === 'pinned:true') {
      operators.pinned = true;
      operatorLabels.push('is:pinned');
      continue;
    }
    if (lower === 'pq:sealed' || lower === 'is:sealed' || lower === 'pq:verified') {
      operators.sealed = true;
      operatorLabels.push('pq:sealed');
      continue;
    }
    if (lower === 'pq:unsealed' || lower === 'is:unsealed') {
      operators.sealed = false;
      operatorLabels.push('pq:unsealed');
      continue;
    }
    if (lower.startsWith('status:')) {
      const val = lower.split(':')[1];
      if (val) {
        operators.aiStatus = val;
        operatorLabels.push(`status:${val}`);
        continue;
      }
    }
    freeTokens.push(...tokenize(part));
  }

  return {
    terms: Array.from(new Set(freeTokens)),
    phrases,
    operators,
    operatorLabels,
  };
}

function buildSegments(text: string, matchWords: string[]): SearchSegment[] {
  if (!text) return [];
  const cleanWords = Array.from(
    new Set(matchWords.map((w) => w.trim().toLowerCase()).filter((w) => w.length >= 2))
  ).sort((a, b) => b.length - a.length);

  if (cleanWords.length === 0) {
    return [{ text, matched: false }];
  }

  const escaped = cleanWords.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const regex = new RegExp(`(${escaped.join('|')})`, 'gi');
  const parts = text.split(regex);
  const segments: SearchSegment[] = [];

  for (const part of parts) {
    if (!part) continue;
    const isMatch = cleanWords.some((w) => part.toLowerCase() === w);
    segments.push({ text: part, matched: isMatch });
  }

  return segments;
}

function extractSnippet(text: string, matchWords: string[], maxLen = 155): string {
  const compact = text.replace(/\s+/g, ' ').trim();
  if (compact.length <= maxLen) return compact;

  const lower = compact.toLowerCase();
  let bestIdx = -1;
  for (const word of matchWords) {
    if (word.length < 2) continue;
    const idx = lower.indexOf(word.toLowerCase());
    if (idx !== -1 && (bestIdx === -1 || idx < bestIdx)) {
      bestIdx = idx;
    }
  }

  if (bestIdx === -1) {
    return `${compact.slice(0, maxLen).trimEnd()}…`;
  }

  const start = Math.max(0, bestIdx - 48);
  const end = Math.min(compact.length, start + maxLen);
  const prefix = start > 0 ? '…' : '';
  const suffix = end < compact.length ? '…' : '';
  return `${prefix}${compact.slice(start, end).trim()}${suffix}`;
}

export class LattisSearchEngine {
  private docs = new Map<string, IndexedDoc>();
  private invertedIndex = new Map<string, Set<string>>();
  private trigramToTerms = new Map<string, Set<string>>();
  private avgFieldLengths: Record<FieldKey, number> = {
    title: 4,
    tags: 3,
    summary: 16,
    category: 1,
    content: 60,
  };

  constructor(initialNotes: Note[] = []) {
    this.rebuild(initialNotes);
  }

  public rebuild(notes: Note[]): void {
    this.docs.clear();
    this.invertedIndex.clear();
    this.trigramToTerms.clear();

    const totals: Record<FieldKey, number> = {
      title: 0,
      tags: 0,
      summary: 0,
      category: 0,
      content: 0,
    };

    for (const note of notes) {
      const indexed = this.indexNoteInternal(note);
      totals.title += indexed.fieldTokens.title.length;
      totals.tags += indexed.fieldTokens.tags.length;
      totals.summary += indexed.fieldTokens.summary.length;
      totals.category += indexed.fieldTokens.category.length;
      totals.content += indexed.fieldTokens.content.length;
    }

    const count = Math.max(1, notes.length);
    (Object.keys(totals) as FieldKey[]).forEach((k) => {
      this.avgFieldLengths[k] = Math.max(1, totals[k] / count);
    });
  }

  private indexNoteInternal(note: Note): IndexedDoc {
    const fieldTokens = {
      title: tokenize(note.title),
      tags: tokenize(note.tags.join(' ')),
      summary: tokenize(note.summary),
      category: tokenize(note.category),
      content: tokenize(note.content),
    };

    const countFreq = (tokens: string[]): Map<string, number> => {
      const m = new Map<string, number>();
      for (const t of tokens) {
        m.set(t, (m.get(t) ?? 0) + 1);
      }
      return m;
    };

    const termFreqs = {
      title: countFreq(fieldTokens.title),
      tags: countFreq(fieldTokens.tags),
      summary: countFreq(fieldTokens.summary),
      category: countFreq(fieldTokens.category),
      content: countFreq(fieldTokens.content),
    };

    const uniqueTerms = new Set<string>([
      ...fieldTokens.title,
      ...fieldTokens.tags,
      ...fieldTokens.summary,
      ...fieldTokens.category,
      ...fieldTokens.content,
    ]);

    const doc: IndexedDoc = {
      note,
      fieldTokens,
      termFreqs,
      normalizedFullText: `${note.title} ${note.summary} ${note.tags.join(' ')} ${note.category} ${note.content}`.toLowerCase(),
      uniqueTerms,
    };

    this.docs.set(note.id, doc);

    for (const term of uniqueTerms) {
      let postings = this.invertedIndex.get(term);
      if (!postings) {
        postings = new Set<string>();
        this.invertedIndex.set(term, postings);
      }
      postings.add(note.id);

      for (const tri of generateTrigrams(term)) {
        let terms = this.trigramToTerms.get(tri);
        if (!terms) {
          terms = new Set<string>();
          this.trigramToTerms.set(tri, terms);
        }
        terms.add(term);
      }
    }

    return doc;
  }

  private matchesOperators(note: Note, ops: ParsedQuery['operators']): boolean {
    if (ops.category) {
      const catLower = note.category.toLowerCase();
      if (!catLower.includes(ops.category)) return false;
    }
    if (ops.tag) {
      const hasTag = note.tags.some((t) => t.toLowerCase().includes(ops.tag!));
      if (!hasTag) return false;
    }
    if (ops.pinned !== undefined && note.pinned !== ops.pinned) {
      return false;
    }
    if (ops.sealed !== undefined && Boolean(note.security.sealed) !== ops.sealed) {
      return false;
    }
    if (ops.aiStatus) {
      const normalized = ops.aiStatus === 'pending' ? 'pending_review' : ops.aiStatus;
      if (note.aiStatus !== normalized) return false;
    }
    return true;
  }

  /**
   * Expand a query term into exact, prefix, and fuzzy-matched indexed vocabulary terms.
   */
  private expandTerm(qTerm: string): Array<{ term: string; boost: number; isFuzzy: boolean }> {
    const matches = new Map<string, { boost: number; isFuzzy: boolean }>();

    // 1. Exact match
    if (this.invertedIndex.has(qTerm)) {
      matches.set(qTerm, { boost: 1.0, isFuzzy: false });
    }

    // 2. Prefix match + Trigram candidate gathering
    const candidateTerms = new Set<string>();
    const trigrams = generateTrigrams(qTerm);
    for (const tri of trigrams) {
      const set = this.trigramToTerms.get(tri);
      if (set) {
        for (const t of set) candidateTerms.add(t);
      }
    }

    // For short 1-2 char queries, scan vocabulary directly for fast prefix hits
    if (qTerm.length <= 2) {
      for (const vocabTerm of this.invertedIndex.keys()) {
        if (vocabTerm.startsWith(qTerm)) {
          matches.set(vocabTerm, { boost: 0.85, isFuzzy: false });
        }
      }
    } else {
      const maxEdits = qTerm.length >= 6 ? 2 : 1;
      for (const vocabTerm of candidateTerms) {
        if (matches.has(vocabTerm)) continue;
        if (vocabTerm.startsWith(qTerm)) {
          matches.set(vocabTerm, { boost: 0.88, isFuzzy: false });
          continue;
        }
        if (vocabTerm.includes(qTerm) && qTerm.length >= 3) {
          matches.set(vocabTerm, { boost: 0.72, isFuzzy: false });
          continue;
        }
        const dist = damerauLevenshtein(qTerm, vocabTerm, maxEdits);
        if (dist <= maxEdits) {
          const boost = dist === 1 ? 0.65 : 0.45;
          matches.set(vocabTerm, { boost, isFuzzy: true });
        }
      }
    }

    return Array.from(matches.entries()).map(([term, meta]) => ({
      term,
      boost: meta.boost,
      isFuzzy: meta.isFuzzy,
    }));
  }

  public search(rawQuery: string, limit = 50): SearchQueryResult {
    const start = typeof performance !== 'undefined' ? performance.now() : Date.now();
    const parsed = parseSearchQuery(rawQuery);
    const totalDocs = this.docs.size;

    const hasFreeTerms = parsed.terms.length > 0 || parsed.phrases.length > 0;
    const hasOperators = parsed.operatorLabels.length > 0;

    if (!hasFreeTerms && !hasOperators) {
      const allHits: SearchHit[] = Array.from(this.docs.values())
        .map((doc) => ({
          note: doc.note,
          score: doc.note.pinned ? 2 : 1,
          matchedFields: [],
          titleSegments: [{ text: doc.note.title || 'Untitled thought', matched: false }],
          snippetSegments: [
            {
              text: extractSnippet(doc.note.summary || doc.note.content, [], 150),
              matched: false,
            },
          ],
          fuzzyMatched: false,
        }))
        .sort((a, b) => {
          if (a.note.pinned !== b.note.pinned) return a.note.pinned ? -1 : 1;
          return b.note.updatedAt - a.note.updatedAt;
        })
        .slice(0, limit);

      const end = typeof performance !== 'undefined' ? performance.now() : Date.now();
      return {
        hits: allHits,
        elapsedMs: Number(Math.max(0.05, end - start).toFixed(2)),
        totalIndexed: totalDocs,
        parsedOperators: parsed.operatorLabels,
        queryTerms: [],
      };
    }

    // Operator-only filter query
    if (!hasFreeTerms && hasOperators) {
      const filtered: SearchHit[] = [];
      for (const doc of this.docs.values()) {
        if (!this.matchesOperators(doc.note, parsed.operators)) continue;
        filtered.push({
          note: doc.note,
          score: doc.note.pinned ? 12 : 10,
          matchedFields: parsed.operatorLabels,
          titleSegments: [{ text: doc.note.title || 'Untitled thought', matched: false }],
          snippetSegments: [
            {
              text: extractSnippet(doc.note.summary || doc.note.content, [], 150),
              matched: false,
            },
          ],
          fuzzyMatched: false,
        });
      }
      filtered.sort((a, b) => b.note.updatedAt - a.note.updatedAt);
      const end = typeof performance !== 'undefined' ? performance.now() : Date.now();
      return {
        hits: filtered.slice(0, limit),
        elapsedMs: Number(Math.max(0.05, end - start).toFixed(2)),
        totalIndexed: totalDocs,
        parsedOperators: parsed.operatorLabels,
        queryTerms: [],
      };
    }

    // Hybrid BM25F + Fuzzy + Phrase Scoring
    const docScores = new Map<
      string,
      {
        score: number;
        matchedTermsCount: number;
        matchedVocabWords: Set<string>;
        matchedFields: Set<string>;
        fuzzyMatched: boolean;
      }
    >();

    for (const qTerm of parsed.terms) {
      const expansions = this.expandTerm(qTerm);
      const docsHitForThisQueryTerm = new Set<string>();

      for (const exp of expansions) {
        const postings = this.invertedIndex.get(exp.term);
        if (!postings) continue;
        const df = postings.size;
        const idf = Math.log(1 + (totalDocs - df + 0.5) / (df + 0.5));

        for (const docId of postings) {
          const doc = this.docs.get(docId);
          if (!doc || !this.matchesOperators(doc.note, parsed.operators)) continue;

          let bm25Sum = 0;
          const hitFields: string[] = [];

          (Object.keys(FIELD_WEIGHTS) as FieldKey[]).forEach((field) => {
            const tf = doc.termFreqs[field].get(exp.term) ?? 0;
            if (tf > 0) {
              const dl = Math.max(1, doc.fieldTokens[field].length);
              const avgdl = this.avgFieldLengths[field];
              const tfNorm =
                (tf * (BM25_K1 + 1)) / (tf + BM25_K1 * (1 - BM25_B + BM25_B * (dl / avgdl)));
              bm25Sum += FIELD_WEIGHTS[field] * tfNorm;
              hitFields.push(field);
            }
          });

          const termScore = idf * bm25Sum * exp.boost;
          let acc = docScores.get(docId);
          if (!acc) {
            acc = {
              score: 0,
              matchedTermsCount: 0,
              matchedVocabWords: new Set<string>(),
              matchedFields: new Set<string>(),
              fuzzyMatched: false,
            };
            docScores.set(docId, acc);
          }

          acc.score += termScore;
          if (!docsHitForThisQueryTerm.has(docId)) {
            acc.matchedTermsCount += 1;
            docsHitForThisQueryTerm.add(docId);
          }
          acc.matchedVocabWords.add(exp.term);
          if (exp.isFuzzy) acc.fuzzyMatched = true;
          hitFields.forEach((f) => acc!.matchedFields.add(f));
        }
      }
    }

    // Exact phrase evaluation & boost
    if (parsed.phrases.length > 0) {
      for (const doc of this.docs.values()) {
        if (!this.matchesOperators(doc.note, parsed.operators)) continue;
        let allPhrasesHit = true;
        for (const phrase of parsed.phrases) {
          if (!doc.normalizedFullText.includes(phrase)) {
            allPhrasesHit = false;
            break;
          }
        }
        if (allPhrasesHit) {
          let acc = docScores.get(doc.note.id);
          if (!acc) {
            acc = {
              score: 0,
              matchedTermsCount: parsed.terms.length,
              matchedVocabWords: new Set<string>(),
              matchedFields: new Set<string>(['phrase']),
              fuzzyMatched: false,
            };
            docScores.set(doc.note.id, acc);
          }
          acc.score += 12.0;
          parsed.phrases.forEach((p) => acc!.matchedVocabWords.add(p));
        } else if (docScores.has(doc.note.id)) {
          docScores.delete(doc.note.id);
        }
      }
    }

    // Build final ranked hits
    const hits: SearchHit[] = [];
    for (const [docId, acc] of docScores.entries()) {
      const doc = this.docs.get(docId);
      if (!doc) continue;

      // Multi-term coverage multiplier so documents matching ALL query terms always rank highest
      const coverage =
        parsed.terms.length > 0 ? acc.matchedTermsCount / parsed.terms.length : 1;
      const pinBonus = doc.note.pinned ? 0.35 : 0;
      const finalScore = acc.score * (0.4 + 0.6 * coverage) + pinBonus;

      const highlightWords = [
        ...parsed.terms,
        ...parsed.phrases,
        ...Array.from(acc.matchedVocabWords),
      ];

      const bodySource =
        doc.note.summary && acc.matchedFields.has('summary') && !acc.matchedFields.has('content')
          ? doc.note.summary
          : doc.note.content || doc.note.summary;

      const snippetText = extractSnippet(bodySource, highlightWords, 155);

      hits.push({
        note: doc.note,
        score: Number(finalScore.toFixed(3)),
        matchedFields: Array.from(acc.matchedFields),
        titleSegments: buildSegments(doc.note.title || 'Untitled thought', highlightWords),
        snippetSegments: buildSegments(snippetText, highlightWords),
        fuzzyMatched: acc.fuzzyMatched,
      });
    }

    hits.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      return b.note.updatedAt - a.note.updatedAt;
    });

    const end = typeof performance !== 'undefined' ? performance.now() : Date.now();
    return {
      hits: hits.slice(0, limit),
      elapsedMs: Number(Math.max(0.05, end - start).toFixed(2)),
      totalIndexed: totalDocs,
      parsedOperators: parsed.operatorLabels,
      queryTerms: [...parsed.terms, ...parsed.phrases],
    };
  }
}

export function getSuggestedSearchOperators(): Array<{ syntax: string; label: string }> {
  return [
    { syntax: 'cat:architecture', label: 'Architecture notes' },
    { syntax: 'status:raw', label: 'Unorganized brain-dumps' },
    { syntax: 'pq:sealed', label: 'PQ encrypted notes' },
    { syntax: 'is:pinned', label: 'Pinned notes' },
    { syntax: 'tag:starknet', label: 'Starknet tagged' },
  ];
}

export function normalizeCategory(input: string | undefined): NoteCategory {
  if (!input) return NoteCategory.UNCATEGORIZED;
  const lower = input.trim().toLowerCase();
  const map: Record<string, NoteCategory> = {
    architecture: NoteCategory.ARCHITECTURE,
    arch: NoteCategory.ARCHITECTURE,
    engineering: NoteCategory.ARCHITECTURE,
    systems: NoteCategory.ARCHITECTURE,
    tasks: NoteCategory.TASKS,
    task: NoteCategory.TASKS,
    checklist: NoteCategory.TASKS,
    todo: NoteCategory.TASKS,
    ideas: NoteCategory.IDEAS,
    idea: NoteCategory.IDEAS,
    product: NoteCategory.IDEAS,
    strategy: NoteCategory.IDEAS,
    code: NoteCategory.CODE,
    snippet: NoteCategory.CODE,
    sql: NoteCategory.CODE,
    meetings: NoteCategory.MEETINGS,
    meeting: NoteCategory.MEETINGS,
    sync: NoteCategory.MEETINGS,
    reference: NoteCategory.REFERENCE,
    reading: NoteCategory.REFERENCE,
    research: NoteCategory.REFERENCE,
    uncategorized: NoteCategory.UNCATEGORIZED,
  };
  return map[lower] ?? NoteCategory.UNCATEGORIZED;
}
