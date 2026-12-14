/**
 * Pure presentation helpers for the Chatty timeline. The server templates every
 * label (activity, preview, receipt summary); these helpers only group events,
 * pick a tone and fall back safely for events an older API wrote. Nothing here
 * may surface a tool name or raw JSON: an event without a human label renders
 * as "Working…".
 */
import type { ChattyActive, ChattyEvent, ChattyOutcome, ChattyPhase, ChattyPreview } from "#lib/api/chatty.ts";

/** What a change card shows: waiting for the operator, a receipt, or no longer actionable. */
export type CardState = "pending" | "approved" | "applied" | "refused" | "unknown" | "rejected" | "closed" | "checking";

/** Card state of a server action event from its receipts and the active run. */
export function cardStateOf(event: ChattyEvent, results: readonly ChattyEvent[], active: ChattyActive | null | undefined): CardState {
  const receipt = outcomeOf(results);
  // An approval whose run ended without a receipt was interrupted: its outcome is unknown, never "applied".
  if (receipt?.outcome === "approved") return active?.id === event.runId ? "approved" : "unknown";
  if (receipt) return receipt.outcome;
  if (event.body.status === "approved") return active?.id === event.runId ? "approved" : "closed";
  const waiting = active?.id === event.runId && phaseOf(active) === "waiting_confirmation";
  const current = !active?.pending_action_id || active.pending_action_id === event.body.id;
  return event.body.status === "pending" && waiting && current ? "pending" : "closed";
}

export type StepTone = "ok" | "error";
export interface ActivityStep { id: number; label: string; tone: StepTone }
export type NoticeTone = "muted" | "warning" | "destructive";

export type TimelineItem =
  | { type: "message"; key: string; event: ChattyEvent }
  | { type: "activity"; key: string; runId: string | null; steps: ActivityStep[] }
  | { type: "notice"; key: string; event: ChattyEvent; tone: NoticeTone; text: string }
  | { type: "action"; key: string; event: ChattyEvent; results: ChattyEvent[] }
  | { type: "result"; key: string; event: ChattyEvent };

/** Progress text for an event without a server label; never the raw `text`, which older APIs filled with a tool name. */
export const LEGACY_STEP = "Working…";
/** What a deleted conversation leaves behind; the panel and the Chatty page say the same. */
export const DELETE_KEPT = "Changes Chatty made stay made, and their audit records remain.";
/** The draft sentence of every New chat / Delete confirmation, inline and in dialogs. */
export const DRAFT_STAYS = "Your unsent draft stays.";

const TERMINAL: Record<string, NoticeTone> = { cancelled: "muted", failed: "destructive", unknown: "warning" };

function stepOf(event: ChattyEvent): ActivityStep {
  const { activity, error, text } = event.body;
  if (error || activity?.kind === "error")
    return { id: event.id, tone: "error", label: activity?.label || (text ? `Problem: ${text}` : "A step failed") };
  return { id: event.id, tone: "ok", label: activity?.label || LEGACY_STEP };
}

/** Groups events into messages, collapsed activity runs, change cards (with their receipts) and notices. */
export function timeline(events: readonly ChattyEvent[]): TimelineItem[] {
  const items: TimelineItem[] = [];
  const cards = new Map<string, Extract<TimelineItem, { type: "action" }>>();
  for (const event of events) {
    const key = `e${event.id}`;
    if (event.kind === "status") {
      const terminal = typeof event.body.status === "string" ? TERMINAL[event.body.status] : undefined;
      if (terminal) {
        // "Changes I already made" only when this run has a change that applied; an unknown outcome is named as such.
        const mine = [...cards.values()].filter((c) => c.event.runId === event.runId).flatMap((c) => c.results.map((r) => r.body.status));
        const changed: NoticeChange = mine.includes("succeeded") ? "applied" : mine.includes("unknown") ? "unknown" : "none";
        items.push({ type: "notice", key, event, tone: terminal, text: noticeText(event.body.text || "The request ended.", changed) });
        continue;
      }
      const last = items.at(-1);
      if (last?.type === "activity" && last.runId === event.runId) last.steps.push(stepOf(event));
      else items.push({ type: "activity", key, runId: event.runId, steps: [stepOf(event)] });
      continue;
    }
    if (event.kind === "action") {
      const card = { type: "action" as const, key, event, results: [] as ChattyEvent[] };
      if (event.body.id) cards.set(event.body.id, card);
      items.push(card);
      continue;
    }
    if (event.kind === "result") {
      const card = event.body.id ? cards.get(event.body.id) : undefined;
      if (card) card.results.push(event);
      else items.push({ type: "result", key, event });
      continue;
    }
    items.push({ type: "message", key, event });
  }
  return items;
}

