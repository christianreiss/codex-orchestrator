import type { Env } from '../env.js';
import type { Engine } from '../util/engine.js';
import { projectGrokAuth } from './grok-auth.js';
import { projectKimiRunnerAuth } from './kimi-auth.js';
import { claudeAccessToken, lookupClaudeIdentity, type ClaudeIdentityLookup } from './claude-identity.js';

/**
 * Port of RunnerVerifier.php. POSTs canonical auth payloads to the runner's
 * `/verify` endpoint for inspection, returning the verdict (and optionally an
 * `updated_auth` blob if the runner refreshed tokens).
 *
 * Behavior contract preserved:
 *   - returns `{ ok: true, status: 'ok', updated_auth?, ... }` on success
 *   - returns `{ ok: false, status: 'fail', reason }` on transport / parse error
 *   - returns `{ status: 'unconfigured' }` when AUTH_RUNNER_URL is unset
 *
 * Timeout via AbortSignal.timeout. The legacy PHP code did a /health probe
 * before sending the body — we skip that here: a single POST with sane
 * timeouts is enough; the route layer can implement a retry on its own.
 */

export interface RunnerVerifyInput {
  authJson: Record<string, unknown>;
  timeoutSeconds?: number;
}

export interface RunnerVerifyResult {
  ok: boolean;
  status: 'ok' | 'fail' | 'unconfigured';
  /**
   * True only when the runner produced a well-formed ok/fail verdict on
   * HTTP 200 — i.e. the probe genuinely ran against the provider. False for
   * transport failures, empty/garbage bodies, and runner-side HTTP errors,
   * none of which prove anything about the credentials.
   */
  definitive?: boolean;
  reason?: string;
  updated_auth?: Record<string, unknown>;
  /** Native credential-file state observed after a CLI probe. */
  auth_readback?: 'unchanged' | 'updated' | 'error' | 'not_applicable';
  auth_readback_error?: string;
  reachable: boolean;
  latency_ms?: number;
  [key: string]: unknown;
}

/**
 * `engine` is mandatory on the draft inputs: it selects the runner's auth
 * preparation, so a Claude canonical blob posted without it is rejected by
 * `_prepare_codex_env` as "no usable token in auth_json".
 */
export interface RunnerSkillGenerateInput {
  prompt: string;
  authJson: Record<string, unknown>;
  engine: Engine;
  slugHint?: string | null;
  timeoutSeconds?: number;
}

export interface RunnerSkillAssistInput {
  messages: Array<{ role: 'user' | 'assistant'; content: string }>;
  skill: Record<string, unknown>;
  authJson: Record<string, unknown>;
  engine: Engine;
  mode?: 'new' | 'edit';
  slugLocked?: boolean;
  timeoutSeconds?: number;
}

export interface RunnerProjectAssistInput {
  slug: string;
  project: Record<string, unknown>;
  authJson: Record<string, unknown>;
  engine: Engine;
  timeoutSeconds?: number;
}

/** What one deliberate refresh did to the submitted refresh token (runner `/refresh-*`). */
export type RunnerRefreshOutcome = 'refreshed' | 'invalid_grant' | 'rotated_elsewhere' | 'unavailable';

export interface RunnerRefreshResult {
  outcome: RunnerRefreshOutcome;
  /**
   * true: the submitted refresh token is spent (rotated or dead); false: it was
   * provably not consumed — the request never reached the provider, or the
   * provider declined without consuming it; null: unknown, never send it again.
   */
  consumed: boolean | null;
  /** On `refreshed`: the submitted payload with the rotated tokens merged in. */
  updated_auth?: Record<string, unknown>;
  reason: string;
  error_code?: string;
  provider_status?: number;
  latency_ms?: number;
}

