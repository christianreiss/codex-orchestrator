/** The draft of the agent rules, against a server that others write to as well. */
import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { loadRunes } from "#lib/agents/test-runes.ts";
import { ApiError } from "#lib/api/client.ts";
import type { AgentsDocument, AgentsGenerationMode } from "#lib/api/types.ts";

loadRunes({
  "@tanstack/svelte-query": `
export const page = {};
export const createQuery = () => page.query;
export const createMutation = (options) => page.mutation(options);
export const useQueryClient = () => ({ invalidateQueries: () => page.query.refetch() });
`,
  "#lib/api/agents.ts": "export const agentsApi = {};",
});
type Value<T> = { readonly value: T };
type Mutation = { mutationFn: (sent: unknown) => Promise<unknown>; onSuccess?: (result: unknown) => unknown; onError?: (error: unknown) => unknown; onSettled?: (result: unknown, error: unknown) => unknown };
type Sent = { content?: string; composition?: { enabled_modules: string[]; custom_instructions: string }; expected_revision?: string };

const [svelte, queries, api, rules]: string[] = ["svelte/internal/client", "@tanstack/svelte-query", "#lib/api/agents.ts", "./rules-doc.svelte.ts"];
const { effect_root, flush, get, set, state } = (await import(svelte!)) as {
  effect_root: (run: () => void) => void; flush: () => void; state: <T>(first: T) => Value<T>; get: <T>(from: Value<T>) => T; set: <T>(to: Value<T>, value: T) => void;
};
const { page } = (await import(queries!)) as { page: Record<string, unknown> };
const { agentsApi } = (await import(api!)) as { agentsApi: Record<string, unknown> };
const { RulesDocState } = (await import(rules!)) as typeof import("./rules-doc.svelte");

mock.timers.enable({ apis: ["setTimeout"] });
/** Everything that is on its way has arrived, also the text of the parts, which waits for the last key. */
async function settle() {
  for (let round = 0; round < 3; round += 1) {
    flush();
    mock.timers.tick(200);
    await new Promise((resolve) => setImmediate(resolve));
  }
  flush();
}

page.mutation = (options: () => Mutation) => {
  const now = state<{ status: string; error: unknown }>({ status: "idle", error: null });
  const run = async (sent: unknown) => {
    const { mutationFn, onSuccess, onError, onSettled } = options();
    set(now, { status: "pending", error: null });
    try {
      const result = await mutationFn(sent);
      await onSuccess?.(result);
      await onSettled?.(result, null);
      set(now, { status: "success", error: null });
    } catch (error) {
      await onError?.(error);
      await onSettled?.(undefined, error);
      set(now, { status: "error", error });
    }
  };
  return {
    get isPending() { return get(now).status === "pending"; },
    get isSuccess() { return get(now).status === "success"; },
    get error() { return get(now).error; },
    mutate: (sent: unknown) => void run(sent),
    reset: () => set(now, { status: "idle", error: null }),
  };
};

const composed = (modules: string[], custom: string) => `# ${modules.join(", ")}\n\n${custom}\n`;
const byParts = (custom: string) => ({ content: composed(["git"], custom), builder_state: { enabled_modules: ["git"], custom_instructions: custom } });
const byHand = (content: string) => ({ content, builder_state: null });

/** The page, opened on version 55. */
async function open(generation_mode: AgentsGenerationMode, first: ReturnType<typeof byParts> | ReturnType<typeof byHand>) {
  let id = 55, stored = first;
  const stores: Sent[] = [];
  let lost = false;
  const answer = () => ({ mode: "latest", generation_mode, revision: String(id), served_id: id, versions: [], builder_catalog: { modules: [{ id: "git", default_enabled: true }] }, ...stored }) as unknown as AgentsDocument;
  const data = state(answer());
  page.query = { get data() { return get(data); }, isFetching: false, refetch: async () => set(data, answer()) };
  Object.assign(agentsApi, {
    compose: async (parts: NonNullable<Sent["composition"]>) => ({ content: composed(parts.enabled_modules, parts.custom_instructions) }),
    setGenerationMode: async (mode: AgentsGenerationMode) => ({ mode: (generation_mode = mode) }),
    store: async (sent: Sent) => {
      if (sent.expected_revision !== String(id)) throw new ApiError({ status: 409, message: "The document changed since it was loaded", code: "revision_conflict" });
      stores.push(sent);
      id += 1;
      stored = sent.composition ? byParts(sent.composition.custom_instructions) : byHand(sent.content!);
      if (lost) throw new TypeError("Failed to fetch");
      return { status: "created", version_id: id };
    },
  });
  let doc!: InstanceType<typeof RulesDocState>;
  effect_root(() => { doc = new RulesDocState(); });
  await settle();
  return {
    doc, stores, settle,
    /** Somebody else stores a version; the page hears of it or not. */
    async others(next: typeof stored, heard = true) { id += 1; stored = next; if (heard) set(data, answer()); await settle(); },
    async switchTo(mode: AgentsGenerationMode) { doc.setGenerationMode(mode); if (doc.modeConfirmOpen) doc.confirmGenerationMode(); await settle(); },
    async save() { doc.save(); await settle(); },
    loseAnswers() { lost = true; },
    async reload() { set(data, answer()); await settle(); },
  };
}

