/**
 * A card can be known from three places: the live stream, the stored message and the answer to a click (or a
 * second tab). A card only moves forward, so the furthest state is the true one.
 */
import type { Action, Part } from "../api/chat.ts";

const RANK: Record<Action["state"], number> = { pending: 0, running: 1, done: 2, failed: 2, declined: 2, expired: 2 };

export function latestAction(action: Action, ...others: Array<Action | undefined>): Action {
  return others.reduce<Action>((best, other) => (other && other.id === best.id && RANK[other.state] > RANK[best.state] ? other : best), action);
}

export function mergeActions(parts: Part[], stored: Part[]): Part[] {
  const known = new Map(stored.flatMap((part) => (part.type === "action" ? [[part.action.id, part.action] as const] : [])));
  return parts.map((part) => (part.type === "action" ? { type: "action", action: latestAction(part.action, known.get(part.action.id)) } : part));
}

/** The one line that takes the buttons' place, or null while there is something to decide. */
export function actionLine(action: Pick<Action, "state" | "kind">): string | null {
  const nothing = action.kind === "start_agent" ? "Nothing was started." : action.kind === "request_work" ? "Nothing was sent." : action.kind === "schedule_task" ? "Nothing was scheduled." : action.kind === "admin_change" ? "Nothing was changed." : "Nothing was saved.";
  switch (action.state) {
    case "pending": return null;
    case "running": return "Working on it…";
    case "done": return "Done.";
    case "failed": return "It did not work.";
    case "declined": return `You declined. ${nothing}`;
    case "expired": return `This expired. ${nothing}`;
  }
}
