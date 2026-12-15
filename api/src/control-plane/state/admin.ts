import { eq, inArray } from 'drizzle-orm';
import {
  adminEvents,
  adminPasskeys,
  adminPasswordResets,
  adminSessions,
  adminUsers,
} from '../../db/schema.js';
import { ConflictError, ForbiddenError, NotFoundError, UnauthorizedError } from '../../http/errors.js';
import type { OwnerMutationContext } from './runtime.js';
import type { PersistenceTransaction } from '../persistence.js';
import type { StateRow } from './catalog.js';
import { sha256Hex } from '../../security/hash.js';
import { stageDelete, stageUpdate } from './rows.js';

export type AdminMetadata = StateRow<'adminUsers'>;
export function requireCurrentUser(
  ctx: OwnerMutationContext,
  id: number,
  verifiedDigest?: string,
): Readonly<AdminMetadata> {
  const user = ctx.draft.table('adminUsers').get(id);
  if (!user) throw new NotFoundError('User not found', 'user_not_found');
  if (verifiedDigest !== undefined && (!user.active || user.credentialDigest !== verifiedDigest))
    throw new UnauthorizedError('Credentials changed during authentication', 'invalid_credentials');
  return user;
}
export function guardLastOwner(
  ctx: OwnerMutationContext,
  id: number,
  patch: { active?: number; accessLevel?: string },
): void {
  const users = ctx.draft.table('adminUsers').all();
  const current = users.find((user) => user.id === id);
  const admin = (role: string) => role === 'owner' || role === 'admin';
  if (
    current?.active === 1 &&
    admin(current.accessLevel) &&
    (patch.active === 0 || (patch.accessLevel !== undefined && !admin(patch.accessLevel)))
  ) {
    if (!users.some((user) => user.id !== id && user.active === 1 && admin(user.accessLevel)))
      throw new ConflictError('Cannot remove the last active admin', 'last_admin');
  }
  // The last active owner cannot step down while admins remain either: an
  // ownerless install would let any admin grant the owner role again.
  if (
    current?.active === 1 &&
    current.accessLevel === 'owner' &&
    (patch.active === 0 || (patch.accessLevel !== undefined && patch.accessLevel !== 'owner')) &&
    !users.some((user) => user.id !== id && user.active === 1 && user.accessLevel === 'owner')
  )
    throw new ConflictError('Cannot remove the last active owner', 'last_owner');
}
/**
 * Owner rows belong to owners. Changing or deleting an account whose current
 * role is `owner`, and granting `owner` (create or update), needs an active
 * owner as actor; `users.manage` alone is held by `admin` too, which would let
 * an admin demote, delete or take over every owner. One exception keeps a
 * legacy install without any active owner from being stuck: there an active
 * admin may grant `owner`. Runs on the draft, so it sees the actor and the
 * target as they are when the command commits.
 */
export function guardOwnerAuthority(
  ctx: OwnerMutationContext,
  actorId: number,
  target: { accessLevel: string } | null,
  grantsOwner: boolean,
): void {
  const touchesOwner = target?.accessLevel === 'owner';
  if (!touchesOwner && !grantsOwner) return;
  const users = ctx.draft.table('adminUsers');
  const actor = users.get(actorId);
  if (actor?.active === 1 && actor.accessLevel === 'owner') return;
  if (touchesOwner) throw new ForbiddenError('Only an owner can change an owner', 'owner_required');
  const ownerless = !users.all().some((user) => user.active === 1 && user.accessLevel === 'owner');
  if (ownerless && actor?.active === 1 && actor.accessLevel === 'admin') return;
  throw new ForbiddenError('Only an owner can grant the owner role', 'owner_required');
}
export function revokeUserSessions(
  ctx: OwnerMutationContext,
  userId: number,
  keepTokenHash: string | null = null,
): void {
  const sessions = ctx.draft
    .table('adminSessions')
    .by('userId', userId)
    .filter((row) => row.tokenHash !== keepTokenHash);
  for (const session of sessions) ctx.draft.remove('adminSessions', session.id);
  if (sessions.length)
    ctx.write(async (tx) =>
      tx.delete(adminSessions).where(
        inArray(
          adminSessions.id,
          sessions.map((row) => row.id),
        ),
      ),
    );
}
export function expireUserResetTokens(ctx: OwnerMutationContext, userId: number, now: string): void {
  const tokens = ctx.draft
    .table('adminPasswordResets')
    .by('userId', userId)
    .filter((row) => row.usedAt === null);
  for (const token of tokens) ctx.draft.upsert('adminPasswordResets', { ...token, usedAt: now });
  if (tokens.length)
    ctx.write(async (tx) =>
      tx
        .update(adminPasswordResets)
        .set({ usedAt: now })
        .where(
          inArray(
            adminPasswordResets.id,
            tokens.map((row) => row.id),
          ),
        ),
    );
}
export function removeUserPasskeys(ctx: OwnerMutationContext, userId: number): void {
  const passkeys = ctx.draft.table('adminPasskeys').by('userId', userId);
  for (const passkey of passkeys) ctx.draft.remove('adminPasskeys', passkey.id);
  if (passkeys.length)
    ctx.write(async (tx) => tx.delete(adminPasskeys).where(eq(adminPasskeys.userId, userId)));
}
/**
 * Ends what a user handed to other devices and apps: paired companion devices
 * (and open pairing codes) and connector grants. A password reset or a
 * password set by someone else is the step an operator takes after a
 * compromise, so nothing minted under the old password may outlive it.
 */
