import { createHmac } from 'node:crypto';
import { canonicalConnectorOrigin } from '../util/connector-origin.js';
import { mutateOwnerState, ownerRuntimeFor } from '../control-plane/state/runtime.js';
import { adminAudit, requireCurrentUser, type PasskeyPrincipal } from '../control-plane/state/admin.js';
import type { Json } from '../control-plane/commands.js';
import { and, asc, count, eq, gt, sql } from 'drizzle-orm';
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from '@simplewebauthn/server';
import type {
  AuthenticationResponseJSON,
  AuthenticatorTransportFuture,
  RegistrationResponseJSON,
  WebAuthnCredential,
} from '@simplewebauthn/server';
import type { Database } from '../db/client.js';
import {
  adminPasskeys,
  adminUsers,
  adminWebauthnChallenges,
  type AdminPasskey,
  type AdminUser,
} from '../db/schema.js';
import type { Env } from '../env.js';
import { ConflictError, ForbiddenError, NotFoundError, UnauthorizedError, ValidationError } from '../http/errors.js';
import { sha256 } from '../security/hash.js';
import { isoOffsetSeconds, nowIso } from '../util/timestamp.js';
import type { AdminEventsService } from './admin-events.js';

/**
 * WebAuthn passkey lifecycle. Registration and authentication both stash a
 * challenge token in `admin_webauthn_challenges` (5-minute TTL) and consume
 * it atomically on completion. The credential's public key is persisted as
 * base64-encoded raw COSE bytes inside the legacy `public_key_pem` text
 * column with a `cose:` prefix to distinguish from any pre-existing PEM
 * payload — verification reads it back into a Uint8Array for the
 * simplewebauthn library.
 */

const CHALLENGE_TTL_SECONDS = 300;
const MAX_PASSKEYS_PER_USER = 10;
const PUBLIC_KEY_PREFIX = 'cose:';
const VALID_TRANSPORTS: ReadonlyArray<AuthenticatorTransportFuture> = [
  'usb',
  'nfc',
  'ble',
  'internal',
  'hybrid',
  'smart-card',
  'cable',
];

export interface SanitizedPasskey {
  id: number;
  name: string;
  transports: string | null;
  created_at: string | null;
  last_used_at: string | null;
}

export interface PasskeyOwner {
  id: number;
  username: string;
  name: string;
}

/** A Fastify request: `host` and `protocol` already follow the proxy rule. */
export interface WebAuthnRequestContext {
  host?: string;
  protocol?: string;
}

export class AdminPasskeyService {
  constructor(
    private readonly db: Database,
    private readonly env: Env,
    private readonly events: AdminEventsService,
  ) {}

  // ---------- helpers ----------

  rpId(req?: WebAuthnRequestContext): string {
    const id = this.env.ADMIN_WEBAUTHN_RP_ID;
    if (id) return id;
    const baseHost = this.publicBaseUrlHost();
    if (baseHost) return baseHost;
    const host = this.requestHost(req);
    if (host) return host;
    throw new ValidationError('Passkeys are not configured (ADMIN_WEBAUTHN_RP_ID unset)');
  }
  origin(req?: WebAuthnRequestContext): string {
    const o = this.env.ADMIN_WEBAUTHN_ORIGIN;
    if (o) return o;
    // The configured connector origin may share the existing parent RP ID.
    // Never infer an additional trusted origin from an arbitrary Host header.
    const connector = canonicalConnectorOrigin(this.env.CONNECTOR_PUBLIC_BASE_URL);
    if (connector && req) {
      const url = new URL(connector),
        host = this.requestHost(req),
        rpId = this.rpId(req);
      if (
        url.protocol === 'https:' &&
        url.pathname === '/' &&
        !url.search &&
        !url.hash &&
        host === url.hostname &&
        (host === rpId || host.endsWith('.' + rpId))
      )
        return url.origin;
    }
    const baseOrigin = this.publicBaseUrlOrigin();
    if (baseOrigin) return baseOrigin;
    const host = this.requestHost(req);
    if (host) return `${this.requestProtocol(req, host)}://${host}`;
    throw new ValidationError('Passkeys are not configured (ADMIN_WEBAUTHN_ORIGIN unset)');
  }
  rpName(): string {
    return this.env.ADMIN_WEBAUTHN_RP_NAME ?? 'Codex Orchestrator';
  }

