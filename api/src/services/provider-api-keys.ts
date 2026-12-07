/**
 * Real provider API keys (OpenAI, Anthropic, xAI, Moonshot) for the gateway
 * surfaces' upstream source. Server-side only: never leased to hosts, never on
 * `/auth`, never reachable through the MCP secrets store.
 *
 * The key exists only as an `sbox:v1` envelope in owner-private core content
 * (`keyEnc`). `key_hash` dedupes per provider and is never returned; the admin
 * API shows `key_hint`. Nothing here puts the key, its envelope or its hash
 * into an error, a log line, an audit payload or an owner command payload.
 *
 * A key may carry a monthly API credit (`credit_cents`, `credit_reset_day`,
 * OpenAI and Anthropic only, the providers with a price table): the forward
 * meters its answers (`provider-credit/`), and keys with credit left are tried
 * first, soonest reset first (`gateway-upstream/failover.ts`).
 *
 * Writes run through owner commands (`mutateOwnerState`) with an admin audit
 * row each. Each provider's current key (sticky round robin, see
 * `gateway-upstream/failover.ts`) is the `versions` row
 * `provider_key_current_<provider>` holding a key id. Reads also have a
 * direct-SQL path for databases without a bound owner (fixture tests).
 */
import {
  mutateOwnerState,
  ownerRuntimeFor,
  requireOwnerRuntime,
  withOwnerBackgroundScope,
} from '../control-plane/state/runtime.js';
import { stageDelete, stageUpdate } from '../control-plane/state/rows.js';
import { adminAudit } from '../control-plane/state/admin.js';
import type { Json } from '../control-plane/commands.js';
import type { Database } from '../db/client.js';
import { inArray } from 'drizzle-orm';
import { providerApiKeys, versions, type ProviderApiKey } from '../db/schema.js';
import { ApiError, ConflictError, NotFoundError } from '../http/errors.js';
import type { Keyring } from '../security/keyring.js';
import { decryptOrNull, encrypt as encryptSecret } from '../security/secret-box.js';
import { sha256 } from '../security/hash.js';
import { nowIso } from '../util/timestamp.js';
import { wsPublisher } from '../ws/publisher.js';
import { InvalidBaseUrlError, parseBaseUrl, type UpstreamNetworkPolicy } from './gateway-upstream/base-url.js';
import { PROVIDERS, PROVIDER_IDS, isProviderId, type ProviderId } from './gateway-upstream/providers.js';
import { API_SURFACES, API_SURFACE_IDS, storedProviderKey } from './api-surfaces.js';
import { pendingProviderKeyTelemetry } from './gateway-upstream/telemetry.js';
import { isCreditProvider } from './provider-credit/pricing.js';
import { billingPeriod, isCycleDay } from './provider-credit/period.js';
import {
  CREDIT_MAX_CENTS,
  MICROS_PER_CENT,
  creditRank,
  creditView,
  type CreditRank,
  type CreditView,
} from './provider-credit/state.js';
import type { VerificationResult } from './gateway-upstream/verify.js';

export type ProviderKeyState = 'active' | 'paused';
export type ProviderKeyVerificationState = 'unverified' | 'valid' | 'invalid' | 'error';
export const PROVIDER_KEY_STATES: readonly ProviderKeyState[] = ['active', 'paused'];

/** Everything about a key except its value, envelope and hash. */
export type ProviderKeyMeta = Omit<ProviderApiKey, 'keyEnc' | 'keyHash'>;

/** A listed key: its metadata plus its credit as of now, pending spend included. */
export type ProviderKeyView = ProviderKeyMeta & { credit: CreditView | null };

/** A decrypted forward candidate. Lives only for the request that asked for it. */
export interface ProviderKeyCandidate {
  id: number;
  sortOrder: number;
  provider: ProviderId;
  baseUrl: string;
  key: string;
  keyHash: string;
  /** The key's monthly credit for the order; null without one. */
  credit: CreditRank | null;
}

const LABEL_MAX = 255;
const KEY_MIN = 16;
const KEY_MAX = 1024;
/** This orchestrator's own gateway keys (`openai-keys.ts` layout). */
const GATEWAY_KEY_SHAPE = /^sk-(?:cdx|ant|cgx|ckx)-[0-9a-f]{64}$/;

function invalid(message: string, param?: string, code = 'invalid_request'): ApiError {
  return new ApiError(message, { status: 400, code, type: 'invalid_request_error', param });
}

function meta<T extends { keyHash?: unknown; keyEnc?: unknown }>(row: T): ProviderKeyMeta {
  const { keyHash: _hash, keyEnc: _enc, ...rest } = row as T & Record<string, unknown>;
  return rest as unknown as ProviderKeyMeta;
}

function byOrder(a: ProviderKeyMeta, b: ProviderKeyMeta): number {
  return (
    PROVIDER_IDS.indexOf(a.provider as ProviderId) - PROVIDER_IDS.indexOf(b.provider as ProviderId) ||
    a.sortOrder - b.sortOrder ||
    a.id - b.id
  );
}

/** The `versions` row naming a provider's current key: where sticky round robin starts. */
export function currentKeySetting(provider: ProviderId): string {
  return `provider_key_current_${provider}`;
}

/** The admin's preferred key of a provider: tried first while its credit is not used up. */
export function preferredKeySetting(provider: ProviderId): string {
  return `provider_key_preferred_${provider}`;
}

