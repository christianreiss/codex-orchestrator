import { desc, eq } from 'drizzle-orm';
import type { Database } from '../db/client.js';
import { claudeUsageSnapshots, providerAccounts, versions } from '../db/schema.js';
import type { Keyring } from '../security/keyring.js';
import { ownerRuntimeFor, mutateOwnerState } from '../control-plane/state/runtime.js';
import { ENGINE_CLAUDE } from '../util/engine.js';
import { RESET_READ_GRACE_MS } from './account-selection.js';
import { inspectCredential } from './auth-generation.js';
import {
  CLAUDE_SHORT_WINDOW_MS,
  CLAUDE_WEEKLY_WINDOW_MS,
  ClaudeUsageService,
  reportedClaudeWindow,
} from './claude-usage.js';
import { isFleetEngineEnabled } from './engine-switch.js';
import { createRunnerValidationService, type RunnerValidationService } from './runner-validation.js';
import {
  CEDAR_EMBER_FALLBACK_CLI,
  CEDAR_EMBER_MIN_CLI,
  claudeCliUserAgent,
  parseCedarEmber,
  type BankedResetStatus,
} from './banked-resets/claude.js';
import { applyBankedResetReading } from './banked-resets/store.js';
import { createVersionSnapshotService } from './version-snapshot.js';
import { versionCompare } from './wrapper-bin-registry.js';

/**
 * Server read of an idle Claude account's usage after a window reset.
 *
 * Claude readings are normally pushed by the clx statusline of a running
 * session (`claude-usage.ts`). An account nobody works on reports nothing, so
 * after its reset the console and the switch policy would keep the pre-reset
 * figure. When a window of the account's newest reading has reset more than
 * `RESET_READ_GRACE_MS` ago and nothing newer arrived (whether or not a session
 * is nominally bound to it), the server asks Anthropic's OAuth usage endpoint
 * once, with the account's canonical access token: the same read-only GET
 * Claude Code's `/usage` makes. Operator request 2026-11-29; it widens the one
 * documented exception (`claude-identity.ts`) to this read.
 *
 * It never refreshes: an expired access token is not spent for a usage read
 * (the refresh spend is licensed only to prove an account before work moves
 * onto it, docs/interface-api.md → Refresh spend). It never runs inference and
 * never marks a login failed; a refusal is recorded only as this read's outcome.
 */
export const CLAUDE_USAGE_URL = 'https://api.anthropic.com/api/oauth/usage';
/**
 * The same read with the banked-reset block (`cedar_ember`), as Claude Code
 * 2.1.333 asks for it; `skip_spend` leaves out the extra-usage spend figures.
 * Anthropic serves the block only to a Claude Code User-Agent
 * (`banked-resets/claude.ts`), so the read names the fleet's Claude Code pin.
 */
export const CLAUDE_USAGE_READ_URL = `${CLAUDE_USAGE_URL}?cedar_ember=1&skip_spend=1`;
export const CLAUDE_USAGE_READ_SOURCE = 'server_read';
/** First backoff after an inconclusive read; doubles per failure up to the cap. */
export const CLAUDE_USAGE_READ_RETRY_MS = 5 * 60_000;
export const CLAUDE_USAGE_READ_MAX_RETRY_MS = 6 * 60 * 60_000;
/** An access token this close to expiry is not used: the read could straddle it. */
const ACCESS_MARGIN_MS = 60_000;
const TIMEOUT_MS = 10_000;

export type ClaudeUsageReadOutcome =
  /** A reading was stored. */
  | 'read'
  /** The provider answered without a usable window; nothing was stored. */
  | 'no_window'
  /** The access token has expired; nothing was sent (no refresh spend). */
  | 'access_expired'
  /** No verified canonical login with an OAuth access token. */
  | 'no_credentials'
  /** Anthropic refused the access token (401/403). */
  | 'rejected'
  /** Timeout, network, 429, 5xx or an unexpected answer. */
  | 'unavailable';

/** Durable per-account record in `versions` (`claude_usage_read:<id>`). Holds no credential material. */
export interface ClaudeUsageReadState {
  attempted_at: string;
  outcome: ClaudeUsageReadOutcome;
  reason: string | null;
  /** The newest snapshot row when the read ran: the record applies only while it is still the newest. */
  row_id: number;
  /** The account's canonical payload then: a head-bound outcome lifts when the head changes. */
  payload_id: number | null;
  failures: number;
  next_at: string;
}

export const claudeUsageReadKey = (accountId: number) => `claude_usage_read:${accountId}`;

/** Outcomes that only a new login (another canonical head) can change. */
const HEAD_BOUND: ReadonlySet<ClaudeUsageReadOutcome> = new Set(['access_expired', 'no_credentials', 'rejected']);

