import { Note, WordSuggestion } from '../types';

export interface InlineGhostCompletion {
  /** Exact remaining characters to render inline right after the cursor (never replaces typed prefix). */
  suffix: string;
  /** The full suggestion object that will be applied on Tab / ArrowRight. */
  suggestion: WordSuggestion;
  /** Up to 4 ranked alternatives for Alt+] cycling or bottom-rail click. */
  alternatives: WordSuggestion[];
}

// Rich English + engineering + knowledge-work vocabulary so everyday writing gets snappy Cursor-like completions
const BASE_VOCABULARY: string[] = [
  'about', 'above', 'access', 'account', 'across', 'action', 'active', 'actually', 'adapter', 'added',
  'address', 'admin', 'after', 'again', 'against', 'agent', 'agree', 'alert', 'algorithm', 'align',
  'allow', 'already', 'also', 'always', 'amount', 'analysis', 'analyze', 'anchor', 'another', 'answer',
  'anything', 'application', 'apply', 'approach', 'approval', 'approve', 'architecture', 'archive', 'around',
  'article', 'assert', 'asset', 'assign', 'async', 'attach', 'attempt', 'audit', 'authentication', 'authorize',
  'auto', 'automatic', 'available', 'average', 'avoid', 'backend', 'backup', 'balance', 'banner', 'baseline',
  'batch', 'because', 'become', 'before', 'begin', 'behavior', 'behind', 'below', 'benchmark', 'benefit',
  'better', 'between', 'billing', 'binary', 'block', 'blocker', 'border', 'bottom', 'branch', 'bridge',
  'browser', 'budget', 'buffer', 'build', 'bundle', 'button', 'cache', 'callback', 'cancel', 'canvas',
  'capacity', 'capture', 'category', 'cause', 'center', 'certificate', 'chain', 'challenge', 'change',
  'channel', 'check', 'checklist', 'checkpoint', 'choose', 'chunk', 'ciphertext', 'clean', 'clear', 'click',
  'client', 'close', 'cloud', 'cluster', 'codebase', 'collapse', 'collect', 'collection', 'color', 'column',
  'combine', 'command', 'comment', 'commit', 'common', 'compare', 'compatible', 'compile', 'complete',
  'component', 'compute', 'concept', 'condition', 'config', 'configuration', 'configure', 'confirm',
  'confirmation', 'conflict', 'connect', 'connection', 'consensus', 'consider', 'consistent', 'console',
  'constant', 'constraint', 'container', 'content', 'context', 'continue', 'contract', 'control', 'convert',
  'coordinate', 'copy', 'correct', 'cosmaxis', 'cost', 'could', 'counter', 'coverage', 'create', 'credential',
  'critical', 'cross', 'crypto', 'cryptography', 'current', 'cursor', 'custom', 'customer', 'cycle', 'daily',
  'dashboard', 'database', 'deadline', 'debug', 'decide', 'decision', 'decode', 'decrypt', 'default', 'defect',
  'define', 'definition', 'delay', 'delete', 'deliver', 'delivery', 'delta', 'dependency', 'deploy',
  'deployment', 'derive', 'describe', 'description', 'design', 'desktop', 'detail', 'detect', 'detection',
  'deterministic', 'develop', 'developer', 'device', 'dialog', 'diff', 'different', 'digest', 'direct',
  'direction', 'directory', 'disable', 'discover', 'dispatch', 'display', 'distributed', 'document', 'domain',
  'draft', 'drawer', 'driver', 'duplicate', 'duration', 'dynamic', 'earlier', 'early', 'editor', 'effect',
  'efficient', 'either', 'element', 'email', 'embed', 'enable', 'encode', 'encrypt', 'encrypted', 'encryption',
  'endpoint', 'enforce', 'engine', 'engineering', 'enough', 'ensure', 'enterprise', 'entity', 'entry',
  'environment', 'equal', 'error', 'escape', 'especially', 'essential', 'establish', 'estimate', 'evaluate',
  'event', 'eventually', 'every', 'everything', 'evidence', 'exact', 'example', 'exception', 'exchange',
  'exclude', 'execute', 'execution', 'executive', 'existing', 'expand', 'expect', 'expected', 'experience',
  'experiment', 'expire', 'explain', 'explicit', 'explore', 'export', 'expose', 'expression', 'extend',
  'extension', 'external', 'extract', 'fallback', 'failure', 'failover', 'faster', 'feature', 'feedback',
  'fetch', 'field', 'figure', 'filter', 'final', 'finalize', 'finding', 'finish', 'firebase', 'firestore',
  'first', 'fixed', 'flexible', 'flight', 'focus', 'folder', 'follow', 'footer', 'force', 'format',
  'forward', 'found', 'foundation', 'frame', 'framework', 'frequency', 'friday', 'frontend', 'function',
  'future', 'gateway', 'general', 'generate', 'generic', 'ghost', 'github', 'global', 'google', 'governance',
  'grammar', 'graph', 'group', 'growth', 'guard', 'guide', 'handle', 'handler', 'happen', 'hardware', 'header',
  'health', 'height', 'helper', 'hidden', 'hierarchy', 'highlight', 'history', 'horizontal', 'hostname',
  'however', 'hybrid', 'hydration', 'icon', 'idea', 'identify', 'identity', 'ignore', 'image', 'immediate',
  'immediately', 'impact', 'implement', 'implementation', 'import', 'important', 'improve', 'improvement',
  'inbox', 'include', 'incoming', 'increase', 'increment', 'index', 'indexed', 'indicator', 'individual',
  'inference', 'information', 'infrastructure', 'initial', 'initialize', 'inject', 'inline', 'input', 'insert',
  'inspect', 'install', 'instance', 'instant', 'instead', 'instruction', 'integrate', 'integration',
  'integrity', 'intelligence', 'interactive', 'interface', 'internal', 'interval', 'invalid', 'invoke',
  'isolate', 'isolation', 'issue', 'items', 'iterate', 'journey', 'kernel', 'keyboard', 'keyword', 'knowledge',
  'label', 'language', 'large', 'latency', 'later', 'latest', 'lattice', 'lattis', 'launch', 'layer', 'layout',
  'leader', 'learn', 'least', 'leave', 'ledger', 'legacy', 'length', 'level', 'library', 'lifecycle', 'light',
  'limit', 'limiter', 'linear', 'listen', 'listener', 'local', 'localhost', 'location', 'locked', 'logic',
  'login', 'lookup', 'machine', 'maintain', 'major', 'manage', 'management', 'manager', 'manifest', 'manual',
  'mapping', 'margin', 'markdown', 'market', 'master', 'match', 'matching', 'matrix', 'maximum', 'maybe',
  'measure', 'mechanism', 'media', 'medium', 'meeting', 'member', 'memory', 'merge', 'merkle', 'message',
  'metadata', 'meter', 'metering', 'method', 'metric', 'micro', 'middleware', 'migrate', 'migration',
  'milestone', 'minimal', 'minimum', 'minute', 'mirror', 'missing', 'mobile', 'modal', 'model', 'modern',
  'modify', 'module', 'monday', 'monitor', 'monitoring', 'month', 'morning', 'motion', 'mount', 'multiple',
  'mutation', 'namespace', 'native', 'natural', 'navigate', 'navigation', 'nearby', 'necessary', 'needed',
  'nested', 'network', 'neural', 'never', 'newsletter', 'normal', 'normalize', 'notes', 'nothing', 'notice',
  'notification', 'notify', 'number', 'object', 'observe', 'offline', 'offset', 'omniroute', 'onboarding',
  'openai', 'openrouter', 'operate', 'operation', 'operator', 'optimize', 'optimization', 'option', 'optional',
  'order', 'organization', 'organize', 'origin', 'other', 'otherwise', 'outcome', 'outline', 'output',
  'outside', 'overall', 'overflow', 'overhead', 'overlap', 'overlay', 'override', 'overview', 'owner',
  'package', 'packet', 'padding', 'panel', 'parallel', 'parameter', 'parent', 'parse', 'parser', 'partial',
  'partition', 'partner', 'password', 'patch', 'pattern', 'payload', 'paymaster', 'payment', 'pending',
  'people', 'percent', 'perform', 'performance', 'period', 'permission', 'persist', 'persistence', 'personal',
  'phase', 'phrase', 'pipeline', 'pixel', 'place', 'placeholder', 'platform', 'playback', 'please', 'plugin',
  'pointer', 'policy', 'polish', 'polling', 'portal', 'portfolio', 'position', 'possible', 'post-quantum',
  'postgres', 'postgresql', 'potential', 'power', 'practice', 'precision', 'predict', 'prefix', 'prepare',
  'presence', 'present', 'preserve', 'preset', 'press', 'prevent', 'preview', 'previous', 'price', 'primary',
  'principal', 'print', 'priority', 'privacy', 'private', 'problem', 'process', 'processing', 'product',
  'production', 'profile', 'progress', 'project', 'promise', 'prompt', 'proof', 'property', 'proposal',
  'propose', 'protect', 'protection', 'protocol', 'prototype', 'provide', 'provider', 'provision', 'proxy',
  'public', 'publish', 'pulse', 'purpose', 'push', 'quality', 'quantum', 'quarter', 'query', 'question',
  'queue', 'quick', 'quickly', 'quiet', 'quota', 'random', 'range', 'ranking', 'rapid', 'ratio', 'reach',
  'react', 'reader', 'ready', 'realtime', 'reason', 'rebuild', 'recap', 'receive', 'recent', 'recently',
  'recommend', 'recommendation', 'record', 'recover', 'recovery', 'redirect', 'reduce', 'refactor',
  'reference', 'refine', 'refinement', 'refresh', 'region', 'regional', 'register', 'registry', 'regular',
  'reject', 'related', 'relation', 'relative', 'relay', 'release', 'relevant', 'reliable', 'reload', 'remain',
  'remaining', 'remember', 'reminder', 'remote', 'remove', 'rename', 'render', 'renderer', 'repeat', 'replace',
  'replica', 'replication', 'reply', 'report', 'repository', 'request', 'require', 'required', 'requirement',
  'requirements', 'research', 'reserve', 'reset', 'resize', 'resolve', 'resolved', 'resource', 'respond',
  'response', 'responsive', 'restart', 'restore', 'result', 'resume', 'retain', 'retention', 'retry', 'return',
  'review', 'reviewer', 'revoke', 'rewrite', 'rhythm', 'right', 'roadmap', 'robust', 'rollback', 'rotate',
  'rotation', 'route', 'router', 'routing', 'runtime', 'safety', 'sample', 'sandbox', 'saturday', 'saturation',
  'saved', 'saving', 'scalable', 'scale', 'scaling', 'scanner', 'scenario', 'schedule', 'schema', 'scheme',
  'scope', 'score', 'screen', 'screenshot', 'script', 'scroll', 'sealed', 'sealing', 'search', 'second',
  'secondary', 'secret', 'section', 'secure', 'security', 'segment', 'select', 'selected', 'selection',
  'selector', 'semantic', 'sender', 'sensitive', 'separate', 'sepolia', 'sequence', 'serial', 'series',
  'server', 'service', 'session', 'setting', 'settings', 'setup', 'several', 'severity', 'shadow', 'shard',
  'share', 'shared', 'sharing', 'sheet', 'shell', 'shield', 'shielded', 'shift', 'short', 'shortcut', 'should',
  'sidebar', 'signal', 'signature', 'signed', 'signer', 'silent', 'similar', 'simple', 'simplify', 'simulate',
  'since', 'single', 'skeleton', 'skill', 'slice', 'slide', 'sliding', 'small', 'smart', 'smooth', 'snapshot',
  'snippet', 'socket', 'software', 'solid', 'solution', 'solve', 'something', 'sometimes', 'source', 'space',
  'spacing', 'sparkline', 'spatial', 'special', 'specific', 'specification', 'speed', 'spell', 'split',
  'sponsor', 'sponsored', 'sprint', 'square', 'stable', 'stack', 'stage', 'stake', 'staked', 'stale',
  'standard', 'starknet', 'start', 'started', 'startup', 'state', 'statement', 'static', 'station', 'status',
  'sticky', 'storage', 'store', 'strategy', 'stream', 'streaming', 'strict', 'string', 'strip', 'strong',
  'struct', 'structure', 'studio', 'style', 'styling', 'submit', 'subscribe', 'subscription', 'subset',
  'subtle', 'success', 'successful', 'suffix', 'suggest', 'suggested', 'suggestion', 'suite', 'summary',
  'summarize', 'sunday', 'super', 'support', 'supported', 'surface', 'surgical', 'switch', 'symbol', 'sync',
  'synced', 'synchronization', 'synchronize', 'syntax', 'system', 'table', 'tablet', 'tabular', 'target',
  'tasks', 'telemetry', 'template', 'temporary', 'tenant', 'terminal', 'terminate', 'terms', 'testing',
  'testnet', 'textarea', 'thanks', 'theme', 'there', 'therefore', 'these', 'thing', 'think', 'thinking',
  'third', 'those', 'though', 'thought', 'thread', 'threshold', 'through', 'throughput', 'thursday', 'ticket',
  'timeline', 'timeout', 'timestamp', 'title', 'today', 'together', 'toggle', 'token', 'tokenize', 'tokens',
  'tomorrow', 'toolbar', 'tooling', 'tooltip', 'topic', 'total', 'touch', 'toward', 'trace', 'track',
  'tracker', 'tracking', 'traffic', 'transaction', 'transfer', 'transform', 'transition', 'translate',
  'transparent', 'transport', 'triage', 'trigger', 'trust', 'trusted', 'tuesday', 'tunnel', 'typing',
  'typescript', 'typography', 'ultra', 'unable', 'uncategorized', 'under', 'understand', 'unfinished',
  'unified', 'unique', 'universal', 'unknown', 'unless', 'unlock', 'unorganized', 'unsealed', 'unshield',
  'until', 'untrusted', 'update', 'updated', 'upgrade', 'upload', 'upstream', 'urgent', 'usage', 'useful',
  'user', 'users', 'using', 'utility', 'utilize', 'valid', 'validate', 'validation', 'value', 'values',
  'variable', 'variant', 'vault', 'vector', 'vendor', 'verify', 'verified', 'verification', 'version',
  'vertical', 'video', 'viewer', 'viewport', 'virtual', 'visible', 'visual', 'volume', 'waiting', 'wallet',
  'warning', 'watch', 'website', 'websocket', 'wednesday', 'weekly', 'weight', 'weighting', 'welcome', 'where',
  'whether', 'which', 'while', 'white', 'whole', 'width', 'window', 'windows', 'within', 'without', 'words',
  'worker', 'workflow', 'working', 'workspace', 'wrapper', 'write', 'writing', 'written', 'wrong', 'yesterday',
  'yield', 'zero', 'zeroize',
];

