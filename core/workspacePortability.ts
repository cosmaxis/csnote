import { ALL_CATEGORIES, Note, NoteCategory } from '../types';

export interface WorkspaceBackupPayload {
  format: 'cosmaxis-lattis-backup';
  version: 1;
  exportedAt: string;
  noteCount: number;
  notes: Note[];
}

export interface ImportedNoteDraft {
  title: string;
  content: string;
  summary: string;
  category: NoteCategory;
  tags: string[];
  pinned?: boolean;
  createdAt?: number;
  updatedAt?: number;
}

const VALID_CATEGORY_MAP = new Map<string, NoteCategory>(
  ALL_CATEGORIES.map((c) => [c.toLowerCase(), c])
);

function normalizeCategory(raw?: string): NoteCategory {
  if (!raw) return NoteCategory.UNCATEGORIZED;
  return VALID_CATEGORY_MAP.get(raw.trim().toLowerCase()) ?? NoteCategory.UNCATEGORIZED;
}

function normalizeTag(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/^#/, '')
    .replace(/[^a-z0-9-]/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
}

/**
 * Serializes active notes into a clean versioned JSON backup file.
 */
export function exportWorkspaceAsJson(notes: Note[]): string {
  const active = notes.filter((n) => !n.deletedAt);
  requireReadableNotes(active);
  const payload: WorkspaceBackupPayload = {
    format: 'cosmaxis-lattis-backup',
    version: 1,
    exportedAt: new Date().toISOString(),
    noteCount: active.length,
    notes: active,
  };
  return JSON.stringify(payload, null, 2);
}

/**
 * Serializes active notes into a portable multi-document Markdown file with YAML frontmatter.
 */
export function exportWorkspaceAsMarkdownBundle(notes: Note[]): string {
  const active = notes.filter((n) => !n.deletedAt);
  requireReadableNotes(active);
  return active
    .map((n) => {
      const fm = [
        '---',
        `title: "${(n.title || 'Untitled Note').replace(/"/g, '\\"')}"`,
        `category: ${n.category}`,
        `tags: [${n.tags.map((t) => `"${t}"`).join(', ')}]`,
        `pinned: ${n.pinned ? 'true' : 'false'}`,
        `updatedAt: ${new Date(n.updatedAt).toISOString()}`,
        '---',
      ].join('\n');

      const parts = [fm, `# ${n.title || 'Untitled Note'}`];
      if (n.summary.trim()) {
        parts.push(`> ${n.summary.trim()}`);
      }
      if (n.content.trim()) {
        parts.push(n.content.trim());
      }
      return parts.join('\n\n');
    })
    .join('\n\n<!-- cosmaxis-lattis-note-break -->\n\n');
}

function requireReadableNotes(notes: Note[]): void {
  if (notes.some((note) => note.security.locked)) {
    throw new Error('Export on a device that can decrypt all sealed notes.');
  }
}

/**
 * Parses a single .md or .txt file (including optional YAML frontmatter and # Title)
 * into a clean note draft ready for insertion.
 */
export function parseImportedMarkdownFile(filename: string, rawText: string): ImportedNoteDraft {
  let body = rawText.replace(/\r\n/g, '\n').trim();
  let title = filename.replace(/\.(md|markdown|txt)$/i, '').replace(/[-_]+/g, ' ').trim();
  let category: NoteCategory = NoteCategory.UNCATEGORIZED;
  let tags: string[] = [];
  let summary = '';
  let pinned = false;

  // Optional YAML frontmatter
  const fmMatch = body.match(/^---\n([\s\S]*?)\n---\n*/);
  if (fmMatch) {
    const fmBlock = fmMatch[1];
    body = body.slice(fmMatch[0].length).trim();

    for (const line of fmBlock.split('\n')) {
      const colonIdx = line.indexOf(':');
      if (colonIdx === -1) continue;
      const key = line.slice(0, colonIdx).trim().toLowerCase();
      const val = line.slice(colonIdx + 1).trim();

      if (key === 'title' && val) {
        title = val.replace(/^["']|["']$/g, '');
      } else if (key === 'category' && val) {
        category = normalizeCategory(val.replace(/^["']|["']$/g, ''));
      } else if (key === 'pinned') {
        pinned = val.toLowerCase() === 'true';
      } else if (key === 'summary' && val) {
        summary = val.replace(/^["']|["']$/g, '');
      } else if (key === 'tags') {
        const cleaned = val
          .replace(/^\[|\]$/g, '')
          .split(',')
          .map((t) => normalizeTag(t.replace(/^["']|["']$/g, '')))
          .filter(Boolean);
        tags = Array.from(new Set([...tags, ...cleaned]));
      }
    }
  }

  // Extract leading # H1 title if present
  const h1Match = body.match(/^#\s+(.+)\n*/);
  if (h1Match) {
    title = h1Match[1].trim();
    body = body.slice(h1Match[0].length).trim();
  }

  // Extract inline #tags from content if none found in frontmatter
  if (tags.length === 0) {
    const inlineTags = Array.from(body.matchAll(/(?:^|\s)#([a-zA-Z0-9_-]{2,24})\b/g))
      .map((m) => normalizeTag(m[1]))
      .filter(Boolean);
    tags = Array.from(new Set(inlineTags)).slice(0, 6);
  }

  return {
    title: title || 'Imported Note',
    content: body,
    summary,
    category,
    tags,
    pinned,
  };
}

/**
 * Parses a Cosmaxis Lattis JSON backup (or generic array of notes) safely.
 */
export function parseImportedJsonBackup(jsonText: string): ImportedNoteDraft[] {
  const parsed = JSON.parse(jsonText) as unknown;
  const rawList: unknown[] = Array.isArray(parsed)
    ? parsed
    : typeof parsed === 'object' &&
      parsed !== null &&
      Array.isArray((parsed as { notes?: unknown[] }).notes)
    ? (parsed as { notes: unknown[] }).notes
    : [];

  if (rawList.length === 0) {
    throw new Error('No notes array found in JSON file.');
  }

  const drafts: ImportedNoteDraft[] = [];
  for (const item of rawList) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const security = obj.security as Note['security'] | undefined;
    if (security?.locked === true) {
      throw new Error('This backup contains a locked note placeholder. Export it again from a device that can decrypt it.');
    }
    const title = typeof obj.title === 'string' ? obj.title.trim() : '';
    const content = typeof obj.content === 'string' ? obj.content : '';
    if (!title && !content.trim()) continue;

    const tags = Array.isArray(obj.tags)
      ? Array.from(
          new Set(
            obj.tags
              .filter((t): t is string => typeof t === 'string')
              .map(normalizeTag)
              .filter(Boolean)
          )
        )
      : [];

    drafts.push({
      title: title || content.split('\n')[0].slice(0, 56) || 'Imported Note',
      content,
      summary: typeof obj.summary === 'string' ? obj.summary : '',
      category: normalizeCategory(typeof obj.category === 'string' ? obj.category : undefined),
      tags,
      pinned: Boolean(obj.pinned),
      createdAt: typeof obj.createdAt === 'number' ? obj.createdAt : undefined,
      updatedAt: typeof obj.updatedAt === 'number' ? obj.updatedAt : undefined,
    });
  }

  if (drafts.length === 0) {
    throw new Error('JSON file did not contain any valid notes.');
  }

  return drafts;
}

/**
 * Splits a multi-note Cosmaxis Markdown bundle back into individual note drafts.
 */
export function parseImportedMarkdownBundle(filename: string, rawText: string): ImportedNoteDraft[] {
  const delimiter = '<!-- cosmaxis-lattis-note-break -->';
  if (rawText.includes(delimiter)) {
    return rawText
      .split(delimiter)
      .map((chunk, idx) => parseImportedMarkdownFile(`${filename}-${idx + 1}.md`, chunk))
      .filter((d) => d.title || d.content.trim());
  }
  return [parseImportedMarkdownFile(filename, rawText)];
}