/** Older APIs report only `active.status`. */
export function phaseOf(active: ChattyActive | null | undefined): ChattyPhase | null {
  if (!active) return null;
  if (active.phase) return active.phase;
  if (active.status === "running") return "thinking";
  if (active.status === "queued" || active.status === "waiting_input" || active.status === "waiting_confirmation") return active.status;
  return null;
}

/** Header caption: one short state word the operator can read at a glance. */
export function stateCaption(phase: ChattyPhase | null, ready: boolean): string {
  switch (phase) {
    case "queued": return "Queued…";
    case "thinking": return "Thinking…";
    case "tool": return "Working…";
    case "waiting_confirmation": return "Needs your OK";
    case "waiting_input": return "Waiting for your answer";
    default: return ready ? "Ready" : "Can't reach an AI";
  }
}

/**
 * Whether the request waits on the operator: a question, or a change whose proposal has not expired.
 * The one rule behind the Current row, the panel header and the launcher mark.
 */
export function needsYou(phase: ChattyPhase | null | undefined, pendingExpired = false): boolean {
  return phase === "waiting_input" || (phase === "waiting_confirmation" && !pendingExpired);
}

/** Whether the newest change card still waiting for an OK has run past its expiry at `now`. */
export function proposalExpired(events: readonly ChattyEvent[], active: ChattyActive | null | undefined, now: number): boolean {
  const card = timeline(events).findLast((i) => i.type === "action" && cardStateOf(i.event, i.results, active) === "pending");
  return card?.type === "action" && !!card.event.body.expires_at && Date.parse(card.event.body.expires_at) <= now;
}

/**
 * The current request's state for the panel header and the page's Current row: one label and one tone.
 * `attention` (primary) when it waits for the operator, `working` otherwise; null when nothing runs.
 */
export function requestState(active: ChattyActive | null | undefined, pendingExpired = false): { label: string; tone: "attention" | "working" } | null {
  const phase = phaseOf(active);
  if (!phase) return null;
  if (phase === "waiting_confirmation" && pendingExpired) return { label: "The proposal expired", tone: "working" };
  return { label: stateCaption(phase, true), tone: needsYou(phase, pendingExpired) ? "attention" : "working" };
}

const OUTCOME_OF_STATUS: Record<string, ChattyOutcome> = {
  succeeded: "applied", failed: "refused", unknown: "unknown", rejected: "rejected", approved: "approved",
};

/** The latest receipt decides the card's state; `approved` is only the step before execution. */
export function outcomeOf(results: readonly ChattyEvent[]): { outcome: ChattyOutcome; event: ChattyEvent } | null {
  for (let i = results.length - 1; i >= 0; i--) {
    const event = results[i]!;
    const outcome = event.body.outcome ?? OUTCOME_OF_STATUS[event.body.status ?? ""];
    if (outcome) return { outcome, event };
  }
  return null;
}

/** A preview for an action event an older API wrote (no `preview`): the server's human description, nothing invented. */
export function previewOf(event: ChattyEvent): ChattyPreview & { legacy: boolean } {
  if (event.body.preview) return { ...event.body.preview, legacy: false };
  return {
    legacy: true,
    title: event.body.description || "Change requested by Chatty",
    target: null,
    changes: [],
    consequences: [],
    risk: "confirm",
    confirm_label: "Confirm change",
    confirm_text: null,
  };
}

/** Pluralized summary of a finished activity run. */
export function runSummary(steps: readonly ActivityStep[]): string {
  const problems = steps.filter((s) => s.tone === "error").length;
  const looked = steps.length - problems;
  const parts: string[] = [];
  if (looked) parts.push(looked === 1 ? "Looked up 1 thing" : `Looked up ${looked} things`);
  if (problems) parts.push(problems === 1 ? "1 step failed" : `${problems} steps failed`);
  return parts.join(" · ");
}

/**
 * The request a Retry repeats: the first user message of the answer's run (an
 * answer to a question is a later user event of the same run).
 */
export function retryText(events: readonly ChattyEvent[], answerId: number): string | null {
  const answer = events.find((e) => e.id === answerId);
  if (!answer?.runId) return null;
  const request = events.find((e) => e.kind === "user" && e.runId === answer.runId && e.id < answerId);
  return request?.body.text?.trim() ? request.body.text : null;
}

/** True while a run of this event is still producing steps the operator is waiting for. */
export function isLive(runId: string | null, active: ChattyActive | null | undefined): boolean {
  const phase = phaseOf(active);
  return !!runId && active?.id === runId && (phase === "thinking" || phase === "tool" || phase === "queued");
}

/**
 * One operator request, or everything Chatty did for one run (steps, change
 * cards, notices and the answer), so a reply reads as one message under one
 * name row instead of loose log lines (plan 2.4.2).
 */
