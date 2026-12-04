import { randomBytes } from 'node:crypto';
import type { Database } from '../db/client.js';
import { ApiError, ConflictError, ForbiddenError, NotFoundError, ServiceUnavailableError, ValidationError } from '../http/errors.js';
import { wsPublisher } from '../ws/publisher.js';
import { nowIso } from '../util/timestamp.js';
import { ENGINES, ENGINE_LABELS, type Engine } from '../util/engine.js';
import { appendAuditLog } from './audit-log.js';
import { assertFleetEngineEnabledForAdmin, readFleetEngineState } from './engine-switch.js';
import type { CanonicalAuthStoreService, StoreAuthCandidateResult } from './canonical-auth-store.js';
import type { ProviderAccountsService } from './provider-accounts.js';
import { LoginServiceError, type LoginRunnerClient, type SidecarAttemptView } from './login-runner-client.js';

/**
 * Provider sign-in from the web console (docs/interface-api.md "Console
 * provider sign-in").
 *
 * The API drives one vendor CLI login per attempt in the `auth-login`
 * sidecar: it long-polls the sidecar from a background loop (closing the
 * dialog never stalls an attempt), collects the credential the CLI wrote and
 * stores it through the pooled canonical store exactly like an admin upload,
 * with `sourceKind: 'web_login'`. Attempts live only in this process: an API
 * restart forgets them, and an attempt id minted by an earlier process reads
 * back as `interrupted` (the boot nonce is the id's first segment).
 *
 * The browser only ever sees the allowlisted sign-in URL, the one-time code
 * and a sanitized transcript, and only the admin who started the attempt sees
 * even those. The credential itself never enters this registry: a retry
 * collects it again from the sidecar, which keeps it for 15 minutes.
 */

export const LOGIN_ENGINES: readonly Engine[] = ['claude', 'codex'];
const MAX_OPEN_ATTEMPTS = 4;
const POLL_WAIT_SECONDS = 20;
const MAX_POLL_FAILURES = 3;
const POLL_RETRY_MS = 2_000;
// Finished attempts stay readable for the dialog (and the Accounts row)
// before they are forgotten.
const FINISHED_RETENTION_MS = 30 * 60_000;
// When the sidecar did not report its retention deadline.
const RETRY_FALLBACK_MS = 15 * 60_000;
const MAX_CODE_CHARS = 4096;
// A pasted code must be one plain line: no C0/C1 control characters (DEL
// included) and no Unicode line or paragraph separator. A char-code check
// says this without a control-character regex.
function hasForbiddenCodeChar(code: string): boolean {
  for (let i = 0; i < code.length; i += 1) {
    const c = code.charCodeAt(i);
    if (c <= 0x1f || (c >= 0x7f && c <= 0x9f) || c === 0x2028 || c === 0x2029) return true;
  }
  return false;
}
const EMAIL = /^[A-Za-z0-9._%+'][A-Za-z0-9._%+'-]{0,63}@[A-Za-z0-9.-]{1,253}\.[A-Za-z]{2,63}$/;

export type LoginMode = 'renew' | 'add';
export type LoginState =
  | 'starting'
  | 'awaiting_user'
  | 'verifying'
  | 'stored'
  | 'failed'
  | 'expired'
  | 'cancelled'
  | 'interrupted';
export type LoginFailureCode =
  | 'login_service_unreachable'
  | 'prompt_unrecognized'
  | 'provider_error'
  | 'code_rejected'
  | 'save_failed'
  | 'account_identity_mismatch'
  | 'account_identity_unavailable'
  | 'runner_unreachable'
  | 'verification_failed'
  | 'engine_disabled'
  | 'superseded'
  | 'interrupted';

export interface LoginActor {
  id: number | null;
  email: string | null;
}

export interface LoginFailure {
  code: LoginFailureCode;
  message: string;
  /** POST …/retry may re-run the store from the retained credential. */
  retryable: boolean;
  /** Best-effort address the provider reported for the signed-in account. */
  signed_in_as?: string | null;
  /**
   * `runner_unreachable` only: true when the runner answered but its check
   * was inconclusive (the message then carries the runner's reason).
   */
  runner_reachable?: boolean;
}

