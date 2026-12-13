import { ownerRuntimeFor } from '../../control-plane/state/runtime.js';
import { flushAuthCalls } from './owner.js';
import { ProviderAccountsService } from '../../services/provider-accounts.js';
import { AccountSwitchService } from '../../services/account-switch.js';
import { accountProverFor } from '../../services/account-live-proof.js';
import { createPooledAuthStoreService as createCanonicalAuthStoreService } from '../../services/pooled-auth-store.js';
import { type FastifyInstance } from 'fastify';
import { join, resolve } from 'node:path';
import { type RouteContext } from '../index.js';
import { ClientVersionsService } from '../../services/client-versions.js';
import { createHostAuthService } from '../../services/host-auth.js';
import { createInsecureWindowService } from '../../services/insecure-window.js';
import { SettingsService } from '../../services/settings.js';
import { createVersionSnapshotService } from '../../services/version-snapshot.js';
import { createRunnerValidationService } from '../../services/runner-validation.js';
import { createRunnerClient } from '../../services/runner-client.js';
import { createWrapperBinRegistry } from '../../services/wrapper-bin-registry.js';
import { createRequestVersions } from './request-versions.js';
import { createSessionExtras, createWithPoolExtras, registerPoolRoutes } from './pool.js';
import { type AuthRoutesCore } from './core.js';
import { registerSessionRoutes } from './sessions.js';
import { registerAuthProbeRoute } from './probe.js';
import { registerSwitchRoutes } from './switch.js';
import { registerUninstallRoutes } from './uninstall.js';
import { registerSyncRoutes } from './sync.js';
import { registerReportRoutes } from './reports.js';

// Kept here for callers that import these through the route module.
export { readQuotaControls } from '../../services/auth-quota-view.js';
export { switchCommitShape } from './switch.js';

/**
 * Registers the wrapper-facing /auth (+ /sync/*) routes. The legacy PHP
 * AuthService is split across:
 *   - host-auth         (validate API key → host row)
 *   - insecure-window   (sliding window + grace + approval)
 *   - runner-validation (canonical payload + digest)
 *   - host-sync         (sync envelope content)
 *   - version-snapshot  (versions block)
 *
 * /auth is the wrapper's "what's the latest canonical auth blob" probe;
 * `command=retrieve` (default) compares the host's submitted digest to the
 * canonical one; `command=store` accepts an upload and (if the runner is
 * configured) verifies it before persisting.
 */
export async function registerAuthRoutes(app: FastifyInstance, ctx: RouteContext): Promise<void> {
  app.addHook('onClose', async () => {
    const owner = ownerRuntimeFor(ctx.db);
    await flushAuthCalls(owner);
  });
  const insecure = createInsecureWindowService({ db: ctx.db, env: ctx.env });
  const hostAuth = createHostAuthService({ db: ctx.db, env: ctx.env, insecure });
  const clientVersions = new ClientVersionsService(new SettingsService(ctx.db), app.log);
  const versions = createVersionSnapshotService({
    db: ctx.db,
    installationId: ctx.env.INSTALLATION_ID ?? null,
    refreshLatestClientVersion: async (engine) => {
      await clientVersions.availableClientVersion(false, engine);
    },
  });
  const binRoot = ctx.env.DATA_ROOT
    ? join(ctx.env.DATA_ROOT, 'wrapper', 'v2', 'bin')
    : resolve(import.meta.dirname, '..', '..', '..', '..', 'storage', 'wrapper', 'v2', 'bin');
  const binaries = createWrapperBinRegistry({ binRoot });
  const requestVersions = createRequestVersions(ctx, versions, binaries);
  const runnerValidation = createRunnerValidationService({ db: ctx.db, keyring: ctx.keyring });
  const runner = createRunnerClient({ env: ctx.env });
  const authStore = createCanonicalAuthStoreService({
    db: ctx.db,
    keyring: ctx.keyring,
    runnerValidation,
    runner,
  });

  const accounts = new ProviderAccountsService(ctx.db, ctx.keyring);
  // Explicit host and agent requests prove an unproven target live first.
  const switches = new AccountSwitchService(ctx.db, ctx.keyring, { prover: accountProverFor(ctx) });
  const sessionExtras = createSessionExtras(switches);
  const withPoolExtras = createWithPoolExtras(switches, sessionExtras);
  const core: AuthRoutesCore = {
    app, ctx, insecure, hostAuth, versions, requestVersions, runnerValidation, runner, authStore,
    accounts, switches, sessionExtras, withPoolExtras,
  };
  registerSessionRoutes(core);
  registerAuthProbeRoute(core);
  registerPoolRoutes(core);
  registerSwitchRoutes(core);
  registerUninstallRoutes(core);
  registerSyncRoutes(core);
  registerReportRoutes(core);
}
