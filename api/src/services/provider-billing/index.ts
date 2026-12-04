/**
 * Provider billing orgs: OpenAI and Anthropic organisations whose spend is
 * read through the provider's Admin API and compared with a manually entered
 * monthly credit budget (the API credits of ChatGPT Pro / Business and Claude
 * Max / Team). The provider reports no remaining credit, so
 * `remaining = budget − spend of the current cycle`, an estimate: the spend
 * covers the whole organisation, including usage the credits do not cover.
 *
 * The admin key exists only as an `sbox:v1` envelope in owner-private core
 * content (`adminKeyEnc`). It is never an inference candidate (a separate
 * table from `provider_api_keys`), never leased, and no response, audit row,
 * log line, command payload or WS event carries it, its hash or its envelope.
 * Readings run hourly from the owner worker (`ops/provider-billing-worker.ts`)
 * and on an admin refresh.
 */
import {
  mutateOwnerState,
  requireOwnerRuntime,
  withOwnerBackgroundScope,
} from '../../control-plane/state/runtime.js';
import type { OwnerStateSnapshot } from '../../control-plane/state/store.js';
import { stageDelete, stageUpdate } from '../../control-plane/state/rows.js';
import { adminAudit } from '../../control-plane/state/admin.js';
import type { Json } from '../../control-plane/commands.js';
import type { Database } from '../../db/client.js';
import { providerBillingOrgs, type ProviderBillingOrg } from '../../db/schema.js';
import { ApiError, ConflictError, NotFoundError } from '../../http/errors.js';
import type { Keyring } from '../../security/keyring.js';
import { decryptOrNull, encrypt as encryptSecret } from '../../security/secret-box.js';
import { sha256 } from '../../security/hash.js';
import { nowIso } from '../../util/timestamp.js';
import { wsPublisher } from '../../ws/publisher.js';
import { keyHint } from '../provider-api-keys.js';
import {
  BILLING_PROVIDERS,
  BillingFetchError,
  fetchOrgSpend,
  type BillingErrorReason,
  type BillingHttp,
  type BillingProvider,
  type DailySpend,
} from './fetch.js';
import { billingPeriod, isCycleDay, CYCLE_DAY_MAX, CYCLE_DAY_MIN } from './period.js';

export { BILLING_PROVIDERS, type BillingProvider } from './fetch.js';

/** Everything about an org except its key envelope and hash. */
export type BillingOrgMeta = Omit<ProviderBillingOrg, 'adminKeyEnc' | 'adminKeyHash'> & { keyConfigured: boolean };

export const BILLING_INTERVAL_MS = 60 * 60_000;
/** Transient failures (rate limit, timeout, 5xx) retry sooner than a steady reading. */
const RETRY_TRANSIENT_MS = 30 * 60_000;
/** A request the provider refuses as malformed, or an answer we cannot read. */
const RETRY_BROKEN_MS = 6 * 60 * 60_000;
/** An admin refresh within this time of the last reading is refused. */
export const MANUAL_REFRESH_MIN_MS = 30_000;

const LABEL_MAX = 255;
const KEY_MIN = 16;
const KEY_MAX = 1024;
/** USD; a budget is a monthly credit, not an invoice. */
const BUDGET_MAX_USD = 1_000_000;
const KEY_PREFIX: Record<BillingProvider, string> = { openai: 'sk-admin-', anthropic: 'sk-ant-admin' };

function invalid(message: string, param?: string, code = 'invalid_request'): ApiError {
  return new ApiError(message, { status: 400, code, type: 'invalid_request_error', param });
}

export function isBillingProvider(value: unknown): value is BillingProvider {
  return typeof value === 'string' && (BILLING_PROVIDERS as readonly string[]).includes(value);
}

function parseProvider(value: unknown): BillingProvider {
  if (!isBillingProvider(value)) throw invalid(`provider must be one of ${BILLING_PROVIDERS.join(', ')}`, 'provider');
  return value;
}

