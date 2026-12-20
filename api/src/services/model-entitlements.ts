/**
 * Account-gated models (2026-12-20): models a provider serves only to verified
 * organizations. Today that is Claude Mythos (`claude-mythos-*`), which
 * Anthropic serves to organizations verified in its Cyber Verification
 * Program (CVP). Anthropic has no field for the verification, but its Models
 * API lists Mythos only to verified organizations, so the server sets
 * `provider_accounts.cvp_verified` from each account's model list
 * (`claude-model-access.ts`, 2026-12-20); the operator's switch is the
 * fallback while there is no decisive reading for the account's head.
 *
 * Two rules hang off this module:
 * - Offer: a gated model is offered (catalogs, defaults, launch catalog, tier
 *   table, Fleet Advisor, `/anthropic/v1`) only while at least one enabled,
 *   unmerged Claude account carries the flag (`readModelEntitlements`).
 * - Switch: a scope with a lease that reported a Mythos model only moves to a
 *   flagged account (services/account-policy.ts, the Claude target rule).
 */
import type { Database } from '../db/client.js';
import { ownerRuntimeFor } from '../control-plane/state/runtime.js';
import type { OwnerStateSnapshot } from '../control-plane/state/store.js';
import { ConflictError, ValidationError } from '../http/errors.js';
import { ENGINE_CLAUDE, type Engine } from '../util/engine.js';
import type { ModelEntitlement } from './model-registry/types.js';

export type { ModelEntitlement } from './model-registry/types.js';

/** The entitlements of a closed gate. */
export const NO_ENTITLEMENTS: ReadonlySet<ModelEntitlement> = new Set();

/**
 * What a stored Mythos selection renders as while the gate is closed: Mythos
 * and Fable 5.2 share the underlying model (docs/model-registry.md), so the
 * fallback keeps the capability and only drops the account requirement. The
 * stored value is never rewritten, so reopening the gate restores it.
 */
export const MYTHOS_FALLBACK_MODEL = 'claude-fable-5-2';

/** The message of a refusal to store or pick a gated model while its gate is closed. */
export function gateClosedMessage(entitlement: ModelEntitlement): string {
  return `Claude Mythos models need an enabled Claude account marked CVP-verified (${entitlement} gate closed)`;
}

/**
 * Mythos in any spelling Claude Code or the Models API uses: `claude-mythos-5-2`,
 * the `[1m]` suffix, the bare `mythos` alias, a Bedrock/Vertex id
 * (`us.anthropic.claude-mythos-5`). `\b` treats `-` and `.` as boundaries.
 */
const MYTHOS = /\bmythos\b/i;

/** Whether a model id (any spelling) is a Claude Mythos model. */
export function isMythosModel(model: string | null | undefined): boolean {
  return typeof model === 'string' && MYTHOS.test(model);
}

/** The entitlement a model needs on this engine, or null for an ungated model. */
export function modelEntitlement(engine: Engine | string, model: string | null | undefined): ModelEntitlement | null {
  return engine === ENGINE_CLAUDE && isMythosModel(model) ? 'mythos' : null;
}

/** The account columns the offer rule reads. */
export interface EntitlementAccount {
  engine: string;
  state: string;
  cvpVerified?: number | boolean | null;
  mergedIntoAccountId?: number | null;
}

/** Whether one account may serve Mythos: a Claude account with the CVP flag. */
export function accountHasMythos(account: Pick<EntitlementAccount, 'engine' | 'cvpVerified'> | null | undefined): boolean {
  return !!account && account.engine === ENGINE_CLAUDE && !!account.cvpVerified;
}

/**
 * The entitlements a set of accounts opens: Mythos while at least one
 * enabled, unmerged Claude account carries the CVP flag. A paused account
 * does not count: new work could not be placed on it.
 */
export function entitlementsFromAccounts(accounts: Iterable<EntitlementAccount>): ReadonlySet<ModelEntitlement> {
  for (const account of accounts) {
    if (account.state === 'enabled' && !account.mergedIntoAccountId && accountHasMythos(account)) return new Set(['mythos']);
  }
  return new Set();
}

