export interface DiffToken {
  type: 'equal' | 'added' | 'removed';
  value: string;
}

/**
 * Pure word-level LCS diff utility for readable Before/After grammar and formatting
 * previews inside the Dedicated AI Review Inbox.
 */
export function computeWordDiff(before: string, after: string): DiffToken[] {
  const a = before.split(/(\s+)/).filter((t) => t.length > 0);
  const b = after.split(/(\s+)/).filter((t) => t.length > 0);

  // Guard for very long notes to keep diff instantaneous (< 2ms)
  if (a.length * b.length > 180_000) {
    return computeLineDiff(before, after);
  }

  const m = a.length;
  const n = b.length;
  const dp: Uint16Array[] = Array.from({ length: m + 1 }, () => new Uint16Array(n + 1));

  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      if (a[i] === b[j]) {
        dp[i][j] = dp[i + 1][j + 1] + 1;
      } else {
        dp[i][j] = dp[i + 1][j] >= dp[i][j + 1] ? dp[i + 1][j] : dp[i][j + 1];
      }
    }
  }

  const raw: DiffToken[] = [];
  let i = 0;
  let j = 0;

  while (i < m && j < n) {
    if (a[i] === b[j]) {
      raw.push({ type: 'equal', value: a[i] });
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      raw.push({ type: 'removed', value: a[i] });
      i++;
    } else {
      raw.push({ type: 'added', value: b[j] });
      j++;
    }
  }

  while (i < m) {
    raw.push({ type: 'removed', value: a[i] });
    i++;
  }
  while (j < n) {
    raw.push({ type: 'added', value: b[j] });
    j++;
  }

  // Merge adjacent tokens of the same type for clean DOM rendering
  const merged: DiffToken[] = [];
  for (const tok of raw) {
    const prev = merged[merged.length - 1];
    if (prev && prev.type === tok.type) {
      prev.value += tok.value;
    } else {
      merged.push({ ...tok });
    }
  }

  return merged;
}

function computeLineDiff(before: string, after: string): DiffToken[] {
  const a = before.split('\n');
  const b = after.split('\n');
  const setA = new Set(a);
  const setB = new Set(b);
  const tokens: DiffToken[] = [];

  for (const line of a) {
    if (!setB.has(line)) {
      tokens.push({ type: 'removed', value: `${line}\n` });
    }
  }
  for (const line of b) {
    if (setA.has(line)) {
      tokens.push({ type: 'equal', value: `${line}\n` });
    } else {
      tokens.push({ type: 'added', value: `${line}\n` });
    }
  }
  return tokens;
}