function parseLabel(value: unknown): string {
  const label = typeof value === 'string' ? value.trim() : '';
  if (!label) throw invalid('label is required', 'label');
  if (label.length > LABEL_MAX) throw invalid(`label must be at most ${LABEL_MAX} characters`, 'label');
  return label;
}

/** Shape-only checks; the message never contains the submitted value. */
function parseAdminKey(provider: BillingProvider, value: unknown): string {
  const key = typeof value === 'string' ? value.trim() : '';
  if (!key) throw invalid('admin_key is required', 'admin_key');
  if (key.length < KEY_MIN || key.length > KEY_MAX)
    throw invalid(`admin_key must be ${KEY_MIN}-${KEY_MAX} characters`, 'admin_key');
  // eslint-disable-next-line no-control-regex
  if (/[\s\u0000-\u001f\u007f]/.test(key))
    throw invalid('admin_key must not contain whitespace or control characters', 'admin_key');
  if (!key.startsWith(KEY_PREFIX[provider]))
    throw invalid(
      `admin_key must be an organisation Admin API key (${KEY_PREFIX[provider]}…), not an ordinary API key`,
      'admin_key',
      'admin_key_required',
    );
  return key;
}

function parseBudget(value: unknown): number | null {
  if (value === null) return null;
  const usd = typeof value === 'number' ? value : NaN;
  if (!Number.isFinite(usd) || usd < 0 || usd > BUDGET_MAX_USD)
    throw invalid(`budget_usd must be a number from 0 to ${BUDGET_MAX_USD}, or null`, 'budget_usd');
  return Math.round(usd * 100);
}

function parseCycleDay(value: unknown): number {
  if (!isCycleDay(value)) throw invalid(`cycle_day must be an integer from ${CYCLE_DAY_MIN} to ${CYCLE_DAY_MAX}`, 'cycle_day');
  return value;
}

function meta<T extends { adminKeyHash?: unknown; adminKeyEnc?: unknown }>(row: T): BillingOrgMeta {
  const { adminKeyHash, adminKeyEnc: _enc, ...rest } = row as T & Record<string, unknown>;
  return { ...(rest as unknown as Omit<BillingOrgMeta, 'keyConfigured'>), keyConfigured: typeof adminKeyHash === 'string' };
}

export function parseDaily(json: string | null | undefined): DailySpend[] {
  if (!json) return [];
  try {
    const parsed = JSON.parse(json) as unknown;
    return Array.isArray(parsed)
      ? parsed.filter(
          (day): day is DailySpend =>
            typeof day?.date === 'string' && Number.isFinite(day?.micros),
        )
      : [];
  } catch {
    return [];
  }
}

/** When a failed reading is retried; null stops until the key changes. */
function retryDelay(reason: BillingErrorReason): number | null {
  if (reason === 'unauthorized' || reason === 'forbidden') return null;
  if (reason === 'bad_request' || reason === 'bad_response') return RETRY_BROKEN_MS;
  return RETRY_TRANSIENT_MS;
}

export interface CreateBillingOrgInput {
  provider: unknown;
  label: unknown;
  admin_key?: unknown;
  budget_usd?: unknown;
  cycle_day?: unknown;
  adminUserId?: number | null;
}

export interface UpdateBillingOrgInput {
  label?: unknown;
  /** A new key, or null to remove the stored one. */
  admin_key?: unknown;
  budget_usd?: unknown;
  cycle_day?: unknown;
}

export interface ProviderBillingServiceDeps {
  db: Database;
  keyring: Keyring;
  http?: BillingHttp;
  now?: () => Date;
}

/** One reading obligation per org with a key that is not known to be refused. */
export function providerBillingObligations(snapshot: OwnerStateSnapshot) {
  return snapshot
    .table('providerBillingOrgs')
    .all()
    .filter((row) => row.adminKeyHash && row.verificationState !== 'invalid')
    .map((row) => {
      const due = row.nextDueAt ? Date.parse(row.nextDueAt) : 0;
      return {
        key: String(row.id),
        revision: JSON.stringify([row.adminKeyHash, row.cycleDay, row.checkedAt, row.nextDueAt]),
        dueAt: Number.isFinite(due) ? due : 0,
      };
    });
}

