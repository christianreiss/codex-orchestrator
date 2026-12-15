/**
 * WebAuthn ceremonies of AdminPasskeyService against a software authenticator
 * and the in-memory control-plane owner. Every refused sign-in must look the
 * same to the caller (401 invalid_credentials) and leave the stored credential
 * untouched; every refused registration must store nothing.
 */
import { createHash, createSign, generateKeyPairSync, randomBytes, type KeyObject } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { isoCBOR } from '@simplewebauthn/server/helpers';
import type { AuthenticationResponseJSON, RegistrationResponseJSON } from '@simplewebauthn/server';
import { AdminPasskeyService } from '../../../src/services/admin-passkey.js';
import { ApiError } from '../../../src/http/errors.js';
import type { Env } from '../../../src/env.js';
import { memoryOwner, type MemoryOwner } from '../../helpers/memory-owner.js';
import { patchAdminUser } from '../../../src/control-plane/state/admin.js';
import { mutateOwnerState } from '../../../src/control-plane/state/runtime.js';

const RP_ID = 'console.example.test';
const ORIGIN = `https://${RP_ID}`;
const env = {
  ADMIN_WEBAUTHN_RP_ID: RP_ID,
  ADMIN_WEBAUTHN_ORIGIN: ORIGIN,
  ENCRYPTION_ACTIVE_KEY: 'fixture-derivation-secret',
} as Env;
const at = '2026-12-01T00:00:00.000Z';

const owners: MemoryOwner[] = [];
afterEach(() => {
  for (const owner of owners.splice(0)) owner.close();
  vi.useRealTimers();
});

function adminUser(id: number, active = 1) {
  return {
    id,
    name: `Admin ${id}`,
    username: `admin${id}`,
    email: `admin${id}@example.test`,
    passwordHash: 'stored-verifier',
    accessLevel: 'owner',
    active,
    lastLoginAt: null,
    createdAt: at,
    updatedAt: at,
  };
}

function harness(seed: Record<string, Record<string, unknown>[]> = {}) {
  const owner = memoryOwner({ adminUsers: [adminUser(1), adminUser(2)], ...seed });
  owners.push(owner);
  const service = new AdminPasskeyService(owner.db, env);
  const table = <K extends 'adminPasskeys' | 'adminWebauthnChallenges'>(name: K) =>
    owner.state.snapshot().table(name).all();
  return { owner, service, passkeys: () => table('adminPasskeys'), challenges: () => table('adminWebauthnChallenges') };
}

const b64url = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64url');
const sha256 = (bytes: Uint8Array | string) => createHash('sha256').update(bytes).digest();
const FLAG_UP = 0x01,
  FLAG_UV = 0x04,
  FLAG_AT = 0x40;

/** A P-256 platform authenticator that answers the ceremonies the way a browser would. */
class SoftAuthenticator {
  readonly credentialId = randomBytes(16);
  private readonly key: { privateKey: KeyObject; publicKey: KeyObject } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  counter = 0;

  get id(): string {
    return b64url(this.credentialId);
  }

  private cosePublicKey(): Uint8Array {
    const jwk = this.key.publicKey.export({ format: 'jwk' });
    const map = new Map<number, number | Uint8Array>([
      [1, 2], // kty: EC2
      [3, -7], // alg: ES256
      [-1, 1], // crv: P-256
      [-2, Buffer.from(jwk.x!, 'base64url')],
      [-3, Buffer.from(jwk.y!, 'base64url')],
    ]);
    return isoCBOR.encode(map);
  }

  private authData(rpId: string, flags: number, attested?: Uint8Array): Buffer {
    const counter = Buffer.alloc(4);
    counter.writeUInt32BE(this.counter);
    return Buffer.concat([sha256(rpId), Buffer.from([flags]), counter, ...(attested ? [attested] : [])]);
  }

