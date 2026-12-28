import { randomUUID } from 'node:crypto';
import { mutateOwnerState, ownerRuntimeFor } from '../control-plane/state/runtime.js';
import { adminAudit, expireUserResetTokens, patchAdminUser, requireCurrentUser, revokeUserDelegatedCredentials, revokeUserSessions, removeUserPasskeys } from '../control-plane/state/admin.js';
import { wsPublisher } from '../ws/publisher.js';
import type { Json } from '../control-plane/commands.js';
import type { Database } from '../db/client.js';
import { adminPasswordResets } from '../db/schema.js';
import type { Env } from '../env.js';
import { ConflictError, NotFoundError, UnauthorizedError, ValidationError } from '../http/errors.js';
import { randomHex, sha256Hex } from '../security/hash.js';
import { hash as hashPassword, verify as verifyPassword } from '../security/password.js';
import { isoOffsetSeconds, nowIso } from '../util/timestamp.js';
import { PRODUCT_NAME } from '../util/product.js';
import { AdminAuthService, type SanitizedAdminUser } from './admin-auth.js';

/**
 * Password lifecycle: change (authenticated), request-reset (issues a 1-hour
 * single-use token), and reset (consumes the token + replaces hash). All
 * mutations clear sibling sessions so credentials cannot outlive a rotation.
 */

const RESET_TTL_SECONDS = 60 * 60;
/**
 * Links that may be valid at once for one user. Further requests send nothing:
 * the last mail still works, so nobody can use up an operator's way back in.
 */
export const MAX_OPEN_RESETS = 3;

function openResets(rows: Iterable<{ usedAt: string | null; expiresAt: string }>): number {
  const now = nowIso();
  return [...rows].filter((row) => row.usedAt === null && row.expiresAt > now).length;
}

export class AdminPasswordService {
  constructor(
    private readonly db: Database,
    private readonly env: Env,
    private readonly auth: AdminAuthService,
  ) {}

  async changePassword(
    userId: number,
    currentPassword: string,
    newPassword: string,
    confirmPassword: string,
    currentToken: string | null,
  ): Promise<SanitizedAdminUser> {
    if (newPassword !== confirmPassword) {
      throw new ValidationError('Password confirmation does not match.', {
        param: 'confirm_password',
      });
    }

    const user = await this.auth.findUserById(userId);
    if (!user || user.active !== 1) throw new NotFoundError('User not found', 'user_not_found');

    if (!currentPassword || currentPassword.trim() === '') {
      throw new UnauthorizedError('Current password is incorrect', 'current_password_invalid');
    }

    const verifyResult = await verifyPassword(user.passwordHash, currentPassword);
    if (!verifyResult.ok) {
      throw new UnauthorizedError('Current password is incorrect', 'current_password_invalid');
    }

    this.auth.validatePasswordOrThrow(newPassword);

    const nextHash = await hashPassword(newPassword);
    const now = nowIso();
    const owner = ownerRuntimeFor(this.db);
    const keepTokenHash = currentToken ? sha256Hex(currentToken) : null;
    const result = await mutateOwnerState(owner, { kind: 'admin.password.change', responseAuthorization:'commit', payload: { userId, credentialDigest: sha256Hex(nextHash), keepTokenHash }, prepare: ctx => {
      requireCurrentUser(ctx, userId, sha256Hex(user.passwordHash));
      const next = patchAdminUser(ctx, userId, { passwordHash: nextHash, updatedAt: now });
      revokeUserSessions(ctx, userId, keepTokenHash); expireUserResetTokens(ctx, userId, now);
      revokeUserDelegatedCredentials(ctx, userId, now);
      adminAudit(ctx, 'admin.auth.password.change', { user_id: userId });
      return this.auth.sanitizeUser(next) as unknown as Json;
    } });
    wsPublisher.publish('companion.devices.changed', {});
    return result as unknown as SanitizedAdminUser;
  }