export interface LoginResult {
  account_id: number;
  account_label: string | null;
  account_created: boolean;
  canonical_generation: number | null;
  verification_state: 'verified';
}

export interface LoginAttemptView {
  attempt_id: string;
  mode: LoginMode;
  engine: Engine;
  account_id: number | null;
  account_label: string | null;
  state: LoginState;
  created_at: string;
  updated_at: string;
  /** End of the 15-minute window for the operator to finish signing in. */
  deadline_at: string | null;
  /** End of the window in which a failed store can still be retried. */
  retry_until: string | null;
  sign_in: {
    url: string;
    user_code: string | null;
    needs_code: boolean;
    code_expires_at: string | null;
    login_hint: string | null;
  } | null;
  input_error: { code: 'code_rejected'; message: string } | null;
  failure: LoginFailure | null;
  result: LoginResult | null;
  transcript: string[];
}

export interface LoginAttemptSummary {
  attempt_id: string;
  mode: LoginMode;
  engine: Engine;
  account_id: number | null;
  state: LoginState;
  created_at: string;
  updated_at: string;
  mine: boolean;
  failure_code: LoginFailureCode | null;
}

export interface LoginEngineCapability {
  available: boolean;
  reason: 'not_available_yet' | 'service_unavailable' | 'cli_missing' | 'engine_disabled' | null;
  cli_version: string | null;
}

export interface LoginOverview {
  service: { configured: boolean; reachable: boolean };
  engines: Record<Engine, LoginEngineCapability>;
  limits: { max_open_attempts: number };
  attempts: LoginAttemptSummary[];
}

interface Attempt {
  id: string;
  mode: LoginMode;
  engine: Engine;
  accountId: number | null;
  accountLabel: string | null;
  label: string | null;
  loginHint: string | null;
  creatorId: number | null;
  creatorEmail: string | null;
  state: LoginState;
  createdAt: string;
  updatedAt: string;
  deadlineAt: string | null;
  retryUntil: string | null;
  signIn: LoginAttemptView['sign_in'];
  inputError: LoginAttemptView['input_error'];
  failure: LoginFailure | null;
  result: LoginResult | null;
  transcript: string[];
  sidecarVersion: number;
  storing: boolean;
  sidecarReleased: boolean;
  dropTimer: ReturnType<typeof setTimeout> | null;
}

export interface ProviderLoginDeps {
  db: Database;
  store: Pick<CanonicalAuthStoreService, 'storeCandidate'>;
  accounts: Pick<ProviderAccountsService, 'get' | 'update'>;
  client: LoginRunnerClient;
}

const TERMINAL: ReadonlySet<LoginState> = new Set(['stored', 'failed', 'expired', 'cancelled', 'interrupted']);

export class ProviderLoginService {
  /** First segment of every attempt id this process mints. */
  readonly bootNonce = randomBytes(6).toString('hex');
  private readonly attempts = new Map<string, Attempt>();
  private closed = false;
  private reaped = false;

  constructor(private readonly deps: ProviderLoginDeps) {}

  /** Stops background loops (Fastify onClose). Attempts are not stored. */
  shutdown(): void {
    this.closed = true;
    for (const attempt of this.attempts.values()) if (attempt.dropTimer) clearTimeout(attempt.dropTimer);
    this.attempts.clear();
  }

  async overview(actor: LoginActor): Promise<LoginOverview> {
    const client = this.deps.client;
    const fleet = await readFleetEngineState(this.deps.db);
    let health: Awaited<ReturnType<LoginRunnerClient['health']>> | null = null;
    if (client.isConfigured()) {
      try {
        health = await client.health();
        void this.reapForeign(health.attempts);
      } catch {
        health = null;
      }
    }
    const engines = {} as Record<Engine, LoginEngineCapability>;
    for (const engine of ENGINES) {
      const sidecar = health?.engines[engine];
      let reason: LoginEngineCapability['reason'] = null;
      if (!LOGIN_ENGINES.includes(engine)) reason = 'not_available_yet';
      else if (!health) reason = 'service_unavailable';
      else if (!sidecar?.available) reason = sidecar?.reason === 'cli_missing' ? 'cli_missing' : 'not_available_yet';
      else if (!fleet[engine]) reason = 'engine_disabled';
      engines[engine] = { available: reason === null, reason, cli_version: sidecar?.version ?? null };
    }
    return {
      service: { configured: client.isConfigured(), reachable: health !== null },
      engines,
      limits: { max_open_attempts: MAX_OPEN_ATTEMPTS },
      attempts: [...this.attempts.values()].map((attempt) => summary(attempt, actor)),
    };
  }