export interface RunnerClient {
  verify(input: RunnerVerifyInput): Promise<RunnerVerifyResult>;
  verifyClaude(input: RunnerVerifyInput): Promise<RunnerVerifyResult>;
  verifyGrok?(input: RunnerVerifyInput): Promise<RunnerVerifyResult>;
  verifyKimi?(input: RunnerVerifyInput): Promise<RunnerVerifyResult>;
  generateSkillDraft?(input: RunnerSkillGenerateInput): Promise<RunnerVerifyResult>;
  assistSkillDraft?(input: RunnerSkillAssistInput): Promise<RunnerVerifyResult>;
  assistProjectDraft?(input: RunnerProjectAssistInput): Promise<RunnerVerifyResult>;
  /**
   * Spend the payload's refresh token exactly once (runner `/refresh-claude`,
   * `/refresh-codex`). Only `account-refresh-spend.ts` may call these, under its
   * spend fence. Optional so test doubles of the probe surface stay valid.
   */
  refreshClaude?(input: RunnerVerifyInput): Promise<RunnerRefreshResult>;
  refreshCodex?(input: RunnerVerifyInput): Promise<RunnerRefreshResult>;
  isConfigured(): boolean;
}

/** Error codes of a connection that never opened: the runner received nothing. */
const NOT_DELIVERED_CODES = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH', 'UND_ERR_CONNECT_TIMEOUT']);
const REFRESH_OUTCOMES = new Set<RunnerRefreshOutcome>(['refreshed', 'invalid_grant', 'rotated_elsewhere', 'unavailable']);

function transportErrorCode(err: unknown): string | undefined {
  let current: unknown = err;
  for (let depth = 0; depth < 4 && current && typeof current === 'object'; depth += 1) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === 'string') return code;
    current = (current as { cause?: unknown }).cause;
  }
  return undefined;
}

export interface RunnerClientDeps {
  env: Env;
  fetchImpl?: typeof fetch;
  /** Quota-free Anthropic OAuth profile lookup (tests inject a fake). */
  claudeProfileLookup?: (accessToken: string | null) => Promise<ClaudeIdentityLookup>;
}

/**
 * A reachable runner whose Claude CLI probe failed without an authentication
 * rejection says nothing about the login: a full account (the normal case in
 * a pool), a retired probe model or a provider hiccup all end that way. Ask
 * Anthropic's OAuth profile endpoint instead; it authenticates the token but
 * runs no inference, so it answers for a full account too. Only its 200 turns
 * the verdict into `ok` + `auth_limited`; a 401/403 or an outage there leaves
 * the runner's verdict as it was, and an unreachable runner is never upgraded.
 */
async function withClaudeProfileFallback(
  verdict: RunnerVerifyResult,
  authJson: Record<string, unknown>,
  lookup: (accessToken: string | null) => Promise<ClaudeIdentityLookup>,
): Promise<RunnerVerifyResult> {
  if (verdict.ok || verdict.definitive || verdict.reachable !== true || verdict.status !== 'fail') return verdict;
  let profile: ClaudeIdentityLookup;
  try {
    profile = await lookup(claudeAccessToken(authJson));
  } catch {
    return verdict;
  }
  if (profile.status !== 'resolved') return verdict;
  return {
    ...verdict,
    ok: true,
    status: 'ok',
    definitive: true,
    auth_limited: true,
    verified_by: 'oauth_profile',
    runner_reason: verdict.reason,
    reason: 'Anthropic authenticated the login (OAuth profile); the CLI probe could not run a turn',
  };
}

// The runner owns the provider/CLI probe deadline.  Its HTTP response still
// needs a small, separate budget to read back a possibly-rotated credential
// file, collect bounded version telemetry, and serialize the verdict.  Using
// the exact same deadline for both layers can abort the one response that
// carries replacement refresh-token bytes after the CLI times out.
const VERIFY_RESPONSE_GRACE_MS = 6_000;
// The runner's own budget for its one token-endpoint request (oauth_refresh.py).
const REFRESH_TIMEOUT_SECONDS = 15;

