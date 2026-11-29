import type { FastifyInstance } from 'fastify';
import type { Database } from '../db/client.js';
import { startOwnerWorker } from './owner-worker.js';
import { requireOwnerMaintenanceCommands } from './owner-maintenance.js';
import { claudeUsageReadObligations } from './provider-obligations.js';

/** A Claude window's reset plus the grace, with no newer reading, drives one server read. */
export function startClaudeUsageReadWorker(app: FastifyInstance, db: Database): void {
  const commands = requireOwnerMaintenanceCommands(db);
  startOwnerWorker(app, db, {
    name: 'claude-usage-read',
    tables: ['versions', 'providerAccounts', 'claudeUsageSnapshots'],
    select: claudeUsageReadObligations,
    run: (obligation) => commands.run('claude-usage', obligation),
    error: (error) => app.log.warn({ err: error }, 'owner Claude usage read failed'),
  });
}
