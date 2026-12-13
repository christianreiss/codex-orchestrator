import { stageEmulation } from './quota-emulation.js';
import { sameQuotaObservation, stageChatGptQuota } from '../control-plane/state/quota.js';
import { ownerRuntimeFor, mutateOwnerState } from '../control-plane/state/runtime.js';
import type { Database } from '../db/client.js';
import { chatgptUsageSnapshots } from '../db/schema.js';
import { wsPublisher } from '../ws/publisher.js';
import { isoOffsetSeconds, nowIso, parseIso } from '../util/timestamp.js';
import type { Env } from '../env.js';
import type { Keyring } from '../security/keyring.js';
import { createRunnerValidationService, type RunnerValidationService } from './runner-validation.js';
import { ENGINE_CODEX } from '../util/engine.js';
import { isFleetEngineEnabled } from './engine-switch.js';
import { engineDisabled } from './engine-switch/flags.js';
import { noteEarlyReset, type UsageReading } from './quota-reset-early.js';

type Logger = {
  info?: (...args: unknown[]) => void;
  warn?: (...args: unknown[]) => void;
  error?: (...args: unknown[]) => void;
};

export interface FetchResult {
  status: 'ok' | 'rate_limited' | 'error' | 'unavailable';
  snapshot: Record<string, unknown> | null;
  cached: boolean;
  next_eligible_at: string | null;
  error?: string | null;
}

type ChatGptSnapshotRow = typeof chatgptUsageSnapshots.$inferSelect;
type ChatGptSnapshotView = ChatGptSnapshotRow & { refreshError?: string | null; refreshAttemptedAt?: string };
type ChatGptSnapshotInsert = typeof chatgptUsageSnapshots.$inferInsert;

const MIN_REFRESH_SECONDS = 300;
const DEFAULT_BASE_URL = 'https://chatgpt.com/backend-api';
const DEFAULT_TIMEOUT_MS = 10_000;

interface ChatGptWindow {
  used_percent: number | null;
  limit_seconds: number | null;
  reset_after_seconds: number | null;
  reset_at: string | null;
  resets_at: string | null;
}

interface ChatGptUsageDeps {
  accountId?: number;
  env?: Pick<Env, 'CHATGPT_BASE_URL' | 'CHATGPT_USAGE_TIMEOUT'>;
  keyring?: Keyring;
  runnerValidation?: RunnerValidationService;
  fetchImpl?: typeof fetch;
}

function boolFromTinyint(value: number | null | undefined): boolean | null {
  if (value === null || value === undefined) return null;
  return Number(value) === 1;
}

function windowFrom(
  usedPercent: number | null | undefined,
  limitSeconds: number | null | undefined,
  resetAfterSeconds: number | null | undefined,
  resetAt: string | null | undefined,
): ChatGptWindow {
  return {
    used_percent: usedPercent ?? null,
    limit_seconds: limitSeconds ?? null,
    reset_after_seconds: resetAfterSeconds ?? null,
    reset_at: resetAt ?? null,
    resets_at: resetAt ?? null,
  };
}

export function chatGptWindowSummary(row: ChatGptSnapshotView | null) {
  if (!row) return null;
  return {
    primary_used_percent: row.primaryUsedPercent ?? null,
    secondary_used_percent: row.secondaryUsedPercent ?? null,
    spark_primary_used_percent: row.sparkPrimaryUsedPercent ?? null,
    spark_secondary_used_percent: row.sparkSecondaryUsedPercent ?? null,
  };
}

