/**
 * The Plans list's verdict sentence (VRD-1, operator rule C1): how many plans wait for the operator. The count
 * is the server's, over every plan; nothing else can raise one. The list's groups count the rest. Pure.
 */
import { attentionLead, type Verdict } from "../../verdict/verdict";

export type PlansRead =
  | { status: "pending" }
  | { status: "denied" }
  | { status: "error" }
  /** Counted over every plan, never over a filtered page. */
  | { status: "ok"; waiting: number };

export function plansVerdict(read: PlansRead): Verdict | null {
  if (read.status === "denied") return null;
  if (read.status === "pending") return { lead: attentionLead({ waiting: 0, danger: false, failed: [], denied: [], pending: true }), parts: [] };
  if (read.status === "error") return { lead: attentionLead({ waiting: 0, danger: false, failed: ["plans"], denied: [], pending: false }), parts: [] };
  return { lead: attentionLead({ waiting: read.waiting, danger: false, failed: [], denied: [], pending: false, noun: ["plan needs you", "plans need you"] }), parts: [] };
}
