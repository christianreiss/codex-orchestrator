import { projectAdminUserDeletion } from '../control-plane/state/deletion.js';
import { mutateOwnerState, ownerRuntimeFor, type OwnerRuntime } from '../control-plane/state/runtime.js';
import { adminAudit, expireUserResetTokens, guardLastOwner, guardOwnerAuthority, patchAdminUser, requireCurrentUser, revokeUserDelegatedCredentials, revokeUserSessions, removeUserPasskeys } from '../control-plane/state/admin.js';
import type { Json } from '../control-plane/commands.js';
import { eq } from 'drizzle-orm';
import type { Database } from '../db/client.js';
import { adminUsers, type AdminUser } from '../db/schema.js';
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from '../http/errors.js';
import { hash as hashPassword } from '../security/password.js';
import { nowIso } from '../util/timestamp.js';
import {
  AdminAuthService,
  ROLE_OWNER,
  ROLE_ADMIN,
  VALID_ACCESS_LEVELS,
  type AccessLevel,
  type SanitizedAdminUser,
} from './admin-auth.js';
import { sha256Hex } from '../security/hash.js';
import { wsPublisher } from '../ws/publisher.js';

/**
 * Admin user CRUD. Validation lives here (uniqueness, role validity,
 * "first user must be owner/admin", "cannot remove the last admin", "only an
 * owner changes an owner or grants owner"). Side effects: emit audit + WS
 * events; expire sessions/reset tokens when a password rotates or a user is
 * deleted. `create`, `update` and `remove` take the signed-in actor's id: the
 * owner rule depends on who asks, not only on the target row.
 */

export interface CreateUserInput {
  name: string;
  username: string;
  email: string;
  password: string;
  access_level: string;
  active?: boolean;
}

export interface UpdateUserInput {
  name?: string;
  username?: string;
  email?: string;
  password?: string;
  access_level?: string;
  active?: boolean;
}

const USERNAME_PATTERN = /^[a-z0-9._-]{3,64}$/;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function normalizeUsername(raw: unknown): string {
  if (typeof raw !== 'string') throw new ValidationError('Username is required', { param: 'username' });
  const value = raw.trim().toLowerCase();
  if (!USERNAME_PATTERN.test(value)) {
    throw new ValidationError('Username must be 3-64 chars (letters, numbers, . _ -)', {
      param: 'username',
    });
  }
  return value;
}

function normalizeEmail(raw: unknown): string {
  if (typeof raw !== 'string') throw new ValidationError('Email is required', { param: 'email' });
  const value = raw.trim().toLowerCase();
  if (!EMAIL_PATTERN.test(value)) throw new ValidationError('Invalid email', { param: 'email' });
  return value;
}

function normalizeName(raw: unknown): string {
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw new ValidationError('Name is required', { param: 'name' });
  }
  return raw.trim();
}

function normalizeBool(value: unknown, fallback = true): boolean {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value !== 0;
  if (typeof value === 'string') {
    const v = value.trim().toLowerCase();
    if (v === '1' || v === 'true' || v === 'yes' || v === 'on') return true;
    if (v === '0' || v === 'false' || v === 'no' || v === 'off') return false;
  }
  return fallback;
}

export class AdminUsersService {
  constructor(
    private readonly db: Database,
    private readonly auth: AdminAuthService,
  ) {}

  async list(): Promise<SanitizedAdminUser[]> {
    const owner = ownerRuntimeFor(this.db);
    owner.assertOwner(); return [...owner.state.snapshot().table('adminUsers').all()].sort((a, b) => a.username.localeCompare(b.username)).map(row => this.auth.sanitizeUser(row));
  }

  async create(input: CreateUserInput, actorId: number): Promise<SanitizedAdminUser> {
    const name = normalizeName(input.name);
    const username = normalizeUsername(input.username);
    const email = normalizeEmail(input.email);
    const accessLevel = this.validateAccessLevel(input.access_level);
    const active = normalizeBool(input.active, true);
    const password = typeof input.password === 'string' ? input.password : '';

    const userCount = await this.auth.countUsers();
    if (userCount === 0) {
      if (accessLevel !== ROLE_OWNER && accessLevel !== ROLE_ADMIN) {
        throw new ValidationError('First user must be an admin', { param: 'access_level' });
      }
      if (!active) {
        throw new ValidationError('First user must be active', { param: 'active' });
      }
    }

    this.auth.validatePasswordOrThrow(password);

    const runtime = ownerRuntimeFor(this.db);
    runtime.assertOwner();
    const usernameDup = runtime.state.snapshot().table('adminUsers').by('username', username)[0];
    if (usernameDup) throw new ConflictError('Username already exists', 'username_taken');
    const emailDup = await this.findUserByEmail(email);
    if (emailDup) throw new ConflictError('Email already exists', 'email_taken');

    const now = nowIso();
    const hash = await hashPassword(password);

    const owner = ownerRuntimeFor(this.db);
    return this.createOwned(owner, { name, username, email, passwordHash: hash, accessLevel, active: active ? 1 : 0, createdAt: now, updatedAt: now, lastLoginAt: null }, actorId);
  }