  // ---------- list / rename / delete ----------

  async listForUser(userId: number): Promise<SanitizedPasskey[]> {
    const owner = ownerRuntimeFor(this.db);
    if (owner) { owner.assertOwner(); return [...owner.state.snapshot().table('adminPasskeys').by('userId', userId)].sort((a,b) => a.createdAt.localeCompare(b.createdAt)).map(row => this.sanitize(row)); }
    const rows = await this.db
      .select()
      .from(adminPasskeys)
      .where(eq(adminPasskeys.userId, userId))
      .orderBy(asc(adminPasskeys.createdAt));
    return rows.map((r) => this.sanitize(r));
  }

  async rename(id: number, userId: number, name: string): Promise<void> {
    const trimmed = name.trim();
    if (trimmed === '') throw new ValidationError('Name is required', { param: 'name' });
    if (trimmed.length > 255) {
      throw new ValidationError('Name must be 255 characters or fewer', { param: 'name' });
    }
    const passkey = await this.findById(id);
    if (!passkey) throw new NotFoundError('Passkey not found', 'passkey_not_found');
    if (passkey.userId !== userId) throw new ForbiddenError('Forbidden', 'passkey_forbidden');
    const owner = ownerRuntimeFor(this.db);
    if (owner) {
      await mutateOwnerState(owner, { kind: 'admin.passkey.rename', payload: { id, userId, name: trimmed }, prepare(ctx) {
        const current = ctx.draft.table('adminPasskeys').get(id);
        if (!current || current.userId !== userId) throw new ForbiddenError('Forbidden', 'passkey_forbidden');
        ctx.draft.upsert('adminPasskeys', { ...current, name: trimmed });
        ctx.write(async tx => tx.update(adminPasskeys).set({ name: trimmed }).where(eq(adminPasskeys.id, id)));
        adminAudit(ctx, 'passkey.renamed', { user_id: userId, passkey_id: id });
        return null;
      } });
      return;
    }
    await this.db.update(adminPasskeys).set({ name: trimmed }).where(eq(adminPasskeys.id, id));
  }

  async deletePasskey(id: number, userId: number): Promise<void> {
    const passkey = await this.findById(id);
    if (!passkey) throw new NotFoundError('Passkey not found', 'passkey_not_found');
    if (passkey.userId !== userId) throw new ForbiddenError('Forbidden', 'passkey_forbidden');
    const owner = ownerRuntimeFor(this.db);
    if (owner) {
      await mutateOwnerState(owner, { kind: 'admin.passkey.remove', payload: { id, userId }, prepare(ctx) {
        const current = ctx.draft.table('adminPasskeys').get(id);
        if (!current || current.userId !== userId) throw new ForbiddenError('Forbidden', 'passkey_forbidden');
        ctx.draft.remove('adminPasskeys', id);
        ctx.write(async tx => tx.delete(adminPasskeys).where(eq(adminPasskeys.id, id)));
        adminAudit(ctx, 'passkey.deleted', { user_id: userId, passkey_id: id });
        return null;
      } });
      return;
    }
    await this.db.delete(adminPasskeys).where(eq(adminPasskeys.id, id));
    await this.events.record({
      type: 'passkey.deleted',
      payload: { user_id: userId, passkey_id: id },
    });
  }

  // ---------- registration ----------