function parseCurrentKeyId(raw: string | null | undefined): number | null {
  const text = raw?.trim() ?? '';
  const id = /^\d+$/.test(text) ? Number(text) : NaN;
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

/** A monthly credit in US cents, or null to clear it. */
function parseCreditCents(value: unknown): number | null {
  if (value === null) return null;
  if (!Number.isSafeInteger(value) || (value as number) < 1 || (value as number) > CREDIT_MAX_CENTS)
    throw invalid(`credit_cents must be a whole number of cents from 1 to ${CREDIT_MAX_CENTS}, or null`, 'credit_cents');
  return value as number;
}

function parseResetDay(value: unknown): number {
  if (!isCycleDay(value)) throw invalid('credit_reset_day must be a day of the month from 1 to 31', 'credit_reset_day');
  return value;
}

function nonNegativeCents(value: unknown, param: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0 || (value as number) > CREDIT_MAX_CENTS)
    throw invalid(`${param} must be a whole number of cents from 0 to ${CREDIT_MAX_CENTS}`, param);
  return value as number;
}

/** The credit columns of a fresh cycle (nothing spent, nothing flagged), or of no credit at all. */
function freshCredit(cents: number | null, day: number | null, now: Date) {
  return {
    creditCents: cents,
    creditResetDay: cents === null ? null : day,
    creditPeriodStart: cents === null || day === null ? null : billingPeriod(now, day).start,
    creditSpentMicros: 0,
    creditUnmetered: 0,
    creditUnpricedModel: null,
    creditExhaustedAt: null,
    creditAdjustedAt: now.toISOString(),
    creditMeteredFrom: cents === null ? null : now.toISOString(),
    creditRefusedSpentMicros: null,
    creditRenewedAt: null,
  };
}

/** Where a renewal of a refused credit was seen: the background probe or a forwarded answer. */
export type CreditRenewalSource = 'probe' | 'traffic';

/** `failover`: the forward moved on to a key that answered. `admin`: chosen on the Provider keys page. */
export type CurrentKeyReason = 'failover' | 'admin';

export function parseProvider(value: unknown): ProviderId {
  if (!isProviderId(value)) throw invalid(`provider must be one of ${PROVIDER_IDS.join(', ')}`, 'provider');
  return value;
}

function parseLabel(value: unknown): string {
  const label = typeof value === 'string' ? value.trim() : '';
  if (!label) throw invalid('label is required', 'label');
  if (label.length > LABEL_MAX) throw invalid(`label must be at most ${LABEL_MAX} characters`, 'label');
  return label;
}

/** Shape-only checks; the message never contains the submitted value. */
function parseKeyValue(value: unknown): string {
  const key = typeof value === 'string' ? value.trim() : '';
  if (!key) throw invalid('key is required', 'key');
  if (key.length < KEY_MIN || key.length > KEY_MAX) throw invalid(`key must be ${KEY_MIN}-${KEY_MAX} characters`, 'key');
  // eslint-disable-next-line no-control-regex
  if (/[\s\u0000-\u001f\u007f]/.test(key)) throw invalid('key must not contain whitespace or control characters', 'key');
  if (GATEWAY_KEY_SHAPE.test(key))
    throw invalid('This is a gateway key issued by this orchestrator, not a provider API key', 'key', 'gateway_key_not_allowed');
  return key;
}

/** `sk-proj-…a1b2`: the key's type prefix and its last four characters. */
export function keyHint(key: string): string {
  const head = key.slice(0, 12);
  const dash = head.lastIndexOf('-');
  return `${dash > 0 ? head.slice(0, dash + 1) : ''}…${key.slice(-4)}`;
}

export interface CreateProviderKeyInput {
  provider: unknown;
  label: unknown;
  key: unknown;
  base_url?: unknown;
  credit_cents?: unknown;
  credit_reset_day?: unknown;
  adminUserId?: number | null;
}

export interface UpdateProviderKeyInput {
  label?: unknown;
  key?: unknown;
  base_url?: unknown;
  /** Monthly credit in US cents; null removes it. */
  credit_cents?: unknown;
  credit_reset_day?: unknown;
}

/** Exactly one of them: what was spent this cycle, or what is left of the credit. */
export interface CreditSpentInput {
  spent_cents?: unknown;
  remaining_cents?: unknown;
}

export interface ProviderApiKeyServiceDeps {
  db: Database;
  keyring: Keyring;
  policy: UpstreamNetworkPolicy;
}

export class ProviderApiKeyService {
  constructor(private readonly deps: ProviderApiKeyServiceDeps) {}

  private parseBaseUrlField(value: unknown): string | null {
    if (value === undefined || value === null || (typeof value === 'string' && value.trim() === '')) return null;
    try {
      return parseBaseUrl(value, this.deps.policy);
    } catch (err) {
      if (err instanceof InvalidBaseUrlError) throw invalid(err.message, 'base_url', 'invalid_base_url');
      throw err;
    }
  }