export function parseClaudeUsageReadState(raw: string | null | undefined): ClaudeUsageReadState | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as ClaudeUsageReadState;
    return parsed && typeof parsed === 'object' && typeof parsed.outcome === 'string' && typeof parsed.next_at === 'string'
      ? parsed
      : null;
  } catch {
    return null;
  }
}

interface ReadWindow {
  percent: number | null;
  resetsAt: string | null;
}
export interface ClaudeUsageReadRow {
  id: number;
  fiveHourUsedPercent: number | null;
  fiveHourResetsAt: string | null;
  sevenDayUsedPercent: number | null;
  sevenDayResetsAt: string | null;
}

/** Resets of the windows the reading carries a figure for. */
function readingResets(row: ClaudeUsageReadRow): number[] {
  const windows: ReadWindow[] = [
    { percent: row.fiveHourUsedPercent, resetsAt: row.fiveHourResetsAt },
    { percent: row.sevenDayUsedPercent, resetsAt: row.sevenDayResetsAt },
  ];
  return windows
    .filter((w) => w.percent !== null && w.resetsAt)
    .map((w) => Date.parse(w.resetsAt!))
    .filter(Number.isFinite);
}

/**
 * When the server should read this account, or null when it should not
 * (no reading with a reset yet, or a head-bound outcome on the same head).
 * Pure: the obligation selector and the read itself use the same rule.
 */
export function claudeUsageReadDueAt(input: {
  row: ClaudeUsageReadRow | null;
  payloadId: number | null;
  state: ClaudeUsageReadState | null;
}): number | null {
  const { row, payloadId, state } = input;
  if (!row) return null;
  const resets = readingResets(row);
  if (!resets.length) return null;
  const due = Math.min(...resets) + RESET_READ_GRACE_MS;
  if (!state || state.row_id !== row.id) return due;
  if (HEAD_BOUND.has(state.outcome)) return state.payload_id === payloadId ? null : due;
  const next = Date.parse(state.next_at);
  return Number.isFinite(next) ? Math.max(due, next) : due;
}

function backoff(failures: number): number {
  return Math.min(CLAUDE_USAGE_READ_MAX_RETRY_MS, CLAUDE_USAGE_READ_RETRY_MS * 2 ** Math.max(0, failures - 1));
}

type FetchLike = typeof fetch;
let fetchImpl: FetchLike | null = null;
/** Tests inject a fake transport; `null` restores the global fetch. */
export function setClaudeUsageFetch(impl: FetchLike | null): void {
  fetchImpl = impl;
}

export type ClaudeUsageFetch =
  | { status: 'ok'; fiveHour: unknown; sevenDay: unknown; cedarEmber: unknown }
  | { status: 'rejected'; reason: string }
  | { status: 'unavailable'; reason: string; retryAfterMs?: number };

/**
 * One window of the usage answer in the shape `reportedClaudeWindow` checks:
 * `{utilization: 0..100 | null, resets_at: ISO | null}` (Claude Code 2.1.332
 * documents `utilization` as "Percentage of the window used, 0-100"). A null or
 * missing window, or a null utilization, is no reading, never 0 %.
 */
export function claudeUsageWindow(raw: unknown): { used_percent: number; resets_at: string | null } | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const { utilization, resets_at: reset } = raw as Record<string, unknown>;
  if (typeof utilization !== 'number' || !Number.isFinite(utilization)) return null;
  if (reset !== null && reset !== undefined && typeof reset !== 'string') return null;
  return { used_percent: utilization, resets_at: typeof reset === 'string' && reset.trim() ? reset.trim() : null };
}

/**
 * The Claude Code version the usage read names: the fleet's Claude target
 * (pin or resolved latest), or a known release when it is unknown or too old
 * for the endpoint to serve the banked-reset block.
 */
export async function claudeCliVersionForUsage(db: Database): Promise<string> {
  try {
    const summary = await createVersionSnapshotService({ db, installationId: null }).summary(ENGINE_CLAUDE);
    const version = summary.client_version_override ?? summary.client_version;
    if (version && /^\d+\.\d+\.\d+$/.test(version) && versionCompare(version, CEDAR_EMBER_MIN_CLI) >= 0) return version;
  } catch {
    /* fall back below */
  }
  return CEDAR_EMBER_FALLBACK_CLI;
}