  /**
   * Atomically claims an empty installation. The in-process queue prevents
   * request races in one API worker; the locked migration-ledger row provides
   * the cross-worker serialization point without adding bootstrap schema.
   */
  async createFirstOwner(
    input: Omit<CreateUserInput, 'access_level' | 'active'>,
  ): Promise<SanitizedAdminUser> {
    const owner = ownerRuntimeFor(this.db);
    const name = normalizeName(input.name); const username = normalizeUsername(input.username); const email = normalizeEmail(input.email);
    this.auth.validatePasswordOrThrow(input.password);
    const passwordHash = await hashPassword(input.password); const now = nowIso();
    return this.createOwned(owner, { name, username, email, passwordHash, accessLevel: ROLE_OWNER, active: 1, createdAt: now, updatedAt: now, lastLoginAt: null }, null);
  }

  async update(id: number, input: UpdateUserInput, actorId: number): Promise<SanitizedAdminUser> {
    const runtime = ownerRuntimeFor(this.db);
    runtime.assertOwner();
    const user = runtime.state.snapshot().table('adminUsers').get(id);
    if (!user) throw new NotFoundError('User not found', 'user_not_found');

    const patch: Partial<{
      name: string;
      username: string;
      email: string;
      passwordHash: string;
      accessLevel: string;
      active: number;
      updatedAt: string;
    }> = {};

    if (Object.prototype.hasOwnProperty.call(input, 'name')) patch.name = normalizeName(input.name);
    if (Object.prototype.hasOwnProperty.call(input, 'username')) {
      const username = normalizeUsername(input.username);
      const dup = runtime.state.snapshot().table('adminUsers').by('username', username)[0];
      if (dup && dup.id !== id) throw new ConflictError('Username already exists', 'username_taken');
      patch.username = username;
    }
    if (Object.prototype.hasOwnProperty.call(input, 'email')) {
      const email = normalizeEmail(input.email);
      const dup = await this.findUserByEmail(email);
      if (dup && dup.id !== id) throw new ConflictError('Email already exists', 'email_taken');
      patch.email = email;
    }
    if (Object.prototype.hasOwnProperty.call(input, 'access_level')) {
      patch.accessLevel = this.validateAccessLevel(input.access_level);
    }
    if (Object.prototype.hasOwnProperty.call(input, 'active')) {
      patch.active = normalizeBool(input.active, true) ? 1 : 0;
    }
    if (Object.prototype.hasOwnProperty.call(input, 'password') && typeof input.password === 'string') {
      this.auth.validatePasswordOrThrow(input.password);
      patch.passwordHash = await hashPassword(input.password);
    }

    if (Object.keys(patch).length === 0) {
      return this.auth.sanitizeUser(user);
    }

    patch.updatedAt = nowIso();
    const owner = ownerRuntimeFor(this.db);
    const result = await mutateOwnerState(owner, { kind: 'admin.user.update', responseAuthorization:'commit', payload: { id, ...patch, passwordHash: patch.passwordHash ? sha256Hex(patch.passwordHash) : null }, prepare: ctx => {
      const current = requireCurrentUser(ctx, id);
      guardOwnerAuthority(ctx, actorId, current, patch.accessLevel === ROLE_OWNER);
      guardLastOwner(ctx, id, patch);
      const users = ctx.draft.table('adminUsers');
      if (patch.username && users.by('username', patch.username).some(row => row.id !== id)) throw new ConflictError('Username already exists', 'username_taken');
      if (patch.email && users.by('email', patch.email).some(row => row.id !== id)) throw new ConflictError('Email already exists', 'email_taken');
      const next = patchAdminUser(ctx, id, patch);
      if (patch.passwordHash !== undefined || patch.active === 0) revokeUserSessions(ctx, id);
      if (patch.passwordHash !== undefined) {
        expireUserResetTokens(ctx, id, patch.updatedAt!);
        revokeUserDelegatedCredentials(ctx, id, patch.updatedAt!);
      }
      const sanitized = this.auth.sanitizeUser(next);
      adminAudit(ctx, 'user.updated', { user: sanitized });
      return sanitized as unknown as Json;
    } });
    if (patch.passwordHash !== undefined) wsPublisher.publish('companion.devices.changed', {});
    return result as unknown as SanitizedAdminUser;
  }