export class ProviderBillingService {
  constructor(private readonly deps: ProviderBillingServiceDeps) {}

  private now(): Date {
    return this.deps.now?.() ?? new Date();
  }

  private owner() {
    const owner = requireOwnerRuntime(this.deps.db);
    owner.assertOwner();
    return owner;
  }

  async list(): Promise<BillingOrgMeta[]> {
    return this.owner()
      .state.snapshot()
      .table('providerBillingOrgs')
      .all()
      .map(meta)
      .sort(
        (a, b) =>
          BILLING_PROVIDERS.indexOf(a.provider as BillingProvider) -
            BILLING_PROVIDERS.indexOf(b.provider as BillingProvider) || a.id - b.id,
      );
  }

  async get(id: number): Promise<BillingOrgMeta | null> {
    const row = this.owner().state.snapshot().table('providerBillingOrgs').get(id);
    return row ? meta(row) : null;
  }

  /** The decrypted admin key with the hash it was stored under, or null. */
  private secret(id: number): { provider: BillingProvider; key: string; keyHash: string; cycleDay: number } | null {
    const state = this.owner().state.snapshot();
    const row = state.table('providerBillingOrgs').get(id);
    if (!row || !row.adminKeyHash || !isBillingProvider(row.provider)) return null;
    const envelope = state.content('providerBillingOrgs', row.id, 'adminKeyEnc');
    const key = typeof envelope === 'string' ? decryptOrNull(envelope, this.deps.keyring) : null;
    return key ? { provider: row.provider, key, keyHash: row.adminKeyHash, cycleDay: row.cycleDay } : null;
  }

  async create(input: CreateBillingOrgInput): Promise<BillingOrgMeta> {
    const provider = parseProvider(input.provider);
    const label = parseLabel(input.label);
    const key = input.admin_key === undefined || input.admin_key === null ? null : parseAdminKey(provider, input.admin_key);
    const budgetCents = input.budget_usd === undefined ? null : parseBudget(input.budget_usd);
    const cycleDay = input.cycle_day === undefined ? 1 : parseCycleDay(input.cycle_day);
    const keyHash = key ? sha256(key) : null;
    const keyEnc = key ? encryptSecret(key, this.deps.keyring) : null;
    const hint = key ? keyHint(key) : null;
    let saved: BillingOrgMeta | undefined;
    await mutateOwnerState(this.owner(), {
      kind: 'provider_billing.create',
      payload: { provider, label, budget_cents: budgetCents, cycle_day: cycleDay, key: key !== null },
      prepare: (ctx) => {
        if (keyHash && ctx.snapshot.table('providerBillingOrgs').all().some((row) => row.adminKeyHash === keyHash && row.provider === provider))
          throw new ConflictError('This admin key is already stored for this provider', 'provider_billing_duplicate');
        const now = nowIso();
        const row = {
          provider,
          label,
          adminKeyEnc: keyEnc,
          adminKeyHash: keyHash,
          adminKeyHint: hint,
          budgetCents,
          cycleDay,
          verificationState: 'unverified',
          verificationCheckedAt: null,
          verificationReason: null,
          periodStart: null,
          periodEnd: null,
          spentMicros: null,
          dailyJson: null,
          checkedAt: null,
          nextDueAt: null,
          errorReason: null,
          createdByAdminUserId: input.adminUserId ?? null,
          createdAt: now,
          updatedAt: now,
        };
        ctx.write(async (tx) => {
          const [inserted] = await tx.insert(providerBillingOrgs).values(row);
          const next = { id: Number(inserted.insertId), ...row };
          ctx.draft.upsert('providerBillingOrgs', next);
          saved = meta(next);
        });
        adminAudit(ctx, 'provider_billing.created', () => ({
          org_id: saved?.id ?? null,
          provider,
          label,
          key_configured: key !== null,
        }));
        return () => saved as unknown as Json;
      },
    });
    this.changed(saved!.id, 'created');
    return saved!;
  }

