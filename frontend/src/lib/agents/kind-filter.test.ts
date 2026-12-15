import test from "node:test";
import assert from "node:assert/strict";
import { KIND_OPTIONS, parseKind, roomFilterOf, showsAgents, showsRooms } from "./kind-filter.ts";

test("the URL value reads as a kind; anything else is All", () => {
  assert.deepEqual(KIND_OPTIONS.map((option) => option.value), ["all", "agents", "groups", "projects", "server"]);
  for (const option of KIND_OPTIONS) assert.equal(parseKind(option.value), option.value);
  for (const value of [null, undefined, "", "tabs", "AGENTS", "rooms"]) assert.equal(parseKind(value), "all");
});

test("each kind lists the right sources", () => {
  assert.deepEqual(KIND_OPTIONS.map((o) => [o.value, showsAgents(o.value), showsRooms(o.value)]), [
    ["all", true, true],
    ["agents", true, false],
    ["groups", false, true],
    ["projects", false, true],
    ["server", false, false],
  ]);
  assert.deepEqual(KIND_OPTIONS.map((o) => roomFilterOf(o.value)), [undefined, undefined, "groups", "projects", undefined]);
});