  async remove(id: number, actorId: number): Promise<void> {
    const owner = ownerRuntimeFor(this.db);
    await mutateOwnerState(owner, { kind: 'admin.user.remove', responseAuthorization:'commit', payload: { id }, prepare(ctx) {
      const user = requireCurrentUser(ctx, id); guardOwnerAuthority(ctx, actorId, user, false); guardLastOwner(ctx, id, { active: 0 });
      revokeUserSessions(ctx, id); expireUserResetTokens(ctx, id, nowIso()); removeUserPasskeys(ctx, id);
      projectAdminUserDeletion(ctx.draft, id);
      ctx.draft.remove('adminUsers', id);
      ctx.write(async tx => tx.delete(adminUsers).where(eq(adminUsers.id, id)));
      adminAudit(ctx, 'user.deleted', { user_id: id, username: user.username });
      return null;
    } });
    return;
  }

  /**
   * Delete every admin account except the actor's. Owner-only, beside the
   * last-owner invariants: `users.manage` is also held by `admin`, and an
   * admin wiping would delete every owner. The actor must be an active owner
   * row, so the wipe always leaves exactly one owner behind.
   */
  async wipe(actorId: number): Promise<{ removed: number }> {
    const owner = ownerRuntimeFor(this.db);
    const result = await mutateOwnerState(owner, { kind: 'admin.users.wipe', payload: { actorId }, prepare(ctx) {
      const actor = ctx.draft.table('adminUsers').get(actorId);
      if (!actor || actor.active !== 1 || actor.accessLevel !== ROLE_OWNER)
        throw new ForbiddenError('Only an owner can delete every other account', 'owner_required');
      const now = nowIso();
      const users = ctx.draft.table('adminUsers').all().filter(row => row.id !== actorId);
      for (const user of users) {
        revokeUserSessions(ctx, user.id); expireUserResetTokens(ctx, user.id, now); removeUserPasskeys(ctx, user.id);
        projectAdminUserDeletion(ctx.draft, user.id);
        ctx.draft.remove('adminUsers', user.id);
        ctx.write(async tx => tx.delete(adminUsers).where(eq(adminUsers.id, user.id)));
      }
      adminAudit(ctx, 'admin.user.wipe', { removed: users.length, actor_id: actorId });
      return { removed: users.length };
    } });
    return result as { removed: number };
  }

  /** `actorId` null is the sessionless first-owner claim; any other create names its actor. */
  private async createOwned(owner: OwnerRuntime, values: Omit<AdminUser, 'id'>, actorId: number | null): Promise<SanitizedAdminUser> {
    const bootstrap = actorId === null;
    let created: SanitizedAdminUser | undefined;
    const result = await mutateOwnerState(owner, { kind: bootstrap ? 'admin.owner.claim' : 'admin.user.create', payload: { username: values.username, email: values.email, accessLevel: values.accessLevel, active: values.active, credentialDigest: sha256Hex(values.passwordHash) }, prepare: ctx => {
      const users = ctx.draft.table('adminUsers');
      if (bootstrap && users.size !== 0) throw new ConflictError('The first owner has already been claimed', 'first_owner_claimed');
      if (!bootstrap) guardOwnerAuthority(ctx, actorId, null, values.accessLevel === ROLE_OWNER);
      if (!users.size && (values.active !== 1 || ![ROLE_OWNER, ROLE_ADMIN].includes(values.accessLevel))) throw new ValidationError('First user must be an active admin', { param: 'access_level' });
      if (users.by('username', values.username).length) throw new ConflictError('Username already exists', 'username_taken');
      if (users.by('email', values.email).length) throw new ConflictError('Email already exists', 'email_taken');
      ctx.write(async tx => {
        const insert = await tx.insert(adminUsers).values(values); const id = Number(insert[0]?.insertId);
        if (!Number.isSafeInteger(id) || id < 1) throw new Error('Admin user insert returned no identity');
        const row = { ...values, id, credentialDigest: sha256Hex(values.passwordHash) };
        ctx.draft.upsert('adminUsers', row); created = this.auth.sanitizeUser(row);
      });
      adminAudit(ctx, 'user.created', () => ({ user: created, ...(bootstrap ? { bootstrap: true } : {}) }), values.createdAt);
      return () => created as unknown as Json;
    } });
    return result as unknown as SanitizedAdminUser;
  }

  // ---------- helpers ----------

  private validateAccessLevel(raw: unknown): string {
    if (typeof raw !== 'string' || !VALID_ACCESS_LEVELS.includes(raw as AccessLevel)) {
      throw new ValidationError('Invalid access level', { param: 'access_level' });
    }
    return raw;
  }

  private async findUserByEmail(email: string): Promise<Omit<AdminUser, 'passwordHash'> | null> {
    const owner = ownerRuntimeFor(this.db);
    owner.assertOwner(); return owner.state.snapshot().table('adminUsers').by('email', email)[0] ?? null;
  }

}

export function createAdminUsersService(
  db: Database,
  auth: AdminAuthService,
): AdminUsersService {
  return new AdminUsersService(db, auth);
}
