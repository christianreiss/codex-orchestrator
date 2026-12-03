import { createHash } from 'node:crypto';

/**
 * Claude's banked usage-limit resets ("Resets" on claude.ai, `/limit-reset`
 * in Claude Code). Anthropic serves them as the `cedar_ember` block of
 * `GET /api/oauth/usage?cedar_ember=1&skip_spend=1`, and only to a caller whose
 * User-Agent is `claude-cli/<≥2.1.280> (external, cli)`; any other caller gets
 * `eligible: false` with `ineligible_reason: surface|cli_version`.
 *
 * The grant `id` (and `next_grant_id`) is the handle that spends a reset, so
 * it is never kept: a grant is identified by `sha256(id)` only. The clx
 * wrapper hashes before it reports, so a host never sends the raw id either;
 * `grantKey` accepts both shapes and never hashes an existing key twice.
 *
 * Verified against a live answer on 2026-12-01 (Claude Code 2.1.333): spent
 * grants stay listed with `resets_left: 0` and `unavailable_reason:
 * "unavailable"`; the "Fable" grants carry `type: "full"` with
 * `gives_back_weekly: true` and clear only `seven_day_overage_included`.
 */

export type BankedResetKind = 'session' | 'weekly' | 'full' | 'fable';
export const BANKED_RESET_KINDS: readonly BankedResetKind[] = ['session', 'weekly', 'full', 'fable'];

export interface BankedResetGrant {
  grantKey: string;
  label: string;
  kind: BankedResetKind;
  clears: string[];
  percentUsed: Record<string, number>;
  resetsTotal: number;
  resetsLeft: number;
  startsAt: string | null;
  endsAt: string | null;
  paused: boolean;
  usableNow: boolean;
  useRequiresLimit: boolean;
  unavailableReason: string | null;
}

export interface BankedResetStatus {
  /** A missing, truncated or malformed list cannot establish grant membership. */
  complete?: false;
  eligible: boolean;
  ineligibleReason: string | null;
  atLimit: boolean;
  exhausted: string[];
  weeklyResetsAt: string | null;
  cooldownUntil: string | null;
  grants: BankedResetGrant[];
}

const GRANT_KEY = /^[0-9a-f]{64}$/;
/** The raw ids Claude Code accepts (it refuses to claim with anything else). */
const GRANT_ID = /^[A-Za-z0-9._:-]{1,200}$/;

/** `sha256(id)` as lower-case hex; an id that already is one passes through. */
export function grantKey(id: string): string {
  const trimmed = id.trim();
  if (trimmed.startsWith('sha256:') && GRANT_KEY.test(trimmed.slice(7))) return trimmed.slice(7);
  return createHash('sha256').update(trimmed, 'utf8').digest('hex');
}

/** Claude Code 2.1.333 `mt()`: what a grant gives back. */
export function bankedResetKind(grant: { givesBackWeekly: boolean; type: string | null; clears: readonly string[] }): BankedResetKind {
  if (grant.givesBackWeekly) return 'fable';
  if (grant.type === 'session' || grant.type === 'weekly' || grant.type === 'full') return grant.type;
  const short = grant.clears.includes('five_hour');
  const other = grant.clears.some((c) => c !== 'five_hour');
  return short && !other ? 'session' : other && !short ? 'weekly' : 'full';
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);
const str = (value: unknown): string | null => (typeof value === 'string' && value.trim() ? value.trim() : null);
const iso = (value: unknown): string | null => {
  const text = str(value);
  if (!text) return null;
  const ms = Date.parse(text);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
};
const count = (value: unknown): number | null =>
  typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 1000 ? value : null;
const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string' && v.length > 0 && v.length <= 64).slice(0, 16) : [];

function percents(value: unknown): Record<string, number> {
  if (!isObject(value)) return {};
  const out: Record<string, number> = {};
  for (const [key, v] of Object.entries(value).slice(0, 16)) {
    if (key.length <= 64 && typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 100) out[key] = Math.round(v);
  }
  return out;
}

/** One grant, or null when it lacks an identity or a remaining count. */
export function parseBankedResetGrant(raw: unknown): BankedResetGrant | null {
  if (!isObject(raw)) return null;
  const id = str(raw.id);
  if (!id || !(GRANT_ID.test(id) || /^sha256:[0-9a-f]{64}$/.test(id))) return null;
  const resetsLeft = count(raw.resets_left);
  if (resetsLeft === null) return null;
  const clears = strings(raw.clears);
  const type = str(raw.type);
  const givesBackWeekly = raw.gives_back_weekly === true;
  return {
    grantKey: grantKey(id),
    label: (str(raw.label) ?? '').slice(0, 255),
    kind: bankedResetKind({ givesBackWeekly, type, clears }),
    clears,
    percentUsed: percents(raw.percent_used),
    resetsTotal: Math.max(count(raw.resets_total) ?? 0, resetsLeft),
    resetsLeft,
    startsAt: iso(raw.starts_at),
    endsAt: iso(raw.ends_at),
    paused: raw.paused === true,
    usableNow: raw.usable_now === true,
    // Claude Code defaults a missing flag to "needs the limit".
    useRequiresLimit: raw.use_requires_limit !== false,
    unavailableReason: str(raw.unavailable_reason)?.slice(0, 64) ?? null,
  };
}

/**
 * The `cedar_ember` block, or null when there is none to read. An ineligible
 * block is returned (with no grants) so the caller can record why, but it says
 * nothing about the account's grants: every reason seen so far is about the
 * caller (`surface`, `cli_version`), never the account.
 */
export function parseCedarEmber(raw: unknown): BankedResetStatus | null {
  if (!isObject(raw) || typeof raw.eligible !== 'boolean') return null;
  const grants: BankedResetGrant[] = [];
  const seen = new Set<string>();
  let complete = !raw.eligible || (raw.grants_complete !== false && Array.isArray(raw.grants) && raw.grants.length <= 64);
  if (raw.eligible && Array.isArray(raw.grants)) {
    for (const item of raw.grants.slice(0, 64)) {
      const grant = parseBankedResetGrant(item);
      if (!grant || seen.has(grant.grantKey)) complete = false;
      if (grant && !seen.has(grant.grantKey)) {
        seen.add(grant.grantKey);
        grants.push(grant);
      }
    }
  }
  return {
    ...(complete ? {} : { complete: false as const }),
    eligible: raw.eligible,
    ineligibleReason: raw.eligible ? null : (str(raw.ineligible_reason)?.slice(0, 64) ?? 'unknown'),
    atLimit: raw.at_limit === true,
    exhausted: strings(raw.exhausted),
    weeklyResetsAt: iso(raw.weekly_resets_at),
    cooldownUntil: iso(raw.cooldown_until),
    grants,
  };
}

/** The User-Agent Anthropic requires before it serves the block. */
export function claudeCliUserAgent(version: string): string {
  return `claude-cli/${version} (external, cli)`;
}
/** Oldest Claude Code the endpoint serves the block to (measured 2026-09). */
export const CEDAR_EMBER_MIN_CLI = '2.1.280';
/** Used when the fleet pin cannot be read; a published release at the time of writing. */
export const CEDAR_EMBER_FALLBACK_CLI = '2.1.333';