  async beginRegistration(owner: PasskeyOwner, req?: WebAuthnRequestContext): Promise<unknown> {
    const runtime = ownerRuntimeFor(this.db);
    if (runtime) runtime.assertOwner();
    const userCount = runtime ? [{ c: runtime.state.snapshot().table('adminPasskeys').by('userId', owner.id).length }] : await this.db
      .select({ c: count() })
      .from(adminPasskeys)
      .where(eq(adminPasskeys.userId, owner.id));
    if (Number(userCount[0]?.c ?? 0) >= MAX_PASSKEYS_PER_USER) {
      throw new ValidationError('Maximum number of passkeys reached');
    }
    await this.purgeExpiredChallenges();

    const existing = runtime ? runtime.state.snapshot().table('adminPasskeys').by('userId', owner.id) : await this.db
      .select()
      .from(adminPasskeys)
      .where(eq(adminPasskeys.userId, owner.id));

    const userIdBytes = new Uint8Array(8);
    new DataView(userIdBytes.buffer).setBigUint64(0, BigInt(owner.id), false);

    const options = await generateRegistrationOptions({
      rpName: this.rpName(),
      rpID: this.rpId(req),
      userID: userIdBytes,
      userName: owner.username,
      userDisplayName: owner.name || owner.username,
      attestationType: 'none',
      authenticatorSelection: {
        residentKey: 'discouraged',
        userVerification: 'required',
      },
      excludeCredentials: existing
        .filter((p) => p.credentialId)
        .map((p) => ({
          id: this.credentialIdToBase64Url(p.credentialId),
          transports: this.parseTransports(p.transports),
        })),
    });

    await this.storeChallenge(options.challenge, owner.id, 'registration');
    return options;
  }

