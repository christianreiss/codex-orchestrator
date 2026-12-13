/** Request parsing and gates shared by the `/auth` route modules. */
import { ProviderAccountsService } from '../../services/provider-accounts.js';
import { decodeSwitchModes } from '../../services/account-policy.js';
import { type Host } from '../../db/schema.js';
import { ApiError, ValidationError } from '../../http/errors.js';
import { type Engine, ENGINE_CLAUDE } from '../../util/engine.js';
import { createInsecureWindowService } from '../../services/insecure-window.js';
import { createVersionSnapshotService } from '../../services/version-snapshot.js';

export function readPayload(body: unknown): Record<string, unknown> {
  if (body && typeof body === 'object' && !Array.isArray(body)) return body as Record<string, unknown>;
  return {};
}

export function normalizeCommand(value: unknown): 'retrieve' | 'store' {
  if (typeof value !== 'string') return 'retrieve';
  const v = value.toLowerCase().trim();
  if (v === '' || v === 'retrieve') return 'retrieve';
  if (v === 'store') return 'store';
  throw new ValidationError('command must be "retrieve" or "store"', { param: 'command' });
}

export function extractDigest(payload: Record<string, unknown>, required: boolean): string | null {
  const candidates = [payload.digest, payload.auth_digest, payload.auth_sha];
  for (const c of candidates) {
    if (typeof c !== 'string') continue;
    const trimmed = c.trim().toLowerCase();
    if (!trimmed) continue;
    if (!/^[a-f0-9]{64}$/.test(trimmed)) {
      throw new ValidationError('digest must be a 64-character hex sha256 value', { param: 'digest' });
    }
    return trimmed;
  }
  if (required) throw new ValidationError('digest is required', { param: 'digest' });
  return null;
}

export function extractHostUserInput(payload: Record<string, unknown>): {
  username: string | null;
  hostname: string | null;
} {
  const sync = (payload.host_user ?? payload.sync_host_user ?? {}) as Record<string, unknown>;
  const username =
    typeof sync.username === 'string'
      ? sync.username
      : typeof payload.username === 'string'
        ? (payload.username as string)
        : null;
  const hostname =
    typeof sync.hostname === 'string'
      ? sync.hostname
      : typeof payload.hostname === 'string'
        ? (payload.hostname as string)
        : null;
  return { username, hostname };
}

export function normalizeBoolean(v: unknown): boolean | null {
  if (typeof v === 'boolean') return v;
  if (typeof v === 'number') return v !== 0;
  if (typeof v === 'string') {
    const s = v.toLowerCase().trim();
    if (['1', 'true', 'yes', 'on'].includes(s)) return true;
    if (['0', 'false', 'no', 'off'].includes(s)) return false;
  }
  return null;
}

export function uniqueNonEmpty(list: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const v of list) {
    if (v && !seen.has(v)) {
      seen.add(v);
      out.push(v);
    }
  }
  return out;
}

export async function assertApiNotDisabled(
  versions: ReturnType<typeof createVersionSnapshotService>,
): Promise<void> {
  if (await versions.flag('api_disabled', false)) {
    throw new ApiError('API disabled by administrator', { status: 503, code: 'api_disabled' });
  }
}

/**
 * The insecure window gates credential distribution, not fleet-managed content.
 * A `null` command says this request asked for no credentials at all — the
 * unattended cron tick's content-only bundle — and such a request is admitted
 * without opening an approval, exactly like `command=store` and like every
 * other content route (`/cron/check`, `/wrapper/v2/config`, `/skills`), which
 * have never been gated. Gating it instead produced an approval request per
 * host per tick on a fleet nobody was sitting at, and on Claude hosts the
 * resulting refusal stripped the very managed content the tick had come to
 * converge. It also means content-only traffic no longer slides the window:
 * a poller cannot hold its own access open.
 */
export async function maybeEnforceInsecure(
  insecure: ReturnType<typeof createInsecureWindowService>,
  host: Host,
  command: string | null,
  requestIp?: string | null,
  unattended = false,
): Promise<Host> {
  if (command === null || host.secure === 1) return host;
  return insecure.enforce(host, command, requestIp, { unattended });
}

/** A wrapper marks its own background traffic (communicator scheduled resync). */
export function unattendedRequest(req: { headers: Record<string, unknown> }): boolean {
  return req.headers['x-cxx-unattended'] === '1';
}

export function accountIdFrom(value: unknown): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1)
    throw new ValidationError('account_id must be a positive integer');
  return value;
}
export function opaqueId(value: unknown, field: string): string {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9_-]{16,64}$/.test(value))
    throw new ValidationError(`${field} must be an opaque 16-64 character identifier`);
  return value;
}

export async function enforceAccountSession(
  accounts: ProviderAccountsService,
  hostId: number,
  engine: Engine,
  payload: Record<string, unknown>,
) {
  const submitted = accountIdFrom(payload.account_id);
  if (submitted !== undefined) payload.account_id = await accounts.canonicalId(submitted, engine);
  if (payload.session_id === undefined) return;
  const session = await accounts.session(hostId, engine, opaqueId(payload.session_id, 'session_id'));
  const accountId = accountIdFrom(payload.account_id);
  // A sibling process may have committed a live switch for this scope before
  // this wrapper's next heartbeat; the lease is authoritative. Outside Claude
  // that holds only for a lease that advertised switch_modes: an older wrapper
  // never follows a moved binding, so its mismatch stays an error.
  if (accountId !== undefined && accountId !== session.accountId && engine !== ENGINE_CLAUDE && decodeSwitchModes(session.switchModes).length === 0)
    throw new ValidationError('Account does not match session');
  payload.account_id = session.accountId;
}