export async function fetchClaudeUsage(accessToken: string, cliVersion: string = CEDAR_EMBER_FALLBACK_CLI): Promise<ClaudeUsageFetch> {
  // Test suites use fabricated tokens; they opt in by injecting a transport.
  if (!fetchImpl && process.env.VITEST) return { status: 'unavailable', reason: 'transport_disabled' };
  try {
    const response = await (fetchImpl ?? fetch)(CLAUDE_USAGE_READ_URL, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'User-Agent': claudeCliUserAgent(cliVersion),
        'Content-Type': 'application/json',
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
    if (!body || typeof body !== 'object' || Array.isArray(body)) return { status: 'unavailable', reason: 'usage_shape' };
    const doc = body as Record<string, unknown>;
    if (!('five_hour' in doc) && !('seven_day' in doc)) return { status: 'unavailable', reason: 'usage_shape' };
    return { status: 'ok', fiveHour: doc.five_hour, sevenDay: doc.seven_day, cedarEmber: doc.cedar_ember };
  } catch (error) {
    return {
      status: 'unavailable',
      reason: error instanceof Error && error.name === 'TimeoutError' ? 'timeout' : 'network',
    };
  }
}

export async function readClaudeUsageReadState(
  reader: Pick<Database, 'select'>,
  accountId: number,
): Promise<ClaudeUsageReadState | null> {
  const owner = ownerRuntimeFor(reader as Database);
  const raw = owner
    ? owner.state.snapshot().table('versions').get(claudeUsageReadKey(accountId))?.version
    : (await reader.select({ version: versions.version }).from(versions).where(eq(versions.name, claudeUsageReadKey(accountId))))[0]?.version;
  return parseClaudeUsageReadState(raw);
}

async function writeState(db: Database, accountId: number, state: ClaudeUsageReadState): Promise<void> {
  const row = { name: claudeUsageReadKey(accountId), version: JSON.stringify(state), updatedAt: state.attempted_at };
  const owner = ownerRuntimeFor(db);
  if (owner) {
    await mutateOwnerState(owner, {
      kind: 'usage.claude.read_state',
      payload: { account_id: accountId, outcome: state.outcome },
      prepare(ctx) {
        ctx.draft.upsert('versions', row);
        ctx.write((tx) =>
          tx.insert(versions).values(row).onDuplicateKeyUpdate({ set: { version: row.version, updatedAt: row.updatedAt } }),
        );
        return null;
      },
    });
    return;
  }
  await db.insert(versions).values(row).onDuplicateKeyUpdate({ set: { version: row.version, updatedAt: row.updatedAt } });
}

async function latestRow(db: Database, accountId: number): Promise<ClaudeUsageReadRow | null> {
  const owner = ownerRuntimeFor(db);
  if (owner) {
    return [...owner.state.snapshot().table('claudeUsageSnapshots').by('accountId', accountId)].sort((a, b) => b.id - a.id)[0] ?? null;
  }
  return (
    (
      await db
        .select()
        .from(claudeUsageSnapshots)
        .where(eq(claudeUsageSnapshots.accountId, accountId))
        .orderBy(desc(claudeUsageSnapshots.id))
        .limit(1)
    )[0] ?? null
  );
}

async function accountRow(db: Database, accountId: number) {
  const owner = ownerRuntimeFor(db);
  if (owner) return owner.state.snapshot().accounts.get(accountId) ?? null;
  return (await db.select().from(providerAccounts).where(eq(providerAccounts.id, accountId)))[0] ?? null;
}

export interface ClaudeUsageReadResult {
  /** `backoff`: a forced read found the provider's recorded retry wait still running and asked nothing. */
  outcome: ClaudeUsageReadOutcome | 'not_due' | 'backoff';
  /** The answer's banked resets changed what the console shows. */
  bankedChanged?: boolean;
  /** The stored reading, when one was stored. */
  stored?: { id: number; fetchedAt: string; fiveHourResetsAt: string | null; sevenDayResetsAt: string | null } | null;
}

export interface ClaudeUsageReaderDeps {
  db: Database;
  keyring?: Keyring;
  validation?: RunnerValidationService;
  now?: () => number;
}

/**
 * Reads one account when its rule says so; records the outcome either way.
 *
 * `force` is an operator's Verify (2026-12-10): one read now, also for an account without a
 * reading yet. It keeps everything else of the rule: the access token only (never a refresh),
 * the head-bound outcomes, and a running retry wait after `unavailable` (answered `backoff`).
 * A forced read without a stored reading records against row 0, which no reading has, so its
 * outcome never holds back the scheduled read.
 */
export async function readClaudeAccountUsage(
  deps: ClaudeUsageReaderDeps,
  accountId: number,
  opts: { force?: boolean } = {},
): Promise<ClaudeUsageReadResult> {
  const { db } = deps;
  const now = (deps.now ?? Date.now)();
  if (!(await isFleetEngineEnabled(db, ENGINE_CLAUDE))) return { outcome: 'not_due' };
  const account = await accountRow(db, accountId);
  if (!account || account.engine !== ENGINE_CLAUDE || account.state !== 'enabled' || account.mergedIntoAccountId)
    return { outcome: 'not_due' };
  const row = await latestRow(db, accountId);
  const state = await readClaudeUsageReadState(db, accountId);
  const payloadId = account.payloadId ?? null;
  const rowId = row?.id ?? 0;
  if (opts.force) {
    const wait = state && state.row_id === rowId && state.outcome === 'unavailable' ? Date.parse(state.next_at) : NaN;
    if (Number.isFinite(wait) && wait > now) return { outcome: 'backoff' };
  } else {
    const due = claudeUsageReadDueAt({ row, payloadId, state });
    if (due === null || due > now || !row) return { outcome: 'not_due' };
  }

  const record = async (outcome: ClaudeUsageReadOutcome, reason: string | null, retryAfterMs?: number) => {
    const failures = outcome === 'unavailable' || outcome === 'no_window' ? (state?.row_id === rowId ? state.failures : 0) + 1 : 0;
    const wait = outcome === 'no_window' ? Math.max(backoff(failures), 30 * 60_000) : Math.max(backoff(failures), retryAfterMs ?? 0);
    await writeState(db, accountId, {
      attempted_at: new Date(now).toISOString(),
      outcome,
      reason,
      row_id: rowId,
      payload_id: payloadId,
      failures,
      next_at: new Date(now + wait).toISOString(),
    });
  };

  const validation = deps.validation ?? createRunnerValidationService({ db, keyring: deps.keyring });
  const canonical = await validation.resolveCanonicalPayload(ENGINE_CLAUDE, accountId);
  const auth = canonical ? validation.canonicalAuthFromPayload(canonical) : null;
  const credential = auth ? inspectCredential(auth, ENGINE_CLAUDE) : null;
  if (!credential || credential.kind !== 'claude_oauth' || !credential.access.startsWith('sk-ant-oat')) {
    await record('no_credentials', canonical ? 'no verified Claude OAuth login' : 'no canonical login');
    return { outcome: 'no_credentials' };
  }
  const expires = credential.accessExpiresAt ? Date.parse(credential.accessExpiresAt) : NaN;
  if (Number.isFinite(expires) && expires <= now + ACCESS_MARGIN_MS) {
    await record('access_expired', `access token expired at ${credential.accessExpiresAt}`);
    return { outcome: 'access_expired' };
  }

  const answer = await fetchClaudeUsage(credential.access, await claudeCliVersionForUsage(db));
  if (answer.status === 'rejected') {
    await record('rejected', answer.reason);
    return { outcome: 'rejected' };
  }
  if (answer.status === 'unavailable') {
    await record('unavailable', answer.reason, answer.retryAfterMs);
    return { outcome: 'unavailable' };
  }
  const at = (deps.now ?? Date.now)();
  // The banked resets come with the same answer; a store failure here must not cost the reading.
  const banked = parseCedarEmber(answer.cedarEmber);
  let bankedChanged = false;
  if (banked) {
    bankedChanged = await storeBankedResets(db, accountId, banked, at);
  }
  const fiveHour = reportedClaudeWindow(claudeUsageWindow(answer.fiveHour), CLAUDE_SHORT_WINDOW_MS, at);
  const sevenDay = reportedClaudeWindow(claudeUsageWindow(answer.sevenDay), CLAUDE_WEEKLY_WINDOW_MS, at);
  let stored: Awaited<ReturnType<ClaudeUsageService['store']>>;
  try {
    stored = await new ClaudeUsageService(db, accountId).store(
      {
        accountId,
        hostId: null,
        source: CLAUDE_USAGE_READ_SOURCE,
        fiveHourUsedPercent: fiveHour?.usedPercent ?? null,
        fiveHourResetsAt: fiveHour?.resetsAt ?? null,
        sevenDayUsedPercent: sevenDay?.usedPercent ?? null,
        sevenDayResetsAt: sevenDay?.resetsAt ?? null,
      },
      at,
    );
  } catch (error) {
    // The provider was asked: record the backoff so the worker's retry does not ask again at once.
    await record('unavailable', 'store_failed').catch(() => undefined);
    throw error;
  }
  if (!stored) {
    await record('no_window', 'the usage answer carried no current window');
    return { outcome: 'no_window', bankedChanged };
  }
  await record('read', null);
  return {
    outcome: 'read',
    bankedChanged,
    stored: { id: stored.id, fetchedAt: stored.fetchedAt, fiveHourResetsAt: stored.fiveHourResetsAt, sevenDayResetsAt: stored.sevenDayResetsAt },
  };
}

async function storeBankedResets(db: Database, accountId: number, status: BankedResetStatus, at: number): Promise<boolean> {
  try {
    const result = await applyBankedResetReading(db, { accountId, engine: ENGINE_CLAUDE, status, source: CLAUDE_USAGE_READ_SOURCE, hostId: null, at });
    return result.changed;
  } catch (error) {
    console.warn('claude usage read: storing banked resets failed', error instanceof Error ? error.message : String(error));
    return false;
  }
}