const CURATED_BIGRAMS: Record<string, string[]> = {
  action: ['items', 'plan', 'required'],
  ai: ['review', 'proposal', 'summary', 'engine'],
  api: ['endpoint', 'latency', 'gateway', 'token', 'key'],
  because: ['we need to', 'it keeps', 'the server', 'of'],
  before: ['Friday', 'release', 'deployment', 'merging'],
  check: ['with', 'status', 'before', 'integrity', 'logs'],
  core: ['engine', 'architecture', 'workflow'],
  cross: ['platform', 'device', 'region', 'sync'],
  data: ['protection', 'integrity', 'pipeline', 'sync'],
  draft: ['proposal', 'summary', 'checklist'],
  ensure: ['that', 'strict', 'zero-knowledge', 'sub-120ms'],
  follow: ['up with', 'through', 'checklist'],
  for: ['production', 'security', 'testing', 'review'],
  from: ['the', 'local', 'PostgreSQL', 'Starknet'],
  in: ['order to', 'production', 'the workspace', 'parallel'],
  is: ['ready', 'configured', 'encrypted', 'verified'],
  keep: ['latency under', 'keys local', 'it concise'],
  key: ['decisions', 'rotation', 'takeaways', 'milestones'],
  lets: ['review', 'verify', 'ship', 'test'],
  "let's": ['review', 'verify', 'ship', 'test'],
  low: ['latency', 'overhead', 'memory'],
  make: ['sure that', 'it faster', 'a checklist'],
  merkle: ['root', 'proof', 'batch', 'anchor'],
  must: ['be verified', 'stay local', 'pass'],
  need: ['to verify', 'to review', 'to update', 'approval'],
  next: ['steps', 'milestone', 'sprint', 'release'],
  open: ['questions', 'tasks', 'blockers', 'items'],
  please: ['review', 'confirm', 'update', 'verify'],
  post: ['quantum', 'mortem', 'release'],
  prepare: ['next steps', 'the release', 'a summary'],
  review: ['inbox', 'checklist', 'proposal', 'notes'],
  rust: ['core', 'engine', 'bindings', 'wasm'],
  security: ['audit', 'rules', 'vault', 'proof'],
  share: ['with OTP', 'link', 'summary'],
  should: ['be verified', 'stay under', 'automatically', 'support'],
  starknet: ['Sepolia', 'proof', 'paymaster', 'session', 'STRK'],
  sync: ['across devices', 'notes', 'latency', 'status'],
  that: ['we can', 'supports', 'works', 'stays'],
  the: ['architecture', 'timeline', 'workspace', 'endpoint'],
  to: ['verify', 'ensure', 'improve', 'support', 'deploy'],
  use: ['ML-KEM-768', 'OmniRoute', 'PostgreSQL', 'Tab'],
  we: ['should', 'need to', 'must', 'can'],
  will: ['automatically', 'verify', 'sync', 'persist'],
  with: ['zero latency', 'ML-KEM-768', 'custom instructions', 'OTP'],
  zero: ['latency', 'knowledge', 'trust', 'overlap'],
};

