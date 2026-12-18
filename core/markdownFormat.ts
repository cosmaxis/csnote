export type InlineSpan =
  | { type: 'text'; text: string }
  | { type: 'bold'; text: string }
  | { type: 'italic'; text: string }
  | { type: 'strike'; text: string }
  | { type: 'code'; text: string }
  | { type: 'tag'; text: string }
  | { type: 'link'; label: string; href: string };

export type MarkdownLineNode =
  | { kind: 'blank'; lineIndex: number }
  | { kind: 'heading'; level: 1 | 2 | 3; text: string; spans: InlineSpan[]; lineIndex: number }
  | { kind: 'checkbox'; checked: boolean; text: string; spans: InlineSpan[]; lineIndex: number }
  | { kind: 'bullet'; text: string; spans: InlineSpan[]; lineIndex: number }
  | { kind: 'numbered'; marker: string; text: string; spans: InlineSpan[]; lineIndex: number }
  | { kind: 'blockquote'; text: string; spans: InlineSpan[]; lineIndex: number }
  | { kind: 'divider'; lineIndex: number }
  | { kind: 'paragraph'; text: string; spans: InlineSpan[]; lineIndex: number };

const INLINE_TOKEN_RE =
  /(`[^`\n]+`|\*\*[^*\n]+\*\*|~~[^~\n]+~~|\[[^\]\n]+\]\(https?:\/\/[^)\s]+\)|\*[^*\n]+\*|(?<=^|\s)#[a-zA-Z0-9_-]{2,})/g;

/**
 * Parses inline markdown formatting safely into typed spans (zero dangerouslySetInnerHTML).
 */
export function parseInlineMarkdown(input: string): InlineSpan[] {
  if (!input) return [];
  const spans: InlineSpan[] = [];
  let lastIndex = 0;
  INLINE_TOKEN_RE.lastIndex = 0;

  let match: RegExpExecArray | null;
  while ((match = INLINE_TOKEN_RE.exec(input)) !== null) {
    if (match.index > lastIndex) {
      spans.push({ type: 'text', text: input.slice(lastIndex, match.index) });
    }

    const token = match[0];
    if (token.startsWith('`') && token.endsWith('`') && token.length >= 2) {
      spans.push({ type: 'code', text: token.slice(1, -1) });
    } else if (token.startsWith('**') && token.endsWith('**') && token.length >= 4) {
      spans.push({ type: 'bold', text: token.slice(2, -2) });
    } else if (token.startsWith('~~') && token.endsWith('~~') && token.length >= 4) {
      spans.push({ type: 'strike', text: token.slice(2, -2) });
    } else if (token.startsWith('[') && token.includes('](')) {
      const sep = token.indexOf('](');
      const label = token.slice(1, sep);
      const href = token.slice(sep + 2, -1);
      spans.push({ type: 'link', label, href });
    } else if (token.startsWith('*') && token.endsWith('*') && token.length >= 3) {
      spans.push({ type: 'italic', text: token.slice(1, -1) });
    } else if (token.startsWith('#')) {
      spans.push({ type: 'tag', text: token });
    } else {
      spans.push({ type: 'text', text: token });
    }

    lastIndex = match.index + token.length;
  }

  if (lastIndex < input.length) {
    spans.push({ type: 'text', text: input.slice(lastIndex) });
  }

  return spans;
}

/**
 * Parses a prose block into structured Markdown line nodes while preserving exact
 * global line indices so clicking a checkbox toggles the exact line in note.content.
 */
export function parseMarkdownProseLines(
  proseContent: string,
  startLineOffset = 0
): MarkdownLineNode[] {
  const rawLines = proseContent.split('\n');
  return rawLines.map((rawLine, idx) => {
    const lineIndex = startLineOffset + idx;
    const trimmed = rawLine.trim();

    if (!trimmed) {
      return { kind: 'blank', lineIndex };
    }

    if (/^([-*_]){3,}$/.test(trimmed)) {
      return { kind: 'divider', lineIndex };
    }

    const headingMatch = trimmed.match(/^(#{1,3})\s+(.+)$/);
    if (headingMatch) {
      const level = headingMatch[1].length as 1 | 2 | 3;
      const text = headingMatch[2].trim();
      return {
        kind: 'heading',
        level,
        text,
        spans: parseInlineMarkdown(text),
        lineIndex,
      };
    }

    const checkMatch = rawLine.match(/^\s*[-*]\s*\[([ xX])\]\s+(.+)$/);
    if (checkMatch) {
      const checked = checkMatch[1].toLowerCase() === 'x';
      const text = checkMatch[2];
      return {
        kind: 'checkbox',
        checked,
        text,
        spans: parseInlineMarkdown(text),
        lineIndex,
      };
    }

    const bulletMatch = rawLine.match(/^\s*[-*•]\s+(.+)$/);
    if (bulletMatch) {
      const text = bulletMatch[1];
      return {
        kind: 'bullet',
        text,
        spans: parseInlineMarkdown(text),
        lineIndex,
      };
    }

    const numberedMatch = rawLine.match(/^\s*(\d+[.)])\s+(.+)$/);
    if (numberedMatch) {
      const text = numberedMatch[2];
      return {
        kind: 'numbered',
        marker: numberedMatch[1],
        text,
        spans: parseInlineMarkdown(text),
        lineIndex,
      };
    }

    const quoteMatch = rawLine.match(/^\s*>\s?(.*)$/);
    if (quoteMatch) {
      const text = quoteMatch[1];
      return {
        kind: 'blockquote',
        text,
        spans: parseInlineMarkdown(text),
        lineIndex,
      };
    }

    return {
      kind: 'paragraph',
      text: rawLine,
      spans: parseInlineMarkdown(rawLine),
      lineIndex,
    };
  });
}

/**
 * Returns true if the note content contains rich markdown structure (headings,
 * checklists, bullets, bold/inline code, or fenced/auto-detected code) so the editor
 * can auto-open in Smart View for immediate rich presentation.
 */
export function hasRichMarkdownStructure(content: string, hasDetectedCode = false): boolean {
  if (!content.trim()) return false;
  if (hasDetectedCode) return true;
  return (
    /^\s*#{1,3}\s+/m.test(content) ||
    /^\s*[-*]\s*\[[ xX]\]\s+/m.test(content) ||
    /^\s*[-*]\s+\S/m.test(content) ||
    /^\s*\d+[.)]\s+\S/m.test(content) ||
    /^\s*>\s+\S/m.test(content) ||
    /\*\*[^*\n]+\*\*/.test(content) ||
    /`[^`\n]+`/.test(content)
  );
}
