import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import mysql from 'mysql2/promise';
import { drizzle } from 'drizzle-orm/mysql2';
import { describe, expect, it } from 'vitest';
import { createOwnedControlPlane } from '../../../src/control-plane/bootstrap.js';
import { acquireStorageOwnership } from '../../../src/control-plane/storage-owner.js';
import { ownerRuntimeFor } from '../../../src/control-plane/state/runtime.js';
import * as schema from '../../../src/db/schema.js';
import { createAuthTrafficVerifier } from '../../../src/services/auth-traffic-verification.js';
import { ClaudeUsageService } from '../../../src/services/claude-usage.js';
import { createPooledAuthStoreService } from '../../../src/services/pooled-auth-store.js';
import { ProviderAccountsService } from '../../../src/services/provider-accounts.js';
import type { RunnerClient } from '../../../src/services/runner-client.js';
import { createRunnerValidationService } from '../../../src/services/runner-validation.js';
import { readDbConfig } from '../../helpers/test-db.js';
import { sqlOwner } from '../../helpers/test-owner.js';
import { loadTestEnv, testKeyring } from '../../helpers/test-keyring.js';

const config = readDbConfig();
describe.skipIf(!config)('gateway account choice through the control-plane owner', () => {
  it(
    'serves past the head at its reserve with one owner lease per request, released after',
    { timeout: 120_000 },
    async () => {
      const pool = mysql.createPool({ ...config!, connectionLimit: 4 });
      const db = drizzle(pool, { schema, mode: 'default' });
      const env = { ...loadTestEnv(), DB_DATABASE: String(config!.database) };
      const keyring = testKeyring();
      const directory = await mkdtemp(join(tmpdir(), 'server-account-owner-'));
      const errors: unknown[] = [];
      let owner: Awaited<ReturnType<typeof createOwnedControlPlane>> | undefined;
      let storage: Awaited<ReturnType<typeof acquireStorageOwnership>> | undefined;
      // Disposable test DB only: the account tables start empty, like the provider-accounts suite.
      const cleanup = async () => {
        await db.delete(schema.providerAccountSessions);
        await db.delete(schema.authCanonicalHeads);
        await db.delete(schema.authEntries);
        await db.delete(schema.claudeUsageSnapshots);
        await db.delete(schema.authPayloads);
        await db.delete(schema.providerAccounts);
      };
      try {
        await cleanup();
        // Seeded through an owner of its own; the composed one starts on the stored rows.
        const seeding = await sqlOwner(db);
        const validation = createRunnerValidationService({ db, keyring });
        const runner: RunnerClient = {
          isConfigured: () => true,
          verify: async () => ({ ok: true, status: 'ok', reachable: true }),
          verifyClaude: async () => ({ ok: true, status: 'ok', reachable: true }),
        };
        const store = createPooledAuthStoreService({ db: seeding.db, keyring, runnerValidation: createRunnerValidationService({ db: seeding.db, keyring }), runner });
        const enroll = async (tag: string) =>
          (
            await store.storeCandidate({
              engine: 'claude',
              auth: { last_refresh: '2026-09-30T09:00:00Z', claudeAiOauth: { accessToken: `sk-ant-oat01-${tag}`, refreshToken: `refresh-${tag}` } },
              sourceHostId: null,
              requireLastRefresh: false,
              logAction: 'test.account',
              enrollAccount: true,
            })
          ).account_id!;
        const [head, spare] = [await enroll('owner-head'), await enroll('owner-spare')];
        const reset = new Date(Date.now() + 3600_000).toISOString();
        for (const [id, used] of [[head, 95], [spare, 34]] as const)
          await new ClaudeUsageService(seeding.db, id).store({ hostId: null, accountId: id, fiveHourUsedPercent: 10, fiveHourResetsAt: reset, sevenDayUsedPercent: used, sevenDayResetsAt: reset });
        await new ProviderAccountsService(seeding.db, keyring).update(head, { reserve_percent: 10 });
        seeding.close();

        storage = await acquireStorageOwnership(directory);
        owner = await createOwnedControlPlane({ pool, handle: db, env, keyring, error: (error) => errors.push(error) });
        expect(ownerRuntimeFor(db)).toBeDefined();
        const sessions = () => owner!.runtime.state.snapshot().table('providerAccountSessions').by('engine', 'claude');

        const traffic = createAuthTrafficVerifier({
          db,
          runnerValidation: validation,
          engine: 'claude',
          pool: { accounts: new ProviderAccountsService(db, keyring) },
        });
        const snapshot = (await traffic.getAuthSnapshot()) as { claudeAiOauth: { accessToken: string } };
        expect(snapshot.claudeAiOauth.accessToken).toBe('sk-ant-oat01-owner-spare');
        expect(sessions()).toEqual([expect.objectContaining({ hostId: 0, engine: 'claude', accountId: spare, ownershipMode: 'connection' })]);
        await traffic.releaseSnapshot(snapshot);
        expect(sessions()).toEqual([]);
        expect(await db.select().from(schema.providerAccountSessions)).toHaveLength(0);
        expect(errors).toEqual([]);
      } finally {
        await owner?.close();
        await storage?.close();
        await cleanup();
        await pool.end();
        await rm(directory, { recursive: true, force: true });
      }
    },
  );
});