  async completeRegistration(
    owner: PasskeyOwner,
    body: { response?: RegistrationResponseJSON; name?: string },
    req?: WebAuthnRequestContext,
  ): Promise<SanitizedPasskey> {
    const response = body.response;
    if (!response || typeof response !== 'object') {
      throw new ValidationError('Missing attestation response', { param: 'response' });
    }

    // Extract the challenge from clientDataJSON for lookup.
    let challenge: string;
    try {
      const decoded = Buffer.from(response.response.clientDataJSON, 'base64url').toString('utf8');
      const parsed = JSON.parse(decoded) as { challenge?: string; type?: string };
      challenge = parsed.challenge ?? '';
    } catch {
      throw new ValidationError('Invalid clientDataJSON');
    }
    if (!challenge) throw new ValidationError('Missing challenge in clientDataJSON');

    const row = await this.consumeChallenge(challenge);
    if (!row || row.type !== 'registration') {
      throw new ConflictError('Invalid or expired challenge', 'challenge_invalid');
    }
    if (row.userId !== owner.id) {
      throw new ConflictError('Challenge user mismatch', 'challenge_user_mismatch');
    }

    const verification = await verifyRegistrationResponse({
      response,
      expectedChallenge: challenge,
      expectedOrigin: this.origin(req),
      expectedRPID: this.rpId(req),
      requireUserVerification: true,
    });
    if (!verification.verified || !verification.registrationInfo) {
      throw new ConflictError('Registration verification failed', 'verification_failed');
    }

    const info = verification.registrationInfo;
    const credentialIdBytes = Buffer.from(info.credential.id, 'base64url');
    const credentialIdHash = sha256(credentialIdBytes);
    const publicKey = Buffer.from(info.credential.publicKey);
    const pubKeyEncoded = `${PUBLIC_KEY_PREFIX}${publicKey.toString('base64')}`;

    const runtime = ownerRuntimeFor(this.db);
    if (runtime) runtime.assertOwner();
    const dup = runtime ? runtime.state.snapshot().table('adminPasskeys').by('credentialIdHash', credentialIdHash) : await this.db
      .select()
      .from(adminPasskeys)
      .where(eq(adminPasskeys.credentialIdHash, credentialIdHash))
      .limit(1);
    if (dup[0]) throw new ConflictError('Credential already registered', 'credential_duplicate');

    let transportsStr: string | null = null;
    const transports = response.response.transports;
    if (Array.isArray(transports) && transports.length > 0) {
      const allowed = transports.filter((t): t is AuthenticatorTransportFuture =>
        VALID_TRANSPORTS.includes(t as AuthenticatorTransportFuture),
      );
      if (allowed.length > 0) transportsStr = allowed.join(',');
    }

    const name = (body.name ?? '').trim() || `Passkey ${new Date().toISOString().slice(0, 16).replace('T', ' ')}`;
    const aaguid = info.aaguid && info.aaguid !== '00000000-0000-0000-0000-000000000000' ? info.aaguid : null;

    if (runtime) {
      let inserted: SanitizedPasskey | undefined;
      const result = await mutateOwnerState(runtime, { kind: 'admin.passkey.register', payload: { userId: owner.id, credentialIdHash, name }, prepare: ctx => {
        const user = requireCurrentUser(ctx, owner.id);
        if (!user.active) throw new ForbiddenError('User inactive', 'user_inactive');
        const keys = ctx.draft.table('adminPasskeys');
        if (keys.by('credentialIdHash', credentialIdHash).length) throw new ConflictError('Credential already registered', 'credential_duplicate');
        if (keys.by('userId', owner.id).length >= MAX_PASSKEYS_PER_USER) throw new ValidationError('Maximum number of passkeys reached');
        const values = { userId: owner.id, credentialId: credentialIdBytes.toString('base64url'), credentialIdHash, publicKeyPem: pubKeyEncoded, coseAlg: this.guessCoseAlg(publicKey), signCount: info.credential.counter ?? 0, name, transports: transportsStr, aaguid, createdAt: nowIso(), lastUsedAt: null };
        ctx.write(async tx => {
          const record = await tx.insert(adminPasskeys).values(values); const id = Number(record[0]?.insertId);
          if (!Number.isSafeInteger(id) || id < 1) throw new Error('Passkey insert returned no identity');
          ctx.draft.upsert('adminPasskeys', { ...values, id }); inserted = this.sanitize({ ...values, id });
        });
        adminAudit(ctx, 'passkey.registered', { user_id: owner.id, credential_id_hash: credentialIdHash });
        return () => inserted as unknown as Json;
      } });
      return result as unknown as SanitizedPasskey;
    }
    const insertResult = await this.db.insert(adminPasskeys).values({
      userId: owner.id,
      credentialId: credentialIdBytes.toString('base64url'),
      credentialIdHash,
      publicKeyPem: pubKeyEncoded,
      coseAlg: this.guessCoseAlg(publicKey),
      signCount: info.credential.counter ?? 0,
      name,
      transports: transportsStr,
      aaguid,
      createdAt: nowIso(),
    });
    const newId = Number(insertResult[0]?.insertId ?? 0);
    const fresh = await this.findById(newId);
    if (!fresh) throw new NotFoundError('Passkey persisted but could not be reloaded');
    const sanitized = this.sanitize(fresh);
    await this.events.record({
      type: 'passkey.registered',
      payload: { user_id: owner.id, passkey_id: newId },
    });
    return sanitized;
  }

  // ---------- authentication ----------

  /**
   * Every name gets options while anybody has a passkey, so the answer does
   * not tell which accounts exist: a name without a passkey gets invented
   * credentials, and with a single active user every name means that user.
   */
  async beginAuthentication(username = '', req?: WebAuthnRequestContext): Promise<unknown> {
    const normalized = username.trim().toLowerCase();
    const { users, passkeys } = await this.activePasskeys();
    const user = users.length === 1 ? users[0]! : users.find((candidate) => candidate.username === normalized);
    if (!user && !normalized) throw new ValidationError('Username is required', { param: 'username' });
    if (passkeys.length === 0) {
      throw new ConflictError('No passkeys are registered', 'no_passkeys');
    }
    const own = passkeys.filter((passkey) => passkey.userId === user?.id);
    const credentials = own.length > 0 ? own : this.inventCredentials(normalized, passkeys);
    await this.purgeExpiredChallenges();

    const options = await generateAuthenticationOptions({
      rpID: this.rpId(req),
      userVerification: 'required',
      allowCredentials: credentials.map((c) => ({
        id: this.credentialIdToBase64Url(c.credentialId),
        transports: this.parseTransports(c.transports),
      })),
    });

    await this.storeChallenge(options.challenge, own.length > 0 ? user!.id : null, 'authentication');
    return options;
  }

