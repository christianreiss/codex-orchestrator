/**
 * Pure helpers for Chatty's rich reply elements. The API resolves and verifies
 * every element; these checks only refuse anything that is not a console path
 * a current server could have built, so a tampered or stale payload cannot
 * turn into an external, scheme or traversal link.
 */

/** A base-relative console path (`/hosts/7`), or null. `paths.base` is added by the caller. */
export function chattyPath(path: unknown): string | null {
  if (typeof path !== "string") return null;
  if (!/^\/[A-Za-z0-9._~%/-]*(?:\?type=[a-z-]+)?(?:#[a-z-]+)?$/.test(path)) return null;
  if (path.includes("//") || /(^|\/)\.\.?(\/|$|\?|#)/.test(path)) return null;
  // The server emits base-relative paths; an already-prefixed path would double the base.
  if (/^\/admin(?:[/?#]|$)/.test(path)) return null;
  return path;
}

interface EventLike {
  id: number;
  kind: string;
}

/**
 * Suggestions are follow-ups to the latest reply only: a chip under an older
 * answer must not send a message into a conversation that has moved on.
 */
export function latestAnswerId(events: readonly EventLike[]): number | null {
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i]!;
    if (event.kind === "answer") return event.id;
    if (event.kind === "user" || event.kind === "question" || event.kind === "action") return null;
  }
  return null;
}

/** Ordinary clicks navigate in place; modified clicks keep the browser's own behavior (new tab, window). */
/** Conversation frames under `root` (each message frame has a `chatty-…` id). */
export const conversationFrames = (root: HTMLElement | null | undefined) => new Set<Element>(root?.querySelectorAll('[id^="chatty-"]') ?? []);
/** After older messages load, focus moves to the first frame that was not there before. */
export function focusFirstNew(root: HTMLElement | null | undefined, before: Set<Element>) {
  const first = [...(root?.querySelectorAll<HTMLElement>('[id^="chatty-"]') ?? [])].find((el) => !before.has(el));
  if (!first) return;
  if (!first.hasAttribute("tabindex")) first.setAttribute("tabindex", "-1");
  first.focus();
}

export function isPlainClick(event: Pick<MouseEvent, "button" | "metaKey" | "ctrlKey" | "shiftKey" | "altKey">) {
  return event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey;
}

export type CardTone = "success" | "warning" | "danger" | "neutral";
export interface EntityCardData {
  kind: "host" | "account" | "workflow_run";
  kicker: string;
  title: string;
  status: { label: string; tone: CardTone } | null;
  updated: { label: string; at: string } | null;
  /** `at`: a point in time, shown in the viewer's zone through formatTime (the value is its ISO fallback). */
  fields: Array<{ label: string; value: string; tone?: CardTone; at?: string }>;
  meters: Array<{ label: string; percent: number; resets_at: string | null }>;
  path: string;
  link_label: string;
}
const CARD_KINDS = ["host", "account", "workflow_run"] as const;
const TONES: readonly string[] = ["success", "warning", "danger", "neutral"];
const text = (value: unknown, max: number) => (typeof value === "string" && value.trim() && value.length <= max ? value : null);
const instant = (value: unknown) => (typeof value === "string" && Number.isFinite(Date.parse(value)) ? value : null);
const toneOf = (value: unknown): CardTone => (TONES.includes(value as string) ? (value as CardTone) : "neutral");

/**
 * The client's own check of a server-built entity card: a closed kind, a
 * console path, bounded labels and a 0-100 percent. Anything else (a
 * tampered or stale payload) is not rendered at all.
 */
export function entityCard(element: unknown): EntityCardData | null {
  if (!element || typeof element !== "object") return null;
  const e = element as Record<string, unknown>;
  if (e.type !== "card" || !CARD_KINDS.includes(e.kind as EntityCardData["kind"])) return null;
  const path = chattyPath(e.path);
  const title = text(e.title, 120), kicker = text(e.kicker, 60), linkLabel = text(e.link_label, 40);
  if (!path || !title || !kicker || !linkLabel) return null;
  if (!Array.isArray(e.fields) || !Array.isArray(e.meters) || e.fields.length > 6 || e.meters.length > 3) return null;
  const fields: EntityCardData["fields"] = [];
  for (const raw of e.fields as unknown[]) {
    const f = (raw ?? {}) as Record<string, unknown>;
    const label = text(f.label, 30), value = text(f.value, 80);
    if (!label || !value) return null;
    const at = instant(f.at);
    fields.push({ label, value, ...(f.tone ? { tone: toneOf(f.tone) } : {}), ...(at ? { at } : {}) });
  }
  const meters: EntityCardData["meters"] = [];
  for (const raw of e.meters as unknown[]) {
    const m = (raw ?? {}) as Record<string, unknown>;
    const label = text(m.label, 30);
    if (!label || typeof m.percent !== "number" || !Number.isFinite(m.percent) || m.percent < 0 || m.percent > 100) return null;
    meters.push({ label, percent: m.percent, resets_at: instant(m.resets_at) });
  }
  const status = e.status && typeof e.status === "object" ? (e.status as Record<string, unknown>) : null;
  const updated = e.updated && typeof e.updated === "object" ? (e.updated as Record<string, unknown>) : null;
  const statusLabel = status ? text(status.label, 40) : null;
  const updatedLabel = updated ? text(updated.label, 30) : null, updatedAt = updated ? instant(updated.at) : null;
  return {
    kind: e.kind as EntityCardData["kind"], kicker, title, path, link_label: linkLabel, fields, meters,
    status: statusLabel ? { label: statusLabel, tone: toneOf(status!.tone) } : null,
    updated: updatedLabel && updatedAt ? { label: updatedLabel, at: updatedAt } : null,
  };
}
