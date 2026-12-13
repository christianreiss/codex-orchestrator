import type { FastifyInstance } from 'fastify';
import type { Database } from '../db/client.js';
import { startOwnerWorker } from './owner-worker.js';
import { requireOwnerMaintenanceCommands } from './owner-maintenance.js';
import { skillSourceObligations } from './provider-obligations.js';

export function startMattPocockSkillsWorker(app: FastifyInstance, db: Database): void {
  const commands = requireOwnerMaintenanceCommands(db);
  startOwnerWorker(app, db, {
    name: 'skill-source', tables: ['versions'], select: skillSourceObligations,
    run: obligation => commands.run('skill-source', obligation),
    error: error => app.log.warn({ err: error }, 'owner skill source refresh failed'),
  });
}