  async completeAuthentication(body: {
    response?: AuthenticationResponseJSON;
  }, req?: WebAuthnRequestContext): Promise<AdminUser | PasskeyPrincipal> {
    const response = body.response;
    if (!response || typeof response !== 'object') {
      throw new ValidationError('Missing assertion response', { param: 'response' });
    }

    let challenge: string;
    try {
      const decoded = Buffer.from(response.response.clientDataJSON, 'base64url').toString('utf8');
      const parsed = JSON.parse(decoded) as { challenge?: string };
      challenge = parsed.challenge ?? '';
    } catch {
      throw new ValidationError('Invalid clientDataJSON');
    }
    if (!challenge) throw new ValidationError('Missing challenge in clientDataJSON');

    const row = await this.consumeChallenge(challenge);
    if (!row || row.type !== 'authentication') {
      throw new ConflictError('Invalid or expired challenge', 'challenge_invalid');
    }

    const rawIdBytes = Buffer.from(response.rawId, 'base64url');
    const credentialIdHash = sha256(rawIdBytes);
    void rawIdBytes;
    const runtime = ownerRuntimeFor(this.db);
    if (runtime) runtime.assertOwner();
    const credRows = runtime ? runtime.state.snapshot().table('adminPasskeys').by('credentialIdHash', credentialIdHash) : await this.db
      .select()
      .from(adminPasskeys)
      .where(eq(adminPasskeys.credentialIdHash, credentialIdHash))
      .limit(1);
    const credential = credRows[0];
    if (!credential) throw passkeyRefused('unknown credential');
    if (row.userId !== credential.userId) throw passkeyRefused('credential of another user');

    const publicKey = this.decodePublicKey(credential.publicKeyPem);

    const webauthnCredential: WebAuthnCredential = {
      id: this.credentialIdToBase64Url(credential.credentialId),
      publicKey,
      counter: Number(credential.signCount ?? 0),
      transports: this.parseTransports(credential.transports),
    };

    const verification = await verifyAuthenticationResponse({
      response,
      expectedChallenge: challenge,
      expectedOrigin: this.origin(req),
      expectedRPID: this.rpId(req),
      credential: webauthnCredential,
      requireUserVerification: true,
    }).catch((cause: unknown) => {
      throw passkeyRefused(cause);
    });
    if (!verification.verified) throw passkeyRefused('signature does not match');

    const newCounter = verification.authenticationInfo.newCounter;
    const lastUsed = nowIso();
    if (runtime) {
      const result = await mutateOwnerState(runtime, { kind: 'admin.passkey.authenticate', payload: { credentialIdHash, newCounter }, prepare(ctx) {
        const current = ctx.draft.table('adminPasskeys').get(credential.id);
        if (!current || current.credentialIdHash !== credentialIdHash || current.publicKeyPem !== credential.publicKeyPem || current.signCount !== credential.signCount) throw new ConflictError('Credential changed during verification', 'credential_changed');
        const user = requireCurrentUser(ctx, current.userId);
        if (!user.active) throw passkeyRefused('user is inactive or gone');
        const patch = { signCount: Math.max(current.signCount, newCounter), lastUsedAt: lastUsed };
        ctx.draft.upsert('adminPasskeys', { ...current, ...patch });
        ctx.write(async tx => tx.update(adminPasskeys).set(patch).where(eq(adminPasskeys.id, current.id)));
        return { ...user, passkeyProof: { id: current.id, credentialIdHash } } as unknown as Json;
      } });
      return result as unknown as PasskeyPrincipal;
    }
    if (newCounter > Number(credential.signCount ?? 0)) {
      await this.db
        .update(adminPasskeys)
        .set({ signCount: newCounter, lastUsedAt: lastUsed })
        .where(eq(adminPasskeys.id, credential.id));
    } else {
      await this.db
        .update(adminPasskeys)
        .set({ lastUsedAt: lastUsed })
        .where(eq(adminPasskeys.id, credential.id));
    }

    const userRows = await this.db
      .select()
      .from(adminUsers)
      .where(eq(adminUsers.id, credential.userId))
      .limit(1);
    const user = userRows[0];
    if (!user || user.active !== 1) {
      throw passkeyRefused('user is inactive or gone');
    }
    return user;
  }

