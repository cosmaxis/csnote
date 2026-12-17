export type DetectedLanguage =
  | 'typescript'
  | 'javascript'
  | 'rust'
  | 'cairo'
  | 'python'
  | 'sql'
  | 'go'
  | 'bash'
  | 'json'
  | 'yaml'
  | 'html'
  | 'css'
  | 'cpp'
  | 'plaintext';

export const ALL_CODE_LANGUAGES: Array<{ id: DetectedLanguage; label: string }> = [
  { id: 'typescript', label: 'TypeScript' },
  { id: 'javascript', label: 'JavaScript' },
  { id: 'rust', label: 'Rust' },
  { id: 'cairo', label: 'Cairo (Starknet)' },
  { id: 'python', label: 'Python' },
  { id: 'sql', label: 'SQL' },
  { id: 'go', label: 'Go' },
  { id: 'bash', label: 'Bash / Shell' },
  { id: 'json', label: 'JSON' },
  { id: 'yaml', label: 'YAML' },
  { id: 'html', label: 'HTML / JSX' },
  { id: 'css', label: 'CSS' },
  { id: 'cpp', label: 'C / C++' },
  { id: 'plaintext', label: 'Plain Text' },
];

export interface DocumentBlock {
  id: string;
  kind: 'prose' | 'code';
  content: string;
  language: DetectedLanguage;
  confidence: number; // 0..1
  fenced: boolean;
  startLine: number;
  endLine: number;
}

export interface CodeToken {
  type: 'keyword' | 'string' | 'comment' | 'number' | 'type' | 'operator' | 'plain';
  value: string;
}

const FENCE_LANG_ALIASES: Record<string, DetectedLanguage> = {
  ts: 'typescript',
  tsx: 'typescript',
  typescript: 'typescript',
  js: 'javascript',
  jsx: 'javascript',
  javascript: 'javascript',
  rs: 'rust',
  rust: 'rust',
  cairo: 'cairo',
  py: 'python',
  python: 'python',
  sql: 'sql',
  postgres: 'sql',
  postgresql: 'sql',
  go: 'go',
  golang: 'go',
  sh: 'bash',
  bash: 'bash',
  zsh: 'bash',
  shell: 'bash',
  json: 'json',
  yml: 'yaml',
  yaml: 'yaml',
  html: 'html',
  xml: 'html',
  svg: 'html',
  css: 'css',
  scss: 'css',
  c: 'cpp',
  cpp: 'cpp',
  'c++': 'cpp',
  text: 'plaintext',
  txt: 'plaintext',
};

interface LanguageRule {
  lang: DetectedLanguage;
  patterns: Array<{ re: RegExp; weight: number }>;
}

