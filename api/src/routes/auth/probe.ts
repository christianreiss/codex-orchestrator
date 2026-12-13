/** `POST /auth`: the wrapper's retrieve/store probe. */
import { assertHostEngineEnabled } from '../../services/host-engine-policy.js';
import { readFleetEngineState } from '../../services/engine-switch.js';
import { resolveAuthRequestEngine } from './engine-resolution.js';
import { readPayload, normalizeCommand, assertApiNotDisabled, maybeEnforceInsecure, unattendedRequest, enforceAccountSession } from './shared.js';
import { handleRetrieve } from './retrieve.js';
import { handleStore } from './store.js';
import { type AuthRoutesCore } from './core.js';

export function registerAuthProbeRoute(core: AuthRoutesCore): void {
  const { app, ctx, insecure, hostAuth, versions, requestVersions, runnerValidation, authStore, accounts, withPoolExtras } = core;
  // POST /auth — primary wrapper probe.
  app.post('/auth', async (req) => {
    await assertApiNotDisabled(versions);
    const host = await hostAuth.authenticate(req);
    const payload = readPayload(req.body);
    const engine = resolveAuthRequestEngine(req, payload);
    assertHostEngineEnabled(host, engine, await readFleetEngineState(ctx.db));
    await enforceAccountSession(accounts, host.id, engine, payload);
    const command = normalizeCommand(payload.command);
    const enforcedHost = await maybeEnforceInsecure(insecure, host, command, req.clientIp, unattendedRequest(req));
    const projectedVersions = requestVersions(req, enforcedHost);

    const result =
      command === 'retrieve'
        ? await handleRetrieve(app, ctx, enforcedHost, payload, engine, runnerValidation, projectedVersions, authStore)
        : await handleStore(app, ctx, enforcedHost, payload, engine, authStore, projectedVersions);
    return withPoolExtras(result, enforcedHost.id, engine, payload.session_id);
  });
}
