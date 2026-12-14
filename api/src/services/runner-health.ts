import { mutateOwnerState, ownerRuntimeFor, type OwnerRuntime } from '../control-plane/state/runtime.js';
import type { OwnerStateSnapshot } from '../control-plane/state/store.js';
import { versions } from '../db/schema.js';
import type { Database } from '../db/client.js';
import type { Env } from '../env.js';
import { ENGINE_CODEX, ENGINES, type Engine } from '../util/engine.js';
import { nowIso } from '../util/timestamp.js';

/**
 * Whether the auth runner service can check an engine's credentials, from its
 * `/health` answer (SETUP-01). Kept apart from `runner_state[_engine]`, which
 * the verification worker writes from a credential's verdict: an expired
 * login says nothing about the runner, and must not fail the infrastructure
 * check, `/readyz` or the installer's verify step.
 *
 * Written at boot and when an operator chooses "Check again" in setup. It only
 * reads the runner's `/health`; it never sends a credential.
 */
export type RunnerHealthState = 'ok' | 'fail';

export function runnerHealthKey(engine: Engine): string {
  return engine === ENGINE_CODEX ? 'runner_health' : `runner_health_${engine}`;
}

/** The last observed health of `engine`, and when it was observed; `null` before the first probe. */
export function readRunnerHealth(
  snapshot: OwnerStateSnapshot,
  engine: Engine,
): { state: RunnerHealthState | null; checkedAt: string | null } {
  const row = snapshot.settings.get(runnerHealthKey(engine));
  const state = row?.version === 'ok' || row?.version === 'fail' ? row.version : null;
  return { state, checkedAt: state ? (row?.updatedAt ?? null) : null };
}

interface RunnerHealthEngine {
  available?: boolean;
  version?: string | null;
  expected_version?: string | null;
  version_matches?: boolean;
}

interface RunnerHealthResponse {
  status?: string;
  required_engines?: string[];
  engines?: Partial<Record<Engine, RunnerHealthEngine>>;
  problems?: string[];
}

/**
 * One engine's verdict from a `/health` body.
 *
 * Deliberately per-engine rather than gated on the top-level `status`: the
 * runner reports `degraded` when *any* required engine is broken, and reading
 * that as "every engine failed" marks a perfectly healthy Codex runner dead
 * because its Claude CLI drifted. `version_matches` counts as a failure for the
 * engine it belongs to — a CLI that is not the one the image was verified with
 * cannot be trusted to say whether a credential is valid.
 */
export function runnerEngineHealth(ok: boolean, body: RunnerHealthResponse | null, engine: Engine): RunnerHealthState {
  if (!ok || !body) return 'fail';
  const state = body.engines?.[engine];
  if (!state) return 'fail';
  if (state.available === false) return 'fail';
  if (state.version_matches === false) return 'fail';
  return 'ok';
}

const inFlight = new WeakMap<OwnerRuntime, Promise<void>>();

/**
 * Probe the runner's `/health` and record every engine's health in one owner
 * command. Concurrent callers share one probe, so the setup screen's public
 * "Check again" cannot fan out requests to the runner. No-op without
 * `AUTH_RUNNER_URL`.
 */
export function probeRunnerHealth(env: Env, db: Database): Promise<void> {
  if (!env.AUTH_RUNNER_URL) return Promise.resolve();
  const owner = ownerRuntimeFor(db);
  const running = inFlight.get(owner);
  if (running) return running;
  const probe = observe(env, owner).finally(() => inFlight.delete(owner));
  inFlight.set(owner, probe);
  return probe;
}

async function observe(env: Env, owner: OwnerRuntime): Promise<void> {
  const checkedAt = nowIso();
  const healthUrl = env.AUTH_RUNNER_URL!.replace(/\/verify(?:\?.*)?$/, '/health');
  const timeoutMs = Math.max(1000, (env.AUTH_RUNNER_TIMEOUT ?? 8) * 1000);
  let states: Record<Engine, RunnerHealthState>;
  try {
    const res = await fetch(healthUrl, { signal: AbortSignal.timeout(timeoutMs) });
    const body = (await res.json().catch(() => null)) as RunnerHealthResponse | null;
    states = Object.fromEntries(ENGINES.map((engine) => [engine, runnerEngineHealth(res.ok, body, engine)])) as Record<Engine, RunnerHealthState>;
  } catch {
    states = Object.fromEntries(ENGINES.map((engine) => [engine, 'fail'])) as Record<Engine, RunnerHealthState>;
  }
  await writeRunnerHealth(owner, states, checkedAt);
}

async function writeRunnerHealth(
  owner: OwnerRuntime,
  states: Record<Engine, RunnerHealthState>,
  checkedAt: string,
): Promise<void> {
  owner.assertOwner();
  const rows = ENGINES.map((engine) => ({ name: runnerHealthKey(engine), version: states[engine], updatedAt: checkedAt }));
  const snapshot = owner.state.snapshot();
  // A repeated verdict only moves its time, which the next boot re-observes anyway.
  const changed = rows.some((row) => snapshot.setting(row.name) !== row.version);
  await mutateOwnerState(owner, {
    kind: 'auth.runner.health',
    persistence: changed ? 'durable' : 'volatile',
    payload: { states, checkedAt },
    prepare(c) {
      for (const row of rows) {
        const prior = c.snapshot.table('versions').get(row.name);
        if (prior && prior.updatedAt > checkedAt) continue;
        c.draft.upsert('versions', row);
        if (c.persistence !== 'volatile')
          c.write((tx) =>
            tx
              .insert(versions)
              .values(row)
              .onDuplicateKeyUpdate({ set: { version: row.version, updatedAt: row.updatedAt } }),
          );
      }
      return null;
    },
  });
}
