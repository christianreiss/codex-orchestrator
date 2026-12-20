import type { FastifyInstance } from 'fastify';
import type { Database } from '../db/client.js';
import { startOwnerWorker } from './owner-worker.js';
import { requireOwnerMaintenanceCommands } from './owner-maintenance.js';
import { claudeModelAccessObligations, claudeUsageReadObligations } from './provider-obligations.js';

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
  // A new canonical head (login or refreshed token) drives one model-list read: automatic CVP detection.
  startOwnerWorker(app, db, {
    name: 'claude-model-access',
    tables: ['versions', 'providerAccounts'],
    select: claudeModelAccessObligations,
    run: (obligation) => commands.run('claude-model-access', obligation),
    error: (error) => app.log.warn({ err: error }, 'owner Claude model-list read failed'),
  });
}
