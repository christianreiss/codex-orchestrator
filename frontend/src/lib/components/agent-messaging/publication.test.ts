import assert from "node:assert/strict";
import { test } from "node:test";
import type { AgentPublication, AgentPublishInput } from "#lib/api/agentGroups.ts";
import { loadRunes } from "../../agents/test-runes.ts";

loadRunes({});
const publications: string = "./publication.svelte.ts";
const { Publication } = (await import(publications)) as typeof import("./publication.svelte");

/** Publishes what stands in `item` and ends the attempt as the test says. */
async function attempt(item: InstanceType<typeof Publication>, end: "lost" | "published", meanwhile?: () => void): Promise<AgentPublishInput> {
  let request!: AgentPublishInput;
  await item.send(async (input) => {
    request = input;
    meanwhile?.();
    if (end === "lost") throw new TypeError("Failed to fetch");
    return { recipient_count: 2, deliveries: [], skipped: [] } as unknown as AgentPublication;
  });
  return request;
}

test("the unchanged message after a lost answer keeps its id, however often it is tried", async () => {
  const item = new Publication("group:all");
  item.content = "Maintenance at 18:00";
  const first = await attempt(item, "lost");
  assert.equal(item.isRetry, true);
  assert.equal(item.content, "Maintenance at 18:00");
  assert.deepEqual(await attempt(item, "lost"), first);
  assert.deepEqual(await attempt(item, "published"), first);
  assert.deepEqual([item.content, item.isRetry, item.receipt?.recipient_count], ["", false, 2]);
});

test("an edited message after a lost answer is a new one", async () => {
  const item = new Publication("group:all");
  item.content = "Maintenance at 18:00";
  const first = await attempt(item, "lost");
  item.content = "Maintenance at 19:00";
  assert.equal(item.isRetry, false);
  const second = await attempt(item, "published");
  assert.notEqual(second.client_message_id, first.client_message_id);
  assert.equal(second.content, "Maintenance at 19:00");
});

test("text written while a message was under way stays", async () => {
  const item = new Publication("group:all");
  item.content = "Maintenance at 18:00";
  await attempt(item, "published", () => { item.content = "Maintenance is over"; });
  assert.equal(item.content, "Maintenance is over");
});
