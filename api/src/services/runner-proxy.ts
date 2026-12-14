import { ownerRuntimeFor, mutateOwnerState } from '../control-plane/state/runtime.js';
import { stageDelete } from '../control-plane/state/rows.js';
import { randomBytes } from 'node:crypto';
import { inspectCredential } from './auth-generation.js';
import { assessLoginExpiry, type LoginExpiry } from './login-expiry.js';
import { ServiceUnavailableError, ValidationError } from '../http/errors.js';
import type { Env } from '../env.js';
import {
  resolveEngineCredentialVerdict,
  resolvePooledCanonicalPayload,
  type EngineCredentialState,
  type RunnerValidationService,
} from './runner-validation.js';
import type { CanonicalAuthStoreService } from './canonical-auth-store.js';
import { ENGINE_CLAUDE, ENGINE_CODEX, ENGINE_GROK, ENGINE_KIMI, ENGINE_LABELS, parseEngine, type Engine } from '../util/engine.js';
import type { Database } from '../db/client.js';
import { authSeedTokens } from '../db/schema.js';
import { isoOffsetSeconds, nowIso } from '../util/timestamp.js';
import { sha256Hex } from '../security/hash.js';

type Logger = {
  info?: (...args: unknown[]) => void;
  warn?: (...args: unknown[]) => void;
  error?: (...args: unknown[]) => void;
};

export interface RunnerStatus {
  configured: boolean;
  url: string | null;
  ready: boolean;
  detail: string;
  state?: 'idle' | 'ok' | 'fail';
  last_run?: string | null;
  last_error?: string | null;
  last_result?: Record<string, unknown> | null;
  engines?: {
    codex: RunnerEngineStatus;
    claude: RunnerEngineStatus;
    grok: RunnerEngineStatus;
    kimi: RunnerEngineStatus;
  };
}

export interface RunnerEngineStatus {
  login_expiry?: LoginExpiry;
  state: string | null;
  last_check: string | null;
  last_ok: string | null;
  last_fail: string | null;
  last_run: string | null;
  last_error: string | null;
}

/**
 * The manual runner trigger takes no parameters.
 *
 * It used to declare `prompt`, `model`, `reasoning_effort`, `preview` and
 * `timeout_seconds`. Only `timeout_seconds` ever reached anything, and now that
 * verification runs through the canonical store's own pipeline not even that
 * does — so the whole shape is gone rather than left as a contract the service
 * cannot honor. `assertNoRunRequestFields` rejects a body that still sends them
 * instead of accepting and discarding it.
 */
export type RunnerRunRequest = Record<string, never>;

export interface RunnerRunResult {
  status: 'ok' | 'fail' | 'unconfigured';
  engine?: Engine;
  /**
   * The canonical store's verdict, verbatim:
   *   verified — the credential proved live
   *   failed   — the provider rejected it; the payload is quarantined
   *   unknown  — nothing was proven (runner unreachable, or the credential
   *              cannot be probed without spending its refresh token)
   */
  verdict?: 'verified' | 'failed' | 'unknown';
  /** True when this pass replaced the canonical head with refreshed bytes. */
  applied?: boolean;
  /** True only when a live probe actually ran; absent reachability is not `false`. */
  probed?: boolean;
  reason?: string;
  detail?: string;
  reachable?: boolean;
  latency_ms?: number;
  canonical_digest_before?: string;
  canonical_digest?: string;
  canonical_last_refresh?: string;
  payload_id?: number;
  [key: string]: unknown;
}

export interface SeedTokenGrant {
  accountId?: number;
  token: string;
  baseUrl: string;
  engine: Engine;
  expiresAt: string;
  createdAt: string;
}

/**
 * The two writes `seedCommand` needs, and nothing else.
 *
 * A narrow port rather than the whole `Database`: the service previously took
 * an optional `db`, and the absent case returned `{status:'ok', queued:true}` —
 * a seed command that was never issued, reported as issued. A required port
 * makes that branch unrepresentable.
 */
export interface SeedTokenStore {
  issue(grant: SeedTokenGrant): Promise<void>;
}

/** Reads the `versions` rows that carry runner telemetry. */
export type RunnerTelemetryReader = () => Promise<Map<string, string>>;

