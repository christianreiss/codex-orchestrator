import { createHash } from 'node:crypto';
import { selectKimiCredential } from './kimi-auth.js';

/**
 * Kimi Code credentials carry no account identity: a second subscription's
 * login looks like a rotation of the first. The server asks Moonshot's
 * user-info endpoint (`GET {base_url}/me`, the call kimi-code makes after a
 * login and the one `kimi-usage.ts` already makes for the plan) who an access
 * token belongs to. The request sends only the bearer; it never refreshes and
 * never runs inference.
 */
export interface KimiIdentity {
  userId: string;
  /** The regional OAuth origin the login was issued by (part of the identity). */
  oauthHost: string;
  email: string | null;
}

/**
 * Same tri-state as the Claude lookup: `unidentifiable` is the provider's own
 * refusal (401/403: the access token is expired or revoked), `unavailable`
 * says nothing about the token (timeout, network, 429, 5xx, unexpected
 * shape). `skipped` is a payload the endpoint is never asked about (no
 * usable credential, an unofficial origin, fabricated tokens in tests).
 */
export type KimiIdentityLookup =
  | { status: 'resolved'; identity: KimiIdentity }
  | { status: 'unidentifiable' }
  | { status: 'unavailable'; reason: string }
  | { status: 'skipped' };

/** Region pairs `normalizeKimiAuth` accepts: the token is only ever sent to its own official origin. */
const REGIONS: Record<string, string> = {
  'https://api.kimi.com/coding/v1': 'https://auth.kimi.com',
  'https://api.kimi.ai/coding/v1': 'https://auth.kimi.ai',
};
const DEFAULT_BASE_URL = 'https://api.kimi.com/coding/v1';
const TTL_MS = 6 * 60 * 60 * 1000;
const NEGATIVE_TTL_MS = 60 * 1000;
const TRANSIENT_TTL_MS = 10 * 1000;
const MAX_ENTRIES = 512;

type FetchLike = typeof fetch;
let fetchImpl: FetchLike | null = null;
const cache = new Map<string, { at: number; ttl: number; lookup: KimiIdentityLookup }>();

/** Tests inject a fake transport; `null` restores the global fetch. */
export function setKimiIdentityFetch(impl: FetchLike | null): void {
  fetchImpl = impl;
  cache.clear();
}

/**
 * Stable value fed into `providerIdentity` (hashed there with the engine):
 * `<oauth_host>:<user_id>`, so the same user id in another region stays a
 * different account.
 */
export function kimiIdentityValue(identity: KimiIdentity): string {
  return `${identity.oauthHost}:${identity.userId}`;
}

function text(value: unknown): string | null {
  if (typeof value === 'number' && Number.isSafeInteger(value)) return String(value);
  return typeof value === 'string' && value.trim() && value.length <= 191 && !/\p{Cc}/u.test(value) ? value.trim() : null;
}

function parseUser(body: unknown): { userId: string; email: string | null } | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const doc = body as Record<string, unknown>;
  // The documented field is top-level `user_id`; a `data`/`user` envelope is tolerated.
  for (const candidate of [doc, doc.data, doc.user]) {
    if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) continue;
    const row = candidate as Record<string, unknown>;
    const userId = text(row.user_id);
    if (userId) return { userId, email: text(row.email) };
  }
  return null;
}

/**
 * Ask Moonshot who a Kimi Code login belongs to. Results are cached per access
 * token digest: an identity for six hours, a refusal or a rate limit for a
 * minute, any other failure for ten seconds.
 */
export async function lookupKimiIdentity(auth: Record<string, unknown> | null | undefined): Promise<KimiIdentityLookup> {
  if (!auth) return { status: 'skipped' };
  const credential = selectKimiCredential(auth, true);
  if (!credential) return { status: 'skipped' };
  const baseUrl = typeof auth.base_url === 'string' ? auth.base_url : DEFAULT_BASE_URL;
  const oauthHost = REGIONS[baseUrl];
  // Never send a subscription token anywhere but the official regional API,
  // and never pair an origin with another region's OAuth host.
  if (!oauthHost || (auth.oauth_host !== undefined && auth.oauth_host !== oauthHost)) return { status: 'skipped' };
  // Test suites use fabricated tokens; they opt in by injecting a transport.
  if (!fetchImpl && process.env.VITEST) return { status: 'skipped' };
  const key = createHash('sha256').update(`${baseUrl}\u0000${credential.access}`).digest('hex');
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < hit.ttl) return hit.lookup;
  let lookup: KimiIdentityLookup;
  let ttl = TRANSIENT_TTL_MS;
  try {
    const response = await (fetchImpl ?? fetch)(`${baseUrl}/me`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${credential.access}`, Accept: 'application/json' },
      redirect: 'error',
      signal: AbortSignal.timeout(5_000),
    });
    if (response.ok) {
      const user = parseUser(await response.json());
      if (user) {
        lookup = { status: 'resolved', identity: { ...user, oauthHost } };
        ttl = TTL_MS;
      } else {
        console.warn('kimi identity: /me response lacks user_id');
        lookup = { status: 'unavailable', reason: 'profile_shape' };
      }
    } else if (response.status === 401 || response.status === 403) {
      lookup = { status: 'unidentifiable' };
      ttl = NEGATIVE_TTL_MS;
    } else {
      console.warn(`kimi identity: /me lookup returned HTTP ${response.status}`);
      lookup = { status: 'unavailable', reason: `http_${response.status}` };
      if (response.status === 429) ttl = NEGATIVE_TTL_MS;
    }
  } catch (error) {
    console.warn('kimi identity: /me lookup failed', error instanceof Error ? error.message : String(error));
    lookup = { status: 'unavailable', reason: error instanceof Error && error.name === 'TimeoutError' ? 'timeout' : 'network' };
  }
  if (cache.size >= MAX_ENTRIES) cache.delete(cache.keys().next().value as string);
  cache.set(key, { at: Date.now(), ttl, lookup });
  return lookup;
}
