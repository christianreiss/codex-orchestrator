import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Connection, Policy, Scope } from "../../api/connectors";

const mod: string = "./connector-model.ts";
const { accessOptions, endedBy, firstScope, offered, partValue, samePart, setAccess, takePart } = (await import(mod)) as typeof import("./connector-model");

const none: Scope = { categories: {}, tools: [], hosts: [], projects: [], global: false, sensitive: [] };
const all: Scope = {
  categories: { hosts: "rw", coordination: "rw", projects: "rw", memory: "ro", content: "ro", workflows: "rw", feedback: "ro" },
  tools: ["host_list"], hosts: [1, 2], projects: ["alpha", "beta"], global: true, sensitive: ["delegate", "delete", "secrets.metadata", "secrets.reveal"],
};

describe("parts of a scope", () => {
  it("takes one part and leaves the others as they are", () => {
    assert.deepEqual(takePart("hosts", none, all), {
      ...all, categories: { projects: "rw", memory: "ro", content: "ro", workflows: "rw", feedback: "ro" }, hosts: [], sensitive: ["delete", "secrets.metadata", "secrets.reveal"],
    });
    assert.deepEqual(takePart("projects", all, none), { ...none, categories: { projects: "rw" }, projects: ["alpha", "beta"], sensitive: ["delete"] });
    assert.deepEqual(takePart("shared", all, none), { ...none, categories: { memory: "ro", content: "ro", workflows: "rw", feedback: "ro" }, global: true, sensitive: ["secrets.metadata", "secrets.reveal"] });
    assert.deepEqual(takePart("tools", all, none), { ...none, tools: ["host_list"] });
  });

  it("compares a part whatever the order, and nothing but this part", () => {
    assert.equal(samePart("hosts", all, { ...all, hosts: [2, 1], projects: [], tools: [] }), true);
    assert.equal(samePart("hosts", all, { ...all, hosts: [1] }), false);
    assert.equal(samePart("hosts", all, { ...all, sensitive: ["delete"] }), false);
    assert.equal(samePart("projects", all, { ...all, projects: ["beta", "alpha"], hosts: [] }), true);
    assert.equal(samePart("shared", all, { ...all, global: false }), false);
    assert.equal(samePart("tools", all, { ...all, tools: [] }), false);
  });
});

describe("changing access", () => {
  it("drops the rights that no longer mean anything", () => {
    assert.deepEqual(setAccess(all, "coordination", "ro").sensitive, ["delete", "secrets.metadata", "secrets.reveal"]);
    assert.deepEqual(setAccess(all, "projects", "ro").sensitive, ["delegate", "secrets.metadata", "secrets.reveal"]);
    assert.deepEqual(setAccess(all, "content", "off").sensitive, ["delegate", "delete"]);
    assert.equal("content" in setAccess(all, "content", "off").categories, false);
    assert.deepEqual(setAccess(all, "content", "rw").sensitive, all.sensitive);
  });

  it("never offers more than the limit", () => {
    assert.deepEqual(accessOptions("ro").map((option) => option.value), ["off", "ro"]);
    assert.deepEqual(accessOptions().map((option) => option.value), ["off", "ro", "rw"]);
  });
});

describe("a part in words", () => {
  const totals = { hosts: 4, projects: 2 };
  it("says how many, what, and the riskier right", () => {
    assert.equal(partValue("hosts", none, totals), "No access");
    assert.equal(partValue("hosts", all, totals), "2 of 4 · Read and write · gives agents work");
    assert.equal(partValue("hosts", { ...none, categories: { hosts: "ro", coordination: "ro" } }, totals), "None picked · Read only · sees agents");
    assert.equal(partValue("projects", all, totals), "All 2 · Read and write · may delete");
    assert.equal(partValue("projects", all), "Read and write · may delete");
    assert.equal(partValue("tools", none), "All");
    assert.equal(partValue("tools", all), "1 picked");
  });

  it("names only what the scope really allows", () => {
    // The right is stored, but without write access the server refuses it.
    assert.equal(partValue("projects", { ...all, categories: { projects: "ro" } }), "Read only");
    assert.equal(partValue("shared", { ...all, global: false }), "No access");
    assert.equal(partValue("shared", all), "Memory, Skills, Workflows, Feedback, Secret values");
    assert.equal(partValue("shared", { ...all, sensitive: ["secrets.metadata"], categories: { content: "ro" } }), "Skills, Secret names");
    assert.equal(partValue("shared", { ...none, global: true }), "Nothing picked");
  });
});

describe("consent", () => {
  it("offers only the parts the policy opens", () => {
    assert.deepEqual((["hosts", "projects", "shared", "tools"] as const).filter((id) => offered(id, none)), ["tools"]);
    assert.deepEqual((["hosts", "projects", "shared", "tools"] as const).filter((id) => offered(id, all)), ["hosts", "projects", "shared", "tools"]);
    assert.equal(offered("shared", { ...all, global: false }), false);
  });

  it("starts with reading, with nothing picked and no riskier right", () => {
    assert.deepEqual(firstScope(all), { ...none, categories: { hosts: "ro", projects: "ro" } });
    assert.deepEqual(firstScope({ ...none, categories: { projects: "rw", memory: "rw" } }), { ...none, categories: { projects: "ro" } });
    assert.deepEqual(firstScope(none), none);
  });
});

describe("connections a policy ends", () => {
  const connection = (id: string, provider: string) => ({ id, provider }) as Connection;
  const connections = [connection("a", "chatgpt"), connection("b", "claude"), connection("c", "retired")];
  const policy = (enabled: boolean, providers: Partial<Policy["providers"]> = {}): Policy => ({ enabled, providers: { chatgpt: true, claude: true, grok: true, kimi: true, ...providers }, ceiling: all });
  const ids = (next: Policy) => endedBy(next, connections).map((entry) => entry.id);

  it("ends all of them when connectors go off, else those of an app that is no longer allowed", () => {
    assert.deepEqual(ids(policy(false)), ["a", "b", "c"]);
    assert.deepEqual(ids(policy(true, { claude: false })), ["b", "c"]);
    assert.deepEqual(ids(policy(true)), ["c"]);
  });
});