  register(
    options: { challenge: string },
    over: { origin?: string; rpId?: string; flags?: number; transports?: string[]; type?: string } = {},
  ): RegistrationResponseJSON {
    const idLength = Buffer.alloc(2);
    idLength.writeUInt16BE(this.credentialId.length);
    const attested = Buffer.concat([Buffer.alloc(16), idLength, this.credentialId, this.cosePublicKey()]);
    const authData = this.authData(over.rpId ?? RP_ID, over.flags ?? FLAG_UP | FLAG_UV | FLAG_AT, attested);
    const attestationObject = isoCBOR.encode(
      new Map<string, unknown>([
        ['fmt', 'none'],
        ['attStmt', new Map()],
        ['authData', authData],
      ]) as Parameters<typeof isoCBOR.encode>[0],
    );
    const clientData = {
      type: over.type ?? 'webauthn.create',
      challenge: options.challenge,
      origin: over.origin ?? ORIGIN,
      crossOrigin: false,
    };
    return {
      id: this.id,
      rawId: this.id,
      type: 'public-key',
      clientExtensionResults: {},
      response: {
        clientDataJSON: b64url(Buffer.from(JSON.stringify(clientData))),
        attestationObject: b64url(attestationObject),
        transports: (over.transports ?? ['internal', 'hybrid']) as RegistrationResponseJSON['response']['transports'],
      },
    };
  }

  /** Signs an assertion; `counter` is what the authenticator reports, `signWith` forges with another key. */
  assert(
    options: { challenge: string },
    over: { origin?: string; rpId?: string; flags?: number; counter?: number; signWith?: SoftAuthenticator } = {},
  ): AuthenticationResponseJSON {
    this.counter = over.counter ?? this.counter + 1;
    const authData = this.authData(over.rpId ?? RP_ID, over.flags ?? FLAG_UP | FLAG_UV);
    const clientDataJSON = Buffer.from(
      JSON.stringify({ type: 'webauthn.get', challenge: options.challenge, origin: over.origin ?? ORIGIN, crossOrigin: false }),
    );
    const signer = createSign('SHA256');
    signer.update(Buffer.concat([authData, sha256(clientDataJSON)]));
    const signature = signer.sign((over.signWith ?? this).key.privateKey);
    return {
      id: this.id,
      rawId: this.id,
      type: 'public-key',
      clientExtensionResults: {},
      response: {
        clientDataJSON: b64url(clientDataJSON),
        authenticatorData: b64url(authData),
        signature: b64url(signature),
      },
    };
  }
}

const owner1 = { id: 1, username: 'admin1', name: 'Admin 1' };
const owner2 = { id: 2, username: 'admin2', name: 'Admin 2' };

async function refusal(promise: Promise<unknown>): Promise<ApiError> {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(ApiError);
  return error as ApiError;
}

/** Registers a fresh authenticator for `owner` through the real ceremony. */
async function enrol(service: AdminPasskeyService, owner = owner1, name = 'Laptop') {
  const authenticator = new SoftAuthenticator();
  const options = (await service.beginRegistration(owner)) as { challenge: string };
  const passkey = await service.completeRegistration(owner, { response: authenticator.register(options), name });
  return { authenticator, passkey };
}