  /**
   * Issue a single-use reset token + email it to the address on file.
   * For privacy we always return success even when the username/email is unknown.
   * The time this takes tells the two apart, so the route answers without waiting.
   */
  async requestReset(identifier: string): Promise<{ delivered: boolean }> {
    const normalized = identifier.trim().toLowerCase();
    const owner = ownerRuntimeFor(this.db);
    owner.assertOwner();
    const ownedUsers = owner.state.snapshot().table('adminUsers');
    const userRows = [...(ownedUsers!.by('username', normalized).length ? ownedUsers!.by('username', normalized) : ownedUsers!.by('email', normalized))];
    const user = userRows[0] ?? null;
    if (!user || user.active !== 1) return { delivered: true };

    const token = randomHex(32);
    const tokenHash = sha256Hex(token);
    const expiresAt = isoOffsetSeconds(RESET_TTL_SECONDS);

    const base = this.env.PUBLIC_BASE_URL ?? '';
    const link = base ? `${base.replace(/\/$/, '')}/admin/password/reset?token=${token}` : `token=${token}`;
    const email = { to: user.email, subject: `${PRODUCT_NAME}: password reset`, text:
      `Hi ${user.name},\n\nA password reset was requested for your ${PRODUCT_NAME} admin account.\n\nToken (valid for 60 minutes): ${token}\n` +
      (base ? `Reset link: ${link}\n\n` : '\n') + `If you did not request this, you can ignore this message.` };
    const effectId = randomUUID();
    await mutateOwnerState(owner, { kind: 'admin.password.reset.issue', payload: { userId: user.id, tokenHash }, prepare(ctx) {
      const current = requireCurrentUser(ctx, user.id);
      if (!current.active || current.email !== user.email) throw new ConflictError('User changed during reset request', 'user_changed');
      if (openResets(ctx.draft.table('adminPasswordResets').by('userId', user.id)) >= MAX_OPEN_RESETS) return null;
      const values = { userId: user.id, tokenHash, expiresAt, usedAt: null, createdAt: nowIso() };
      ctx.write(async tx => {
        const inserted = await tx.insert(adminPasswordResets).values(values); const id = Number(inserted[0]?.insertId);
        if (!Number.isSafeInteger(id) || id < 1) throw new Error('Reset token insert returned no identity');
        ctx.draft.upsert('adminPasswordResets', { ...values, id });
      });
      adminAudit(ctx, 'admin.auth.password.request', { user_id: user.id, delivery_pending: true });
      ctx.effect({ id: effectId, kind: 'admin.password.reset.email', target: String(user.id), payload: email, availableAt: nowIso() });
      return null;
    } });
    // Always report success to the caller (see docstring); the real
    // delivery outcome is preserved above only in the internal audit event.
    return { delivered: true };
  }

  async applyReset(token: string, newPassword: string, confirmPassword: string): Promise<SanitizedAdminUser> {
    if (!token || token.trim() === '') {
      throw new ValidationError('Reset token is required', { param: 'token' });
    }
    if (newPassword !== confirmPassword) {
      throw new ValidationError('Password confirmation does not match.', {
        param: 'confirm_password',
      });
    }
    this.auth.validatePasswordOrThrow(newPassword);

    const tokenHash = sha256Hex(token);
    const now = nowIso();
    const owner = ownerRuntimeFor(this.db);
    owner.assertOwner();
    const rows = owner.state.snapshot().table('adminPasswordResets').by('tokenHash', tokenHash).filter(row => row.usedAt === null && row.expiresAt > now);
    const reset = rows[0];
    if (!reset) {
      throw new ConflictError('Reset token is invalid or expired', 'reset_token_invalid');
    }

    const user = await this.auth.findUserById(reset.userId);
    if (!user || user.active !== 1) {
      throw new NotFoundError('User not found', 'user_not_found');
    }

    const nextHash = await hashPassword(newPassword);
    const result = await mutateOwnerState(owner, { kind: 'admin.password.reset.consume', responseAuthorization:'commit', payload: { tokenHash, credentialDigest: sha256Hex(nextHash) }, prepare: ctx => {
      const current = ctx.draft.table('adminPasswordResets').get(reset.id);
      const at = nowIso();
      if (!current || current.usedAt !== null || current.expiresAt <= at || current.tokenHash !== tokenHash) throw new ConflictError('Reset token is invalid or expired', 'reset_token_invalid');
      const target = requireCurrentUser(ctx, current.userId);
      if (!target.active) throw new NotFoundError('User not found', 'user_not_found');
      const next = patchAdminUser(ctx, target.id, { passwordHash: nextHash, updatedAt: at });
      revokeUserSessions(ctx, target.id); expireUserResetTokens(ctx, target.id, at); removeUserPasskeys(ctx, target.id);
      revokeUserDelegatedCredentials(ctx, target.id, at);
      adminAudit(ctx, 'admin.auth.password.reset', { user_id: target.id });
      return this.auth.sanitizeUser(next) as unknown as Json;
    } });
    wsPublisher.publish('companion.devices.changed', {});
    return result as unknown as SanitizedAdminUser;
  }
}

export function createAdminPasswordService(
  db: Database,
  env: Env,
  auth: AdminAuthService,
): AdminPasswordService {
  return new AdminPasswordService(db, env, auth);
}
