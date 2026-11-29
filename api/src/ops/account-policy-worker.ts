import type { FastifyInstance } from 'fastify';
import type { Database } from '../db/client.js';
import type { Keyring } from '../security/keyring.js';
import { startOwnerWorker } from './owner-worker.js';
import { dependencyRevision } from './schedule-obligations.js';
import { AccountSwitchService } from '../services/account-switch.js';
import { liveSwitchEnginesFrom } from '../services/account-policy.js';
import { requireOwnerRuntime } from '../control-plane/state/runtime.js';
import { reapAbandonedProviders } from '../control-plane/streams/provider-leases.js';
import { anyOwnedDrain } from '../services/account-drain/store.js';
import { ENGINES } from '../util/engine.js';

const EVALUATE_EVERY_MS = 60_000;
/** Never sooner than this, however close a pause deadline is. */
const PAUSE_LOOK_AGAIN_MIN_MS = 1_000;

/**
 * Applies the automatic account distribution policy to running scopes. Usage
 * reports trigger an immediate pass; this worker covers dwell expiry, policy
 * changes and accounts that stop being usable. Every pass first removes the
 * leases of wrappers that are gone, so the policy only moves scopes that live.
 * An account drain (any engine) keeps it running too: its end is latched from
 * the readings even when no session runs.
 */
export function startAccountPolicyWorker(app: FastifyInstance, db: Database, keyring: Keyring): void {
  const switches = new AccountSwitchService(db, keyring);
  const tables = ['versions', 'providerAccounts', 'providerAccountSessions', 'claudeUsageSnapshots', 'chatgptUsageSnapshots', 'kimiUsageSnapshots'] as const;
  startOwnerWorker(app, db, {
    name: 'account-policy',
    tables,
    select(snapshot, now) {
      // Claude always; another engine once its live switching is on.
      const engines = liveSwitchEnginesFrom((key) => snapshot.setting(key));
      const live = snapshot
        .table('providerAccountSessions')
        .all()
        .some((r) => engines.has(r.engine as never) && r.hostId > 0 && (r.ownershipMode === 'connection' || Date.parse(r.expiresAt) > now));
      return live || anyOwnedDrain(snapshot.settings) ? [{ key: 'account-policy', revision: dependencyRevision(snapshot, tables), dueAt: 0 }] : [];
    },
    async run() {
      const owner = requireOwnerRuntime(db);
      const engines = liveSwitchEnginesFrom((key) => owner.state.snapshot().setting(key));
      // A wrapper that was killed never released its lease. Until it is gone it
      // pins its scope to the account and counts as a live session here.
      try {
        const reaped = await reapAbandonedProviders(owner, engines);
        if (reaped.length) app.log.info({ leases: reaped.length }, 'abandoned provider leases removed');
      } catch (err) {
        app.log.warn({ err }, 'abandoned provider leases not removed');
      }
      // Engines without live switching return after latching their drains.
      for (const engine of ENGINES) await switches.evaluate(engine);
      // A pause round ends at its deadline and a waiting switch becomes due
      // for one at a known time: look again then, not a minute later.
      let retryAt = Date.now() + EVALUATE_EVERY_MS;
      for (const engine of engines) {
        const next = switches.pauseNextAt(engine);
        if (next > 0) retryAt = Math.min(retryAt, Math.max(next, Date.now() + PAUSE_LOOK_AGAIN_MIN_MS));
      }
      return { retryAt };
    },
    error: (error) => app.log.warn({ err: error }, 'account policy evaluation failed'),
  });
}
