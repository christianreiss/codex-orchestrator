import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { drizzle } from 'drizzle-orm/mysql2';
import { inArray } from 'drizzle-orm';
import * as schema from '../../../src/db/schema.js';
import type { Database } from '../../../src/db/client.js';
import { getTestDb, testDatabaseName } from '../../helpers/test-db.js';
import { testKeyring } from '../../helpers/test-keyring.js';
import { runMigrations } from '../../../src/db/migrator.js';
import { ControlPlaneOwnership } from '../../../src/control-plane/owner.js';
import { hydrateOwnerState } from '../../../src/control-plane/state/hydrate.js';
import { deriveCanonicalBodyProof } from '../../../src/control-plane/state/canonical-metadata.js';
import { encrypt } from '../../../src/security/secret-box.js';
import { sha256Hex } from '../../../src/security/hash.js';

const handle = await getTestDb();

/** Counts the selects that read from one table, passing every query through unchanged. */
function counting(db: Pick<Database, 'select'>, table: object) {
  const reads = { count: 0 };
  const select = ((...args: unknown[]) => {
    const builder = (db.select as (...a: unknown[]) => { from(t: unknown): unknown })(...args);
    return new Proxy(builder, {
      get(target, property) {
        const value = Reflect.get(target, property) as unknown;
        if (property === 'from' && typeof value === 'function')
          return (from: unknown, ...rest: unknown[]) => {
            if (from === table) reads.count++;
            return (value as (...a: unknown[]) => unknown).call(target, from, ...rest);
          };
        return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value;
      },
    });
  }) as Database['select'];
  return { db: { select } as Pick<Database, 'select'>, reads };
}

describe.skipIf(!handle)('credential bodies at owner start', () => {
  afterAll(async () => {
    await handle?.pool.end();
  });

  it('reads each credential body once and derives the same proofs as from a full row', async () => {
    await runMigrations(handle!.pool, { appliedBy: 'owner-hydrate-credentials-test' });
    const db = handle!.db,
      keyring = testKeyring(),
      lastRefresh = '2026-12-01T00:00:00Z',
      body = (token: string) =>
        JSON.stringify({ last_refresh: lastRefresh, auths: { 'api.anthropic.com': { token: 'sk-ant-api03-' + token.repeat(64) } } });
    const valid = body('a'),
      plaintext = body('b'),
      wrongDigest = body('c');
    const rows = [
      { body: encrypt(valid, keyring), sha256: sha256Hex(valid) },
      { body: plaintext, sha256: sha256Hex(plaintext) },
      { body: encrypt(wrongDigest, keyring), sha256: sha256Hex('other') },
      { body: 'sbox:v1:not-decryptable', sha256: sha256Hex(valid) },
      { body: null, sha256: sha256Hex(valid) },
      { body: '', sha256: sha256Hex(valid) },
    ];
    // Enough rows to need several of the old 200-row batches.
    for (let i = 0; i < 450; i++) rows.push({ body: encrypt(body(String(i % 10)), keyring), sha256: sha256Hex(body(String(i % 10))) });
    const label = randomUUID();
    const ids: number[] = [];
    for (const [i, row] of rows.entries()) {
      const [result] = await db.insert(schema.authPayloads).values({
        ...row,
        engine: 'claude',
        lastRefresh,
        createdAt: lastRefresh,
        verificationState: i % 3 ? 'verified' : 'pending',
        verificationReason: label,
        sourceKind: 'legacy',
      });
      ids.push(Number(result.insertId));
    }

    const owner = new ControlPlaneOwnership(handle!.pool, testDatabaseName());
    try {
      await owner.acquire();
      let reads = { count: 0 };
      const { store } = await owner.hydrate((connection, epoch) => {
        const counted = counting(drizzle(connection, { schema, mode: 'default' }), schema.authPayloads);
        reads = counted.reads;
        return hydrateOwnerState(counted.db, { epoch, sequence: 0n }, { keyring });
      });
      expect(reads.count).toBe(1);

      const full = await db.select().from(schema.authPayloads).where(inArray(schema.authPayloads.id, ids));
      expect(full).toHaveLength(ids.length);
      const proofs = store.snapshot().table('authPayloads');
      for (const row of full) expect(proofs.get(row.id)?.canonicalBodyProof).toEqual(deriveCanonicalBodyProof(db, row, keyring));
      // The fixture covers both outcomes.
      expect(full.filter((row) => proofs.get(row.id)?.canonicalBodyProof).length).toBe(2 + 450);
      expect(full.filter((row) => !proofs.get(row.id)?.canonicalBodyProof).length).toBe(4);
    } finally {
      await owner.close();
      await db.delete(schema.authPayloads).where(inArray(schema.authPayloads.id, ids));
    }
  });
});
