/**
 * Admin management of the stored provider API keys (`provider_api_keys`) and
 * of each gateway surface's default source.
 *
 *   GET    /admin/provider-keys                  providers + every key (metadata only)
 *   POST   /admin/provider-keys                  store a key {provider, label, key, base_url?, credit_cents?, credit_reset_day?}
 *   PATCH  /admin/provider-keys/:id              {label?, key?, base_url?, credit_cents?, credit_reset_day?}
 *   POST   /admin/provider-keys/:id/credit       {spent_cents} or {remaining_cents}: correct this cycle's spend
 *   POST   /admin/provider-keys/:id/state        {state: "active"|"paused"}
 *   POST   /admin/provider-keys/:id/verify       GET {base_url}/models with the key, record the verdict
 *   POST   /admin/provider-keys/order            {provider, ids}: the provider's complete failover order
 *   POST   /admin/provider-keys/:id/current      make this key without a credit its provider's current key (sticky round robin)
 *   DELETE /admin/provider-keys/:id
 *   POST   /admin/api/surfaces/:surface/source   {source: "emulated"|"upstream", fallback?: "emulated"|null}
 *
 * A key value is write-only: no response, audit row, log line or WS payload
 * carries it, its hash or its envelope; records show `key_hint` only. The
 * verification call uses the forward's guarded agent (same network policy).
 *
 * A key's monthly API credit (OpenAI and Anthropic) is part of its record:
 * `credit` carries the amount, the cycle, this server's spend estimate and
 * what is left. Each provider row carries `key_order`, the order the next
 * request tries its usable keys in (cooldowns aside), and `current_key_id`,
 * the first of them.
 */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { RouteContext } from '../../index.js';
import { ApiError, ConflictError, NotFoundError } from '../../../http/errors.js';
import { ok } from '../../../http/reply.js';
import {
  API_SURFACES,
  API_SURFACE_IDS,
  isApiSource,
  isApiSurfaceId,
  listApiSurfaces,
  storedFallback,
  storedProviderKey,
  storedSource,
  type ApiFallback,
} from '../../../services/api-surfaces.js';
import { assertPinnableProviderKey, gatewayKeyPinCounts, parseProviderKeyPin } from '../../../services/api-key-routing.js';
import { appendAuditLog } from '../../../services/audit-log.js';
import { adminSpaHtmlPreHandler } from '../pages/static.js';
import { assertFleetEngineEnabledForAdmin, readFleetEngineState } from '../../../services/engine-switch.js';
import { createGatewayUpstream, type GatewayUpstream } from '../../../services/gateway-upstream/index.js';
import { PROVIDERS, PROVIDER_IDS, isProviderId, type ProviderId } from '../../../services/gateway-upstream/providers.js';
import { requestOrder } from '../../../services/gateway-upstream/failover.js';
import type { ProviderKeyMeta, ProviderKeyView } from '../../../services/provider-api-keys.js';
import { isCreditProvider } from '../../../services/provider-credit/pricing.js';
import { creditRank, creditView, estimateErrorPercent, type CreditView } from '../../../services/provider-credit/state.js';
import { SettingsService } from '../../../services/settings.js';
import { nowIso } from '../../../util/timestamp.js';

function invalid(message: string, param?: string): ApiError {
  return new ApiError(message, { status: 400, code: 'invalid_request', type: 'invalid_request_error', param });
}

function objectBody(body: unknown): Record<string, unknown> {
  if (body === undefined || body === null) return {};
  if (typeof body !== 'object' || Array.isArray(body)) throw invalid('Request body must be a JSON object');
  return body as Record<string, unknown>;
}

function parseId(params: unknown): number {
  const raw = (params as { id?: unknown } | undefined)?.id;
  const id = typeof raw === 'string' && /^\d+$/.test(raw) ? Number(raw) : NaN;
  if (!Number.isSafeInteger(id) || id <= 0) throw invalid('Invalid key id', 'id');
  return id;
}

/** Micros → whole cents, rounded toward the side that does not overstate what is left. */
const centsSpent = (micros: number) => Math.ceil(micros / 10_000);

function toAdminCredit(view: CreditView) {
  const spentCents = centsSpent(view.spentMicros);
  return {
    amount_cents: view.amountCents,
    reset_day: view.resetDay,
    period_start: view.periodStart,
    next_reset_at: view.periodEnd,
    spent_cents: spentCents,
    remaining_cents: Math.max(0, view.amountCents - spentCents),
    exhausted: view.exhausted,
    provider_refused_at: view.exhaustedAt,
    unmetered_requests: view.unmetered,
    unpriced_model: view.unpricedModel,
    adjusted_at: view.adjustedAt,
    metered_from: view.meteredFrom,
    fully_metered: view.fullyMetered,
    refused_estimate_cents: view.refusedSpentMicros === null ? null : centsSpent(view.refusedSpentMicros),
    estimate_error_percent: estimateErrorPercent(view),
    renewed_at: view.renewedAt,
  };
}

