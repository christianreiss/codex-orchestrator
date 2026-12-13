/** `DELETE /auth`: host uninstall. */
import { ownerRuntimeFor } from '../../control-plane/state/runtime.js';
import { uninstallOwnedHost } from './owner.js';
import { ValidationError } from '../../http/errors.js';
import { isEngine, type Engine } from '../../util/engine.js';
import { type AuthRoutesCore } from './core.js';

export function registerUninstallRoutes(core: AuthRoutesCore): void {
  const { app, ctx, hostAuth } = core;
  // DELETE /auth — host uninstall.
  app.delete('/auth', { config: { ownerResponse: 'committed-action' } }, async (req) => {
    const host = await hostAuth.authenticate(req);
    const query = req.query as { force?: string; engine?: string };
    const force = query.force === '1';
    const explicitEngine = typeof query.engine === 'string' && query.engine.trim() !== '';
    const owner = ownerRuntimeFor(ctx.db);
    const requested = explicitEngine ? query.engine!.trim().toLowerCase() : undefined;
    if (requested && !isEngine(requested))
      throw new ValidationError('engine must be "codex", "claude", "grok" or "kimi"', { param: 'engine' });
    return uninstallOwnedHost(owner, host, requested as Engine | undefined, force);
  });
}
