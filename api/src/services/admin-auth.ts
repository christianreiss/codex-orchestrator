import { mutateOwnerState, ownerRuntimeFor } from '../control-plane/state/runtime.js';
import { resolveOwnerAdmin } from '../control-plane/state/admission.js';
import { adminAudit, patchAdminUser, requireCurrentUser, type PasskeyPrincipal } from '../control-plane/state/admin.js';
import { eq } from 'drizzle-orm';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { Database } from '../db/client.js';
import { adminSessions, type AdminUser, type AdminSession } from '../db/schema.js';
import type { Env } from '../env.js';
import { ForbiddenError, UnauthorizedError } from '../http/errors.js';
import { randomHex, sha256Hex } from '../security/hash.js';
import { nobodyHash, verify as verifyPassword } from '../security/password.js';
import { isoOffsetSeconds, nowIso } from '../util/timestamp.js';

/**
 * Admin authentication service. Owns the login/logout dispatch and the
 * session lifecycle: minting a 64-hex token, persisting its sha256 to
 * `admin_sessions`, setting the HttpOnly cookie. Password verification goes
 * through `security/password.ts`, which transparently handles bcrypt/phpass
 * legacy hashes and returns an argon2 rehash on success — we write it back
 * here so the user upgrades on the next login.
 */

export const ROLE_OWNER = 'owner';
export const ROLE_ADMIN = 'admin';
export const ROLE_VIEWER = 'viewer';
// Legacy roles (kept for matrix dispatch when reading existing rows)
export const ROLE_FLEET = 'fleet_operator';
export const ROLE_TRUSTED = 'trusted_user';
export const ROLE_USER = 'user';

export const VALID_ACCESS_LEVELS = [
  ROLE_OWNER,
  ROLE_ADMIN,
  ROLE_VIEWER,
  ROLE_FLEET,
  ROLE_TRUSTED,
  ROLE_USER,
] as const;

export type AccessLevel = (typeof VALID_ACCESS_LEVELS)[number];

export interface SanitizedAdminUser {
  id: number;
  name: string;
  username: string;
  email: string;
  access_level: string;
  active: boolean;
  last_login_at: string | null;
  created_at: string | null;
  updated_at: string | null;
}

export interface SessionResult {
  token: string;
  expires_at: string;
  user: SanitizedAdminUser;
}

const SESSION_TTL_MIN_SECONDS = 300;
const SESSION_TTL_MAX_SECONDS = 7 * 24 * 60 * 60;
const PASSWORD_MIN_LENGTH = 12;

/**
 * Single source of truth for the admin session lifetime: login mints sessions
 * with it and the auth-admin plugin rolls them forward with it, so a rolled
 * session can never outlive the cap it was issued under.
 */
export function adminSessionTtlSeconds(env: Env): number {
  const minutes = env.ADMIN_SESSION_TTL_MINUTES ?? 12 * 60;
  const seconds = Math.max(0, minutes) * 60;
  return Math.min(SESSION_TTL_MAX_SECONDS, Math.max(SESSION_TTL_MIN_SECONDS, seconds));
}

export class AdminAuthService {
  constructor(
    private readonly db: Database,
    private readonly env: Env,
  ) {}

  // ---------- public helpers ----------

  sessionCookieName(): string {
    return this.env.ADMIN_SESSION_COOKIE ?? 'codex_admin_session';
  }

  sessionTtlSeconds(): number {
    return adminSessionTtlSeconds(this.env);
  }

  passwordMinLength(): number {
    return PASSWORD_MIN_LENGTH;
  }

  sanitizeUser(row: Omit<AdminUser, 'passwordHash'>): SanitizedAdminUser {
    return {
      id: row.id,
      name: row.name,
      username: row.username,
      email: row.email,
      access_level: row.accessLevel,
      active: row.active === 1,
      last_login_at: row.lastLoginAt ?? null,
      created_at: row.createdAt,
      updated_at: row.updatedAt,
    };
  }

  validatePasswordOrThrow(password: string): void {
    if (typeof password !== 'string' || password.length < this.passwordMinLength()) {
      const err = new UnauthorizedError(
        `Password must be at least ${this.passwordMinLength()} characters.`,
        'password_too_short',
      );
      // Use 422 for validation
      (err as unknown as { status: number }).status = 422;
      throw err;
    }
  }

