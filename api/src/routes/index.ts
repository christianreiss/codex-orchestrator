import { registerSpeechInputRoutes } from './speech-input.js';
import { registerConnectorRoutes } from './connectors/index.js';
import { apiKillSwitch } from '../http/plugins/api-kill-switch.js';
import { SettingsService } from '../services/settings.js';
import { registerAgentRoomChatRoutes } from './agent-room-chat.js';
import { registerTransfersRoutes } from './transfers/index.js';
import { registerCommunicatorRoutes } from './communicator.js';
import { registerAgentChatRoutes } from './agent-chat.js';
import { registerHostSpawnRoutes } from './host-spawn.js';
import { registerRtkRoutes } from './rtk.js';
import { registerHousekeepingRoutes } from './session-housekeeping.js';
import { registerServerRetentionRoutes } from './server-retention.js';
import { registerEngineDestroyRoutes } from './engine-destroy.js';
import { registerCxxUpdateRoutes } from './cxx-update.js';
import { registerAdminChattyRoutes } from './admin/chatty/index.js';
import { registerAdminChatRoutes } from './admin/chat/index.js';
import { registerHostDaemonRoutes } from './host-daemon.js';
import type { FastifyInstance } from 'fastify';
import type { Database } from '../db/client.js';
import type { Env } from '../env.js';
import { Keyring } from '../security/keyring.js';

import { registerAgentReceiverRoutes } from './agent-receiver.js';
import { registerCompanionRoutes } from './companion/index.js';
import { registerWatchdogRoutes } from './watchdogs.js';
import { registerScheduleRoutes } from './schedules/index.js';
import { registerHealthRoutes } from './health.js';
import { registerStaticAdminRoutes } from './admin/pages/static.js';
import { notFoundHandler } from '../http/not-found.js';

import { registerHostApiRoutes } from './host-api/index.js';
import { registerProjectsMcpRoutes } from './projects-mcp/index.js';
import { registerWrapperV2Routes } from './wrapper-v2/index.js';

import { registerOpenAiCompatRoutes } from './v1/index.js';
import { registerAdminKeyRequestRoutes } from './admin/keys/requests.js';
import { registerAdminOpenAiKeyRoutes } from './admin/keys/openai.js';
import { registerAnthropicCompatRoutes } from './anthropic-v1/index.js';
import { registerAdminClaudeKeyRoutes } from './admin/keys/claude.js';
import { registerKimiCompatRoutes } from './kimi-v1/index.js';
import { registerGrokCompatRoutes } from './grok-v1/index.js';
import { createGatewayWiring } from '../services/gateway-backends.js';
import { registerAdminProviderKeyRoutes } from './admin/provider-keys/index.js';

import { registerAdminAuthAndUsersRoutes } from './admin-auth-users/index.js';
import { registerAdminHostsRoutes } from './admin/hosts/index.js';
import { registerAdminOverviewSettingsRoutes } from './admin-overview-settings/index.js';
import { registerAdminContentRoutes } from './admin-content/index.js';
import { registerAdminManualRoutes } from './admin/manual/index.js';
import { registerAdminMemoriesRoutes } from './admin/memories/index.js';
import { registerAdminAccountsRoutes } from './admin/accounts/index.js';
import { registerAdminAccountPaceRoutes } from './admin/accounts/pace.js';
import { registerAdminGrokRoutes } from './admin/grok/index.js';
import { registerAdminKimiRoutes } from './admin/kimi/index.js';
import { registerAdminEngineRoutes } from './admin/engines/index.js';
import { registerAdminSecretsRoutes } from './admin/secrets/index.js';
import { registerAdminGitDirectorRoutes } from './admin/git-director/index.js';
import { registerAdminTransfersRoutes } from './admin/transfers/index.js';
import { registerAdminAdvisorRoutes } from './admin/advisor/index.js';
import { registerAdminFeedbackRoutes } from './admin/feedback/index.js';
import { registerAdminWorkflowRoutes } from './admin/workflows.js';
import { registerAdminPlanRoutes } from './admin/plans.js';
import { registerAdminBrowserRoutes } from './admin/browser/index.js';
import { registerAdminCallRoutes } from './admin/calls/index.js';
import { registerAdminAgentSessionsRoutes } from './admin/agent-sessions/index.js';
import { registerAdminTopologyRoutes } from './admin/topology/index.js';
import { registerAdminTrafficRoutes } from './admin/traffic.js';
import { registerAdminWrapperRolloutRoutes } from './admin/wrapper-rollout/index.js';
import { registerAdminBoardRoutes } from './admin/board/index.js';
import { registerAgentPortalRoutes } from './agent-portal/index.js';
import { registerAgentMessagingRoutes } from './agent-messaging/index.js';
import { registerExternalClientRoutes } from './external/index.js';