export interface RunnerProxyDeps {
  runnerValidation: RunnerValidationService;
  authStore: CanonicalAuthStoreService;
  seedTokens: SeedTokenStore;
  readTelemetry: RunnerTelemetryReader;
  /** Enabled provider accounts of an engine (`enabledProviderAccountIds`). */
  poolAccountIds: (engine: Engine) => Promise<number[]>;
  /** The account's display name, to name a failed credential. */
  accountLabel?: (accountId: number) => string | null;
}

export function createSeedTokenStore(db: Database): SeedTokenStore {
  return {
    async issue(grant) {
      const owner=ownerRuntimeFor(db);
      await mutateOwnerState(owner,{kind:'auth.seed.issue',payload:{accountId:grant.accountId??null,tokenHash:sha256Hex(grant.token),baseUrl:grant.baseUrl,engine:grant.engine,expiresAt:grant.expiresAt},prepare(ctx){
              if(grant.accountId&&ctx.snapshot.table('providerAccounts').get(grant.accountId)?.engine!==grant.engine)throw new ValidationError('Seed account is unavailable');
              for(const row of ctx.draft.table('authSeedTokens').all())if(Date.parse(row.expiresAt)<Date.now())stageDelete(ctx,'authSeedTokens',row.id);
              const values={accountId:grant.accountId??null,token:sha256Hex(grant.token),tokenEnc:null,baseUrl:grant.baseUrl,engine:grant.engine,expiresAt:grant.expiresAt,usedAt:null,createdAt:grant.createdAt};
              ctx.write(async tx=>{const [inserted]=await tx.insert(authSeedTokens).values(values);ctx.draft.upsert('authSeedTokens',{...values,id:Number(inserted.insertId)});});return null;
            }});return;
    },
  };
}

export function createRunnerTelemetryReader(db: Database): RunnerTelemetryReader {
  return async () => {
    const owner=ownerRuntimeFor(db);owner.assertOwner();return new Map(owner.state.snapshot().settings.all().map(row=>[row.name,row.version]));
  };
}

/** Names an account for a failed credential check; `null` once the account is gone. */
export function createAccountLabelReader(db: Database): (accountId: number) => string | null {
  return (accountId) => ownerRuntimeFor(db).state.snapshot().accounts.get(accountId)?.label || null;
}

/**
 * Reject a manual-run body that carries fields the endpoint cannot honor.
 *
 * Accepting `{"prompt": "..."}` and silently ignoring it is the failure mode
 * this exists to prevent: the caller believes it ran a prompt.
 */
export function assertNoRunRequestFields(body: unknown): void {
  if (body === undefined || body === null) return;
  if (typeof body !== 'object' || Array.isArray(body)) {
    throw new ValidationError('Runner run takes no request body', {
      extra: { code_detail: 'runner_run_body_not_allowed' },
    });
  }
  const keys = Object.keys(body as Record<string, unknown>);
  if (keys.length > 0) {
    throw new ValidationError(`Runner run takes no parameters; received ${keys.sort().join(', ')}`, {
      extra: { code_detail: 'runner_run_body_not_allowed', unexpected: keys.sort() },
    });
  }
}

export class RunnerProxyService {
  constructor(
    private readonly env: Env,
    private readonly log: Logger | undefined,
    private readonly deps: RunnerProxyDeps,
  ) {}

  async status(): Promise<RunnerStatus> {
    const url = this.env.AUTH_RUNNER_URL ?? null;
    const secret = this.env.AUTH_RUNNER_SHARED_SECRET ?? '';
    const persisted = await this.readPersistedStatus();
    if (!url) {
      return {
        ...persisted,
        configured: false,
        url: null,
        ready: false,
        detail: 'AUTH_RUNNER_URL is not set',
      };
    }
    if (!secret) {
      return {
        ...persisted,
        configured: true,
        url,
        ready: false,
        detail: 'AUTH_RUNNER_SHARED_SECRET missing',
      };
    }
    return {
      configured: true,
      url,
      ready: true,
      detail: 'configured',
      ...persisted,
    };
  }

