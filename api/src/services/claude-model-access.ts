import type { Database } from '../db/client.js';
import { versions } from '../db/schema.js';
import type { Keyring } from '../security/keyring.js';
import type { OwnerStateSnapshot } from '../control-plane/state/store.js';
import { ownerRuntimeFor, mutateOwnerState } from '../control-plane/state/runtime.js';
import { ENGINE_CLAUDE } from '../util/engine.js';
import { inspectCredential } from './auth-generation.js';
import { isFleetEngineEnabled } from './engine-switch.js';
import { createRunnerValidationService, type RunnerValidationService } from './runner-validation.js';
import { claudeCliUserAgent } from './banked-resets/claude.js';
import { claudeCliVersionForUsage } from './claude-usage-read.js';
import { isMythosModel } from './model-entitlements.js';

/**
 * Automatic CVP detection (operator decision 2026-12-20).
 *
 * Anthropic's Models API lists the Mythos models only to an organization
 * verified in its Cyber Verification Program: measured on the fleet's four
 * Claude accounts on 2026-12-20, `GET /v1/models` with the account's OAuth
 * access token named `claude-mythos-5-2` and `claude-mythos-5-1` for the two
 * verified organizations and no Mythos model for the two others, which also
 * got `404 not_found_error` for `GET /v1/models/claude-mythos-5-2`. The
 * read is free: no inference, no quota.
 *
 * So the server reads each enabled Claude account's model list once per
 * canonical head (a new login or a refreshed token is a new head), with the
 * head's access token: never a refresh, never a periodic poll. A decisive
 * answer (`served` / `not_served`) sets `provider_accounts.cvp_verified`
 * itself and makes the operator's switch read-only for that head; without a
 * decisive answer for the current head (no OAuth login, an expired access
 * token, Anthropic unreachable) the switch stays the operator's fallback.
 * It never marks a login failed: a refusal is only this read's outcome.
 */
export const CLAUDE_MODELS_URL = 'https://api.anthropic.com/v1/models?limit=1000';
/** First backoff after an inconclusive read; doubles per failure up to the cap. */
export const CLAUDE_MODEL_ACCESS_RETRY_MS = 5 * 60_000;
export const CLAUDE_MODEL_ACCESS_MAX_RETRY_MS = 6 * 60 * 60_000;
/** An access token this close to expiry is not used: the read could straddle it. */
const ACCESS_MARGIN_MS = 60_000;
const TIMEOUT_MS = 10_000;

export type ClaudeModelAccessOutcome =
  /** The model list names at least one Mythos model: the organization is CVP-verified. */
  | 'served'
  /** The model list names no Mythos model. */
  | 'not_served'
  /** The access token has expired; nothing was sent (no refresh spend). */
  | 'access_expired'
  /** No canonical login with a Claude OAuth access token. */
  | 'no_credentials'
  /** Anthropic refused the access token (401/403). */
  | 'rejected'
  /** Timeout, network, 429, 5xx or an unexpected answer. */
  | 'unavailable';

/** Durable per-account record in `versions` (`claude_model_access:<id>`). Holds no credential material. */
export interface ClaudeModelAccessState {
  checked_at: string;
  outcome: ClaudeModelAccessOutcome;
  reason: string | null;
  /** The account's canonical payload the read used: the record applies only while it is still the head. */
  payload_id: number | null;
  /** The Mythos model ids the list named (empty unless `served`). */
  mythos_models: string[];
  failures: number;
  next_at: string;
}

export const claudeModelAccessKey = (accountId: number) => `claude_model_access:${accountId}`;

const DECISIVE: ReadonlySet<ClaudeModelAccessOutcome> = new Set(['served', 'not_served']);

export function parseClaudeModelAccessState(raw: string | null | undefined): ClaudeModelAccessState | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as ClaudeModelAccessState;
    return parsed && typeof parsed === 'object' && typeof parsed.outcome === 'string' && typeof parsed.next_at === 'string'
      ? { ...parsed, mythos_models: Array.isArray(parsed.mythos_models) ? parsed.mythos_models.filter((m) => typeof m === 'string') : [] }
      : null;
  } catch {
    return null;
  }
}

/**
 * When the server should read this account's model list, or null when it
 * should not: once per canonical head (`payloadId`), again after an
 * inconclusive answer's backoff, never while the head has a decisive or a
 * head-bound answer. Pure: the obligation selector and the read share it.
 */
export function claudeModelAccessDueAt(input: { payloadId: number | null; state: ClaudeModelAccessState | null }): number | null {
  const { payloadId, state } = input;
  if (payloadId === null) return null;
  if (!state || state.payload_id !== payloadId) return 0;
  if (state.outcome !== 'unavailable') return null;
  const next = Date.parse(state.next_at);
  return Number.isFinite(next) ? next : 0;
}