export function createRunnerClient(deps: RunnerClientDeps): RunnerClient {
  const env = deps.env;
  const fetchImpl = deps.fetchImpl ?? fetch;
  const claudeProfileLookup = deps.claudeProfileLookup ?? lookupClaudeIdentity;
  const url = env.AUTH_RUNNER_URL ?? '';
  const secret = env.AUTH_RUNNER_SHARED_SECRET ?? '';
  const defaultTimeout = (env.AUTH_RUNNER_TIMEOUT ?? 8) * 1000;
  // Skill/project drafting is a full CLI turn against an LLM (a minute or two
  // is normal), not the fast credential probe `verify`/`verifyClaude` run —
  // it must inherit AUTH_RUNNER_EXEC_TIMEOUT's budget, same as the OpenAI/
  // Claude compat adapters, or the API times out while the runner is still
  // legitimately working.
  const execDefaultTimeout = (env.AUTH_RUNNER_EXEC_TIMEOUT ?? 600) * 1000;

  async function send(target: string, body: Record<string, unknown>, timeoutMs: number): Promise<RunnerVerifyResult> {
    if (!url) return { ok: false, status: 'unconfigured', reachable: false, reason: 'AUTH_RUNNER_URL not set' };
    const start = Date.now();
    try {
      const res = await fetchImpl(target, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(secret ? { 'x-runner-auth': secret } : {}),
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
      const latencyMs = Date.now() - start;
      const text = await res.text();
      if (!text) {
        return {
          ok: false,
          status: 'fail',
          reachable: true,
          latency_ms: latencyMs,
          reason: `runner returned empty response (status ${res.status})`,
        };
      }
      let decoded: unknown;
      try {
        decoded = JSON.parse(text);
      } catch {
        return {
          ok: false,
          status: 'fail',
          reachable: true,
          latency_ms: latencyMs,
          reason: `invalid runner response (status ${res.status})`,
        };
      }
      if (!decoded || typeof decoded !== 'object') {
        return {
          ok: false,
          status: 'fail',
          reachable: true,
          latency_ms: latencyMs,
          reason: `invalid runner response (status ${res.status})`,
        };
      }
      const d = decoded as Record<string, unknown>;
      // FastAPI's HTTPException (and 422 validation errors) serialize as
      // {"detail": ...} with no `status` field. Surface that message as
      // `reason` so callers don't lose the real failure detail.
      if (d.status === undefined && d.reason === undefined && 'detail' in d) {
        const detail = d.detail;
        if (typeof detail === 'string' && detail.trim() !== '') {
          d.reason = detail;
        } else if (Array.isArray(detail)) {
          const messages = detail
            .map((item) => {
              if (item && typeof item === 'object' && 'msg' in (item as Record<string, unknown>)) {
                return String((item as Record<string, unknown>).msg);
              }
              return typeof item === 'string' ? item : JSON.stringify(item);
            })
            .filter((msg) => msg && msg.trim() !== '');
          if (messages.length) d.reason = messages.join('; ');
        }
      }
      // The runner can be reached while the provider cannot (for example an
      // Anthropic timeout).  Preserve that explicit signal instead of
      // overwriting it merely because the runner returned HTTP 200.
      const reachable = d.reachable === false ? false : true;
      const isOk = (d.status ?? 'fail') === 'ok' && res.ok && reachable;
      // A verdict is only DEFINITIVE when the runner itself produced a
      // well-formed ok/fail on HTTP 200 — the probe actually ran against the
      // provider. Proxy error pages, empty bodies, runner-side HTTP errors
      // (400/500/504 {detail:...}) are infrastructure noise: they say nothing
      // about whether the credentials work and must never be treated as a
      // provider-side rejection.
      // Successful probes are definitive unless the runner explicitly says
      // otherwise. Failed probes are the inverse: require an explicit
      // `definitive:true` from the runner, because a generic CLI non-zero exit
      // can be a provider outage, quota/model error, or local runner failure.
      const definitive =
        reachable &&
        res.status === 200 &&
        ((d.status === 'ok' && d.definitive !== false) ||
          (d.status === 'fail' && d.definitive === true));
      const reason = typeof d.reason === 'string' ? d.reason : undefined;
      return {
        ...d,
        ok: isOk,
        status: isOk ? 'ok' : 'fail',
        reachable,
        definitive,
        reason,
        latency_ms: typeof d.latency_ms === 'number' ? d.latency_ms : latencyMs,
      };
    } catch (err) {
      return {
        ok: false,
        status: 'fail',
        reachable: false,
        latency_ms: Date.now() - start,
        reason: err instanceof Error ? err.message : 'runner unreachable',
      };
    }
  }

  /**
   * One POST to a runner refresh route. Unlike `send`, every failure says
   * whether the refresh token may have left: a connection that never opened or
   * a runner 4xx (auth, validation — answered before any provider call) is
   * `consumed: false`; a timeout, reset or runner 5xx is unknown (`null`).
   */
  async function sendRefresh(engine: 'claude' | 'codex', input: RunnerVerifyInput): Promise<RunnerRefreshResult> {
    const unavailable = (consumed: boolean | null, reason: string, latency?: number): RunnerRefreshResult => ({
      outcome: 'unavailable',
      consumed,
      reason,
      ...(latency !== undefined ? { latency_ms: latency } : {}),
    });
    const target = url ? deriveFeatureUrl(url, engine === 'claude' ? '/refresh-claude' : '/refresh-codex') : '';
    if (!target) return unavailable(false, 'AUTH_RUNNER_URL not set');
    const timeoutSeconds = input.timeoutSeconds ?? REFRESH_TIMEOUT_SECONDS;
    const request = { auth_json: input.authJson, timeout_seconds: timeoutSeconds };
    const start = Date.now();
    let res: Response;
    let text: string;
    try {
      res = await fetchImpl(target, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(secret ? { 'x-runner-auth': secret } : {}) },
        body: JSON.stringify(request),
        signal: AbortSignal.timeout(timeoutSeconds * 1000 + VERIFY_RESPONSE_GRACE_MS),
      });
      text = await res.text();
    } catch (err) {
      const code = transportErrorCode(err);
      return code && NOT_DELIVERED_CODES.has(code)
        ? unavailable(false, `runner unreachable (${code})`, Date.now() - start)
        : unavailable(null, 'runner transport failed after the refresh request was sent; outcome unknown', Date.now() - start);
    }
    const latency = Date.now() - start;
    let body: Record<string, unknown> | null = null;
    try {
      const decoded: unknown = JSON.parse(text);
      if (decoded && typeof decoded === 'object' && !Array.isArray(decoded)) body = decoded as Record<string, unknown>;
    } catch {
      body = null;
    }
    if (res.status >= 400 && res.status < 500) {
      const detail = typeof body?.detail === 'string' ? body.detail : `HTTP ${res.status}`;
      return unavailable(false, `runner refused the refresh request: ${detail}`.slice(0, 300), latency);
    }
    const outcome = body?.outcome;
    if (res.status !== 200 || !body || typeof outcome !== 'string' || !REFRESH_OUTCOMES.has(outcome as RunnerRefreshOutcome)) {
      return unavailable(null, `runner returned no refresh verdict (status ${res.status}); outcome unknown`, latency);
    }
    const consumed = body.consumed === true ? true : body.consumed === false ? false : null;
    const updated = body.updated_auth;
    return {
      outcome: outcome as RunnerRefreshOutcome,
      consumed,
      reason: typeof body.reason === 'string' ? body.reason.slice(0, 300) : outcome,
      ...(updated && typeof updated === 'object' && !Array.isArray(updated) ? { updated_auth: updated as Record<string, unknown> } : {}),
      ...(typeof body.error_code === 'string' ? { error_code: body.error_code.slice(0, 64) } : {}),
      ...(typeof body.provider_status === 'number' ? { provider_status: body.provider_status } : {}),
      latency_ms: typeof body.latency_ms === 'number' ? body.latency_ms : latency,
    };
  }

  function deriveClaudeUrl(base: string): string {
    return base.replace(/\/verify$/, '/verify-claude');
  }

  function deriveFeatureUrl(base: string, featurePath: string): string {
    if (!base) return '';
    try {
      const u = new URL(base);
      const path = u.pathname;
      if (path === '' || path === '/') {
        u.pathname = featurePath;
      } else if (/\/verify\/?$/.test(path)) {
        u.pathname = path.replace(/\/verify\/?$/, featurePath);
      } else {
        u.pathname = path.replace(/\/+$/, '') + featurePath;
      }
      return u.toString();
    } catch {
      return '';
    }
  }

  return {
    isConfigured: () => Boolean(url),
    async verify(input) {
      const timeout = (input.timeoutSeconds ?? env.AUTH_RUNNER_TIMEOUT ?? 8) * 1000;
      return send(
        url,
        { auth_json: input.authJson, timeout_seconds: timeout / 1000 },
        (timeout || defaultTimeout) + VERIFY_RESPONSE_GRACE_MS,
      );
    },
    async verifyClaude(input) {
      const timeout = (input.timeoutSeconds ?? env.AUTH_RUNNER_TIMEOUT ?? 8) * 1000;
      const verdict = await send(
        deriveClaudeUrl(url),
        { auth_json: input.authJson, timeout_seconds: timeout / 1000 },
        (timeout || defaultTimeout) + VERIFY_RESPONSE_GRACE_MS,
      );
      return withClaudeProfileFallback(verdict, input.authJson, claudeProfileLookup);
    },
    async verifyGrok(input) {
      const timeout = (input.timeoutSeconds ?? env.AUTH_RUNNER_TIMEOUT ?? 8) * 1000;
      return send(url.replace(/\/verify\/?$/, '/verify-grok'), { auth_json: projectGrokAuth(input.authJson), timeout_seconds: timeout / 1000 }, timeout);
    },
    refreshClaude: (input) => sendRefresh('claude', input),
    refreshCodex: (input) => sendRefresh('codex', input),
    async verifyKimi(input) {
      const timeout = (input.timeoutSeconds ?? env.AUTH_RUNNER_TIMEOUT ?? 8) * 1000;
      return send(url.replace(/\/verify\/?$/, '/verify-kimi'), { auth_json: projectKimiRunnerAuth(input.authJson), timeout_seconds: timeout / 1000 }, timeout);
    },
    async generateSkillDraft(input) {
      const target = deriveFeatureUrl(url, '/skills/generate');
      if (!target) {
        return {
          ok: false,
          status: 'fail',
          reachable: false,
          reason: 'skill generation endpoint is not configured',
        };
      }
      const timeout = (input.timeoutSeconds ?? env.AUTH_RUNNER_EXEC_TIMEOUT ?? 600) * 1000;
      const body: Record<string, unknown> = {
        auth_json: input.authJson,
        prompt: input.prompt,
        engine: input.engine,
        timeout_seconds: timeout / 1000,
      };
      const hint = typeof input.slugHint === 'string' ? input.slugHint.trim() : '';
      if (hint !== '') body.slug_hint = hint;
      return send(target, body, timeout || execDefaultTimeout);
    },
    async assistSkillDraft(input) {
      const target = deriveFeatureUrl(url, '/skills/assist');
      if (!target) {
        return {
          ok: false,
          status: 'fail',
          reachable: false,
          reason: 'skill assist endpoint is not configured',
        };
      }
      const timeout = (input.timeoutSeconds ?? env.AUTH_RUNNER_EXEC_TIMEOUT ?? 600) * 1000;
      const mode = input.mode === 'edit' ? 'edit' : 'new';
      return send(
        target,
        {
          auth_json: input.authJson,
          messages: input.messages,
          skill: input.skill,
          mode,
          slug_locked: Boolean(input.slugLocked),
          engine: input.engine,
          timeout_seconds: timeout / 1000,
        },
        timeout || execDefaultTimeout,
      );
    },
    async assistProjectDraft(input) {
      const target = deriveFeatureUrl(url, '/projects/assist');
      if (!target) {
        return {
          ok: false,
          status: 'fail',
          reachable: false,
          reason: 'project assist endpoint is not configured',
        };
      }
      const timeout = (input.timeoutSeconds ?? env.AUTH_RUNNER_EXEC_TIMEOUT ?? 600) * 1000;
      return send(
        target,
        {
          auth_json: input.authJson,
          slug: input.slug,
          project: input.project,
          engine: input.engine,
          timeout_seconds: timeout / 1000,
        },
        timeout || execDefaultTimeout,
      );
    },
  };
}
