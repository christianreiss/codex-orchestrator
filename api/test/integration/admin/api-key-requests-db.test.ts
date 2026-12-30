/** Key requests on real MySQL: migrations 0243 and 0245 twice, one commit for key, secret and decision, and its rollback. */
import { randomUUID } from 'node:crypto';
import type { RowDataPacket } from 'mysql2/promise';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadMigrations } from '../../../src/db/migrator.js';
import { ApiKeyRequestsService } from '../../../src/services/api-key-requests.js';
import { OpenAiKeyService } from '../../../src/services/openai-keys.js';
import { SECRETS_ENABLED_FLAG, SecretsService } from '../../../src/services/secrets.js';
import { getTestDb } from '../../helpers/test-db.js';
import { sqlOwner, type SqlOwner } from '../../helpers/test-owner.js';
import { testKeyring } from '../../helpers/test-keyring.js';

const handle = await getTestDb();
describe.skipIf(!handle)('api key requests (MySQL)', () => {
  const tag = randomUUID().slice(0, 8);
  const slug = (name: string) => `${tag}.${name}`;
  let owner: SqlOwner;
  let hostId = 0;
  let adminId = 0;
  let service: ApiKeyRequestsService;
  const rows = async (sql: string, args: unknown[]) => (await handle!.pool.query<RowDataPacket[]>(sql, args))[0];
  const ask = (name: string) =>
    service.request({ api: 'openai', name: `${tag} ${name}`, purpose: 'Test.', secretSlug: slug(name), requestId: randomUUID() }, { host: { id: hostId }, agent: null });

  beforeAll(async () => {
    const migrations = (await loadMigrations()).filter((entry) => ['0243', '0245'].includes(entry.version));
    // User variables and PREPARE live in one session, so the statements share a connection.
    const connection = await handle!.pool.getConnection();
    for (let run = 0; run < 2; run++) for (const { statements } of migrations) for (const statement of statements) await connection.query(statement);
    connection.release();
    const now = new Date().toISOString();
    const insert = async (sql: string, args: unknown[]) => ((await handle!.pool.query(sql, args))[0] as unknown as { insertId: number }).insertId;
    hostId = await insert('INSERT INTO hosts (fqdn, api_key, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?)', [`${tag}.example.org`, `${tag}${'0'.repeat(56)}`, 'active', now, now]);
    adminId = await insert('INSERT INTO admin_users (name, username, email, password_hash, access_level, active, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 1, ?, ?)', ['Op', tag, `${tag}@example.test`, 'x', 'owner', now, now]);
    await handle!.pool.query('REPLACE INTO versions (name, version, updated_at) VALUES (?, ?, ?)', [SECRETS_ENABLED_FLAG, '1', now]);
    owner = await sqlOwner(handle!.db);
    service = new ApiKeyRequestsService({ db: owner.db, keyring: testKeyring(), publicBaseUrl: 'https://iris.test' });
  });
  afterAll(async () => {
    owner?.close();
    await handle!.pool.query('DELETE FROM openai_api_keys WHERE name LIKE ?', [`${tag}%`]);
    await handle!.pool.query('DELETE FROM secrets WHERE slug LIKE ?', [`${tag}%`]);
    await handle!.pool.query('DELETE FROM hosts WHERE id = ?', [hostId]);
    await handle!.pool.query('DELETE FROM admin_users WHERE id = ?', [adminId]);
    await handle!.pool.query('DELETE FROM versions WHERE name = ?', [SECRETS_ENABLED_FLAG]);
    await handle!.pool.end();
  });

  it('commits key, secret and decision together, and takes key and secret away together', async () => {
    const { row } = await ask('jarvis');
    const done = await service.approve(row.id, { id: adminId, via: 'console' });
    const [stored] = await rows('SELECT * FROM api_key_requests WHERE id = ?', [row.id]);
    expect(stored).toMatchObject({ status: 'approved', key_id: done.keyId, secret_id: done.secretId, decided_by: adminId });
    const { value } = await new SecretsService({ db: owner.db, keyring: testKeyring() }).revealById(done.secretId!);
    expect(JSON.stringify(stored)).not.toContain(value);
    const keys = new OpenAiKeyService({ db: owner.db });
    expect(await keys.findActiveByBearer(value)).toMatchObject({ id: done.keyId });
    await keys.delete(done.keyId!);
    expect((await rows('SELECT deleted_at FROM secrets WHERE id = ?', [done.secretId]))[0]!.deleted_at).not.toBeNull();
  });

  it('leaves no key behind when the secret cannot be written', async () => {
    const { row } = await ask('taken');
    const now = new Date().toISOString();
    // Written past the owner, so only the unique index notices.
    await handle!.pool.query('INSERT INTO secrets (slug, name, value_enc, created_at, updated_at) VALUES (?, ?, ?, ?, ?)', [slug('taken'), 'x', 'x', now, now]);
    await expect(service.approve(row.id, { id: adminId, via: 'console' })).rejects.toThrow();
    expect(await rows('SELECT id FROM openai_api_keys WHERE name = ?', [`${tag} taken`])).toHaveLength(0);
    expect((await rows('SELECT status FROM api_key_requests WHERE id = ?', [row.id]))[0]).toMatchObject({ status: 'pending' });
  });

  it('exchanges a key in its row and its secret, and leaves the old one working when that fails', async () => {
    const first = await service.approve((await ask('swap')).row.id, { id: adminId, via: 'console' });
    const secrets = new SecretsService({ db: owner.db, keyring: testKeyring() });
    const keys = new OpenAiKeyService({ db: owner.db });
    const old = (await secrets.revealById(first.secretId!)).value;
    const swap = async () => (await service.replace({ replaces: slug('swap'), reason: 'Leaked.', requestId: randomUUID() }, { host: { id: hostId }, agent: null })).row;
    const hashOf = async () => (await rows('SELECT key_hash FROM openai_api_keys WHERE id = ?', [first.keyId]))[0]!.key_hash as string;

    const blocked = await swap();
    const before = await hashOf();
    // The decision cannot be written, so key and secret stay as they were.
    await handle!.pool.query("ALTER TABLE api_key_requests ADD CONSTRAINT chk_swap_test CHECK (status <> 'approved' OR replaces_key_id IS NULL)");
    await expect(service.approve(blocked.id, { id: adminId, via: 'console' })).rejects.toThrow();
    await handle!.pool.query('ALTER TABLE api_key_requests DROP CHECK chk_swap_test');
    expect(await hashOf()).toBe(before);
    expect(await keys.findActiveByBearer(old)).toMatchObject({ id: first.keyId });

    const done = await service.approve(blocked.id, { id: adminId, via: 'console' });
    expect(done).toMatchObject({ keyId: first.keyId, secretId: first.secretId });
    expect((await rows('SELECT replaces_key_id, key_id FROM api_key_requests WHERE id = ?', [blocked.id]))[0]).toMatchObject({ replaces_key_id: first.keyId, key_id: first.keyId });
    const fresh = (await secrets.revealById(first.secretId!)).value;
    expect(await keys.findActiveByBearer(old)).toBeNull();
    expect(await keys.findActiveByBearer(fresh)).toMatchObject({ id: first.keyId });
    expect(await hashOf()).not.toBe(before);
  });

  it('goes with its host', async () => {
    const { row } = await ask('gone');
    await handle!.pool.query('DELETE FROM hosts WHERE id = ?', [hostId]);
    expect(await rows('SELECT id FROM api_key_requests WHERE id = ?', [row.id])).toHaveLength(0);
  });
});
