/**
 * Provider billing orgs: Admin API spend of an OpenAI or Anthropic
 * organisation against a manually entered monthly credit budget.
 *
 *   GET    /admin/provider-billing              every org with its last reading
 *   POST   /admin/provider-billing              {provider, label, admin_key?, budget_usd?, cycle_day?}
 *   PATCH  /admin/provider-billing/:id          {label?, admin_key? (null removes), budget_usd?, cycle_day?}
 *   POST   /admin/provider-billing/:id/refresh  read the spend now
 *   DELETE /admin/provider-billing/:id
 *
 * A stored or changed key is read at once, so the answer already carries the
 * verdict. The key is write-only: no response, audit row, log line or WS
 * payload carries it, its hash or its envelope; records show `admin_key_hint`.
 */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { RouteContext } from '../../index.js';
import { ApiError, NotFoundError } from '../../../http/errors.js';
import { ok } from '../../../http/reply.js';
import { billingPeriod } from '../../../services/provider-billing/period.js';
import type { BillingHttp } from '../../../services/provider-billing/fetch.js';
import {
  ProviderBillingService,
  parseDaily,
  type BillingOrgMeta,
} from '../../../services/provider-billing/index.js';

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
  if (!Number.isSafeInteger(id) || id <= 0) throw invalid('Invalid org id', 'id');
  return id;
}

const usd = (micros: number) => Math.round(micros / 10_000) / 100;

/** The wire record of one org: metadata, its cycle and its last reading. */
export function toAdminBillingOrg(row: BillingOrgMeta, now = new Date()) {
  const cycle = billingPeriod(now, row.cycleDay);
  // A reading from an earlier cycle says nothing about this one.
  const current = row.periodStart === cycle.start && row.spentMicros !== null;
  const spent = current ? usd(row.spentMicros!) : null;
  const budget = row.budgetCents === null ? null : row.budgetCents / 100;
  return {
    id: row.id,
    provider: row.provider,
    label: row.label,
    key_configured: row.keyConfigured,
    admin_key_hint: row.adminKeyHint ?? null,
    verification_state: row.verificationState,
    verification_reason: row.verificationReason ?? null,
    verification_checked_at: row.verificationCheckedAt ?? null,
    budget_usd: budget,
    cycle_day: row.cycleDay,
    period_start: cycle.start,
    period_end: cycle.end,
    spent_usd: spent,
    remaining_usd: spent !== null && budget !== null ? Math.round((budget - spent) * 100) / 100 : null,
    used_percent: spent !== null && budget ? Math.round((spent / budget) * 1000) / 10 : null,
    daily: current ? parseDaily(row.dailyJson).map((day) => ({ date: day.date, usd: usd(day.micros) })) : [],
    checked_at: row.checkedAt ?? null,
    next_due_at: row.nextDueAt ?? null,
    error_reason: row.errorReason ?? null,
    created_by_admin_user_id: row.createdByAdminUserId ?? null,
    created_at: row.createdAt,
    updated_at: row.updatedAt,
  };
}

export async function registerAdminProviderBillingRoutes(
  app: FastifyInstance,
  ctx: RouteContext,
  options: { http?: BillingHttp; now?: () => Date } = {},
): Promise<void> {
  const billing = new ProviderBillingService({ db: ctx.db, keyring: ctx.keyring, ...options });
  const now = () => options.now?.() ?? new Date();
  const record = async (id: number) => {
    const row = await billing.get(id);
    if (!row) throw new NotFoundError('Billing org not found', 'provider_billing_not_found');
    return toAdminBillingOrg(row, now());
  };
  /** Read a freshly keyed org at once; a failure is already on the record. */
  const readNow = async (row: BillingOrgMeta) => {
    if (row.keyConfigured) await billing.refresh(row.id, { background: false }).catch(() => undefined);
    return record(row.id);
  };

  app.get('/admin/provider-billing', { preHandler: app.requireAdmin }, async () => {
    const at = now();
    return ok({ orgs: (await billing.list()).map((row) => toAdminBillingOrg(row, at)) });
  });

  app.post('/admin/provider-billing', { preHandler: app.requireAdmin }, async (req: FastifyRequest) => {
    const body = objectBody(req.body);
    const saved = await billing.create({
      provider: body.provider,
      label: body.label,
      admin_key: body.admin_key,
      budget_usd: body.budget_usd,
      cycle_day: body.cycle_day,
      adminUserId: req.admin?.user.id ?? null,
    });
    return ok(await readNow(saved));
  });

  app.patch('/admin/provider-billing/:id', { preHandler: app.requireAdmin }, async (req: FastifyRequest) => {
    const id = parseId(req.params);
    const body = objectBody(req.body);
    const before = await billing.get(id);
    const saved = await billing.update(id, {
      label: body.label,
      admin_key: body.admin_key,
      budget_usd: body.budget_usd,
      cycle_day: body.cycle_day,
    });
    const reread = saved.keyConfigured && (body.admin_key !== undefined || saved.cycleDay !== before?.cycleDay);
    return ok(reread ? await readNow(saved) : toAdminBillingOrg(saved, now()));
  });

  app.post('/admin/provider-billing/:id/refresh', { preHandler: app.requireAdmin }, async (req: FastifyRequest) => {
    const id = parseId(req.params);
    await billing.refresh(id);
    return ok(await record(id));
  });

  app.delete('/admin/provider-billing/:id', { preHandler: app.requireAdmin }, async (req: FastifyRequest) => {
    const id = parseId(req.params);
    if (!(await billing.delete(id))) throw new NotFoundError('Billing org not found', 'provider_billing_not_found');
    return ok({ id, message: 'Billing org deleted' });
  });
}