  /** Every key, in provider order then failover order, with pending telemetry and spend folded in. */
  async list(now = new Date()): Promise<ProviderKeyView[]> {
    const owner = ownerRuntimeFor(this.deps.db);
    if (owner) {
      owner.assertOwner();
      return owner.state
        .snapshot()
        .table('providerApiKeys')
        .all()
        .map((row) => {
          const pending = pendingProviderKeyTelemetry(owner, row.id);
          const view = { ...meta(row), credit: creditView(row, pending?.spend, now) };
          if (!pending) return view;
          return {
            ...view,
            lastUsedAt: pending.usedAt && (!view.lastUsedAt || pending.usedAt > view.lastUsedAt) ? pending.usedAt : view.lastUsedAt,
            ...(pending.errorAt && (!view.lastErrorAt || pending.errorAt >= view.lastErrorAt)
              ? { lastErrorAt: pending.errorAt, lastErrorStatus: pending.errorStatus ?? null, lastErrorReason: pending.errorReason ?? null }
              : {}),
          };
        })
        .sort(byOrder);
    }
    const rows = await this.deps.db.select().from(providerApiKeys);
    return rows.map((row) => ({ ...meta(row), credit: creditView(row, null, now) })).sort(byOrder);
  }

  async get(id: number): Promise<ProviderKeyView | null> {
    return (await this.list()).find((row) => row.id === id) ?? null;
  }

  /** Keys the forward may use: `active` and not `invalid`, decrypted, with the effective base URL. */
  async candidates(provider: ProviderId, now = new Date()): Promise<ProviderKeyCandidate[]> {
    const rows = await this.secretRows((row) => row.provider === provider && row.state === 'active' && row.verificationState !== 'invalid');
    const owner = ownerRuntimeFor(this.deps.db);
    return rows
      .flatMap(({ row, key }) =>
        key === null
          ? []
          : [
              {
                id: row.id,
                sortOrder: row.sortOrder,
                provider,
                baseUrl: row.baseUrl ?? PROVIDERS[provider].defaultBaseUrl,
                key,
                keyHash: row.keyHash,
                credit: creditRank(creditView(row, owner ? pendingProviderKeyTelemetry(owner, row.id)?.spend : null, now)),
              },
            ],
      )
      .sort((a, b) => a.sortOrder - b.sortOrder || a.id - b.id);
  }

  /**
   * The stored current key id per provider, or null. It may name a key that is
   * no longer a candidate (deleted, paused, invalid); the forward then starts
   * at the top of the failover order.
   */
  async currentKeyIds(): Promise<Record<ProviderId, number | null>> {
    return this.keySettings(currentKeySetting);
  }

  /**
   * The admin's preferred key per provider, or null. Like the current key it
   * may name a key that is no longer a candidate; the order then ignores it.
   */
  async preferredKeyIds(): Promise<Record<ProviderId, number | null>> {
    return this.keySettings(preferredKeySetting);
  }

  async preferredKeyId(provider: ProviderId): Promise<number | null> {
    return (await this.preferredKeyIds())[provider];
  }

  private async keySettings(name: (provider: ProviderId) => string): Promise<Record<ProviderId, number | null>> {
    const owner = ownerRuntimeFor(this.deps.db);
    let read: (provider: ProviderId) => string | null | undefined;
    if (owner) {
      owner.assertOwner();
      const snapshot = owner.state.snapshot();
      read = (provider) => snapshot.setting(name(provider));
    } else {
      const rows = await this.deps.db
        .select({ name: versions.name, version: versions.version })
        .from(versions)
        .where(inArray(versions.name, PROVIDER_IDS.map(name)));
      read = (provider) => rows.find((row) => row.name === name(provider))?.version;
    }
    return Object.fromEntries(PROVIDER_IDS.map((provider) => [provider, parseCurrentKeyId(read(provider))])) as Record<
      ProviderId,
      number | null
    >;
  }

  async currentKeyId(provider: ProviderId): Promise<number | null> {
    return (await this.currentKeyIds())[provider];
  }

  /**
   * Make key `id` its provider's current key and audit the switch
   * (`provider_key.current`). An `admin` choice refuses a key that is not a
   * candidate (`409 provider_key_not_usable`). A `failover` switch runs in the
   * background scope as a system principal, silently skips a key that stopped
   * being a candidate, and applies only while the stored pointer still equals
   * `expected`, so a slow request that started before another switch cannot
   * move the pointer back.
   */
  async setCurrent(
    id: number,
    options: { reason: CurrentKeyReason; expected?: number | null },
  ): Promise<{ provider: ProviderId | null; changed: boolean }> {
    const owner = requireOwnerRuntime(this.deps.db);
    const failover = options.reason === 'failover';
    let provider: ProviderId | null = null;
    let changed = false;
    const run = () =>
      mutateOwnerState(owner, {
        kind: 'provider_key.current',
        ...(failover ? { principal: 'system:provider-key-failover' } : {}),
        payload: { id, reason: options.reason },
        prepare: (ctx) => {
          const current = ctx.snapshot.table('providerApiKeys').get(id);
          if (!current || !isProviderId(current.provider)) {
            if (failover) return null;
            throw new NotFoundError('Provider key not found', 'provider_key_not_found');
          }
          provider = current.provider;
          if (current.state !== 'active' || current.verificationState === 'invalid') {
            if (failover) return null;
            throw new ConflictError('Only an active key that is not invalid can be the current key', 'provider_key_not_usable');
          }
          // Keys with a monthly credit are used in reset order; the pointer only orders keys without one.
          if (current.creditCents !== null && current.creditCents !== undefined) {
            if (failover) return null;
            throw new ConflictError(
              'A key with a monthly credit is used in reset order (soonest reset first); the key in use applies to keys without a credit',
              'provider_key_credit_ordered',
            );
          }
          const name = currentKeySetting(provider);
          const previous = parseCurrentKeyId(ctx.snapshot.setting(name));
          if (previous === id) return null;
          if (options.expected !== undefined && previous !== options.expected) return null;
          const row = { name, version: String(id), updatedAt: nowIso() };
          ctx.draft.upsert('versions', row);
          ctx.write(async (tx) =>
            tx.insert(versions).values(row).onDuplicateKeyUpdate({ set: { version: row.version, updatedAt: row.updatedAt } }),
          );
          adminAudit(ctx, 'provider_key.current', { key_id: id, provider, previous_key_id: previous, reason: options.reason });
          changed = true;
          return null;
        },
      });
    await (failover ? withOwnerBackgroundScope(run) : run());
    if (changed && provider) this.changed(id, provider, 'current');
    return { provider, changed };
  }

