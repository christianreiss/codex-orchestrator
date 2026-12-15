import { acquireOfflineDatabase } from './offline-database.js';
import { and, eq, inArray, isNull } from 'drizzle-orm';
import { loadEnv } from '../env.js';
import { createDb } from '../db/client.js';
import {
  adminEvents,
  adminPasskeys,
  adminPasswordResets,
  adminSessions,
  adminUsers,
  companionDevices,
  companionPairings,
  connectorRecords,
} from '../db/schema.js';
import { hash as hashPassword } from '../security/password.js';
import { createAdminAuthService, ROLE_OWNER } from '../services/admin-auth.js';
import { nowIso } from '../util/timestamp.js';

/**
 * Owner password reset for an installation without a working mail path.
 *
 * Deliberately not an HTTP route: whoever runs this already controls the
 * server (Docker and the `.env`), which is the only proof of ownership left
 * when the sole owner is locked out. `bin/install.sh reset-owner-password`
 * stops the API, runs this in the API image and starts the API again; the
 * offline ownership lock refuses a running API, because the owner process
 * keeps the accounts in memory and would overwrite the change.
 *
 * Does what a consumed reset link does: new password, every session and open
 * reset link ended, every passkey removed (password sign-in is refused while
 * one exists, so a reset that kept them would not let a passkey-less owner in),
 * paired companion devices and connector grants ended, and one audit event.
 *
 * The password comes on stdin, never as an argument: argv is readable from the
 * process list by every account on the host.
 */

const USAGE = 'usage: node reset-owner-password.js [--user USERNAME] < password';

function parseArgs(argv: string[]): { username: string | null } {
  let username: string | null = null;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--user' && argv[i + 1]) {
      username = argv[++i]!.trim().toLowerCase();
    } else {
      throw new Error(USAGE);
    }
  }
  return { username };
}

async function readPassword(): Promise<string> {
  if (process.stdin.isTTY) throw new Error('pass the new password on stdin, not interactively');
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk as Buffer));
  // One trailing newline is the line terminator of `printf '%s\n'` or a file, not part of it.
  return Buffer.concat(chunks).toString('utf8').replace(/\r?\n$/, '');
}

async function main(): Promise<void> {
  const { username } = parseArgs(process.argv.slice(2));
  const password = await readPassword();

  const env = loadEnv();
  const { db: readDb, pool } = createDb(env);
  const auth = createAdminAuthService(readDb, env);
  let offline: Awaited<ReturnType<typeof acquireOfflineDatabase>> | undefined;
  try {
    auth.validatePasswordOrThrow(password);
    const passwordHash = await hashPassword(password);
    offline = await acquireOfflineDatabase(pool, env.DB_DATABASE);
    const db = offline.db;
    const report = await db.transaction(async (tx) => {
      const owners = await tx
        .select({ id: adminUsers.id, username: adminUsers.username })
        .from(adminUsers)
        .where(and(eq(adminUsers.accessLevel, ROLE_OWNER), eq(adminUsers.active, 1)))
        .for('update');
      if (owners.length === 0) {
        throw new Error('this installation has no active owner; create one with `bin/install.sh --only owner`');
      }
      let target = owners[0]!;
      if (username !== null) {
        const match = owners.find((owner) => owner.username.toLowerCase() === username);
        if (!match) throw new Error(`no active owner is named "${username}"; owners: ${owners.map((o) => o.username).join(', ')}`);
        target = match;
      } else if (owners.length > 1) {
        throw new Error(`several owners exist (${owners.map((o) => o.username).join(', ')}); name one with --user`);
      }

      const at = nowIso();
      await tx.update(adminUsers).set({ passwordHash, updatedAt: at }).where(eq(adminUsers.id, target.id));
      const passkeys = await tx.select({ id: adminPasskeys.id }).from(adminPasskeys).where(eq(adminPasskeys.userId, target.id));
      await tx.delete(adminPasskeys).where(eq(adminPasskeys.userId, target.id));
      const sessions = await tx.select({ id: adminSessions.id }).from(adminSessions).where(eq(adminSessions.userId, target.id));
      await tx.delete(adminSessions).where(eq(adminSessions.userId, target.id));
      await tx
        .update(adminPasswordResets)
        .set({ usedAt: at })
        .where(and(eq(adminPasswordResets.userId, target.id), isNull(adminPasswordResets.usedAt)));
      // Paired phones and connected apps were reached under the old password.
      await tx
        .update(companionDevices)
        .set({ revokedAt: at, fcmTokenEnc: null })
        .where(and(eq(companionDevices.userId, target.id), isNull(companionDevices.revokedAt)));
      await tx.delete(companionPairings).where(eq(companionPairings.userId, target.id));
      const grants = (await tx.select({ id: connectorRecords.id, body: connectorRecords.bodyJson }).from(connectorRecords).where(eq(connectorRecords.kind, 'grant')))
        .filter((row) => {
          try {
            return (JSON.parse(row.body) as { userId?: unknown }).userId === target.id;
          } catch {
            return false;
          }
        })
        .map((row) => row.id);
      if (grants.length > 0) await tx.delete(connectorRecords).where(inArray(connectorRecords.id, grants));
      await tx.insert(adminEvents).values({
        type: 'admin.auth.password.reset',
        hostId: null,
        payload: { user_id: target.id, via: 'installer', passkeys_removed: passkeys.length },
        createdAt: at,
      });
      return { username: target.username, passkeys_removed: passkeys.length, sessions_ended: sessions.length };
    });
    process.stdout.write(JSON.stringify({ ok: true, ...report }) + '\n');
  } finally {
    await offline?.close();
    await pool.end();
  }
}

main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
