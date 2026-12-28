/** The dialog that gives a document to an agent: what is suggested, and what this browser chose last. */
export const PLAN_TASK = "Carry out this plan. Ask me when something is unclear, and report at the end what you did.";
export interface LastTaker { to?: string; host?: number; engine?: string; directory?: string }
const KEY = "iris.chat.handover";

export function lastTaker(): LastTaker {
  try { return JSON.parse(localStorage.getItem(KEY) ?? "{}") ?? {}; } catch { return {}; }
}
export function rememberTaker(last: LastTaker): void {
  try { localStorage.setItem(KEY, JSON.stringify(last)); } catch { /* asked again next time */ }
}