  /**
   * Choose the provider's preferred key (`keyId`), or clear it (`null`). The
   * preferred key is tried first, ahead of the credit order and the key in
   * use, while its monthly credit is not used up; a used-up credit (estimate or
   * provider refusal) leaves the normal order in force until it renews, and
   * the choice stays. Only an active key of that provider that is not invalid
   * can be chosen (`409 provider_key_not_usable`). Audited as
   * `provider_key.preferred`.
   */
  async setPreferred(providerValue: unknown, keyIdValue: unknown): Promise<{ provider: ProviderId; preferred_key_id: number | null }> {
    const provider = parseProvider(providerValue);
    if (keyIdValue !== null && !(Number.isSafeInteger(keyIdValue) && (keyIdValue as number) > 0))
      throw invalid('key_id must be a key id or null', 'key_id');
    const keyId = keyIdValue as number | null;
    const owner = requireOwnerRuntime(this.deps.db);
    let changed = false;
    await mutateOwnerState(owner, {
      kind: 'provider_key.preferred',
      payload: { provider, key_id: keyId },
      prepare: (ctx) => {
        if (keyId !== null) {
          const key = ctx.snapshot.table('providerApiKeys').get(keyId);
          if (!key || key.provider !== provider) throw new NotFoundError('Provider key not found', 'provider_key_not_found');
          if (key.state !== 'active' || key.verificationState === 'invalid')
            throw new ConflictError('Only an active key that is not invalid can be the preferred key', 'provider_key_not_usable');
        }
        const name = preferredKeySetting(provider);
        const previous = parseCurrentKeyId(ctx.snapshot.setting(name));
        if (previous === keyId) return null;
        const row = { name, version: keyId === null ? 'none' : String(keyId), updatedAt: nowIso() };
        ctx.draft.upsert('versions', row);
        ctx.write(async (tx) =>
          tx.insert(versions).values(row).onDuplicateKeyUpdate({ set: { version: row.version, updatedAt: row.updatedAt } }),
        );
        adminAudit(ctx, 'provider_key.preferred', { provider, key_id: keyId, previous_key_id: previous });
        changed = true;
        return null;
      },
    });
    if (changed) this.changed(keyId, provider, 'preferred');
    return { provider, preferred_key_id: keyId };
  }

  /** One decrypted key for an admin verification, or null when it does not exist. */
  async secret(id: number): Promise<ProviderKeyCandidate | null> {
    const [found] = await this.secretRows((row) => row.id === id);
    if (!found || found.key === null || !isProviderId(found.row.provider)) return null;
    const provider = found.row.provider;
    return {
      id,
      sortOrder: found.row.sortOrder,
      provider,
      baseUrl: found.row.baseUrl ?? PROVIDERS[provider].defaultBaseUrl,
      key: found.key,
      keyHash: found.row.keyHash,
      credit: null,
    };
  }

  private async secretRows(
    match: (row: Omit<ProviderApiKey, 'keyEnc'>) => boolean,
  ): Promise<Array<{ row: Omit<ProviderApiKey, 'keyEnc'>; key: string | null }>> {
    const owner = ownerRuntimeFor(this.deps.db);
    if (owner) {
      owner.assertOwner();
      const state = owner.state.snapshot();
      return state
        .table('providerApiKeys')
        .all()
        .filter(match)
        .map((row) => {
          const envelope = state.content('providerApiKeys', row.id, 'keyEnc');
          return { row, key: typeof envelope === 'string' ? decryptOrNull(envelope, this.deps.keyring) : null };
        });
    }
    const rows = await this.deps.db.select().from(providerApiKeys);
    return rows.filter(match).map(({ keyEnc, ...row }) => ({ row, key: decryptOrNull(keyEnc, this.deps.keyring) }));
  }