  async start(
    input: { mode: 'renew'; accountId: number; loginHint?: string | null } | { mode: 'add'; engine: Engine; label?: string | null; loginHint?: string | null },
    actor: LoginActor,
  ): Promise<LoginAttemptView> {
    if (this.closed) throw new ServiceUnavailableError('Sign-in service is shutting down', 'login_service_unreachable');
    const client = this.deps.client;
    let engine: Engine;
    let accountId: number | null = null;
    let accountLabel: string | null = null;
    if (input.mode === 'renew') {
      const account = await this.deps.accounts.get(input.accountId);
      if (account.state === 'removing' || account.state === 'removed') throw new NotFoundError('Provider account not found');
      engine = account.engine as Engine;
      accountId = account.id;
      accountLabel = account.label;
    } else {
      engine = input.engine;
    }
    await assertFleetEngineEnabledForAdmin(this.deps.db, engine);
    if (!LOGIN_ENGINES.includes(engine)) {
      throw new ApiError(`${ENGINE_LABELS[engine]} sign-in from the console is not available yet; use Upload or the one-time command`, {
        status: 422,
        code: 'login_engine_unavailable',
        type: 'invalid_request_error',
        extra: { engine, reason: 'not_available_yet' },
      });
    }
    if (!client.isConfigured()) {
      throw new ServiceUnavailableError('The sign-in service is not configured on this installation', 'login_service_unreachable');
    }
    const loginHint = engine === 'claude' ? hintFrom(input.loginHint, accountLabel) : null;
    if (input.loginHint && engine !== 'claude') throw new ValidationError('login_hint is only supported for Claude', { param: 'login_hint' });

    const open = [...this.attempts.values()].filter(isOpen);
    const busy = open.find((attempt) =>
      input.mode === 'renew' ? attempt.accountId === accountId && attempt.mode === 'renew' : attempt.mode === 'add' && attempt.engine === engine,
    );
    if (busy) {
      throw new ConflictError(
        input.mode === 'renew' ? 'A sign-in for this account is already in progress' : `A ${ENGINE_LABELS[engine]} sign-in is already in progress`,
        'login_in_progress',
        { attempt_id: busy.id, mine: busy.creatorId !== null && busy.creatorId === actor.id },
      );
    }
    if (open.length >= MAX_OPEN_ATTEMPTS) {
      throw new ConflictError(`At most ${MAX_OPEN_ATTEMPTS} sign-ins may run at once`, 'login_capacity');
    }

    const now = nowIso();
    const attempt: Attempt = {
      id: `${this.bootNonce}-${randomBytes(16).toString('hex')}`,
      mode: input.mode,
      engine,
      accountId,
      accountLabel,
      label: input.mode === 'add' ? (input.label ?? null) : null,
      loginHint,
      creatorId: actor.id,
      creatorEmail: actor.email,
      state: 'starting',
      createdAt: now,
      updatedAt: now,
      deadlineAt: null,
      retryUntil: null,
      signIn: null,
      inputError: null,
      failure: null,
      result: null,
      transcript: [],
      sidecarVersion: -1,
      storing: false,
      sidecarReleased: false,
      dropTimer: null,
    };
    this.attempts.set(attempt.id, attempt);
    let first: SidecarAttemptView;
    try {
      first = await client.start({ attemptId: attempt.id, engine, loginHint });
    } catch (err) {
      this.attempts.delete(attempt.id);
      throw startError(err, engine);
    }
    await this.audit('provider_account.login_started', attempt, actor);
    this.apply(attempt, first);
    this.publish(attempt);
    void this.drive(attempt).catch(() => undefined);
    return view(attempt);
  }

  view(id: string, actor: LoginActor): LoginAttemptView {
    const attempt = this.find(id);
    if (!attempt) return this.missing(id);
    if (attempt.creatorId === null || attempt.creatorId !== actor.id) {
      throw new ForbiddenError('Only the admin who started this sign-in can view it', 'login_not_creator');
    }
    return view(attempt);
  }