/**
 * Top-level route mounter. Specific routes register before the static SPA
 * fallback so /admin/* JSON endpoints win the dispatch over index.html.
 */
export interface RouteContext {
  db: Database;
  env: Env;
  keyring: Keyring;
}

export async function registerAllRoutes(app: FastifyInstance, ctx: RouteContext): Promise<void> {
  const settings = new SettingsService(ctx.db);
  await app.register(apiKillSwitch(() => settings.getFlag('api_disabled', false)));
  await registerHealthRoutes(app, ctx);
  await registerCommunicatorRoutes(app, ctx);
  await registerHousekeepingRoutes(app, ctx);
  await registerRtkRoutes(app, ctx);
  await registerSpeechInputRoutes(app, ctx);
  await registerServerRetentionRoutes(app, ctx);
  await registerEngineDestroyRoutes(app, ctx);
  await registerCxxUpdateRoutes(app, ctx);
  await registerHostDaemonRoutes(app, ctx);
  await registerHostSpawnRoutes(app, ctx);
  await registerCompanionRoutes(app, ctx);
  await registerAgentChatRoutes(app, ctx);

  // Host-facing wrapper + auth surface
  await registerHostApiRoutes(app, ctx);
  await registerTransfersRoutes(app, ctx);
  await registerProjectsMcpRoutes(app, ctx);
  await registerWrapperV2Routes(app, ctx);
  await registerAgentPortalRoutes(app, ctx);
  await registerAgentMessagingRoutes(app, ctx);
  await registerExternalClientRoutes(app, ctx);
  await registerConnectorRoutes(app, ctx);
  registerAgentRoomChatRoutes(app, ctx);
  await registerScheduleRoutes(app, ctx);
  await registerWatchdogRoutes(app, ctx);
  await registerAgentReceiverRoutes(app, ctx);

  // OpenAI / Anthropic-shaped public APIs (envelope dispatcher selects shape).
  // One backend set for all four surfaces: each engine's bundle — Grok's
  // single auth owner included — exists once, whichever surfaces route to it.
  const gateway = createGatewayWiring(ctx, app.log);
  // The upstream forward's pooled provider connections close with the server.
  app.addHook('onClose', async () => {
    await gateway.upstream?.close();
  });
  await registerOpenAiCompatRoutes(app, ctx, { gateway });
  await registerAdminOpenAiKeyRoutes(app, ctx);
  await registerAdminKeyRequestRoutes(app, ctx);
  await registerAnthropicCompatRoutes(app, ctx, { gateway });
  await registerAdminClaudeKeyRoutes(app, ctx);
  await registerGrokCompatRoutes(app, ctx, { gateway });
  await registerKimiCompatRoutes(app, ctx, { gateway });
  // Provider keys share the forward's service and guarded agent (verification).
  await registerAdminProviderKeyRoutes(app, ctx, { upstream: gateway.upstream });

  // Admin surface
  await registerAdminAuthAndUsersRoutes(app, ctx);
  await registerAdminHostsRoutes(app, ctx);
  await registerAdminOverviewSettingsRoutes(app, ctx);
  await registerAdminContentRoutes(app, ctx);
  await registerAdminMemoriesRoutes(app, ctx);
  await registerAdminSecretsRoutes(app, ctx);
  await registerAdminAccountsRoutes(app, ctx);
  await registerAdminAccountPaceRoutes(app, ctx);
  await registerAdminGrokRoutes(app, ctx);
  await registerAdminKimiRoutes(app, ctx);
  await registerAdminEngineRoutes(app, ctx);
  await registerAdminGitDirectorRoutes(app, ctx);
  await registerAdminTransfersRoutes(app, ctx);
  await registerAdminAdvisorRoutes(app, ctx);
  await registerAdminFeedbackRoutes(app, ctx);
  await registerAdminWorkflowRoutes(app, ctx);
  await registerAdminPlanRoutes(app, ctx);
  await registerAdminBrowserRoutes(app, ctx);
  await registerAdminCallRoutes(app, ctx);
  await registerAdminAgentSessionsRoutes(app, ctx);
  await registerAdminTopologyRoutes(app, ctx);
  await registerAdminTrafficRoutes(app, ctx);
  await registerAdminWrapperRolloutRoutes(app, ctx);
  await registerAdminBoardRoutes(app, ctx);
  await registerAdminManualRoutes(app, ctx);
  await registerAdminChattyRoutes(app, ctx);
  await registerAdminChatRoutes(app, ctx);

  // SPA fallback last (catches HTML GET /admin/* that didn't match a JSON
  // route). registerStaticAdminRoutes installs its own setNotFoundHandler
  // when STATIC_ROOT is present; otherwise we install a default JSON one.
  const staticInstalled = await registerStaticAdminRoutes(app, ctx);
  if (!staticInstalled) {
    app.setNotFoundHandler(notFoundHandler);
  }
}