  async create(input: CreateProviderKeyInput): Promise<ProviderKeyMeta> {
    const provider = parseProvider(input.provider);
    const label = parseLabel(input.label);
    const key = parseKeyValue(input.key);
    const baseUrl = this.parseBaseUrlField(input.base_url);
    const credit = this.parseCreditInput(provider, input.credit_cents, input.credit_reset_day, null, null);
    const keyHash = sha256(key);
    const keyEnc = encryptSecret(key, this.deps.keyring);
    const hint = keyHint(key);
    const owner = requireOwnerRuntime(this.deps.db);
    let saved: ProviderKeyMeta | undefined;
    await mutateOwnerState(owner, {
      kind: 'provider_key.create',
      payload: { provider, label, base_url: baseUrl },
      prepare: (ctx) => {
        // Our own gateway keys are refused as upstream keys, by shape (above) or by hash.
        if (ctx.snapshot.table('openaiApiKeys').by('keyHash', keyHash).length > 0)
          throw invalid('This is a gateway key issued by this orchestrator, not a provider API key', 'key', 'gateway_key_not_allowed');
        const table = ctx.snapshot.table('providerApiKeys');
        if (table.by('keyHash', keyHash).some((row) => row.provider === provider))
          throw new ConflictError('This key is already stored for this provider', 'provider_key_duplicate');
        const siblings = table.all().filter((row) => row.provider === provider);
        const sortOrder = siblings.reduce((max, row) => Math.max(max, row.sortOrder + 1), 0);
        const now = nowIso();
        const row = {
          provider,
          label,
          keyEnc,
          keyHash,
          keyHint: hint,
          baseUrl,
          sortOrder,
          state: 'active',
          verificationState: 'unverified',
          verificationCheckedAt: null,
          verificationReason: null,
          lastUsedAt: null,
          lastErrorAt: null,
          lastErrorStatus: null,
          lastErrorReason: null,
          ...freshCredit(credit?.cents ?? null, credit?.day ?? null, new Date(now)),
          creditAdjustedAt: null,
          createdByAdminUserId: input.adminUserId ?? null,
          createdAt: now,
          updatedAt: now,
        };
        ctx.write(async (tx) => {
          const [inserted] = await tx.insert(providerApiKeys).values(row);
          const next = { id: Number(inserted.insertId), ...row };
          ctx.draft.upsert('providerApiKeys', next);
          saved = meta(next);
        });
        adminAudit(ctx, 'provider_key.created', () => ({
          key_id: saved?.id ?? null,
          provider,
          label,
          ...(credit ? { credit_cents: credit.cents, credit_reset_day: credit.day } : {}),
        }));
        return () => saved as unknown as Json;
      },
    });
    this.changed(saved!.id, provider, 'created');
    return saved!;
  }

  async update(id: number, input: UpdateProviderKeyInput): Promise<ProviderKeyMeta> {
    const patch: Partial<ProviderApiKey> = {};
    const fields: string[] = [];
    if (input.label !== undefined) {
      patch.label = parseLabel(input.label);
      fields.push('label');
    }
    if (input.base_url !== undefined) {
      patch.baseUrl = this.parseBaseUrlField(input.base_url);
      fields.push('base_url');
    }
    let keyHash: string | undefined;
    if (input.key !== undefined) {
      const key = parseKeyValue(input.key);
      keyHash = sha256(key);
      patch.keyHash = keyHash;
      patch.keyEnc = encryptSecret(key, this.deps.keyring);
      patch.keyHint = keyHint(key);
      fields.push('key');
    }
    const creditChange = input.credit_cents !== undefined || input.credit_reset_day !== undefined;
    if (creditChange) fields.push('credit');
    if (!fields.length) throw invalid('Nothing to update: send label, base_url, key, credit_cents or credit_reset_day');
    const owner = requireOwnerRuntime(this.deps.db);
    let saved: ProviderKeyMeta | undefined;
    let provider: ProviderId | undefined;
    await mutateOwnerState(owner, {
      kind: 'provider_key.update',
      payload: { id, fields },
      prepare: (ctx) => {
        const current = ctx.snapshot.table('providerApiKeys').get(id);
        if (!current) throw new NotFoundError('Provider key not found', 'provider_key_not_found');
        provider = current.provider as ProviderId;
        if (keyHash !== undefined && keyHash !== current.keyHash) {
          if (ctx.snapshot.table('openaiApiKeys').by('keyHash', keyHash).length > 0)
            throw invalid('This is a gateway key issued by this orchestrator, not a provider API key', 'key', 'gateway_key_not_allowed');
          if (ctx.snapshot.table('providerApiKeys').by('keyHash', keyHash).some((row) => row.provider === current.provider && row.id !== id))
            throw new ConflictError('This key is already stored for this provider', 'provider_key_duplicate');
        }
        const credentialChanged =
          (keyHash !== undefined && keyHash !== current.keyHash) ||
          (patch.baseUrl !== undefined && patch.baseUrl !== current.baseUrl);
        const credit = creditChange ? this.creditPatch(current, input) : null;
        const next = stageUpdate(ctx, 'providerApiKeys', id, {
          ...patch,
          ...(credentialChanged ? { verificationState: 'unverified', verificationCheckedAt: null, verificationReason: null } : {}),
          ...(credit?.patch ?? {}),
          updatedAt: nowIso(),
        });
        saved = meta(next);
        adminAudit(ctx, 'provider_key.updated', {
          key_id: id,
          provider: current.provider,
          fields,
          ...(credit ? { credit_cents: next.creditCents ?? null, credit_reset_day: next.creditResetDay ?? null, previous_credit_cents: current.creditCents ?? null, previous_credit_reset_day: current.creditResetDay ?? null } : {}),
        });
        return saved as unknown as Json;
      },
    });
    this.changed(id, provider!, 'updated');
    return saved!;
  }