describe('passkey registration', () => {
  it('stores the verified credential once and consumes its challenge', async () => {
    const h = harness();
    const authenticator = new SoftAuthenticator();
    const options = (await h.service.beginRegistration(owner1)) as {
      challenge: string;
      rp: { id: string };
      authenticatorSelection: { userVerification: string };
    };
    expect(options.rp.id).toBe(RP_ID);
    expect(options.authenticatorSelection.userVerification).toBe('required');
    expect(h.challenges()).toHaveLength(1);

    const passkey = await h.service.completeRegistration(owner1, {
      response: authenticator.register(options, { transports: ['internal', 'telepathy', 'hybrid'] }),
      name: '  Laptop  ',
    });
    expect(passkey).toMatchObject({ name: 'Laptop', transports: 'internal,hybrid', last_used_at: null });
    const [row] = h.passkeys();
    expect(row).toMatchObject({ userId: 1, credentialId: authenticator.id, signCount: 0, aaguid: null });
    expect(row!.publicKeyPem.startsWith('cose:')).toBe(true);
    expect(row!.credentialIdHash).toBe(createHash('sha256').update(authenticator.credentialId).digest('hex'));
    expect(h.challenges()).toEqual([]);
    expect(await h.service.listForUser(1)).toEqual([passkey]);
  });

  it('refuses a replayed attestation: the challenge is single use', async () => {
    const h = harness();
    const authenticator = new SoftAuthenticator();
    const options = (await h.service.beginRegistration(owner1)) as { challenge: string };
    const response = authenticator.register(options);
    await h.service.completeRegistration(owner1, { response });
    const error = await refusal(h.service.completeRegistration(owner1, { response }));
    expect([error.status, error.code]).toEqual([409, 'challenge_invalid']);
    expect(h.passkeys()).toHaveLength(1);
  });

  it('refuses an expired challenge and stores nothing', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-01T10:00:00Z'));
    const h = harness();
    const options = (await h.service.beginRegistration(owner1)) as { challenge: string };
    vi.setSystemTime(new Date('2026-12-01T10:05:01Z'));
    const error = await refusal(h.service.completeRegistration(owner1, { response: new SoftAuthenticator().register(options) }));
    expect([error.status, error.code]).toEqual([409, 'challenge_invalid']);
    expect(h.passkeys()).toEqual([]);
  });

  it('purges expired challenges when a new ceremony starts', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-01T10:00:00Z'));
    const h = harness();
    const stale = (await h.service.beginRegistration(owner1)) as { challenge: string };
    vi.setSystemTime(new Date('2026-12-01T10:06:00Z'));
    await h.service.beginRegistration(owner1);
    expect(h.challenges().map((row) => row.challenge)).not.toContain(stale.challenge);
    expect(h.challenges()).toHaveLength(1);
  });

  it("refuses another user's registration challenge and burns it", async () => {
    const h = harness();
    const options = (await h.service.beginRegistration(owner1)) as { challenge: string };
    const response = new SoftAuthenticator().register(options);
    const error = await refusal(h.service.completeRegistration(owner2, { response }));
    expect([error.status, error.code]).toEqual([409, 'challenge_user_mismatch']);
    // The rightful user cannot finish with it either: the challenge is gone.
    expect((await refusal(h.service.completeRegistration(owner1, { response }))).code).toBe('challenge_invalid');
    expect(h.passkeys()).toEqual([]);
  });

  it('refuses a sign-in challenge used for registration', async () => {
    const h = harness();
    await enrol(h.service);
    const login = (await h.service.beginAuthentication('admin1')) as { challenge: string };
    const error = await refusal(
      h.service.completeRegistration(owner1, { response: new SoftAuthenticator().register(login) }),
    );
    expect(error.code).toBe('challenge_invalid');
    expect(h.passkeys()).toHaveLength(1);
  });

  // simplewebauthn throws for each of these before `verified` can be false; the
  // service answers them as a failed verification, not a server error.
  it.each([
    ['another origin', { origin: 'https://attacker.example.test' }],
    ['another RP ID', { rpId: 'attacker.example.test' }],
    ['no user verification', { flags: FLAG_UP | FLAG_AT }],
    ['a sign-in client data type', { type: 'webauthn.get' }],
  ])('refuses an attestation with %s and stores nothing', async (_label, over) => {
    const h = harness();
    const options = (await h.service.beginRegistration(owner1)) as { challenge: string };
    const error = await refusal(
      h.service.completeRegistration(owner1, { response: new SoftAuthenticator().register(options, over) }),
    );
    expect([error.status, error.code]).toEqual([409, 'verification_failed']);
    expect(h.passkeys()).toEqual([]);
    expect(h.challenges()).toEqual([]);
  });

  it('refuses a credential that is already registered', async () => {
    const h = harness();
    const { authenticator } = await enrol(h.service);
    const options = (await h.service.beginRegistration(owner1)) as { challenge: string };
    const error = await refusal(h.service.completeRegistration(owner1, { response: authenticator.register(options) }));
    expect([error.status, error.code]).toEqual([409, 'credential_duplicate']);
    expect(h.passkeys()).toHaveLength(1);
  });

  it('caps a user at ten passkeys', async () => {
    const h = harness();
    for (let i = 0; i < 10; i++) await enrol(h.service, owner1, `Key ${i}`);
    const error = await refusal(h.service.beginRegistration(owner1));
    expect([error.status, error.message]).toEqual([422, 'Maximum number of passkeys reached']);
    expect(h.challenges()).toEqual([]);
    // The cap is per user.
    await enrol(h.service, owner2);
    expect(h.passkeys()).toHaveLength(11);
  });

  it('refuses an inactive user before issuing a challenge and after it', async () => {
    const h = harness({ adminUsers: [adminUser(1), adminUser(2, 0)] });
    expect((await refusal(h.service.beginRegistration(owner2))).code).toBe('user_inactive');
    expect(h.challenges()).toEqual([]);

    const options = (await h.service.beginRegistration(owner1)) as { challenge: string };
    await deactivate(h.owner, 1);
    const error = await refusal(h.service.completeRegistration(owner1, { response: new SoftAuthenticator().register(options) }));
    expect([error.status, error.code]).toEqual([403, 'user_inactive']);
    expect(h.passkeys()).toEqual([]);
  });

  it('rejects malformed attestation bodies before touching any challenge', async () => {
    const h = harness();
    await h.service.beginRegistration(owner1);
    const missing = await refusal(h.service.completeRegistration(owner1, {}));
    expect([missing.status, missing.message]).toEqual([422, 'Missing attestation response']);
    const garbage = { response: { response: { clientDataJSON: b64url(Buffer.from('not json')) } } } as unknown as {
      response: RegistrationResponseJSON;
    };
    expect((await refusal(h.service.completeRegistration(owner1, garbage))).message).toBe('Invalid clientDataJSON');
    const noChallenge = {
      response: { response: { clientDataJSON: b64url(Buffer.from(JSON.stringify({ type: 'webauthn.create' }))) } },
    } as unknown as { response: RegistrationResponseJSON };
    expect((await refusal(h.service.completeRegistration(owner1, noChallenge))).message).toBe(
      'Missing challenge in clientDataJSON',
    );
    expect(h.challenges()).toHaveLength(1);
  });
});