  // ---------- internals ----------

  private sanitize(row: AdminPasskey): SanitizedPasskey {
    return {
      id: row.id,
      name: row.name ?? '',
      transports: row.transports ?? null,
      created_at: row.createdAt ?? null,
      last_used_at: row.lastUsedAt ?? null,
    };
  }

  private publicBaseUrlHost(): string | null {
    const parsed = this.publicBaseUrl();
    return parsed?.hostname ?? null;
  }

  private publicBaseUrlOrigin(): string | null {
    const parsed = this.publicBaseUrl();
    return parsed?.origin ?? null;
  }

  private publicBaseUrl(): URL | null {
    const value = this.env.PUBLIC_BASE_URL?.trim();
    if (!value) return null;
    try {
      const parsed = new URL(value);
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
      return parsed;
    } catch {
      return null;
    }
  }

  private requestHost(req?: WebAuthnRequestContext): string | null {
    const host = req?.host?.trim();
    if (!host) return null;
    try {
      const parsed = new URL(`http://${host}`);
      return parsed.hostname || null;
    } catch {
      return host.split(':')[0]?.trim() || null;
    }
  }

  private requestProtocol(req: WebAuthnRequestContext | undefined, host: string): 'http' | 'https' {
    if (req?.protocol === 'https' || req?.protocol === 'http') return req.protocol;
    return host === 'localhost' || host === '127.0.0.1' || host === '::1' ? 'http' : 'https';
  }

  private async findById(id: number): Promise<AdminPasskey | null> {
    const owner = ownerRuntimeFor(this.db);
    if (owner) { owner.assertOwner(); return owner.state.snapshot().table('adminPasskeys').get(id) ?? null; }
    const rows = await this.db
      .select()
      .from(adminPasskeys)
      .where(eq(adminPasskeys.id, id))
      .limit(1);
    return rows[0] ?? null;
  }

  private async activePasskeys(): Promise<{
    users: Array<Pick<AdminUser, 'id' | 'username'>>;
    passkeys: AdminPasskey[];
  }> {
    const owner = ownerRuntimeFor(this.db);
    if (owner) owner.assertOwner();
    const users = owner
      ? owner.state.snapshot().table('adminUsers').all().filter((user) => user.active === 1)
      : await this.db.select().from(adminUsers).where(eq(adminUsers.active, 1));
    const all = owner ? owner.state.snapshot().table('adminPasskeys').all() : await this.db.select().from(adminPasskeys);
    const active = new Set(users.map((user) => user.id));
    const passkeys = all.filter((passkey) => active.has(passkey.userId)).sort((a, b) => a.id - b.id);
    return { users: [...users], passkeys };
  }