  /** A credit in a create: both fields or neither, on a provider with a price table. */
  private parseCreditInput(
    provider: ProviderId,
    centsValue: unknown,
    dayValue: unknown,
    currentCents: number | null,
    currentDay: number | null,
  ): { cents: number; day: number } | null {
    const cents = centsValue === undefined ? currentCents : parseCreditCents(centsValue);
    if (cents === null) {
      if (dayValue !== undefined && dayValue !== null && centsValue === undefined && currentCents === null)
        throw invalid('credit_reset_day needs a credit: send credit_cents too', 'credit_reset_day');
      return null;
    }
    if (!isCreditProvider(provider))
      throw invalid(
        `A monthly credit can be tracked for OpenAI and Anthropic keys only; there is no price table for ${PROVIDERS[provider].label}`,
        'credit_cents',
        'credit_not_supported',
      );
    const day = dayValue === undefined ? currentDay : parseResetDay(dayValue);
    if (day === null) throw invalid('credit_reset_day is required with a credit: the day of the month the credit renews', 'credit_reset_day');
    return { cents, day };
  }

  /**
   * The credit columns after an edit. A new credit starts a fresh cycle; a
   * new reset day moves the cycle and keeps what was spent in it; removing the
   * credit clears everything. A changed amount alone keeps the cycle and its
   * buffered spend. The first two count as a correction (`credit_adjusted_at`).
   */
  private creditPatch(current: ProviderApiKey | Omit<ProviderApiKey, 'keyEnc'>, input: UpdateProviderKeyInput): { patch: Partial<ProviderApiKey> } {
    const provider = current.provider as ProviderId;
    const next = this.parseCreditInput(provider, input.credit_cents, input.credit_reset_day, current.creditCents ?? null, current.creditResetDay ?? null);
    const now = new Date();
    if (!next) return { patch: current.creditCents === null ? {} : freshCredit(null, null, now) };
    if (current.creditCents === null || current.creditCents === undefined) return { patch: freshCredit(next.cents, next.day, now) };
    if (next.day === current.creditResetDay) return { patch: { creditCents: next.cents } };
    const before = creditView(current, null, now);
    return {
      patch: {
        creditCents: next.cents,
        creditResetDay: next.day,
        creditPeriodStart: billingPeriod(now, next.day).start,
        creditSpentMicros: before?.spentMicros ?? 0,
        creditUnmetered: before?.unmetered ?? 0,
        creditUnpricedModel: before?.unpricedModel ?? null,
        creditExhaustedAt: null,
        creditRefusedSpentMicros: null,
        creditAdjustedAt: now.toISOString(),
        creditMeteredFrom: now.toISOString(),
        // A typed reset day replaces the one a renewal taught: the boundary is no longer observed.
        creditRenewedAt: null,
      },
    };
  }

  /**
   * Correct this cycle's spend by hand (usage outside this server, a reading
   * from the provider console): `spent_cents` or `remaining_cents`. Replaces
   * the estimate, clears the unread/fallback-price flags and a provider
   * refusal, and drops spend still buffered from before. Audited as
   * `provider_key.credit_adjusted`.
   */
  async setCreditSpent(id: number, input: CreditSpentInput): Promise<ProviderKeyMeta> {
    const spentGiven = input.spent_cents !== undefined && input.spent_cents !== null;
    const remainingGiven = input.remaining_cents !== undefined && input.remaining_cents !== null;
    if (spentGiven === remainingGiven) throw invalid('Send exactly one of spent_cents and remaining_cents');
    const owner = requireOwnerRuntime(this.deps.db);
    let saved: ProviderKeyMeta | undefined;
    let provider: ProviderId | undefined;
    await mutateOwnerState(owner, {
      kind: 'provider_key.credit_adjust',
      payload: { id, ...(spentGiven ? { spent_cents: input.spent_cents as Json } : { remaining_cents: input.remaining_cents as Json }) },
      prepare: (ctx) => {
        const current = ctx.snapshot.table('providerApiKeys').get(id);
        if (!current) throw new NotFoundError('Provider key not found', 'provider_key_not_found');
        provider = current.provider as ProviderId;
        if (current.creditCents === null || current.creditCents === undefined)
          throw new ConflictError('This key has no monthly credit: set credit_cents and credit_reset_day first', 'provider_key_no_credit');
        const credit = current.creditCents;
        const cents = spentGiven
          ? nonNegativeCents(input.spent_cents, 'spent_cents')
          : credit - Math.min(credit, nonNegativeCents(input.remaining_cents, 'remaining_cents'));
        const now = new Date();
        const before = creditView(current, null, now);
        const period = billingPeriod(now, current.creditResetDay ?? 1);
        const next = stageUpdate(ctx, 'providerApiKeys', id, {
          creditPeriodStart: period.start,
          creditSpentMicros: cents * MICROS_PER_CENT,
          creditUnmetered: 0,
          creditUnpricedModel: null,
          creditExhaustedAt: null,
          creditRefusedSpentMicros: null,
          creditAdjustedAt: now.toISOString(),
          creditMeteredFrom: now.toISOString(),
          updatedAt: now.toISOString(),
        });
        saved = meta(next);
        adminAudit(ctx, 'provider_key.credit_adjusted', {
          key_id: id,
          provider: current.provider,
          period_start: period.start,
          previous_spent_micros: before?.spentMicros ?? 0,
          spent_micros: cents * MICROS_PER_CENT,
        });
        return saved as unknown as Json;
      },
    });
    this.changed(id, provider!, 'credit');
    return saved!;
  }

