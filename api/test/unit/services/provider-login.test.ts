import { afterEach, describe, expect, it, vi } from 'vitest';
import { ConflictError, NotFoundError, ServiceUnavailableError } from '../../../src/http/errors.js';
import { ProviderLoginService } from '../../../src/services/provider-login.js';
import {
  LoginServiceError,
  type LoginRunnerClient,
  type SidecarAttemptView,
} from '../../../src/services/login-runner-client.js';
import type { StoreAuthCandidateInput, StoreAuthCandidateResult } from '../../../src/services/canonical-auth-store.js';
import { wsPublisher } from '../../../src/ws/publisher.js';
import { createDbFake } from '../../helpers/db-fake.js';
import { logs } from '../../../src/db/schema.js';
import type { Engine } from '../../../src/util/engine.js';

const CLAUDE_URL = 'https://claude.ai/oauth/authorize?z-Q2xhdWRlRml4dHVyZU5vdEFSZWFsQ2hhbGxlbmdlMDE';

/** An in-memory `auth-login` sidecar with the same state machine. */
class FakeSidecar implements LoginRunnerClient {
  views = new Map<string, SidecarAttemptView>();
  removed: string[] = [];
  collects = 0;
  inputs: string[] = [];
  configured = true;
  lost = new Set<string>();
  auth: Record<string, unknown> = { claudeAiOauth: { accessToken: 'a', refreshToken: 'r' }, last_refresh: '2026-11-28T00:00:00.000000Z' };
  private waiters = new Set<() => void>();

  isConfigured() {
    return this.configured;
  }
  async health() {
    return {
      engines: {
        claude: { available: true, version: '2.1.332' },
        codex: { available: true, version: '0.172.0' },
        grok: { available: false, version: '1.0.100', reason: 'not_available_yet' },
        kimi: { available: false, version: '2.8.1', reason: 'not_available_yet' },
      },
      max_attempts: 4,
      secret_configured: true,
      attempts: [...this.views.keys()],
    };
  }
  async start({ attemptId, engine }: { attemptId: string; engine: Engine }) {
    const view: SidecarAttemptView = {
      attempt_id: attemptId,
      engine,
      state: 'starting',
      version: 0,
      sign_in: null,
      input_problem: null,
      failure: null,
      collected: false,
      created_at: '2026-11-28T20:00:00Z',
      user_deadline_at: '2026-11-28T20:15:00Z',
      retention_deadline_at: null,
      transcript: [],
    };
    this.views.set(attemptId, view);
    return { ...view };
  }
  async get(attemptId: string, options: { since?: number } = {}) {
    if (this.lost.has(attemptId)) throw new LoginServiceError('gone', 404, 'attempt_not_found');
    const view = this.views.get(attemptId);
    if (!view) throw new LoginServiceError('gone', 404, 'attempt_not_found');
    if (view.version <= (options.since ?? -1)) {
      await new Promise<void>((resolve) => {
        const done = () => {
          this.waiters.delete(done);
          resolve();
        };
        this.waiters.add(done);
        setTimeout(done, 20);
      });
    }
    return { ...this.views.get(attemptId)! };
  }
  async input(attemptId: string, line: string) {
    this.inputs.push(line);
    return this.set(attemptId, { state: 'exchanging' });
  }
  async collect(attemptId: string) {
    this.collects += 1;
    const view = this.views.get(attemptId);
    if (!view || view.state !== 'ready') throw new LoginServiceError('not ready', 409, 'credential_not_ready');
    return { attempt_id: attemptId, engine: view.engine, auth: this.auth, identity: { email: 'signed@example.com' } };
  }
  async remove(attemptId: string) {
    this.removed.push(attemptId);
    this.views.delete(attemptId);
  }
  set(attemptId: string, patch: Partial<SidecarAttemptView>) {
    const view = this.views.get(attemptId)!;
    const next = { ...view, ...patch, version: view.version + 1 };
    this.views.set(attemptId, next);
    for (const wake of [...this.waiters]) wake();
    return { ...next };
  }
  prompt(attemptId: string, engine: Engine = 'claude') {
    return this.set(attemptId, {
      state: 'awaiting_user',
      sign_in:
        engine === 'claude'
          ? { url: CLAUDE_URL, user_code: null, needs_code: true, code_expires_at: null }
          : { url: 'https://auth.openai.com/codex/device', user_code: 'QX7P-K2M9D', needs_code: false, code_expires_at: '2026-11-28T20:15:00Z' },
      transcript: ['visit:', engine === 'claude' ? CLAUDE_URL : 'https://auth.openai.com/codex/device'],
    });
  }
}