  /**
   * Force one verification pass for `engine`.
   *
   * This runs the *same* pipeline as the background worker and the store path:
   * `ensureServedVerification` normalizes and structurally validates any
   * refreshed credentials, promotes them under a compare-and-swap against the
   * canonical head, encrypts them through the store gate, and quarantines what
   * it cannot use. The manual trigger previously probed the runner directly and
   * dropped `updated_auth` on the floor, so a refresh performed on an operator's
   * click was thrown away while the docs claimed the result reported `applied`.
   *
   * Nothing here returns credential bytes. The result carries digests, an id,
   * and a verdict — never `auth`, never `updated_auth`.
   */
  async run(payload: RunnerRunRequest, engine: Engine): Promise<RunnerRunResult> {
    assertNoRunRequestFields(payload);

    const status = await this.status();
    if (!status.ready) {
      return {
        status: status.configured ? 'fail' : 'unconfigured',
        engine,
        detail: status.detail,
        reason: status.detail,
        probed: false,
      };
    }

    const validation = this.deps.runnerValidation;
    const row = await this.pooledPayload(engine);
    const validated = row ? validation.validateCanonicalPayload(row) : null;
    const auth = row ? validation.canonicalAuthFromPayload(row) : null;
    if (!row || !validated || !auth) {
      const label = ENGINE_LABELS[engine];
      const detail = `${label} canonical auth payload unavailable or invalid`;
      return { status: 'fail', engine, reason: detail, detail, probed: false };
    }

    const before = validated.digest;
    const verdict = await this.deps.authStore.ensureServedVerification({
      engine,
      hostId: null,
      row,
      auth: engine === ENGINE_GROK || engine === ENGINE_KIMI ? validated.auth : auth,
      digest: validated.digest,
      lastRefresh: validated.last_refresh,
      // An operator pressing "run verification" is asking for a live answer,
      // not for whatever the last pass cached.
      ttlSeconds: 0,
      forceLive: true,
    });

    const applied = verdict.refreshed || verdict.digest !== before;
    const result: RunnerRunResult = {
      status: verdict.state === 'verified' ? 'ok' : 'fail',
      engine,
      verdict: verdict.state,
      applied,
      probed: verdict.probe !== undefined,
      canonical_digest_before: before,
      canonical_digest: verdict.digest,
      canonical_last_refresh: verdict.lastRefresh,
      payload_id: row.id,
      detail: runVerdictDetail(verdict.state, applied, verdict.reason),
    };
    if (verdict.reason !== undefined) result.reason = verdict.reason;
    if (verdict.probe) {
      result.reachable = verdict.probe.reachable;
      if (verdict.probe.latencyMs !== undefined) result.latency_ms = verdict.probe.latencyMs;
    }
    return result;
  }

  async seedCommand(payload: Record<string, unknown>): Promise<{
    status: string;
    queued: boolean;
    command: string;
    expires_at: string;
    engine: Engine;
  }> {
    const baseUrl = resolveSeedBaseUrl(this.env, payload);
    if (!baseUrl) {
      throw new ServiceUnavailableError(
        'Unable to determine public base URL for seed command. Set PUBLIC_BASE_URL.',
        'public_base_url_missing',
      );
    }

    const ttlRaw = this.env.AUTH_SEED_TOKEN_TTL_SECONDS;
    const ttlSeconds = typeof ttlRaw === 'number' && ttlRaw > 0 ? ttlRaw : 900;
    const expiresAt = isoOffsetSeconds(ttlSeconds);
    const createdAt = nowIso();
    const engine: Engine = payload.engine !== undefined ? parseEngine(payload.engine) : ENGINE_CODEX;

    const token = randomBytes(32).toString('hex');
    await this.deps.seedTokens.issue({
      token,
      baseUrl,
      engine,
      expiresAt,
      createdAt,
      accountId: typeof payload.account_id === 'number' ? payload.account_id : undefined,
    });
    this.log?.info?.({ engine, expires_at: expiresAt }, 'runner-proxy.seedCommand issued');

    const command = `curl -fsSL "${baseUrl.replace(/\/+$/, '')}/seed/auth/${token}" | bash`;
    return { status: 'ok', queued: true, command, expires_at: expiresAt, engine };
  }

