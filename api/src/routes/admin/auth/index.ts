import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { RouteContext } from '../../index.js';
import { ok } from '../../../http/reply.js';
import { ApiError, NotFoundError, UnauthorizedError, ValidationError } from '../../../http/errors.js';
import { withOwnerBackgroundScope } from '../../../control-plane/state/runtime.js';
import { createAdminAuthService } from '../../../services/admin-auth.js';
import { AdminAuthThrottle, type Refusal } from '../../../services/admin-auth-throttle.js';
import { appendAuditLog } from '../../../services/audit-log.js';
import { nowIso } from '../../../util/timestamp.js';
import { createAdminPasskeyService } from '../../../services/admin-passkey.js';
import { createAdminPasswordService } from '../../../services/admin-password.js';
import {
  DEFAULT_AUTHORIZATION_MODE,
  effectiveCapabilities,
} from '../../../security/authorization-mode.js';

/**
 * `/admin/auth/*` and `/admin/passkeys/*`. The status probe is public; login,
 * login/method, password/request, password/reset, and passkey/login/* are
 * public too because the user is by definition not yet authenticated. Every
 * other route guards on `app.requireAdmin`.
 */
export async function registerAdminAuthRoutes(
  app: FastifyInstance,
  ctx: RouteContext,
): Promise<void> {
  const { db, env } = ctx;
  const auth = createAdminAuthService(db, env);
  const passkeys = createAdminPasskeyService(db, env);
  const passwords = createAdminPasswordService(db, env, auth);

  /**
   * How a forgotten password can be reset. The same for every account, so
   * answering it before sign-in tells nobody which usernames exist. Without
   * SMTP a reset link goes nowhere: the console then names the paths that do
   * work (another owner, or `bin/install.sh reset-owner-password` on the server).
   */
  const passwordReset = (): 'email' | 'unavailable' => (env.SMTP_HOST && env.SMTP_HOST.trim() !== '' ? 'email' : 'unavailable');
  const clientIp = (req: FastifyRequest): string | null => req.clientIp || null;
  const userAgent = (req: FastifyRequest): string | null => {
    const h = req.headers['user-agent'];
    return typeof h === 'string' && h.length > 0 ? h : null;
  };

  const throttle = new AdminAuthThrottle();
  /** Logs a failed attempt. The answer neither waits for nor depends on it. */
  const reportFailure = (req: FastifyRequest, username: string | null, error: ApiError): void => {
    const ip = clientIp(req);
    const route = req.routeOptions.url ?? null;
    req.log.warn({ ip, route, code: error.code, cause: error.cause }, 'admin sign-in attempt failed');
    void withOwnerBackgroundScope(async () => {
      // A name that is no account may be a password typed into the wrong field.
      const known = username ? await auth.findUserByUsername(username).catch(() => null) : null;
      const details = { username: known?.username ?? null, known_user: username ? known !== null : null, code: error.code, ip, route };
      await appendAuditLog(db, { hostId: null, action: 'admin.login_failed', details: JSON.stringify(details), createdAt: nowIso() });
    }).catch((err: unknown) => req.log.error({ err }, 'failed admin sign-in could not be written to the audit log'));
  };
  const refuse = (req: FastifyRequest, username: string | null, refusal: Refusal): never => {
    if (refusal.first) reportFailure(req, username, refusal.error);
    throw refusal.error;
  };
  /** Pre-authentication routes: caps the requests of one address. */
  const limitRequests = async (req: FastifyRequest): Promise<void> => {
    const refusal = throttle.request(clientIp(req), req.forwardedIgnored);
    if (refusal) refuse(req, null, refusal);
  };
  /** Runs one attempt to prove an identity: limited, and logged when it fails. */
  const attempt = async <T>(req: FastifyRequest, username: string | null, run: () => Promise<T>): Promise<T> => {
    const refusal = throttle.attempt(clientIp(req), username, req.forwardedIgnored);
    if (refusal) refuse(req, username, refusal);
    try {
      const result = await run();
      throttle.succeeded(clientIp(req), username, req.forwardedIgnored);
      return result;
    } catch (error) {
      if (error instanceof ApiError && error.status < 500 && error.status !== 422) reportFailure(req, username, error);
      throw error;
    }
  };

  // -----------------------------------------------------------------------
  // GET /admin/auth/status
  // -----------------------------------------------------------------------
  app.get('/admin/auth/status', async (req: FastifyRequest) => {
    const token = auth.readTokenFromRequest(req);
    const session = await auth.resolveSession(token);
    const [hasUsers, adminCount, anyPasskey] = await Promise.all([
      auth.countUsers().then((n) => n > 0),
      auth.countAdmins(true),
      auth.anyPasskeyRegistered(),
    ]);
    const userPayload = session ? auth.sanitizeUser(session.user) : null;
    let passkeysRegistered = 0;
    if (session) {
      passkeysRegistered = (await passkeys.listForUser(session.user.id)).length;
    }
    const mode = (await app.authorizationMode?.getMode()) ?? DEFAULT_AUTHORIZATION_MODE;
    return ok({
      has_users: hasUsers,
      admin_count: adminCount,
      enforced: adminCount > 0,
      authenticated: Boolean(session),
      user: userPayload,
      // What this session may do *under the mode this fleet is actually in*.
      // The console uses it to disable the controls a 403 would meet, so an
      // operator sees what they may do before they try it — and it is the
      // console's only source for that, so a stale UI cannot invent a
      // permission. Reading it from the matrix alone would hide controls that
      // a `compatible` installation still serves, which is the upgrade
      // breakage that mode exists to prevent. The server re-checks every
      // request regardless; this is presentation, never authority.
      capabilities: session
        ? [...effectiveCapabilities(session.user.accessLevel, mode)]
        : [],
      // The console shows the posture, and prompts an owner to review it.
      authorization_mode: mode,
      passkeys_registered: passkeysRegistered,
      passkey_login_available: anyPasskey,
      password_reset: passwordReset(),
    });
  });

  // -----------------------------------------------------------------------
  // POST /admin/auth/login
  // -----------------------------------------------------------------------
  const loginSchema = z.object({
    username: z.string(),
    password: z.string(),
  });
  app.post('/admin/auth/login', { onRequest: limitRequests }, async (req: FastifyRequest, reply: FastifyReply) => {
    const body = loginSchema.parse((req.body ?? {}) as Record<string, unknown>);
    const result = await attempt(req, body.username, () =>
      auth.login(body.username, body.password, clientIp(req), userAgent(req)),
    );
    auth.applySessionCookie(reply, result.token, result.expires_at);
    return ok({ user: result.user, expires_at: result.expires_at });
  });

  // -----------------------------------------------------------------------
  // POST /admin/auth/login/method
  // -----------------------------------------------------------------------
  app.post('/admin/auth/login/method', { onRequest: limitRequests }, async (req: FastifyRequest) => {
    z.object({ username: z.string() }).parse((req.body ?? {}) as Record<string, unknown>);
    return ok({ methods: await auth.loginMethods(), password_reset: passwordReset() });
  });

  // -----------------------------------------------------------------------
  // POST /admin/auth/logout
  // -----------------------------------------------------------------------
  app.post(
    '/admin/auth/logout',
    { preHandler: [app.requireAdmin],config:{ownerResponse:'committed-action'} },
    async (req: FastifyRequest, reply: FastifyReply) => {
      const token = auth.readTokenFromRequest(req);
      await auth.logoutByToken(token);
      auth.clearSessionCookie(reply);
      return ok({});
    },
  );

  // -----------------------------------------------------------------------
  // POST /admin/auth/password/change
  // -----------------------------------------------------------------------
  const passwordChangeSchema = z.object({
    current_password: z.string(),
    new_password: z.string(),
    confirm_password: z.string(),
  });
  app.post(
    '/admin/auth/password/change',
    { preHandler: [app.requireAdmin],config:{ownerResponse:'committed-action'} },
    async (req: FastifyRequest) => {
      const adminCtx = req.admin;
      if (!adminCtx) throw new UnauthorizedError();
      const body = passwordChangeSchema.parse((req.body ?? {}) as Record<string, unknown>);
      const token = auth.readTokenFromRequest(req);
      const user = await passwords.changePassword(
        adminCtx.user.id,
        body.current_password,
        body.new_password,
        body.confirm_password,
        token,
      );
      return ok({ user });
    },
  );

  // -----------------------------------------------------------------------
  // POST /admin/auth/password/request
  // -----------------------------------------------------------------------
  app.post('/admin/auth/password/request', { onRequest: limitRequests }, async (req: FastifyRequest) => {
    const body = z.object({ username: z.string().optional(), email: z.string().optional() }).parse(
      (req.body ?? {}) as Record<string, unknown>,
    );
    const identifier = (body.username ?? body.email ?? '').trim();
    if (!identifier) {
      throw new ValidationError('Username or email is required', { param: 'username' });
    }
    // Not awaited: the time an existing account takes would give it away.
    void withOwnerBackgroundScope(() => passwords.requestReset(identifier)).catch((err: unknown) =>
      req.log.error({ err }, 'password reset request failed'),
    );
    return ok({ delivered: true });
  });

  // -----------------------------------------------------------------------
  // POST /admin/auth/password/reset
  // -----------------------------------------------------------------------
  const passwordResetSchema = z.object({
    token: z.string(),
    new_password: z.string(),
    confirm_password: z.string(),
  });
  app.post('/admin/auth/password/reset', { onRequest: limitRequests }, async (req: FastifyRequest) => {
    const body = passwordResetSchema.parse((req.body ?? {}) as Record<string, unknown>);
    const user = await attempt(req, null, () => passwords.applyReset(body.token, body.new_password, body.confirm_password));
    return ok({ user });
  });

  // -----------------------------------------------------------------------
  // POST /admin/auth/passkey/login/options
  // -----------------------------------------------------------------------
  app.post('/admin/auth/passkey/login/options', { onRequest: limitRequests }, async (req: FastifyRequest) => {
    const body = z.object({ username: z.string().optional() }).parse((req.body ?? {}) as Record<string, unknown>);
    const options = await passkeys.beginAuthentication(body.username ?? '', req);
    return ok(options);
  });

  // -----------------------------------------------------------------------
  // POST /admin/auth/passkey/login
  // -----------------------------------------------------------------------
  app.post('/admin/auth/passkey/login', { onRequest: limitRequests }, async (req: FastifyRequest, reply: FastifyReply) => {
    const body = normalizePasskeyAuthenticationBody(req.body);
    const session = await attempt(req, null, async () => {
      const user = await passkeys.completeAuthentication(
        body as Parameters<typeof passkeys.completeAuthentication>[0],
        req,
      );
      return auth.createSession(user, clientIp(req), userAgent(req), 'admin.auth.passkey.login');
    });
    auth.applySessionCookie(reply, session.token, session.expires_at);
    return ok({ user: session.user, expires_at: session.expires_at });
  });

  // -----------------------------------------------------------------------
  // POST /admin/auth/passkey/register/options
  // -----------------------------------------------------------------------
  app.post(
    '/admin/auth/passkey/register/options',
    { preHandler: [app.requireAdmin] },
    async (req: FastifyRequest) => {
      const adminCtx = req.admin;
      if (!adminCtx) throw new UnauthorizedError();
      const options = await passkeys.beginRegistration(
        {
          id: adminCtx.user.id,
          username: adminCtx.user.username,
          name: adminCtx.user.name,
        },
        req,
      );
      return ok(options);
    },
  );

  // -----------------------------------------------------------------------
  // POST /admin/auth/passkey/register
  // -----------------------------------------------------------------------
  app.post(
    '/admin/auth/passkey/register',
    { preHandler: [app.requireAdmin] },
    async (req: FastifyRequest) => {
      const adminCtx = req.admin;
      if (!adminCtx) throw new UnauthorizedError();
      const body = normalizePasskeyRegistrationBody(req.body);
      const passkey = await passkeys.completeRegistration(
        { id: adminCtx.user.id, username: adminCtx.user.username, name: adminCtx.user.name },
        body as Parameters<typeof passkeys.completeRegistration>[1],
        req,
      );
      return ok({ passkey });
    },
  );

  // -----------------------------------------------------------------------
  // GET /admin/passkeys
  // -----------------------------------------------------------------------
  app.get(
    '/admin/passkeys',
    { preHandler: [app.requireAdmin] },
    async (req: FastifyRequest) => {
      const adminCtx = req.admin;
      if (!adminCtx) throw new UnauthorizedError();
      return ok({ passkeys: await passkeys.listForUser(adminCtx.user.id) });
    },
  );

  // -----------------------------------------------------------------------
  // POST /admin/passkeys/:id/name
  // -----------------------------------------------------------------------
  const renameSchema = z.object({ name: z.string() });
  app.post(
    '/admin/passkeys/:id/name',
    { preHandler: [app.requireAdmin] },
    async (req: FastifyRequest) => {
      const adminCtx = req.admin;
      if (!adminCtx) throw new UnauthorizedError();
      const params = (req.params ?? {}) as { id?: string };
      const id = Number(params.id);
      if (!Number.isFinite(id) || id <= 0) {
        throw new NotFoundError('Passkey not found', 'passkey_not_found');
      }
      const body = renameSchema.parse((req.body ?? {}) as Record<string, unknown>);
      await passkeys.rename(id, adminCtx.user.id, body.name);
      return ok({});
    },
  );

  // -----------------------------------------------------------------------
  // DELETE /admin/passkeys/:id
  // -----------------------------------------------------------------------
  app.delete(
    '/admin/passkeys/:id',
    { preHandler: [app.requireAdmin] },
    async (req: FastifyRequest) => {
      const adminCtx = req.admin;
      if (!adminCtx) throw new UnauthorizedError();
      const params = (req.params ?? {}) as { id?: string };
      const id = Number(params.id);
      if (!Number.isFinite(id) || id <= 0) {
        throw new NotFoundError('Passkey not found', 'passkey_not_found');
      }
      await passkeys.deletePasskey(id, adminCtx.user.id);
      return ok({});
    },
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function hasString(value: Record<string, unknown>, key: string): boolean {
  return typeof value[key] === 'string' && value[key].length > 0;
}

function looksLikeRegistrationCredential(value: unknown): boolean {
  if (!isRecord(value) || !hasString(value, 'id') || !hasString(value, 'rawId')) return false;
  const response = value.response;
  return (
    isRecord(response) &&
    hasString(response, 'clientDataJSON') &&
    hasString(response, 'attestationObject')
  );
}

function looksLikeAuthenticationCredential(value: unknown): boolean {
  if (!isRecord(value) || !hasString(value, 'id') || !hasString(value, 'rawId')) return false;
  const response = value.response;
  return (
    isRecord(response) &&
    hasString(response, 'clientDataJSON') &&
    hasString(response, 'authenticatorData') &&
    hasString(response, 'signature')
  );
}

export function normalizePasskeyRegistrationBody(body: unknown): { response: unknown; name?: string } {
  if (!isRecord(body)) {
    throw new ValidationError('Missing attestation response', { param: 'response' });
  }
  const name = typeof body.name === 'string' ? body.name : undefined;
  if (looksLikeRegistrationCredential(body)) {
    return { response: body, name };
  }
  if (looksLikeRegistrationCredential(body.response)) {
    return { response: body.response, name };
  }
  if (body.response) {
    return { response: body.response, name };
  }
  throw new ValidationError('Missing attestation response', { param: 'response' });
}

export function normalizePasskeyAuthenticationBody(body: unknown): { response: unknown } {
  if (!isRecord(body)) {
    throw new ValidationError('Missing assertion response', { param: 'response' });
  }
  if (looksLikeAuthenticationCredential(body)) {
    return { response: body };
  }
  if (looksLikeAuthenticationCredential(body.response)) {
    return { response: body.response };
  }
  if (body.response) {
    return { response: body.response };
  }
  throw new ValidationError('Missing assertion response', { param: 'response' });
}