  async submitCode(id: string, code: string, actor: LoginActor): Promise<LoginAttemptView> {
    const attempt = this.owned(id, actor);
    const line = typeof code === 'string' ? code.trim() : '';
    if (!line || code.length > MAX_CODE_CHARS || hasForbiddenCodeChar(code)) {
      throw new ValidationError('Paste the sign-in code exactly as shown, on one line', { param: 'code' });
    }
    if (attempt.state !== 'awaiting_user' || !attempt.signIn?.needs_code) {
      throw new ConflictError('This sign-in is not waiting for a code', 'login_not_awaiting_code', { state: attempt.state });
    }
    try {
      this.apply(attempt, await this.deps.client.input(id, line));
    } catch (err) {
      if (err instanceof LoginServiceError && err.status === 409) {
        throw new ConflictError('This sign-in is not waiting for a code', 'login_not_awaiting_code', { state: attempt.state });
      }
      throw new ServiceUnavailableError('The sign-in service did not take the code; try again', 'login_service_unreachable');
    }
    this.publish(attempt);
    return view(attempt);
  }

  async retry(id: string, actor: LoginActor): Promise<LoginAttemptView> {
    const attempt = this.owned(id, actor);
    if (attempt.state !== 'failed' || !attempt.failure?.retryable || attempt.storing) {
      throw new ConflictError('This sign-in cannot be retried; start a new one', 'login_not_retryable', { state: attempt.state });
    }
    if (attempt.retryUntil && Date.parse(attempt.retryUntil) < Date.now()) {
      this.finish(attempt, 'expired', null);
      await this.audit('provider_account.login_expired', attempt, actor);
      throw new ConflictError('The signed-in credential is no longer held; start a new sign-in', 'login_not_retryable', { state: attempt.state });
    }
    await assertFleetEngineEnabledForAdmin(this.deps.db, attempt.engine);
    attempt.failure = null;
    await this.storeFromSidecar(attempt, actor);
    return view(attempt);
  }

  async cancel(id: string, actor: LoginActor): Promise<LoginAttemptView> {
    const attempt = this.find(id);
    if (!attempt) return this.missing(id);
    if (!isOpen(attempt)) return view(attempt);
    this.finish(attempt, 'cancelled', null);
    await this.audit('provider_account.login_cancelled', attempt, actor);
    return view(attempt);
  }

  // ---- background ---------------------------------------------------------

  private async drive(attempt: Attempt): Promise<void> {
    let failures = 0;
    while (!this.closed && this.attempts.get(attempt.id) === attempt && !TERMINAL.has(attempt.state)) {
      let next: SidecarAttemptView;
      try {
        next = await this.deps.client.get(attempt.id, { waitSeconds: POLL_WAIT_SECONDS, since: attempt.sidecarVersion });
        failures = 0;
      } catch (err) {
        if (TERMINAL.has(attempt.state)) return;
        const lost = err instanceof LoginServiceError && err.status === 404;
        if (lost || ++failures >= MAX_POLL_FAILURES) {
          // A sidecar that forgot the attempt restarted; its startup wipe
          // removed the home, so nothing is left to retry.
          await this.fail(attempt, lost ? 'interrupted' : 'login_service_unreachable', lost ? 'The sign-in service restarted; start a new sign-in.' : 'The sign-in service stopped answering.', false);
          return;
        }
        await sleep(POLL_RETRY_MS);
        continue;
      }
      if (TERMINAL.has(attempt.state)) return;
      // A change inside one state (a refused code shape) must reach the console too, but
      // the sidecar bumps its version for every CLI output chunk: publish only what it shows.
      const before = shown(attempt);
      this.apply(attempt, next);
      if (next.state === 'ready' && !attempt.storing) {
        await this.storeFromSidecar(attempt, actorOf(attempt));
        return;
      }
      if (next.state === 'failed' || next.state === 'cancelled' || next.state === 'closed') {
        const failure = mapSidecarFailure(next);
        await this.fail(attempt, failure.code, failure.message, false);
        return;
      }
      if (next.state === 'expired') {
        this.finish(attempt, 'expired', null);
        await this.audit('provider_account.login_expired', attempt, actorOf(attempt));
        return;
      }
      if (shown(attempt) !== before) this.publish(attempt);
    }
  }

