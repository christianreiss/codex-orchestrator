import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import type { UploadItem } from "#lib/portal/chat-files.ts";
import { agent } from "../../agents/test-fixtures.ts";
import { CLIENT_STUB, loadRunes } from "../../agents/test-runes.ts";
import type { SendIntent } from "./conversation-state.svelte";

loadRunes({
  "#lib/api/client.ts": CLIENT_STUB,
  "svelte-sonner": "export const toast = { warning() {} };",
  "#lib/api/agentSessions.ts": `
export const sends = [];
export const sendMutation = () => ({ mutateAsync: (send) => new Promise((answer, refuse) => sends.push({ ...send, answer, refuse })) });
`,
  "#lib/api/hostDaemons.ts": "export const daemonResumeMutation = () => ({}); export const approvePlanMutation = () => ({});",
});
type Send = SendIntent & { answer: (value: object) => void; refuse: (error: unknown) => void };
const { sends } = (await import("#lib/api/agentSessions.ts")) as unknown as { sends: Send[] };
const { ApiError } = (await import("#lib/api/client.ts")) as unknown as { ApiError: new (refusal: { message: string; status: number }) => Error };
const conversations: string = "./conversation-state.svelte.ts";
const { createConversationState } = (await import(conversations)) as typeof import("./conversation-state.svelte");

const file = (state: UploadItem["state"] = "ready") => ({ id: "f1", state }) as UploadItem;
const asking = agent("a", { pending_prompt: { id: "q1", version: 1, question: "Run it?", options: [], answer_mode: "both", choices: [{ label: "Allow", value: "allow" }], created_at: "2026-12-27T10:00:00Z" } });
const idle = agent("a");

/** A conversation with a message half written: text, a file and the message it replies to. */
function writing(files: UploadItem[] = [file()]) {
  const state = createConversationState({ canSend: () => true, actor: () => "1", daemon: () => null });
  state.setDraft("a", "See the attached log");
  state.setUploads("a", files);
  state.setReplyTarget("a", 7);
  return state;
}
const composer = (state: ReturnType<typeof writing>) => [state.draft("a"), state.uploads.a?.length, state.replyTargets.a];
beforeEach(() => { sends.length = 0; });

test("a choice is sent alone and leaves the composer as it is", async () => {
  // A file still on its way holds back a message, not an answer.
  const state = writing([file("uploading")]);
  const answering = state.submit(asking, "allow", true);
  assert.deepEqual(sends[0]!.metadata, { attachments: [], reply_to: undefined, choice_value: "allow" });
  assert.deepEqual(sends[0]!.prompt, { id: "q1", version: 1 });
  sends[0]!.answer({ status: "queued" });
  assert.equal(await answering, true);
  assert.deepEqual(composer(state), ["See the attached log", 1, 7]);
});

test("a message takes its files and its reply target along, and only those", async () => {
  const state = writing();
  const sending = state.submit(idle, state.draft("a"));
  assert.deepEqual(sends[0]!.metadata, { attachments: ["f1"], reply_to: 7, choice_value: undefined });
  state.setReplyTarget("a", 9);
  sends[0]!.answer({ status: "queued" });
  await sending;
  assert.deepEqual(composer(state), ["", 0, 9]);
});

test("discarding a refused choice leaves the composer as it is", async () => {
  const state = writing();
  const answering = state.submit(asking, "allow", true);
  sends[0]!.refuse(new ApiError({ message: "Permission changed", status: 403 }));
  assert.equal(await answering, false);
  state.discard("a");
  assert.equal(state.local.a, undefined);
  assert.deepEqual(composer(state), ["See the attached log", 1, 7]);
});

test("a choice does not forget a message whose answer was lost", async () => {
  const state = writing([]);
  const sending = state.submit(idle, state.draft("a"));
  sends[0]!.refuse(new TypeError("Failed to fetch"));
  await sending;
  const answering = state.submit(asking, "allow", true);
  sends[1]!.answer({ status: "queued" });
  await answering;
  assert.equal(state.retrying("a"), true);
});