  async update(id: number, input: UpdateBillingOrgInput): Promise<BillingOrgMeta> {
    const current = await this.get(id);
    if (!current) throw new NotFoundError('Billing org not found', 'provider_billing_not_found');
    const provider = current.provider as BillingProvider;
    const patch: Partial<ProviderBillingOrg> = {};
    const fields: string[] = [];
    if (input.label !== undefined) {
      patch.label = parseLabel(input.label);
      fields.push('label');
    }
    if (input.budget_usd !== undefined) {
      patch.budgetCents = parseBudget(input.budget_usd);
      fields.push('budget_usd');
    }
    if (input.cycle_day !== undefined) {
      patch.cycleDay = parseCycleDay(input.cycle_day);
      fields.push('cycle_day');
    }
    let keyHash: string | null | undefined;
    if (input.admin_key !== undefined) {
      if (input.admin_key === null) {
        keyHash = null;
        Object.assign(patch, { adminKeyEnc: null, adminKeyHash: null, adminKeyHint: null });
      } else {
        const key = parseAdminKey(provider, input.admin_key);
        keyHash = sha256(key);
        Object.assign(patch, { adminKeyEnc: encryptSecret(key, this.deps.keyring), adminKeyHash: keyHash, adminKeyHint: keyHint(key) });
      }
      fields.push('admin_key');
    }
    if (!fields.length) throw invalid('Nothing to update: send label, admin_key, budget_usd or cycle_day');
    let saved: BillingOrgMeta | undefined;
    await mutateOwnerState(this.owner(), {
      kind: 'provider_billing.update',
      payload: { id, fields },
      prepare: (ctx) => {
        const row = ctx.snapshot.table('providerBillingOrgs').get(id);
        if (!row) throw new NotFoundError('Billing org not found', 'provider_billing_not_found');
        const keyChanged = keyHash !== undefined && keyHash !== row.adminKeyHash;
        if (
          keyChanged &&
          keyHash &&
          ctx.snapshot
            .table('providerBillingOrgs')
            .all()
            .some((other) => other.adminKeyHash === keyHash && other.provider === row.provider && other.id !== id)
        )
          throw new ConflictError('This admin key is already stored for this provider', 'provider_billing_duplicate');
        // A new key or cycle invalidates the reading: it is read again at once.
        const cycleChanged = patch.cycleDay !== undefined && patch.cycleDay !== row.cycleDay;
        const next = stageUpdate(ctx, 'providerBillingOrgs', id, {
          ...patch,
          ...(keyChanged
            ? { verificationState: 'unverified', verificationCheckedAt: null, verificationReason: null }
            : {}),
          ...(keyChanged || cycleChanged
            ? { periodStart: null, periodEnd: null, spentMicros: null, dailyJson: null, checkedAt: null, nextDueAt: null, errorReason: null }
            : {}),
          updatedAt: nowIso(),
        });
        saved = meta(next);
        adminAudit(ctx, 'provider_billing.updated', { org_id: id, provider: row.provider, fields });
        return saved as unknown as Json;
      },
    });
    this.changed(id, 'updated');
    return saved!;
  }

  async delete(id: number): Promise<boolean> {
    const deleted = (await mutateOwnerState(this.owner(), {
      kind: 'provider_billing.delete',
      payload: { id },
      prepare: (ctx) => {
        const row = ctx.snapshot.table('providerBillingOrgs').get(id);
        if (!row) return false;
        stageDelete(ctx, 'providerBillingOrgs', id);
        adminAudit(ctx, 'provider_billing.deleted', { org_id: id, provider: row.provider, label: row.label });
        return true;
      },
    })) as boolean;
    if (deleted) this.changed(id, 'deleted');
    return deleted;
  }

