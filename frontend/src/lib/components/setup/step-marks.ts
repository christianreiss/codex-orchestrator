import type { SetupStep } from "#lib/api/setup.ts";

export type StepMark = "done" | "skipped" | "visited" | null;

export interface StepMarkContext {
  /** The operator has moved past this step. */
  passed: boolean;
  /** Steps the operator pressed Skip on in this session. */
  skipped: ReadonlySet<SetupStep>;
  /** Steps the operator actually opened in this session. */
  opened: ReadonlySet<SetupStep>;
  ownerCreated: boolean;
  criticalComplete: boolean;
  /** The engine answer was recorded (`wizard.engines !== null`). */
  enginesAnswered: boolean;
  /** At least one engine is chosen and every chosen engine has a verified credential. */
  credentialsVerified: boolean;
  fleetDefaultsSaved: boolean;
  hostCount: number;
}

/**
 * The rail mark for a step the operator has moved past. A tick means the step's
 * outcome exists on the server; a step that was left without that outcome reads
 * "skipped". Steps that have no server-side outcome (policy, modules,
 * collaboration) get a neutral "visited" mark only when they were opened, never
 * because a deep link jumped over them.
 */
export function stepMark(step: SetupStep, ctx: StepMarkContext): StepMark {
  if (!ctx.passed) return null;
  if (ctx.skipped.has(step)) return "skipped";
  switch (step) {
    case "infrastructure":
      return ctx.criticalComplete ? "done" : null;
    case "owner":
      return ctx.ownerCreated ? "done" : null;
    case "engines":
      return ctx.enginesAnswered ? "done" : "skipped";
    case "auth":
      return ctx.credentialsVerified ? "done" : "skipped";
    case "defaults":
      return ctx.fleetDefaultsSaved ? "done" : "skipped";
    case "host":
      return ctx.hostCount > 0 ? "done" : "skipped";
    default:
      return ctx.opened.has(step) ? "visited" : null;
  }
}