const CURATED_PHRASE_TRIGGERS: Array<{ pattern: RegExp; completions: string[] }> = [
  { pattern: /(?:^|\n)-\s*\[\s\]\s+$/, completions: ['Review ', 'Verify ', 'Deploy ', 'Update '] },
  { pattern: /(?:^|\n)##\s+$/, completions: ['Key Decisions', 'Next Steps', 'Open Questions', 'Action Items'] },
  { pattern: /\bmake sure\s+$/i, completions: ['that ', 'latency stays under 120ms', 'all tests pass'] },
  { pattern: /\bneed to\s+$/i, completions: ['verify ', 'update ', 'review ', 'deploy '] },
  { pattern: /\bin order\s+$/i, completions: ['to '] },
  { pattern: /\bfollow up\s+$/i, completions: ['with ', 'before Friday'] },
  { pattern: /\bwe should\s+$/i, completions: ['verify ', 'review ', 'keep ', 'enable '] },
];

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
    return Array.from(tagCounts.entries())
      .filter(([tag]) => tag.startsWith(tagPrefix) && tag !== tagPrefix)
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, maxResults)
      .map(([tag]) => ({
        word: `#${tag}`,
        label: `#${tag}`,
        kind: 'tag' as const,
      }));
  }

  // 2. Context-aware multi-word phrase triggers (Cursor-style line & phrase continuations)
  for (const trigger of CURATED_PHRASE_TRIGGERS) {
    if (trigger.pattern.test(beforeCursor)) {
      return trigger.completions.slice(0, maxResults).map((phrase) => ({
        word: phrase.trimEnd(),
        label: phrase.trimEnd(),
        kind: 'next' as const,
      }));
    }
  }

  // Build workspace frequency and bigram maps quickly (sub-ms)
  const wordFreq = new Map<string, number>();
  const bigrams = new Map<string, Map<string, number>>();

  for (const w of BASE_VOCABULARY) {
    wordFreq.set(w, 2);
  }

  // Also learn directly from the current document being edited!
  const currentDocTokens = tokenizeWords(text);
  for (let i = 0; i < currentDocTokens.length; i++) {
    const tok = currentDocTokens[i];
    wordFreq.set(tok, (wordFreq.get(tok) ?? 0) + 4);
    if (i + 1 < currentDocTokens.length) {
      const nextTok = currentDocTokens[i + 1];
      if (!bigrams.has(tok)) bigrams.set(tok, new Map());
      const map = bigrams.get(tok)!;
      map.set(nextTok, (map.get(nextTok) ?? 0) + 2);
    }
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

  // 3. Prefix completion when cursor is at the end of a word of length >= 2
  const wordMatch = beforeCursor.match(/(?:^|[\s([{-])([a-zA-Z][a-zA-Z0-9\-']{1,24})$/);
  if (wordMatch) {
    const rawPrefix = wordMatch[1];
    const prefix = rawPrefix.toLowerCase();
    const isCapitalized = rawPrefix[0] >= 'A' && rawPrefix[0] <= 'Z';

    // Also look at the previous word to boost contextually matching completions!
    const beforeWord = beforeCursor.slice(0, beforeCursor.length - rawPrefix.length);
    const prevWordMatch = beforeWord.match(/([a-zA-Z][a-zA-Z0-9\-']{1,24})\s+$/);
    const prevWord = prevWordMatch ? prevWordMatch[1].toLowerCase() : null;
    const prevBigrams = prevWord ? bigrams.get(prevWord) : undefined;
    const prevCurated = prevWord ? CURATED_BIGRAMS[prevWord] : undefined;

    const scored = Array.from(wordFreq.entries())
      .filter(([word]) => word.startsWith(prefix) && word !== prefix && word.length > prefix.length)
      .map(([word, baseScore]) => {
        let score = baseScore;
        if (prevBigrams?.has(word)) {
          score += (prevBigrams.get(word) ?? 0) * 12;
        }
        if (prevCurated?.some((c) => c.toLowerCase().startsWith(word))) {
          score += 18;
        }
        return [word, score] as const;
      })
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

    return scored;
  }

  // 4. Next-word / phrase suggestion when cursor is right after a single trailing space
  const prevWordMatch = beforeCursor.match(/([a-zA-Z][a-zA-Z0-9\-']{1,24}) $/);
  if (prevWordMatch) {
    const prev = prevWordMatch[1].toLowerCase();
    const scores = new Map<string, number>();

    const curated = CURATED_BIGRAMS[prev];
    if (curated) {
      curated.forEach((w, idx) => scores.set(w, (scores.get(w) ?? 0) + (14 - idx * 2)));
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

/**
 * Computes Cursor-style inline ghost text suffix right at the cursor position.
 * Returns null if the cursor is mid-word (followed by non-whitespace text on the same line)
 * so ghost text NEVER collides with existing text to the right.
 */
export function computeInlineGhostCompletion(
  text: string,
  cursorPos: number,
  notes: Note[],
  selectedIndex = 0
): InlineGhostCompletion | null {
  const safePos = Math.max(0, Math.min(cursorPos, text.length));
  const before = text.slice(0, safePos);
  const after = text.slice(safePos);

  // Only show inline ghost text at end of line / before newline or EOF (exact Cursor behavior)
  if (after.length > 0 && after[0] !== '\n') {
    return null;
  }

  const suggestions = getWordSuggestions(text, safePos, notes, 5);
  if (suggestions.length === 0) return null;

  const idx = ((selectedIndex % suggestions.length) + suggestions.length) % suggestions.length;
  const suggestion = suggestions[idx];

  let suffix = '';
  if (suggestion.kind === 'tag') {
    const m = before.match(/(?:^|\s)(#[a-z0-9\-_]*)$/i);
    if (!m) return null;
    const typed = m[1];
    if (!suggestion.word.toLowerCase().startsWith(typed.toLowerCase())) return null;
    suffix = suggestion.word.slice(typed.length);
  } else if (suggestion.kind === 'completion') {
    const m = before.match(/(?:^|[\s([{-])([a-zA-Z][a-zA-Z0-9\-']{1,24})$/);
    if (!m) return null;
    const typed = m[1];
    if (!suggestion.word.toLowerCase().startsWith(typed.toLowerCase())) return null;
    suffix = suggestion.word.slice(typed.length);
  } else {
    suffix = suggestion.word;
  }

  if (!suffix) return null;

  return {
    suffix,
    suggestion,
    alternatives: suggestions,
  };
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
    const replaced = before.replace(/(^|[\s([{-])[a-zA-Z][a-zA-Z0-9\-']{1,24}$/, `$1${suggestion.word} `);
    return {
      nextText: replaced + after,
      nextCursorPos: replaced.length,
    };
  }

  // Next-word / phrase insertion
  const needsSpace = !suggestion.word.endsWith(' ');
  const inserted = `${before}${suggestion.word}${needsSpace ? ' ' : ''}`;
  return {
    nextText: inserted + after,
    nextCursorPos: inserted.length,
  };
}