const ME = { id: 7, email: 'me@example.com' };
const OTHER = { id: 8, email: 'other@example.com' };

const verified = (overrides: Partial<StoreAuthCandidateResult> = {}): StoreAuthCandidateResult => ({
  status: 'updated',
  candidate_result: 'accepted',
  verification_state: 'verified',
  canonical_last_refresh: '2026-11-28T20:00:00Z',
  canonical_digest: 'd',
  pending_payload_id: 9,
  runner_applied: false,
  engine: 'claude',
  account_id: 3,
  account_created: false,
  account_label: 'ops@example.com',
  canonical_generation: 12,
  ...overrides,
});

const services: ProviderLoginService[] = [];
afterEach(() => {
  for (const service of services.splice(0)) service.shutdown();
  vi.restoreAllMocks();
});

function setup(options: { store?: (input: StoreAuthCandidateInput) => Promise<StoreAuthCandidateResult> } = {}) {
  const db = createDbFake();
  const sidecar = new FakeSidecar();
  const stores: StoreAuthCandidateInput[] = [];
  const labels: Array<{ id: number; label?: string }> = [];
  const store = vi.fn(async (input: StoreAuthCandidateInput) => {
    stores.push(input);
    return options.store ? options.store(input) : verified();
  });
  const service = new ProviderLoginService({
    db: db as never,
    store: { storeCandidate: store },
    accounts: {
      get: async (id: number) => {
        if (id !== 3 && id !== 4) throw new NotFoundError('Provider account not found');
        return { id, engine: 'claude', label: id === 3 ? 'ops@example.com' : 'Team', state: 'enabled' } as never;
      },
      update: async (id: number, patch: { label?: string }) => {
        labels.push({ id, ...patch });
      },
    } as never,
    client: sidecar,
  });
  services.push(service);
  return { db, sidecar, service, stores, store, labels };
}

async function until<T>(read: () => T, ok: (value: T) => boolean, label = 'condition'): Promise<T> {
  for (let i = 0; i < 200; i += 1) {
    const value = read();
    if (ok(value)) return value;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`timed out waiting for ${label}: ${JSON.stringify(read())}`);
}

