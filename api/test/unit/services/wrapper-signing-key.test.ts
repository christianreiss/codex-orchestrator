import { describe, expect, it } from 'vitest';
import { createHash, generateKeyPairSync, verify as cryptoVerify, type KeyObject } from 'node:crypto';
import { encrypt } from '../../../src/security/secret-box.js';
import { wrapperSigningKeys } from '../../../src/db/schema.js';
import type { Database } from '../../../src/db/client.js';
import {
  createWrapperSigningKeyService,
  readActiveSigners,
  toKeyObject,
  type WrapperSigner,
} from '../../../src/services/wrapper-signing-key.js';
import { createBareDbFake } from '../../helpers/db-fake.js';
import { memoryOwner } from '../../helpers/memory-owner.js';
import { testKeyring } from '../../helpers/test-keyring.js';

const keyring = testKeyring();
const pem = (key: KeyObject) => key.export({ format: 'pem', type: key.type === 'private' ? 'pkcs8' : 'spki' }) as string;

function keyRow(id: number, createdAt: string, patch: Record<string, unknown> = {}) {
  const pair = generateKeyPairSync('ed25519');
  const row = {
    id, algo: 'ed25519', publicKey: pem(pair.publicKey), privateKeyEnc: encrypt(pem(pair.privateKey), keyring),
    active: 1, createdAt, rotatedAt: null, ...patch,
  } as Record<string, unknown>;
  return { pair, row };
}

/** The API reads through the owner, the offline key tools straight from SQL. Both must agree. */
const READERS: Array<[string, (rows: Record<string, unknown>[]) => Promise<WrapperSigner[]>]> = [
  ['the API service', (rows) =>
    createWrapperSigningKeyService({ db: memoryOwner({ wrapperSigningKeys: rows }).db, keyring }).allActive()],
  ['the offline tools', (rows) =>
    readActiveSigners(createBareDbFake(new Map([[wrapperSigningKeys, structuredClone(rows)]])) as unknown as Database, keyring)],
];

describe.each(READERS)('active wrapper signers for %s', (_label, read) => {
  it('is empty without an active key', async () => {
    expect(await read([])).toEqual([]);
    expect(await read([keyRow(1, '2026-05-01T00:00:00Z', { active: 0 }).row])).toEqual([]);
  });

  it('signs with every active key, the oldest first', async () => {
    const older = keyRow(3, '2026-05-01T00:00:00Z'),
      newer = keyRow(9, '2026-07-01T00:00:00Z'),
      twin = keyRow(12, '2026-07-01T00:00:00Z');
    const signers = await read([twin.row, newer.row, older.row]);
    expect(signers.map((signer) => signer.kid)).toEqual(['3', '9', '12']);
    for (const [index, { pair }] of [older, newer, twin].entries()) {
      const signature = signers[index]!.sign('payload');
      expect(cryptoVerify(null, Buffer.from('payload'), pair.publicKey, signature)).toBe(true);
    }
  });

  it('reads a stored raw 32-byte seed', async () => {
    const { pair } = keyRow(1, '');
    const seed = Buffer.from((pair.privateKey.export({ format: 'jwk' }) as { d: string }).d, 'base64url').toString('base64');
    const [signer] = await read([keyRow(42, '2026-05-01T00:00:00Z', { privateKeyEnc: encrypt(seed, keyring) }).row]);
    expect(cryptoVerify(null, Buffer.from('payload'), pair.publicKey, signer!.sign('payload'))).toBe(true);
  });

  it('never uses a private key that is stored in clear text', async () => {
    const { pair } = keyRow(1, '');
    expect(await read([keyRow(5, '2026-05-01T00:00:00Z', { privateKeyEnc: pem(pair.privateKey) }).row])).toEqual([]);
  });

  it('fingerprints the raw 32-byte public key', async () => {
    const { pair, row } = keyRow(11, '2026-05-01T00:00:00Z');
    const raw = Buffer.from((pair.publicKey.export({ format: 'jwk' }) as { x: string }).x, 'base64url');
    const [signer] = await read([row]);
    expect(signer).toMatchObject({ publicKey: raw.toString('base64'), fingerprint: createHash('sha256').update(raw).digest('hex') });
  });

  it('skips an unreadable extra key but never promotes past an unreadable primary', async () => {
    const good = keyRow(3, '2026-05-01T00:00:00Z').row;
    const broken = (createdAt: string) => keyRow(9, createdAt, { privateKeyEnc: encrypt('not a key', keyring) }).row;
    expect((await read([good, broken('2026-07-01T00:00:00Z')])).map((signer) => signer.kid)).toEqual(['3']);
    expect(await read([good, broken('2026-04-01T00:00:00Z')])).toEqual([]);
  });
});

describe('wrapper signing key service', () => {
  it('reads the key material once and again only after the key rows change', async () => {
    const memory = memoryOwner({ wrapperSigningKeys: [keyRow(3, '2026-05-01T00:00:00Z').row] }),
      service = createWrapperSigningKeyService({ db: memory.db, keyring });
    const [first] = await service.allActive();
    expect((await service.allActive())[0]).toBe(first);
    expect(await service.available()).toBe(true);

    const added = keyRow(9, '2026-07-01T00:00:00Z').row;
    memory.fake.tables.get(wrapperSigningKeys)!.push(added);
    const draft = memory.state.begin();
    draft.upsert('wrapperSigningKeys', added as never);
    memory.state.publish(draft.seal({ ...memory.state.revision(), sequence: memory.state.revision().sequence + 1n }));
    expect((await service.allActive()).map((signer) => signer.kid)).toEqual(['3', '9']);
  });

  it('is empty and unavailable without a key', async () => {
    const service = createWrapperSigningKeyService({ db: memoryOwner().db, keyring });
    expect(await service.allActive()).toEqual([]);
    expect(await service.available()).toBe(false);
  });
});

describe('toKeyObject', () => {
  it('accepts PKCS#8 and rejects garbage', () => {
    expect(toKeyObject(pem(generateKeyPairSync('ed25519').privateKey))?.type).toBe('private');
    expect(toKeyObject('not a key')).toBeNull();
    expect(toKeyObject('-----BEGIN PRIVATE KEY-----\nNOT_BASE64\n-----END PRIVATE KEY-----')).toBeNull();
  });
});
