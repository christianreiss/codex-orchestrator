/** The words around what agents write into a conversation. */
import type { AgentRef } from "../api/chat.ts";

export function agentVerb(from: Pick<AgentRef, "kind" | "status"> | null): string {
  if (!from || from.kind === "message") return "wrote to you";
  if (from.kind === "reply") return "answered";
  if (from.kind === "progress") return "progress";
  if (from.status === "succeeded") return "finished the task";
  if (from.status === "failed" || from.status === "blocked") return "could not do it";
  return "ended the task";
}

export function agentLine(from: AgentRef | null): string {
  const verb = agentVerb(from);
  return `${from?.name ?? "An agent"}${verb === "progress" ? ": progress" : ` ${verb}`}`;
}

export function waitingLine(names: string[]): string {
  return `Waiting for ${new Intl.ListFormat("en", { type: "conjunction" }).format(names)}. The answer appears here by itself.`;
}

export const FOLD_AT = 1200;

/** The start of a long text, cut at a line or word end; null when it is short enough to show whole. */
export function folded(text: string, limit = FOLD_AT): string | null {
  // A few characters more are not worth a button.
  if (text.length <= limit + 200) return null;
  const head = text.slice(0, limit);
  const line = head.lastIndexOf("\n");
  const word = head.lastIndexOf(" ");
  return `${head.slice(0, line > limit / 2 ? line : word > limit / 2 ? word : limit).trimEnd()} …`;
}
