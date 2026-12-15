/**
 * POST /host/cxx-update/report — a host's cxx reports the phase of the
 * self-update it is running (`services/cxx-update.ts`). Best-effort on the
 * host: cxx never waits for or fails on the answer.
 */
import type { FastifyInstance } from 'fastify';
import type { RouteContext } from './index.js';
import { createHostAuthService } from '../services/host-auth.js';
import { createInsecureWindowService } from '../services/insecure-window.js';
import { SettingsService } from '../services/settings.js';
import { recordCxxUpdateReport, validateCxxUpdateReport } from '../services/cxx-update.js';

export async function registerCxxUpdateRoutes(app: FastifyInstance, ctx: RouteContext): Promise<void> {
  const settings = new SettingsService(ctx.db);
  const auth = createHostAuthService({ db: ctx.db, env: ctx.env, insecure: createInsecureWindowService({ db: ctx.db, env: ctx.env }) });
  app.post('/host/cxx-update/report', async (req) => {
    const host = await auth.authenticate(req);
    return recordCxxUpdateReport(settings, host, validateCxxUpdateReport(req.body));
  });
}
