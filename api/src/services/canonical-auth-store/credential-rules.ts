import { accessCredentialExpired, refreshCredentialExpired, type inspectCredential } from '../auth-generation.js';

// Treat an access token as unverifiable slightly before its hard expiry so a
// probe never lands in the window where the native CLI would want to refresh
// (codex refreshes proactively within 5 minutes of its JWT expiry; Claude
// refreshes at expiry).
export const ACCESS_PROBE_MARGIN_MS = 300 * 1000;

// The one OAuth shape a live probe can only check by consuming refresh
// material: access token expired (or about to), refresh token present and
// unexpired. Anything else either probes cleanly on its access token or is
// dead outright and may fail definitively. Applies to both engines — Anthropic
// and OpenAI both rotate refresh tokens per use, and a probe-side spend races
// host-side native refreshes of the same grant (Anthropic revokes the family
// outright; OpenAI locks out reuse beyond a short grace).
// Exported for the verification worker, which uses it to skip the ensure
// round-trip before it starts.
export function unverifiableWithoutRefreshSpend(
  identity: ReturnType<typeof inspectCredential>,
): boolean {
  return (
    identity !== null &&
    (identity.kind === 'claude_oauth' || identity.kind === 'codex_oauth') &&
    identity.refresh !== '' &&
    accessCredentialExpired(identity, Date.now() + ACCESS_PROBE_MARGIN_MS) &&
    !refreshCredentialExpired(identity)
  );
}

export function sharesConsumableCredentialLineage(
  candidate: NonNullable<ReturnType<typeof inspectCredential>>,
  selected: NonNullable<ReturnType<typeof inspectCredential>>,
): boolean {
  if (candidate.kind !== selected.kind) return false;
  if (candidate.kind === 'api_key') return candidate.access === selected.access;
  return (
    candidate.access === selected.access ||
    (candidate.refresh !== '' && selected.refresh !== '' && candidate.refresh === selected.refresh)
  );
}

export function claudeAccountUuid(auth: Record<string, unknown>): string | null {
  const oauth = isObjectRecord(auth.claudeAiOauth) ? auth.claudeAiOauth : null;
  const value = typeof oauth?.accountUuid === 'string' ? oauth.accountUuid.trim() : '';
  return value === '' ? null : value;
}

export function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