  private async storeFromSidecar(attempt: Attempt, actor: LoginActor): Promise<void> {
    attempt.storing = true;
    this.setState(attempt, 'verifying');
    try {
      let collected;
      try {
        collected = await this.deps.client.collect(attempt.id);
      } catch (err) {
        if (err instanceof LoginServiceError && (err.status === 404 || err.status === 409)) {
          this.finish(attempt, 'expired', null);
          await this.audit('provider_account.login_expired', attempt, actor);
          return;
        }
        await this.fail(attempt, 'login_service_unreachable', 'The sign-in service did not hand over the credential.', true);
        return;
      }
      const signedInAs = collected.identity?.email ?? null;
      let result: StoreAuthCandidateResult;
      try {
        result = await this.deps.store.storeCandidate({
          auth: collected.auth,
          engine: attempt.engine,
          ...(attempt.mode === 'renew' ? { accountId: attempt.accountId! } : { enrollAccount: true }),
          sourceHostId: null,
          requireLastRefresh: false,
          sourceKind: 'web_login',
          logAction: attempt.mode === 'renew' ? 'account.credentials.web_login' : 'account.enrolled.web_login',
          logDetails: { attempt_id: attempt.id },
        });
      } catch (err) {
        const failure = mapStoreError(err);
        await this.fail(attempt, failure.code, failure.message, failure.retryable, signedInAs, {
          ...(failure.runnerReachable !== undefined ? { runner_reachable: failure.runnerReachable } : {}),
          ...(failure.reason ? { reason: failure.reason } : {}),
        });
        return;
      }
      if (result.status === 'updated' && result.candidate_result === 'accepted' && result.verification_state === 'verified') {
        const accountId = result.account_id ?? attempt.accountId;
        if (attempt.mode === 'add' && attempt.label && result.account_created && accountId) {
          await this.deps.accounts.update(accountId, { label: attempt.label }).catch(() => undefined);
        }
        attempt.accountId = accountId ?? null;
        attempt.accountLabel = (attempt.mode === 'add' && attempt.label && result.account_created ? attempt.label : result.account_label) ?? attempt.accountLabel;
        attempt.result = {
          account_id: accountId!,
          account_label: attempt.accountLabel,
          account_created: result.account_created === true,
          canonical_generation: result.canonical_generation ?? null,
          verification_state: 'verified',
        };
        this.finish(attempt, 'stored', null);
        await this.audit('provider_account.login_stored', attempt, actor, {
          account_created: result.account_created === true,
          canonical_generation: result.canonical_generation ?? null,
        });
        wsPublisher.publish('accounts.updated', { account_id: accountId });
        return;
      }
      if (result.status === 'updated') {
        await this.fail(attempt, 'verification_failed', 'The provider did not confirm the new credential; it was kept for re-verification and is not in use yet.', false, signedInAs);
      } else {
        await this.fail(attempt, 'superseded', 'A newer credential already holds this account; nothing was changed.', false, signedInAs);
      }
    } finally {
      attempt.storing = false;
    }
  }

  // ---- state --------------------------------------------------------------

  private apply(attempt: Attempt, next: SidecarAttemptView): void {
    // The poll loop and a code submission both read the sidecar; never let
    // the older of two answers win.
    if (next.version < attempt.sidecarVersion) return;
    attempt.sidecarVersion = next.version;
    attempt.transcript = Array.isArray(next.transcript) ? next.transcript.slice(-60) : attempt.transcript;
    attempt.deadlineAt = next.user_deadline_at ?? attempt.deadlineAt;
    if (next.retention_deadline_at) attempt.retryUntil = next.retention_deadline_at;
    if (next.state === 'awaiting_user' && next.sign_in) {
      attempt.signIn = {
        url: next.sign_in.url,
        user_code: next.sign_in.user_code,
        needs_code: next.sign_in.needs_code,
        code_expires_at: next.sign_in.code_expires_at,
        login_hint: attempt.loginHint,
      };
      attempt.inputError = next.input_problem ? { code: 'code_rejected', message: next.input_problem } : null;
      this.setState(attempt, 'awaiting_user', false);
    } else if (next.state === 'exchanging' || next.state === 'ready') {
      attempt.inputError = null;
      this.setState(attempt, 'verifying', false);
    }
  }

