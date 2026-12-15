/**
 * The plan pages' verdict sentences (VRD-1, operator rule C1).
 *
 * The list says how many plans wait on the operator and how many are active;
 * a plan says "Waiting on you: 2 decisions" or "Coordinator not connected" or,
 * calm, where it is ("Active · step P7-SEC"). The server decides what waits
 * (`operator_decisions`, `coordinator_lost`); these builders only word it.
 * Open complaints, an uncleared ledger, failed checks, stalled steps and
 * agent-decided decisions are never an input here: they cannot raise a count or
 * a warning, which `plans-verdict.test.ts` holds.
 *
 * Pure; `node --test` loads it with the console's extension-less import hook.
 */
import { attentionLead, plural, type Verdict, type VerdictPart } from "../../verdict/verdict";
import { stateWord } from "./plan-model";
import type { PlanDetail, PlanRow } from "../../api/plans";

export type PlansRead =
  | { status: "pending" }
  | { status: "denied" }
  | { status: "error" }
  /** The module is off and no plan exists. */
  | { status: "off" }
  /** Counts over every plan, never over a filtered page. */
  | { status: "ok"; waiting: number; active: number };

export function plansVerdict(read: PlansRead): Verdict | null {
  if (read.status === "denied") return null;
  if (read.status === "off") return { lead: { text: "Plans are off", tone: "muted" }, parts: [] };
  if (read.status === "pending") return { lead: attentionLead({ waiting: 0, danger: false, failed: [], denied: [], pending: true }), parts: [] };
  if (read.status === "error") return { lead: attentionLead({ waiting: 0, danger: false, failed: ["plans"], denied: [], pending: false }), parts: [] };
  const lead = attentionLead({ waiting: read.waiting, danger: false, failed: [], denied: [], pending: false, noun: ["plan waiting on you", "plans waiting on you"] });
  return { lead, parts: [{ text: read.active > 0 ? `${read.active} active` : "no plan active", tone: "muted" }] };
}

export type PlanRead =
  | { status: "pending" }
  | { status: "error" }
  | { status: "ok"; plan: Pick<PlanRow, "state" | "outcome" | "current_step" | "operator_decisions" | "coordinator_lost" | "steps"> };

export function planVerdict(read: PlanRead): Verdict | null {
  if (read.status === "pending") return { lead: attentionLead({ waiting: 0, danger: false, failed: [], denied: [], pending: true }), parts: [] };
  if (read.status === "error") return { lead: attentionLead({ waiting: 0, danger: false, failed: ["this plan"], denied: [], pending: false }), parts: [] };
  const plan = read.plan;
  const parts: VerdictPart[] = [];
  let lead: VerdictPart;
  if (plan.operator_decisions > 0) {
    lead = { text: `Waiting on you: ${plural(plan.operator_decisions, "decision", "decisions")}`, tone: "warning" };
    if (plan.coordinator_lost) parts.push({ text: "Coordinator not connected", tone: "warning" });
  } else if (plan.coordinator_lost) {
    lead = { text: "Coordinator not connected", tone: "warning" };
  } else {
    const word = stateWord(plan);
    lead = { text: plan.state === "active" && plan.current_step ? `${word} · step ${plan.current_step}` : word, tone: "ok" };
  }
  if (plan.steps.total > 0) parts.push({ text: `${plan.steps.accepted} of ${plan.steps.total} steps accepted`, tone: "muted" });
  return { lead, parts };
}

/**
 * The page's read of a loaded plan: only the server's row (`list`) counts. The
 * complaints, ledger, checks and decisions beside it are shown in their own
 * sections as plain words; none of them reaches the sentence.
 */
export const planRead = (detail: Pick<PlanDetail, "list">): PlanRead => ({ status: "ok", plan: detail.list });