  /**
   * Credentials for a name without a passkey: random to the caller, the same
   * on every request, and as many, as long and of the kind some real user has.
   */
  private inventCredentials(username: string, passkeys: AdminPasskey[]): Array<Pick<AdminPasskey, 'credentialId' | 'transports'>> {
    const secret =
      this.env.ENCRYPTION_ACTIVE_KEY ?? this.env.AUTH_ENCRYPTION_KEY ?? this.env.ENCRYPTION_KEYS ?? this.env.AUTH_ENCRYPTION_KEYS ?? '';
    const derive = (use: string | number) =>
      createHmac('sha256', secret).update(JSON.stringify(['passkey options', username, use])).digest();
    const rank = new Map(passkeys.map((passkey) => [passkey.userId, derive(`model ${passkey.userId}`).toString('hex')]));
    const model = [...rank].sort((a, b) => a[1].localeCompare(b[1]))[0]![0];
    return passkeys
      .filter((passkey) => passkey.userId === model)
      .map((passkey, index) => {
        const bytes = Buffer.from(this.credentialIdToBase64Url(passkey.credentialId), 'base64url').length;
        const blocks = Array.from({ length: Math.ceil(bytes / 32) }, (_, block) => derive(`${index} ${block}`));
        return {
          credentialId: Buffer.concat(blocks).subarray(0, bytes).toString('base64url'),
          transports: passkey.transports,
        };
      });
  }

  /**
   * `credential_id` is a varbinary column. We persist the bytes as base64url
   * text so downstream WebAuthn libraries can use them directly. If we ever
   * encounter raw bytes (e.g. from a manual import), Buffer.from copes either
   * way — base64url chars never produce non-printable bytes.
   */
  private credentialIdToBase64Url(stored: string | Buffer | Uint8Array): string {
    return credentialIdToBase64Url(stored);
  }

  private parseTransports(value: string | null | undefined): AuthenticatorTransportFuture[] | undefined {
    if (!value) return undefined;
    const parsed = value
      .split(',')
      .map((t) => t.trim())
      .filter((t): t is AuthenticatorTransportFuture =>
        VALID_TRANSPORTS.includes(t as AuthenticatorTransportFuture),
      );
    return parsed.length > 0 ? parsed : undefined;
  }

  private guessCoseAlg(publicKey: Buffer): number {
    // Best-effort guess from CBOR: the COSE_Key starts with a map; alg is at
    // key 3 (negative-int values such as -7 = ES256, -257 = RS256). We don't
    // need this for verification (simplewebauthn re-parses the key); store
    // -7 by default so an old `cose_alg` column reads cleanly.
    void publicKey;
    return -7;
  }

  private decodePublicKey(stored: string): Uint8Array<ArrayBuffer> {
    if (stored.startsWith(PUBLIC_KEY_PREFIX)) {
      return new Uint8Array(Buffer.from(stored.slice(PUBLIC_KEY_PREFIX.length), 'base64'));
    }
    // Legacy PEM stored by the PHP backend — not natively decodable by
    // simplewebauthn. Surface a clear error so the user can re-register.
    throw new ConflictError(
      'Legacy passkey encoding not supported; please re-register this credential',
      'passkey_legacy_pem',
    );
  }

  private async storeChallenge(
    challenge: string,
    userId: number | null,
    type: 'registration' | 'authentication',
  ): Promise<void> {
    // Truncate / coerce to the schema-mandated 64 char column. WebAuthn
    // challenges from simplewebauthn are base64url-encoded random bytes; the
    // default length fits.
    const stored = challenge.slice(0, 64);
    const owner = ownerRuntimeFor(this.db);
    if (owner) {
      await mutateOwnerState(owner, { kind: 'admin.passkey.challenge.issue', payload: { userId, type, challenge: stored }, prepare(ctx) {
        if (userId !== null && !requireCurrentUser(ctx, userId).active) throw new ForbiddenError('User inactive', 'user_inactive');
        const values = { challenge: stored, userId, type, expiresAt: isoOffsetSeconds(CHALLENGE_TTL_SECONDS), createdAt: nowIso() };
        ctx.write(async tx => {
          const inserted = await tx.insert(adminWebauthnChallenges).values(values); const id = Number(inserted[0]?.insertId);
          if (!Number.isSafeInteger(id) || id < 1) throw new Error('Challenge insert returned no identity');
          ctx.draft.upsert('adminWebauthnChallenges', { ...values, id });
        });
        return null;
      } });
      return;
    }
    await this.db.insert(adminWebauthnChallenges).values({
      challenge: stored,
      userId,
      type,
      expiresAt: isoOffsetSeconds(CHALLENGE_TTL_SECONDS),
      createdAt: nowIso(),
    });
  }

