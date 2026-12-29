import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import type { UploadItem } from "#lib/portal/chat-files.ts";
import { CLIENT_STUB, loadRunes } from "../../agents/test-runes.ts";

loadRunes({ "#lib/api/client.ts": CLIENT_STUB });
type Request = { path: string; body: Record<string, unknown>; answer: (value: object) => void; refuse: (error: unknown) => void };
const { ApiError, requests } = (await import("#lib/api/client.ts")) as unknown as { ApiError: new (refusal: { message: string; status: number }) => Error; requests: Request[] };
const drafts: string = "./room-drafts.svelte.ts";
const { RoomDrafts } = (await import(drafts)) as typeof import("./room-drafts.svelte");

const file = (id: string) => ({ id, state: "ready" }) as UploadItem;
const lost = () => new TypeError("Failed to fetch");
const refused = () => new ApiError({ message: "This conversation is closed.", status: 409 });
beforeEach(() => { requests.length = 0; });

test("a room keeps its draft for whoever opens it again", () => {
  const rooms = new RoomDrafts();
  assert.equal(rooms.dirty, false);
  rooms.open("a").text = "Half a thought";
  assert.equal(rooms.open("b").text, "");
  assert.equal(rooms.open("a").text, "Half a thought");
  assert.equal(rooms.dirty, true);
});

test("a send answered after another room was opened empties its own draft only", async () => {
  const rooms = new RoomDrafts();
  const first = rooms.open("a");
  first.text = "To the first room";
  first.uploads = [file("f1")];
  const sending = first.send();
  const second = rooms.open("b");
  second.text = "To the second room";
  second.uploads = [file("f2")];
  requests[0]!.answer({});
  assert.equal(await sending, true);
  assert.equal(first.dirty, false);
  assert.equal(second.text, "To the second room");
  assert.deepEqual(second.uploads.map((item) => item.id), ["f2"]);
});

test("whatever changed while a message was under way belongs to the next one", async () => {
  const draft = new RoomDrafts().open("a");
  draft.text = "First";
  draft.uploads = [file("f1")];
  draft.replyTo = "e1";
  draft.ask("selected", ["m1"]);
  const sending = draft.send();
  draft.text = "First, and more";
  draft.uploads = [...draft.uploads, file("f2")];
  draft.replyTo = "e2";
  draft.ask("note");
  requests[0]!.answer({});
  await sending;
  assert.deepEqual([draft.text, draft.uploads.map((item) => item.id), draft.replyTo, draft.audience], ["First, and more", ["f2"], "e2", "note"]);
});

test("a room message waits for the end of a turn, and the fleet owner's does not, until somebody chooses", () => {
  const draft = new RoomDrafts(() => false).open("a");
  assert.deepEqual([draft.duringTurn, draft.message.delivery_timing], [false, undefined]);
  draft.immediate = true;
  assert.deepEqual([draft.duringTurn, draft.message.delivery_timing], [true, "immediate"]);
  const owner = new RoomDrafts(() => true).open("a");
  assert.deepEqual([owner.duringTurn, owner.message.delivery_timing], [true, "immediate"]);
  owner.ask("note");
  assert.deepEqual([owner.duringTurn, owner.message.delivery_timing], [false, undefined]);
  owner.ask("everyone");
  owner.immediate = false;
  assert.deepEqual([owner.duringTurn, owner.message.delivery_timing], [false, "after_turn"]);
});

test("the unchanged message after a lost answer is the same request; anything else is a new one", async () => {
  const draft = new RoomDrafts().open("a");
  draft.text = "Ship it";
  const attempt = async (end: (request: Request) => void) => {
    const sending = draft.send();
    end(requests.at(-1)!);
    await sending;
    return requests.at(-1)!.body;
  };
  const first = await attempt((request) => request.refuse(lost()));
  assert.equal(draft.post.failedAs(draft.message)?.refused, null);
  assert.deepEqual(await attempt((request) => request.refuse(lost())), first);
  draft.ask("note");
  assert.equal(draft.post.failedAs(draft.message), null);
  const changed = await attempt((request) => request.refuse(lost()));
  assert.notEqual(changed.client_request_id, first.client_request_id);
  assert.equal(changed.ask_all, false);
  draft.text = "Ship it now";
  assert.notEqual((await attempt((request) => request.answer({}))).client_request_id, changed.client_request_id);
  assert.equal(draft.post.failed, null);
});

test("a refused message says why until it is changed, and locks nothing", async () => {
  const draft = new RoomDrafts().open("a");
  draft.text = "Ship it";
  const sending = draft.send();
  requests[0]!.refuse(refused());
  assert.equal(await sending, false);
  assert.equal(draft.post.busy, false);
  assert.equal(draft.post.failedAs(draft.message)?.refused, "This conversation is closed.");
  assert.equal(draft.text, "Ship it");
  draft.text = "Ship it today";
  assert.equal(draft.post.failedAs(draft.message), null);
});

test("a message from the graph leaves the files and the recipients chosen in Chats", async () => {
  const draft = new RoomDrafts().open("a");
  draft.text = "For everyone";
  draft.uploads = [file("f1")];
  draft.ask("selected", ["m1"]);
  const sending = draft.send({ room_id: "a", content: draft.text, attachments: [], recipients: [], ask_all: true });
  requests[0]!.answer({});
  await sending;
  assert.deepEqual([draft.text, draft.uploads.length, draft.audience, draft.recipients], ["", 1, "selected", ["m1"]]);
});

test("a refused change of the members is forgotten once it was read, a lost one is asked again", async () => {
  const { manage } = new RoomDrafts().open("a");
  const failed = () => manage.failed;
  const invite = async (error: unknown) => {
    const asking = manage.send({ room_id: "a", action: "invite", address_id: "m1" });
    requests.at(-1)!.refuse(error);
    await asking;
    manage.settle();
  };
  await invite(refused());
  assert.equal(failed(), null);
  await invite(lost());
  assert.equal(failed()?.refused, null);
  await invite(lost());
  assert.equal(requests[2]!.body.client_request_id, requests[1]!.body.client_request_id);
  assert.notEqual(requests[1]!.body.client_request_id, requests[0]!.body.client_request_id);
});
