import type { FastifyRequest } from 'fastify';
import { and, eq } from 'drizzle-orm';
import { hosts } from '../../../db/schema.js';
import type { RouteContext } from '../../index.js';
import type { Capability } from '../../../security/capabilities.js';
import { ownerRuntimeFor } from '../../../control-plane/state/runtime.js';
import { visibleHost } from '../../../services/internal-hosts.js';
import { readFleetEngineState } from '../../../services/engine-switch.js';
import { InsecureWindowAdminService } from '../../../services/insecure-window-admin.js';
import { makeAdminEventsWriter } from '../../../services/admin-events-writer.js';
import { createAgentPortalService } from '../../../services/agent-portal.js';
import { listQuotaStops } from '../../../services/quota-stops.js';
import { FeedbackService } from '../../../services/feedback.js';
import { RunnerProxyService, createRunnerTelemetryReader, createSeedTokenStore } from '../../../services/runner-proxy.js';
import { createRunnerValidationService, enabledProviderAccountIds } from '../../../services/runner-validation.js';
import { createPooledAuthStoreService } from '../../../services/pooled-auth-store.js';
import { createRunnerClient } from '../../../services/runner-client.js';
import { listConsoleAccounts } from '../accounts/index.js';
import { withSleepingLiveness } from '../../../services/companion/remote.js';
import {
  accessSignal,
  accountsSignal,
  resetsSignal,
  agentsSignal,
  needsYou,
  needsYouStarters,
  startersCalm,
  pageStarters,
  runnerSignal,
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
  const feedback = new FeedbackService(ctx.db, ctx.keyring);
  const runnerValidation = createRunnerValidationService({ db: ctx.db, keyring: ctx.keyring });
  const runner = new RunnerProxyService(ctx.env, log, {
    runnerValidation,
    authStore: createPooledAuthStoreService({ db: ctx.db, keyring: ctx.keyring, runnerValidation, runner: createRunnerClient({ env: ctx.env }) }),
    seedTokens: createSeedTokenStore(ctx.db),
    readTelemetry: createRunnerTelemetryReader(ctx.db),
    poolAccountIds: (engine) => enabledProviderAccountIds(ctx.db, engine),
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
      approvals: await read(can('hosts.read'), async () => (await insecure.listPending()).length),
      agents: await read(can('agent_portal.read'), async () => {
        if (!(await portal.isEnabled())) return null; // the module is off: hidden, like the Overview
        const snapshot = await portal.listAgentsSnapshot();
        return agentsSignal(await withSleepingLiveness(ctx, snapshot.sessions));
      }),
      access: await read(can('hosts.read'), async () => {
        // The same read `GET /admin/hosts/insecure` answers with (it closes a lapsed fleet window first).
        await insecure.sweepIfLapsed();
        const window = await insecure.fleetWindowState();
        const owner = ownerRuntimeFor(ctx.db);
        const rows = owner ? owner.state.snapshot().hosts.all().filter((h) => h.internalRole === null) : await ctx.db.select().from(hosts).where(and(visibleHost, eq(hosts.secure, 0)));
        const open = rows
          .filter((h) => h.secure !== 1)
          .map((h) => ({ secure: false, insecure_enabled_until: h.insecureEnabledUntil ? new Date(h.insecureEnabledUntil).toISOString() : null }));
        return accessSignal(open, { open: window.open, until: window.until ? window.until.toISOString() : null }, now);
      }),
      runner: await read(can('admin.read'), async () => runnerSignal(await runner.status(), enabled)),
      accounts: await read(can('auth.read_metadata'), async () => accountsSignal(await consoleAccounts(), enabled, can('auth.login'), now)),
      resets: await read(can('auth.read_metadata'), async () => resetsSignal(await consoleAccounts(), enabled, now)),
      stops: await read(can('agent_messaging.read'), async () => (await listQuotaStops(ctx.db, { all: false })).actionable_count),
      feedback: await read(can('feedback.read'), async () => (await feedback.summary({ host_id: null, engine: null, admin_user_id: input.userId })).open),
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
