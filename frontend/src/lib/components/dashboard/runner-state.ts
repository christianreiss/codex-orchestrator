/**
 * Per-engine state of the verification runner, as Accounts shows it per engine, and the runner's
 * own health, which is all the Overview shows. Pure (type imports only) so `node --test` can load it, and shared
 * with "Needs you" so both read the runner the same way.
 */
import type { RunnerEngineStatus, RunnerStatus } from "../../api/runner";
import type { Engine } from "../../constants/engines";

export type RunnerToken = "ok" | "fail" | "running" | "idle" | "unconfigured";

/** The engine's own telemetry, or its entry in the older combined `last_result`. */
export function runnerEngineStatus(runner: RunnerStatus | null, engine: Engine): RunnerEngineStatus | null {
  const direct = runner?.engines?.[engine];
  if (direct) return direct;
  const legacy = runner?.last_result;
  if (legacy && typeof legacy === "object" && !Array.isArray(legacy)) {
    const candidate = legacy[engine];
    if (candidate && typeof candidate === "object" && !Array.isArray(candidate)) return candidate as RunnerEngineStatus;
  }
  return null;
}

/** When the engine's credential was last checked (newest evidence the server holds), or null. */
export function runnerCheckedAt(status: RunnerEngineStatus | null): string | null {
  return status?.last_check ?? status?.last_run ?? status?.last_ok ?? null;
}

/**
 * What the runner last said about one engine; an unreachable runner fails every engine it has no state for.
 * An "ok" with no time anywhere is not a verdict the console can date, so it reads as not checked yet
 * (a verdict word never sits beside "never checked").
 */
export function runnerToken(runner: RunnerStatus | null, engine: Engine): RunnerToken {
  if (!runner) return "idle";
  if (!runner.configured) return "unconfigured";
  const status = runnerEngineStatus(runner, engine);
  const raw = (status?.state ?? "").toLowerCase();
  if (raw === "ok") return runnerCheckedAt(status) ? "ok" : "idle";
  if (raw === "running" || raw === "fail" || raw === "idle") return raw;
  return runner.ready ? "idle" : "fail";
}

/** The given (switched-on) engines whose credential check is failing. */
export function failedRunnerEngines(runner: RunnerStatus | null, engines: readonly Engine[]): Engine[] {
  return engines.filter((engine) => runnerToken(runner, engine) === "fail");
}

/**
 * Whether the check service itself runs, which is all the Overview shows of it (operator decision
 * D-9, 2026-12-14): `ready`, `unconfigured` (no runner URL: a setup state) or `unavailable`
 * (configured but cannot run). Either of the last two blocks storing every new credential.
 * `none` while the server reported no runner status (unknown, never "not configured").
 */
export type RunnerHealth = "ready" | "unavailable" | "unconfigured" | "none";
export function runnerHealth(runner: RunnerStatus | null): RunnerHealth {
  return !runner ? "none" : !runner.configured ? "unconfigured" : runner.ready ? "ready" : "unavailable";
}
