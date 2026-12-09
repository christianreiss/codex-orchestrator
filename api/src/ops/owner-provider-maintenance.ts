import type { FastifyInstance } from 'fastify';
import type { RouteContext } from '../routes/index.js';
import { addOwnerResponseProof, requireOwnerRuntime } from '../control-plane/state/runtime.js';
import { ownerPresence } from '../control-plane/presence.js';
import { createRunnerValidationService } from '../services/runner-validation.js';
import { createCanonicalAuthStoreService } from '../services/canonical-auth-store.js';
import { createRunnerClient } from '../services/runner-client.js';
import { writeRunnerTelemetry } from '../services/runner-telemetry.js';
import { quotaSnapshot } from '../services/quota-observation.js';
import { SERVER_ADDRESS_ID } from '../services/agent-messaging/groups.js';
import { AgentMessagingService } from '../services/agent-messaging.js';
import { isEngine, type Engine } from '../util/engine.js';
import { isTruthyFlagValue } from '../services/settings.js';
import {
  probeBackoffSeconds,
  runAuthVerificationWorkerTick,
  type AuthProbeScheduleMemory,
} from './auth-verification-worker.js';
import { quotaNoticeId, quotaNoticeContent } from './quota-worker.js';
import { AccountSwitchService } from '../services/account-switch.js';
import type { OwnerMaintenanceHandler } from './owner-maintenance-handlers.js';
import { OWNER_WORK_RETRY_MS } from './owner-worker.js';

