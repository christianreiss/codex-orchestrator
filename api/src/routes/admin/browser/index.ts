import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { RouteContext } from '../../index.js';
import { browserService, parseBrowserInput } from '../../../services/browser.js';
import { registerBrowserDisplay } from './display.js';

/**
 * The built-in browser in the console (docs/browser.md).
 *
 * `admin.read` sees whether it works. Everything that shows or moves the
 * screen, names open pages or changes where the browser is needs
 * `browser.control`: whoever holds the screen holds every login in it.
 */
export async function registerAdminBrowserRoutes(app: FastifyInstance, ctx: RouteContext) {
  const browser = browserService(ctx);
  const user = (req: FastifyRequest) => req.admin!.user.id;
  const id = (req: FastifyRequest) => (req.params as { id: string }).id;

  app.get('/admin/browser/state', { preHandler: app.requireAdmin }, async (req) => {
    const control = await app.assertCapability(req, 'browser.control').then(() => true, () => false);
    return control ? browser.adminState() : browser.publicState();
  });
  app.put('/admin/browser/state', { preHandler: app.requireAdmin }, (req) => browser.setState(req.body, user(req)));
  app.get('/admin/browser/tasks', { preHandler: app.requireAdmin }, () => browser.adminTasks());
  app.post('/admin/browser/tasks/:id/close', { preHandler: app.requireAdmin }, (req) => browser.adminCloseTask(id(req), user(req)));
  app.post('/admin/browser/takeovers', { preHandler: app.requireAdmin }, (req) =>
    browser.startTakeover(parseBrowserInput(z.strictObject({ tab_id: z.number().int().positive() }), req.body).tab_id, user(req)));
  app.post('/admin/browser/takeovers/:id/release', { preHandler: app.requireAdmin }, (req) => browser.releaseTakeover(id(req), user(req)));

  await registerBrowserDisplay(app, ctx, browser);
}