  private async readPersistedStatus(): Promise<Partial<RunnerStatus>> {
    const map = await this.deps.readTelemetry();
    const [codexAuth, claudeAuth, grokAuth, kimiAuth] = await Promise.all([
      this.canonicalStatus(ENGINE_CODEX),
      this.canonicalStatus(ENGINE_CLAUDE),
      this.canonicalStatus(ENGINE_GROK),
      this.canonicalStatus(ENGINE_KIMI),
    ]);
    const codex = normalizeRunnerEngineStatus(runnerEngineStatus(map, ''), 'Codex', codexAuth);
    const claude = normalizeRunnerEngineStatus(runnerEngineStatus(map, '_claude'), 'Claude', claudeAuth);
    codex.login_expiry = codexAuth.expiry;
    claude.login_expiry = claudeAuth.expiry;
    const grok = normalizeRunnerEngineStatus(runnerEngineStatus(map, '_grok'), 'Grok', grokAuth);
    grok.login_expiry = grokAuth.expiry;
    const kimi = normalizeRunnerEngineStatus(runnerEngineStatus(map, '_kimi'), 'Kimi', kimiAuth);
    kimi.login_expiry = kimiAuth.expiry;
    const state = kimi.state === 'fail' || codex.state === 'fail' || claude.state === 'fail' || grok.state === 'fail'
      ? 'fail'
      : kimi.state === 'ok' || codex.state === 'ok' || claude.state === 'ok' || grok.state === 'ok'
        ? 'ok'
        : 'idle';
    const lastRun = latestIso(kimi.last_check, kimi.last_ok, kimi.last_fail, codex.last_check, claude.last_check, grok.last_check, codex.last_ok, claude.last_ok, grok.last_ok, codex.last_fail, claude.last_fail, grok.last_fail);

    return {
      state,
      last_run: lastRun,
      last_error: state === 'fail' ? latestFailureLabel(codex, claude, grok, kimi) : null,
      last_result: { codex, claude, grok, kimi },
      engines: { codex, claude, grok, kimi },
      ...canonicalStatusDetail(codexAuth.verified, claudeAuth.verified, grokAuth.verified, kimiAuth.verified),
    };
  }

  /** The head while it is verified, else a verified enabled account; see resolvePooledCanonicalPayload. */
  private async pooledPayload(engine: Engine) {
    return resolvePooledCanonicalPayload(this.deps.runnerValidation, engine, await this.deps.poolAccountIds(engine));
  }

  /**
   * The engine's credential verdict over its serving credentials, not the
   * telemetry: the worker writes telemetry from the primary head only, so it
   * reads "fail" while another enabled account serves (OVERVIEW-05 case B),
   * and a reused database can retain telemetry after its canonical auth was
   * removed. Telemetry only dates a verdict that agrees with it.
   */
  private async canonicalStatus(engine: Engine): Promise<EngineCredential> {
    const validation = this.deps.runnerValidation;
    const verdict = await resolveEngineCredentialVerdict(validation, engine, await this.deps.poolAccountIds(engine));
    const row = verdict.row;
    const auth = row ? validation.canonicalAuthFromPayload(row) : null;
    // A failed verification must not hide the selected login's expiry.
    const validated = validation.validateCanonicalPayload(row);
    const verified = verdict.state === 'verified' && validated !== null && auth !== null;
    const accountId = row?.accountId ?? null;
    return {
      state: verified ? 'verified' : verdict.state === 'verified' ? 'none' : verdict.state,
      verified,
      checkedAt: row?.verificationCheckedAt ?? null,
      reason: row?.verificationReason ?? null,
      account: accountId === null ? null : (this.deps.accountLabel?.(accountId) ?? `account ${accountId}`),
      expiry:
        engine === ENGINE_CODEX
          ? { state: 'not_applicable', expires_at: null, days_remaining: null }
          : assessLoginExpiry(validated ? inspectCredential(validated.auth, engine) : null),
    };
  }
}

interface EngineCredential {
  state: EngineCredentialState;
  verified: boolean;
  /** When the described credential was last checked. */
  checkedAt: string | null;
  reason: string | null;
  /** Display name of the credential's account; null for an accountless head. */
  account: string | null;
  expiry: LoginExpiry;
}

function runVerdictDetail(
  state: 'verified' | 'failed' | 'unknown',
  applied: boolean,
  reason?: string,
): string {
  if (state === 'verified') {
    return applied
      ? 'Runner verification ok; refreshed credentials promoted to canonical'
      : 'Runner verification ok';
  }
  if (state === 'failed') return reason ?? 'Runner verification failed';
  return reason ?? 'Runner verification inconclusive; canonical auth unchanged';
}

