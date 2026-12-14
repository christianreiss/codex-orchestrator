import { enumList } from '../../../util/enum-list.js';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { RouteContext } from '../../index.js';
import { ok } from '../../../http/reply.js';
import { publicBaseUrl } from '../../../http/proxy-trust.js';
import { createAdminAuthService } from '../../../services/admin-auth.js';
import { createAdminUsersService } from '../../../services/admin-users.js';
import { createSetupStatusService } from '../../../services/setup-status.js';
import { SETUP_WIZARD_STEPS, createSetupWizardService } from '../../../services/setup-wizard.js';
import { ENGINE_CLAUDE, ENGINE_CODEX, ENGINE_GROK, ENGINE_KIMI } from '../../../util/engine.js';

export async function registerAdminSetupRoutes(app: FastifyInstance, ctx: RouteContext): Promise<void> {
  const auth = createAdminAuthService(ctx.db, ctx.env);
  const users = createAdminUsersService(ctx.db, auth);
  const setup = createSetupStatusService(ctx.db, ctx.env, ctx.keyring);
  const wizard = createSetupWizardService(ctx.db);

  // Public only while the installation is unclaimed. Naming app.requireAdmin
  // in this alias also keeps the repo-wide admin-route guard audit honest.
  const requireAdminAfterSetup = async (req: FastifyRequest): Promise<void> => {
    if ((await auth.countUsers()) === 0) return;
    await (app.requireAdmin as unknown as (
      request: FastifyRequest,
      reply: unknown,
      done: (error?: Error) => void,
    ) => Promise<void>)(req, undefined, () => undefined);
  };

  app.get('/admin/setup/status', { preHandler: [requireAdminAfterSetup] }, async (req: FastifyRequest) => {
    const status = await setup.status(publicBaseUrl(req, undefined));
    return ok(status);
  });

  /**
   * "Check again" on the Infrastructure step: probe the auth runner's
   * `/health` now and answer with the refreshed status (SETUP-01). It reads
   * the runner only and never verifies a credential. Same guard as status,
   * because the step runs before an owner exists; concurrent calls share one
   * probe.
   */
  app.post('/admin/setup/runner-health', { preHandler: [requireAdminAfterSetup] }, async (req: FastifyRequest) => {
    return ok(await setup.probeRunner(publicBaseUrl(req, undefined)));
  });

  const ownerSchema = z.object({
    name: z.string(),
    username: z.string(),
    email: z.string(),
    password: z.string(),
  }).strict();

  app.post('/admin/setup/owner', { preHandler: [requireAdminAfterSetup] }, async (req, reply) => {
    const body = ownerSchema.parse((req.body ?? {}) as Record<string, unknown>);
    const user = await users.createFirstOwner(body);
    const session = await auth.createSession(
      (await auth.findUserById(user.id))!,
      req.clientIp ?? null,
      typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'] : null,
      'admin.setup.owner',
    );
    auth.applySessionCookie(reply, session.token, session.expires_at);
    return ok({ user: session.user, expires_at: session.expires_at });
  });

  /**
   * Wizard progress only. Every question the wizard asks is answered against
   * the endpoint that owns it — model defaults, module switches, host
   * registration — so this pair records nothing but where the operator is and
   * whether they are finished.
   *
   * Same guard as the two routes above: public while the installation is
   * unclaimed, because the wizard starts before an owner exists and wants to
   * record its position from step one.
   */
  const wizardSchema = z
    .object({
      last_step: z.enum(SETUP_WIZARD_STEPS).optional(),
      engines: enumList([ENGINE_CODEX, ENGINE_CLAUDE, ENGINE_GROK, ENGINE_KIMI]).optional(),
      completed: z.boolean().optional(),
      dismissed: z.boolean().optional(),
    })
    .strict();

  app.get('/admin/setup/wizard', { preHandler: [requireAdminAfterSetup] }, async () => {
    return ok(await wizard.get());
  });

  app.post('/admin/setup/wizard', { preHandler: [requireAdminAfterSetup] }, async (req) => {
    const body = wizardSchema.parse(req.body ?? {});
    return ok(await wizard.update(body));
  });
}