/**
 * The decisive detection for an account's current head, or null: what the
 * console shows beside the switch and what makes the switch read-only.
 */
export function decisiveModelAccess(
  account: { payloadId?: number | null },
  state: ClaudeModelAccessState | null,
): { served: boolean; checked_at: string; mythos_models: string[] } | null {
  if (!state || !DECISIVE.has(state.outcome) || state.payload_id !== (account.payloadId ?? null)) return null;
  return { served: state.outcome === 'served', checked_at: state.checked_at, mythos_models: state.mythos_models };
}

/**
 * The decisive reading when the account's CVP flag does not follow it, else null: the
 * write after a reading failed (or the server stopped in between). The obligation stays
 * due for it, and the read applies the recorded answer without asking Anthropic again.
 */
export function modelAccessMismatch(
  account: { payloadId?: number | null; cvpVerified?: number | boolean | null },
  state: ClaudeModelAccessState | null,
): { served: boolean } | null {
  const decisive = decisiveModelAccess(account, state);
  return decisive && decisive.served !== !!account.cvpVerified ? { served: decisive.served } : null;
}

export function claudeModelAccessStateOf(snapshot: OwnerStateSnapshot, accountId: number): ClaudeModelAccessState | null {
  return parseClaudeModelAccessState(snapshot.table('versions').get(claudeModelAccessKey(accountId))?.version);
}

function backoff(failures: number): number {
  return Math.min(CLAUDE_MODEL_ACCESS_MAX_RETRY_MS, CLAUDE_MODEL_ACCESS_RETRY_MS * 2 ** Math.max(0, failures - 1));
}

type FetchLike = typeof fetch;
let fetchImpl: FetchLike | null = null;

/** Tests inject a fake transport; `null` restores the global fetch. */
export function setClaudeModelsFetch(impl: FetchLike | null): void {
  fetchImpl = impl;
}

export type ClaudeModelsFetch =
  | { status: 'ok'; ids: string[] }
  | { status: 'rejected'; reason: string }
  | { status: 'unavailable'; reason: string; retryAfterMs?: number };

/** One read of the Models API with an OAuth access token (the call Claude Code's model discovery makes). */
export async function fetchClaudeModels(accessToken: string, cliVersion: string): Promise<ClaudeModelsFetch> {
  // Test suites use fabricated tokens; they opt in by injecting a transport.
  if (!fetchImpl && process.env.VITEST) return { status: 'unavailable', reason: 'transport_disabled' };
  try {
    const response = await (fetchImpl ?? fetch)(CLAUDE_MODELS_URL, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'User-Agent': claudeCliUserAgent(cliVersion),
        'anthropic-version': '2023-06-01',
        'anthropic-beta': 'oauth-2025-04-20',
        'Cache-Control': 'no-cache',
      },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (response.status === 401 || response.status === 403) return { status: 'rejected', reason: `http_${response.status}` };
    if (!response.ok) {
      const after = Number(response.headers.get('retry-after'));
      return {
        status: 'unavailable',
        reason: `http_${response.status}`,
        ...(response.status === 429 && Number.isFinite(after) && after > 0 ? { retryAfterMs: after * 1000 } : {}),
      };
    }
    const body = (await response.json()) as unknown;
    const data = body && typeof body === 'object' && !Array.isArray(body) ? (body as { data?: unknown }).data : undefined;
    if (!Array.isArray(data)) return { status: 'unavailable', reason: 'models_shape' };
    const ids = data
      .map((entry) => (entry && typeof entry === 'object' ? (entry as { id?: unknown }).id : undefined))
      .filter((id): id is string => typeof id === 'string' && id.length > 0);
    // An empty list is no answer: every organization is served some model.
    if (!ids.length) return { status: 'unavailable', reason: 'models_empty' };
    return { status: 'ok', ids };
  } catch (error) {
    return { status: 'unavailable', reason: error instanceof Error && error.name === 'TimeoutError' ? 'timeout' : 'network' };
  }
}

async function writeState(db: Database, accountId: number, state: ClaudeModelAccessState): Promise<void> {
  const row = { name: claudeModelAccessKey(accountId), version: JSON.stringify(state), updatedAt: state.checked_at };
  await mutateOwnerState(ownerRuntimeFor(db), {
    kind: 'models.claude.access_state',
    payload: { account_id: accountId, outcome: state.outcome },
    prepare(ctx) {
      ctx.draft.upsert('versions', row);
      ctx.write((tx) => tx.insert(versions).values(row).onDuplicateKeyUpdate({ set: { version: row.version, updatedAt: row.updatedAt } }));
      return null;
    },
  });
}

