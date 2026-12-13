import type { Database } from '../db/client.js';
import type { Env } from '../env.js';
import type { FastifyInstance } from 'fastify';
import { startOwnerWorker } from './owner-worker.js';
import { requireOwnerMaintenanceCommands } from './owner-maintenance.js';
import { chatGptUsageObligations } from './provider-obligations.js';

export const DEFAULT_CHATGPT_USAGE_CRON_INTERVAL_SECONDS = 900;

export function resolveChatGptUsageWorkerIntervalSeconds(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return DEFAULT_CHATGPT_USAGE_CRON_INTERVAL_SECONDS;
  }
  return Math.max(30, Math.trunc(value));
}

/** Provider refresh belongs to the sole API owner; no independent database writer. */
export function startChatGptUsageWorker(app: FastifyInstance, db: Database, env: Env): void {
  const commands = requireOwnerMaintenanceCommands(db);
  const intervalMs = resolveChatGptUsageWorkerIntervalSeconds(env.CHATGPT_USAGE_CRON_INTERVAL) * 1000;
  startOwnerWorker(app, db, {
    name: 'chatgpt-usage', tables: ['versions', 'providerAccounts', 'authCanonicalHeads', 'chatgptUsageSnapshots'],
    select: snapshot => chatGptUsageObligations(snapshot, intervalMs),
    run: obligation => commands.run('chatgpt-usage', obligation),
    error: error => app.log.warn({ err: error }, 'owner ChatGPT usage request failed'),
  });
}
