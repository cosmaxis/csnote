export const DEFAULT_MANAGED_AI_ADMINS = ['thinhngo.tony@gmail.com'] as const;

export function parseManagedAiAdminEmails(rawEnv = process.env.COSMAXIS_ADMIN_EMAILS): Set<string> {
  if (rawEnv === undefined) {
    return new Set(DEFAULT_MANAGED_AI_ADMINS);
  }
  const emails = rawEnv
    .split(',')
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean);
  return new Set(emails);
}

export function isManagedAiProvider(provider: string): boolean {
  return provider === 'cosmaxis_omniroute' || provider === 'cosmaxis_gemini';
}

/**
 * Only Firebase accounts with a verified email matching the server admin allowlist
 * (COSMAXIS_ADMIN_EMAILS, defaulting to thinhngo.tony@gmail.com) may use Cosmaxis-hosted
 * AI infrastructure secrets (OMNIROUTE_API_KEY / GEMINI_API_KEY).
 */
export function isManagedAiAdmin(
  user?: { email?: string | null; email_verified?: boolean } | null,
  rawEnv = process.env.COSMAXIS_ADMIN_EMAILS
): boolean {
  if (!user || user.email_verified !== true || typeof user.email !== 'string') {
    return false;
  }
  const normalized = user.email.trim().toLowerCase();
  if (!normalized) return false;
  return parseManagedAiAdminEmails(rawEnv).has(normalized);
}
