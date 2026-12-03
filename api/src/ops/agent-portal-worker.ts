import { communicatorRegistry } from '../services/topology/communicator-registry.js';
import { requireOwnerRuntime } from '../control-plane/state/runtime.js';
import { awaitHostReconnects, hostListenerReady, hostPruneGrace } from '../services/host-pruning.js';
import { checkpointConnectedHost, reconcileHostTransport } from '../services/host-lifecycle.js';
import { hostActivity } from '../control-plane/state/host-activity.js';
import type { FastifyInstance } from 'fastify';
import type { Database } from '../db/client.js';
import type { Env } from '../env.js';
import type { Keyring } from '../security/keyring.js';
import { startOwnerWorker } from './owner-worker.js';
import { requireOwnerMaintenanceCommands } from './owner-maintenance.js';
import { PORTAL_MAINTENANCE_TABLES, portalObligations } from './portal-obligations.js';

export function startAgentPortalWorker(
  app: FastifyInstance,
  db: Database,
  _env: Env,
  _keyring: Keyring,
): void {
  const commands = requireOwnerMaintenanceCommands(db);
  const owner = requireOwnerRuntime(db);
  awaitHostReconnects(owner);
  let wakeListener: (() => void) | undefined;
  app.addHook('onListen', async () => {
    hostListenerReady(owner);
    wakeListener?.();
  });
  // Forces the startup readiness invariant even when the fleet is empty.
  commands.retention.obligations();
  startOwnerWorker(app, db, {
    name: 'portal-retention',
    tables: PORTAL_MAINTENANCE_TABLES,
    select: (snapshot) => [
      ...portalObligations(snapshot, commands.facts, hostPruneGrace(owner), (id) =>
        hostActivity(owner, id),
      ),
      ...commands.retention.obligations(),
    ],
    subscribe(wake) {
      wakeListener = wake;
      const connections = communicatorRegistry.subscribeLifecycle(wake);
      const facts = commands.subscribeFacts(wake);
      const retention = commands.retention.subscribe(wake);
      return () => {
        wakeListener = undefined;
        connections();
        facts();
        retention();
      };
    },
    run: async (work) => {
      if (work.key.startsWith('host:transport:')) {
        await reconcileHostTransport(owner, Number(work.key.slice('host:transport:'.length)));
      } else if (work.key.startsWith('host:checkpoint:')) {
        await checkpointConnectedHost(db, Number(work.key.slice('host:checkpoint:'.length)));
      } else return commands.run('portal-retention', work);
      return { observed: true };
    },
    error: (error) => app.log.error({ err: error }, 'owner portal/history retention failed'),
  });
}
