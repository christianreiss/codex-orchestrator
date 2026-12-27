import assert from "node:assert/strict";
import { test } from "node:test";
import type { RoomEvent, RoomHistory } from "#lib/api/roomChats.ts";
import { loadRunes } from "../agents/test-runes.ts";

loadRunes({});
type Value<T> = { readonly value: T };
const [rooms, svelte]: string[] = ["./room-events.svelte.ts", "svelte/internal/client"];
const { RoomEvents, mergeEvents } = (await import(rooms!)) as typeof import("./room-events.svelte");
const { effect_root, flush, get, set, state } = (await import(svelte!)) as {
  effect_root: (run: () => void) => void; flush: () => void; state: <T>(first: T) => Value<T>; get: <T>(from: Value<T>) => T; set: <T>(to: Value<T>, value: T) => void;
};

/** The room as a component holds it: the newest page is state, and its effects run. */
function open(first: RoomHistory) {
  const page = state(first);
  let events!: InstanceType<typeof RoomEvents>;
  effect_root(() => { events = new RoomEvents(() => get(page)); });
  flush();
  return { events, read: (next: RoomHistory) => { set(page, next); flush(); } };
}

const event = (n: number, content = `m${n}`) => ({ id: `e${n}`, created_at: `2026-12-27T10:00:${String(n).padStart(2, "0")}.000Z`, content }) as RoomEvent;
/** The events `from` to `to`; an older page exists as long as the first one is not the beginning of the room. */
const history = (from: number, to: number) => ({ events: Array.from({ length: to - from + 1 }, (_, i) => event(from + i)), next_before: from > 1 ? `e${from}` : null }) as RoomHistory;
const shown = (events: InstanceType<typeof RoomEvents>) => events.all.map((item) => item.id).join(" ");

test("readings merge in order, each event once, the later reading wins", () => {
  assert.deepEqual(mergeEvents([event(3), event(1, "old")], [event(1, "new"), event(2)]).map((item) => item.content), ["new", "m2", "m3"]);
});

test("a message pushed out of the newest page stays once older pages are open", () => {
  const { events, read } = open(history(4, 6));
  assert.equal(events.before, "e4");
  events.add(history(1, 3));
  assert.equal(events.before, null);
  read(history(6, 8));
  assert.equal(shown(events), "e1 e2 e3 e4 e5 e6 e7 e8");
  read(history(8, 10));
  assert.equal(shown(events), "e1 e2 e3 e4 e5 e6 e7 e8 e9 e10");
});

test("without older pages only the newest one shows", () => {
  const { events, read } = open(history(4, 6));
  read(history(6, 8));
  assert.equal(shown(events), "e6 e7 e8");
  assert.equal(events.before, "e6");
});

test("after a hole the room starts over from the newest page", () => {
  const { events, read } = open(history(4, 6));
  events.add(history(1, 3));
  read(history(20, 22));
  assert.equal(shown(events), "e20 e21 e22");
  assert.equal(events.before, "e20");
});
