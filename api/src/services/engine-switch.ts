/**
 * Fleet-wide engine master switches.
 *
 * One switch per engine turns that engine off for the whole fleet: hosts can
 * no longer launch, lease, sync or tick it, the server stops refreshing,
 * verifying and polling its accounts, and any exposed API whose *backend* is
 * that engine answers 503. Turning it back on restores everything without a
 * reinstall — nothing is deleted, host engine assignments stay as they are.
 *
 * Storage follows the `openai_api_disabled` convention: `versions` rows
 * `<engine>_engine_disabled`, where a missing row means enabled, so existing
 * installs are unaffected and no migration is needed.
 *
 * The owner answers from its committed state in memory.
 */
import {persistAuditLog} from './audit-log.js';
import { mutateOwnerState, ownerRuntimeFor } from '../control-plane/state/runtime.js';
import { suspendOwnedMessaging } from '../control-plane/state/suspension.js';
import { eq } from 'drizzle-orm';
import type { Database } from '../db/client.js';
import { hosts, versions } from '../db/schema.js';
import { wsPublisher } from '../ws/publisher.js';
import { nowIso } from '../util/timestamp.js';
import { ENGINE_LABELS, ENGINES, type Engine } from '../util/engine.js';
import { isTruthyFlagValue } from './settings.js';
import { fleetEngineConflictError, fleetEngineDisabledError, hostEnginesList, type FleetEngineState } from './host-engine-policy.js';

export {
  ALL_ENGINES_ENABLED,
  activeHostEngines,
  disabledEngines,
  type FleetEngineState,
} from './host-engine-policy.js';

export const ENGINE_DISABLED_FLAGS: Readonly<Record<Engine, string>> = Object.freeze({
  codex: 'codex_engine_disabled',
  claude: 'claude_engine_disabled',
  grok: 'grok_engine_disabled', kimi: 'kimi_engine_disabled',
});

export const ENGINE_STATE_AUDIT_ACTION = 'admin.engine.state';

export async function readFleetEngineState(db: Pick<Database, 'select'>): Promise<FleetEngineState> {
  const owner = ownerRuntimeFor(db);
  owner.assertOwner();
  const state = owner.state.snapshot();
  return Object.freeze(
    Object.fromEntries(ENGINES.map((engine) => [engine, !isTruthyFlagValue(state.setting(ENGINE_DISABLED_FLAGS[engine]))])),
  ) as FleetEngineState;
}

export async function isFleetEngineEnabled(db: Database, engine: Engine): Promise<boolean> {
  return (await readFleetEngineState(db))[engine];
}

/** Throws the fleet `engine_disabled` refusal when `engine` is switched off. */
export async function assertFleetEngineEnabled(db: Database, engine: Engine): Promise<void> {
  if (!(await readFleetEngineState(db))[engine]) throw fleetEngineDisabledError(engine);
}

/** Admin actions: throws the 409 fleet `engine_disabled` conflict when `engine` is switched off. */
export async function assertFleetEngineEnabledForAdmin(db: Database, engine: Engine): Promise<void> {
  if (!(await readFleetEngineState(db))[engine]) throw fleetEngineConflictError(engine);
}

export interface EngineStateRow {
  engine: Engine;
  label: string;
  enabled: boolean;
  updated_at: string | null;
  updated_by: string | null;
  /** Hosts that carry this engine in their assignment. */
  assigned_hosts: number;
}

/** The admin view: one row per engine with who flipped it last. */
export async function listEngineStates(db: Database): Promise<EngineStateRow[]> {
  const owner = ownerRuntimeFor(db);
  owner.assertOwner(); const state = owner.state.snapshot();
  const hostRows = state.hosts.all().filter(row => row.status === 'active' && !row.internalRole);
  return ENGINES.map(engine => {
    const flag = state.settings.get(ENGINE_DISABLED_FLAGS[engine]);
    return { engine, label: ENGINE_LABELS[engine], enabled: !isTruthyFlagValue(flag?.version), updated_at: flag?.updatedAt ?? null,
      updated_by: state.setting(`owner_engine_actor_${engine}`) || null, assigned_hosts: hostRows.filter(row => hostEnginesList(row.engines).includes(engine)).length };
  });
}

export interface EngineStateChange {
  engine: Engine;
  enabled: boolean;
  previous: boolean;
  /** Hosts whose agent-messaging runtime for this engine was suspended. */
  hosts_suspended: number;
}

/**
 * Flip one engine's master switch.
 *
 * One transaction: the flag row, a `configVersion` bump on every host so the
 * signed wrapper config (which carries `fleet_disabled_engines`) is re-baked
 * on the next refresh, the audit row, and — on disable — the same messaging
 * suspension host-level engine removal applies, for every host that carries
 * the engine. Publishing happens after commit.
 */
export async function setFleetEngineEnabled(
  db: Database,
  engine: Engine,
  enabled: boolean,
  actor: string | null,
): Promise<EngineStateChange> {
  const flag = ENGINE_DISABLED_FLAGS[engine];
  const now = nowIso();
  const owner = ownerRuntimeFor(db);
  const result = await mutateOwnerState(owner, { kind: 'engine.state.set', payload: { engine, enabled, actor }, prepare(ctx) {
    const previous = !isTruthyFlagValue(ctx.snapshot.setting(flag));
    const row = { name: flag, version: enabled ? '0' : '1', updatedAt: now };
    ctx.draft.upsert('versions', row);
    ctx.write(async tx => tx.insert(versions).values(row).onDuplicateKeyUpdate({ set: { version: row.version, updatedAt: now } }));
    let hostsSuspended = 0;
    if (previous !== enabled) {
      const actorRow = { name: `owner_engine_actor_${engine}`, version: actor ?? '', updatedAt: now };
      ctx.draft.upsert('versions', actorRow);
      ctx.write(async tx => tx.insert(versions).values(actorRow).onDuplicateKeyUpdate({ set: { version: actorRow.version, updatedAt: now } }));
      for (const host of ctx.draft.table('hosts').all()) {
        const patch = { configVersion: host.configVersion + 1, updatedAt: now };
        ctx.draft.upsert('hosts', { ...host, ...patch });
        ctx.write(async tx => tx.update(hosts).set(patch).where(eq(hosts.id, host.id)));
        if (!enabled && hostEnginesList(host.engines).includes(engine)) { suspendOwnedMessaging(ctx, host.id, 'engine_disabled', [engine], now); hostsSuspended++; }
      }
      ctx.write(async tx => persistAuditLog(tx, { hostId: null, action: ENGINE_STATE_AUDIT_ACTION, details: JSON.stringify({ engine, enabled, previous, actor, hosts_suspended: hostsSuspended }), createdAt: now }));
    }
    return { engine, enabled, previous, hosts_suspended: hostsSuspended };
  } });
  const changed = result as unknown as EngineStateChange;
  if (changed.previous !== enabled) { wsPublisher.publish('engine.state.changed', { engine, enabled }); wsPublisher.publish('settings.changed', { key: flag }); }
  return changed;
}