export function normalizeChatGptUsageSnapshot(row: ChatGptSnapshotView): Record<string, unknown> {
  const primaryWindow = windowFrom(
    row.primaryUsedPercent,
    row.primaryLimitSeconds,
    row.primaryResetAfterSeconds,
    row.primaryResetAt,
  );
  const secondaryWindow = windowFrom(
    row.secondaryUsedPercent,
    row.secondaryLimitSeconds,
    row.secondaryResetAfterSeconds,
    row.secondaryResetAt,
  );
  const sparkPrimaryWindow = windowFrom(
    row.sparkPrimaryUsedPercent,
    row.sparkPrimaryLimitSeconds,
    row.sparkPrimaryResetAfterSeconds,
    row.sparkPrimaryResetAt,
  );
  const sparkSecondaryWindow = windowFrom(
    row.sparkSecondaryUsedPercent,
    row.sparkSecondaryLimitSeconds,
    row.sparkSecondaryResetAfterSeconds,
    row.sparkSecondaryResetAt,
  );
  const hasSpark =
    row.sparkLimitName !== null ||
    row.sparkMeteredFeature !== null ||
    row.sparkRateAllowed !== null ||
    row.sparkRateLimitReached !== null ||
    row.sparkPrimaryUsedPercent !== null ||
    row.sparkSecondaryUsedPercent !== null;

  return {
    id: row.id,
    host_id: row.hostId,
    account_id: row.accountId ?? null,
    status: row.status,
    error: row.error,
    refresh_error: row.refreshError ?? null,
    refresh_attempted_at: row.refreshAttemptedAt ?? row.fetchedAt,
    cached: row.refreshAttemptedAt !== undefined,
    plan_type: row.planType,
    rate_allowed: boolFromTinyint(row.rateAllowed),
    rate_limit_reached: boolFromTinyint(row.rateLimitReached),
    active_quota_lane: 'normal',
    primary_used_percent: row.primaryUsedPercent,
    primary_limit_seconds: row.primaryLimitSeconds,
    primary_reset_after_seconds: row.primaryResetAfterSeconds,
    primary_reset_at: row.primaryResetAt,
    secondary_used_percent: row.secondaryUsedPercent,
    secondary_limit_seconds: row.secondaryLimitSeconds,
    secondary_reset_after_seconds: row.secondaryResetAfterSeconds,
    secondary_reset_at: row.secondaryResetAt,
    spark_limit_name: row.sparkLimitName,
    spark_metered_feature: row.sparkMeteredFeature,
    spark_rate_allowed: boolFromTinyint(row.sparkRateAllowed),
    spark_rate_limit_reached: boolFromTinyint(row.sparkRateLimitReached),
    spark_primary_used_percent: row.sparkPrimaryUsedPercent,
    spark_secondary_used_percent: row.sparkSecondaryUsedPercent,
    primary_window: primaryWindow,
    secondary_window: secondaryWindow,
    normal_window: {
      primary_window: primaryWindow,
      secondary_window: secondaryWindow,
    },
    spark_window: hasSpark
      ? {
          primary_window: sparkPrimaryWindow,
          secondary_window: sparkSecondaryWindow,
        }
      : null,
    fetched_at: row.fetchedAt,
    next_eligible_at: row.nextEligibleAt,
  };
}

/** /wham/usage returns Unix seconds; retain compatibility with ISO-string fixtures. */
function normalizeResetAt(value: unknown): string | null {
  if (typeof value === 'string') return value;
  // Bound the seconds before conversion so malformed provider data cannot throw
  // or become an extended-year date that downstream RFC3339 readers reject.
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0 || value >= 253402300800)
    return null;
  return new Date(value * 1000).toISOString();
}