  /**
   * Read the org's spend in its current cycle and store it. `admin` refuses a
   * refresh within `MANUAL_REFRESH_MIN_MS` of the last reading (429) and an
   * org without a key (409); the worker (`background`) skips both silently.
   * A reading is stored only while the key it used is still the stored key.
   */
  async refresh(id: number, options: { background?: boolean } = {}): Promise<BillingOrgMeta | null> {
    const background = options.background === true;
    const current = await this.get(id);
    if (!current) {
      if (background) return null;
      throw new NotFoundError('Billing org not found', 'provider_billing_not_found');
    }
    const secret = this.secret(id);
    if (!secret) {
      if (background) return null;
      throw new ConflictError('Store an Admin API key for this org first', 'provider_billing_key_missing');
    }
    const now = this.now();
    if (!background && current.checkedAt && now.getTime() - Date.parse(current.checkedAt) < MANUAL_REFRESH_MIN_MS)
      throw new ApiError('This org was read moments ago; try again shortly', {
        status: 429,
        code: 'rate_limited',
        type: 'rate_limit_error',
      });
    const period = billingPeriod(now, secret.cycleDay);
    let reading: { spentMicros: number; daily: DailySpend[] } | null = null;
    let failure: BillingFetchError | null = null;
    try {
      reading = await fetchOrgSpend(secret.provider, secret.key, period, { now, ...(this.deps.http ? { http: this.deps.http } : {}) });
    } catch (err) {
      failure = err instanceof BillingFetchError ? err : new BillingFetchError('bad_response');
    }
    const checkedAt = now.toISOString();
    let saved: BillingOrgMeta | null = null;
    const run = () =>
      mutateOwnerState(this.owner(), {
        kind: 'provider_billing.reading',
        ...(background ? { principal: 'system:provider-billing' } : {}),
        payload: { id, checked_at: checkedAt, ok: failure === null, reason: failure?.reason ?? null },
        prepare: (ctx) => {
          const row = ctx.snapshot.table('providerBillingOrgs').get(id);
          if (!row || row.adminKeyHash !== secret.keyHash || row.cycleDay !== secret.cycleDay) return null;
          if (row.checkedAt && row.checkedAt > checkedAt) return null;
          const samePeriod = row.periodStart === period.start;
          const reason = failure ? `${failure.reason}${failure.status ? ` (HTTP ${failure.status})` : ''}` : null;
          const delay = failure ? retryDelay(failure.reason) : BILLING_INTERVAL_MS;
          const refused = failure?.reason === 'unauthorized' || failure?.reason === 'forbidden';
          const next = stageUpdate(ctx, 'providerBillingOrgs', id, {
            periodStart: period.start,
            periodEnd: period.end,
            ...(reading
              ? { spentMicros: reading.spentMicros, dailyJson: JSON.stringify(reading.daily) }
              : samePeriod
                ? {}
                : { spentMicros: null, dailyJson: null }),
            checkedAt,
            nextDueAt: delay === null ? null : new Date(now.getTime() + delay).toISOString(),
            errorReason: failure?.reason ?? null,
            ...(reading
              ? { verificationState: 'valid', verificationCheckedAt: checkedAt, verificationReason: null }
              : refused
                ? { verificationState: 'invalid', verificationCheckedAt: checkedAt, verificationReason: reason }
                : row.verificationState === 'unverified'
                  ? { verificationState: 'error', verificationCheckedAt: checkedAt, verificationReason: reason }
                  : {}),
            updatedAt: checkedAt,
          });
          saved = meta(next);
          if (!background || refused)
            adminAudit(ctx, 'provider_billing.read', {
              org_id: id,
              provider: row.provider,
              ok: failure === null,
              reason: failure?.reason ?? null,
            });
          return saved as unknown as Json;
        },
      });
    await (background ? withOwnerBackgroundScope(run) : run());
    if (saved) this.changed(id, 'read');
    return saved;
  }

  private changed(id: number, action: string): void {
    wsPublisher.publish('provider_billing.changed', { id, action });
  }
}
