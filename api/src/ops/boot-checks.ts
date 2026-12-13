import { existsSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { Env } from '../env.js';
import type { Database } from '../db/client.js';
import { and, isNull, lt, sql } from 'drizzle-orm';
import { authCanonicalHeads, authPayloads, claudeArtifacts, versions as versionsTable } from '../db/schema.js';
import { mutateOwnerState, requireOwnerRuntime } from '../control-plane/state/runtime.js';
import { nowIso } from '../util/timestamp.js';
import { ENGINES, type Engine } from '../util/engine.js';
import { writeRunnerTelemetry } from '../services/runner-telemetry.js';
import { createWrapperBinRegistry, wrapperBinaryUrl, type BinaryBuild } from '../services/wrapper-bin-registry.js';
import { readRolloutEnabled, rolloutSettingsFromEnv, startRolloutOnPublish } from '../services/wrapper-rollout.js';

const LOGINS_NUMBERED_SINCE = '2026-07-20';

/** Plain SQL under exclusive ownership, before the owner reads its state. */
export async function runBootChecks(env: Env, db: Database): Promise<void> {
  // Every Claude sync and every canonical login reads these. Probe them before
  // the listener opens, so a missed migration stops the start instead of
  // failing the first host that syncs.
  await db.select({ id: claudeArtifacts.id }).from(claudeArtifacts).limit(0);
  await db
    .select({ generation: authPayloads.generation, supersededAt: authPayloads.supersededAt, purgeAfter: authPayloads.purgeAfter })
    .from(authPayloads)
    .limit(0);
  await db.select({ engine: authCanonicalHeads.engine }).from(authCanonicalHeads).limit(0);
  const [unnumbered] = await db
    .select({ id: authPayloads.id })
    .from(authPayloads)
    .where(and(isNull(authPayloads.generation), lt(authPayloads.createdAt, LOGINS_NUMBERED_SINCE)))
    .limit(1);
  if (unnumbered)
    throw new Error('This database holds logins from a release before 2026-07-20. Start release v0.9.191 once, then update again.');

  // Non-fatal: log and continue; the static plugin surfaces 404s.
  const problem = consoleBuildProblem(env.STATIC_ROOT);
  if (problem) console.warn(`[boot] ${problem}`);
}

/** A checkout always has the static root, because git tracks the manual and the error
 * page assets in it. Only the built console brings index.html. */
function consoleBuildProblem(root: string | undefined): string | null {
  if (!root) return null;
  if (!existsSync(root) || !statSync(root).isDirectory()) return `STATIC_ROOT not found or not a directory: ${root}`;
  const index = join(root, 'index.html');
  if (!existsSync(index))
    return `no console build: ${index} is missing, so /admin will not load. Build it with "npm run build" in frontend/, or run the Docker image, which builds it.`;
  return null;
}

/** What this process start observed, recorded as owner commands before it serves requests. */
export async function recordBootObservations(env: Env, db: Database): Promise<void> {
  await refreshRunnerHealth(env, db);
  await refreshWrapperVersions(env, db);
}

async function refreshWrapperVersions(env: Env, db: Database): Promise<void> {
  const baseUrl = (env.PUBLIC_BASE_URL ?? '').replace(/\/+$/, '');
  if (!baseUrl) return;

  const binRoot = env.DATA_ROOT
    ? join(env.DATA_ROOT, 'wrapper', 'v2', 'bin')
    : resolve(import.meta.dirname, '..', '..', '..', '..', 'storage', 'wrapper', 'v2', 'bin');

  // An incomplete, corrupt or mixed-version matrix is a staged or failed
  // release: keep the last known good pointers.
  const build = await createWrapperBinRegistry({ binRoot }).resolveCurrentBuild('linux', 'amd64');
  if (!build) return;

  const url = wrapperBinaryUrl(baseUrl, 'linux', 'amd64', build.version);
  // Read the previous fleet version before overwriting it: a deploy recreates
  // the API, so boot is where a newly published cxx release becomes a rollout.
  const rollout = { ...rolloutSettingsFromEnv(env), enabled: (await readRolloutEnabled(db, env)).enabled };
  const previous = requireOwnerRuntime(db).state.snapshot().setting(`wrapper_version_${ENGINES[0]}`);
  await publishWrapperBuild(db, build, url);
  if (rollout.enabled && previous !== build.version) {
    try {
      await startRolloutOnPublish(db, rollout, previous, build.version);
    } catch (err) {
      // A broken rollout must never keep the API down; the release is still served.
      console.warn(`[boot] could not record cxx rollout ${previous ?? 'none'} -> ${build.version}: ${String(err)}`);
    }
  }
}

/** Every engine serves the one cxx build; the per-engine keys are part of the host and version APIs. */
async function publishWrapperBuild(db: Database, build: BinaryBuild, url: string): Promise<void> {
  const owner = requireOwnerRuntime(db);
  const values = ENGINES.flatMap((engine) => [
    { name: `wrapper_version_${engine}`, version: build.version },
    { name: `wrapper_sha256_${engine}`, version: build.sha256 },
    { name: `wrapper_url_${engine}`, version: url },
  ]);
  const snapshot = owner.state.snapshot();
  if (values.every(({ name, version }) => snapshot.setting(name) === version)) return;
  await mutateOwnerState(owner, {
    kind: 'wrapper.publish',
    payload: { version: build.version, sha256: build.sha256, url },
    prepare({ draft, write }) {
      const rows = values.map((value) => ({ ...value, updatedAt: nowIso() }));
      for (const row of rows) draft.upsert('versions', row);
      write((tx) =>
        tx
          .insert(versionsTable)
          .values(rows)
          .onDuplicateKeyUpdate({ set: { version: sql`VALUES(version)`, updatedAt: sql`VALUES(updated_at)` } }),
      );
      return null;
    },
  });
}

async function refreshRunnerHealth(env: Env, db: Database): Promise<void> {
  if (!env.AUTH_RUNNER_URL) return;

  const checkedAt = nowIso();
  const healthUrl = env.AUTH_RUNNER_URL.replace(/\/verify(?:\?.*)?$/, '/health');
  const timeoutMs = Math.max(1000, (env.AUTH_RUNNER_TIMEOUT ?? 8) * 1000);

  try {
    const res = await fetch(healthUrl, { signal: AbortSignal.timeout(timeoutMs) });
    const body = (await res.json().catch(() => null)) as RunnerHealthResponse | null;

    for (const engine of ENGINES) {
      await writeRunnerState(db, engine, runnerEngineState(res.ok, body, engine), checkedAt);
    }
  } catch {
    for (const engine of ENGINES) {
      await writeRunnerState(db, engine, 'fail', checkedAt);
    }
  }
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
function runnerEngineState(
  ok: boolean,
  body: RunnerHealthResponse | null,
  engine: Engine,
): 'ok' | 'fail' {
  if (!ok || !body) return 'fail';
  const state = body.engines?.[engine];
  if (!state) return 'fail';
  if (state.available === false) return 'fail';
  if (state.version_matches === false) return 'fail';
  return 'ok';
}

async function writeRunnerState(
  db: Database,
  engine: Engine,
  state: 'ok' | 'fail',
  checkedAt: string,
): Promise<void> {
  await writeRunnerTelemetry(db, engine, state, checkedAt);
}