export function parseChatGptUsageJson(json: Record<string, unknown>): Partial<ChatGptSnapshotInsert> {
  const rate = isRecord(json['rate_limit']) ? json['rate_limit'] : {};
  const primary = isRecord(rate['primary_window']) ? rate['primary_window'] : {};
  const secondary = isRecord(rate['secondary_window']) ? rate['secondary_window'] : {};
  const spark = extractSparkRateLimit(json['additional_rate_limits']);
  const sparkRate = isRecord(spark['rate_limit']) ? spark['rate_limit'] : {};
  const sparkPrimary = isRecord(sparkRate['primary_window']) ? sparkRate['primary_window'] : {};
  const sparkSecondary = isRecord(sparkRate['secondary_window']) ? sparkRate['secondary_window'] : {};

  return {
    planType: typeof json['plan_type'] === 'string' ? json['plan_type'] : null,
    rateAllowed: boolToTinyint(rate['allowed']),
    rateLimitReached: boolToTinyint(rate['limit_reached']),
    primaryUsedPercent: normalizeInt(primary['used_percent']),
    primaryLimitSeconds: normalizeInt(primary['limit_window_seconds']),
    primaryResetAfterSeconds: normalizeInt(primary['reset_after_seconds']),
    primaryResetAt: normalizeResetAt(primary['reset_at']),
    secondaryUsedPercent: normalizeInt(secondary['used_percent']),
    secondaryLimitSeconds: normalizeInt(secondary['limit_window_seconds']),
    secondaryResetAfterSeconds: normalizeInt(secondary['reset_after_seconds']),
    secondaryResetAt: normalizeResetAt(secondary['reset_at']),
    sparkLimitName: typeof spark['limit_name'] === 'string' ? spark['limit_name'].trim() : null,
    sparkMeteredFeature:
      typeof spark['metered_feature'] === 'string' ? spark['metered_feature'].trim() : null,
    sparkRateAllowed: boolToTinyint(sparkRate['allowed']),
    sparkRateLimitReached: boolToTinyint(sparkRate['limit_reached']),
    sparkPrimaryUsedPercent: normalizeInt(sparkPrimary['used_percent']),
    sparkPrimaryLimitSeconds: normalizeInt(sparkPrimary['limit_window_seconds']),
    sparkPrimaryResetAfterSeconds: normalizeInt(sparkPrimary['reset_after_seconds']),
    sparkPrimaryResetAt: normalizeResetAt(sparkPrimary['reset_at']),
    sparkSecondaryUsedPercent: normalizeInt(sparkSecondary['used_percent']),
    sparkSecondaryLimitSeconds: normalizeInt(sparkSecondary['limit_window_seconds']),
    sparkSecondaryResetAfterSeconds: normalizeInt(sparkSecondary['reset_after_seconds']),
    sparkSecondaryResetAt: normalizeResetAt(sparkSecondary['reset_at']),
  };
}

export class ChatGptUsageService {
  private readonly validation: RunnerValidationService;
  private readonly fetchImpl: typeof fetch;
  private readonly baseUrl: string;
  private readonly timeoutMs: number;

  constructor(
    private readonly db: Database,
    private readonly log?: Logger,
    private readonly deps: ChatGptUsageDeps = {},
  ) {
    this.validation = deps.runnerValidation ?? createRunnerValidationService({ db, keyring: deps.keyring });
    this.fetchImpl = deps.fetchImpl ?? fetch;
    this.baseUrl = deps.env?.CHATGPT_BASE_URL ?? DEFAULT_BASE_URL;
    this.timeoutMs =
      Math.max(1000, Math.round((deps.env?.CHATGPT_USAGE_TIMEOUT ?? 10) * 1000)) || DEFAULT_TIMEOUT_MS;
  }

  async latest(accountId = this.deps.accountId): Promise<ChatGptSnapshotView | null> {
    const attempt = await this.latestAttempt(false, accountId);
    if (!attempt || attempt.status !== 'error') return attempt;
    const usable = await this.latestAttempt(true, accountId);
    if (!usable) return attempt;
    // Preserve the provider observation and its age. A failed attempt is not a
    // new quota reading, but still controls retry timing and remains visible.
    return {
      ...usable,
      nextEligibleAt: attempt.nextEligibleAt,
      refreshError: attempt.error,
      refreshAttemptedAt: attempt.fetchedAt,
    };
  }