async function deactivate(owner: MemoryOwner, id: number) {
  await mutateOwnerState(owner.owner, {
    kind: 'fixture.deactivate',
    payload: { id },
    prepare(ctx) {
      patchAdminUser(ctx, id, { active: 0 });
      return null;
    },
  });
}

describe('passkey sign-in', () => {
  it('signs in with a valid assertion, advances the counter and proves the credential', async () => {
    const h = harness();
    const { authenticator } = await enrol(h.service);
    const options = (await h.service.beginAuthentication('Admin1 ')) as {
      challenge: string;
      allowCredentials: Array<{ id: string }>;
      userVerification: string;
    };
    expect(options.allowCredentials.map((c) => c.id)).toEqual([authenticator.id]);
    expect(options.userVerification).toBe('required');
    const principal = await h.service.completeAuthentication({ response: authenticator.assert(options, { counter: 5 }) });
    const [row] = h.passkeys();
    expect(principal).toMatchObject({ id: 1, username: 'admin1', passkeyProof: { id: row!.id, credentialIdHash: row!.credentialIdHash } });
    expect(row).toMatchObject({ signCount: 5, lastUsedAt: expect.any(String) });
    expect(h.challenges()).toEqual([]);
  });

  it('refuses a replayed assertion', async () => {
    const h = harness();
    const { authenticator } = await enrol(h.service);
    const options = (await h.service.beginAuthentication('admin1')) as { challenge: string };
    const response = authenticator.assert(options);
    await h.service.completeAuthentication({ response });
    const error = await refusal(h.service.completeAuthentication({ response }));
    expect([error.status, error.code]).toEqual([409, 'challenge_invalid']);
  });

  it('refuses a registration challenge used for sign-in', async () => {
    const h = harness();
    const { authenticator } = await enrol(h.service);
    const options = (await h.service.beginRegistration(owner1)) as { challenge: string };
    expect((await refusal(h.service.completeAuthentication({ response: authenticator.assert(options) }))).code).toBe(
      'challenge_invalid',
    );
  });

  /** Each case gets a fresh challenge for admin1; `answer` builds the assertion. */
  const refusedCases: Array<[string, (ctx: { own: SoftAuthenticator; other: SoftAuthenticator; challenge: { challenge: string } }) => AuthenticationResponseJSON]> = [
    ['an unknown credential', ({ challenge }) => new SoftAuthenticator().assert(challenge)],
    ["another user's credential", ({ other, challenge }) => other.assert(challenge)],
    ['a forged signature', ({ own, other, challenge }) => own.assert(challenge, { signWith: other })],
    ['another origin', ({ own, challenge }) => own.assert(challenge, { origin: 'https://attacker.example.test' })],
    ['another RP ID', ({ own, challenge }) => own.assert(challenge, { rpId: 'attacker.example.test' })],
    ['no user verification', ({ own, challenge }) => own.assert(challenge, { flags: FLAG_UP })],
    ['a counter that went backwards', ({ own, challenge }) => own.assert(challenge, { counter: 3 })],
    ['no rawId', ({ own, challenge }) => ({ ...own.assert(challenge), rawId: undefined }) as unknown as AuthenticationResponseJSON],
  ];

  it.each(refusedCases)('refuses %s with the one generic answer and keeps the stored counter', async (_label, answer) => {
    const h = harness();
    const { authenticator: own } = await enrol(h.service, owner1);
    const { authenticator: other } = await enrol(h.service, owner2);
    // Establish a stored counter of 7 for admin1's key.
    const first = (await h.service.beginAuthentication('admin1')) as { challenge: string };
    await h.service.completeAuthentication({ response: own.assert(first, { counter: 7 }) });
    const before = h.passkeys().map((row) => ({ id: row.id, signCount: row.signCount, lastUsedAt: row.lastUsedAt }));

    const challenge = (await h.service.beginAuthentication('admin1')) as { challenge: string };
    const error = await refusal(h.service.completeAuthentication({ response: answer({ own, other, challenge }) }));
    expect([error.status, error.code, error.message]).toEqual([401, 'invalid_credentials', 'Passkey sign-in failed']);
    expect(h.passkeys().map((row) => ({ id: row.id, signCount: row.signCount, lastUsedAt: row.lastUsedAt }))).toEqual(before);
    expect(h.challenges()).toEqual([]);
  });

  it('gives a name without a passkey a challenge that no real key can answer', async () => {
    const h = harness();
    const { authenticator } = await enrol(h.service, owner1);
    const options = (await h.service.beginAuthentication('nobody')) as {
      challenge: string;
      allowCredentials: Array<{ id: string }>;
    };
    // Invented ids look like a real one and are stable per name.
    expect(options.allowCredentials[0]!.id).not.toBe(authenticator.id);
    expect(options.allowCredentials[0]!.id).toHaveLength(authenticator.id.length);
    const again = (await h.service.beginAuthentication('nobody')) as { allowCredentials: Array<{ id: string }> };
    expect(again.allowCredentials).toEqual(options.allowCredentials);
    const error = await refusal(h.service.completeAuthentication({ response: authenticator.assert(options) }));
    expect([error.status, error.code]).toEqual([401, 'invalid_credentials']);
    expect(h.passkeys()[0]!.signCount).toBe(0);
  });

  it('refuses a user deactivated between options and assertion', async () => {
    const h = harness();
    const { authenticator } = await enrol(h.service, owner1);
    const options = (await h.service.beginAuthentication('admin1')) as { challenge: string };
    await deactivate(h.owner, 1);
    const error = await refusal(h.service.completeAuthentication({ response: authenticator.assert(options, { counter: 4 }) }));
    expect([error.status, error.code]).toEqual([401, 'invalid_credentials']);
    expect(h.passkeys()[0]).toMatchObject({ signCount: 0, lastUsedAt: null });
  });

  it('offers no options when only inactive users hold passkeys', async () => {
    const h = harness();
    await enrol(h.service, owner1);
    await deactivate(h.owner, 1);
    const error = await refusal(h.service.beginAuthentication('admin1'));
    expect([error.status, error.code]).toEqual([409, 'no_passkeys']);
    expect(h.challenges()).toEqual([]);
  });

  it('requires a name while several users are active, and none with a single user', async () => {
    const h = harness();
    await enrol(h.service, owner1);
    expect((await refusal(h.service.beginAuthentication('  '))).message).toBe('Username is required');
    const single = harness({ adminUsers: [adminUser(1)] });
    const { authenticator } = await enrol(single.service, owner1);
    const options = (await single.service.beginAuthentication('')) as { allowCredentials: Array<{ id: string }> };
    expect(options.allowCredentials.map((c) => c.id)).toEqual([authenticator.id]);
  });

  it('refuses a credential stored in the retired PEM encoding', async () => {
    const h = harness();
    const { authenticator } = await enrol(h.service, owner1);
    const row = h.passkeys()[0]!;
    await mutateOwnerState(h.owner.owner, {
      kind: 'fixture.legacy_pem',
      payload: {},
      prepare(ctx) {
        ctx.draft.upsert('adminPasskeys', { ...row, publicKeyPem: '-----BEGIN PUBLIC KEY-----\nAAAA\n-----END PUBLIC KEY-----' });
        return null;
      },
    });
    const options = (await h.service.beginAuthentication('admin1')) as { challenge: string };
    const error = await refusal(h.service.completeAuthentication({ response: authenticator.assert(options) }));
    expect([error.status, error.code]).toEqual([409, 'passkey_legacy_pem']);
  });

  it('rejects malformed assertion bodies', async () => {
    const h = harness();
    await enrol(h.service, owner1);
    await h.service.beginAuthentication('admin1');
    expect((await refusal(h.service.completeAuthentication({}))).message).toBe('Missing assertion response');
    const garbage = { response: { response: { clientDataJSON: b64url(Buffer.from('{"challenge":')) } } } as unknown as {
      response: AuthenticationResponseJSON;
    };
    expect((await refusal(h.service.completeAuthentication(garbage))).message).toBe('Invalid clientDataJSON');
    const noChallenge = {
      response: { response: { clientDataJSON: b64url(Buffer.from(JSON.stringify({ type: 'webauthn.get' }))) } },
    } as unknown as { response: AuthenticationResponseJSON };
    expect((await refusal(h.service.completeAuthentication(noChallenge))).message).toBe(
      'Missing challenge in clientDataJSON',
    );
    // Nothing was consumed: the pending sign-in challenge is still there.
    expect(h.challenges()).toHaveLength(1);
  });
});