  private setState(attempt: Attempt, state: LoginState, publish = true): void {
    if (attempt.state === state) return;
    attempt.state = state;
    attempt.updatedAt = nowIso();
    if (state !== 'awaiting_user') attempt.signIn = state === 'verifying' ? attempt.signIn : null;
    if (publish) this.publish(attempt);
  }

  private async fail(
    attempt: Attempt,
    code: LoginFailureCode,
    message: string,
    retryable: boolean,
    signedInAs?: string | null,
    detail: { runner_reachable?: boolean; reason?: string } = {},
  ): Promise<void> {
    const failure: LoginFailure = {
      code,
      message,
      retryable,
      ...(signedInAs ? { signed_in_as: signedInAs } : {}),
      ...(detail.runner_reachable !== undefined ? { runner_reachable: detail.runner_reachable } : {}),
    };
    if (retryable) {
      // The credential stays in the sidecar until the retry window ends;
      // after that the attempt expires on its own.
      attempt.failure = failure;
      attempt.signIn = null;
      this.setState(attempt, 'failed', false);
      attempt.updatedAt = nowIso();
      this.publish(attempt);
      if (attempt.dropTimer) clearTimeout(attempt.dropTimer);
      const until = attempt.retryUntil ? Date.parse(attempt.retryUntil) : Date.now() + RETRY_FALLBACK_MS;
      attempt.dropTimer = setTimeout(() => {
        if (this.attempts.get(attempt.id) !== attempt || attempt.state !== 'failed' || attempt.storing || !isOpen(attempt)) return;
        this.finish(attempt, 'expired', null);
        void this.audit('provider_account.login_expired', attempt, actorOf(attempt));
      }, Math.max(0, until - Date.now()));
      attempt.dropTimer.unref?.();
    } else {
      this.finish(attempt, code === 'interrupted' ? 'interrupted' : 'failed', failure);
    }
    await this.audit('provider_account.login_failed', attempt, actorOf(attempt), {
      code,
      retryable,
      ...(detail.reason ? { reason: detail.reason } : {}),
    });
  }

  /** A final state: release the sidecar attempt (kill, wipe) and forget it later. */
  private finish(attempt: Attempt, state: LoginState, failure: LoginFailure | null): void {
    attempt.failure = failure;
    attempt.signIn = null;
    attempt.inputError = null;
    attempt.retryUntil = null;
    attempt.state = state;
    attempt.updatedAt = nowIso();
    this.release(attempt);
    this.publish(attempt);
    if (attempt.dropTimer) clearTimeout(attempt.dropTimer);
    attempt.dropTimer = setTimeout(() => {
      if (this.attempts.get(attempt.id) === attempt) this.attempts.delete(attempt.id);
    }, FINISHED_RETENTION_MS);
    attempt.dropTimer.unref?.();
  }

  private release(attempt: Attempt): void {
    if (attempt.sidecarReleased) return;
    attempt.sidecarReleased = true;
    void this.deps.client.remove(attempt.id).catch(() => undefined);
  }

  private publish(attempt: Attempt): void {
    // Never the URL or the code: only who, which account, which state.
    wsPublisher.publish('accounts.login.updated', {
      attempt_id: attempt.id,
      account_id: attempt.accountId,
      state: attempt.state,
    });
  }

  private find(id: string): Attempt | undefined {
    return this.attempts.get(id);
  }

  /** An id this process never minted reads back as `interrupted`; one it forgot, 404. */
  private missing(id: string): LoginAttemptView {
    if (!isAttemptId(id) || id.startsWith(`${this.bootNonce}-`)) {
      throw new NotFoundError('Sign-in attempt not found', 'login_not_found');
    }
    return interruptedView(id);
  }

  private owned(id: string, actor: LoginActor): Attempt {
    const attempt = this.find(id);
    if (!attempt) {
      if (isAttemptId(id) && !id.startsWith(`${this.bootNonce}-`)) {
        throw new ConflictError('This sign-in was interrupted by a restart; start a new one', 'interrupted', { state: 'interrupted' });
      }
      throw new NotFoundError('Sign-in attempt not found', 'login_not_found');
    }
    if (attempt.creatorId === null || attempt.creatorId !== actor.id) {
      throw new ForbiddenError('Only the admin who started this sign-in can continue it', 'login_not_creator');
    }
    return attempt;
  }

