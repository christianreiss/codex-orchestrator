import type { Env } from '../env.js';
import type { Engine } from '../util/engine.js';

/**
 * HTTP client for the `auth-login` sidecar (runner/login_app.py,
 * docs/auth-runner.md). It speaks only to that service, authenticates with
 * `X-Login-Auth`, and never logs a body: `collect` returns live refresh
 * material.
 */

export type SidecarState =
  | 'starting'
  | 'awaiting_user'
  | 'exchanging'
  | 'ready'
  | 'failed'
  | 'expired'
  | 'cancelled'
  | 'closed';

export interface SidecarAttemptView {
  attempt_id: string;
  engine: Engine;
  state: SidecarState;
  version: number;
  sign_in: {
    url: string;
    user_code: string | null;
    needs_code: boolean;
    code_expires_at: string | null;
  } | null;
  input_problem: string | null;
  failure: { code: string; message: string } | null;
  collected: boolean;
  created_at: string | null;
  user_deadline_at: string | null;
  retention_deadline_at: string | null;
  transcript: string[];
}

export interface SidecarEngineHealth {
  available: boolean;
  version: string | null;
  reason?: string;
}

export interface SidecarHealth {
  engines: Partial<Record<Engine, SidecarEngineHealth>>;
  max_attempts: number;
  secret_configured: boolean;
  attempts?: string[];
}

export interface SidecarCollected {
  attempt_id: string;
  engine: Engine;
  auth: Record<string, unknown>;
  identity: { email: string | null };
}

/** A sidecar call that did not produce the expected answer. */
export class LoginServiceError extends Error {
  constructor(
    message: string,
    /** HTTP status, or 0 when the service was not reached at all. */
    readonly status: number,
    /** The sidecar's `detail.code`, when it sent one. */
    readonly code: string | null,
  ) {
    super(message);
    this.name = 'LoginServiceError';
  }

  get reachable(): boolean {
    return this.status !== 0;
  }
}

export interface LoginRunnerClient {
  isConfigured(): boolean;
  health(): Promise<SidecarHealth>;
  start(input: { attemptId: string; engine: Engine; loginHint?: string | null }): Promise<SidecarAttemptView>;
  get(attemptId: string, options?: { waitSeconds?: number; since?: number }): Promise<SidecarAttemptView>;
  input(attemptId: string, line: string): Promise<SidecarAttemptView>;
  collect(attemptId: string): Promise<SidecarCollected>;
  remove(attemptId: string): Promise<void>;
}

export interface LoginRunnerClientDeps {
  env: Pick<Env, 'AUTH_LOGIN_URL' | 'AUTH_LOGIN_SHARED_SECRET'>;
  fetchImpl?: typeof fetch;
}

const REQUEST_TIMEOUT_MS = 10_000;
// Long-polls wait up to `wait` seconds inside the sidecar; the HTTP deadline
// sits a little above that.
const POLL_GRACE_MS = 5_000;

export function createLoginRunnerClient(deps: LoginRunnerClientDeps): LoginRunnerClient {
  const base = (deps.env.AUTH_LOGIN_URL ?? '').trim().replace(/\/+$/, '');
  const secret = deps.env.AUTH_LOGIN_SHARED_SECRET ?? '';
  const fetchImpl = deps.fetchImpl ?? fetch;

  async function call<T>(method: string, path: string, body?: unknown, timeoutMs = REQUEST_TIMEOUT_MS): Promise<T> {
    if (!base || !secret) throw new LoginServiceError('Sign-in service is not configured', 0, 'not_configured');
    let res: Response;
    try {
      res = await fetchImpl(`${base}${path}`, {
        method,
        headers: {
          'x-login-auth': secret,
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      throw new LoginServiceError('Sign-in service unreachable', 0, null);
    }
    let parsed: unknown = null;
    try {
      parsed = await res.json();
    } catch {
      parsed = null;
    }
    if (!res.ok) {
      const detail = (parsed as { detail?: unknown } | null)?.detail;
      const code =
        detail && typeof detail === 'object' && typeof (detail as { code?: unknown }).code === 'string'
          ? ((detail as { code: string }).code)
          : null;
      throw new LoginServiceError(`Sign-in service answered HTTP ${res.status}`, res.status, code);
    }
    if (!parsed || typeof parsed !== 'object') {
      throw new LoginServiceError('Sign-in service returned no JSON', res.status, 'invalid_response');
    }
    return parsed as T;
  }

  return {
    isConfigured: () => Boolean(base && secret),
    health: () => call<SidecarHealth>('GET', '/health', undefined, 3_000),
    start: ({ attemptId, engine, loginHint }) =>
      call<SidecarAttemptView>('POST', '/logins', {
        attempt_id: attemptId,
        engine,
        ...(loginHint ? { login_hint: loginHint } : {}),
      }),
    get: (attemptId, options = {}) => {
      const wait = Math.max(0, Math.min(25, options.waitSeconds ?? 0));
      const query = new URLSearchParams({ wait: String(wait), since: String(options.since ?? -1) });
      return call<SidecarAttemptView>(
        'GET',
        `/logins/${encodeURIComponent(attemptId)}?${query}`,
        undefined,
        wait * 1000 + POLL_GRACE_MS,
      );
    },
    input: (attemptId, line) =>
      call<SidecarAttemptView>('POST', `/logins/${encodeURIComponent(attemptId)}/input`, { line }),
    collect: (attemptId) => call<SidecarCollected>('POST', `/logins/${encodeURIComponent(attemptId)}/collect`),
    remove: async (attemptId) => {
      await call('DELETE', `/logins/${encodeURIComponent(attemptId)}`);
    },
  };
}
