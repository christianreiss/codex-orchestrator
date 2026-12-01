import type { FastifyInstance } from 'fastify';
import type { Database } from '../db/client.js';
import type { Keyring } from '../security/keyring.js';
import { startOwnerWorker, type OwnerWorkerOptions } from './owner-worker.js';
import { dependencyRevision } from './schedule-obligations.js';
import type { Engine } from '../util/engine.js';
import { wsPublisher } from '../ws/publisher.js';
import type { EnginePace, PreviousVerdict } from '../services/quota-pace.js';
import { computeEnginePace, paceEngines } from '../services/quota-pace/inputs.js';
import { previousVerdict, readEnginePaceEntry, writeEnginePace, forgetEnginePace } from '../services/quota-pace/cache.js';

/** Look again at least this often, and never sooner than `MIN_INTERVAL_MS` after the last pass. */
export const PACE_REFRESH_MS = 5 * 60_000;
export const PACE_MIN_INTERVAL_MS = 60_000;
/** A reset, marker end or dry boundary is looked at this long after it passed. */
export const PACE_EVENT_GRACE_MS = 60_000;

/**
 * Inputs whose change can move the pace: settings (policy, quota limit,
 * exhaustion markers, engine switches), accounts, verification, the four
 * usage tables and Claude's banked resets. Sessions are deliberately not watched (lease churn); the
 * periodic pass picks their count up.
 */
export const PACE_TABLES = [
  'versions',
  'providerAccounts',
  'authPayloads',
  'claudeUsageSnapshots',
  'chatgptUsageSnapshots',
  'grokUsageSnapshots',
  'kimiUsageSnapshots',
  'providerBankedResets',
] as const;

/** The next time the pace changes by itself: a reset, a marker end, a dry boundary. */
export function paceNextEventAt(pace: EnginePace, now: number): number | null {
  const times: number[] = [];
  const push = (iso: string | null | undefined) => {
    const at = iso ? Date.parse(iso) : NaN;
    if (Number.isFinite(at) && at > now) times.push(at);
  };
  for (const a of pace.accounts) {
    push(a.long.resets_at);
    push(a.short?.resets_at);
    push(a.long.reaches_target_at);
  }
  for (const d of pace.dry) {
    push(d.from);
    push(d.until);
  }
  return times.length ? Math.min(...times) : null;
}

interface PaceWorkerDeps {
  compute(engine: Engine, previous: PreviousVerdict | null, now: number): Promise<EnginePace>;
  /** Publishes `quota.pace.updated`. */
  publish(payload: { engine: Engine; verdict: EnginePace['verdict'] }): void;
}

/** Changes that readers would see: the verdict, any rendered text or the banked-reset advice. */
const rendered = (pace: EnginePace | null) =>
  pace ? JSON.stringify([pace.verdict, pace.text, pace.accounts.map((a) => [a.account_id, a.cell, a.mark_text]), pace.banked ?? null]) : null;

export function quotaPaceWorkerOptions(deps: PaceWorkerDeps, onError: (error: unknown) => void): OwnerWorkerOptions {
  return {
    name: 'quota-pace',
    tables: PACE_TABLES,
    select(snapshot, now) {
      const revision = dependencyRevision(snapshot, PACE_TABLES);
      const engines = paceEngines(snapshot);
      // A switched-off engine, or one without accounts, has no pace to show.
      for (const engine of ['codex', 'claude', 'grok', 'kimi'] as const)
        if (!engines.includes(engine)) forgetEnginePace(engine);
      return engines.map((engine) => {
        const entry = readEnginePaceEntry(engine);
        if (!entry) return { key: `quota-pace:${engine}`, revision, dueAt: 0 };
        const computed = Date.parse(entry.pace.computed_at);
        // A changed input is looked at again, but at most once a minute: every
        // statusline heartbeat changes a usage table.
        if (entry.revision !== revision)
          return { key: `quota-pace:${engine}`, revision, dueAt: computed + PACE_MIN_INTERVAL_MS };
        const event = paceNextEventAt(entry.pace, computed);
        const dueAt = Math.max(
          computed + PACE_MIN_INTERVAL_MS,
          Math.min(computed + PACE_REFRESH_MS, event === null ? Infinity : event + PACE_EVENT_GRACE_MS),
        );
        return { key: `quota-pace:${engine}`, revision, dueAt: Number.isFinite(dueAt) ? dueAt : now + PACE_REFRESH_MS };
      });
    },
    async run(obligation) {
      const engine = obligation.key.slice('quota-pace:'.length) as Engine;
      const before = readEnginePaceEntry(engine)?.pace ?? null;
      const pace = await deps.compute(engine, previousVerdict(engine), Date.now());
      writeEnginePace(engine, pace, obligation.revision);
      if (rendered(before) !== rendered(pace)) deps.publish({ engine, verdict: pace.verdict });
    },
    error: onError,
  };
}

/**
 * Computes every engine's quota pace (`services/quota-pace.ts`) into the
 * owner's cache, which `/admin/accounts/pace`, `/auth`, `GET /auth/accounts`,
 * `quota_get` and the statusline report read. Publishes `quota.pace.updated`
 * only when the verdict or a rendered text changes.
 */
export function startQuotaPaceWorker(app: FastifyInstance, db: Database, keyring: Keyring): void {
  startOwnerWorker(
    app,
    db,
    quotaPaceWorkerOptions(
      {
        compute: (engine, previous, now) => computeEnginePace(db, keyring, engine, previous, now),
        publish: (payload) => wsPublisher.publish('quota.pace.updated', payload),
      },
      (error) => app.log.warn({ err: error }, 'quota pace computation failed'),
    ),
  );
}