describe('ProviderLoginService', () => {
  it('renews a Claude account end to end and succeeds only on a verified store', async () => {
    const { sidecar, service, stores, db } = setup();
    const events: Array<{ type: string; payload: unknown }> = [];
    const unsubscribe = wsPublisher.subscribe((event) => {
      if (event.type === 'accounts.login.updated') events.push(event);
    });
    const started = await service.start({ mode: 'renew', accountId: 3 }, ME);
    expect(started).toMatchObject({ mode: 'renew', engine: 'claude', account_id: 3, state: 'starting' });
    expect(started.attempt_id.startsWith(`${service.bootNonce}-`)).toBe(true);

    sidecar.prompt(started.attempt_id);
    const waiting = await until(() => service.view(started.attempt_id, ME), (v) => v.state === 'awaiting_user');
    expect(waiting.sign_in).toEqual({ url: CLAUDE_URL, user_code: null, needs_code: true, code_expires_at: null, login_hint: 'ops@example.com' });

    const exchanging = await service.submitCode(started.attempt_id, '  code#state  ', ME);
    expect(exchanging.state).toBe('verifying');
    expect(exchanging.sign_in).toBeNull();
    expect(sidecar.inputs).toEqual(['code#state']);

    sidecar.set(started.attempt_id, { state: 'ready', retention_deadline_at: '2026-11-28T20:30:00Z' });
    const stored = await until(() => service.view(started.attempt_id, ME), (v) => v.state === 'stored');
    expect(stored.result).toEqual({ account_id: 3, account_label: 'ops@example.com', account_created: false, canonical_generation: 12, verification_state: 'verified' });
    expect(stored.failure).toBeNull();
    expect(stores).toHaveLength(1);
    expect(stores[0]).toMatchObject({ accountId: 3, engine: 'claude', sourceHostId: null, requireLastRefresh: false, sourceKind: 'web_login' });
    expect(stores[0]!.enrollAccount).toBeUndefined();
    expect(sidecar.removed).toEqual([started.attempt_id]);

    unsubscribe();
    for (const event of events) expect(Object.keys(event.payload as object).sort()).toEqual(['account_id', 'attempt_id', 'state']);
    expect(events.map((e) => (e.payload as { state: string }).state)).toEqual(expect.arrayContaining(['starting', 'awaiting_user', 'verifying', 'stored']));
    expect(JSON.stringify(events)).not.toContain('claude.ai');

    const actions = ((db.tables.get(logs) ?? []) as Array<{ action: string }>).map((row) => row.action);
    expect(actions).toEqual(['provider_account.login_started', 'provider_account.login_stored']);
  });

  it('adds a Codex account with enrollment, applies the label only to a created account', async () => {
    const { sidecar, service, stores, labels } = setup({ store: async () => verified({ engine: 'codex', account_id: 5, account_created: true, account_label: 'auto' }) });
    const started = await service.start({ mode: 'add', engine: 'codex', label: 'Work' }, ME);
    sidecar.prompt(started.attempt_id, 'codex');
    const waiting = await until(() => service.view(started.attempt_id, ME), (v) => v.state === 'awaiting_user');
    expect(waiting.sign_in).toMatchObject({ user_code: 'QX7P-K2M9D', needs_code: false, login_hint: null });
    await expect(service.submitCode(started.attempt_id, 'x', ME)).rejects.toMatchObject({ code: 'login_not_awaiting_code' });
    sidecar.set(started.attempt_id, { state: 'ready' });
    const stored = await until(() => service.view(started.attempt_id, ME), (v) => v.state === 'stored');
    expect(stores[0]).toMatchObject({ enrollAccount: true, engine: 'codex', sourceKind: 'web_login' });
    expect(stores[0]!.accountId).toBeUndefined();
    expect(labels).toEqual([{ id: 5, label: 'Work' }]);
    expect(stored).toMatchObject({ account_id: 5, account_label: 'Work', result: { account_created: true } });
  });

  it('shows the attempt only to its starter, lets anyone cancel, and lists without URL or code', async () => {
    const { sidecar, service, db } = setup();
    const started = await service.start({ mode: 'renew', accountId: 3 }, ME);
    sidecar.prompt(started.attempt_id);
    await until(() => service.view(started.attempt_id, ME), (v) => v.state === 'awaiting_user');
    expect(() => service.view(started.attempt_id, OTHER)).toThrow(expect.objectContaining({ code: 'login_not_creator', status: 403 }));
    await expect(service.submitCode(started.attempt_id, 'a#b', OTHER)).rejects.toMatchObject({ code: 'login_not_creator' });

    const overview = await service.overview(OTHER);
    expect(overview.service).toEqual({ configured: true, reachable: true });
    expect(overview.engines.claude).toEqual({ available: true, reason: null, cli_version: '2.1.332' });
    expect(overview.engines.grok).toMatchObject({ available: false, reason: 'not_available_yet' });
    expect(overview.attempts).toEqual([expect.objectContaining({ attempt_id: started.attempt_id, mine: false, state: 'awaiting_user' })]);
    expect(JSON.stringify(overview)).not.toContain('claude.ai');

    const cancelled = await service.cancel(started.attempt_id, OTHER);
    expect(cancelled.state).toBe('cancelled');
    expect(sidecar.removed).toEqual([started.attempt_id]);
    expect((await service.cancel(started.attempt_id, OTHER)).state).toBe('cancelled');
    const actions = ((db.tables.get(logs) ?? []) as Array<{ action: string; details: string }>).map((row) => row.action);
    expect(actions).toContain('provider_account.login_cancelled');
  });

  it('guards one attempt per account, one add per engine, four in total, and engines without a login', async () => {
    const { service, sidecar } = setup();
    const first = await service.start({ mode: 'renew', accountId: 3 }, ME);
    await expect(service.start({ mode: 'renew', accountId: 3 }, OTHER)).rejects.toMatchObject({
      code: 'login_in_progress',
      extra: { attempt_id: first.attempt_id, mine: false },
    });
    await service.start({ mode: 'add', engine: 'codex' }, ME);
    await expect(service.start({ mode: 'add', engine: 'codex' }, ME)).rejects.toMatchObject({ code: 'login_in_progress' });
    await service.start({ mode: 'add', engine: 'claude' }, ME);
    await service.start({ mode: 'renew', accountId: 4 }, ME);
    await expect(service.start({ mode: 'renew', accountId: 3 }, ME)).rejects.toMatchObject({ code: 'login_in_progress' });
    await service.cancel(first.attempt_id, ME);
    sidecar.removed = [];
    await expect(service.start({ mode: 'add', engine: 'grok' }, ME)).rejects.toMatchObject({ code: 'login_engine_unavailable', status: 422 });
    // Input validation runs before the in-progress guard.
    await expect(service.start({ mode: 'add', engine: 'codex', loginHint: 'a@example.com' }, ME)).rejects.toMatchObject({ code: 'validation_failed' });
    await expect(service.start({ mode: 'renew', accountId: 99 }, ME)).rejects.toBeInstanceOf(NotFoundError);
  });

  it('caps open attempts at four', async () => {
    const { service } = setup();
    await service.start({ mode: 'renew', accountId: 3 }, ME);
    await service.start({ mode: 'renew', accountId: 4 }, ME);
    await service.start({ mode: 'add', engine: 'codex' }, ME);
    await service.start({ mode: 'add', engine: 'claude' }, ME);
    // A fifth distinct target is refused on capacity alone.
    await expect(service.start({ mode: 'add', engine: 'codex' }, OTHER)).rejects.toBeInstanceOf(ConflictError);
  });

  it('refuses when the sidecar is not configured or unreachable', async () => {
    const { service, sidecar } = setup();
    sidecar.configured = false;
    await expect(service.start({ mode: 'renew', accountId: 3 }, ME)).rejects.toMatchObject({ code: 'login_service_unreachable', status: 503 });
    sidecar.configured = true;
    vi.spyOn(sidecar, 'start').mockRejectedValueOnce(new LoginServiceError('down', 0, null));
    await expect(service.start({ mode: 'renew', accountId: 3 }, ME)).rejects.toBeInstanceOf(ServiceUnavailableError);
    // The failed start left nothing behind.
    expect((await service.overview(ME)).attempts).toEqual([]);
  });

  it('says an inconclusive runner check apart from an outage and keeps its reason in the audit', async () => {
    const { db, sidecar, service } = setup({
      store: async () => {
        throw new ServiceUnavailableError('Auth runner verification was inconclusive', 'runner_unreachable', {
          runner_reachable: true,
          runner_reason: 'provider overloaded; retry later',
        });
      },
    });
    const started = await service.start({ mode: 'renew', accountId: 3 }, ME);
    sidecar.set(started.attempt_id, { state: 'ready', retention_deadline_at: new Date(Date.now() + 60_000).toISOString() });
    const failed = await until(() => service.view(started.attempt_id, ME), (v) => v.state === 'failed');
    expect(failed.failure).toMatchObject({ code: 'runner_unreachable', retryable: true, runner_reachable: true });
    expect(failed.failure?.message).toContain('inconclusive: provider overloaded; retry later');
    const row = ((db.tables.get(logs) ?? []) as Array<{ action: string; details: string }>).find(
      (r) => r.action === 'provider_account.login_failed',
    );
    expect(JSON.parse(row!.details)).toMatchObject({ code: 'runner_unreachable', reason: 'provider overloaded; retry later' });
  });

  it('retries a retryable store from the retained credential without a second sign-in', async () => {
    let calls = 0;
    const { sidecar, service } = setup({
      store: async () => {
        calls += 1;
        if (calls === 1) throw new ServiceUnavailableError('Auth runner unavailable', 'runner_unreachable');
        return verified();
      },
    });
    const started = await service.start({ mode: 'renew', accountId: 3 }, ME);
    sidecar.set(started.attempt_id, { state: 'ready', retention_deadline_at: new Date(Date.now() + 60_000).toISOString() });
    const failed = await until(() => service.view(started.attempt_id, ME), (v) => v.state === 'failed');
    expect(failed.failure).toMatchObject({ code: 'runner_unreachable', retryable: true, signed_in_as: 'signed@example.com', runner_reachable: false });
    expect(failed.failure?.message).toBe('The auth runner could not verify the credential right now.');
    expect(failed.retry_until).not.toBeNull();
    expect(sidecar.removed).toEqual([]);
    await expect(service.start({ mode: 'renew', accountId: 3 }, ME)).rejects.toMatchObject({ code: 'login_in_progress' });
    await expect(service.retry(started.attempt_id, OTHER)).rejects.toMatchObject({ code: 'login_not_creator' });

    const retried = await service.retry(started.attempt_id, ME);
    expect(retried.state).toBe('stored');
    expect(sidecar.collects).toBe(2);
    expect(sidecar.removed).toEqual([started.attempt_id]);
  });

  it.each([
    ['account_identity_mismatch', new ConflictError('Credentials belong to a different account', 'account_identity_mismatch'), false],
    ['verification_failed', new ServiceUnavailableError('unsafe readback', 'runner_updated_auth_invalid'), false],
    ['account_identity_unavailable', new ServiceUnavailableError('unproven', 'account_identity_unavailable'), true],
  ] as const)('maps a store failure to %s', async (code, error, retryable) => {
    const { sidecar, service } = setup({ store: async () => Promise.reject(error) });
    const started = await service.start({ mode: 'renew', accountId: 3 }, ME);
    sidecar.set(started.attempt_id, { state: 'ready' });
    const failed = await until(() => service.view(started.attempt_id, ME), (v) => v.state === 'failed');
    expect(failed.failure).toMatchObject({ code, retryable });
    expect(sidecar.removed).toEqual(retryable ? [] : [started.attempt_id]);
    if (!retryable) await expect(service.retry(started.attempt_id, ME)).rejects.toMatchObject({ code: 'login_not_retryable' });
  });

  it.each([
    ['superseded', verified({ status: 'outdated', candidate_result: 'older_internal' })],
    ['verification_failed', verified({ verification_state: 'pending', candidate_result: undefined })],
  ] as const)('never reports success for a store that is not a verified accepted update (%s)', async (code, result) => {
    const { sidecar, service } = setup({ store: async () => result });
    const started = await service.start({ mode: 'renew', accountId: 3 }, ME);
    sidecar.set(started.attempt_id, { state: 'ready' });
    const failed = await until(() => service.view(started.attempt_id, ME), (v) => v.state === 'failed');
    expect(failed.failure).toMatchObject({ code, retryable: false });
    expect(failed.result).toBeNull();
  });

  it('carries the CLI complaint about a pasted line as code_rejected while still waiting', async () => {
    const { sidecar, service } = setup();
    const started = await service.start({ mode: 'renew', accountId: 3 }, ME);
    sidecar.prompt(started.attempt_id);
    await until(() => service.view(started.attempt_id, ME), (v) => v.state === 'awaiting_user');
    await service.submitCode(started.attempt_id, 'nohash', ME);
    sidecar.set(started.attempt_id, { state: 'awaiting_user', input_problem: "That doesn't look like the full code." });
    const view = await until(() => service.view(started.attempt_id, ME), (v) => v.state === 'awaiting_user' && v.input_error !== null);
    expect(view.input_error).toEqual({ code: 'code_rejected', message: "That doesn't look like the full code." });
    await expect(service.submitCode(started.attempt_id, 'a\nb', ME)).rejects.toMatchObject({ code: 'validation_failed' });
    await expect(service.submitCode(started.attempt_id, 'x'.repeat(4097), ME)).rejects.toMatchObject({ code: 'validation_failed' });
    // Every C0/C1 control character (DEL included) and the Unicode line and
    // paragraph separators are refused; the ranges' neighbours are not.
    for (const bad of ['\u0000', '\u001f', '\u007f', '\u0080', '\u009f', '\u2028', '\u2029']) {
      await expect(service.submitCode(started.attempt_id, `a${bad}b`, ME)).rejects.toMatchObject({ code: 'validation_failed' });
    }
    // Shape validation runs before the state check, so any other outcome
    // means the shape passed.
    for (const fine of [' ', '~', '\u00a0', '\u2027', '\u202a']) {
      const outcome = await service.submitCode(started.attempt_id, `a${fine}b#s`, ME).catch((err: { code?: string }) => err);
      expect((outcome as { code?: string }).code).not.toBe('validation_failed');
    }
  });

  it('publishes a sidecar change that keeps the state, such as a refused code shape', async () => {
    const { sidecar, service } = setup();
    const started = await service.start({ mode: 'renew', accountId: 3 }, ME);
    sidecar.prompt(started.attempt_id);
    await until(() => service.view(started.attempt_id, ME), (v) => v.state === 'awaiting_user');
    const events: Array<{ attempt_id: string; state: string }> = [];
    const unsubscribe = wsPublisher.subscribe((event) => {
      if (event.type === 'accounts.login.updated') events.push(event.payload as { attempt_id: string; state: string });
    });
    // Still awaiting_user: only the sidecar version moves.
    sidecar.set(started.attempt_id, { state: 'awaiting_user', input_problem: "That doesn't look like the full code." });
    await until(() => events.length, (n) => n > 0, 'a published update');
    unsubscribe();
    expect(events[0]).toEqual({ attempt_id: started.attempt_id, account_id: 3, state: 'awaiting_user' });
    expect(service.view(started.attempt_id, ME).input_error).toEqual({ code: 'code_rejected', message: "That doesn't look like the full code." });
  });

  it('does not publish a sidecar change the console does not show, such as CLI output', async () => {
    const { sidecar, service } = setup();
    const started = await service.start({ mode: 'renew', accountId: 3 }, ME);
    sidecar.prompt(started.attempt_id);
    await until(() => service.view(started.attempt_id, ME), (v) => v.state === 'awaiting_user');
    const events: unknown[] = [];
    const unsubscribe = wsPublisher.subscribe((event) => {
      if (event.type === 'accounts.login.updated') events.push(event.payload);
    });
    // Only the transcript moves; the drive loop adopts the new version without an event.
    sidecar.set(started.attempt_id, { transcript: ['visit:', CLAUDE_URL, 'Paste code here if prompted >'] });
    await until(() => service.view(started.attempt_id, ME).transcript.length, (n) => n === 3, 'the output adopted');
    await new Promise((resolve) => setTimeout(resolve, 50));
    unsubscribe();
    expect(events).toEqual([]);
  });

  it('fails closed with the sanitized transcript when the sidecar does not recognise the prompt', async () => {
    const { sidecar, service } = setup();
    const started = await service.start({ mode: 'add', engine: 'codex' }, ME);
    sidecar.set(started.attempt_id, { state: 'failed', failure: { code: 'prompt_unrecognized', message: 'not recognised' }, transcript: ['Welcome! press any key'] });
    const failed = await until(() => service.view(started.attempt_id, ME), (v) => v.state === 'failed');
    expect(failed.failure).toMatchObject({ code: 'prompt_unrecognized', retryable: false });
    expect(failed.transcript).toEqual(['Welcome! press any key']);
    expect(failed.sign_in).toBeNull();
  });

  it('passes a Claude login the CLI could not save on as save_failed, not retryable', async () => {
    const { sidecar, service } = setup();
    const started = await service.start({ mode: 'renew', accountId: 3 }, ME);
    sidecar.prompt(started.attempt_id);
    await until(() => service.view(started.attempt_id, ME), (v) => v.state === 'awaiting_user');
    const message = "The browser sign-in finished, but Claude Code could not save the login inside the sign-in service. The CLI said: Couldn't save your login. Make sure Claude Code can write to its config directory (~/.claude by default) and its credential store, then log in again.";
    sidecar.set(started.attempt_id, { state: 'failed', sign_in: null, failure: { code: 'save_failed', message }, transcript: ["Couldn't log in: Couldn't save your login. …"] });
    const failed = await until(() => service.view(started.attempt_id, ME), (v) => v.state === 'failed');
    expect(failed.failure).toEqual({ code: 'save_failed', message, retryable: false });
    expect(failed.retry_until).toBeNull();
    expect(failed.transcript).toEqual(["Couldn't log in: Couldn't save your login. …"]);
  });

  it('maps a sidecar expiry and a sidecar restart', async () => {
    const { sidecar, service, db } = setup();
    const a = await service.start({ mode: 'renew', accountId: 3 }, ME);
    sidecar.set(a.attempt_id, { state: 'expired', failure: { code: 'expired', message: 'late' } });
    await until(() => service.view(a.attempt_id, ME), (v) => v.state === 'expired');
    expect(((db.tables.get(logs) ?? []) as Array<{ action: string }>).map((r) => r.action)).toContain('provider_account.login_expired');

    const b = await service.start({ mode: 'renew', accountId: 4 }, ME);
    sidecar.lost.add(b.attempt_id);
    sidecar.set(b.attempt_id, {});
    const lost = await until(() => service.view(b.attempt_id, ME), (v) => v.state === 'interrupted');
    expect(lost.failure).toMatchObject({ code: 'interrupted', retryable: false });
  });

  it('reads an attempt id from an earlier process as interrupted and an unknown current id as 404', async () => {
    const { service } = setup();
    const foreign = `${service.bootNonce === 'aaaaaaaaaaaa' ? 'bbbbbbbbbbbb' : 'aaaaaaaaaaaa'}-${'0'.repeat(32)}`;
    expect(service.view(foreign, ME)).toMatchObject({ state: 'interrupted', failure: { code: 'interrupted' }, sign_in: null, account_id: null });
    expect((await service.cancel(foreign, ME)).state).toBe('interrupted');
    await expect(service.retry(foreign, ME)).rejects.toMatchObject({ code: 'interrupted' });
    expect(() => service.view(`${service.bootNonce}-${'0'.repeat(32)}`, ME)).toThrow(expect.objectContaining({ code: 'login_not_found' }));
    expect(() => service.view('not-an-id-at-all', ME)).toThrow(expect.objectContaining({ code: 'login_not_found' }));
  });

  it('cancels sidecar attempts an earlier process left behind on the first overview', async () => {
    const { service, sidecar } = setup();
    await sidecar.start({ attemptId: `aaaaaaaaaaaa-${'1'.repeat(32)}`, engine: 'claude' });
    await service.overview(ME);
    await until(() => sidecar.removed, (r) => r.length === 1, 'reap');
    expect(sidecar.removed).toEqual([`aaaaaaaaaaaa-${'1'.repeat(32)}`]);
  });
});