function resolveSeedBaseUrl(env: Env, payload: Record<string, unknown>): string {
  const fromPayload = typeof payload.base_url === 'string' ? payload.base_url.trim() : '';
  if (fromPayload !== '') return fromPayload.replace(/\/+$/, '');
  const fromEnv = typeof env.PUBLIC_BASE_URL === 'string' ? env.PUBLIC_BASE_URL.trim() : '';
  if (fromEnv !== '') return fromEnv.replace(/\/+$/, '');
  return '';
}

function runnerEngineStatus(map: Map<string, string>, suffix: '' | '_claude' | '_grok' | '_kimi') {
  return {
    state: map.get(`runner_state${suffix}`) ?? null,
    last_check: map.get(`runner_last_check${suffix}`) ?? null,
    last_ok: map.get(`runner_last_ok${suffix}`) ?? null,
    last_fail: map.get(`runner_last_fail${suffix}`) ?? null,
  };
}

const IDLE_ENGINE_STATUS: RunnerEngineStatus = {
  state: 'idle',
  last_check: null,
  last_ok: null,
  last_fail: null,
  last_run: null,
  last_error: null,
};

/**
 * One engine's line: the verdict comes from the credentials, the times from
 * telemetry where it agrees. A verified engine never shows the primary head's
 * failure, and an engine whose every credential failed is "fail", not idle.
 */
function normalizeRunnerEngineStatus(
  status: ReturnType<typeof runnerEngineStatus>,
  label: 'Codex' | 'Claude' | 'Grok' | 'Kimi',
  credential: EngineCredential,
): RunnerEngineStatus {
  if (credential.state === 'verified') {
    if (status.state === 'ok') {
      return { ...status, last_run: latestIso(status.last_check, status.last_ok, status.last_fail), last_error: null };
    }
    const at = credential.checkedAt;
    return { state: 'ok', last_check: at, last_ok: at, last_fail: null, last_run: at, last_error: null };
  }
  if (credential.state !== 'failed') return { ...IDLE_ENGINE_STATUS };
  const failedAt = credential.checkedAt ?? (status.state === 'fail' ? status.last_fail : null);
  const lastOk = status.last_ok && (!failedAt || Date.parse(status.last_ok) < Date.parse(failedAt)) ? status.last_ok : null;
  const subject = credential.account ? `${label} credential of ${credential.account}` : `${label} credential`;
  return {
    state: 'fail',
    last_check: failedAt,
    last_ok: lastOk,
    last_fail: failedAt,
    last_run: latestIso(failedAt, lastOk),
    // The time is `last_fail`; the line beside it already shows it.
    last_error: `${subject} failed its check${credential.reason ? `: ${credential.reason}` : ''}`,
  };
}

function canonicalStatusDetail(codexCanonical: boolean, claudeCanonical: boolean, grokCanonical: boolean, kimiCanonical: boolean): Partial<RunnerStatus> {
  const missing = [codexCanonical ? null : 'Codex', claudeCanonical ? null : 'Claude', grokCanonical ? null : 'Grok', kimiCanonical ? null : 'Kimi'].filter(
    (engine): engine is string => engine !== null,
  );
  if (missing.length === 0) return {};
  return { detail: `configured; no verified canonical auth for ${missing.join(' or ')}` };
}

function latestIso(...values: Array<string | null | undefined>): string | null {
  let latest: { value: string; time: number } | null = null;
  for (const value of values) {
    if (!value) continue;
    const time = Date.parse(value);
    if (!Number.isFinite(time)) continue;
    if (!latest || time > latest.time) latest = { value, time };
  }
  return latest?.value ?? null;
}

function latestFailureLabel(
  codex: RunnerEngineStatus,
  claude: RunnerEngineStatus,
  grok: RunnerEngineStatus,
  kimi: RunnerEngineStatus,
): string | null {
  const failures = [codex.last_error, claude.last_error, grok.last_error, kimi.last_error].filter((v): v is string => Boolean(v));
  return failures.length > 0 ? failures.join('; ') : null;
}