  private async latestAttempt(usableOnly = false, accountId = this.deps.accountId): Promise<ChatGptSnapshotRow | null> {
    const owner = ownerRuntimeFor(this.db);
    owner.assertOwner();
    const snapshot = owner.state.snapshot();
    const row = snapshot
      .table('chatgptUsageSnapshots')
      .by('accountId', accountId ?? null)
      .filter((r) => !usableOnly || ['ok', 'rate_limited'].includes(r.status))
      .sort((a, b) => b.fetchedAt.localeCompare(a.fetchedAt) || b.id - a.id)[0];
    if (!row) return null;
    return {
      ...row,
      error: snapshot.content('chatgptUsageSnapshots', row.id, 'error') ?? null,
    };
  }

  async fetchLatest(force = false, signal?: AbortSignal): Promise<FetchResult> {
    signal?.throwIfAborted();
    const latest = await this.latest();
    signal?.throwIfAborted();
    // Codex switched off fleet-wide: never call the provider. The last stored
    // snapshot (if any) is still served, marked as cached.
    if (!(await isFleetEngineEnabled(this.db, 'codex'))) {
      return {
        status: latest ? 'ok' : 'unavailable',
        snapshot: latest ? this.normalizeSnapshot(latest) : null,
        cached: true,
        next_eligible_at: latest?.nextEligibleAt ?? null,
        error: 'engine_disabled',
      };
    }
    const now = Date.now();
    const nextEligibleAt = latest?.nextEligibleAt ?? null;
    const nextTs = nextEligibleAt ? (parseIso(nextEligibleAt)?.getTime() ?? 0) : 0;
    if (!force && latest && nextTs > now) {
      return {
        status:
          latest.refreshAttemptedAt || latest.status === 'error'
            ? 'error'
            : latest.status === 'rate_limited'
              ? 'rate_limited'
              : 'ok',
        snapshot: this.normalizeSnapshot(latest),
        cached: true,
        next_eligible_at: nextEligibleAt,
        error: latest.refreshError ?? latest.error,
      };
    }

    return this.fetchAndStore(signal);
  }

  async refresh(): Promise<FetchResult> {
    const previous = await this.latestAttempt();
    const result = await this.fetchLatest(true);
    if (!previous || result.snapshot?.['id'] !== previous.id) {
      wsPublisher.publish('chatgpt.usage.updated', {
        fetched_at: (result.snapshot?.['fetched_at'] as string | undefined) ?? nowIso(),
      });
    }
    return result;
  }

  async dailyUsage(
    row: ChatGptSnapshotRow,
    now = new Date(),
  ): Promise<{
    daily_used_percent: number | null;
    daily_baseline_at: string | null;
  }> {
    const unavailable = { daily_used_percent: null, daily_baseline_at: null };
    const observed = parseIso(row.fetchedAt);
    const midnight = new Date(now);
    midnight.setUTCHours(0, 0, 0, 0);
    const weeklyUsed = (
      snapshot: Pick<
        ChatGptSnapshotRow,
        'primaryLimitSeconds' | 'primaryUsedPercent' | 'secondaryLimitSeconds' | 'secondaryUsedPercent'
      >,
    ) =>
      snapshot.primaryLimitSeconds === 604800 && snapshot.primaryUsedPercent !== null
        ? snapshot.primaryUsedPercent
        : snapshot.secondaryLimitSeconds === 604800
          ? snapshot.secondaryUsedPercent
          : null;
    const current = weeklyUsed(row);
    if (
      !observed ||
      observed < midnight ||
      observed > now ||
      current === null ||
      !['ok', 'rate_limited'].includes(row.status)
    )
      return unavailable;
    // Restore the legacy UTC-day delta, using the actual weekly slot (providers
    // can move it between primary and secondary) and this account's observations.
    const owner = ownerRuntimeFor(this.db);
    const baseline = owner.state
          .snapshot()
          .table('chatgptUsageSnapshots')
          .all()
          .filter(
            (r) =>
              r.accountId === (this.deps.accountId ?? null) &&
              ['ok', 'rate_limited'].includes(r.status) &&
              r.fetchedAt >= midnight.toISOString() &&
              r.fetchedAt <= row.fetchedAt &&
              weeklyUsed(r) !== null,
          )
          .sort((a, b) => a.fetchedAt.localeCompare(b.fetchedAt) || a.id - b.id)[0];
    const initial = baseline ? weeklyUsed(baseline) : null;
    if (!baseline || initial === null) return unavailable;
    return {
      daily_used_percent: Math.max(0, current - initial),
      daily_baseline_at: baseline.fetchedAt,
    };
  }