  /**
   * A credit the provider refused this cycle works again: a probe or a
   * forwarded answer succeeded on the key after the refusal. The renewal starts
   * a new cycle on the UTC day it was seen and that day becomes the key's
   * reset day (credits renew on the plan's own date, not on the 1st). The new
   * cycle counts as metered from its start, because the key was empty until
   * then; spend still buffered from before is dropped (`credit_adjusted_at`
   * moves). Runs in the background scope as a system principal, does nothing
   * when the key has no refusal any more, and is audited as
   * `provider_key.credit_renewed`.
   */
  async recordCreditRenewal(id: number, options: { at?: Date; source: CreditRenewalSource }): Promise<boolean> {
    const owner = requireOwnerRuntime(this.deps.db);
    const at = options.at ?? new Date();
    let provider: ProviderId | null = null;
    let renewed = false;
    await withOwnerBackgroundScope(() =>
      mutateOwnerState(owner, {
        kind: 'provider_key.credit_renew',
        principal: 'system:provider-key-credit',
        payload: { id, source: options.source, at: at.toISOString() },
        prepare: (ctx) => {
          const current = ctx.snapshot.table('providerApiKeys').get(id);
          if (!current || !isProviderId(current.provider)) return null;
          const before = creditView(current, pendingProviderKeyTelemetry(owner, id)?.spend, at);
          if (!before?.exhaustedAt) return null;
          provider = current.provider;
          const day = at.getUTCDate();
          const period = billingPeriod(at, day);
          const now = nowIso();
          stageUpdate(ctx, 'providerApiKeys', id, {
            creditResetDay: day,
            creditPeriodStart: period.start,
            creditSpentMicros: 0,
            creditUnmetered: 0,
            creditUnpricedModel: null,
            creditExhaustedAt: null,
            creditRefusedSpentMicros: null,
            creditAdjustedAt: now,
            creditMeteredFrom: period.start,
            creditRenewedAt: at.toISOString(),
            updatedAt: now,
          });
          adminAudit(ctx, 'provider_key.credit_renewed', {
            key_id: id,
            provider: current.provider,
            source: options.source,
            renewed_at: at.toISOString(),
            refused_at: before.exhaustedAt,
            previous_period_start: before.periodStart,
            previous_reset_day: before.resetDay,
            previous_spent_micros: before.spentMicros,
            estimated_spent_micros_at_refusal: before.refusedSpentMicros,
            reset_day: day,
            period_start: period.start,
          });
          renewed = true;
          return null;
        },
      }),
    );
    if (renewed && provider) this.changed(id, provider, 'credit');
    return renewed;
  }

  async setState(id: number, value: unknown): Promise<ProviderKeyMeta> {
    if (value !== 'active' && value !== 'paused') throw invalid('state must be active or paused', 'state');
    const owner = requireOwnerRuntime(this.deps.db);
    let saved: ProviderKeyMeta | undefined;
    let provider: ProviderId | undefined;
    await mutateOwnerState(owner, {
      kind: 'provider_key.state',
      payload: { id, state: value },
      prepare: (ctx) => {
        const current = ctx.snapshot.table('providerApiKeys').get(id);
        if (!current) throw new NotFoundError('Provider key not found', 'provider_key_not_found');
        provider = current.provider as ProviderId;
        saved = meta(current.state === value ? current : stageUpdate(ctx, 'providerApiKeys', id, { state: value, updatedAt: nowIso() }));
        if (current.state !== value) adminAudit(ctx, 'provider_key.state', { key_id: id, provider: current.provider, state: value });
        return saved as unknown as Json;
      },
    });
    this.changed(id, provider!, 'state');
    return saved!;
  }

  /** Set the failover order of one provider's keys; `ids` must be exactly that provider's keys. */
  async reorder(providerValue: unknown, idsValue: unknown): Promise<ProviderKeyMeta[]> {
    const provider = parseProvider(providerValue);
    if (!Array.isArray(idsValue) || !idsValue.every((id) => Number.isSafeInteger(id) && id > 0))
      throw invalid('ids must be an array of key ids', 'ids');
    const ids = idsValue as number[];
    if (new Set(ids).size !== ids.length) throw invalid('ids must not repeat', 'ids');
    const owner = requireOwnerRuntime(this.deps.db);
    await mutateOwnerState(owner, {
      kind: 'provider_key.reorder',
      payload: { provider, ids },
      prepare: (ctx) => {
        const current = ctx.snapshot
          .table('providerApiKeys')
          .all()
          .filter((row) => row.provider === provider);
        const known = new Set(current.map((row) => row.id));
        if (current.length !== ids.length || !ids.every((id) => known.has(id)))
          throw new ConflictError('ids must list every key of this provider exactly once', 'provider_key_order_mismatch');
        const now = nowIso();
        ids.forEach((id, index) => {
          const row = current.find((candidate) => candidate.id === id)!;
          if (row.sortOrder !== index) stageUpdate(ctx, 'providerApiKeys', id, { sortOrder: index, updatedAt: now });
        });
        adminAudit(ctx, 'provider_key.reordered', { provider, ids });
        return null;
      },
    });
    this.changed(null, provider, 'reordered');
    return (await this.list()).filter((row) => row.provider === provider);
  }