  // ---------- queries ----------

  async countUsers(): Promise<number> {
    const owner = ownerRuntimeFor(this.db);
    owner.assertOwner();
    return owner.state.snapshot().table('adminUsers').size;
  }

  async countAdmins(onlyActive = true): Promise<number> {
    const owner = ownerRuntimeFor(this.db);
    owner.assertOwner();
    return owner.state
      .snapshot()
      .table('adminUsers')
      .all()
      .filter(
        (user) =>
          (user.accessLevel === ROLE_OWNER || user.accessLevel === ROLE_ADMIN) &&
          (!onlyActive || user.active === 1),
      ).length;
  }

  async findUserByUsername(username: string): Promise<AdminUser | null> {
    const normalized = username.trim().toLowerCase();
    if (!normalized) return null;
    const owner = ownerRuntimeFor(this.db);
    owner.assertOwner();
    const user = owner.state.snapshot().table('adminUsers').by('username', normalized)[0];
    return user ? this.findUserById(user.id) : null;
  }

  async findUserById(id: number): Promise<AdminUser | null> {
    if (!Number.isFinite(id) || id <= 0) return null;
    const owner = ownerRuntimeFor(this.db);
    owner.assertOwner();
    const user = owner.state.snapshot().table('adminUsers').get(id);
    if (!user) return null;
    const passwordHash = owner.state.snapshot().content('adminUsers', id, 'passwordHash');
    if (typeof passwordHash !== 'string' || sha256Hex(passwordHash) !== user.credentialDigest)
      throw new UnauthorizedError('Credentials changed', 'invalid_credentials');
    return { ...user, passwordHash };
  }

  async hasPasskey(userId: number): Promise<boolean> {
    if (!userId) return false;
    const owner = ownerRuntimeFor(this.db);
    owner.assertOwner();
    return owner.state.snapshot().table('adminPasskeys').by('userId', userId).length > 0;
  }

  async anyPasskeyRegistered(): Promise<boolean> {
    const owner = ownerRuntimeFor(this.db);
    owner.assertOwner();
    return owner.state.snapshot().table('adminPasskeys').size > 0;
  }

  // ---------- login flows ----------

  async login(
    username: string,
    password: string,
    ip: string | null,
    userAgent: string | null,
  ): Promise<SessionResult> {
    if (!password || password.trim() === '') {
      throw new UnauthorizedError('Invalid credentials', 'invalid_credentials');
    }
    // A name without an active account costs the same check and gets the same
    // answer as a wrong password. That the account wants a passkey is said
    // only to someone who knows its password.
    const nobody = await nobodyHash();
    const found = await this.findUserByUsername(username);
    const user = found?.active === 1 ? found : null;
    const verifyResult = await verifyPassword(user?.passwordHash ?? nobody, password);
    if (!user || !verifyResult.ok) {
      throw new UnauthorizedError('Invalid credentials', 'invalid_credentials');
    }
    if (await this.hasPasskey(user.id)) {
      throw new ForbiddenError('Passkey login required for this user', 'passkey_required');
    }

    let updatedHash = user.passwordHash;
    if (verifyResult.rehash) {
      updatedHash = verifyResult.rehash;
      const owner = ownerRuntimeFor(this.db);
      await mutateOwnerState(owner, {
          kind: 'admin.password.rehash',
          payload: { userId: user.id, credentialDigest: sha256Hex(updatedHash) },
          prepare(ctx) {
            requireCurrentUser(ctx, user.id, sha256Hex(user.passwordHash));
            patchAdminUser(ctx, user.id, { passwordHash: updatedHash, updatedAt: nowIso() });
            return null;
          },
        });
    }

    return this.createSession({ ...user, passwordHash: updatedHash }, ip, userAgent, 'admin.auth.login');
  }

  /** The ways this console offers to sign in: the same answer for every name. */
  async loginMethods(): Promise<Array<'password' | 'passkey'>> {
    return (await this.anyPasskeyRegistered()) ? ['passkey', 'password'] : ['password'];
  }

