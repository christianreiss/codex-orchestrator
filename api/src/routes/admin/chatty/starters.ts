import type { FastifyRequest } from 'fastify';
import type { RouteContext } from '../../index.js';
import type { Capability } from '../../../security/capabilities.js';
import { readFleetEngineState } from '../../../services/engine-switch.js';
import { InsecureWindowAdminService } from '../../../services/insecure-window-admin.js';
import { makeAdminEventsWriter } from '../../../services/admin-events-writer.js';
import { createAgentPortalService } from '../../../services/agent-portal.js';
import { listQuotaStops } from '../../../services/quota-stops.js';
import { RunnerProxyService, createAccountLabelReader, createRunnerTelemetryReader, createSeedTokenStore } from '../../../services/runner-proxy.js';
import { createRunnerValidationService, enabledProviderAccountIds } from '../../../services/runner-validation.js';
import { createPooledAuthStoreService } from '../../../services/pooled-auth-store.js';
import { createRunnerClient } from '../../../services/runner-client.js';
import { listConsoleAccounts } from '../accounts/index.js';
import { withSleepingLiveness } from '../../../services/companion/remote.js';
import { countNeedsFreshStart } from '../../../services/agent-messaging/fresh-start-queue.js';
import { SchedulesService } from '../../../services/schedules.js';
import { SettingsService } from '../../../services/settings.js';
import { ApiKeyRequestsService } from '../../../services/api-key-requests.js';
import { OpenAiKeyService } from '../../../services/openai-keys.js';
import { ENGINES } from '../../../util/engine.js';
import { toAdminApiKey } from '../keys/gateway-keys.js';
import { ownerRuntimeFor } from '../../../control-plane/state/runtime.js';
import { needsYouQuestionCount } from '../../../services/board/questions/inbox.js';
import { PROJECT_BOARD_ENABLED_FLAG } from '../../../services/board/module.js';
import {
  accountsSignal,
  approvalsSignal,
  keysSignal,
  resetsSignal,
  agentsSignal,
  needsYou,
  needsYouStarters,
  startersCalm,
  pageStarters,
  runnerSignal,
  NEEDS_YOU_ACTION,
  type NeedsYouId,
  type NeedsYouInput,
  type Source,
} from '../../../services/chatty/needs-you.js';

/**
 * `GET /admin/chatty/starters`: the empty state's "Needs you" starters, from the
 * same rows and rules as the Overview's Needs-you list, each gated by the read
 * capability the Overview uses for it. A source that fails is named, never zero.
 */
export function createStartersReader(ctx: RouteContext, log: FastifyRequest['log'] | undefined) {
  const insecure = new InsecureWindowAdminService({ db: ctx.db, env: ctx.env, events: makeAdminEventsWriter(ctx.db) });
  const portal = createAgentPortalService(ctx.db, ctx.env, ctx.keyring);
  const runnerValidation = createRunnerValidationService({ db: ctx.db, keyring: ctx.keyring });
  const runner = new RunnerProxyService(ctx.env, log, {
    runnerValidation,
    authStore: createPooledAuthStoreService({ db: ctx.db, keyring: ctx.keyring, runnerValidation, runner: createRunnerClient({ env: ctx.env }) }),
    seedTokens: createSeedTokenStore(ctx.db),
    readTelemetry: createRunnerTelemetryReader(ctx.db),
    poolAccountIds: (engine) => enabledProviderAccountIds(ctx.db, engine),
    accountLabel: createAccountLabelReader(ctx.db),
  });
  async function read<T>(allowed: boolean, fn: () => Promise<T | null>): Promise<Source<T>> {
    if (!allowed) return { status: 'hidden' };
    try {
      const value = await fn();
      return value === null ? { status: 'hidden' } : { status: 'ok', value };
    } catch {
      return { status: 'error' };
    }
  }
  return async (input: { can: (capability: Capability) => boolean; userId: number; page?: string; kind?: string }) => {
    const { can } = input;
    const now = Date.now();
    const fleet = await readFleetEngineState(ctx.db);
    const enabled = (Object.keys(fleet) as Array<keyof typeof fleet>).filter((engine) => fleet[engine]);
    // Accounts and banked resets read the same listing once.
    let listing: ReturnType<typeof listConsoleAccounts> | null = null;
    const consoleAccounts = () => (listing ??= listConsoleAccounts(ctx));
    const sources: NeedsYouInput = {
      approvals: await read(can('hosts.read'), async () => approvalsSignal(await insecure.listPending(), now)),
      agents: await read(can('agent_portal.read'), async () => {
        if (!(await portal.isEnabled())) return null; // the module is off: hidden, like the Overview
        const snapshot = await portal.listAgentsSnapshot();
        return agentsSignal(await withSleepingLiveness(ctx, snapshot.sessions));
      }),
      runner: await read(can('admin.read'), async () => runnerSignal(await runner.status(), enabled)),
      accounts: await read(can('auth.read_metadata'), async () => accountsSignal(await consoleAccounts(), enabled, can('auth.login'), now)),
      // The rows of the four key lists, as the Overview reads them.
      keys: await read(can('auth.read_metadata'), async () => {
        const keys = new OpenAiKeyService({ db: ctx.db });
        return keysSignal((await Promise.all(ENGINES.map((engine) => keys.listByEngine(engine)))).flat().map(toAdminApiKey), now);
      }),
      keyRequests: await read(can('auth.read_metadata'), async () => new ApiKeyRequestsService({ db: ctx.db, keyring: ctx.keyring }).listPending(now).length),
      resets: await read(can('auth.read_metadata'), async () => resetsSignal(await consoleAccounts(), enabled)),
      stops: await read(can('agent_messaging.read'), async () => (await listQuotaStops(ctx.db, { all: false })).actionable_count),
      // Only for an operator who may release them (D-12), as on the Overview.
      freshStarts: await read(can('agent_messaging.read') && can('agent_messaging.manage'), async () => countNeedsFreshStart(ctx.db)),
      wakes: await read(can('agent_messaging.read') && can('agent_messaging.manage'), async () => (await new SchedulesService(ctx.db, ctx.keyring).list({ limit: 1 })).needs_operator),
      // Board questions and decision points waiting for this operator (N5), as the Overview reads them;
      // hidden while the board is switched off.
      questions: await read(can('projects.read') && can('projects.participate'), async () => {
        if (!(await new SettingsService(ctx.db).getFlag(PROJECT_BOARD_ENABLED_FLAG, false))) return null;
        return needsYouQuestionCount(ownerRuntimeFor(ctx.db).state.snapshot(), input.userId);
      }),
      // A starter is a call to action: only for what this operator may act on (D-8).
      act: Object.fromEntries((Object.keys(NEEDS_YOU_ACTION) as NeedsYouId[]).map((id) => [id, can(NEEDS_YOU_ACTION[id])])),
    };
    const state = needsYou(sources);
    return {
      needs_you: needsYouStarters(state),
      failed: state.failed.map((f) => f.label),
      calm: startersCalm(state, sources),
      page: pageStarters(input.page, input.kind),
    };
  };
}
