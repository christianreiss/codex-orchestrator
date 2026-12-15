import type { EventRow, PendingPrompt } from "./types";

/** Current attention belongs in the action bar; stored events stay unchanged. */
export function visibleTimeline(events: EventRow[], prompt: PendingPrompt | null): EventRow[] {
  return events.filter((event) => !["message_accepted", "message_read", "message_processing", "important_acknowledged"].includes(event.type) && (event.type !== "attention" || !!event.payload.severity) && event.type !== "attention_resolved"
    && !(event.type === "waiting_input" && prompt && event.payload.prompt_id === prompt.id && event.payload.prompt_version === prompt.version));
}

/** An agent marked the message important (`important: true`, or a notice `severity`). */
export function isImportant(event: EventRow): boolean {
  return event.payload.important === true || !!event.payload.severity;
}

/**
 * Which important messages no longer ask for the operator: those he
 * acknowledged ("Got it", an `important_acknowledged` receipt) and notices he
 * or the server resolved. A receipt always follows its message, so a loaded
 * message has its receipt loaded too. Reading or replying settles nothing.
 */
export function settledImportant(events: EventRow[]): { acknowledged: Set<number>; resolvedNotices: Set<string> } {
  const acknowledged = new Set<number>(), resolvedNotices = new Set<string>();
  for (const event of events) {
    if (event.type === "important_acknowledged" && typeof event.payload.event_cursor === "number") acknowledged.add(event.payload.event_cursor);
    if (event.type === "attention_resolved" && typeof event.payload.notice_id === "string") resolvedNotices.add(event.payload.notice_id);
  }
  return { acknowledged, resolvedNotices };
}

/** Consecutive bubbles from the same side merge while they stay this close. */
export const GROUP_GAP_MS = 5 * 60_000;
/** A run this long collapses; shorter runs read fine inline. */
export const COLLAPSE_RUN_AT = 3;

export type Role = "you" | "agent" | "attention" | "prompt" | "close" | "status" | "lifecycle";

/**
 * `attention` used to fall into the same bucket as `progress`, which is exactly
 * why an attention notice looked like background noise: it rendered as a small
 * grey dashed line among dozens of identical ones.
 */
export function roleFor(event: EventRow): Role {
  switch (event.type) {
    case "user_message": return "you";
    case "assistant_message": return "agent";
    case "attention": return event.payload.severity ? "agent" : "attention";
    case "waiting_input": return "prompt";
    case "close_requested": return "close";
    case "started":
    case "resumed":
    case "attention_resolved":
    case "completed":
    case "failed": return "lifecycle";
    default: return "status";
  }
}

/** Only these collapse into a run; signal rows always break one. */
const COLLAPSIBLE: Role[] = ["status"];

export function eventText(event: EventRow): string {
  const payload = event.payload;
  if (event.type === "attention_resolved") {
    const summary = typeof payload.summary === "string" ? payload.summary.trim() : "";
    return summary ? `Attention resolved — ${summary}` : "Attention resolved.";
  }
  if (typeof payload.text === "string") return payload.text;
  if (typeof payload.question === "string") return payload.question;
  if (typeof payload.summary === "string") return payload.summary;
  if (event.type === "message_accepted") return "Instruction accepted by the running agent.";
  return String(event.type).replaceAll("_", " ");
}

export function dayKey(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? iso : date.toDateString();
}

export function dayLabel(iso: string, now = new Date()): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const today = now.toDateString();
  const yesterday = new Date(now.getTime() - 86_400_000).toDateString();
  const key = date.toDateString();
  if (key === today) return "Today";
  if (key === yesterday) return "Yesterday";
  return new Intl.DateTimeFormat(undefined, {
    weekday: "short",
    day: "numeric",
    month: "short",
    year: date.getFullYear() === now.getFullYear() ? undefined : "numeric",
  }).format(date);
}

/**
 * Conversation-list timestamp, Messages style: a clock time today, a weekday
 * within the last week, a short date beyond that.
 */
export function listTime(iso: string | null, now = new Date()): string {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  if (date.toDateString() === now.toDateString()) {
    return new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" }).format(date);
  }
  if (now.getTime() - date.getTime() < 6 * 86_400_000) {
    return new Intl.DateTimeFormat(undefined, { weekday: "short" }).format(date);
  }
  return new Intl.DateTimeFormat(undefined, {
    day: "numeric",
    month: "short",
    year: date.getFullYear() === now.getFullYear() ? undefined : "numeric",
  }).format(date);
}

/** A same-day pause this long gets its own centred time label in the thread. */
export const TIME_GAP_MS = 15 * 60_000;

export type TimelineItem =
  | { kind: "day"; id: string; label: string }
  | { kind: "time"; id: string; label: string }
  | { kind: "event"; id: string; event: EventRow; role: Role; startsGroup: boolean; endsGroup: boolean }
  | { kind: "run"; id: string; events: EventRow[] };

/**
 * Turns the flat event list into what the thread renders: day separators,
 * bubble groups, and collapsed runs of status noise.
 *
 * A run that is the last thing in the timeline stays expanded, so live progress
 * remains visible while you are watching it happen.
 */
export function buildTimeline(events: EventRow[], now = new Date()): TimelineItem[] {
  const items: TimelineItem[] = [];
  let lastDay = "";
  let lastAt = Number.NaN;
  let index = 0;

  while (index < events.length) {
    const event = events[index]!;
    const day = dayKey(event.created_at);
    if (day !== lastDay) {
      items.push({ kind: "day", id: `day:${day}`, label: dayLabel(event.created_at, now) });
      lastDay = day;
    } else {
      const at = Date.parse(event.created_at);
      if (at - lastAt >= TIME_GAP_MS) {
        const date = new Date(at);
        const label = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" }).format(date);
        items.push({ kind: "time", id: `time:${event.cursor}`, label });
      }
    }
    lastAt = Date.parse(event.created_at);

    const role = roleFor(event);
    if (COLLAPSIBLE.includes(role)) {
      const run: EventRow[] = [];
      let cursor = index;
      while (
        cursor < events.length &&
        COLLAPSIBLE.includes(roleFor(events[cursor]!)) &&
        dayKey(events[cursor]!.created_at) === day
      ) {
        run.push(events[cursor]!);
        cursor += 1;
      }
      const reachesEnd = cursor >= events.length;
      if (run.length >= COLLAPSE_RUN_AT && !reachesEnd) {
        items.push({ kind: "run", id: `run:${run[0]!.cursor}`, events: run });
      } else {
        for (const row of run) {
          items.push({ kind: "event", id: `e:${row.cursor}`, event: row, role: "status", startsGroup: true, endsGroup: true });
        }
      }
      lastAt = Date.parse(run.at(-1)!.created_at);
      index = cursor;
      continue;
    }

    const previous = events[index - 1];
    const next = events[index + 1];
    const groups = role === "you" || role === "agent";
    const continues = (other: EventRow | undefined) =>
      Boolean(
        other &&
          roleFor(other) === role &&
          dayKey(other.created_at) === day &&
          Math.abs(Date.parse(other.created_at) - Date.parse(event.created_at)) < GROUP_GAP_MS,
      );

    items.push({
      kind: "event",
      id: `e:${event.cursor}`,
      event,
      role,
      startsGroup: !groups || !continues(previous),
      endsGroup: !groups || !continues(next),
    });
    index += 1;
  }

  return items;
}