  /** Sidecar attempts this process does not know were started by an earlier one. */
  private async reapForeign(ids: string[] | undefined): Promise<void> {
    if (this.reaped || !ids) return;
    this.reaped = true;
    for (const id of ids) {
      if (!this.attempts.has(id)) await this.deps.client.remove(id).catch(() => undefined);
    }
  }

  private async audit(action: string, attempt: Attempt, actor: LoginActor, extra: Record<string, unknown> = {}): Promise<void> {
    await appendAuditLog(this.deps.db, {
      hostId: null,
      engine: attempt.engine,
      action,
      details: JSON.stringify({
        attempt_id: attempt.id,
        mode: attempt.mode,
        engine: attempt.engine,
        account_id: attempt.accountId,
        actor: actor.email,
        actor_id: actor.id,
        ...extra,
      }),
      createdAt: nowIso(),
    }).catch(() => undefined);
  }
}

function isOpen(attempt: Attempt): boolean {
  if (!TERMINAL.has(attempt.state)) return true;
  return attempt.state === 'failed' && attempt.failure?.retryable === true && !attempt.sidecarReleased;
}

function actorOf(attempt: Attempt): LoginActor {
  return { id: attempt.creatorId, email: attempt.creatorEmail };
}

function isAttemptId(id: string): boolean {
  return /^[a-f0-9]{12}-[a-f0-9]{32}$/.test(id);
}

function hintFrom(explicit: string | null | undefined, label: string | null): string | null {
  if (explicit !== undefined && explicit !== null && explicit !== '') {
    if (!EMAIL.test(explicit)) throw new ValidationError('login_hint must be an email address', { param: 'login_hint' });
    return explicit;
  }
  // Claude accounts are usually labelled with their address; offer it as the
  // sign-in hint so the operator lands on the right account.
  return label && EMAIL.test(label) ? label : null;
}

function view(attempt: Attempt): LoginAttemptView {
  return {
    attempt_id: attempt.id,
    mode: attempt.mode,
    engine: attempt.engine,
    account_id: attempt.accountId,
    account_label: attempt.accountLabel,
    state: attempt.state,
    created_at: attempt.createdAt,
    updated_at: attempt.updatedAt,
    deadline_at: TERMINAL.has(attempt.state) ? null : attempt.deadlineAt,
    retry_until: attempt.state === 'failed' && attempt.failure?.retryable ? attempt.retryUntil : null,
    sign_in: attempt.state === 'awaiting_user' ? attempt.signIn : null,
    input_error: attempt.state === 'awaiting_user' ? attempt.inputError : null,
    failure: attempt.failure,
    result: attempt.result,
    transcript: attempt.transcript,
  };
}

/**
 * What the console shows of an attempt: state, link, user code, refused-code hint,
 * failure and the expiries. The transcript and timestamps are left out, so CLI output
 * alone does not publish `accounts.login.updated`.
 */
function shown(attempt: Attempt): string {
  const { state, sign_in, input_error, failure, deadline_at, retry_until } = view(attempt);
  return JSON.stringify({ state, sign_in, input_error, failure, deadline_at, retry_until });
}

function interruptedView(id: string): LoginAttemptView {
  // Nothing about the attempt survived the restart, so nothing can leak.
  return {
    attempt_id: id,
    mode: 'renew',
    engine: 'claude',
    account_id: null,
    account_label: null,
    state: 'interrupted',
    created_at: '',
    updated_at: '',
    deadline_at: null,
    retry_until: null,
    sign_in: null,
    input_error: null,
    failure: { code: 'interrupted', message: 'The server restarted during this sign-in. Nothing was changed; start a new sign-in.', retryable: false },
    result: null,
    transcript: [],
  };
}

