import { ProviderAccountsService } from '../../services/provider-accounts.js';
import { AccountSwitchService } from '../../services/account-switch.js';
import { createPooledAuthStoreService as createCanonicalAuthStoreService } from '../../services/pooled-auth-store.js';
import { type FastifyInstance } from 'fastify';
import { type RouteContext } from '../index.js';
import { createHostAuthService } from '../../services/host-auth.js';
import { createInsecureWindowService } from '../../services/insecure-window.js';
import { createVersionSnapshotService } from '../../services/version-snapshot.js';
import { createRunnerValidationService } from '../../services/runner-validation.js';
import { createRunnerClient } from '../../services/runner-client.js';
import { createRequestVersions } from './request-versions.js';
import { createSessionExtras, createWithPoolExtras } from './pool.js';

/** What the `/auth` route modules share: the services `registerAuthRoutes` builds once. */
export interface AuthRoutesCore {
  app: FastifyInstance;
  ctx: RouteContext;
  insecure: ReturnType<typeof createInsecureWindowService>;
  hostAuth: ReturnType<typeof createHostAuthService>;
  versions: ReturnType<typeof createVersionSnapshotService>;
  requestVersions: ReturnType<typeof createRequestVersions>;
  runnerValidation: ReturnType<typeof createRunnerValidationService>;
  runner: ReturnType<typeof createRunnerClient>;
  authStore: ReturnType<typeof createCanonicalAuthStoreService>;
  accounts: ProviderAccountsService;
  switches: AccountSwitchService;
  sessionExtras: ReturnType<typeof createSessionExtras>;
  withPoolExtras: ReturnType<typeof createWithPoolExtras>;
}