  private async consumeChallenge(
    challenge: string,
  ): Promise<{ type: string; userId: number | null } | null> {
    const stored = challenge.slice(0, 64);
    const owner = ownerRuntimeFor(this.db);
    if (owner) {
      const result = await mutateOwnerState(owner, { kind: 'admin.passkey.challenge.consume', payload: { challenge: stored }, prepare(ctx) {
        const row = ctx.draft.table('adminWebauthnChallenges').by('challenge', stored)[0];
        if (!row || row.expiresAt <= nowIso()) return null;
        ctx.draft.remove('adminWebauthnChallenges', row.id);
        ctx.write(async tx => tx.delete(adminWebauthnChallenges).where(eq(adminWebauthnChallenges.id, row.id)));
        return { type: row.type, userId: row.userId };
      } });
      return result as { type: string; userId: number | null } | null;
    }
    const now = nowIso();
    const rows = await this.db
      .select()
      .from(adminWebauthnChallenges)
      .where(
        and(eq(adminWebauthnChallenges.challenge, stored), gt(adminWebauthnChallenges.expiresAt, now)),
      )
      .limit(1);
    const row = rows[0];
    if (!row) return null;
    await this.db
      .delete(adminWebauthnChallenges)
      .where(eq(adminWebauthnChallenges.id, row.id));
    return { type: row.type, userId: row.userId };
  }

  private async purgeExpiredChallenges(): Promise<void> {
    const owner = ownerRuntimeFor(this.db);
    if (owner) {
      owner.assertOwner(); const now = nowIso();
      if (!owner.state.snapshot().table('adminWebauthnChallenges').all().some(row => row.expiresAt <= now)) return;
      await mutateOwnerState(owner, { kind: 'admin.passkey.challenges.purge', payload: { now }, prepare(ctx) {
        for (const row of ctx.draft.table('adminWebauthnChallenges').all()) if (row.expiresAt <= now) ctx.draft.remove('adminWebauthnChallenges', row.id);
        ctx.write(async tx => tx.delete(adminWebauthnChallenges).where(sql`${adminWebauthnChallenges.expiresAt} <= ${now}`));
        return null;
      } });
      return;
    }
    const now = nowIso();
    await this.db
      .delete(adminWebauthnChallenges)
      .where(sql`${adminWebauthnChallenges.expiresAt} <= ${now}`);
  }
}

/** One answer for every failed assertion; the cause is for the server log. */
function passkeyRefused(cause: unknown): UnauthorizedError {
  return Object.assign(new UnauthorizedError('Passkey sign-in failed', 'invalid_credentials'), { cause });
}

export function credentialIdToBase64Url(stored: string | Buffer | Uint8Array): string {
  // The column is VARBINARY, so Drizzle returns Buffer even for rows where we
  // stored base64url text. Coerce first; returning the Buffer itself makes
  // simplewebauthn call `.replace()` on a non-string while preparing options.
  if (typeof stored === 'string') {
    if (/^[A-Za-z0-9_-]+$/.test(stored)) return stored;
    return Buffer.from(stored, 'binary').toString('base64url');
  }
  const bytes = Buffer.from(stored);
  const asText = bytes.toString('utf8');
  if (/^[A-Za-z0-9_-]+$/.test(asText)) return asText;
  return bytes.toString('base64url');
}

export function createAdminPasskeyService(
  db: Database,
  env: Env,
  events: AdminEventsService,
): AdminPasskeyService {
  return new AdminPasskeyService(db, env, events);
}