function summary(attempt: Attempt, actor: LoginActor): LoginAttemptSummary {
  return {
    attempt_id: attempt.id,
    mode: attempt.mode,
    engine: attempt.engine,
    account_id: attempt.accountId,
    state: attempt.state,
    created_at: attempt.createdAt,
    updated_at: attempt.updatedAt,
    mine: attempt.creatorId !== null && attempt.creatorId === actor.id,
    failure_code: attempt.failure?.code ?? null,
  };
}

function startError(err: unknown, engine: Engine): ApiError {
  if (err instanceof LoginServiceError) {
    if (err.code === 'engine_unavailable' || err.code === 'engine_invalid') {
      return new ApiError(`${ENGINE_LABELS[engine]} sign-in is not available in the sign-in service`, {
        status: 422,
        code: 'login_engine_unavailable',
        type: 'invalid_request_error',
        extra: { engine, reason: 'cli_missing' },
      });
    }
    if (err.code === 'login_capacity') return new ConflictError('The sign-in service is busy; try again shortly', 'login_capacity');
    if (err.code === 'login_hint_invalid') return new ValidationError('login_hint must be an email address', { param: 'login_hint' });
  }
  return new ServiceUnavailableError('The sign-in service is unreachable; use Upload or the one-time command instead', 'login_service_unreachable');
}

function mapSidecarFailure(next: SidecarAttemptView): { code: LoginFailureCode; message: string } {
  const code = next.failure?.code;
  const message = next.failure?.message ?? 'The sign-in ended.';
  if (code === 'code_rejected') return { code: 'code_rejected', message };
  if (code === 'provider_error') return { code: 'provider_error', message };
  // The CLI finished the browser sign-in but could not save the login in the
  // sidecar's home (Claude 2.1.332+); nothing is held, so not retryable.
  if (code === 'save_failed') return { code: 'save_failed', message };
  if (next.state === 'cancelled' || next.state === 'closed') return { code: 'interrupted', message: 'The sign-in service ended this sign-in.' };
  // Unrecognised output, a CLI that exited without a credential, or anything
  // else the adapter could not vouch for: fail closed with the transcript.
  return { code: 'prompt_unrecognized', message };
}

function mapStoreError(err: unknown): {
  code: LoginFailureCode;
  message: string;
  retryable: boolean;
  /** The runner's own reason, for the audit row (never the credential). */
  reason?: string;
  runnerReachable?: boolean;
} {
  const code = err instanceof ApiError ? err.code : null;
  switch (code) {
    case 'account_identity_mismatch':
      return { code: 'account_identity_mismatch', message: 'You signed in to a different provider account than this one. Nothing was changed.', retryable: false };
    case 'account_identity_unavailable':
      return { code: 'account_identity_unavailable', message: 'The provider could not confirm which account this is right now.', retryable: true };
    case 'runner_unreachable': {
      const extra = err instanceof ApiError ? err.extra : undefined;
      const reason = typeof extra?.runner_reason === 'string' && extra.runner_reason ? extra.runner_reason : undefined;
      if (extra?.runner_reachable === true) {
        return {
          code: 'runner_unreachable',
          message: `The auth runner reached the provider, but its check was inconclusive${reason ? `: ${reason}` : '.'}`,
          retryable: true,
          runnerReachable: true,
          ...(reason ? { reason } : {}),
        };
      }
      return {
        code: 'runner_unreachable',
        message: 'The auth runner could not verify the credential right now.',
        retryable: true,
        runnerReachable: false,
        ...(reason ? { reason } : {}),
      };
    }
    case 'canonical_timestamp_exhausted':
      return { code: 'verification_failed', message: 'The current credential is stamped ahead of the clock; retry in a few minutes.', retryable: true };
    case 'canonical_generation_conflict':
      return { code: 'superseded', message: 'The account changed while this sign-in was being stored.', retryable: true };
    case 'engine_disabled':
      return { code: 'engine_disabled', message: err instanceof Error ? err.message : 'The engine is disabled fleet-wide.', retryable: false };
    case 'not_found':
      return { code: 'superseded', message: 'The account was removed during this sign-in.', retryable: false };
    default:
      // Includes `runner_updated_auth_invalid`: the runner may already have
      // spent the refresh token, so this credential must not be resubmitted.
      return {
        code: 'verification_failed',
        message: err instanceof ValidationError ? 'The provider rejected the new credential.' : 'The credential could not be stored.',
        retryable: false,
      };
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}
