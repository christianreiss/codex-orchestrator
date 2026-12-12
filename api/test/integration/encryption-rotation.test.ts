import { randomBytes } from 'node:crypto';
import type { RowDataPacket } from 'mysql2/promise';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Keyring } from '../../src/security/keyring.js';
import { decrypt, encrypt } from '../../src/security/secret-box.js';
import { credentialMetadata, inspectCredential } from '../../src/services/auth-generation.js';
import { rotateEncryptionKey } from '../../src/services/encryption-rotation.js';
import { createIsolatedTestDb, getTestDb, isolatedDbSetupTimeoutMs, isolatedDbTeardownTimeoutMs } from '../helpers/test-db.js';

const handle = await getTestDb();
const ring = () => Keyring.single(randomBytes(32).toString('base64'));
const now = '2026-12-12T00:00:00Z';

describe.skipIf(!handle)('encryption key rotation on MySQL', () => {
  let fixture: Awaited<ReturnType<typeof createIsolatedTestDb>>;
  const from = ring();
  const auth = { claudeAiOauth: { accessToken: 'sk-ant-oat01-access', refreshToken: 'sk-ant-ort01-refresh', expiresAt: 1800000000000 } };
  const identity = inspectCredential(auth, 'claude')!;
  const old = credentialMetadata(identity, from.active());
  const versionOf = async (name: string) =>
    (await fixture.pool.query<RowDataPacket[]>('SELECT version FROM versions WHERE name = ?', [name]))[0][0]!.version as string;

  beforeAll(async () => {
    fixture = await createIsolatedTestDb('recovery');
    await fixture.pool.query('INSERT INTO versions (name, version, updated_at) VALUES (?, ?, ?), (?, ?, ?)', [
      'rotation_blob', JSON.stringify({ secret: encrypt('in json', from), note: 'plain' }), now,
      'rotation_plain', 'untouched', now,
    ]);
    const row = 'INSERT INTO auth_payloads (engine, last_refresh, sha256, body, created_at, fingerprint_kid, access_fingerprint, refresh_fingerprint, pair_fingerprint) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)';
    for (const body of [encrypt(JSON.stringify(auth), from), null])
      await fixture.pool.query(row, ['claude', now, 'a'.repeat(64), body, now, old.fingerprintKid, old.accessFingerprint, old.refreshFingerprint, old.pairFingerprint]);
  }, isolatedDbSetupTimeoutMs);
  afterAll(() => fixture?.close(), isolatedDbTeardownTimeoutMs);

  async function rotate(to: Keyring, source = from, options = {}) {
    const connection = await fixture.pool.getConnection();
    try {
      return await rotateEncryptionKey(connection, source, to, options);
    } finally {
      connection.release();
    }
  }

  it('changes nothing in a dry run', async () => {
    const before = await versionOf('rotation_blob');
    const report = await rotate(ring(), from, { dryRun: true });
    expect(report).toMatchObject({ committed: false, rewrapped: 2, unreadable: {} });
    expect(await versionOf('rotation_blob')).toBe(before);
  });

  it('rolls everything back when one value is unreadable', async () => {
    await fixture.pool.query('INSERT INTO versions (name, version, updated_at) VALUES (?, ?, ?)', ['rotation_lost', encrypt('lost', ring()), now]);
    const before = await versionOf('rotation_blob');
    await expect(rotate(ring())).rejects.toThrow('versions.version');
    expect(await versionOf('rotation_blob')).toBe(before);
    await fixture.pool.query("DELETE FROM versions WHERE name = 'rotation_lost'");
  });

  it('leaves every value readable with the new key only, and moves the fingerprints', async () => {
    const to = ring();
    const report = await rotate(to);
    expect(report).toMatchObject({ committed: true, rewrapped: 2, fingerprints_recomputed: 1, fingerprints_cleared: 1 });
    const blob = JSON.parse(await versionOf('rotation_blob')) as { secret: string; note: string };
    expect(decrypt(blob.secret, to)).toBe('in json');
    expect(() => decrypt(blob.secret, from)).toThrow();
    expect(await versionOf('rotation_plain')).toBe('untouched');
    const [rows] = await fixture.pool.query<RowDataPacket[]>('SELECT body, pair_fingerprint AS pair, fingerprint_kid AS kid FROM auth_payloads ORDER BY id');
    expect(JSON.parse(decrypt(rows[0]!.body, to))).toEqual(auth);
    expect(rows[0]!.pair).toBe(credentialMetadata(identity, to.active()).pairFingerprint);
    expect(rows[0]!.pair).not.toBe(old.pairFingerprint);
    expect(rows[1]).toMatchObject({ pair: null, kid: null });
    await expect(rotate(to, to)).rejects.toThrow('already one of');
  });
});
