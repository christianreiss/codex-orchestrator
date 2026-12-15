import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { describe, it } from "node:test";
import type { RoomAgentLike, RoomMemberLike, RoomEventLike } from "./room-delivery";

// `node --test` strips types but resolves specifiers verbatim, so the runtime
// import needs the ".ts" extension TypeScript rejects on a static import.
registerHooks({ resolve(specifier, context, nextResolve) { return nextResolve(/^\.\.?\//.test(specifier) && !/\.[a-z]+$/.test(specifier) ? `${specifier}.ts` : specifier, context); } });
const roomModule: string = "./room-delivery.ts";
const {
  ROOM_RECIPIENT_LABELS,
  isOwnRoomActor,
  listedRoomRow,
  nobodyAddressedOnline,
  roomAsk,
  roomAskText,
  roomCounts,
  roomCountsText,
  roomMemberState,
  roomPersonName,
  roomRecipientState,
  roomWorkingMembers,
} = (await import(roomModule)) as typeof import("./room-delivery");

const member = (id: string, extra: Partial<RoomMemberLike> = {}): RoomMemberLike => ({
  id,
  name: id.toUpperCase(),
  engine: "codex",
  session_id: `s-${id}`,
  reachable: true,
  ...extra,
});
const agent = (id: string, extra: Partial<RoomAgentLike> = {}): RoomAgentLike => ({ id, presence: "listening", ...extra });

describe("room recipient state (Android plan §1.6 rooms table)", () => {
  const rows: [string | null, string | null | undefined, boolean, boolean, string][] = [
    // status, raw_status, answered, working → state
    ["unreachable", null, false, false, "not_reached"],
    ["wrapper_update_required", null, false, false, "not_reached"],
    ["undeliverable", undefined, false, false, "not_reached"],
    ["queued", "queued", false, false, "queued"],
    ["batched", "batched", false, false, "queued"],
    ["reboot_hold", "reboot_hold", false, false, "queued"],
    ["leased", "leased", false, false, "delivering"],
    ["accepted", "accepted", false, false, "delivered"],
    ["accepted", "accepted", false, true, "working"],
    // Shown to the member inside a batch of waiting messages.
    ["digested", "digested", false, false, "delivered"],
    ["digested", "digested", false, true, "working"],
    ["completed", "completed", false, false, "no_answer"],
    ["expired", "expired", false, false, "expired"],
    ["dead", "dead", false, false, "failed"],
    ["canceled", "canceled", false, false, "failed"],
    ["ambiguous", "ambiguous", false, false, "failed"],
    ["failed", undefined, false, false, "failed"],
    // An answer is proven by a reply event and wins over every transport state.
    ["completed", "completed", true, false, "answered"],
    ["unreachable", null, true, false, "answered"],
    // Older rows without raw_status: the aggregated status stands in.
    ["leased", undefined, false, false, "delivering"],
    // The raw bus status wins over the aggregated one when both are present.
    ["queued", "accepted", false, false, "delivered"],
    // Unknown statuses read as queued, as on Android.
    ["unknown", null, false, false, "queued"],
  ];
  for (const [status, raw, answered, working, expected] of rows)
    it(`${status}/${raw ?? "-"}${answered ? " answered" : ""}${working ? " working" : ""} → ${expected}`, () => {
      assert.equal(roomRecipientState(status, raw, answered, working), expected);
    });
  it("labels every state in words", () => {
    assert.equal(ROOM_RECIPIENT_LABELS.not_reached, "Not reached (offline)");
    assert.equal(Object.keys(ROOM_RECIPIENT_LABELS).length, 9);
  });
});

describe("room ask summary", () => {
  const members = [member("a"), member("b"), member("c"), member("d", { name: "null" })];
  const ask: RoomEventLike = {
    id: "q",
    actor: "admin:1",
    deliveries: [
      { address_id: "a", status: "completed", raw_status: "completed" },
      { address_id: "b", status: "accepted", raw_status: "accepted" },
      { address_id: "c", status: "unreachable", raw_status: null },
      { address_id: "d", status: "expired", raw_status: "expired" },
    ],
  };
  const reply: RoomEventLike = { id: "r", actor: "agent:a", reply_to: "q" };
  const operatorReply: RoomEventLike = { id: "o", actor: "admin:1", reply_to: "q" };

  it("counts answers from reply events and working members", () => {
    const summary = roomAsk(ask, [ask, reply, operatorReply], members, new Set(["b"]))!;
    assert.deepEqual(
      summary.recipients.map((r) => [r.address_id, r.name, r.state]),
      [["a", "A", "answered"], ["b", "B", "working"], ["c", "C", "not_reached"], ["d", null, "expired"]],
    );
    assert.equal(roomAskText(summary), "1 of 4 answered · 1 working · 1 not reached · 1 without answer");
  });
  it("leaves out zero parts and works without a working set", () => {
    const summary = roomAsk({ ...ask, deliveries: ask.deliveries!.slice(0, 2) }, [ask, reply], members, null)!;
    assert.equal(roomAskText(summary), "1 of 2 answered");
    assert.equal(summary.recipients[1].state, "delivered");
  });
  it("a note asks nobody", () => {
    assert.equal(roomAsk({ id: "n", actor: "admin:1" }, [], members, null), null);
    assert.equal(roomAsk({ id: "n", actor: "admin:1", deliveries: [] }, [], members, null), null);
  });
  it("a former member keeps its row without a name", () => {
    const summary = roomAsk({ id: "q", actor: "admin:1", deliveries: [{ address_id: "gone", status: "accepted" }] }, [], members, null)!;
    assert.deepEqual(summary.recipients, [{ address_id: "gone", name: null, state: "delivered" }]);
  });
});

describe("room counts", () => {
  const roster = [member("a"), member("b", { reachable: false }), member("op", { engine: "server" })];
  it("derives online and total from the roster without the operator member", () => {
    assert.deepEqual(roomCounts({ members: roster }, null), { online: 1, total: 2, working: null });
  });
  it("prefers server counters and the live working set", () => {
    const room = { members: roster, online_count: 3, member_count: 4, working_count: 1 };
    assert.deepEqual(roomCounts(room, new Set(["a", "b"])), { online: 3, total: 4, working: 2 });
    assert.deepEqual(roomCounts(room, null), { online: 3, total: 4, working: 1 });
  });
  it("says nothing about working when it is unknown or zero", () => {
    assert.equal(roomCountsText({ online: 3, total: 4, working: null }), "3 of 4 online");
    assert.equal(roomCountsText({ online: 3, total: 4, working: 0 }), "3 of 4 online");
    assert.equal(roomCountsText({ online: 3, total: 4, working: 1 }), "3 of 4 online · 1 working");
  });
  it("working members follow the agents' activity", () => {
    const agents = [agent("s-a", { activity: { state: "working" } }), agent("s-b", { activity: { state: "idle" } }), agent("s-op", { activity: { state: "working" } })];
    assert.deepEqual([...roomWorkingMembers(roster, agents)!], ["a"]);
    assert.equal(roomWorkingMembers(roster, undefined), null);
  });
  it("finds the directory row in cached infinite pages", () => {
    const cached = [undefined, { room: { id: "r" } }, { pages: [{ rooms: [{ id: "x" }] }, { rooms: [{ id: "r", working_count: 2 }] }] }];
    assert.deepEqual(listedRoomRow(cached, "r"), { id: "r", working_count: 2 });
    assert.equal(listedRoomRow(cached, "missing"), null);
  });
});

describe("member state", () => {
  const agents = [
    agent("s-w", { presence: "working" }),
    agent("s-l", { presence: "listening", liveness: "live" }),
    agent("s-i", { presence: "idle" }),
    agent("s-gone", { presence: "offline", liveness: "offline" }),
    agent("s-ro", { presence: "idle", read_only: true }),
  ];
  it("maps presence to a word", () => {
    assert.equal(roomMemberState(member("w"), agents, null), "working");
    assert.equal(roomMemberState(member("l"), agents, null), "listening");
    assert.equal(roomMemberState(member("i"), agents, null), "ready");
    assert.equal(roomMemberState(member("gone"), agents, null), "offline");
    assert.equal(roomMemberState(member("ro"), agents, null), "offline");
  });
  it("working set wins; unreachable is offline; unlisted or unknown is online", () => {
    assert.equal(roomMemberState(member("i"), agents, new Set(["i"])), "working");
    assert.equal(roomMemberState(member("l", { reachable: false }), agents, null), "offline");
    assert.equal(roomMemberState(member("unlisted"), agents, null), "online");
    assert.equal(roomMemberState(member("l"), null, null), "online");
    assert.equal(roomMemberState(member("l", { chat_capable: false }), agents, null), "update_required");
  });
});

describe("composer warning", () => {
  const members = [member("on"), member("off", { reachable: false }), member("old", { chat_capable: false }), member("op", { engine: "server" })];
  it("everyone warns only when no agent can answer", () => {
    assert.equal(nobodyAddressedOnline("everyone", [], members), false);
    assert.equal(nobodyAddressedOnline(undefined, [], members.slice(1)), true);
    assert.equal(nobodyAddressedOnline("everyone", [], []), true);
  });
  it("selected warns when none of the chosen can answer", () => {
    assert.equal(nobodyAddressedOnline("selected", ["off", "old"], members), true);
    assert.equal(nobodyAddressedOnline("selected", ["off", "on"], members), false);
    assert.equal(nobodyAddressedOnline("selected", ["left"], members), true);
    assert.equal(nobodyAddressedOnline("selected", [], members), false);
  });
  it("a note never warns", () => {
    assert.equal(nobodyAddressedOnline("note", [], []), false);
  });
});

describe("names and actors", () => {
  it("never shows null names", () => {
    assert.equal(roomPersonName({ name: null }), null);
    assert.equal(roomPersonName({ name: "  " }), null);
    assert.equal(roomPersonName({ name: "null" }), null);
    assert.equal(roomPersonName({ name: " Review agent " }), "Review agent");
  });
  it("own messages follow the signed-in actor", () => {
    assert.equal(isOwnRoomActor("admin:7", "admin:7"), true);
    assert.equal(isOwnRoomActor("admin:8", "admin:7"), false);
    assert.equal(isOwnRoomActor("admin:8", null), true);
    assert.equal(isOwnRoomActor("agent:a", null), false);
    assert.equal(isOwnRoomActor(undefined, null), false);
  });
});