  private normalizeSnapshot(row: ChatGptSnapshotView): Record<string, unknown> {
    return normalizeChatGptUsageSnapshot(row);
  }

  private async fetchAndStore(signal?: AbortSignal): Promise<FetchResult> {
    const now = nowIso();
    const nextEligible = isoOffsetSeconds(MIN_REFRESH_SECONDS);
    const canonical = await this.validation.resolveCanonicalPayload(ENGINE_CODEX, this.deps.accountId);
    signal?.throwIfAborted();
    const auth = canonical ? this.validation.canonicalAuthFromPayload(canonical) : null;
    if (!auth) {
      return this.storeError('missing_canonical_auth', 'Canonical Codex auth.json not available');
    }

    const tokens = isRecord(auth['tokens']) ? auth['tokens'] : null;
    const accessToken = typeof tokens?.['access_token'] === 'string' ? tokens['access_token'].trim() : '';
    if (!accessToken) {
      return this.storeError('missing_token', 'access_token missing or empty in canonical auth.json');
    }
    const accountId =
      typeof tokens?.['account_id'] === 'string' && tokens['account_id'].trim()
        ? tokens['account_id'].trim()
        : null;

    const response = await this.requestUsage(accessToken, accountId, signal);

    // A non-2xx status (e.g. 429 once the account is already at its limit)
    // still carries a usable rate_limit payload from chatgpt.com in most
    // cases — discarding it here blanks out the dashboard's used_percent
    // right when the user most needs to see it. Only fall back to a bare
    // error when the body itself has no usable rate_limit data.
    const usablePayload = response.json !== null && isRecord(response.json['rate_limit']);
    if (response.error && !usablePayload) {
      return this.storeError(response.error, response.error, response.status);
    }

    const parsed = parseChatGptUsageJson(response.json as Record<string, unknown>);
    const status: 'ok' | 'rate_limited' = response.error ? 'rate_limited' : 'ok';
    const previous = this.deps.accountId === undefined ? null : await this.latestAttempt(true);
    const row = await this.insertSnapshot({
      ...parsed,
      status,
      error: response.error ?? null,
      fetchedAt: now,
      nextEligibleAt: nextEligible,
      createdAt: now,
    });
    this.log?.info?.({ status, fetched_at: row.fetchedAt }, 'chatgpt.usage refreshed');
    if (this.deps.accountId !== undefined && previous && previous.id !== row.id) await this.noteEarlyReset(previous, row);
    return {
      status,
      snapshot: this.normalizeSnapshot(row),
      cached: false,
      next_eligible_at: row.nextEligibleAt,
      error: response.error ?? null,
    };
  }