/** The wire record of one stored key: metadata only. */
export function toAdminProviderKey(row: ProviderKeyMeta | ProviderKeyView) {
  const provider = isProviderId(row.provider) ? row.provider : null;
  const credit = 'credit' in row ? row.credit : creditView(row, null);
  return {
    id: row.id,
    provider: row.provider,
    label: row.label,
    key_hint: row.keyHint,
    base_url: row.baseUrl ?? null,
    effective_base_url: row.baseUrl ?? (provider ? PROVIDERS[provider].defaultBaseUrl : null),
    sort_order: row.sortOrder,
    state: row.state,
    verification_state: row.verificationState,
    verification_reason: row.verificationReason ?? null,
    verification_checked_at: row.verificationCheckedAt ?? null,
    last_used_at: row.lastUsedAt ?? null,
    last_error_at: row.lastErrorAt ?? null,
    last_error_status: row.lastErrorStatus ?? null,
    last_error_reason: row.lastErrorReason ?? null,
    credit_supported: isCreditProvider(row.provider),
    credit: credit ? toAdminCredit(credit) : null,
    created_by_admin_user_id: row.createdByAdminUserId ?? null,
    created_at: row.createdAt,
    updated_at: row.updatedAt,
  };
}

/**
 * The provider's usable keys (active, not invalid) in the order the next
 * request tries them, ignoring cooldowns (`requestOrder`): credit left by
 * soonest reset, then keys without a credit from the stored current key on,
 * then used-up credits. The first is the key the next request starts with.
 */
export function providerKeyOrder(
  rows: readonly (ProviderKeyMeta | ProviderKeyView)[],
  provider: ProviderId,
  stored: number | null,
  now = new Date(),
  preferred: number | null = null,
): number[] {
  const usable = rows
    .filter((row) => row.provider === provider && row.state === 'active' && row.verificationState !== 'invalid')
    .map((row) => ({ id: row.id, sortOrder: row.sortOrder, credit: creditRank('credit' in row ? row.credit : creditView(row, null, now)) }));
  return requestOrder(usable, stored, null, preferred).map((key) => key.id);
}

/** The key the next request starts with, ignoring cooldowns; null without a usable key. */
export function effectiveCurrentKeyId(rows: readonly (ProviderKeyMeta | ProviderKeyView)[], provider: ProviderId, stored: number | null): number | null {
  return providerKeyOrder(rows, provider, stored)[0] ?? null;
}

async function recordLog(ctx: RouteContext, action: string, details: Record<string, unknown>): Promise<void> {
  try {
    await appendAuditLog(ctx.db, { hostId: null, action, details: JSON.stringify(details), createdAt: nowIso() });
  } catch {
    /* logging is best-effort */
  }
}