/** Provider I/O only for a changed input or an actual verification deadline. */
export function createOwnerProviderMaintenance(
  app: FastifyInstance,
  ctx: RouteContext,
): {
  'auth-verification': OwnerMaintenanceHandler;
  'quota-notices': OwnerMaintenanceHandler;
} {
  const runtime = requireOwnerRuntime(ctx.db);
  const runner = createRunnerClient({ env: ctx.env });
  const validation = createRunnerValidationService({ db: ctx.db, keyring: ctx.keyring });
  const authStore = createCanonicalAuthStoreService({
    db: ctx.db,
    keyring: ctx.keyring,
    runner,
    runnerValidation: validation,
  });
  const memory = new Map<string, AuthProbeScheduleMemory>();
  const bus = new AgentMessagingService(ctx.db, ctx.env, ctx.keyring);
  // Positive-only hints are safe to evict: after eviction or owner restart the durable id wins.
  const delivered = new Set<string>();
  const switches = new AccountSwitchService(ctx.db, ctx.keyring);
  const ttlSeconds = Math.max(1, Number(ctx.env.AUTH_RUNNER_VERIFY_TTL_SECONDS ?? 900));
  const maxIntervalSeconds = Math.max(
    ttlSeconds,
    Number(ctx.env.AUTH_RUNNER_VERIFY_MAX_INTERVAL_SECONDS ?? 21600),
  );
  return {
    async 'auth-verification'(work) {
      const scope = work.key.slice(work.key.indexOf(':') + 1);
      const state = runtime.state.snapshot();
      const account = /^\d+$/.test(scope) ? state.accounts.get(Number(scope)) : undefined;
      const engine = account?.engine ?? scope;
      if (
        !isEngine(engine) ||
        isTruthyFlagValue(state.setting(`${engine}_engine_disabled`)) ||
        (account && (account.state !== 'enabled' || account.mergedIntoAccountId))
      )
        return { observed: true };
      const scheduleMemory =
        memory.get(scope) ?? new Map<Engine, import('./auth-verification-worker.js').AuthProbeAttempt>();
      memory.set(scope, scheduleMemory);
      await runAuthVerificationWorkerTick({
        runnerValidation: {
          ...validation,
          resolveCanonicalPayload: (current) => validation.resolveCanonicalPayload(current, account?.id),
          resolvePendingQuarantine: (current) => validation.resolvePendingQuarantine!(current, account?.id),
        },
        authStore,
        ttlSeconds,
        maxIntervalSeconds,
        reason: 'interval',
        scheduleMemory,
        engines: [engine],
        log: app.log,
        telemetry: { write: (engine, status, at) => writeRunnerTelemetry(ctx.db, engine, status, at) },
      });
      const attempt = scheduleMemory.get(engine);
      if (attempt) {
        const remaining =
          attempt.lastAttemptMs +
          probeBackoffSeconds(attempt.attempts, ttlSeconds, maxIntervalSeconds) * 1000 +
          1 - Date.now();
        // A slow attempt or skipped probe can leave an elapsed attempt deadline.
        // Reconcile after the existing recovery bound; never spin at 1ms or
        // forget a pending retry that has no persisted future probe obligation.
        return { retryAfterMs: remaining <= 0 ? OWNER_WORK_RETRY_MS : remaining };
      }
      return { observed: true };
    },
    async 'quota-notices'(work) {
      const snapshot = runtime.state.snapshot(),
        session = snapshot.sessions.get(work.key);
      if (
        !isTruthyFlagValue(snapshot.setting('agent_messaging_enabled')) ||
        !session ||
        session.status !== 'active' ||
        session.endedAt ||
        !session.providerAccountId ||
        !session.agentBusAddressId ||
        !isEngine(session.engine) ||
        isTruthyFlagValue(snapshot.setting(`${session.engine}_engine_disabled`))
      )
        return { observed: true };
      const address = snapshot.addresses.get(session.agentBusAddressId);
      if (!address?.enabled || address.archivedAt || address.currentSessionId !== session.id ||
        address.bindingGeneration !== session.bindingGeneration || !ownerPresence(runtime).hasSession(session.id, session.bindingGeneration))
        return { observed: true };
      const q = await quotaSnapshot(ctx.db, session.providerAccountId, session.engine);
      if (!q || q.unlimited || !['enabled', 'paused'].includes(q.account_state)) return { observed: true };
      const poolFor = async (warnPercent: number) => {
        try {
          const view = await switches.poolView(session.engine as Engine, q.account_id, warnPercent);
          return view.accounts.length > 1 ? view.recommendation : null;
        } catch {
          return null;
        }
      };
      for (const window of q.windows) {
        const threshold = window.kind === 'short' ? q.policy.short_warn_percent : q.policy.long_warn_percent;
        if (
          window.status !== 'fresh' ||
          !window.resets_at ||
          threshold === null ||
          window.used_percent < threshold
        )
          continue;
        const level = window.used_percent >= 100 ? 'limit' : 'warning';
        const id = quotaNoticeId(
          [session.agentBusAddressId, q.account_id, window.kind, window.resets_at, level, ...(window.source === 'emulated' ? [window.action] : [])].join(':'),
        );
        if (delivered.has(id)) continue;
        const known = runtime.state.snapshot().messages.by('clientMessageId', id)
          .some(row => row.senderAddressId === SERVER_ADDRESS_ID && row.targetAddressId === address.id);
        if (!known) {
          const pool = await poolFor(threshold);
          // A drained account is high on purpose: a warning about it asks
          // nothing of the agent and is one more delivery to handle (a session
          // moved onto it learns of the drain from ACCOUNT/1). Not marked
          // delivered, so it goes out once the drain no longer holds; the
          // limit notice always goes out.
          if (level === 'warning' && pool?.drain_target_percent !== undefined) continue;
          const content = quotaNoticeContent(q, window, pool);
          const expires = Math.min(Date.parse(window.resets_at), Date.parse(window.observed_at) + 600_000);
          if (expires <= Date.now()) continue;
          addOwnerResponseProof('quota-window', () => {
            if (expires <= Date.now()) throw new Error('Quota notice window expired');
          });
          const receipt = await bus.noticeAddresses([address.id], content, id);
          if (!receipt.deliveries.some(row => row.address_id === address.id)) continue;
        }
        delivered.add(id);
        if (delivered.size > 4096) delivered.delete(delivered.values().next().value!);
      }
      return { observed: true };
    },
  };
}