export function revokeUserDelegatedCredentials(ctx: OwnerMutationContext, userId: number, now: string): void {
  for (const device of ctx.draft.table('companionDevices').by('userId', userId))
    if (!device.revokedAt) stageUpdate(ctx, 'companionDevices', device.id, { revokedAt: now, fcmTokenEnc: null });
  for (const pairing of ctx.draft.table('companionPairings').by('userId', userId))
    stageDelete(ctx, 'companionPairings', pairing.tokenHash);
  for (const record of ctx.draft.table('connectorRecords').all()) {
    if (record.kind !== 'grant') continue;
    let owner: unknown;
    try {
      owner = (JSON.parse(record.bodyJson) as { userId?: unknown }).userId;
    } catch {
      continue;
    }
    if (owner === userId) stageDelete(ctx, 'connectorRecords', record.id);
  }
}
export function patchAdminUser(
  ctx: OwnerMutationContext,
  id: number,
  patch: Partial<typeof adminUsers.$inferInsert>,
): Readonly<AdminMetadata> {
  const current = requireCurrentUser(ctx, id);
  const next = {
    ...current,
    ...patch,
    ...(patch.passwordHash !== undefined ? { credentialDigest: sha256Hex(patch.passwordHash) } : {}),
  };
  ctx.draft.upsert('adminUsers', next);
  ctx.write(async (tx) => tx.update(adminUsers).set(patch).where(eq(adminUsers.id, id)));
  return ctx.draft.table('adminUsers').get(id)!;
}
/**
 * The one owner-path `admin_events` insert. Every owner mutation that audits
 * goes through here (directly, or via `adminAudit`), because the row alone is
 * not enough: `owner_admin_event_id` is what `/admin/ws/info`, Git Director and
 * retention read as the latest event, and a bare insert leaves it behind until
 * the next boot hydration. `owner-admin-event-head.test.ts` scans for bypasses.
 */
export async function insertOwnedAdminEvent(
  ctx: Pick<OwnerMutationContext, 'draft'>,
  tx: PersistenceTransaction,
  values: { type: string; hostId: number | null; payload: unknown; createdAt: string },
): Promise<number> {
  const result = await tx.insert(adminEvents).values(values);
  const id = Number(result[0]?.insertId);
  if (!Number.isSafeInteger(id) || id < 1) throw new Error('Admin audit insert returned no identity');
  // Derived metadata, reconstructed from the durable log at boot; no K/V write.
  ctx.draft.upsert('versions', { name: 'owner_admin_event_id', version: String(id), updatedAt: values.createdAt });
  return id;
}

/** Stage one audit row; returns a reader for its id, valid once the write has run. */
export function adminAudit(
  ctx: OwnerMutationContext,
  type: string,
  payload: Record<string, unknown> | null | (() => Record<string, unknown>),
  createdAt = new Date().toISOString(),
  hostId: number | null = null,
): () => number {
  let id = 0;
  ctx.write(async (tx) => {
    id = await insertOwnedAdminEvent(ctx, tx, {
      type,
      hostId,
      payload: typeof payload === 'function' ? payload() : payload,
      createdAt,
    });
  });
  return () => id;
}

export type PasskeyPrincipal = AdminMetadata & {
  readonly passkeyProof: { readonly id: number; readonly credentialIdHash: string };
};