const LANGUAGE_RULES: LanguageRule[] = [
  {
    lang: 'cairo',
    patterns: [
      { re: /#\[starknet::(contract|interface|embeddable)\]/, weight: 8 },
      { re: /\bfelt252\b|\bContractAddress\b|\bStoragePointerReadAccess\b/, weight: 5 },
      { re: /#\[storage\]|#\[event\]|#\[external\(v0\)\]/, weight: 6 },
      { re: /\bref\s+self:\s*ContractState\b/, weight: 7 },
    ],
  },
  {
    lang: 'rust',
    patterns: [
      { re: /\b(pub\s+)?fn\s+[a-z_][a-z0-9_]*\s*(<[^>]+>)?\s*\(/, weight: 4.5 },
      { re: /\blet\s+mut\s+\w+/, weight: 4.5 },
      { re: /\b(pub\s+)?(struct|enum|trait|impl)\s+[A-Z]\w*/, weight: 4.5 },
      { re: /\b(Result|Option|Vec|HashMap|Arc|Mutex)<[^>]+>/, weight: 3.5 },
      { re: /#\[derive\(|println!\(|vec!\[|::new\(/, weight: 4.5 },
      { re: /\buse\s+[a-z_][a-z0-9_]*::/, weight: 4 },
      { re: /\bmatch\s+\w+\s*\{/, weight: 3.5 },
      { re: /->\s*(Result|Option|Self|usize|u64|u32|i32|bool|String|&str)/, weight: 4 },
    ],
  },
  {
    lang: 'typescript',
    patterns: [
      { re: /\b(export\s+)?(interface|type)\s+[A-Z]\w*\s*(=|\{)/, weight: 5 },
      { re: /:\s*(string|number|boolean|unknown|void|Promise<|Record<|Array<)/, weight: 4 },
      { re: /\bimport\s+[\s\S]{1,80}\s+from\s+['"][^'"]+['"]/, weight: 3.5 },
      { re: /\bexport\s+(async\s+)?(function|const|class)\s+/, weight: 3.5 },
      { re: /\b(const|let)\s+\w+\s*:\s*[A-Z]\w*/, weight: 3.5 },
      { re: /=>\s*\{/, weight: 2 },
    ],
  },
  {
    lang: 'javascript',
    patterns: [
      { re: /\b(const|let|var)\s+[a-zA-Z_$][\w$]*\s*=/, weight: 2.5 },
      { re: /\bfunction\s+[a-zA-Z_$][\w$]*\s*\(/, weight: 3 },
      { re: /\bconsole\.(log|error|warn)\(/, weight: 3 },
      { re: /\b(async\s+function|await\s+fetch\(|module\.exports|require\()/, weight: 3.5 },
      { re: /=>\s*[\{(]/, weight: 2 },
      { re: /document\.(querySelector|getElementById)|window\./, weight: 3 },
    ],
  },
  {
    lang: 'python',
    patterns: [
      { re: /^\s*(async\s+)?def\s+[a-z_]\w*\s*\([^)]*\)\s*(->\s*[\w\[\], ]+)?:/m, weight: 5.5 },
      { re: /^\s*class\s+[A-Z]\w*(\([^)]*\))?:/m, weight: 4.5 },
      { re: /^\s*from\s+[\w.]+\s+import\s+/m, weight: 4.5 },
      { re: /\b(elif\s+.+:|self\.\w+|__init__|None|True|False)\b/, weight: 3 },
      { re: /^\s*@[a-z_][\w.]*(\([^)]*\))?\s*$/m, weight: 2.5 },
      { re: /\bprint\s*\(/, weight: 2.5 },
    ],
  },
  {
    lang: 'sql',
    patterns: [
      { re: /\bSELECT\b[\s\S]{1,120}\bFROM\b/i, weight: 5.5 },
      { re: /\b(CREATE\s+TABLE|ALTER\s+TABLE|INSERT\s+INTO|UPDATE\s+\w+\s+SET|DELETE\s+FROM)\b/i, weight: 5.5 },
      { re: /\b(INNER\s+JOIN|LEFT\s+JOIN|GROUP\s+BY|ORDER\s+BY|HAVING|WHERE)\b/i, weight: 3 },
      { re: /\bWITH\s+[a-z_]\w*\s+AS\s*\(/i, weight: 4.5 },
      { re: /\b(PRIMARY\s+KEY|FOREIGN\s+KEY|REFERENCES|SERIAL|JSONB|TIMESTAMP)\b/i, weight: 3.5 },
    ],
  },
  {
    lang: 'go',
    patterns: [
      { re: /^\s*package\s+[a-z_]\w*\s*$/m, weight: 5.5 },
      { re: /\bfunc\s+(\([^)]+\)\s+)?[A-Za-z_]\w*\s*\(/, weight: 5 },
      { re: /:=/, weight: 3.5 },
      { re: /\bfmt\.(Print|Println|Printf|Errorf)\(/, weight: 4.5 },
      { re: /\b(defer|chan|go\s+func|err\s*!=\s*nil)\b/, weight: 4 },
    ],
  },
  {
    lang: 'bash',
    patterns: [
      { re: /^#!\/(usr\/bin\/env\s+)?(ba|z)?sh/m, weight: 7 },
      { re: /^\s*(\$\s+)?(curl|git|docker|kubectl|npm|npx|pnpm|yarn|cargo|rustc|lattis|ssh|chmod|grep|awk|sed|export|mkdir|rm\s+-rf)\s+/m, weight: 4 },
      { re: /\s--[a-z0-9-]+(=|\s|$)/, weight: 1.8 },
      { re: /\s\|\s*(grep|jq|head|tail|awk|sed|wc|sort)\b/, weight: 3.5 },
      { re: /\\\s*$/m, weight: 1.5 },
    ],
  },
  {
    lang: 'html',
    patterns: [
      { re: /<!DOCTYPE\s+html>/i, weight: 7 },
      { re: /<(div|span|section|header|main|nav|button|form|input|svg|path|html|body|head)\b[^>]*>/i, weight: 4 },
      { re: /<\/(div|span|section|header|main|button|form|svg|html|body)>/i, weight: 4 },
    ],
  },
  {
    lang: 'css',
    patterns: [
      { re: /^\s*(\.|#|@media|:root)[a-zA-Z0-9_-]*[^{]*\{/m, weight: 4.5 },
      { re: /\b(display|grid-template|flex-direction|background-color|border-radius|padding|margin)\s*:\s*[^;]+;/, weight: 3.5 },
      { re: /--[a-z0-9-]+\s*:\s*[^;]+;/, weight: 3.5 },
    ],
  },
  {
    lang: 'cpp',
    patterns: [
      { re: /^\s*#include\s+[<"][^>"]+[>"]/m, weight: 6 },
      { re: /\bstd::(vector|string|cout|cin|unique_ptr|shared_ptr|map)\b/, weight: 5 },
      { re: /\bint\s+main\s*\([^)]*\)\s*\{/, weight: 5 },
    ],
  },
  {
    lang: 'yaml',
    patterns: [
      { re: /^\s*(apiVersion|kind|metadata|services|version|dependencies):/m, weight: 5 },
      { re: /^[a-zA-Z_][\w-]*:\s*\n(\s{2,}[a-zA-Z_-][\w-]*:|\s{2,}-\s+)/m, weight: 4 },
    ],
  },
];

function tryDetectJson(text: string): boolean {
  const trimmed = text.trim();
  if (
    !(trimmed.startsWith('{') && trimmed.endsWith('}')) &&
    !(trimmed.startsWith('[') && trimmed.endsWith(']'))
  ) {
    return false;
  }
  if (!trimmed.includes(':') && !trimmed.includes('"')) return false;
  try {
    const parsed = JSON.parse(trimmed);
    return typeof parsed === 'object' && parsed !== null;
  } catch {
    return false;
  }
}

export function detectCodeLanguage(snippet: string): {
  language: DetectedLanguage;
  confidence: number;
  isCode: boolean;
} {
  const trimmed = snippet.trim();
  if (!trimmed) {
    return { language: 'plaintext', confidence: 0, isCode: false };
  }

  // Exact JSON check first
  if (tryDetectJson(trimmed)) {
    return { language: 'json', confidence: 0.98, isCode: true };
  }

  let bestLang: DetectedLanguage = 'plaintext';
  let bestScore = 0;

  for (const rule of LANGUAGE_RULES) {
    let score = 0;
    for (const { re, weight } of rule.patterns) {
      if (re.test(trimmed)) {
        score += weight;
      }
    }
    if (score > bestScore) {
      bestScore = score;
      bestLang = rule.lang;
    }
  }

  // Secondary structural code signals (brackets, semicolons, indentation, arrows)
  const lines = trimmed.split('\n');
  let structuralSignals = 0;
  for (const line of lines) {
    const t = line.trim();
    if (!t) continue;
    if (/[;{}]\s*$/.test(t)) structuralSignals += 0.8;
    if (/^\s*(import|export|const|let|fn|def|func|SELECT|WITH|CREATE|return|if\s*\(|for\s*\(|while\s*\()/.test(t)) {
      structuralSignals += 1.0;
    }
    if (/^\s*(\/\/|#|\/\*|--\s)/.test(t)) structuralSignals += 0.4;
  }

  // Avoid false positives on normal Markdown checklists or regular English sentences
  const checklistCount = lines.filter((l) => /^\s*-\s*\[[ xX]\]\s+/.test(l)).length;
  if (checklistCount >= Math.max(1, Math.ceil(lines.length * 0.4))) {
    return { language: 'plaintext', confidence: 0, isCode: false };
  }

  // Single short sentence without strong code tokens is prose
  if (lines.length === 1 && bestScore < 4.5) {
    return { language: 'plaintext', confidence: 0, isCode: false };
  }

  const combinedScore = bestScore + Math.min(3, structuralSignals * 0.4);
  const isCode = bestScore >= 4.0 || (bestScore >= 3.0 && structuralSignals >= 2.2);
  const confidence = isCode ? Math.min(0.99, Number((combinedScore / 11).toFixed(2))) : 0;

  return {
    language: isCode ? bestLang : 'plaintext',
    confidence,
    isCode,
  };
}

function isLikelyCodeLine(line: string): boolean {
  const t = line.trim();
  if (!t) return false;
  if (/^\s*-\s*\[[ xX]\]\s+/.test(line)) return false;
  if (/^#{1,6}\s+[A-Z]/.test(t) && !t.startsWith('#include') && !t.startsWith('#[') && !t.startsWith('#!')) {
    return false;
  }
  if (/^\s*(import|export|const|let|var|function|interface|type|class|fn|pub\s+|struct|enum|impl|use\s+\w+::|def\s+|from\s+\w+\s+import|package\s+|func\s+|#include|#\[|<!DOCTYPE|SELECT\b|WITH\b|CREATE\s+TABLE|INSERT\s+INTO|\$\s+\w+|curl\s+|git\s+|docker\s+|cargo\s+|lattis\s+|npm\s+)/i.test(t)) {
    return true;
  }
  if (/^\s{2,}(\S+.*)$/.test(line) && /[{};:=<>()\[\]]/.test(t)) {
    return true;
  }
  if (/[;{}]\s*$/.test(t) && !/^[A-Z][a-z]+(\s+[a-z]+){4,}\.$/.test(t)) {
    return true;
  }
  if (/^[\}\]\)]+[;,]?$/.test(t)) {
    return true;
  }
  if (/^\s*\/\/|^\s*\/\*|^\s*\*\/|^\s*--\s/.test(line)) {
    return true;
  }
  return false;
}

/**
 * Parses raw note content into prose and auto-detected code blocks.
 * Works seamlessly BOTH with traditional ``` fences AND with zero-fence raw code pasted anywhere.
 */
export function parseNoteBlocksAuto(content: string): DocumentBlock[] {
  if (!content.trim()) return [];

  const lines = content.split('\n');
  const blocks: DocumentBlock[] = [];
  let blockIdx = 0;

  let i = 0;
  let proseBuffer: string[] = [];
  let proseStart = 0;

  const flushProse = (endLine: number) => {
    const joined = proseBuffer.join('\n').trim();
    if (joined) {
      blocks.push({
        id: `blk-${blockIdx++}`,
        kind: 'prose',
        content: joined,
        language: 'plaintext',
        confidence: 1,
        fenced: false,
        startLine: proseStart,
        endLine,
      });
    }
    proseBuffer = [];
  };

  while (i < lines.length) {
    const line = lines[i];
    const fenceMatch = line.match(/^\s*```([a-zA-Z0-9_+-]*)\s*$/);

    // 1. Traditional fenced block
    if (fenceMatch) {
      flushProse(i - 1);
      const startLine = i;
      const hint = fenceMatch[1].toLowerCase();
      i++;
      const codeLines: string[] = [];
      while (i < lines.length && !/^\s*```\s*$/.test(lines[i])) {
        codeLines.push(lines[i]);
        i++;
      }
      const codeText = codeLines.join('\n');
      const auto = detectCodeLanguage(codeText);
      const lang = FENCE_LANG_ALIASES[hint] || (auto.isCode ? auto.language : 'plaintext');
      blocks.push({
        id: `blk-${blockIdx++}`,
        kind: 'code',
        content: codeText,
        language: lang,
        confidence: FENCE_LANG_ALIASES[hint] ? 1 : Math.max(0.85, auto.confidence),
        fenced: true,
        startLine,
        endLine: i,
      });
      i++; // consume closing ```
      proseStart = i;
      continue;
    }

    // 2. Auto-detect fence-free contiguous code segment (no ``` needed!)
    if (isLikelyCodeLine(line)) {
      const startLine = i;
      const candidateLines: string[] = [];
      let j = i;

      while (j < lines.length) {
        const cur = lines[j];
        if (/^\s*```/.test(cur)) break;

        if (cur.trim() === '') {
          // Allow single blank line inside a code block if the next non-blank line is also code
          let k = j + 1;
          while (k < lines.length && lines[k].trim() === '') k++;
          if (k < lines.length && k - j <= 2 && isLikelyCodeLine(lines[k])) {
            candidateLines.push(cur);
            j++;
            continue;
          }
          break;
        }

        // Continue collecting lines that look like code OR belong inside an open indented/brace block
        const prevOpenBraces =
          (candidateLines.join('\n').match(/\{/g)?.length ?? 0) -
          (candidateLines.join('\n').match(/\}/g)?.length ?? 0);
        const prevOpenParens =
          (candidateLines.join('\n').match(/\(/g)?.length ?? 0) -
          (candidateLines.join('\n').match(/\)/g)?.length ?? 0);

        if (
          isLikelyCodeLine(cur) ||
          prevOpenBraces > 0 ||
          prevOpenParens > 0 ||
          /^\s{2,}\S/.test(cur)
        ) {
          candidateLines.push(cur);
          j++;
        } else {
          break;
        }
      }

      // Trim trailing blank lines from candidate
      while (candidateLines.length > 0 && candidateLines[candidateLines.length - 1].trim() === '') {
        candidateLines.pop();
        j--;
      }

      const candidateText = candidateLines.join('\n');
      const detected = detectCodeLanguage(candidateText);

      if (detected.isCode) {
        flushProse(startLine - 1);
        blocks.push({
          id: `blk-${blockIdx++}`,
          kind: 'code',
          content: candidateText,
          language: detected.language,
          confidence: detected.confidence,
          fenced: false,
          startLine,
          endLine: startLine + candidateLines.length - 1,
        });
        i = startLine + candidateLines.length;
        proseStart = i;
        continue;
      }
    }

    if (proseBuffer.length === 0) {
      proseStart = i;
    }
    proseBuffer.push(line);
    i++;
  }

  flushProse(lines.length - 1);
  return blocks;
}

const KEYWORDS_BY_LANG: Record<string, Set<string>> = {
  common: new Set([
    'import', 'export', 'from', 'const', 'let', 'var', 'function', 'return', 'async', 'await',
    'if', 'else', 'elif', 'for', 'while', 'match', 'switch', 'case', 'break', 'continue',
    'class', 'interface', 'type', 'enum', 'struct', 'trait', 'impl', 'pub', 'fn', 'mut', 'use',
    'mod', 'ref', 'def', 'self', 'pass', 'with', 'as', 'try', 'catch', 'finally', 'throw',
    'new', 'true', 'false', 'null', 'undefined', 'None', 'True', 'False', 'package', 'func',
    'defer', 'chan', 'go', 'SELECT', 'FROM', 'WHERE', 'JOIN', 'INNER', 'LEFT', 'RIGHT', 'GROUP',
    'ORDER', 'BY', 'HAVING', 'LIMIT', 'WITH', 'AS', 'CREATE', 'TABLE', 'INSERT', 'INTO', 'VALUES',
    'UPDATE', 'SET', 'DELETE', 'AND', 'OR', 'NOT', 'IN', 'ON', 'DISTINCT', 'DESC', 'ASC',
    'select', 'from', 'where', 'join', 'group', 'order', 'by', 'limit', 'with', 'as',
  ]),
};

/**
 * Lightweight, XSS-safe tokenizer returning plain token arrays for React rendering.
 * Never outputs raw HTML strings.
 */
export function tokenizeCode(code: string, _lang: DetectedLanguage): CodeToken[] {
  const tokens: CodeToken[] = [];
  const tokenRegex =
    /(\/\/[^\n]*|#[^\n]*|--[^\n]*|\/\*[\s\S]*?\*\/|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|\b\d+(?:\.\d+)?\b|\b[A-Z][A-Za-z0-9_]*\b|\b[a-zA-Z_][a-zA-Z0-9_]*\b)/g;

  let lastIdx = 0;
  let match: RegExpExecArray | null;

  while ((match = tokenRegex.exec(code)) !== null) {
    if (match.index > lastIdx) {
      tokens.push({ type: 'plain', value: code.slice(lastIdx, match.index) });
    }
    const val = match[0];
    if (val.startsWith('//') || val.startsWith('/*') || val.startsWith('--') || (val.startsWith('#') && !val.startsWith('#['))) {
      tokens.push({ type: 'comment', value: val });
    } else if (val.startsWith('"') || val.startsWith("'") || val.startsWith('`')) {
      tokens.push({ type: 'string', value: val });
    } else if (/^\d/.test(val)) {
      tokens.push({ type: 'number', value: val });
    } else if (KEYWORDS_BY_LANG.common.has(val)) {
      tokens.push({ type: 'keyword', value: val });
    } else if (/^[A-Z][A-Za-z0-9_]*$/.test(val) && val.length > 1) {
      tokens.push({ type: 'type', value: val });
    } else {
      tokens.push({ type: 'plain', value: val });
    }
    lastIdx = tokenRegex.lastIndex;
  }

  if (lastIdx < code.length) {
    tokens.push({ type: 'plain', value: code.slice(lastIdx) });
  }

  return tokens;
}

export function getLanguageLabel(lang: DetectedLanguage): string {
  return ALL_CODE_LANGUAGES.find((l) => l.id === lang)?.label || 'Code';
}