  private async requestUsage(
    accessToken: string,
    accountId: string | null,
    signal?: AbortSignal,
  ): Promise<
    | { status: number; body: string; json: Record<string, unknown>; error: null }
    | { status: number; body: string; json: Record<string, unknown> | null; error: string }
  > {
    const url = `${this.baseUrl.replace(/\/+$/, '')}/wham/usage`;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.timeoutMs);
    const requestSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    try {
      const headers: Record<string, string> = {
        Authorization: `Bearer ${accessToken}`,
        Accept: 'application/json',
        'User-Agent': 'codex-auth',
      };
      if (accountId) headers['ChatGPT-Account-Id'] = accountId;
      requestSignal.throwIfAborted();
      const res = await this.fetchImpl(url, { headers, signal: requestSignal });
      const body = await res.text();
      requestSignal.throwIfAborted();
      let json: unknown = null;
      try {
        json = body ? JSON.parse(body) : null;
      } catch (err) {
        return {
          status: res.status,
          body,
          json: null,
          error: err instanceof Error ? err.message : 'Invalid JSON payload',
        };
      }
      if (!res.ok) {
        return {
          status: res.status,
          body,
          json: isRecord(json) ? json : null,
          error: `HTTP ${res.status}`,
        };
      }
      if (!isRecord(json)) {
        return { status: res.status, body, json: null, error: 'Invalid JSON payload' };
      }
      return { status: res.status, body, json, error: null };
    } catch (err) {
      signal?.throwIfAborted();
      const message = err instanceof Error ? err.message : 'fetch failed';
      return { status: 0, body: '', json: null, error: message };
    } finally {
      clearTimeout(timeout);
    }
  }

  private async storeError(
    reason: string,
    message: string,
    httpStatus: number | null = null,
  ): Promise<FetchResult> {
    const now = nowIso();
    const row = await this.insertSnapshot({
      status: 'error',
      error: message,
      fetchedAt: now,
      nextEligibleAt: isoOffsetSeconds(MIN_REFRESH_SECONDS),
      createdAt: now,
    });
    this.log?.warn?.(
      { reason, http_status: httpStatus, fetched_at: row.fetchedAt },
      'chatgpt.usage refresh failed',
    );
    const usable = await this.latestAttempt(true);
    const snapshot = usable
      ? {
          ...usable,
          nextEligibleAt: row.nextEligibleAt,
          refreshError: message,
          refreshAttemptedAt: row.fetchedAt,
        }
      : row;
    return {
      status: 'error',
      snapshot: this.normalizeSnapshot(snapshot),
      cached: usable !== null,
      next_eligible_at: row.nextEligibleAt,
      error: message,
    };
  }

  /**
   * An off-schedule reset (OpenAI's free resets): the used share fell far while the
   * previous reading's reset was still ahead. Ends the exhaustion marker, re-evaluates
   * the pool and records it for the console and the push (quota-reset-early.ts).
   * Never fails the refresh.
   */
  private async noteEarlyReset(previous: ChatGptSnapshotRow, row: ChatGptSnapshotRow): Promise<void> {
    const reading = (r: ChatGptSnapshotRow): UsageReading => ({
      at: r.fetchedAt,
      short: { used: r.primaryUsedPercent ?? null, resetsAt: r.primaryResetAt ?? null },
      long: { used: r.secondaryUsedPercent ?? null, resetsAt: r.secondaryResetAt ?? null },
    });
    try {
      const record = await noteEarlyReset(this.db, ENGINE_CODEX, this.deps.accountId!, reading(previous), reading(row));
      if (!record) return;
      this.log?.info?.({ account_id: this.deps.accountId, resets: record.resets }, 'chatgpt.usage early reset');
      if (this.deps.keyring) {
        const { AccountSwitchService } = await import('./account-switch.js');
        await new AccountSwitchService(this.db, this.deps.keyring).evaluate(ENGINE_CODEX);
      }
    } catch (err) {
      this.log?.warn?.({ err }, 'chatgpt.usage early reset not recorded');
    }
  }

  private async insertSnapshot(values: ChatGptSnapshotInsert): Promise<ChatGptSnapshotRow> {
    const owner = ownerRuntimeFor(this.db);
    let inserted: ChatGptSnapshotRow | undefined;
    await mutateOwnerState(owner, {
      kind: 'provider.chatgpt.usage',
      payload: { accountId: this.deps.accountId ?? null, fetchedAt: values.fetchedAt },
      prepare: (context) => {
        const account =
          this.deps.accountId === undefined ? null : context.snapshot.accounts.get(this.deps.accountId);
        if (
          this.deps.accountId !== undefined &&
          (!account ||
            account.engine !== 'codex' ||
            account.state !== 'enabled' ||
            account.mergedIntoAccountId)
        )
          throw new Error('Usage account is no longer eligible');
        if (engineDisabled(context.snapshot, 'codex'))
          throw new Error('Codex engine is disabled');
        const row = {
          hostId: null,
          planType: null,
          rateAllowed: null,
          rateLimitReached: null,
          primaryUsedPercent: null,
          primaryLimitSeconds: null,
          primaryResetAfterSeconds: null,
          primaryResetAt: null,
          secondaryUsedPercent: null,
          secondaryLimitSeconds: null,
          secondaryResetAfterSeconds: null,
          secondaryResetAt: null,
          sparkLimitName: null,
          sparkMeteredFeature: null,
          sparkRateAllowed: null,
          sparkRateLimitReached: null,
          sparkPrimaryUsedPercent: null,
          sparkPrimaryLimitSeconds: null,
          sparkPrimaryResetAfterSeconds: null,
          sparkPrimaryResetAt: null,
          sparkSecondaryUsedPercent: null,
          sparkSecondaryLimitSeconds: null,
          sparkSecondaryResetAfterSeconds: null,
          sparkSecondaryResetAt: null,
          error: null,
          ...values,
          accountId: this.deps.accountId ?? null,
        };
        stageEmulation(context, 'codex', row);
        const prior = context.snapshot
          .table('chatgptUsageSnapshots')
          .by('accountId', row.accountId)
          .slice()
          .sort((a, b) => b.id - a.id)[0];
        if (
          prior &&
          row.status === 'ok' &&
          prior.status === 'ok' &&
          prior.createdAt.slice(0, 10) === row.createdAt.slice(0, 10) &&
          sameQuotaObservation(prior, row)
        ) {
          inserted = { ...row, id: prior.id, createdAt: prior.createdAt } as ChatGptSnapshotRow;
          stageChatGptQuota(context.draft, inserted);
          return null;
        }
        context.write(async (tx) => {
          const result = await tx.insert(chatgptUsageSnapshots).values(row);
          const id = (result as unknown as [{ insertId?: number }])[0]?.insertId;
          if (!id) throw new Error('Missing usage snapshot insert ID');
          inserted = { ...row, id } as ChatGptSnapshotRow;
          // Bounded like hydration; without this every changed poll stayed in RAM until restart.
          stageChatGptQuota(context.draft, inserted);
        });
        return null;
      },
    });
    if (!inserted) throw new Error('Usage snapshot was not persisted');
    return inserted;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function boolToTinyint(value: unknown): number | null {
  if (typeof value === 'boolean') return value ? 1 : 0;
  return null;
}

function normalizeInt(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n) || n < 0) return null;
  return Math.trunc(n);
}

function extractSparkRateLimit(limits: unknown): Record<string, unknown> {
  if (!Array.isArray(limits)) return {};
  let winner: Record<string, unknown> = {};
  let winnerScore = 0;
  for (const candidate of limits) {
    if (!isRecord(candidate)) continue;
    const rate = candidate['rate_limit'];
    if (!isRecord(rate)) continue;
    const limitName =
      typeof candidate['limit_name'] === 'string' ? candidate['limit_name'].toLowerCase().trim() : '';
    const meteredFeature =
      typeof candidate['metered_feature'] === 'string'
        ? candidate['metered_feature'].toLowerCase().trim()
        : '';
    let score = 0;
    if (limitName.includes('spark')) score = 3;
    else if (meteredFeature.includes('spark')) score = 2;
    else if (meteredFeature.includes('bengalfox')) score = 1;
    if (score > winnerScore) {
      winner = candidate;
      winnerScore = score;
    }
  }
  return winnerScore > 0 ? winner : {};
}