test("a clean editor follows what others store, a draft stands against it", async () => {
  const { doc, others, save, stores } = await open("managed", byParts("As it was."));
  await others(byParts("Theirs."));
  assert.equal(doc.customInstructions, "Theirs.");
  assert.equal(doc.dirty, false);

  doc.customInstructions = "Mine.";
  await others(byParts("Theirs again."));
  assert.equal(doc.customInstructions, "Mine.");
  doc.text.showTheirs();
  assert.deepEqual([doc.customInstructions, doc.dirty], ["Theirs again.", false]);
  doc.text.backToMine();
  assert.deepEqual([doc.customInstructions, doc.dirty], ["Mine.", true]);
  await save();
  assert.equal(stores[0]!.expected_revision, "57");
  assert.deepEqual([doc.dirty, doc.text.dirty, doc.error], [false, false, null]);
});

test("a save that came too late stores nothing, and the operator picks one", async () => {
  const { doc, others, save, stores } = await open("managed", byParts("As it was."));
  doc.customInstructions = "Mine.";
  await others(byParts("Theirs."), false);
  await save();
  assert.equal(stores.length, 0);
  assert.equal(doc.customInstructions, "Mine.");
  assert.ok(doc.text.theirs);
  // The notice says it; the error of the save does not say it again.
  assert.equal(doc.error, null);
  doc.text.keepMine();
  await save();
  assert.deepEqual([stores[0]!.expected_revision, stores[0]!.composition!.custom_instructions], ["56", "Mine."]);
});

test("the own save is nobody else's, even when its answer was lost", async () => {
  const { doc, save, reload, loseAnswers } = await open("managed", byParts("As it was."));
  doc.customInstructions = "Mine.";
  loseAnswers();
  await save();
  await reload();
  assert.deepEqual([doc.text.theirs, doc.dirty, doc.customInstructions], [null, false, "Mine."]);
});

test("text written by hand stays while the parts are open, and comes back with its mode", async () => {
  const { doc, switchTo, save, settle, stores } = await open("manual", byParts("As it was."));
  doc.content = "# My own text\n";
  await switchTo("managed");
  // The parts are as stored, but leaving the page would drop the text.
  assert.deepEqual([doc.dirty, doc.text.dirty], [false, true]);
  doc.customInstructions = "Changed.";
  doc.reset();
  assert.equal(doc.customInstructions, "As it was.");
  doc.customInstructions = "Changed after all.";
  await settle();
  await save();
  assert.equal(stores[0]!.composition!.custom_instructions, "Changed after all.");
  await switchTo("manual");
  assert.deepEqual([doc.content, doc.dirty], ["# My own text\n", true]);
  doc.reset();
  assert.deepEqual([doc.content, doc.text.dirty], [composed(["git"], "Changed after all."), false]);
});

test("a version stored elsewhere never drops the text of the editor that is closed", async () => {
  const { doc, switchTo, others } = await open("manual", byParts("As it was."));
  doc.content = "# My own text\n";
  await switchTo("managed");
  await others(byParts("Theirs."));
  assert.ok(doc.text.theirs);
  doc.text.showTheirs();
  assert.equal(doc.customInstructions, "Theirs.");
  doc.text.backToMine();
  await switchTo("manual");
  assert.equal(doc.content, "# My own text\n");
});

test("Manual starts from what the parts make today; left as it was, it is nobody's draft", async () => {
  const { doc, switchTo, settle } = await open("managed", byParts("As it was."));
  doc.customInstructions = "First.";
  await settle();
  await switchTo("manual");
  assert.equal(doc.content, composed(["git"], "First."));
  await switchTo("managed");
  doc.customInstructions = "Second.";
  await settle();
  await switchTo("manual");
  assert.equal(doc.content, composed(["git"], "Second."));
  await switchTo("managed");
  doc.reset();
  assert.equal(doc.text.dirty, false);
});

test("after a save by hand the parts come back as they were, waiting to be stored", async () => {
  const { doc, switchTo, save, stores } = await open("managed", byParts("As it was."));
  await switchTo("manual");
  doc.content = "# My own text\n";
  await save();
  assert.deepEqual([stores[0]!.content, doc.text.dirty], ["# My own text\n", false]);
  await switchTo("managed");
  assert.deepEqual([doc.customInstructions, doc.dirty, doc.documentIsBuilt, doc.unsaved], ["As it was.", false, false, true]);
  await switchTo("manual");
  assert.deepEqual([doc.content, doc.dirty], ["# My own text\n", false]);
});

test("parts nobody saved are still a draft after the text was saved by hand", async () => {
  const { doc, switchTo, save, settle } = await open("managed", byParts("As it was."));
  doc.customInstructions = "Not saved.";
  await settle();
  await switchTo("manual");
  doc.content = "# My own text\n";
  await save();
  assert.deepEqual([doc.dirty, doc.text.dirty], [false, true]);
  await switchTo("managed");
  assert.deepEqual([doc.customInstructions, doc.dirty], ["Not saved.", true]);
});
