/** The service worker as the browser runs it: shows what is pushed, opens the conversation, caches nothing. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const source = readFileSync(new URL("../../../static/chat-sw.js", import.meta.url), "utf8");
const ID = "11111111-1111-4111-8111-111111111111";

function worker(pages: Array<{ url: string; focus: () => Promise<void>; navigate: (url: string) => Promise<void> }>) {
  const listeners: Record<string, (event: any) => void> = {};
  const shown: unknown[] = [];
  const opened: string[] = [];
  new Function("self", source)({
    addEventListener: (type: string, run: (event: any) => void) => { listeners[type] = run; },
    location: { origin: "https://iris.example" },
    registration: { showNotification: async (title: string, options: unknown) => { shown.push([title, options]); } },
    clients: { matchAll: async () => pages, openWindow: async (url: string) => { opened.push(url); } },
  });
  const fire = async (type: string, event: object) => {
    let done: Promise<unknown> = Promise.resolve();
    listeners[type]!({ ...event, waitUntil: (promise: Promise<unknown>) => { done = promise; } });
    await done;
  };
  return { listeners, shown, opened, fire };
}

test("shows title and body and has no fetch handler", async () => {
  const { listeners, shown, fire } = worker([]);
  assert.deepEqual(Object.keys(listeners).sort(), ["notificationclick", "push"]);
  await fire("push", { data: { json: () => ({ title: "Backups", body: "An answer is ready", conversation_id: ID }) } });
  await fire("push", { data: { json: () => { throw new Error("not JSON"); } } });
  assert.deepEqual(shown.map((s: any) => [s[0], s[1].body, s[1].data.conversation]), [["Backups", "An answer is ready", ID], ["Iris Chat", "", ""]]);
});

test("a click focuses the open chat or opens one, never another address", async () => {
  const calls: string[] = [];
  const page = { url: "https://iris.example/admin/chat", focus: async () => { calls.push("focus"); }, navigate: async (url: string) => { calls.push(url); } };
  const click = (conversation: string) => ({ notification: { close: () => {}, data: { conversation } } });
  await worker([page]).fire("notificationclick", click(ID));
  assert.deepEqual(calls, ["focus", `https://iris.example/admin/chat/${ID}`]);
  const none = worker([]);
  await none.fire("notificationclick", click("../../evil"));
  assert.deepEqual(none.opened, ["https://iris.example/admin/chat"]);
});
