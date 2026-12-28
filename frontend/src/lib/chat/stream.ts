/**
 * The live answer: `text/event-stream` of one run. `reduceRun` folds its events into the parts of the answer,
 * `followRun` keeps the stream open and reconnects with `Last-Event-ID`, so nothing is lost or counted twice.
 */
import type { Message, Part } from "../api/chat.ts";

export interface RunState { lastId: number; parts: Part[]; done: Message | null }
export const emptyRun = (): RunState => ({ lastId: 0, parts: [], done: null });

export interface SseEvent { id: number | null; event: string; data: string }

/** Splits off the complete events of a buffer; `rest` is what still waits for its blank line. */
export function parseSse(buffer: string): { events: SseEvent[]; rest: string } {
  const blocks = buffer.replace(/\r\n?/g, "\n").split("\n\n");
  const rest = blocks.pop() ?? "";
  const events: SseEvent[] = [];
  for (const block of blocks) {
    let id: number | null = null;
    let event = "message";
    const data: string[] = [];
    for (const line of block.split("\n")) {
      if (!line || line.startsWith(":")) continue;
      const colon = line.indexOf(":");
      const field = colon < 0 ? line : line.slice(0, colon);
      const value = colon < 0 ? "" : line.slice(colon + 1).replace(/^ /, "");
      if (field === "data") data.push(value);
      else if (field === "event") event = value;
      else if (field === "id" && /^\d+$/.test(value)) id = Number(value);
    }
    if (data.length) events.push({ id, event, data: data.join("\n") });
  }
  return { events, rest };
}

/** An event already folded in (a repeated id) changes nothing. Returns the same object then. */
export function reduceRun(state: RunState, event: SseEvent): RunState {
  if (state.done || (event.id !== null && event.id <= state.lastId)) return state;
  let data: any;
  try { data = JSON.parse(event.data); } catch { return state; }
  const next: RunState = { ...state, lastId: event.id ?? state.lastId };
  if (event.event === "delta") {
    const parts = state.parts.slice();
    const old = parts[data.part];
    const text = old && (old.type === "text" || old.type === "thinking") ? old.text : "";
    parts[data.part] = { type: data.type, text: text + data.text };
    next.parts = parts;
  } else if (event.event === "part") {
    const parts = state.parts.slice();
    parts[data.part] = data.value;
    next.parts = parts;
  } else if (event.event === "done") {
    next.done = data.message;
    next.parts = data.message.parts;
  }
  return next;
}

export type StreamState = "live" | "reconnecting";

/**
 * Follows one run until its `done`. `onEvent` gets every event once. `onGone` is called when the server no longer
 * knows the run (404) or refuses it (401/403): the stored conversation is the truth then. Returns a stop function.
 */
export function followRun(options: {
  url: string;
  /** Continues after this event instead of starting over. */
  lastEventId?: number | null;
  onEvent: (event: SseEvent) => void;
  onState?: (state: StreamState) => void;
  onGone?: (status: number) => void;
  fetch?: typeof fetch;
  delay?: (ms: number, signal: AbortSignal) => Promise<void>;
}): () => void {
  const abort = new AbortController();
  const request = options.fetch ?? fetch;
  const delay = options.delay ?? ((ms: number, signal: AbortSignal) => new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true });
  }));
  let lastId: number | null = options.lastEventId ?? null;
  void (async () => {
    let attempt = 0;
    while (!abort.signal.aborted) {
      try {
        const headers: Record<string, string> = { Accept: "text/event-stream" };
        if (lastId !== null) headers["Last-Event-ID"] = String(lastId);
        const response = await request(options.url, { headers, credentials: "same-origin", signal: abort.signal });
        if ([401, 403, 404].includes(response.status)) { options.onGone?.(response.status); return; }
        if (!response.ok || !response.body) throw new Error(`HTTP ${response.status}`);
        options.onState?.("live");
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          const { events, rest } = parseSse(buffer + decoder.decode(value, { stream: true }));
          buffer = rest;
          for (const event of events) {
            if (abort.signal.aborted) return;
            if (event.id !== null) { if (lastId !== null && event.id <= lastId) continue; lastId = event.id; attempt = 0; }
            options.onEvent(event);
            if (event.event === "done") { abort.abort(); return; }
          }
        }
      } catch {
        if (abort.signal.aborted) return;
      }
      if (abort.signal.aborted) return;
      options.onState?.("reconnecting");
      await delay(Math.min(500 * 2 ** attempt++, 10_000), abort.signal);
    }
  })();
  return () => abort.abort();
}