  async delete(id: number): Promise<boolean> {
    const owner = requireOwnerRuntime(this.deps.db);
    let provider: ProviderId | undefined;
    const deleted = (await mutateOwnerState(owner, {
      kind: 'provider_key.delete',
      payload: { id },
      prepare: (ctx) => {
        const current = ctx.snapshot.table('providerApiKeys').get(id);
        if (!current) return false;
        provider = current.provider as ProviderId;
        stageDelete(ctx, 'providerApiKeys', id);
        // Pins on this key go with it: the API default and every gateway key fall back to the normal order.
        const now = nowIso();
        const clearedSurfaces: string[] = [];
        for (const surface of API_SURFACE_IDS) {
          const def = API_SURFACES[surface];
          if (def.provider !== current.provider || storedProviderKey(ctx.snapshot.setting(def.providerKeyFlag)) !== id) continue;
          const row = { name: def.providerKeyFlag, version: 'none', updatedAt: now };
          ctx.draft.upsert('versions', row);
          ctx.write(async (tx) =>
            tx.insert(versions).values(row).onDuplicateKeyUpdate({ set: { version: row.version, updatedAt: row.updatedAt } }),
          );
          clearedSurfaces.push(surface);
        }
        // A preferred key goes with it too: the provider returns to the normal order.
        const preferredName = preferredKeySetting(current.provider as ProviderId);
        const clearedPreferred = parseCurrentKeyId(ctx.snapshot.setting(preferredName)) === id;
        if (clearedPreferred) {
          const row = { name: preferredName, version: 'none', updatedAt: now };
          ctx.draft.upsert('versions', row);
          ctx.write(async (tx) =>
            tx.insert(versions).values(row).onDuplicateKeyUpdate({ set: { version: row.version, updatedAt: row.updatedAt } }),
          );
        }
        const clearedKeys: number[] = [];
        for (const key of ctx.snapshot.table('openaiApiKeys').all()) {
          if ((key.providerKeyId ?? null) !== id) continue;
          stageUpdate(ctx, 'openaiApiKeys', key.id, { providerKeyId: null, updatedAt: now });
          clearedKeys.push(key.id);
        }
        adminAudit(ctx, 'provider_key.deleted', {
          key_id: id, provider: current.provider, label: current.label,
          cleared_surface_pins: clearedSurfaces, cleared_gateway_key_pins: clearedKeys, cleared_preferred: clearedPreferred,
        });
        return true;
      },
    })) as boolean;
    if (deleted) this.changed(id, provider!, 'deleted');
    return deleted;
  }

  /**
   * Store a verification outcome, but only if the key and base URL it checked
   * are still the stored ones (a rotation in between makes it stale).
   * `background` marks the request-path re-check after a 401: it runs under
   * the background scope, only ever flips a key to `invalid`, and audits that
   * as `provider_key.invalidated`.
   */
  async recordVerification(
    checked: Pick<ProviderKeyCandidate, 'id' | 'keyHash' | 'baseUrl'>,
    result: VerificationResult,
    options: { background?: boolean } = {},
  ): Promise<ProviderKeyMeta | null> {
    const owner = requireOwnerRuntime(this.deps.db);
    const background = options.background === true;
    if (background && result.state !== 'invalid') return null;
    let saved: ProviderKeyMeta | null = null;
    let provider: ProviderId | undefined;
    const run = () =>
      mutateOwnerState(owner, {
        kind: background ? 'provider_key.invalidate' : 'provider_key.verify',
        ...(background ? { principal: 'system:provider-key-verify' } : {}),
        payload: { id: checked.id, state: result.state, reason: result.reason, status: result.status },
        prepare: (ctx) => {
          const current = ctx.snapshot.table('providerApiKeys').get(checked.id);
          if (!current || current.keyHash !== checked.keyHash) return null;
          if ((current.baseUrl ?? PROVIDERS[current.provider as ProviderId]?.defaultBaseUrl) !== checked.baseUrl) return null;
          provider = current.provider as ProviderId;
          if (background && current.verificationState === 'invalid') return null;
          const next = stageUpdate(ctx, 'providerApiKeys', checked.id, {
            verificationState: result.state,
            verificationCheckedAt: nowIso(),
            verificationReason: result.reason,
            updatedAt: nowIso(),
          });
          saved = meta(next);
          adminAudit(ctx, background ? 'provider_key.invalidated' : 'provider_key.verified', {
            key_id: checked.id,
            provider: current.provider,
            verification_state: result.state,
            reason: result.reason,
          });
          return saved as unknown as Json;
        },
      });
    await (background ? withOwnerBackgroundScope(run) : run());
    if (saved && provider) this.changed(checked.id, provider, background ? 'invalidated' : 'verified');
    return saved;
  }

  /** Per provider: stored keys, `active` keys and usable (active, not invalid) keys. */
  async counts(): Promise<Record<ProviderId, { total: number; active: number; usable: number }>> {
    const out = Object.fromEntries(PROVIDER_IDS.map((id) => [id, { total: 0, active: 0, usable: 0 }])) as Record<
      ProviderId,
      { total: number; active: number; usable: number }
    >;
    for (const row of await this.list()) {
      const bucket = out[row.provider as ProviderId];
      if (!bucket) continue;
      bucket.total += 1;
      if (row.state === 'active') {
        bucket.active += 1;
        if (row.verificationState !== 'invalid') bucket.usable += 1;
      }
    }
    return out;
  }

  private changed(id: number | null, provider: ProviderId, action: string): void {
    wsPublisher.publish('provider_key.changed', { id, provider, action });
  }
}