  async createSession(
    user: AdminUser | PasskeyPrincipal,
    ip: string | null,
    userAgent: string | null,
    eventType: string,
  ): Promise<SessionResult> {
    const token = randomHex(32);
    const tokenHash = sha256Hex(token);
    const expiresAt = isoOffsetSeconds(this.sessionTtlSeconds());
    const created = nowIso();

    const owner = ownerRuntimeFor(this.db);
    await mutateOwnerState(owner, {
      kind: 'admin.session.create',
      payload: { userId: user.id, tokenHash, eventType },
      prepare(ctx) {
        const verifiedDigest =
          'passwordHash' in user ? sha256Hex(user.passwordHash) : user.credentialDigest;
        const current = requireCurrentUser(ctx, user.id, verifiedDigest);
        if ('passkeyProof' in user) {
          const passkey = ctx.draft.table('adminPasskeys').get(user.passkeyProof.id);
          if (
            !passkey ||
            passkey.userId !== user.id ||
            passkey.credentialIdHash !== user.passkeyProof.credentialIdHash
          )
            throw new UnauthorizedError('Passkey revoked', 'invalid_credentials');
        }
        if (
          eventType === 'admin.auth.login' &&
          ctx.draft.table('adminPasskeys').by('userId', user.id).length
        )
          throw new ForbiddenError('Passkey login required for this user', 'passkey_required');
        const values = {
          userId: user.id,
          tokenHash,
          ip,
          userAgent: userAgent ? userAgent.slice(0, 255) : null,
          createdAt: created,
          lastSeenAt: created,
          expiresAt,
        };
        ctx.write(async (tx) => {
          const result = await tx.insert(adminSessions).values(values);
          const id = Number(result[0]?.insertId);
          if (!Number.isSafeInteger(id) || id < 1)
            throw new Error('Admin session insert returned no identity');
          ctx.draft.upsert('adminSessions', { ...values, id });
        });
        patchAdminUser(ctx, user.id, { lastLoginAt: created, updatedAt: created });
        adminAudit(ctx, eventType, { user_id: user.id, username: current.username }, created);
        return null;
      },
    });
    return { token, expires_at: expiresAt, user: this.sanitizeUser({ ...user, lastLoginAt: created }) };
  }

  async logoutByToken(token: string | null | undefined): Promise<void> {
    if (!token) return;
    const tokenHash = sha256Hex(token);
    const owner = ownerRuntimeFor(this.db);
    await mutateOwnerState(owner, {
      kind: 'admin.session.logout',
      responseAuthorization: 'commit',
      payload: { tokenHash },
      prepare(ctx) {
        for (const session of ctx.draft.table('adminSessions').by('tokenHash', tokenHash))
          ctx.draft.remove('adminSessions', session.id);
        ctx.write(async (tx) => tx.delete(adminSessions).where(eq(adminSessions.tokenHash, tokenHash)));
        adminAudit(ctx, 'admin.auth.logout', {});
        return null;
      },
    });
    return;
  }

  // ---------- cookie helpers ----------

  applySessionCookie(reply: FastifyReply, token: string, expiresAt: string): void {
    const expires = new Date(expiresAt);
    reply.setCookie(this.sessionCookieName(), token, {
      path: '/',
      httpOnly: true,
      sameSite: 'lax',
      secure: this.isSecureRequest(reply),
      expires: Number.isFinite(expires.getTime()) ? expires : undefined,
    });
  }

  clearSessionCookie(reply: FastifyReply): void {
    reply.clearCookie(this.sessionCookieName(), {
      path: '/',
      httpOnly: true,
      sameSite: 'lax',
      secure: this.isSecureRequest(reply),
    });
  }

  private isSecureRequest(reply: FastifyReply): boolean {
    const protocol = reply.request.protocol;
    return protocol === 'https';
  }

  readTokenFromRequest(req: FastifyRequest): string | null {
    const raw = req.cookies?.[this.sessionCookieName()];
    return typeof raw === 'string' && raw.length > 0 ? raw : null;
  }

  // ---------- session resolution (for routes that bypass requireAdmin) ----------

  async resolveSession(
    token: string | null | undefined,
  ): Promise<{ session: AdminSession; user: Omit<AdminUser, 'passwordHash'> } | null> {
    if (!token) return null;
    const tokenHash = sha256Hex(token);
    return resolveOwnerAdmin(this.db, tokenHash);
  }
}

export function createAdminAuthService(db: Database, env: Env): AdminAuthService {
  return new AdminAuthService(db, env);
}