/**
 * The fleet's open entitlements, read from the owner's in-memory account rows
 * (like every fleet setting: no SQL on a request path, so a signed config bake
 * stays RAM-only).
 */
export async function readModelEntitlements(db: Database): Promise<ReadonlySet<ModelEntitlement>> {
  const owner = ownerRuntimeFor(db);
  owner.assertOwner();
  return entitlementsFromAccounts(owner.state.snapshot().accounts.all());
}

/** The error code of a Mythos launch no CVP-verified account can take (409). */
export const MYTHOS_UNAVAILABLE = 'mythos_account_unavailable';

/** 409 `mythos_account_unavailable`: no enabled CVP-verified Claude account can take this Mythos session. */
export function mythosUnavailable(detail?: string): ConflictError {
  return new ConflictError(
    `No enabled CVP-verified Claude account can take this Claude Mythos session${detail ? ` (${detail})` : ''}; mark an account CVP-verified in Accounts or pick another model`,
    MYTHOS_UNAVAILABLE,
  );
}

/** The longest model id a lease stores (`provider_account_sessions.model`, VARCHAR(128)). */
export const LEASE_MODEL_MAX = 128;

/**
 * The `model` a launch states on `POST /auth/sessions` or its heartbeat.
 * Claude only: for every other engine the field is ignored (undefined), never
 * refused. Trimmed; absent, null or empty is null (the stored model stays);
 * anything but a string, or more than LEASE_MODEL_MAX characters, is 422.
 */
export function leaseModelInput(engine: Engine | string, value: unknown): string | null | undefined {
  if (engine !== ENGINE_CLAUDE) return undefined;
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') throw new ValidationError('model must be a string', { param: 'model' });
  const model = value.trim();
  if (model.length > LEASE_MODEL_MAX) throw new ValidationError(`model must be at most ${LEASE_MODEL_MAX} characters`, { param: 'model' });
  return model || null;
}

/**
 * The model a lease runs, as far as the server knows: the model its launch
 * reported (`provider_account_sessions.model`, `POST /auth/sessions` and the
 * heartbeat), else the launch-time `supervisor_model` of a running agent
 * session registered with this lease (`agent_sessions.provider_session_id` is
 * the lease id, `adapter_capabilities.supervisor_model`), else null: unknown.
 * Snapshot reads only, so callable inside an owner command.
 */
export function leaseModel(snapshot: OwnerStateSnapshot, lease: { id: string; model?: string | null }): string | null {
  if (lease.model) return lease.model;
  for (const session of snapshot.table('agentSessions').by('providerSessionId', lease.id)) {
    if (session.endedAt) continue;
    const model = (session.adapterCapabilities as Record<string, unknown> | null)?.supervisor_model;
    if (typeof model === 'string' && model.trim()) return model.trim();
  }
  return null;
}

/**
 * Whether a scope (its live leases) requires Mythos: a Claude scope with at
 * least one lease whose model (`leaseModel`) is a Mythos model. An unknown
 * model is no requirement. Such a scope only moves to, and only launches on,
 * an account that may serve Mythos (`accountHasMythos`).
 */
export function scopeRequiresMythos(
  snapshot: OwnerStateSnapshot,
  engine: Engine | string,
  leases: readonly { id: string; model?: string | null }[],
): boolean {
  return engine === ENGINE_CLAUDE && leases.some((lease) => isMythosModel(leaseModel(snapshot, lease)));
}

/** Claude Code's 1M-context modifier; kept on the fallback so the launch keeps its window. */
const CONTEXT_SUFFIX = /\[1m\]$/i;

/**
 * The open replacement for a gated model whose gate is closed, or null when the
 * model is ungated or its gate is open. Keeps a `[1m]` suffix.
 */
export function gatedModelFallback(
  engine: Engine | string,
  model: string | null | undefined,
  entitlements: Iterable<ModelEntitlement>,
): string | null {
  const needed = modelEntitlement(engine, model);
  if (!needed || [...entitlements].includes(needed)) return null;
  return MYTHOS_FALLBACK_MODEL + (typeof model === 'string' && CONTEXT_SUFFIX.test(model.trim()) ? '[1m]' : '');
}