export interface ClaudeModelAccessResult {
  /** `backoff`: a forced read found the recorded retry wait still running and asked nothing. */
  outcome: ClaudeModelAccessOutcome | 'not_due' | 'backoff';
  /** The decisive answer, when there is one. */
  served?: boolean;
}

export interface ClaudeModelAccessDeps {
  db: Database;
  keyring?: Keyring;
  validation?: RunnerValidationService;
  now?: () => number;
}

/**
 * Reads one account's model list when its rule says so (or `force`: an
 * operator's Verify, which still honours a running retry wait); records the
 * outcome either way. Setting the CVP flag from a decisive answer is the
 * caller's (`applyClaudeModelAccess`), so this stays a pure read + record.
 */
export async function readClaudeModelAccess(
  deps: ClaudeModelAccessDeps,
  accountId: number,
  opts: { force?: boolean } = {},
): Promise<ClaudeModelAccessResult> {
  const { db } = deps;
  const now = (deps.now ?? Date.now)();
  if (!(await isFleetEngineEnabled(db, ENGINE_CLAUDE))) return { outcome: 'not_due' };
  const snapshot = ownerRuntimeFor(db).state.snapshot();
  const account = snapshot.accounts.get(accountId) ?? null;
  if (!account || account.engine !== ENGINE_CLAUDE || account.state !== 'enabled' || account.mergedIntoAccountId) return { outcome: 'not_due' };
  const payloadId = account.payloadId ?? null;
  const state = claudeModelAccessStateOf(snapshot, accountId);
  if (opts.force) {
    const wait = state && state.payload_id === payloadId && state.outcome === 'unavailable' ? Date.parse(state.next_at) : NaN;
    if (Number.isFinite(wait) && wait > now) return { outcome: 'backoff' };
  } else {
    const due = claudeModelAccessDueAt({ payloadId, state });
    if (due === null) {
      // A recorded decisive reading the flag does not follow (its follow-up failed): apply it again, unasked.
      const decisive = modelAccessMismatch(account, state);
      return decisive ? { outcome: decisive.served ? 'served' : 'not_served', served: decisive.served } : { outcome: 'not_due' };
    }
    if (due > now) return { outcome: 'not_due' };
  }

  const record = async (outcome: ClaudeModelAccessOutcome, reason: string | null, mythos: string[] = [], retryAfterMs?: number) => {
    const failures = outcome === 'unavailable' ? (state?.payload_id === payloadId && state.outcome === 'unavailable' ? state.failures : 0) + 1 : 0;
    const wait = outcome === 'unavailable' ? Math.max(backoff(failures), retryAfterMs ?? 0) : 0;
    await writeState(db, accountId, {
      checked_at: new Date(now).toISOString(),
      outcome,
      reason,
      payload_id: payloadId,
      mythos_models: mythos,
      failures,
      next_at: new Date(now + wait).toISOString(),
    });
  };

  const validation = deps.validation ?? createRunnerValidationService({ db, keyring: deps.keyring });
  const canonical = await validation.resolveCanonicalPayload(ENGINE_CLAUDE, accountId);
  const auth = canonical ? validation.canonicalAuthFromPayload(canonical) : null;
  const credential = auth ? inspectCredential(auth, ENGINE_CLAUDE) : null;
  if (!credential || credential.kind !== 'claude_oauth' || !credential.access.startsWith('sk-ant-oat')) {
    await record('no_credentials', canonical ? 'no Claude OAuth login' : 'no canonical login');
    return { outcome: 'no_credentials' };
  }
  const expires = credential.accessExpiresAt ? Date.parse(credential.accessExpiresAt) : NaN;
  if (Number.isFinite(expires) && expires <= now + ACCESS_MARGIN_MS) {
    await record('access_expired', `access token expired at ${credential.accessExpiresAt}`);
    return { outcome: 'access_expired' };
  }

  const answer = await fetchClaudeModels(credential.access, await claudeCliVersionForUsage(db));
  if (answer.status === 'rejected') {
    await record('rejected', answer.reason);
    return { outcome: 'rejected' };
  }
  if (answer.status === 'unavailable') {
    await record('unavailable', answer.reason, [], answer.retryAfterMs);
    return { outcome: 'unavailable' };
  }
  const mythos = answer.ids.filter((id) => isMythosModel(id));
  const outcome: ClaudeModelAccessOutcome = mythos.length ? 'served' : 'not_served';
  await record(outcome, null, mythos);
  return { outcome, served: outcome === 'served' };
}