export type Turn =
  | { type: "user"; key: string; item: Extract<TimelineItem, { type: "message" }> }
  | { type: "chatty"; key: string; runId: string | null; items: TimelineItem[] };

function runOf(item: TimelineItem): string | null {
  return item.type === "activity" ? item.runId : item.event.runId;
}

export function turns(items: readonly TimelineItem[]): Turn[] {
  const out: Turn[] = [];
  for (const item of items) {
    if (item.type === "message" && item.event.kind === "user") { out.push({ type: "user", key: item.key, item }); continue; }
    const last = out.at(-1);
    if (last?.type === "chatty" && last.runId === runOf(item)) last.items.push(item);
    else out.push({ type: "chatty", key: `t${item.key}`, runId: runOf(item), items: [item] });
  }
  return out;
}

/** When a turn started, and which engine (if any) answered it. */
export function turnMeta(turn: Extract<Turn, { type: "chatty" }>, events: readonly ChattyEvent[]) {
  const runEvents = events.filter((e) => turn.runId ? e.runId === turn.runId : false);
  const first = turn.items[0]!;
  const createdAt = first.type === "activity" ? (events.find((e) => e.id === first.steps[0]?.id)?.createdAt ?? "") : first.event.createdAt;
  const answered = [...runEvents].reverse().find((e) => (e.kind === "answer" || e.kind === "question") && typeof e.body.engine === "string")
    ?? [...runEvents].reverse().find((e) => typeof e.body.engine === "string");
  return { createdAt, engine: (answered?.body.engine as string | undefined) ?? null, fallback: !!answered?.body.fallback };
}

const REASONS: Record<string, string> = {
  chatty_disabled: "Chatty is switched off",
  engine_disabled: "this engine is switched off",
  verified_account_required: "no verified account",
  credential_expired: "its sign-in has expired",
  canonical_auth_unavailable: "no usable sign-in",
  quota_exhausted: "out of quota",
  runner_unavailable: "the AI runner is not reachable",
  model_unavailable: "no model available",
  provider_temporarily_unavailable: "the provider is briefly unavailable",
};
/** An engine's unavailability reason in words a person would use. */
export function reasonText(reason: string | null | undefined): string {
  if (!reason) return "";
  return REASONS[reason] ?? reason.replaceAll("_", " ");
}

/** What the run changed before it ended: a change applied, one with an unknown outcome, or none. */
export type NoticeChange = "applied" | "unknown" | "none";
/** [with a change this run applied, without one] */
const NOTICES: Record<string, [string, string]> = {
  "Chatty request failed. Check availability and retry after inspecting completed receipts.": [
    "I couldn't finish this request. Changes I already made are on the cards above; nothing else was changed.",
    "I couldn't finish this request. Nothing was changed."],
  "Execution was interrupted. Completed receipts remain valid; inspect the target before retrying.": [
    "I was interrupted. Changes I already made are on the cards above; check the target before asking again.",
    "I was interrupted. Nothing was changed; ask me again when you're ready."],
  "Queue timeout; send again when capacity is available.": [
    "Every AI slot stayed busy, so I never started. Send it again in a moment.",
    "Every AI slot stayed busy, so I never started. Send it again in a moment."],
  "Request limit reached. Completed receipts remain valid; continue with a new request.": [
    "I hit the step limit for one request. Changes I already made stay; ask me to continue.",
    "I hit the step limit for one request. Nothing was changed; ask me to continue."],
  "Stopped. Previously completed changes remain in effect.": ["Stopped. Changes I already made stay in effect.", "Stopped. Nothing was changed."],
};
/** A change whose outcome is unknown: neither "made" nor "nothing changed" is true. */
const UNKNOWN_LEAD: Record<string, string> = {
  "Chatty request failed. Check availability and retry after inspecting completed receipts.": "I couldn't finish this request.",
  "Execution was interrupted. Completed receipts remain valid; inspect the target before retrying.": "I was interrupted.",
  "Request limit reached. Completed receipts remain valid; continue with a new request.": "I hit the step limit for one request.",
  "Stopped. Previously completed changes remain in effect.": "Stopped.",
};
/**
 * The server's terminal status text in Chatty's voice (unknown texts pass through unchanged).
 * `changed`: whether the run applied a change, has one with an unknown outcome, or changed nothing.
 */
export function noticeText(text: string, changed: NoticeChange | boolean = "applied"): string {
  const state = changed === true ? "applied" : changed === false ? "none" : changed;
  if (state === "unknown" && UNKNOWN_LEAD[text]) return `${UNKNOWN_LEAD[text]} I can't tell whether the change on the card above went through; check the target before asking again.`;
  return NOTICES[text]?.[state === "applied" ? 0 : 1] ?? text;
}