export async function registerAdminProviderKeyRoutes(
  app: FastifyInstance,
  ctx: RouteContext,
  options: { upstream?: GatewayUpstream } = {},
): Promise<void> {
  const upstream = options.upstream ?? createGatewayUpstream(ctx, { log: app.log });
  if (!options.upstream) app.addHook('onClose', async () => upstream.close());
  const keys = upstream.keys;
  const settings = new SettingsService(ctx.db);
  const record = async (id: number) => {
    const row = await keys.get(id);
    if (!row) throw new NotFoundError('Provider key not found', 'provider_key_not_found');
    return toAdminProviderKey(row);
  };

  // `/admin/provider-keys` is also the Provider keys page: a browser navigation
  // (text/html) gets the SPA shell, the client's JSON call keeps this contract.
  app.get('/admin/provider-keys', { preHandler: [adminSpaHtmlPreHandler(ctx), app.requireAdmin] }, async () => {
    const [rows, counts, engines, surfaces, current, keyPins, preferredIds] = await Promise.all([
      keys.list(),
      keys.counts(),
      readFleetEngineState(ctx.db),
      listApiSurfaces(ctx.db),
      keys.currentKeyIds(),
      gatewayKeyPinCounts(ctx.db),
      keys.preferredKeyIds(),
    ]);
    return ok({
      providers: PROVIDER_IDS.map((id) => {
        const provider = PROVIDERS[id];
        const surface = surfaces.find((row) => row.provider === id);
        // A stored preference that names a key of another provider or a deleted key reads as none.
        const preferredRow = rows.find((row) => row.id === preferredIds[id] && row.provider === id) ?? null;
        const order = providerKeyOrder(rows, id, current[id], undefined, preferredRow?.id ?? null);
        return {
          provider: id,
          label: provider.label,
          engine: provider.engine,
          engine_enabled: engines[provider.engine],
          default_base_url: provider.defaultBaseUrl,
          surface: surface?.surface ?? null,
          base_path: surface?.base_path ?? null,
          source: surface?.source ?? 'emulated',
          fallback: surface?.fallback ?? null,
          counts: counts[id],
          credit_supported: isCreditProvider(id),
          key_order: order,
          current_key_id: order[0] ?? null,
          preferred_key_id: preferredRow?.id ?? null,
          // The same test requestOrder applies: a usable preferred key leads unless its credit is used up.
          preferred_leads:
            preferredRow !== null && order.includes(preferredRow.id) && !(preferredRow.credit?.exhausted ?? false),
        };
      }),
      // Where a key is pinned: as its API's default and by how many gateway keys.
      keys: rows.map((row) => ({
        ...toAdminProviderKey(row),
        pinned_by: {
          surface: surfaces.some((surface) => surface.provider_key_id === row.id),
          gateway_keys: keyPins.get(row.id) ?? 0,
        },
      })),
    });
  });

  // Adding, rotating and verifying a key need the provider's engine on;
  // renaming, pausing, reordering and deleting always work.
  const assertEngineEnabled = async (provider: unknown) => {
    if (isProviderId(provider)) await assertFleetEngineEnabledForAdmin(ctx.db, PROVIDERS[provider].engine);
  };

  app.post('/admin/provider-keys', { preHandler: app.requireAdmin }, async (req: FastifyRequest) => {
    const body = objectBody(req.body);
    await assertEngineEnabled(body.provider);
    const saved = await keys.create({
      provider: body.provider,
      label: body.label,
      key: body.key,
      base_url: body.base_url,
      credit_cents: body.credit_cents,
      credit_reset_day: body.credit_reset_day,
      adminUserId: req.admin?.user.id ?? null,
    });
    return ok(await record(saved.id));
  });

  app.patch('/admin/provider-keys/:id', { preHandler: app.requireAdmin }, async (req: FastifyRequest) => {
    const id = parseId(req.params);
    const body = objectBody(req.body);
    if (body.key !== undefined) {
      const current = await keys.get(id);
      if (!current) throw new NotFoundError('Provider key not found', 'provider_key_not_found');
      await assertEngineEnabled(current.provider);
    }
    const saved = await keys.update(id, {
      label: body.label,
      key: body.key,
      base_url: body.base_url,
      credit_cents: body.credit_cents,
      credit_reset_day: body.credit_reset_day,
    });
    return ok(await record(saved.id));
  });

  // A manual correction of this cycle's spend (a reading from the provider
  // console, usage outside this server). Audited as provider_key.credit_adjusted.
  app.post('/admin/provider-keys/:id/credit', { preHandler: app.requireAdmin }, async (req: FastifyRequest) => {
    const id = parseId(req.params);
    const body = objectBody(req.body);
    const saved = await keys.setCreditSpent(id, { spent_cents: body.spent_cents, remaining_cents: body.remaining_cents });
    return ok(await record(saved.id));
  });

  app.post('/admin/provider-keys/:id/state', { preHandler: app.requireAdmin }, async (req: FastifyRequest) => {
    const id = parseId(req.params);
    const saved = await keys.setState(id, objectBody(req.body).state);
    return ok(await record(saved.id));
  });

  app.post('/admin/provider-keys/:id/verify', { preHandler: app.requireAdmin }, async (req: FastifyRequest) => {
    const id = parseId(req.params);
    const current = await keys.get(id);
    if (!current) throw new NotFoundError('Provider key not found', 'provider_key_not_found');
    // A verification is a provider call: a suspended engine makes none.
    await assertEngineEnabled(current.provider);
    const verified = await upstream.verify(id);
    if (!verified) throw new NotFoundError('Provider key not found', 'provider_key_not_found');
    return ok(await record(id));
  });

  app.post('/admin/provider-keys/order', { preHandler: app.requireAdmin }, async (req: FastifyRequest) => {
    const body = objectBody(req.body);
    return ok({ keys: (await keys.reorder(body.provider, body.ids)).map(toAdminProviderKey) });
  });

  app.post('/admin/provider-keys/:id/current', { preHandler: app.requireAdmin }, async (req: FastifyRequest) => {
    const id = parseId(req.params);
    const { provider } = await keys.setCurrent(id, { reason: 'admin' });
    return ok({ provider, current_key_id: id });
  });

  // The provider's preferred key: `{provider, key_id}` sets it, `key_id: null` clears it.
  app.post('/admin/provider-keys/preferred', { preHandler: app.requireAdmin }, async (req: FastifyRequest) => {
    const body = objectBody(req.body);
    return ok(await keys.setPreferred(body.provider, body.key_id === undefined ? undefined : body.key_id));
  });

  app.delete('/admin/provider-keys/:id', { preHandler: app.requireAdmin }, async (req: FastifyRequest) => {
    const id = parseId(req.params);
    if (!(await keys.delete(id))) throw new NotFoundError('Provider key not found', 'provider_key_not_found');
    return ok({ id, message: 'Provider key deleted' });
  });

  // The surface default source and its fallback. Lives here, not with the
  // backend switch in admin settings, because choosing `upstream` spends
  // provider keys (`keys.manage`), and it checks the provider keys and engine
  // first. Valid defaults: emulated, upstream, upstream then emulated.
  app.post('/admin/api/surfaces/:surface/source', { preHandler: app.requireAdmin }, async (req: FastifyRequest) => {
    const { surface } = req.params as { surface?: string };
    if (!isApiSurfaceId(surface)) throw invalid(`surface must be one of ${API_SURFACE_IDS.join(', ')}`, 'surface');
    const body = objectBody(req.body);
    const source = body.source;
    if (!isApiSource(source)) throw invalid('source must be "emulated" or "upstream"', 'source');
    if (body.fallback !== undefined && body.fallback !== null && body.fallback !== 'emulated') {
      throw invalid('fallback must be "emulated" or null', 'fallback');
    }
    if (body.fallback === 'emulated' && source !== 'upstream') throw invalid('fallback requires source "upstream"', 'fallback');
    const requestedPin = parseProviderKeyPin(body.provider_key_id);
    if (requestedPin != null && source !== 'upstream') throw invalid('provider_key_id requires source "upstream"', 'provider_key_id');
    const def = API_SURFACES[surface];
    const previous = storedSource(await settings.getRaw(def.sourceFlag));
    const storedFallbackValue = storedFallback(await settings.getRaw(def.fallbackFlag));
    const previousFallback = previous === 'upstream' ? storedFallbackValue : null;
    // Omitted: keep the stored fallback while it stays valid (it needs `upstream`), else clear it.
    const fallback: ApiFallback =
      body.fallback !== undefined ? (body.fallback as ApiFallback) : source === 'upstream' ? storedFallbackValue : null;
    // The provider key pin follows the fallback rule: omitted keeps it under `upstream`, else it is cleared.
    const storedPin = storedProviderKey(await settings.getRaw(def.providerKeyFlag));
    const previousPin = previous === 'upstream' ? storedPin : null;
    const pin = requestedPin !== undefined ? requestedPin : source === 'upstream' ? storedPin : null;
    if (pin !== null && pin !== previousPin) await assertPinnableProviderKey(ctx.db, def.provider, pin);
    if (source === 'upstream' && previous !== 'upstream') {
      const provider = PROVIDERS[def.provider];
      await assertFleetEngineEnabledForAdmin(ctx.db, provider.engine);
      if ((await keys.counts())[def.provider].usable === 0) {
        throw new ConflictError(
          `Store an active ${provider.label} API key before switching the ${def.label} API to the upstream source`,
          'provider_key_missing',
        );
      }
    }
    if (source !== previous || fallback !== storedFallbackValue || pin !== storedPin) {
      // The pin first: while the source is still `emulated` it is inert, and a
      // move onto `upstream` then starts with the chosen key.
      if (pin !== storedPin) await settings.set(def.providerKeyFlag, pin === null ? 'none' : String(pin));
      if (source !== previous) await settings.set(def.sourceFlag, source);
      // `none` rather than a deleted row: any value but `emulated` is no fallback.
      if (fallback !== storedFallbackValue) await settings.set(def.fallbackFlag, fallback ?? 'none');
      await recordLog(ctx, 'admin.api.surface_source', {
        surface, source, previous, fallback, previous_fallback: previousFallback,
        provider_key_id: pin, previous_provider_key_id: previousPin,
      });
    }
    return ok((await listApiSurfaces(ctx.db)).find((row) => row.surface === surface));
  });
}
