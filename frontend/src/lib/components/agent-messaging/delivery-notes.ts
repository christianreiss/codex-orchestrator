/** Last-error codes a message keeps while it is only waiting; none of them is a failure. */
const WAITING_CODES: Record<string, string> = {
  fresh_start_waiting_idle: "Waits for the agent to be idle",
  relay_instance_lost: "Delivery host was lost; delivery is retried",
  session_holder_lost: "Receiving session was lost; delivery is retried",
};
const SETTLED_CODES: Record<string, string> = {
  native_transcript_missing: "Transcript missing: approve a fresh start or redrive",
};
const TERMINAL = new Set(["dead", "ambiguous"]);

/** How a message's last error code reads: red only once the message has settled badly. */
export function deliveryErrorNote(status: string, code: string | null): { text: string; tone: "failed" | "waiting" } | null {
  if (!code) return null;
  if (TERMINAL.has(status)) return { text: SETTLED_CODES[code] ?? WAITING_CODES[code] ?? code, tone: "failed" };
  if (status === "completed") return null;
  return { text: WAITING_CODES[code] ?? "Retrying after an earlier attempt", tone: "waiting" };
}

/** Conversation state worth saying: only a canceled one differs from the rest. */
export function conversationNote(status: string): string | null {
  return status === "canceled" ? "Canceled" : null;
}
