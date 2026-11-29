import { createHash } from 'node:crypto';

/**
 * ChatGPT logins name their workspace (`tokens.account_id`), not the person:
 * two seats of one Business/Team workspace share the workspace id. The seat is
 * the `chatgpt_user_id` claim of the `https://api.openai.com/auth` namespace
 * (fallback `user_id`), read from the id token and else the access token. The
 * claims are read, not verified: they come with the same upload as
 * `account_id`, which was never verified either.
 */
export interface CodexIdentityParts {
  workspace: string | null;
  user: string | null;
}

const AUTH_CLAIMS = 'https://api.openai.com/auth';

function clean(value: unknown): string | null {
  return typeof value === 'string' && value.trim() && value.length <= 191 && !/\p{Cc}/u.test(value) ? value.trim() : null;
}

function claims(token: unknown): Record<string, unknown> | null {
  if (typeof token !== 'string') return null;
  const part = token.split('.')[1];
  if (!part) return null;
  try {
    const parsed: unknown = JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function seatOf(token: unknown): string | null {
  const ns = claims(token)?.[AUTH_CLAIMS];
  if (!ns || typeof ns !== 'object' || Array.isArray(ns)) return null;
  const auth = ns as Record<string, unknown>;
  return clean(auth.chatgpt_user_id) ?? clean(auth.user_id);
}

export function codexIdentityParts(auth: Record<string, unknown>): CodexIdentityParts {
  const tokens = auth.tokens && typeof auth.tokens === 'object' ? (auth.tokens as Record<string, unknown>) : undefined;
  const workspace = clean(tokens?.account_id);
  if (!workspace) return { workspace: null, user: null };
  // Older auth.json files store the id token as an object with `raw_jwt`.
  const idToken = tokens?.id_token && typeof tokens.id_token === 'object' ? (tokens.id_token as Record<string, unknown>).raw_jwt : tokens?.id_token;
  return { workspace, user: seatOf(idToken) ?? seatOf(tokens?.access_token) };
}

/** The value `providerIdentity` hashes: `account_id`, plus `:chatgpt_user_id` when the login names its seat. */
export function codexIdentityValue(auth: Record<string, unknown>): string | null {
  const { workspace, user } = codexIdentityParts(auth);
  return workspace ? (user ? `${workspace}:${user}` : workspace) : null;
}

/**
 * The identity key every Codex account had before seats were told apart:
 * sha256("codex:" + account_id). A stored key equal to it is upgraded to the
 * seat key on the first upload of that workspace whose seat the account's own
 * head does not contradict.
 */
export function codexWorkspaceKey(auth: Record<string, unknown>): string | null {
  const { workspace } = codexIdentityParts(auth);
  return workspace ? createHash('sha256').update(`codex:${workspace}`).digest('hex') : null;
}

/**
 * The login e-mail a ChatGPT id token names (`email`, else the
 * `https://api.openai.com/profile` claim), for display only. Like the seat,
 * it is read, not verified.
 */
export function codexEmail(auth: Record<string, unknown>): string | null {
  const tokens = auth.tokens && typeof auth.tokens === 'object' ? (auth.tokens as Record<string, unknown>) : undefined;
  const idToken = tokens?.id_token && typeof tokens.id_token === 'object' ? (tokens.id_token as Record<string, unknown>).raw_jwt : tokens?.id_token;
  const doc = claims(idToken);
  const profile = doc?.['https://api.openai.com/profile'];
  const email = doc?.email ?? (profile && typeof profile === 'object' ? (profile as Record<string, unknown>).email : null);
  const value = clean(email);
  return value && value.includes('@') ? value : null;
}
