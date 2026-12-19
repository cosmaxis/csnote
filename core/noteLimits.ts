export const MAX_NOTE_TITLE_CHARS = 240;
export const MAX_NOTE_CONTENT_CHARS = 200_000;
export const MAX_NOTE_SUMMARY_CHARS = 1_200;
export const MAX_NOTE_CATEGORY_CHARS = 48;
export const MAX_NOTE_TAGS_COUNT = 12;
export const MAX_NOTE_TAG_CHARS = 48;

export interface NoteLimitCheckInput {
  title?: string;
  content?: string;
  summary?: string;
  category?: string;
  tags?: string[];
  sealed?: boolean;
}

/**
 * Validates note fields against cloud sync limits so oversized metadata is rejected
 * explicitly instead of silently truncated. Sealed notes carry ciphertext envelopes
 * rather than plaintext metadata, so only unsealed fields are checked here.
 */
export function validateNoteLimits(input: NoteLimitCheckInput): string | null {
  if (input.sealed) return null;

  const title = typeof input.title === 'string' ? input.title : '';
  if (title.length > MAX_NOTE_TITLE_CHARS) {
    return `Note title exceeds the ${MAX_NOTE_TITLE_CHARS.toLocaleString('en-US')} character sync limit.`;
  }

  const content = typeof input.content === 'string' ? input.content : '';
  if (content.length > MAX_NOTE_CONTENT_CHARS) {
    return `Note content exceeds the ${MAX_NOTE_CONTENT_CHARS.toLocaleString('en-US')} character sync limit.`;
  }

  const summary = typeof input.summary === 'string' ? input.summary : '';
  if (summary.length > MAX_NOTE_SUMMARY_CHARS) {
    return `Note summary exceeds the ${MAX_NOTE_SUMMARY_CHARS.toLocaleString('en-US')} character sync limit.`;
  }

  const category = typeof input.category === 'string' ? input.category : '';
  if (category.length > MAX_NOTE_CATEGORY_CHARS) {
    return `Note category exceeds the ${MAX_NOTE_CATEGORY_CHARS.toLocaleString('en-US')} character sync limit.`;
  }

  const tags = Array.isArray(input.tags) ? input.tags : [];
  if (tags.length > MAX_NOTE_TAGS_COUNT) {
    return `Note exceeds the maximum of ${MAX_NOTE_TAGS_COUNT} tags for cloud sync.`;
  }

  for (const rawTag of tags) {
    const tag = String(rawTag);
    if (tag.length > MAX_NOTE_TAG_CHARS) {
      return `Tag "${tag.slice(0, 24)}…" exceeds the ${MAX_NOTE_TAG_CHARS} character sync limit.`;
    }
  }

  return null;
}