describe('passkey rename and delete', () => {
  it("never lets a user rename or delete another user's passkey", async () => {
    const h = harness();
    const { passkey } = await enrol(h.service, owner1, 'Laptop');
    const renamed = await refusal(h.service.rename(passkey.id, 2, 'Mine now'));
    expect([renamed.status, renamed.code]).toEqual([403, 'passkey_forbidden']);
    const deleted = await refusal(h.service.deletePasskey(passkey.id, 2));
    expect([deleted.status, deleted.code]).toEqual([403, 'passkey_forbidden']);
    expect(h.passkeys()).toMatchObject([{ id: passkey.id, name: 'Laptop', userId: 1 }]);
  });

  it('reports an unknown passkey as not found', async () => {
    const h = harness();
    expect((await refusal(h.service.rename(99, 1, 'Name'))).code).toBe('passkey_not_found');
    expect((await refusal(h.service.deletePasskey(99, 1))).code).toBe('passkey_not_found');
  });

  it('renames with a trimmed name up to 255 characters and deletes the own passkey', async () => {
    const h = harness();
    const { passkey } = await enrol(h.service, owner1);
    expect((await refusal(h.service.rename(passkey.id, 1, 'x'.repeat(256)))).status).toBe(422);
    await h.service.rename(passkey.id, 1, '  Phone  ');
    expect(h.passkeys()[0]!.name).toBe('Phone');
    await h.service.deletePasskey(passkey.id, 1);
    expect(h.passkeys()).toEqual([]);
    expect(await h.service.listForUser(1)).toEqual([]);
  });
});
